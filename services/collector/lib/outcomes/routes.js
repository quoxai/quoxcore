'use strict';

/**
 * QINTEL-R4 OutcomeMeasurement HTTP surface (what `quox outcomes` drives).
 *
 *   GET  /api/v1/outcomes                ?subject=proposal:<id>|opportunity:<id> &status= &verdict=
 *   POST /api/v1/outcomes                define (a PERSON only): { subject_type, subject_id, subject_revision?, success_definition,
 *                                        metric?, baseline_value?, baseline_source_ref?, data_source?, due_at, predicted? }
 *   GET  /api/v1/outcomes/:id            the measurement, its readings, the subject as it stands now (a QuoxPlan
 *                                        handoff is shown as DELIVERY, never as the outcome) and the feedback events
 *   POST /api/v1/outcomes/:id/readings   { value, observed_at, source_ref }: append-only; agents may record
 *   POST /api/v1/outcomes/:id/verdict    { verdict, rationale }: a PERSON with a live owner or admin role, once
 *
 * The org comes from resolveCallerOrgId (the verified token), the actor kind from the credential class. A body that
 * carries org, actor, verdict authorship or status is 422. A person writes only while a live, active member. The
 * subject is verified in the caller's org against the proposals store (read only): 404 when it is not there, 503
 * when the store cannot be read, and nothing is written in either case.
 */

const O = require('./store.js');
const { ctxFrom, personLiveGate, defaultLiveMembership } = require('../proposals/routes.js');
const { resolveCallerOrgId: realResolveCallerOrgId } = require('../callerOrgScope.js');

const BASE = '/api/v1/outcomes';
const RESOLVER_ROLES = new Set(['owner', 'admin']);

const MEMBERSHIP_REVOKED = { error: 'membership_revoked', message: 'you are no longer an active member of this org with a role that can do this' };
const MEMBERSHIP_UNAVAILABLE = { error: 'membership_check_unavailable', message: 'could not check your org membership; nothing was changed, try again' };
const SUBJECT_UNAVAILABLE = { error: 'subject_store_unavailable', message: 'could not read the proposal or opportunity this outcome is about; nothing was changed, try again' };

function fail(res, err) {
  if (err instanceof O.OutcomeError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
  console.error('[Outcomes] error:', err && err.message);
  return res.status(500).json({ error: 'outcomes_failed' });
}

/**
 * Verify the subject in the caller's org. Returns { type, id, revision } or throws an OutcomeError
 * (404 not found, 503 store unreadable). Read only: nothing in lib/proposals is written.
 */
function verifySubject(P, ctx, ref) {
  if (!P || typeof P.isReady !== 'function' || !P.isReady()) throw new O.OutcomeError(SUBJECT_UNAVAILABLE.error, 503, SUBJECT_UNAVAILABLE.message);
  let db;
  try { db = P.handle(); } catch { throw new O.OutcomeError(SUBJECT_UNAVAILABLE.error, 503, SUBJECT_UNAVAILABLE.message); }
  try {
    if (ref.type === 'proposal') {
      const p = P.proposalRow(db, ctx.orgId, ref.id);
      if (!p) throw new O.OutcomeError('subject_not_found', 404, 'no such proposal in your org');
      const revision = ref.revision || p.current_revision;
      if (!P.revisionRow(db, ctx.orgId, ref.id, revision)) throw new O.OutcomeError('subject_not_found', 404, `proposal ${ref.id} has no revision ${revision}`);
      return { type: 'proposal', id: p.id, revision };
    }
    try {
      const r = P.getOpportunity(db, ctx, ref.id);
      return { type: 'opportunity', id: r.opportunity.id, revision: null };
    } catch (err) {
      if (err && err.status === 404) throw new O.OutcomeError('subject_not_found', 404, 'no such opportunity in your org');
      throw err;
    }
  } catch (err) {
    if (err instanceof O.OutcomeError) throw err;
    console.error('[Outcomes] subject read failed:', err && err.message);
    throw new O.OutcomeError(SUBJECT_UNAVAILABLE.error, 503, SUBJECT_UNAVAILABLE.message);
  }
}

/**
 * The subject as it stands now, for display. A QuoxPlan handoff is DELIVERY of the approved action and is labelled
 * is_outcome: false; the outcome is only ever the verdict. Never fails the read: an unreadable store says so.
 */
function subjectNow(P, ctx, subject) {
  try {
    if (!P || !P.isReady()) return { ...subject, readable: false };
    const db = P.handle();
    if (subject.type === 'proposal') {
      const p = P.getProposal(db, ctx, subject.id);
      const out = { ...subject, readable: true, state: p.effective_state, current_revision: p.current_revision, title: p.title };
      if (p.handoff) out.delivery = { kind: 'quoxplan_handoff', state: p.handoff.state, ref: p.handoff.ref, verified_at: p.handoff.verified_at, is_outcome: false };
      return out;
    }
    const r = P.getOpportunity(db, ctx, subject.id);
    return { ...subject, readable: true, state: r.opportunity.status, title: r.opportunity.summary };
  } catch (err) {
    if (err && err.status === 404) return { ...subject, readable: true, missing: true };
    return { ...subject, readable: false };
  }
}

function mount(app, deps = {}) {
  const auth = deps.requireServiceOrUserAuth();
  const resolveOrg = deps.resolveCallerOrgId || realResolveCallerOrgId;
  const liveMembership = deps.liveMembership || defaultLiveMembership;
  const P = deps.proposalsStore || require('../proposals/store.js');

  const prelude = (req, res) => {
    if (!O.isReady()) { res.status(503).json({ error: 'storage_unavailable' }); return null; }
    const ctx = ctxFrom(req, resolveOrg);
    if (!ctx.actorKind) { res.status(401).json({ error: 'actor_required' }); return null; }
    if (!ctx.orgId) { res.status(400).json({ error: 'org_context_required' }); return null; }
    return ctx;
  };
  const refuseFields = (req, res, opts) => {
    const bad = O.forbiddenFields(req.body, opts);
    if (bad.length) { res.status(422).json({ error: 'field_forbidden', message: 'the org, the actor and the verdict authorship are set by the platform', fields: bad }); return true; }
    return false;
  };
  const q = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

  app.get(BASE, auth, async (req, res) => {
    const ctx = prelude(req, res);
    if (!ctx) return undefined;
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    try {
      return res.json({ outcomes: O.listMeasurements(O.handle(), ctx, { subject: q(req.query.subject), status: q(req.query.status), verdict: q(req.query.verdict) }) });
    } catch (err) { return fail(res, err); }
  });

  app.get(`${BASE}/:id`, auth, async (req, res) => {
    const ctx = prelude(req, res);
    if (!ctx) return undefined;
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    try {
      const out = O.getMeasurement(O.handle(), ctx, req.params.id);
      out.outcome.subject = subjectNow(P, ctx, out.outcome.subject);
      return res.json(out);
    } catch (err) { return fail(res, err); }
  });

  // Define: a person (live member) only. Whoever writes the success definition must not be the party recording
  // readings, so agents and the service key get 403. The subject must exist in the caller's org.
  app.post(BASE, auth, async (req, res) => {
    if (refuseFields(req, res)) return undefined;
    const ctx = prelude(req, res);
    if (!ctx) return undefined;
    if (ctx.actorKind !== 'human' || !ctx.userId) return res.status(403).json({ error: 'human_required', message: 'only a person can define an outcome; agents may record readings' });
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    try {
      const body = req.body || {};
      const ref = O.subjectRefOf(body);
      const subject = verifySubject(P, ctx, ref);
      return res.status(201).json({ outcome: O.defineMeasurement(O.handle(), ctx, body, { subject }) });
    } catch (err) { return fail(res, err); }
  });

  // A reading: append-only. Agents and services may record; a person must be a live member.
  app.post(`${BASE}/:id/readings`, auth, async (req, res) => {
    if (refuseFields(req, res)) return undefined;
    const ctx = prelude(req, res);
    if (!ctx) return undefined;
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    try {
      return res.status(201).json(O.recordReading(O.handle(), ctx, req.params.id, req.body || {}));
    } catch (err) { return fail(res, err); }
  });

  // The verdict: a person only (never an agent or the service key), live owner or admin, once.
  app.post(`${BASE}/:id/verdict`, auth, async (req, res) => {
    if (refuseFields(req, res, { allowVerdict: true })) return undefined;
    const ctx = prelude(req, res);
    if (!ctx) return undefined;
    if (ctx.actorKind !== 'human' || !ctx.userId) return res.status(403).json({ error: 'human_required', message: 'only a person can resolve an outcome verdict; agents may record readings' });
    let m;
    try {
      m = await liveMembership(ctx.orgId, ctx.userId);
    } catch (err) {
      console.error('[Outcomes] live membership lookup failed:', err && err.message);
      return res.status(503).json(MEMBERSHIP_UNAVAILABLE);
    }
    const role = m && typeof m.role === 'string' ? m.role.trim().toLowerCase() : '';
    if (!m || m.active !== true || !RESOLVER_ROLES.has(role)) return res.status(403).json(MEMBERSHIP_REVOKED);
    try {
      return res.status(200).json({ outcome: O.resolveVerdict(O.handle(), ctx, req.params.id, req.body || {}) });
    } catch (err) { return fail(res, err); }
  });
}

module.exports = { BASE, mount, verifySubject, subjectNow };
