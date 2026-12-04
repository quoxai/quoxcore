'use strict';

/**
 * QUOXPROPOSALS P1: the dispatch outbox, read only (what `quox proposals dispatches` drives).
 *
 *   GET /api/v1/proposals/dispatches   ?status=pending|claimed|acked|failed|retired
 *
 * Org scoped the same way as the P0 routes (resolveCallerOrgId: the verified token, a header only
 * for the service key). Any live org member, agent or the service key may read; it never claims,
 * requeues or rewrites a row. Mounted in server.js BEFORE lib/proposals/routes.js so the P0
 * `/api/v1/proposals/:id` route never captures "dispatches".
 */

const S = require('./store.js');
const { ctxFrom, defaultLiveMembership, personLiveGate } = require('./routes.js');
const { resolveCallerOrgId: realResolveCallerOrgId } = require('../callerOrgScope.js');

const PATH = '/api/v1/proposals/dispatches';

function mount(app, deps = {}) {
  const auth = deps.requireServiceOrUserAuth();
  const resolveOrg = deps.resolveCallerOrgId || realResolveCallerOrgId;
  const liveMembership = deps.liveMembership || defaultLiveMembership;
  app.get(PATH, auth, async (req, res) => {
    if (!S.isReady()) return res.status(503).json({ error: 'storage_unavailable' });
    const ctx = ctxFrom(req, resolveOrg);
    if (!ctx.actorKind) return res.status(401).json({ error: 'actor_required' });
    if (!ctx.orgId) return res.status(400).json({ error: 'org_context_required' });
    // QUOXPROPOSALS-SEC: a person must still be a live, active member (any role); agents and the service key skip.
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim() : undefined;
    try {
      return res.json({ dispatches: S.listDispatches(S.handle(), ctx, { status }) });
    } catch (err) {
      if (err instanceof S.ProposalError) return res.status(err.status).json({ error: err.code, message: err.message });
      console.error('[Proposals] dispatches read failed:', err && err.message);
      return res.status(500).json({ error: 'proposals_failed' });
    }
  });
}

module.exports = { PATH, mount };
