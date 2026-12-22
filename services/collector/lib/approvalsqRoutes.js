/**
 * ApprovalsQ collector routes (QVOICE-OUTBOUND #521 P1).
 *
 *   GET  /api/v1/approvalsq/escalations              user bearer, org-scoped
 *   POST /api/v1/approvalsq/escalations/:id/outcome  SERVICE KEY only (bridge callback)
 *
 * Neither route touches an approval item. The outcome route only records what
 * a phone call reported; the human already decided (or did not) on the call.
 * Auth is the collector default-deny gate plus the per-route middleware passed
 * in as `auth`; nothing here is allowlisted as public.
 */

'use strict';

const { normalizePolicy } = require('./approvalsqPolicy.js');

const HHMM = /^(\d{1,2}):(\d{2})$/;
function validHHMM(s) {
  const m = typeof s === 'string' ? HHMM.exec(s.trim()) : null;
  return Boolean(m && Number(m[1]) <= 23 && Number(m[2]) <= 59);
}
function padHHMM(s) {
  const [h, m] = s.trim().split(':');
  return `${h.padStart(2, '0')}:${m}`;
}

/**
 * Validate a call-me change request. Returns { changes } or { error }.
 * Only `enabled`, `age_threshold_minutes`, `quiet_hours.{start,end}`,
 * `questions` (QUOX-VOICE-OUTBOUND P6: ring about `quox ask --call` cards) and
 * `ring_now` (ring on the next check, no age wait) can be changed here; every other policy field (destination, tier, retries) is left
 * exactly as stored. Bad input is rejected, never clamped.
 */
function parseCallMeChange(body) {
  const b = body && typeof body === 'object' ? body : {};
  const changes = {};
  if ('enabled' in b) {
    if (typeof b.enabled !== 'boolean') return { error: 'enabled must be true or false' };
    changes.enabled = b.enabled;
  }
  if ('questions' in b) {
    if (typeof b.questions !== 'boolean') return { error: 'questions must be true or false' };
    changes.questions = b.questions;
  }
  if ('ring_now' in b) {
    if (typeof b.ring_now !== 'boolean') return { error: 'ring_now must be true or false' };
    changes.ring_now = b.ring_now;
  }
  if ('age_threshold_minutes' in b) {
    const n = b.age_threshold_minutes;
    if (!Number.isInteger(n) || n < 1 || n > 1440) return { error: 'age_threshold_minutes must be an integer 1-1440' };
    changes.age_threshold_minutes = n;
  }
  if ('quiet_hours' in b) {
    const q = b.quiet_hours;
    if (!q || !validHHMM(q.start) || !validHHMM(q.end)) return { error: 'quiet_hours needs start and end as HH:MM' };
    changes.quiet_hours = { start: padHHMM(q.start), end: padHHMM(q.end) };
  }
  if (Object.keys(changes).length === 0) return { error: 'nothing to change' };
  return { changes };
}

function registerApprovalsqRoutes(app, { getStore, auth, callMe }) {
  // Call-me policy (owner/admin switch for the stale-approval phone watcher).
  // Human org admin only (agents and service keys are refused), org from the
  // verified caller only, every write audited. Only a narrow set of fields can
  // change; the rest of the stored policy is preserved byte for byte.
  if (callMe) {
    // Same entitlement gate as the plugin-storage routes (requirePluginStorageOrg),
    // pointed at the quox-voice plugin: unlicensed org -> 402 LICENSE_REQUIRED.
    const licence = (req, res, next) => {
      // Refuse non-humans first (403), so a service key never reaches the storage gate's org rules.
      if (!callMe.requireHumanAdmin(req, res)) return undefined;
      if (!callMe.pluginStorageOrg) return next();
      req.params = { ...req.params, pluginId: 'quox-voice' };
      return callMe.pluginStorageOrg(req, res, next);
    };
    const orgOf = (req) => (req.user && req.user.org_id) || null;
    const view = (raw) => {
      const p = normalizePolicy(raw);
      return {
        enabled: p.enabled,
        age_threshold_minutes: p.age_threshold_minutes,
        quiet_hours: p.quiet_hours,
        min_tier: p.min_tier,
        destination_configured: Boolean(p.destination_number),
        questions: p.questions,
        ring_now: p.ring_now,
      };
    };
    app.get('/api/v1/approvalsq/call-me', auth(), licence, (req, res) => {
      if (!callMe.requireHumanAdmin(req, res)) return;
      const orgId = orgOf(req);
      if (!orgId) return res.status(400).json({ error: 'org_required' });
      let raw;
      try { raw = callMe.readPolicy(orgId); } catch { return res.status(503).json({ error: 'Policy store not available' }); }
      return res.json({ policy: view(raw), watcher: callMe.watcherStatus() });
    });
    app.put('/api/v1/approvalsq/call-me', auth(), licence, (req, res) => {
      if (!callMe.requireHumanAdmin(req, res)) return;
      const orgId = orgOf(req);
      if (!orgId) return res.status(400).json({ error: 'org_required' });
      const parsed = parseCallMeChange(req.body);
      if (parsed.error) return res.status(400).json({ error: parsed.error });
      let raw;
      try { raw = callMe.readPolicy(orgId); } catch { return res.status(503).json({ error: 'Policy store not available' }); }
      const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const next = { ...base, ...parsed.changes };
      if (parsed.changes.quiet_hours) next.quiet_hours = { ...(base.quiet_hours || {}), ...parsed.changes.quiet_hours };
      try { callMe.writePolicy(orgId, next); } catch { return res.status(503).json({ error: 'Policy store not available' }); }
      try {
        callMe.emit('approvalsq.call_me.policy_changed', orgId, {
          changed: parsed.changes,
          enabled_before: normalizePolicy(base).enabled,
          enabled_after: normalizePolicy(next).enabled,
        }, req.user.email || req.user.id || 'unknown');
      } catch { /* audit failure is accounted inside the emitter */ }
      return res.json({ ok: true, policy: view(next), watcher: callMe.watcherStatus() });
    });
  }

  app.get('/api/v1/approvalsq/escalations', auth(), (req, res) => {
    const store = getStore();
    if (!store) return res.status(503).json({ error: 'Escalation ledger not available' });
    // Org comes from the verified caller, never from a client-supplied value.
    // A service caller (no user) must name the org explicitly.
    const orgId = (req.user && (req.user.org_id || req.user.orgId)) ||
      (req.service === true && typeof req.query.org_id === 'string' ? req.query.org_id : null);
    if (!orgId) return res.status(400).json({ error: 'org_required' });
    return res.json({ escalations: store.listRecent(orgId, req.query.limit) });
  });

  app.post('/api/v1/approvalsq/escalations/:id/outcome', auth(), (req, res) => {
    if (req.service !== true) return res.status(403).json({ error: 'service_key_required' });
    const store = getStore();
    if (!store) return res.status(503).json({ error: 'Escalation ledger not available' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = store.recordOutcome(req.params.id, {
      outcome: body.outcome,
      decision: body.decision,
      call_sid: body.call_sid,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    return res.json({ ok: true, escalation: result.escalation });
  });
}

module.exports = { registerApprovalsqRoutes, parseCallMeChange };
