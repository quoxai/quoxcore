'use strict';

/**
 * LUCID-INTELLIGENCE LI-1 World Model HTTP surface (what `quox lucid goals` drives).
 *
 *   GET    /api/v1/lucid/intelligence/world              ?kind= &lifecycle=active|archived|all &status=
 *   POST   /api/v1/lucid/intelligence/world              { kind, scope?: 'user'|'org', ...fields }
 *   GET    /api/v1/lucid/intelligence/world/export       everything I can see, with history (people only)
 *   DELETE /api/v1/lucid/intelligence/world/mine         { confirm: 'erase' } erase my personal entities (people only)
 *   GET    /api/v1/lucid/intelligence/world/:id
 *   PATCH  /api/v1/lucid/intelligence/world/:id          { patch: {...}, expect_version? }
 *   POST   /api/v1/lucid/intelligence/world/:id/confirm  people only
 *   POST   /api/v1/lucid/intelligence/world/:id/archive  people only
 *   POST   /api/v1/lucid/intelligence/world/:id/restore  people only
 *   GET    /api/v1/lucid/intelligence/world/:id/history
 *   GET    /api/v1/lucid/intelligence/insights          LI-2 shadow insights I can see (?status= &retracted=1)
 *   GET    /api/v1/lucid/intelligence/insights/status   the shadow worker's health for my org
 *   GET    /api/v1/lucid/intelligence/insights/:id
 *   POST   /api/v1/lucid/intelligence/insights/:id/links/:goalId   accept|reject a proposed link {decision}  (mountLinkDecisions)
 *   POST   /api/v1/lucid/intelligence/insights/:id/feedback          LI-4 a person's verdict {verdict: useful|not_useful|wrong, note?}  (mountLinkDecisions)
 *
 * The org comes from the authenticated request (resolveSlotOrgId), the actor kind from the
 * CREDENTIAL CLASS (deriveActorType: agent markers win over human, fail-closed), and the user
 * from the token. Nothing in the body or query can set any of them.
 */

const W = require('./worldStore.js');
const I = require('./insightStore.js');
const Reasoner = require('./insightReasoner.js');
const { deriveActorType } = require('../../../utils/actorType.js');

const BASE = '/api/v1/lucid/intelligence/world';
const INSIGHTS = '/api/v1/lucid/intelligence/insights';

// Same admin rule as the LUCID routes: the JWT role is surfaced as req.user.dashboardRole.
const isAdminUser = (req) => !!(req && req.user && ['admin', 'owner'].includes(String(req.user.dashboardRole || req.user.role || '').toLowerCase()));

function ctxFrom(req, resolveSlotOrgId) {
  const orgId = resolveSlotOrgId(req);
  const actorKind = deriveActorType(req);
  const u = req.user || {};
  const userId = u.id || u.sub || u.user_id || null;
  return {
    orgId: typeof orgId === 'string' ? orgId : null,
    userId: userId ? String(userId) : null,
    actorKind,
    actorId: actorKind === 'agent' ? String(u.agent_id || u.attach_lease_id || 'agent') : (userId ? String(userId) : 'service'),
    // An agent acting with a person's token never inherits their admin rights.
    isAdmin: actorKind === 'human' && isAdminUser(req),
  };
}

function send(res, fn) {
  try {
    return res.json(fn());
  } catch (err) {
    if (err instanceof W.WorldError) return res.status(err.status).json({ error: err.code, message: err.message });
    console.error('[LUCID world] error:', err && err.message);
    return res.status(500).json({ error: 'world_model_failed' });
  }
}

function helpers({ requireServiceOrUserAuth, resolveSlotOrgId }) {
  const auth = requireServiceOrUserAuth();
  const ready = (res) => {
    if (!W.isReady()) { res.status(503).json({ error: 'storage_unavailable' }); return false; }
    return true;
  };
  const withCtx = (handler) => (req, res) => {
    if (!ready(res)) return undefined;
    const ctx = ctxFrom(req, resolveSlotOrgId);
    if (!ctx.orgId) return res.status(400).json({ error: 'org_context_required' });
    if (!ctx.actorKind) return res.status(401).json({ error: 'actor_required' });
    return send(res, () => handler(ctx, req));
  };
  // LI-4 tiers: same as withCtx, but awaits prep(ctx) first (never fails the request; prep swallows its own errors).
  const withCtxAfter = (prep, handler) => async (req, res) => {
    if (!ready(res)) return undefined;
    const ctx = ctxFrom(req, resolveSlotOrgId);
    if (!ctx.orgId) return res.status(400).json({ error: 'org_context_required' });
    if (!ctx.actorKind) return res.status(401).json({ error: 'actor_required' });
    try { await prep(ctx); } catch { /* prep failures read as not entitled downstream */ }
    return send(res, () => handler(ctx, req));
  };
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  return { auth, withCtx, withCtxAfter, str };
}

function mount(app, deps) {
  const { auth, withCtx, str } = helpers(deps);

  app.get(BASE, auth, withCtx((ctx, req) => ({
    entities: W.list(ctx, { kind: str(req.query.kind), lifecycle: str(req.query.lifecycle) || 'active', status: str(req.query.status), limit: req.query.limit }),
  })));
  app.post(BASE, auth, withCtx((ctx, req) => ({ entity: W.create(ctx, req.body || {}) })));
  // Fixed paths before /:id.
  app.get(`${BASE}/export`, auth, withCtx((ctx) => W.exportFor(ctx)));
  app.delete(`${BASE}/mine`, auth, withCtx((ctx, req) => {
    if (!req.body || req.body.confirm !== 'erase') throw new W.WorldError('confirm_required', 400, "send { confirm: 'erase' } to erase your personal World Model");
    return W.eraseMine(ctx);
  }));
  app.get(`${BASE}/:id`, auth, withCtx((ctx, req) => ({ entity: W.get(ctx, req.params.id) })));
  app.patch(`${BASE}/:id`, auth, withCtx((ctx, req) => {
    const body = req.body || {};
    const patch = body.patch && typeof body.patch === 'object' ? body.patch : null;
    if (!patch) throw new W.WorldError('invalid', 422, 'patch must be an object');
    return { entity: W.amend(ctx, req.params.id, patch, { expectVersion: body.expect_version }) };
  }));
  app.post(`${BASE}/:id/confirm`, auth, withCtx((ctx, req) => ({ entity: W.confirm(ctx, req.params.id) })));
  app.post(`${BASE}/:id/archive`, auth, withCtx((ctx, req) => ({ entity: W.setLifecycle(ctx, req.params.id, 'archived') })));
  app.post(`${BASE}/:id/restore`, auth, withCtx((ctx, req) => ({ entity: W.setLifecycle(ctx, req.params.id, 'active') })));
  app.get(`${BASE}/:id/history`, auth, withCtx((ctx, req) => ({ history: W.history(ctx, req.params.id) })));
}

/** LI-4 tiers: the plan words for a switch, only when it is NOT available (an available switch keeps the plain shape). */
const notOnPlan = (words) => (words && words.available === false ? words : {});

/** LI-2 shadow insights: read-only. Nothing here notifies or changes what LUCID says. */
function mountInsights(app, deps) {
  const { auth, withCtx, withCtxAfter, str } = helpers(deps);
  const planGate = () => require('../planGate.js');
  app.get(INSIGHTS, auth, withCtx((ctx, req) => ({
    shadow: true,
    insights: I.listInsights(ctx, { status: str(req.query.status), includeRetracted: req.query.retracted === '1', limit: req.query.limit }),
  })));
  // The optional model reasoner's health sits beside the deterministic worker's (off by default).
  // LI-4 tiers: the plan is checked fresh here so the answer can say plainly when a switch is not on it.
  app.get(`${INSIGHTS}/status`, auth, withCtxAfter((ctx) => planGate().refresh(ctx.orgId), (ctx) => ({ shadow: true, worker: I.runStatus(ctx.orgId), reasoner: Reasoner.runStatus(ctx.orgId), feedback: I.feedbackSummary(ctx.orgId),
    // LI-4: whether the brief is ranked by the goal-aware Value scorer (org setting value_scorer, off by default; Pro only).
    value_scorer: { enabled: require('./briefService.js').valueScorerEnabled(ctx.orgId), ...notOnPlan(planGate().features(planGate().cachedVerdict(ctx.orgId)).value_scorer) },
    // LI-4 Focus: this person's daily interruption budget (org setting focus_budget, off by default).
    focus_budget: require('../herald.js').focusStatus(ctx.orgId, { userId: ctx.userId || null }) })));
  // Plain wording and proposed links are stored BESIDE the insight; getInsight checks visibility first.
  app.get(`${INSIGHTS}/:id`, auth, withCtx((ctx, req) => {
    const insight = I.getInsight(ctx, req.params.id);
    return { shadow: true, insight, reasoner: Reasoner.wordingFor(ctx.orgId, insight.id) };
  }));
}

/**
 * A person accepts or rejects a goal link the reasoner proposed. Kept apart from the read-only
 * insight routes: accept is a World Model write (the person's own statement, witnessed there).
 */
function mountLinkDecisions(app, deps) {
  const { auth, withCtx, str } = helpers(deps);
  app.post(`${INSIGHTS}/:id/links/:goalId`, auth, withCtx((ctx, req) => ({
    link: Reasoner.decideProposal(ctx, req.params.id, req.params.goalId, str(req.body && req.body.decision)),
  })));
  // LI-4: a person's feedback on an insight (useful / not_useful / wrong + an optional correction). Same boundary as
  // the link decisions: the actor kind comes from the credential, so an agent token is refused in recordFeedback.
  app.post(`${INSIGHTS}/:id/feedback`, auth, withCtx((ctx, req) => ({
    feedback: I.recordFeedback(ctx, req.params.id, str(req.body && req.body.verdict), { note: req.body && req.body.note }),
  })));
}

/**
 * LI-3 brief. GET /api/v1/lucid/intelligence/brief?surface=&detail= for the authenticated person.
 * GET /api/internal/lucid/intelligence/brief?org_id=&user_id=&surface= is service-key only (the
 * phone bridge, after a caller's PIN resolved them to a user). Neither moves any cursor.
 */
const BRIEF = '/api/v1/lucid/intelligence/brief';
const BRIEF_INTERNAL = '/api/internal/lucid/intelligence/brief';
function mountBrief(app, deps) {
  const { auth, withCtxAfter, str } = helpers(deps);
  const { briefFor, warmPlanFor } = require('./briefService.js');
  app.get(BRIEF, auth, withCtxAfter((ctx) => warmPlanFor(ctx.orgId), (ctx, req) => ({ brief: briefFor(ctx, { surface: str(req.query.surface), detail: req.query.detail }) })));
  app.get(BRIEF_INTERNAL, async (req, res) => {
    if (!deps.hasInternalServiceKey || !deps.hasInternalServiceKey(req)) return res.status(401).json({ error: 'service key required' });
    const orgId = str(req.query.org_id);
    if (!orgId) return res.status(400).json({ error: 'org_id required' });
    // The phone bridge attests only the caller's number and that the keypad PIN was verified on
    // THIS call; the collector maps the number to a user through its own admin-managed store,
    // org-checked (the same rule as the /chat voice identity). Without that, the brief is org-only.
    let userId = str(req.query.user_id) || null;
    const callerNumber = str(req.query.caller_number);
    if (!userId && callerNumber && req.query.pin_verified === '1') {
      try {
        const row = (deps.lookupCaller || ((n) => require('../../telephony/telephonyIdentityStore.js').getByNumber(n)))(callerNumber);
        if (row && row.org_id === orgId && row.user_id) userId = String(row.user_id);
      } catch (err) { console.warn('[LUCID brief] caller lookup failed, briefing org-only:', err && err.message); }
    }
    await warmPlanFor(orgId);
    return send(res, () => ({ brief: briefFor({ orgId, userId, actorKind: 'service', actorId: 'service' }, { surface: str(req.query.surface) || 'voice', detail: req.query.detail }) }));
  });
}

module.exports = { mount, mountInsights, mountLinkDecisions, mountBrief, ctxFrom, BASE, INSIGHTS, BRIEF, BRIEF_INTERNAL };
