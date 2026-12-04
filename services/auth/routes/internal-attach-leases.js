/**
 * QUOXIDENTITY AS-20 live defect (VULCAN-approved): GET /api/internal/agent-attach/leases/:leaseId?org_id=
 *
 * Service-key (X-Service-Key) read of ONE attach lease's liveness, for the collector's live-session status write
 * (services/collector/lib/attachLeaseLiveness.js): an attached session may set its own status only while its lease is
 * active, and lease state lives here (agent_attach_leases), not on the collector. A released, expired or taken-over
 * lease answers active:false even though its attach JWT has not run out yet.
 *
 * Org-scoped: a lease of another org is the same 404 as an unknown lease. Staleness is applied lazily first
 * (getLease), exactly as every other lease read. Answers only { id, org_id, agent_id, state, active }, plus
 * session_label and holder_user_id with ?include=session_label (AS-25, 2026-11-27).
 */
import { Router } from 'express';
import { getDb } from '../db/index.js';
import { safeCompare } from '../utils/crypto.js';
import { getLease } from '../lib/agentAttachStore.js';

const router = Router();

function requireServiceKey(req, res, next) {
  const expected = process.env.INTERNAL_SERVICE_KEY;
  if (!expected) return res.status(401).json({ error: 'Service key not configured' });
  const k = req.headers['x-service-key'];
  if (k && safeCompare(k, expected)) return next();
  return res.status(401).json({ error: 'Unauthorized: invalid service key' });
}

/**
 * -> { id, org_id, agent_id, state, active } for a lease of orgId, or null (unknown, or another org's). withSession
 * (AS-25, 2026-11-27) adds session_label (the session the lease was attached in) and holder_user_id (the person who
 * attached it), only while it is active (both null otherwise), so the collector binds an attached session's status
 * write to its own register row and its own person.
 */
export function leaseLiveness(db, { orgId, leaseId, withSession = false }) {
  if (!orgId || !leaseId) return null;
  const lease = getLease(db, leaseId);
  if (!lease || lease.org_id !== orgId) return null;
  const active = lease.state === 'active';
  const out = { id: lease.id, org_id: lease.org_id, agent_id: lease.agent_id, state: lease.state, active };
  if (withSession) {
    out.session_label = active && typeof lease.session_label === 'string' ? lease.session_label : null;
    out.holder_user_id = active && typeof lease.holder_user_id === 'string' ? lease.holder_user_id : null;
  }
  return out;
}

router.get('/agent-attach/leases/:leaseId', requireServiceKey, (req, res) => {
  const orgId = String(req.query.org_id || req.headers['x-org-id'] || '').trim();
  if (!orgId) return res.status(400).json({ error: 'missing_org_id', message: 'org_id query param or x-org-id header required' });
  try {
    const out = leaseLiveness(req.db || getDb(), { orgId, leaseId: String(req.params.leaseId || ''), withSession: req.query.include === 'session_label' });
    if (!out) return res.status(404).json({ error: 'lease_not_found' });
    return res.json(out);
  } catch (err) {
    console.error('[internal-attach-leases] lookup failed:', err.message);
    return res.status(500).json({ error: 'db_error' });
  }
});

export default router;
