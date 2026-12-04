'use strict';

/**
 * QINTEL-R3 intelligence model HTTP surface (what `quox intel` drives).
 *
 *   GET  /api/v1/intel/targets                    ?kind=competitor|supplier|market|other   the org's watch targets
 *   POST /api/v1/intel/targets                    { kind, name, why_watched? }
 *   GET  /api/v1/intel/targets/:id                the whole model: variables with state history, hypotheses with
 *                                                 evidence and events, predictions
 *   POST /api/v1/intel/targets/:id/observations   { variable, value, observed_at?, evidence?: [{ kind, ref }] }
 *   POST /api/v1/intel/targets/:id/hypotheses     { statement, confidence?, falsifier?, review_trigger? }
 *   POST /api/v1/intel/targets/:id/predictions    { statement, due_at, hypothesis_id? }
 *   POST /api/v1/intel/hypotheses/:id/evidence    { kind, ref, stance: supports|contradicts, excerpt? }
 *   POST /api/v1/intel/hypotheses/:id/reassess    { status?, confidence?, reason }
 *   POST /api/v1/intel/predictions/:id/resolve    { outcome: right|wrong|cannot_determine, reason }
 *   POST /api/v1/intel/{targets,states,hypotheses,evidence,predictions}/:id/withdraw   { reason }
 *                                                 undo an add: appends a withdrawal record, never edits or deletes.
 *                                                 The adder, or a person whose LIVE role is owner or admin. The body is
 *                                                 an allowlist (reason only).
 *   GET  ?include_withdrawn=true on /targets and /targets/:id shows withdrawn items, marked (default: left out)
 *
 * Same caller rules as the QuoxProposals routes (and their helpers): the org from resolveCallerOrgId (the verified
 * token), the actor kind from the credential class, and a person must still be a live, active member of the org.
 * A body naming the org or an actor is refused (422). Another org's id is a 404.
 */

const I = require('./store.js');
const { ctxFrom, personLiveGate, liveMemberGate, defaultLiveMembership } = require('../proposals/routes.js');
const { resolveCallerOrgId: realResolveCallerOrgId } = require('../callerOrgScope.js');

const BASE = '/api/v1/intel';
const FORBIDDEN = new Set([
  'org_id', 'orgId', 'actor', 'actor_kind', 'actor_id', 'user_id',
  'created_by', 'created_by_kind', 'recorded_by', 'recorded_by_kind', 'added_by', 'added_by_kind',
  'resolved_by', 'resolved_by_kind',
]);
const forbiddenFields = (body) => (body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).filter((k) => FORBIDDEN.has(k)) : []);

function fail(res, err) {
  if (err instanceof I.IntelError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
  console.error('[Intel] error:', err && err.message);
  return res.status(500).json({ error: 'intel_failed' });
}

function mount(app, deps = {}) {
  const auth = deps.requireServiceOrUserAuth();
  const resolveOrg = deps.resolveCallerOrgId || realResolveCallerOrgId;
  const liveMembership = deps.liveMembership || defaultLiveMembership;

  const prelude = async (req, res) => {
    if (!I.isReady()) { res.status(503).json({ error: 'storage_unavailable' }); return null; }
    const ctx = ctxFrom(req, resolveOrg);
    if (!ctx.actorKind) { res.status(401).json({ error: 'actor_required' }); return null; }
    if (!ctx.orgId) { res.status(400).json({ error: 'org_context_required' }); return null; }
    if (!(await personLiveGate(liveMembership, ctx, res))) return null;
    return ctx;
  };
  const read = (fn) => async (req, res) => {
    const ctx = await prelude(req, res);
    if (!ctx) return undefined;
    try { return res.json(fn(ctx, req)); } catch (err) { return fail(res, err); }
  };
  // refsOf(body): the evidence refs a write cites; the async ones (note) are checked in the caller's org first.
  const write = (fn, refsOf) => async (req, res) => {
    const bad = forbiddenFields(req.body);
    if (bad.length) return res.status(422).json({ error: 'producer_field_forbidden', message: 'the org and the actor are set by the platform', fields: bad });
    const ctx = await prelude(req, res);
    if (!ctx) return undefined;
    try {
      const verifiedRefs = refsOf ? await I.preverifyRefs(ctx, refsOf(req.body || {})) : new Set();
      return res.status(201).json(fn({ ...ctx, verifiedRefs }, req));
    } catch (err) { return fail(res, err); }
  };
  const q = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const db = () => I.handle();
  const includeWithdrawn = (req) => ['1', 'true', 'yes'].includes(String((req.query || {}).include_withdrawn || '').trim().toLowerCase());

  // Withdraw: the same caller rules, plus the person's LIVE role (not the token's), which decides the owner/admin
  // override. The body is an allowlist: reason only.
  const WITHDRAW_BODY = new Set(['reason']);
  const withdraw = (kind) => async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const bad = forbiddenFields(body);
    if (bad.length) return res.status(422).json({ error: 'producer_field_forbidden', message: 'the org and the actor are set by the platform', fields: bad });
    const unknown = Object.keys(body).filter((k) => !WITHDRAW_BODY.has(k));
    if (unknown.length) return res.status(422).json({ error: 'unknown_field', message: 'a withdrawal takes only a reason', fields: unknown });
    if (!I.isReady()) return res.status(503).json({ error: 'storage_unavailable' });
    const ctx = ctxFrom(req, resolveOrg);
    if (!ctx.actorKind) return res.status(401).json({ error: 'actor_required' });
    if (!ctx.orgId) return res.status(400).json({ error: 'org_context_required' });
    if (ctx.actorKind === 'human') {
      if (!ctx.userId) return res.status(401).json({ error: 'actor_required' });
      const m = await liveMemberGate(liveMembership, ctx, res, (r) => !!r);
      if (!m) return undefined;
      ctx.role = m.role;
    }
    try {
      return res.status(201).json({ withdrawal: I.withdrawItem(db(), ctx, kind, req.params.id, { reason: body.reason }) });
    } catch (err) { return fail(res, err); }
  };

  app.get(`${BASE}/targets`, auth, read((ctx, req) => ({ targets: I.listTargets(db(), ctx, { kind: q(req.query.kind), includeWithdrawn: includeWithdrawn(req) }) })));
  app.post(`${BASE}/targets`, auth, write((ctx, req) => ({ target: I.createTarget(db(), ctx, req.body || {}) })));
  app.get(`${BASE}/targets/:id`, auth, read((ctx, req) => I.getModel(db(), ctx, req.params.id, { includeWithdrawn: includeWithdrawn(req) })));
  app.post(`${BASE}/targets/:id/observations`, auth, write((ctx, req) => ({ state: I.observe(db(), ctx, req.params.id, req.body || {}) }), (b) => b.evidence));
  app.post(`${BASE}/targets/:id/hypotheses`, auth, write((ctx, req) => ({ hypothesis: I.addHypothesis(db(), ctx, req.params.id, req.body || {}) })));
  app.post(`${BASE}/targets/:id/predictions`, auth, write((ctx, req) => ({ prediction: I.addPrediction(db(), ctx, req.params.id, req.body || {}) })));
  app.post(`${BASE}/hypotheses/:id/evidence`, auth, write((ctx, req) => I.addEvidence(db(), ctx, req.params.id, req.body || {}), (b) => [{ kind: b.kind, ref: b.ref }]));
  app.post(`${BASE}/hypotheses/:id/reassess`, auth, write((ctx, req) => ({ hypothesis: I.reassessHypothesis(db(), ctx, req.params.id, req.body || {}) })));
  app.post(`${BASE}/predictions/:id/resolve`, auth, write((ctx, req) => ({ prediction: I.resolvePrediction(db(), ctx, req.params.id, req.body || {}) })));
  for (const [plural, kind] of [['targets', 'target'], ['states', 'state'], ['hypotheses', 'hypothesis'], ['evidence', 'evidence'], ['predictions', 'prediction']]) {
    app.post(`${BASE}/${plural}/:id/withdraw`, auth, withdraw(kind));
  }
}

module.exports = { BASE, mount };
