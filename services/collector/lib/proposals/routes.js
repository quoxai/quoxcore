'use strict';

/**
 * QUOXPROPOSALS P0 HTTP surface (what `quox proposals` drives).
 *
 *   GET  /api/v1/proposals                    ?state=pending|approved|rejected|superseded|expired|deferred|changes_requested (effective state)
 *   POST /api/v1/proposals                    producer: { content, action, risk, expires_at?, sources?, producer_key? }
 *                                             header Idempotency-Key optional (same key + body replays: 200,
 *                                             replay: true; a different body is 409 idempotency_conflict)
 *   GET  /api/v1/proposals/:id                the current revision: content, action, action_hash, risk, round
 *   POST /api/v1/proposals/:id/revisions      producer: { content, action, risk, expires_at? } (new revision + round)
 *   POST /api/v1/proposals/:id/decisions      a person: { verb, revision, round, action_hash, reason_code?, comment? }
 *                                             header Idempotency-Key required. verb approve|reject, or (P5) the
 *                                             status verbs defer { until } | delegate { to_user_id } | modify { comment }
 *   GET  /api/v1/proposals/:id/receipts
 *   GET  /api/v1/opportunities                ?status=
 *   POST /api/v1/opportunities                producer: { summary, source_ref?, evidence?, producer_key? }
 *   GET  /api/v1/opportunities/:id            QINTEL-R2: the opportunity and its append-only events
 *   POST /api/v1/opportunities/:id/score      agent or person: { dimensions: { <dimension>: low|medium|high, horizon: now|next|later }, rationale? }
 *   POST /api/v1/opportunities/:id/<verb>     qualify | investigate | defer { until? } | reject | reassess, each { reason }
 *   POST /api/v1/opportunities/:id/merge      { into, reason }: the source is kept as merged, the target gains provenance
 *   POST /api/v1/opportunities/:id/promote    a PERSON with a live owner or admin role only: { reason }. Records the
 *                                             selection; it creates no proposal.
 *
 * The org comes from resolveCallerOrgId (the verified token; a header or query only for the
 * service key), the actor kind from the CREDENTIAL CLASS (deriveActorType), the role from the
 * human org role. Nothing in a producer body may carry state, identity or grants (422). GETs
 * never write: expiry is computed for display only.
 */

const S = require('./store.js');
const D = require('./decision.js');
const { ALL_VERBS } = require('./ownership.js');
const { deriveActorType } = require('../../utils/actorType.js');
const { resolveCallerOrgId: realResolveCallerOrgId } = require('../callerOrgScope.js');
const { callerOrgRole: realCallerOrgRole } = require('../roleToolCap.js');

const BASE = '/api/v1/proposals';
const OPPORTUNITIES = '/api/v1/opportunities';
const HIGH_RISK = new Set(['high', 'critical']);

/**
 * P5 delegate target lookup: the target's role and membership status in the CALLER's org, read from auth
 * (the collector cannot read org_memberships). Returns { role, active } or null when not a member.
 * Throws on any failure, which the route turns into 503 (fail closed: never delegate unverified).
 */
async function defaultOrgMemberRole(orgId, userId, { actorId = 'proposals-delegate' } = {}) {
  const { buildInternalServiceHeaders } = require('../internalServiceHeaders.js');
  const base = process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
  const res = await fetch(`${base}/api/internal/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`, {
    headers: buildInternalServiceHeaders({ 'x-actor-type': 'service', 'x-actor-id': actorId }),
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`auth member lookup ${res.status}`);
  const body = await res.json();
  if (!body || body.user_id !== userId || body.org_id !== orgId) throw new Error('auth member lookup returned another member');
  return { role: body.role, active: body.active === true };
}

/**
 * QUOXPROPOSALS-SEC: the CALLER's live membership. The access token carries org and role for up to an
 * hour, so a person removed, suspended or downgraded since it was minted must not keep reading or
 * deciding. Same auth route and client as the delegate check; auth folds membership status, user
 * status, deletion and actor_type human into `active`.
 */
function defaultLiveMembership(orgId, userId) {
  return defaultOrgMemberRole(orgId, userId, { actorId: 'proposals-live-member' });
}

const MEMBERSHIP_REVOKED = { error: 'membership_revoked', message: 'you are no longer an active member of this org with a role that can do this' };
const MEMBERSHIP_UNAVAILABLE = { error: 'membership_check_unavailable', message: 'could not check your org membership; nothing was changed, try again' };

/**
 * Live membership of the person in ctx.orgId via lookup. Returns the live { role } or null (response sent:
 * 403 when not a member, inactive or the live role is not allowed; 503 when the lookup fails, fail closed).
 * Shared by the P0 routes and the dispatches read.
 */
async function liveMemberGate(lookup, ctx, res, allowed) {
  let m;
  try {
    m = await lookup(ctx.orgId, ctx.userId);
  } catch (err) {
    console.error('[Proposals] live membership lookup failed:', err && err.message);
    res.status(503).json(MEMBERSHIP_UNAVAILABLE);
    return null;
  }
  const role = m && typeof m.role === 'string' ? m.role.trim().toLowerCase() : '';
  if (!m || m.active !== true || !allowed(role)) { res.status(403).json(MEMBERSHIP_REVOKED); return null; }
  return { role };
}

/** A person (not an agent or the service key) must still be a live, active member (any role). */
async function personLiveGate(lookup, ctx, res) {
  if (ctx.actorKind !== 'human') return true;
  if (!ctx.userId) { res.status(401).json({ error: 'actor_required' }); return false; }
  return !!(await liveMemberGate(lookup, ctx, res, (r) => !!r));
}

function stepUpDefaults() {
  // Lazy: utils/stepUp.js loads the shared verifier; tests inject a stub instead.
  return require('../../utils/stepUp.js');
}

function ctxFrom(req, resolveOrg) {
  const org = resolveOrg(req);
  const actorKind = deriveActorType(req);
  const u = req.user || {};
  const userId = u.id || u.sub || u.user_id || null;
  return {
    orgId: typeof org === 'string' && org ? org : null,
    actorKind,
    userId: userId ? String(userId) : null,
    actorId: actorKind === 'agent' ? String(u.agent_id || u.attach_lease_id || 'agent') : (actorKind === 'service' ? 'service' : (userId ? String(userId) : null)),
  };
}

function fail(res, err) {
  if (err instanceof S.ProposalError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
  console.error('[Proposals] error:', err && err.message);
  return res.status(500).json({ error: 'proposals_failed' });
}

function mount(app, deps = {}) {
  const auth = deps.requireServiceOrUserAuth();
  const resolveOrg = deps.resolveCallerOrgId || realResolveCallerOrgId;
  const roleOf = deps.callerOrgRole || realCallerOrgRole;
  const requireStepUp = deps.requireStepUp || ((...a) => stepUpDefaults().requireStepUp(...a));
  const orgStepUpSetting = deps.orgStepUpSetting || ((org) => stepUpDefaults().orgStepUpSetting(org));
  const orgMemberRole = deps.orgMemberRole || defaultOrgMemberRole;
  const liveMembership = deps.liveMembership || defaultLiveMembership;
  const verifySubjectStepUp = deps.verifySubjectStepUp || ((...a) => stepUpDefaults().verifySubjectStepUp(...a));
  const orgDeciderCount = deps.orgDeciderCount || ((org) => require('../orgOwnerLookup.js').activeDeciderCount(org));

  // Live membership of a person in ctx.orgId (see liveMemberGate).
  const checkLiveMember = (ctx, res, allowed) => liveMemberGate(liveMembership, ctx, res, allowed);

  // P4: after a write that changes what deciders should see (a new proposal or revision, a decision), file or
  // close its inbox card now instead of waiting for the next scheduler tick. Never awaited, never fails the write.
  const changed = () => {
    if (typeof deps.onProposalChanged !== 'function') return;
    try { Promise.resolve(deps.onProposalChanged()).catch(() => {}); } catch { /* the scheduler catches up */ }
  };

  // Common prelude: store ready, org resolved, actor known. Returns ctx or null (response sent).
  const prelude = (req, res) => {
    if (!S.isReady()) { res.status(503).json({ error: 'storage_unavailable' }); return null; }
    const ctx = ctxFrom(req, resolveOrg);
    if (!ctx.actorKind) { res.status(401).json({ error: 'actor_required' }); return null; }
    if (!ctx.orgId) { res.status(400).json({ error: 'org_context_required' }); return null; }
    return ctx;
  };
  // Producer writes: the forbidden-field rule runs before anything else touches the body. A person
  // producing must still be a live, active member; nothing is written otherwise.
  const produce = (fn) => async (req, res) => {
    const bad = S.forbiddenProducerFields(req.body);
    if (bad.length) return res.status(422).json({ error: 'producer_field_forbidden', message: 'a producer supplies content only; these fields are set by the platform', fields: bad });
    const ctx = prelude(req, res);
    if (!ctx) return undefined;
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    try {
      const { status, body } = fn(ctx, req);
      return res.status(status).json(body);
    } catch (err) { return fail(res, err); }
  };
  const q = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  // A proposal read by a person needs a live, active membership in the org (any role). Agents and the
  // service key skip the lookup, as before.
  const personRead = (fn) => async (req, res) => {
    const ctx = prelude(req, res);
    if (!ctx) return undefined;
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    try { return res.json(fn(ctx, req)); } catch (err) { return fail(res, err); }
  };

  // SCOUT-PROPOSALS: the list pages (limit 1..500, default 200; offset from 0) and says how many there are in all, so
  // a caller can read every proposal, not only the newest page.
  app.get(BASE, auth, personRead((ctx, req) => {
    const state = q(req.query.state);
    const lim = q(req.query.limit);
    const limit = lim === undefined ? 200 : Number(lim);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new S.ProposalError('invalid_input', 400, 'limit must be a whole number from 1 to 500');
    const off = q(req.query.offset);
    const offset = off === undefined ? 0 : Number(off);
    if (!Number.isInteger(offset) || offset < 0) throw new S.ProposalError('invalid_input', 400, 'offset must be a whole number of at least 0');
    const now = Date.now();
    const proposals = S.listProposals(S.handle(), ctx, { state, limit, offset, now });
    const total = S.countProposals(S.handle(), ctx, { state, now });
    return { proposals, total, limit, offset, has_more: offset + proposals.length < total };
  }));
  // Idempotency-Key is optional here (quoxai/quox#1787): a replay of the same key and body is 200 { replay: true }.
  app.post(BASE, auth, produce((ctx, req) => {
    const r = S.createProposalIdempotent(S.handle(), ctx, req.body || {}, (req.headers || {})['idempotency-key']);
    if (!r.replay) changed();
    return { status: r.replay ? 200 : 201, body: { proposal: r.proposal, replay: r.replay } };
  }));
  app.get(`${BASE}/:id`, auth, personRead((ctx, req) => ({ proposal: S.getProposal(S.handle(), ctx, req.params.id) })));
  app.get(`${BASE}/:id/receipts`, auth, personRead((ctx, req) => ({ receipts: S.listReceipts(S.handle(), ctx, req.params.id) })));
  app.post(`${BASE}/:id/revisions`, auth, produce((ctx, req) => {
    const proposal = S.addRevision(S.handle(), ctx, req.params.id, req.body || {});
    changed();
    return { status: 201, body: { proposal } };
  }));
  app.get(OPPORTUNITIES, auth, personRead((ctx, req) => ({ opportunities: S.listOpportunities(S.handle(), ctx, { status: q(req.query.status) }) })));
  app.post(OPPORTUNITIES, auth, produce((ctx, req) => {
    const r = S.createOpportunity(S.handle(), ctx, req.body || {});
    return { status: r.created ? 201 : 200, body: { opportunity: r.opportunity, created: r.created } };
  }));

  // QINTEL-R2: the opportunity lifecycle. Org scoped like every proposals route: another org's id is a 404.
  app.get(`${OPPORTUNITIES}/:id`, auth, personRead((ctx, req) => S.getOpportunity(S.handle(), ctx, req.params.id)));
  app.post(`${OPPORTUNITIES}/:id/score`, auth, produce((ctx, req) => ({ status: 200, body: { opportunity: S.scoreOpportunity(S.handle(), ctx, req.params.id, req.body || {}) } })));
  app.post(`${OPPORTUNITIES}/:id/merge`, auth, produce((ctx, req) => ({ status: 200, body: { opportunity: S.mergeOpportunity(S.handle(), ctx, req.params.id, req.body || {}) } })));
  for (const v of S.OPP_TRANSITION_VERBS.filter((x) => x !== 'promote')) {
    app.post(`${OPPORTUNITIES}/:id/${v}`, auth, produce((ctx, req) => ({ status: 200, body: { opportunity: S.transitionOpportunity(S.handle(), ctx, req.params.id, v, req.body || {}) } })));
  }
  // promote is a person's selection, gated like a decision: human credential, owner or admin token role, then the LIVE
  // role. It writes only the status and its event; no proposal, receipt or dispatch is created.
  app.post(`${OPPORTUNITIES}/:id/promote`, auth, async (req, res) => {
    const bad = S.forbiddenProducerFields(req.body);
    if (bad.length) return res.status(422).json({ error: 'producer_field_forbidden', message: 'these fields are set by the platform', fields: bad });
    const ctx = prelude(req, res);
    if (!ctx) return undefined;
    if (ctx.actorKind !== 'human' || !ctx.userId) return res.status(403).json({ error: 'human_required', message: 'only a person can promote an opportunity' });
    if (!D.DECIDER_ROLES.has(roleOf(req))) return res.status(403).json({ error: 'promote_forbidden', message: 'only an org owner or admin can promote an opportunity' });
    const live = await checkLiveMember(ctx, res, (r) => D.DECIDER_ROLES.has(r));
    if (!live) return undefined;
    try {
      return res.status(200).json({ opportunity: S.transitionOpportunity(S.handle(), ctx, req.params.id, 'promote', req.body || {}) });
    } catch (err) { return fail(res, err); }
  });

  // The decision. Order matters: identity, org, human, token role, verb, live membership, then
  // step-up, then the single transaction in decide(). Nothing before decide() writes.
  app.post(`${BASE}/:id/decisions`, auth, async (req, res) => {
    if (!S.isReady()) return res.status(503).json({ error: 'storage_unavailable' });
    const ctx = ctxFrom(req, resolveOrg);
    if (!ctx.actorKind) return res.status(401).json({ error: 'actor_required' });
    if (!ctx.orgId) return res.status(400).json({ error: 'org_context_required' });
    const headers = req.headers || {};
    const idemKey = headers['idempotency-key'];
    if (typeof idemKey !== 'string' || !idemKey.trim()) return res.status(400).json({ error: 'idempotency_key_required', message: 'send an Idempotency-Key header' });
    if (ctx.actorKind !== 'human' || !ctx.userId) return res.status(403).json({ error: 'human_required', message: 'only a person can decide a proposal' });
    if (!D.DECIDER_ROLES.has(roleOf(req))) return res.status(403).json({ error: 'decide_forbidden', message: 'only an org owner or admin can decide a proposal' });
    const body = req.body || {};
    if (!D.isVerb(body.verb)) return res.status(422).json({ error: 'unknown_verb', message: `verb must be one of ${ALL_VERBS.join(', ')}` });

    // QUOXPROPOSALS-SEC: the token's org and role can be up to an hour stale. Re-check LIVE membership
    // before anything else (every verb); the live role, not the token's, is what decide() records.
    const live = await checkLiveMember(ctx, res, (r) => D.DECIDER_ROLES.has(r));
    if (!live) return undefined;
    const { role } = live;

    // P5 delegate: verify the target in the caller's org BEFORE decide() (which is synchronous and the
    // only writer). decide() re-checks the verified target against the body and refuses anything else.
    let delegateTarget;
    if (body.verb === 'delegate') {
      const to = typeof body.to_user_id === 'string' ? body.to_user_id.trim() : '';
      if (!to || to.length > 200) return res.status(400).json({ error: 'invalid_input', message: 'delegate needs to_user_id (an owner or admin of this org)' });
      try {
        const m = await orgMemberRole(ctx.orgId, to);
        delegateTarget = m ? { userId: to, role: m.role, active: m.active === true } : undefined;
      } catch (err) {
        console.error('[Proposals] delegate target lookup failed:', err && err.message);
        return res.status(503).json({ error: 'delegate_target_unverifiable', message: 'could not check the person you are delegating to; nothing was changed, try again' });
      }
    }

    // Only approve authorises anything, so only approve is step-up gated. The status verbs never are.
    let stepUp = false;
    if (body.verb === 'approve') {
      // Risk of the exact revision being decided (revisions are append-only, so this cannot
      // change under us). A mismatch with the current revision is caught inside decide().
      const rev = Number(body.revision);
      const risk = Number.isInteger(rev) ? S.revisionRisk(S.handle(), ctx.orgId, req.params.id, rev) : null;
      const setting = orgStepUpSetting(ctx.orgId);
      const opts = { scope: 'approve', orgSetting: setting, message: 'A person must confirm this approval with their step-up PIN' };
      if (HIGH_RISK.has(risk) || setting === 'true') {
        if (!requireStepUp(req, res, { ...opts, alwaysEnforce: true })) return undefined;
        stepUp = true;
      } else if (setting !== 'false') {
        // No org setting: the deployment default decides (utils/stepUp.js).
        if (!requireStepUp(req, res, opts)) return undefined;
      }
    }

    // QINTEL-R1 (owner decision 2026-11-17): a proposal an agent drafted on THIS person's behalf (and that they did not
    // write themselves) may be decided by them only when they are the org's ONE active human owner or admin (counted
    // live in auth) AND this request carries a live step-up PIN. Every verb the self-decision rule covers. Two or more
    // eligible deciders: nothing here, decide() keeps the old refusal. Count unreadable: 503, nothing written.
    let soloOwnerDeciders; let stepUpJti; let stepUpSubject;
    const revNo = Number(body.revision);
    const decidedRev = Number.isInteger(revNo) ? S.revisionRow(S.handle(), ctx.orgId, String(req.params.id), revNo) : null;
    const wroteIt = decidedRev && decidedRev.created_by_kind === 'human' && decidedRev.created_by === ctx.userId;
    if (decidedRev && decidedRev.on_behalf_of === ctx.userId && !wroteIt) {
      let deciders;
      try {
        deciders = await orgDeciderCount(ctx.orgId);
      } catch (err) {
        console.error('[Proposals] decider count lookup failed:', err && err.message);
        return res.status(503).json({ error: 'decider_count_unavailable', message: 'could not check who else can decide this; nothing was changed, try again' });
      }
      if (deciders === 1) {
        // VULCAN on d57265bc7: bound to THIS decision (proposal, revision, verb) the way run requests bind theirs, and
        // its jti is spent once inside decide(). A token for anything else, or with no subject, is refused.
        const subject = D.proposalStepUpSubject(String(req.params.id), revNo, body.verb);
        const chk = verifySubjectStepUp(req, { subject, scope: 'approve' });
        if (!chk.ok) {
          return res.status(403).json({
            error: 'step_up_required', reason: chk.reason, scope: 'approve', subject,
            message: 'A step-up PIN is needed for a solo-owner decision: this proposal was drafted at your request and you are the only owner or admin of this org. Confirm this exact decision with your PIN',
          });
        }
        stepUp = true;
        soloOwnerDeciders = 1;
        stepUpJti = chk.jti;
        stepUpSubject = subject;
      }
    }

    try {
      const out = D.decide(S.handle(), { ...ctx, role, stepUp, delegateTarget, soloOwnerDeciders, stepUpJti, stepUpSubject }, {
        proposal_id: String(req.params.id), verb: body.verb, revision: body.revision, round: body.round,
        action_hash: body.action_hash, reason_code: body.reason_code, comment: body.comment,
        until: body.until, to_user_id: body.to_user_id, idem_key: idemKey,
      });
      if (out.status === 201) changed();
      return res.status(out.status).json({ receipt: out.receipt, operation_id: out.operation_id });
    } catch (err) { return fail(res, err); }
  });
}

module.exports = { BASE, OPPORTUNITIES, mount, ctxFrom, defaultOrgMemberRole, defaultLiveMembership, personLiveGate, liveMemberGate };
