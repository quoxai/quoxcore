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

// The shared caller rules (prelude) and the read/write wrappers, used by every intel mount. A handler may be async.
function handlers(deps) {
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
    try { return res.json(await fn(ctx, req)); } catch (err) { return fail(res, err); }
  };
  const write = (fn, { status = 201 } = {}) => async (req, res) => {
    const bad = forbiddenFields(req.body);
    if (bad.length) return res.status(422).json({ error: 'producer_field_forbidden', message: 'the org and the actor are set by the platform', fields: bad });
    const ctx = await prelude(req, res);
    if (!ctx) return undefined;
    try { return res.status(status).json(await fn({ ...ctx, verifiedRefs: new Set() }, req)); } catch (err) { return fail(res, err); }
  };
  return { prelude, read, write, resolveOrg, liveMembership };
}
const q = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/**
 * QINTEL-INTEL phase 1: the org's variable catalogue and the comparison matrix.
 *   GET  /api/v1/intel/variables                  the catalogue (name, type, unit, currency)
 *   POST /api/v1/intel/variables                  { name, type: number|money|text|bool, unit?, currency? }
 *   GET  /api/v1/intel/compare ?kind=&vars=a,b    rows = targets (self first), cols = variables, a cell per pair
 */
function mountMatrix(app, deps = {}) {
  const auth = deps.requireServiceOrUserAuth();
  const { read, write } = handlers(deps);
  const db = () => I.handle();
  app.get(`${BASE}/variables`, auth, read((ctx) => ({ variables: I.listCatalogue(db(), ctx) })));
  app.post(`${BASE}/variables`, auth, write((ctx, req) => ({ variable: I.defineVariable(db(), ctx, req.body || {}) })));
  app.get(`${BASE}/compare`, auth, read((ctx, req) => {
    const vars = q(req.query.vars);
    return I.compare(db(), ctx, { kind: q(req.query.kind), vars: vars ? vars.split(',').map((v) => v.trim()).filter(Boolean) : undefined });
  }));
}

/**
 * QINTEL-INTEL phase 2: watched sources, on-demand refresh through the governed web reader, saved copies, changes.
 *   GET  /api/v1/intel/sources ?target=           live watched sources (with the last saved copy)
 *   POST /api/v1/intel/targets/:id/sources        { url, variable, anchor? }   the url must be on the org's trusted
 *                                                 research list (422 not_on_trusted_list with the reason otherwise)
 *   POST /api/v1/intel/sources/:id/remove         { reason }   the adder, or a person whose LIVE role is owner/admin
 *   POST /api/v1/intel/targets/:id/refresh        read every live source now; one result per source (200)
 *   GET  /api/v1/intel/snapshots/:id              one saved copy (the page text the reader returned)
 *   GET  /api/v1/intel/changes ?target=           change events, newest first
 * deps.getTrustedList(orgId) resolves the org's trusted research list (default: the RESEARCH_TRUSTED_DOMAINS setting,
 * as web_read resolves it); deps.refreshDeps is passed to refreshTarget (tests).
 */
function defaultTrustedList(orgId) {
  try {
    const r = require('../configResolver.js').getSetting(orgId, 'RESEARCH_TRUSTED_DOMAINS');
    return require('../researchProvenance.js').parseTrustedList(r && r.value);
  } catch { return null; }
}
function mountSources(app, deps = {}) {
  const S = require('./sources.js');
  const auth = deps.requireServiceOrUserAuth();
  const { read, write, resolveOrg, liveMembership } = handlers(deps);
  const db = () => I.handle();
  const trustedFor = (ctx) => (deps.getTrustedList || defaultTrustedList)(ctx.orgId);
  app.get(`${BASE}/sources`, auth, read((ctx, req) => ({ sources: S.listSources(db(), ctx, { targetId: q(req.query.target) }) })));
  app.post(`${BASE}/targets/:id/sources`, auth, write((ctx, req) => ({ source: S.addSource(db(), ctx, req.params.id, req.body || {}, { trusted: trustedFor(ctx) }) })));
  app.post(`${BASE}/targets/:id/refresh`, auth, write((ctx, req) => S.refreshTarget(db(), ctx, req.params.id, { ...(deps.refreshDeps || {}), trusted: trustedFor(ctx) }), { status: 200 }));
  app.get(`${BASE}/snapshots/:id`, auth, read((ctx, req) => ({ snapshot: S.getSnapshot(db(), ctx, req.params.id) })));
  app.get(`${BASE}/changes`, auth, read((ctx, req) => ({ changes: S.listChanges(db(), ctx, { targetId: q(req.query.target) }) })));
  // Remove: like withdraw, the person's LIVE role decides the owner/admin override; the body is reason only.
  app.post(`${BASE}/sources/:id/remove`, auth, async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const bad = forbiddenFields(body);
    if (bad.length) return res.status(422).json({ error: 'producer_field_forbidden', message: 'the org and the actor are set by the platform', fields: bad });
    const unknown = Object.keys(body).filter((k) => k !== 'reason');
    if (unknown.length) return res.status(422).json({ error: 'unknown_field', message: 'a removal takes only a reason', fields: unknown });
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
    try { return res.status(201).json({ removal: S.removeSource(db(), ctx, req.params.id, { reason: body.reason }) }); } catch (err) { return fail(res, err); }
  });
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

module.exports = { BASE, mount, mountMatrix, mountSources, handlers };
