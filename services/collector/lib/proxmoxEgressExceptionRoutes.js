'use strict';
/**
 * HYPERION-NEXT P12 (owner rule: no env-only switches): the org infra egress exceptions and CIDRs as a VISIBLE
 * instance-admin setting. CLI: `quox admin egress exceptions list|add|remove` and `quox admin egress cidrs`.
 *
 *   GET    /api/v1/admin/egress/exceptions   instance admin: the UNION, each row tagged source env|setting
 *   POST   /api/v1/admin/egress/exceptions   human instance admin + step-up PIN (scope override, always enforced):
 *                                            body { org_id, host_port, reason }; the org must exist (auth says so)
 *   DELETE /api/v1/admin/egress/exceptions   same bar: body { org_id, host_port }; removes a STORE row only. An
 *                                            entry seeded from env PROXMOX_ORG_INFRA_EXCEPTIONS is refused (409)
 *                                            with a plain message: only an operator env edit removes it.
 *   GET    /api/v1/admin/egress/cidrs        instance admin: PROXMOX_ORG_INFRA_CIDRS, read-only (operator topology)
 *   GET    /api/internal/proxmox-egress/exceptions?org_id=   service key only (auth's vault test reads it): that org's
 *                                            STORE entries; 503 when the store is unreadable (auth fails closed)
 *
 * Writes are AEE-witnessed (audit envelope intent platform.proxmox_egress_exception.added|removed). Never from chat:
 * the CLI leaves are class 'never' in scripts/matrix/leaf-policy.mjs.
 */

const STEP_UP_OPTS = Object.freeze({
  scope: 'override',
  alwaysEnforce: true,
  message: 'Changing an organisation infrastructure egress exception must be confirmed by a person with their step-up PIN',
});

const ENV_SEED_NOTE = 'Rows with source "env" come from the env seed PROXMOX_ORG_INFRA_EXCEPTIONS. The `quox admin egress exceptions remove` verb cannot remove them; an operator removes them from the env and recreates the collector and auth.';

function defaultRequireStepUp(...a) { return require('../utils/stepUp.js').requireStepUp(...a); }
function defaultActorType(req) { return require('../utils/actorType.js').deriveActorType(req); }

/**
 * Does orgId exist (and is not deleted) on this instance? Asks auth over the service-key route
 * GET /api/internal/orgs/:orgId/plan. -> true | false (404) | 'unavailable' (anything else). Never true on doubt.
 */
async function defaultOrgExists(orgId, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const key = env.INTERNAL_SERVICE_KEY || '';
  if (!key) return 'unavailable';
  const authUrl = env.AUTH_SERVICE_URL || 'http://auth:3101';
  let r;
  try {
    r = await fetchImpl(`${authUrl}/api/internal/orgs/${encodeURIComponent(orgId)}/plan`, {
      headers: { 'x-service-key': key }, signal: AbortSignal.timeout(4000),
    });
  } catch { return 'unavailable'; }
  if (r.status === 404) return false;
  if (r.status !== 200) return 'unavailable';
  let body = null;
  try { body = await r.json(); } catch { return 'unavailable'; }
  return !!(body && body.org_id === orgId);
}

function createProxmoxEgressExceptionHandlers({
  store = require('./proxmoxEgressExceptionsStore.js'),
  policy = require('./proxmoxEgressPolicy.js'),
  instanceSetting = (key) => {
    const r = require('./configResolver.js').getInstanceSetting(key);
    return { value: r && typeof r.value === 'string' ? r.value : '', source: (r && r.source) || 'env' };
  },
  checkInstanceAdmin,
  orgExists = (orgId) => defaultOrgExists(orgId),
  requireStepUp = defaultRequireStepUp,
  actorType = defaultActorType,
  audit = () => {},
} = {}) {
  const envRows = () => policy.envExceptionRows(instanceSetting(policy.INFRA_EXCEPTIONS_KEY).value);

  async function instanceAdminGate(req, res, { write }) {
    // Human only: an agent identity, a chat turn token or a service key never changes (or reads) this.
    let actor;
    try { actor = actorType(req); } catch { actor = 'unknown'; }
    // A per-turn chat credential (aud / turn_id) is never a person at the keyboard, whatever user it names.
    const turnCredential = !!(req && req.user && (req.user.aud || req.user.turn_id));
    if (actor !== 'human' || turnCredential) {
      res.status(403).json({ success: false, error: 'human_required', message: 'Only a person signed in as an instance admin can use this (never an agent, a chat turn or a service key)' });
      return false;
    }
    let verdict;
    try { verdict = await checkInstanceAdmin(req); } catch { verdict = 'unavailable'; }
    if (verdict === 'unavailable') {
      res.status(503).json({ success: false, error: 'instance_admin_unverifiable', message: 'Could not confirm instance admin right now; nothing was changed. Try again.' });
      return false;
    }
    if (verdict !== 'yes') {
      res.status(403).json({ success: false, error: 'instance_admin_required', message: 'This is an instance setting: an instance admin is required (an org admin is not enough)' });
      return false;
    }
    if (write && !requireStepUp(req, res, STEP_UP_OPTS)) return false;
    return true;
  }

  function parseBody(req, res) {
    const b = req.body || {};
    const orgId = typeof b.org_id === 'string' ? b.org_id.trim() : '';
    const bad = store.orgIdRefusal(orgId);
    if (bad) { res.status(400).json({ success: false, error: 'invalid_org_id', message: bad }); return null; }
    const hp = policy.parseHostPort(typeof b.host_port === 'string' ? b.host_port : '');
    if (!hp) {
      res.status(400).json({ success: false, error: 'invalid_host_port', message: 'host:port must be an IP address or hostname and a port from 1 to 65535 (IPv6 in brackets, e.g. [2001:db8::5]:8006)' });
      return null;
    }
    return { orgId, hp };
  }

  async function list(req, res) {
    if (!(await instanceAdminGate(req, res, { write: false }))) return undefined;
    const fromEnv = envRows().map((r) => ({ ...r, source: 'env', added_by: null, added_at: null, reason: null }));
    const st = store.listExceptions();
    const fromStore = st.rows.map((r) => ({ ...r, source: 'setting' }));
    const body = { success: true, exceptions: [...fromEnv, ...fromStore], note: ENV_SEED_NOTE };
    if (st.corrupt) {
      body.store_error = st.error;
      body.store_note = 'The exceptions store is unreadable, so it grants NO exception (fail closed) until it is fixed. Env rows still apply.';
    }
    return res.json(body);
  }

  async function add(req, res) {
    if (!(await instanceAdminGate(req, res, { write: true }))) return undefined;
    const parsed = parseBody(req, res); if (!parsed) return undefined;
    const { orgId, hp } = parsed;
    const reason = typeof (req.body || {}).reason === 'string' ? req.body.reason.trim() : '';
    if (!reason) return res.status(400).json({ success: false, error: 'reason_required', message: 'a reason is required (it is recorded in the audit trail)' });
    const literal = require('net').isIP(hp.host) !== 0;
    if ((literal && policy.isDeniedIp(hp.host)) || (!literal && policy.isDeniedHostname(hp.host))) {
      return res.status(400).json({ success: false, error: 'never_allowed', message: `${hp.key} is loopback, link-local, metadata or an internal service name: the egress policy never allows it, so an exception cannot be granted` });
    }
    let exists;
    try { exists = await orgExists(orgId); } catch { exists = 'unavailable'; }
    if (exists === 'unavailable') return res.status(503).json({ success: false, error: 'org_check_unavailable', message: 'Could not confirm the organisation exists right now; nothing was changed. Try again.' });
    if (exists !== true) return res.status(404).json({ success: false, error: 'org_not_found', message: `There is no organisation ${orgId} on this instance, so no exception was added` });
    if (envRows().some((r) => r.org_id === orgId && r.host_port === hp.key)) {
      return res.status(409).json({ success: false, error: 'already_in_env', message: `${orgId} ${hp.key} is already granted by the env seed PROXMOX_ORG_INFRA_EXCEPTIONS; nothing was added` });
    }
    const r = store.addException({ orgId, hostPort: hp.key, by: (req.user && req.user.id) || null, reason });
    if (!r.ok) return res.status(500).json({ success: false, error: 'store_write_failed', message: r.error });
    if (r.added) {
      audit({
        type: 'event', from: `human.${(req.user && req.user.id) || 'unknown'}`, to: 'audit.ops',
        intent: 'platform.proxmox_egress_exception.added', corr: `EGRESS_EXC_${Date.now()}`,
        payload: { org_id: orgId, host_port: hp.key, reason: r.row.reason, actor_id: (req.user && req.user.id) || null, step_up: true },
      });
    }
    return res.json({ success: true, added: r.added, exception: { ...r.row, source: 'setting' } });
  }

  async function remove(req, res) {
    if (!(await instanceAdminGate(req, res, { write: true }))) return undefined;
    const parsed = parseBody(req, res); if (!parsed) return undefined;
    const { orgId, hp } = parsed;
    const r = store.removeException({ orgId, hostPort: hp.key });
    if (!r.ok) return res.status(500).json({ success: false, error: 'store_write_failed', message: r.error });
    const inEnv = envRows().some((x) => x.org_id === orgId && x.host_port === hp.key);
    if (r.removed) {
      audit({
        type: 'event', from: `human.${(req.user && req.user.id) || 'unknown'}`, to: 'audit.ops',
        intent: 'platform.proxmox_egress_exception.removed', corr: `EGRESS_EXC_${Date.now()}`,
        payload: { org_id: orgId, host_port: hp.key, actor_id: (req.user && req.user.id) || null, step_up: true },
      });
      const body = { success: true, removed: true, org_id: orgId, host_port: hp.key };
      if (inEnv) body.still_granted_by_env = true;
      return res.json(body);
    }
    if (inEnv) {
      return res.status(409).json({ success: false, error: 'env_seeded', message: `${orgId} ${hp.key} comes from the env seed PROXMOX_ORG_INFRA_EXCEPTIONS, so this verb cannot remove it. An operator removes it from the env and recreates the collector and auth.` });
    }
    return res.status(404).json({ success: false, error: 'not_found', message: `${orgId} has no stored exception for ${hp.key}` });
  }

  async function cidrs(req, res) {
    if (!(await instanceAdminGate(req, res, { write: false }))) return undefined;
    const { value, source } = instanceSetting(policy.INFRA_CIDRS_KEY);
    const entries = String(value || '').split(',').map((x) => x.trim()).filter(Boolean);
    let valid = true;
    try { policy._internals.parseInfraCidrs(value); } catch { valid = false; }
    return res.json({
      success: true, key: policy.INFRA_CIDRS_KEY, source, cidrs: entries, valid,
      note: valid
        ? 'Read-only here: the instance infrastructure networks are operator topology, set in the env (or the instance settings store). Organisation Proxmox connections into them are refused unless an exception is granted.'
        : 'This value is malformed, so every organisation Proxmox connection is refused (fail closed) until an operator fixes it.',
    });
  }

  /** Service key only (mounted behind requireInstanceServiceKey): one org's STORE entries for auth's vault test. */
  function internalForOrg(req, res) {
    const orgId = typeof (req.query || {}).org_id === 'string' ? req.query.org_id : '';
    if (store.orgIdRefusal(orgId)) return res.status(400).json({ error: 'invalid_org_id' });
    let entries;
    try { entries = store.exceptionsForOrg(orgId); } catch (e) {
      return res.status(503).json({ error: 'exceptions_store_unreadable', message: String((e && e.message) || e) });
    }
    return res.json({ org_id: orgId, entries });
  }

  return { list, add, remove, cidrs, internalForOrg };
}

module.exports = { createProxmoxEgressExceptionHandlers, defaultOrgExists, STEP_UP_OPTS, ENV_SEED_NOTE };
