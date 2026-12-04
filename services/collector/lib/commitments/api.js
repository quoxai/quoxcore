'use strict';

/**
 * Commitments HTTP surface: /api/v1/commitments (AQ-9H LADON Phase 1a, plan v6.2 sections
 * 3.1.1, 3.8 and 3.10).
 *
 *   GET  /api/v1/commitments                 the principal's commitments (filters below);
 *                                            a caller with no person gets org COUNTS only
 *   GET  /api/v1/commitments/export          the principal's own rows, closed included, with
 *                                            history (`quox commitments export`); ?since=
 *   GET  /api/v1/commitments/:id             one commitment with its verbatim line;
 *                                            ?history=1 adds the history rows
 *   POST /api/v1/commitments                 human add (`quox commitments add`, dashboard):
 *                                            lands open; source_ref + source_quote required
 *   POST /api/v1/commitments/:id/transition  human transition {to, reason?, evidence_ref?}
 *                                            (`quox commitments confirm|done|drop`, the
 *                                            dashboard row control), via applyTransition
 *   POST /api/v1/commitments/:id/resolve     COMMANDERQ P8 compatibility: agent_promise rows
 *                                            only (fulfilled | escalated | cancelled)
 *
 * The principal comes ONLY from the authenticated user (req.user.id) or a trusted delegation
 * invocation set server-side on the request (req.delegationInvocation, Q-ORCH GW-P0; read
 * defensively, it may not exist yet). A principal named in the body or query is 400. The
 * x-org-id service path with neither reads counts only, never personal content (3.10).
 * add and transition refuse a non-human principal (403): agents propose through the tools.
 *
 * Fail-closed at init like lib/calendarq/api.js: a missing auth or org resolver throws.
 */

const store = require('./store.js');
const { applyTransition } = require('./transitions.js');
// The one principal classifier, loaded container-safe (services/shared in the tree, /app/services-shared in the image).
const { isNonHumanPrincipal } = require('../../utils/actorType.js');

const BODY_PRINCIPAL_KEYS = ['principal_user_id', 'principal', 'principalUserId', 'user_id', 'userId'];

function statusOf(e) { return (e && Number.isInteger(e.status)) ? e.status : 500; }

/** 400 when the request tries to name a principal itself. */
function namesPrincipal(req) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const q = req.query && typeof req.query === 'object' ? req.query : {};
  return BODY_PRINCIPAL_KEYS.some((k) => Object.prototype.hasOwnProperty.call(b, k) || Object.prototype.hasOwnProperty.call(q, k));
}

/** { principal, actorKind, actorId } from the authenticated request only. */
function principalOf(req) {
  if (req.user && typeof req.user.id === 'string' && req.user.id) {
    const nonHuman = isNonHumanPrincipal(req);
    return { principal: req.user.id, actorKind: nonHuman ? 'agent' : 'human', actorId: nonHuman ? `agent.${String(req.user.agent_id || 'unknown').toLowerCase()}` : req.user.id };
  }
  const inv = req.delegationInvocation && typeof req.delegationInvocation === 'object' ? req.delegationInvocation : null;
  if (req.service && inv && typeof inv.initiating_user_id === 'string' && inv.initiating_user_id) {
    return { principal: inv.initiating_user_id, actorKind: 'service', actorId: `service.${String(req.serviceAgent || 'collector')}` };
  }
  return { principal: null, actorKind: req.service ? 'service' : null, actorId: null };
}

function registerCommitmentsRoutes(app, deps = {}) {
  if (typeof deps.requireAuth !== 'function') throw new Error('registerCommitmentsRoutes requires deps.requireAuth');
  if (typeof deps.resolveOrgId !== 'function') throw new Error('registerCommitmentsRoutes requires deps.resolveOrgId');
  const { requireAuth, resolveOrgId } = deps;

  const wrap = (handler) => async (req, res) => {
    try {
      if (namesPrincipal(req)) return res.status(400).json({ error: 'principal_not_accepted', message: 'the principal comes from your sign-in, never from the request' });
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(401).json({ error: 'unauthenticated' });
      const who = principalOf(req);
      // VULCAN 2026-11-10: on the service path the person comes from the invocation and the org from x-org-id/query;
      // they must agree, so a service caller cannot pair one org's invocation with another org id.
      if (who.actorKind === 'service' && who.principal) {
        const inv = req.delegationInvocation;
        if (!inv || String(inv.org_id || '') !== String(orgId)) return res.status(403).json({ error: 'invocation_org_mismatch', message: 'the delegation does not belong to this organisation' });
      }
      const { status, json } = await handler(req, { orgId, ...who });
      return res.status(status).json(json);
    } catch (e) {
      const s = statusOf(e);
      if (s >= 500) console.error('[commitments] route error:', e && e.message);
      return res.status(s).json(s >= 500 ? { error: 'commitments_write_failed' } : { error: e.code || 'bad_request', message: e.message });
    }
  };
  const needPrincipal = (c) => (c.principal ? null : { status: 400, json: { error: 'principal_required', message: 'no person on this request: commitments are per person' } });
  const needHuman = (c) => (c.actorKind === 'human' ? null : { status: 403, json: { error: 'human_required', message: 'only a person can do this; an agent proposes and asks through an approval card' } });

  app.get('/api/v1/commitments', requireAuth, wrap(async (req, c) => {
    if (!c.principal) return { status: 200, json: { count_only: true, counts: store.countByStatus(c.orgId) } };
    const q = req.query || {};
    const rows = store.listCommitments({ orgId: c.orgId, principalUserId: c.principal }, {
      status: typeof q.status === 'string' && q.status ? q.status.split(',') : undefined,
      direction: typeof q.direction === 'string' && q.direction ? q.direction : undefined,
      dueBefore: typeof q.due_before === 'string' && q.due_before ? q.due_before : undefined,
      counterpartyContactId: typeof q.with === 'string' && q.with ? q.with : undefined,
      includeClosed: q.all === '1' || q.all === 'true',
    });
    return { status: 200, json: { count: rows.length, commitments: rows } };
  }));

  // Registered before /:id so `export` is never read as a commitment id.
  app.get('/api/v1/commitments/export', requireAuth, wrap(async (req, c) => {
    const np = needPrincipal(c); if (np) return np;
    const q = req.query || {};
    const out = store.exportCommitments({ orgId: c.orgId, principalUserId: c.principal }, { since: typeof q.since === 'string' ? q.since : undefined });
    return { status: 200, json: { exported_at: new Date().toISOString(), since: out.since, count: out.commitments.length, commitments: out.commitments } };
  }));

  app.get('/api/v1/commitments/:id', requireAuth, wrap(async (req, c) => {
    const np = needPrincipal(c); if (np) return np;
    const scope = { orgId: c.orgId, principalUserId: c.principal };
    const row = store.getCommitment(scope, req.params.id);
    if (!row) return { status: 404, json: { error: 'not_found' } };
    const out = { commitment: row };
    if (req.query && (req.query.history === '1' || req.query.history === 'true')) out.history = store.getHistory(scope, req.params.id);
    return { status: 200, json: out };
  }));

  app.post('/api/v1/commitments', requireAuth, wrap(async (req, c) => {
    const np = needPrincipal(c); if (np) return np;
    const nh = needHuman(c); if (nh) return nh;
    const row = store.addCommitment({ orgId: c.orgId, principalUserId: c.principal, actor: { id: c.actorId, kind: 'human' } }, req.body || {});
    return { status: 201, json: { commitment: row } };
  }));

  app.post('/api/v1/commitments/:id/transition', requireAuth, wrap(async (req, c) => {
    const np = needPrincipal(c); if (np) return np;
    const nh = needHuman(c); if (nh) return nh;
    const b = req.body || {};
    const r = applyTransition({
      orgId: c.orgId, principalUserId: c.principal, commitmentId: req.params.id, to: b.to,
      reason: b.reason, evidenceRef: b.evidence_ref, actor: { id: c.actorId, kind: 'human' }, via: 'rest',
    });
    if (!r.ok) {
      const code = { not_found: 404, illegal_transition: 409, conflict: 409, human_required: 403, not_principal: 403 }[r.error] || 400;
      return { status: code, json: r };
    }
    return { status: 200, json: { ok: true, from: r.from, status: r.status, commitment: r.commitment } };
  }));

  // COMMANDERQ P8 compatibility (the P8 tools themselves run in-process, lib/commitments/p8Wrappers.js).
  app.post('/api/v1/commitments/:id/resolve', requireAuth, wrap(async (req, c) => {
    const np = needPrincipal(c); if (np) return np;
    const p8 = require('./p8Wrappers.js');
    const b = req.body || {};
    const r = await p8.resolveAgentPromise({ orgId: c.orgId, userId: c.principal, agentId: c.actorKind === 'human' ? 'person' : 'quox' },
      { commitment_id: req.params.id, status: b.status, note: b.note },
      { actor: { id: c.actorId, kind: c.actorKind === 'human' ? 'human' : (c.actorKind || 'agent') } });
    if (!r.ok) return { status: r.error === 'not_found' ? 404 : 400, json: r };
    return { status: 200, json: r };
  }));
}

module.exports = { registerCommitmentsRoutes, principalOf, namesPrincipal };
