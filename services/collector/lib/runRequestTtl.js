'use strict';

/**
 * runRequestTtl.js: CLI-QUOXON-13 (owner feedback: run request expiry was hard-coded, with no setting).
 *
 * One org setting, `run_request_ttl_min`: how long a run request sent to a slot no person holds (decided by an org
 * OWNER, QUOXIDENTITY AS-10e) stays open. Unset keeps the built-in defaults (owner-routed 15 min, holder-routed 10
 * min); a set value applies to owner-routed requests only. Holder-routed requests keep their fixed 10 minutes.
 *
 *   GET /api/v1/approvalsq/run-ttl   human org admin only (`quox approvals run-ttl`)
 *   PUT /api/v1/approvalsq/run-ttl   human org admin only (`quox approvals run-ttl set <minutes>`), audited (AEE)
 *
 * Mirrors the call-me policy (approvalsqRoutes.js): the same plugin_storage table, the same requireHumanAdmin gate
 * (agent identities and service keys are refused), the org from the verified caller only, every change witnessed.
 * No licence gate: run requests are not a QuoxVoice feature. Bad input is rejected, never clamped.
 */

const { RUN_REQUEST_TTL_MS, OWNER_RUN_REQUEST_TTL_MS } = require('./slotRunRequests.js');

const RUN_TTL_MIN_MINUTES = 5;
const RUN_TTL_MAX_MINUTES = 240;
// plugin_storage row: not a licensable plugin id, so the generic storage routes refuse users (402) for it.
const RUN_TTL_PLUGIN_ID = 'approvalsq';
const RUN_TTL_KEY = 'run_request.ttl';
const MINUTE_MS = 60 * 1000;

function validMinutes(n) {
  return Number.isInteger(n) && n >= RUN_TTL_MIN_MINUTES && n <= RUN_TTL_MAX_MINUTES;
}

/** The stored minutes, or null when unset or not a valid value (a bad stored value never shortens or stretches). */
function storedMinutes(raw) {
  const n = raw && typeof raw === 'object' ? raw.run_request_ttl_min : undefined;
  return validMinutes(n) ? n : null;
}

/** Validate a PUT body. -> { changes: { run_request_ttl_min } } | { error }. */
function parseRunTtlChange(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (!('run_request_ttl_min' in b)) return { error: 'run_request_ttl_min is required' };
  if (!validMinutes(b.run_request_ttl_min)) {
    return { error: `run_request_ttl_min must be whole minutes between ${RUN_TTL_MIN_MINUTES} and ${RUN_TTL_MAX_MINUTES}` };
  }
  return { changes: { run_request_ttl_min: b.run_request_ttl_min } };
}

/** The expiry window (ms) for an owner-routed run request given the stored setting. */
function ownerRunTtlMs(raw) {
  const n = storedMinutes(raw);
  return n === null ? OWNER_RUN_REQUEST_TTL_MS : n * MINUTE_MS;
}

/**
 * Read the org setting and resolve the owner-routed window. A read failure keeps the default (the request still
 * opens, with the built-in 15 minutes) and is logged, never swallowed silently.
 */
function resolveOwnerRunTtlMs(readSetting, orgId) {
  let raw = null;
  try { raw = typeof readSetting === 'function' ? readSetting(orgId) : null; } catch (err) {
    console.warn(`[RunRequestTtl] setting read failed for ${orgId}, using the default: ${err && err.message}`);
    raw = null;
  }
  return ownerRunTtlMs(raw);
}

function view(raw) {
  const n = storedMinutes(raw);
  return {
    run_request_ttl_min: n,
    owner_routed_min: n === null ? OWNER_RUN_REQUEST_TTL_MS / MINUTE_MS : n,
    holder_routed_min: RUN_REQUEST_TTL_MS / MINUTE_MS,
    default_owner_routed_min: OWNER_RUN_REQUEST_TTL_MS / MINUTE_MS,
    min: RUN_TTL_MIN_MINUTES,
    max: RUN_TTL_MAX_MINUTES,
  };
}

function registerRunTtlRoutes(app, { auth, requireHumanAdmin, readSetting, writeSetting, emit }) {
  const orgOf = (req) => (req.user && req.user.org_id) || null;
  app.get('/api/v1/approvalsq/run-ttl', auth(), (req, res) => {
    if (!requireHumanAdmin(req, res)) return;
    const orgId = orgOf(req);
    if (!orgId) return res.status(400).json({ error: 'org_required' });
    let raw;
    try { raw = readSetting(orgId); } catch { return res.status(503).json({ error: 'Setting store not available' }); }
    return res.json({ setting: view(raw) });
  });
  app.put('/api/v1/approvalsq/run-ttl', auth(), (req, res) => {
    if (!requireHumanAdmin(req, res)) return;
    const orgId = orgOf(req);
    if (!orgId) return res.status(400).json({ error: 'org_required' });
    const parsed = parseRunTtlChange(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    let raw;
    try { raw = readSetting(orgId); } catch { return res.status(503).json({ error: 'Setting store not available' }); }
    const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const next = { ...base, ...parsed.changes };
    try { writeSetting(orgId, next); } catch { return res.status(503).json({ error: 'Setting store not available' }); }
    try {
      emit('approvalsq.run_ttl.changed', orgId, {
        changed: parsed.changes,
        before_min: storedMinutes(base),
        after_min: parsed.changes.run_request_ttl_min,
      }, req.user.email || req.user.id || 'unknown');
    } catch { /* audit failure is accounted inside the emitter */ }
    return res.json({ ok: true, setting: view(next) });
  });
}

module.exports = {
  registerRunTtlRoutes, parseRunTtlChange, ownerRunTtlMs, resolveOwnerRunTtlMs,
  RUN_TTL_MIN_MINUTES, RUN_TTL_MAX_MINUTES, RUN_TTL_PLUGIN_ID, RUN_TTL_KEY,
};
