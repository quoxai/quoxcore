/**
 * TRUST-GATE-1.23 — internal live-org enumeration endpoint
 *
 * GET /api/internal/orgs/list
 *
 * Returns the id of every live (non-deleted) org. Added specifically so the
 * collector's memoryConsolidationScheduler can enumerate real tenants instead
 * of hardcoding orgIds=['default'] — before this endpoint existed, only that
 * one hardcoded org ever received server-side memory consolidation.
 *
 * Auth: X-Service-Key (INTERNAL_SERVICE_KEY), same timing-safe pattern used
 * by services/auth/routes/internal-tool-definitions.js. Fails CLOSED when
 * INTERNAL_SERVICE_KEY is not configured.
 */

import { Router } from 'express';
import { getDb } from '../db/index.js';
import { safeCompare } from '../utils/crypto.js';

const router = Router();

function requireInternalAuth(req, res, next) {
  const expectedKey = process.env.INTERNAL_SERVICE_KEY;
  if (!expectedKey) {
    console.error('[SECURITY] INTERNAL_SERVICE_KEY not configured — denying orgs/list request');
    return res.status(401).json({ error: 'Service key not configured' });
  }
  const serviceKey = req.headers['x-service-key'];
  if (serviceKey && safeCompare(serviceKey, expectedKey)) return next();
  return res.status(401).json({ error: 'Unauthorized: invalid service key' });
}

router.use(requireInternalAuth);

router.get('/orgs/list', (req, res) => {
  const db = req.db || getDb();

  let rows;
  try {
    rows = db.prepare('SELECT id FROM orgs WHERE deleted_at IS NULL ORDER BY id').all();
  } catch (err) {
    console.error('[internal-orgs] DB query failed:', err.message);
    return res.status(500).json({ error: 'db_error', message: err.message });
  }

  const orgIds = rows.map(r => r.id);
  return res.json({ ok: true, count: orgIds.length, orgIds });
});

/**
 * GET /api/internal/orgs/:orgId/plan
 * Service-key gated. Returns the org's plan so downstream services can derive
 * entitlement tiers from it (first consumer: the memory service's quota tier
 * sync, quox#571 part 2 — enterprise orgs were silently living under free
 * memory limits because nothing ever carried the plan across).
 */
router.get('/orgs/:orgId/plan', (req, res) => {
  const db = req.db || getDb();
  let row;
  try {
    row = db.prepare('SELECT id, plan, plan_expires_at FROM orgs WHERE id = ? AND deleted_at IS NULL')
      .get(req.params.orgId);
  } catch (err) {
    console.error('[internal-orgs] plan query failed:', err.message);
    return res.status(500).json({ error: 'db_error', message: err.message });
  }
  if (!row) return res.status(404).json({ error: 'org_not_found' });
  return res.json({ ok: true, org_id: row.id, plan: row.plan || 'free', plan_expires_at: row.plan_expires_at || null });
});

/**
 * GET /api/internal/orgs/:orgId/members/:userId
 * QUOXPROPOSALS P5: the collector checks a proposal delegate target before decide() runs: is this
 * user a member of THIS org, with which role, and are they active (membership active, user active,
 * a person rather than an agent identity). Ids and role only, never email or tokens. A user who is
 * not a member of the org is 404, so the answer never reveals membership elsewhere.
 * ?with=status (QUOXIDENTITY AS-20) adds membership_active, user_active and actor_type (human|agent|other).
 */
router.get('/orgs/:orgId/members/:userId', (req, res) => {
  const db = req.db || getDb();
  let row;
  try {
    row = db.prepare(`SELECT m.role AS role, m.status AS membership_status, u.status AS user_status,
        u.deleted_at AS deleted_at, COALESCE(u.actor_type, 'human') AS actor_type
      FROM org_memberships m JOIN users u ON u.id = m.user_id
      JOIN orgs o ON o.id = m.org_id AND o.deleted_at IS NULL
      WHERE m.org_id = ? AND m.user_id = ?`).get(req.params.orgId, req.params.userId);
  } catch (err) {
    console.error('[internal-orgs] member query failed:', err.message);
    return res.status(500).json({ error: 'db_error' });
  }
  if (!row) return res.status(404).json({ error: 'not_a_member' });
  const active = row.membership_status === 'active' && row.user_status === 'active' && !row.deleted_at && row.actor_type === 'human';
  if (req.query && req.query.with === 'status') {
    // QUOXIDENTITY AS-20: a scheduled slot message authored by an agent or resident login is checked against ITS
    // membership and user, not the person-only `active` above (whose meaning is unchanged). Booleans and one actor
    // type only; any actor type other than human or agent reads as 'other'.
    const actorType = row.actor_type === 'human' || row.actor_type === 'agent' ? row.actor_type : 'other';
    return res.json({
      ok: true, org_id: req.params.orgId, user_id: req.params.userId, role: row.role, active,
      membership_active: row.membership_status === 'active', user_active: row.user_status === 'active' && !row.deleted_at, actor_type: actorType,
    });
  }
  return res.json({ ok: true, org_id: req.params.orgId, user_id: req.params.userId, role: row.role, active });
});

/**
 * GET /api/internal/orgs/:orgId/owners/count
 * QUOXIDENTITY AS-10(e): a run request sent to a slot no person holds is decided by an org OWNER. The collector asks
 * here whether this org has any owner who could decide it (an active human owner: membership active, user active,
 * not deleted, actor_type human), and refuses to open one when there is none. A count only, never ids or emails.
 * An unknown or deleted org is 404.
 */
router.get('/orgs/:orgId/owners/count', (req, res) => {
  const db = req.db || getDb();
  let org; let row;
  try {
    org = db.prepare('SELECT id FROM orgs WHERE id = ? AND deleted_at IS NULL').get(req.params.orgId);
    if (org) {
      row = db.prepare(`SELECT COUNT(*) AS n FROM org_memberships m JOIN users u ON u.id = m.user_id
        WHERE m.org_id = ? AND m.role = 'owner' AND m.status = 'active' AND u.status = 'active'
          AND u.deleted_at IS NULL AND COALESCE(u.actor_type, 'human') = 'human'`).get(req.params.orgId);
    }
  } catch (err) {
    console.error('[internal-orgs] owner count query failed:', err.message);
    return res.status(500).json({ error: 'db_error' });
  }
  if (!org) return res.status(404).json({ error: 'org_not_found' });
  return res.json({ ok: true, org_id: req.params.orgId, active_owners: row ? row.n : 0 });
});

/**
 * GET /api/internal/orgs/:orgId/deciders/count
 * QINTEL-R1: a proposal drafted on a person's behalf may be decided by them alone only when they are the org's ONE
 * active human owner or admin. The collector asks here, live, how many such people the org has (membership active,
 * user active, not deleted, actor_type human, role owner or admin). A count only, never ids or emails. Unknown or
 * deleted org is 404.
 */
router.get('/orgs/:orgId/deciders/count', (req, res) => {
  const db = req.db || getDb();
  let org; let row;
  try {
    org = db.prepare('SELECT id FROM orgs WHERE id = ? AND deleted_at IS NULL').get(req.params.orgId);
    if (org) {
      row = db.prepare(`SELECT COUNT(*) AS n FROM org_memberships m JOIN users u ON u.id = m.user_id
        WHERE m.org_id = ? AND LOWER(TRIM(m.role)) IN ('owner', 'admin') AND m.status = 'active' AND u.status = 'active'
          AND u.deleted_at IS NULL AND COALESCE(u.actor_type, 'human') = 'human'`).get(req.params.orgId);
    }
  } catch (err) {
    console.error('[internal-orgs] decider count query failed:', err.message);
    return res.status(500).json({ error: 'db_error' });
  }
  if (!org) return res.status(404).json({ error: 'org_not_found' });
  return res.json({ ok: true, org_id: req.params.orgId, active_deciders: row ? row.n : 0 });
});

export default router;
