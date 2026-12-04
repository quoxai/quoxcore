'use strict';
/**
 * PATCH /api/v1/platform/settings/flags/:key handler, extracted from server.js so the
 * governance gate on it can be tested against the real store (VULCAN, engagement
 * ENG_01M72R5765F2YC6W13D9CS6PW4). server.js wires it with its own voltDb, auditOp
 * and checkDefaultChatProviderConnected.
 */

const { flagChangeNeedsStepUp, requireGovernanceStepUp } = require('./governanceStepUp.js');

function createFlagPatchHandler({
  voltDb,
  platformSettingsStore,
  requireHumanAdmin,
  auditOp,
  checkDefaultChatProviderConnected,
}) {
  return async function flagPatchHandler(req, res) {
    // P0a (b): governance-critical write — a service key or agent mcp_token must
    // NOT flip an org platform flag; require a real human admin (this also keeps
    // the `from: human.<id>` audit label below honest). settings_set (agentTools)
    // forwards the user's own JWT, so a human-admin-driven change still works.
    if (!requireHumanAdmin(req, res)) return;
    try {
      const orgId = req.user?.org_id;
      if (!orgId) return res.status(403).json({ error: 'org_id required' });
      // VAULT-INTEG P17: same sentinel guard as the GET above — the instance
      // scope is not writable through the org-scoped PATCH under any actor.
      if (orgId === platformSettingsStore.INSTANCE_SCOPE_ORG_ID) {
        return res.status(404).json({ error: 'not_found' });
      }
      const { key } = req.params;
      const { value } = req.body || {};
      // VAULT-INTEG P14 slice 1: shape/constraint validation (boolean, or now
      // string/number/enum per the entry's declared type) lives in ONE place
      // — platformCapabilities.validateSettingValue(), enforced inside
      // setOrgSetting() below — rather than a boolean-only pre-check here.
      if (value === undefined || value === null) {
        return res.status(400).json({ error: 'value is required' });
      }
      // VULCAN: weakening an approval control (STEP_UP_ENFORCE off) needs a live step-up token;
      // tightening it never does.
      if (flagChangeNeedsStepUp(key, value) && !requireGovernanceStepUp(req, res, `Changing ${key}`)) return;
      // Provider parity: DEFAULT_CHAT_PROVIDER accepts only a provider this org has connected.
      if (key === 'DEFAULT_CHAT_PROVIDER') {
        const check = await checkDefaultChatProviderConnected(orgId, value);
        if (!check.valid) return res.status(400).json({ error: check.reason });
      }
      const result = platformSettingsStore.setOrgSetting(voltDb, orgId, key, value, {
        actorId: req.user?.id,
        actorLabel: req.user?.email || req.user?.id,
      });
      const effective = platformSettingsStore.getEffectiveFlag(voltDb, orgId, key);
      auditOp('platform.settings.flag.updated', {
        org_id: orgId, key, old_value: result.old_value, new_value: result.new_value, actor_id: req.user?.id,
      }, { from: `human.${req.user?.id || 'unknown'}` });
      return res.json({ ok: true, ...result, effective });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  };
}

module.exports = { createFlagPatchHandler };
