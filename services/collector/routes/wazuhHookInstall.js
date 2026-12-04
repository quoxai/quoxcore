/**
 * POST /api/v1/wazuh/integration/install  (WAZ-6)
 * Wire the org's Wazuh manager to Quox alert intake: create (or rotate) the org's alert hook, install the custom-quox
 * integration, add it to ossec.conf (backed up) and restart wazuh-manager. Approval-gated: the response is 202
 * awaiting_approval, and nothing is created or changed until a human approves in the inbox. Mirrors
 * routes/wazuhIndexerCredential.js. Needs an org admin/owner who is a signed-in person, like POST /api/v1/wazuh/hooks.
 * The org is always the authenticated principal's. The body carries { collector_url, level?, label?, host? }, never a
 * secret, and the response never carries one.
 * Not under /api/v1/wazuh/hooks: the unauthenticated receiver there owns POST /:hookId.
 */
'use strict';

const express = require('express');
const { installWazuhHook } = require('../lib/wazuhHookInstall');
const { requireWazuhAdmin } = require('./wazuhGuards.js');

const STATUS_BY_CODE = {
  org_required: 403, lease_required: 403, admin_required: 403, human_required: 403, invalid_input: 400,
  wazuh_host_not_in_fleet: 404, wazuh_fleet_not_loaded: 503, wazuh_fleet_unavailable: 503, wazuh_credential_unavailable: 502,
  wazuh_sudo_refused: 502, wazuh_hook_install_failed: 502, grant_mint_failed: 502, bastion_stdin_unsupported: 502, store_unavailable: 503,
};

function orgOf(req) {
  const o = req.user && (req.user.org_id || req.user.orgId);
  return typeof o === 'string' && o ? o : null;
}

function createWazuhHookInstallRouter(deps = {}) {
  const router = express.Router();
  const run = deps.installWazuhHook || installWazuhHook;
  const requireHuman = (req, res, next) => {
    if (!(req.user && req.user.id)) return res.status(403).json({ error: 'a signed-in person is required', error_code: 'human_required' });
    return next();
  };
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);

  router.post('/install', requireWazuhAdmin, requireHuman, async (req, res) => {
    const u = req.user || {};
    const ctx = {
      orgId: orgOf(req), userId: u.id || null, requestedBy: u.email || u.id || null,
      actorAddress: u.email ? `human.${u.email}` : (u.id ? `human.${u.id}` : undefined),
      emitEnvelope: deps.storeAuditEnvelope ? (e) => deps.storeAuditEnvelope({ ...e, from: `human.${u.id || 'unknown'}`, to: 'agent.argus', corr: `WAZ_${Date.now()}`, payload: { ...(e.payload || {}), org_id: orgOf(req) } }) : undefined,
    };
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const args = { collector_url: str(b.collector_url, 300) };
    if (b.level !== undefined) args.level = typeof b.level === 'number' || typeof b.level === 'string' ? b.level : null;
    if (b.label !== undefined) args.label = str(b.label, 100) ?? null;
    if (b.host !== undefined) args.host = str(b.host, 200);
    let result;
    try { result = await run(args, ctx, deps.installDeps); } catch (err) {
      return res.status(500).json({ error: 'install failed', error_code: 'wazuh_hook_install_failed' });
    }
    if (result && result.pending) {
      return res.status(202).json({
        status: 'awaiting_approval', approval_id: result.approvalId || null, inbox_item_id: result.inbox_item_id || null,
        message: result.message || 'Awaiting human approval before the Wazuh alert hook is installed.',
      });
    }
    if (result && result.success) { const { success, ...rest } = result; return res.json(rest); }
    const code = result && result.error_code;
    return res.status(STATUS_BY_CODE[code] || 403).json({ error: (result && result.error) || 'refused', ...(code ? { error_code: code } : {}), ...(result && result.reason ? { reason: result.reason } : {}) });
  });

  return router;
}

module.exports = { createWazuhHookInstallRouter };
