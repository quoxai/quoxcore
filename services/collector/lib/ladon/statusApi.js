'use strict';

/**
 * Ladon status: GET /api/v1/ladon/status (AQ-9H LADON Phase 2, plan v6.2 Phase 2 CLI and
 * section 3.13). Backs `quox ladon status`. A READ, no change anywhere.
 *
 *   feed         Ladon's AWARE feed in the caller's org (live | stale | error | not_heard |
 *                unknown), from the LUCID journal's feed table. `not_heard` until the Ladon
 *                agent's heartbeat ships; `unknown` when LUCID is not ready (never a 500).
 *   brief        the last office brief. None exists before Phase 3, said plainly.
 *   commitments  the caller's own counts (open, at_risk, overdue, proposed, owed_to_me,
 *                i_owe, agent_promise), counts only, never a line of content.
 *
 * Scope: org and person come ONLY from the authenticated request, exactly as
 * /api/v1/commitments (lib/commitments/api.js principalOf): a principal named in the query
 * is 400; a signed-in caller is locked to its token's org. A read is not human-only: an
 * agent acting for a person reads that person's counts and is labelled `agent`. A service
 * caller with no person gets org counts by status only (3.10), never a person's numbers.
 *
 * Fail-closed at init: a missing auth or org resolver throws.
 */

const store = require('../commitments/store.js');
const { principalOf, namesPrincipal } = require('../commitments/api.js');

const Asks = require('./briefSettingsAsks.js');
const RhythmAsks = require('./rhythmSettingsAsks.js');

const FEED = 'ladon';

/** The one brief-settings card body (server-defined; nothing from the request goes in it). */
function settingsAskBody() {
  return {
    session: 'ladon',
    kind: Asks.ASK_KIND,
    title: Asks.ASK_TITLE,
    why: 'Pick when Ladon makes your daily office brief. Your pick applies to your own schedule by itself; you can change it any time.',
    options: Object.entries(Asks.PRESETS).map(([key, p]) => ({ key, label: p.label })),
    recommend: Asks.ASK_RECOMMEND,
    default: Asks.ASK_DEFAULT,
    expires_in_seconds: Asks.ASK_EXPIRES_SECONDS,
  };
}
/** The one rhythm-settings card body (LADON-P7; server-defined, nothing from the request goes in it). */
function rhythmSettingsAskBody() {
  return {
    session: 'ladon',
    kind: RhythmAsks.ASK_KIND,
    title: RhythmAsks.ASK_TITLE,
    why: 'Pick when Ladon sends your daily close and weekly review. Your pick applies to your own schedule by itself; you can change it any time.',
    options: Object.entries(RhythmAsks.PRESETS).map(([key, p]) => ({ key, label: p.label })),
    recommend: RhythmAsks.ASK_RECOMMEND,
    default: RhythmAsks.ASK_DEFAULT,
    expires_in_seconds: RhythmAsks.ASK_EXPIRES_SECONDS,
  };
}
const NO_BRIEF = 'no brief stored yet: turn on your daily brief with quox ladon brief settings, or get one now with quox ladon brief';

function feedState(orgId, listFeeds, now) {
  const base = { feed: FEED, state: 'unknown', expected: false, last_heard: null, expected_by: null, last_error: null };
  if (typeof listFeeds !== 'function') return { ...base, note: 'LUCID feed state is not available on this instance' };
  let read;
  try { read = listFeeds(orgId) || {}; } catch {
    return { ...base, note: 'LUCID is not ready, so the feed state is unknown' };
  }
  const expected = Array.isArray(read.expected) && read.expected.includes(FEED);
  const row = (Array.isArray(read.feeds) ? read.feeds : []).find((f) => f && f.feed === FEED);
  if (!row) return { ...base, state: 'not_heard', expected, note: 'not heard yet: the ladon feed reports once the Ladon agent is live' };
  const out = { ...base, expected, last_heard: row.last_heard ?? null, expected_by: row.expected_by ?? null, last_error: row.last_error || null };
  if (row.last_error) return { ...out, state: 'error', last_error_at: row.last_error_at ?? null };
  if (row.expected_by != null && Number(row.expected_by) < now) return { ...out, state: 'stale' };
  return { ...out, state: 'live' };
}

/**
 * The person's latest stored office brief (Phase 3 tranche 2), or the plain NO_BRIEF note when there
 * is none, no person, or the brief store is not ready. A read failure is never a 500 here.
 */
function lastBriefFor(deps, orgId, userId) {
  if (!userId) return { last: null, note: NO_BRIEF };
  let last = null;
  try {
    if (typeof deps.latestBrief === 'function') last = deps.latestBrief({ orgId, userId });
    else if (require('../lucid/intelligence/worldStore.js').isReady()) {
      const bs = require('./briefStore.js');
      bs.ensureBriefTables();
      last = bs.latestBrief({ orgId, userId });
    }
  } catch (err) {
    console.warn('[ladon] last brief read failed:', err && err.message);
    last = null;
  }
  return last ? { last } : { last: null, note: NO_BRIEF };
}

function registerLadonStatusRoutes(app, deps = {}) {
  if (typeof deps.requireAuth !== 'function') throw new Error('registerLadonStatusRoutes requires deps.requireAuth');
  if (typeof deps.resolveOrgId !== 'function') throw new Error('registerLadonStatusRoutes requires deps.resolveOrgId');
  const { requireAuth, resolveOrgId, listFeeds } = deps;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();

  registerLadonBriefRoute(app, deps);
  registerLadonBriefScheduleRoutes(app, deps);
  registerLadonApprovalsRoute(app, deps);
  registerLadonDelegationsRoute(app, deps);
  // Phase 6: GET /api/v1/ladon/prep (`quox ladon prep`), a read (lib/ladon/prep.js).
  require('./prep.js').registerLadonPrepRoute(app, deps);
  // Phase 6 slice 3: POST /api/v1/ladon/debrief (`quox ladon debrief`), meeting notes to proposals only (lib/ladon/debrief.js).
  require('./debrief.js').registerLadonDebriefRoute(app, deps);
  // Phase 7 slice 1: GET /api/v1/ladon/close and /api/v1/ladon/review, composed only from receipts.
  registerLadonReviewRoutes(app, deps);

  app.get('/api/v1/ladon/status', requireAuth, (req, res) => {
    try {
      if (namesPrincipal(req)) return res.status(400).json({ error: 'principal_not_accepted', message: 'the principal comes from your sign-in, never from the request' });
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(401).json({ error: 'unauthenticated' });
      const who = principalOf(req);
      if (who.actorKind === 'service' && who.principal) {
        const inv = req.delegationInvocation;
        if (!inv || String(inv.org_id || '') !== String(orgId)) return res.status(403).json({ error: 'invocation_org_mismatch', message: 'the delegation does not belong to this organisation' });
      }
      const t = now();
      const out = {
        agent: FEED,
        scope: who.principal ? 'person' : 'org_counts_only',
        caller: { kind: who.actorKind || 'service' },
        feed: feedState(orgId, listFeeds, t),
        brief: lastBriefFor(deps, orgId, who.principal),
        commitments: who.principal
          ? store.countsForPrincipal({ orgId, principalUserId: who.principal }, { now: t })
          : { by_status: store.countByStatus(orgId) },
      };
      return res.status(200).json(out);
    } catch (e) {
      const s = (e && Number.isInteger(e.status)) ? e.status : 500;
      if (s >= 500) console.error('[ladon] status route error:', e && e.message);
      return res.status(s).json(s >= 500 ? { error: 'ladon_status_failed' } : { error: e.code || 'bad_request', message: e.message });
    }
  });
}

/**
 * GET /api/v1/ladon/brief (AQ-9H LADON Phase 3, `quox ladon brief`): the office brief for the
 * signed-in person, composed now by the ONE composer (profile office). A READ. The person comes
 * from the token (or the delegation's initiating user); a service call with no person is 400
 * person_required, never an org-wide or 'owner' brief. The caller's own bearer is what reads their
 * tasks and approvals from auth, so a person only ever sees what they could see themselves.
 */
function registerLadonBriefRoute(app, deps = {}) {
  if (typeof deps.requireAuth !== 'function') throw new Error('registerLadonBriefRoute requires deps.requireAuth');
  if (typeof deps.resolveOrgId !== 'function') throw new Error('registerLadonBriefRoute requires deps.resolveOrgId');
  const { requireAuth, resolveOrgId } = deps;
  const officeBrief = deps.officeBrief || ((ctx, opts) => require('../lucid/intelligence/briefService.js').officeBriefFor(ctx, opts));
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();

  app.get('/api/v1/ladon/brief', requireAuth, async (req, res) => {
    try {
      if (namesPrincipal(req)) return res.status(400).json({ error: 'principal_not_accepted', message: 'the principal comes from your sign-in, never from the request' });
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(401).json({ error: 'unauthenticated' });
      const who = principalOf(req);
      if (who.actorKind === 'service' && who.principal) {
        const inv = req.delegationInvocation;
        if (!inv || String(inv.org_id || '') !== String(orgId)) return res.status(403).json({ error: 'invocation_org_mismatch', message: 'the delegation does not belong to this organisation' });
      }
      if (!who.principal) return res.status(400).json({ error: 'person_required', message: 'an office brief is one person\'s: no person on this request' });
      const auth = String(req.headers.authorization || '');
      const token = /^Bearer\s+\S+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '') : null;
      const q = req.query || {};
      const surface = q.spoken === '1' || q.spoken === 'true' ? 'voice' : (typeof q.surface === 'string' ? q.surface : 'cli');
      const brief = await officeBrief({ orgId, userId: who.principal, token, actorKind: who.actorKind }, { surface, detail: q.detail, now: now() });
      return res.status(200).json({ brief });
    } catch (e) {
      const s = (e && Number.isInteger(e.status)) ? e.status : 500;
      if (s >= 500) console.error('[ladon] brief route error:', e && e.message);
      return res.status(s).json(s >= 500 ? { error: 'ladon_brief_failed' } : { error: e.code || 'bad_request', message: e.message });
    }
  });
}

/**
 * GET /api/v1/ladon/approvals[?batchable=1] (AQ-9H LADON Phase 5, plan v6.2 3.7, `quox ladon approvals`): the
 * person's pending approval cards in plain words, with risk, expiry, whether each needs the step-up PIN and
 * whether it may be approved together with others (lib/ladon/approvalBatch.js). A READ that decides nothing:
 * approving is `quox approvals approve <id> [<id> ...]`, one decide call per card. Same principal rules as
 * /brief: the person comes from the token only, a named principal is 400, no person is 400 person_required.
 * The caller's own bearer reads auth, so a person only sees cards they could see themselves.
 */
function registerLadonApprovalsRoute(app, deps = {}) {
  if (typeof deps.requireAuth !== 'function') throw new Error('registerLadonApprovalsRoute requires deps.requireAuth');
  if (typeof deps.resolveOrgId !== 'function') throw new Error('registerLadonApprovalsRoute requires deps.resolveOrgId');
  const { requireAuth, resolveOrgId } = deps;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const readOpen = deps.readOpenApprovals || ((ctx) => require('../lucid/intelligence/briefService.js').readOpenApprovals(ctx));
  const getSetting = deps.getSetting || ((org, key) => require('../configResolver.js').getSetting(org, key));
  const whatWords = deps.whatWords || ((a, it) => require('../lucid/intelligence/briefService.js').approvalWhatWords(a, it));

  app.get('/api/v1/ladon/approvals', requireAuth, async (req, res) => {
    try {
      if (namesPrincipal(req)) return res.status(400).json({ error: 'principal_not_accepted', message: 'the principal comes from your sign-in, never from the request' });
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(401).json({ error: 'unauthenticated' });
      const who = principalOf(req);
      if (who.actorKind === 'service' && who.principal) {
        const inv = req.delegationInvocation;
        if (!inv || String(inv.org_id || '') !== String(orgId)) return res.status(403).json({ error: 'invocation_org_mismatch', message: 'the delegation does not belong to this organisation' });
      }
      if (!who.principal) return res.status(400).json({ error: 'person_required', message: 'pending approvals are one person\'s: no person on this request' });
      const auth = String(req.headers.authorization || '');
      const token = /^Bearer\s+\S+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '') : null;
      const setting = (key, fallback) => {
        try { const v = getSetting(orgId, key); return v && v.value !== undefined && v.value !== null && v.value !== '' ? v.value : fallback; } catch { return fallback; }
      };
      const maxItems = Number.parseInt(String(setting('LADON_BATCH_MAX_ITEMS', '20')), 10);
      const riskCeiling = String(setting('LADON_BATCH_RISK_CEILING', 'low'));
      let body;
      try {
        body = await readOpen({ orgId, userId: who.principal, token, actorKind: who.actorKind });
      } catch (err) {
        // An error body is not data: the cards could not be read, said plainly, never an empty list.
        const ec = (err && err.error_class) || 'error';
        return res.status(502).json({ error: 'approvals_unreadable', error_class: ec, message: ec === 'no_person_token' ? 'your approvals are read with your own sign-in, and this request carries none' : 'your approvals could not be read right now' });
      }
      const all = require('./approvalBatch.js').batchView(body, { orgId, now: now(), maxItems, riskCeiling, whatWords });
      const q = req.query || {};
      const onlyBatchable = q.batchable === '1' || q.batchable === 'true';
      const approvals = onlyBatchable ? all.filter((c) => c.batchable) : all;
      return res.status(200).json({
        batch: { max_items: Number.isInteger(maxItems) && maxItems > 0 ? maxItems : 20, risk_ceiling: riskCeiling, batchable_count: all.filter((c) => c.batchable).length },
        count: approvals.length,
        approvals,
      });
    } catch (e) {
      const s = (e && Number.isInteger(e.status)) ? e.status : 500;
      if (s >= 500) console.error('[ladon] approvals route error:', e && e.message);
      return res.status(s).json(s >= 500 ? { error: 'ladon_approvals_failed' } : { error: e.code || 'bad_request', message: e.message });
    }
  });
}

/**
 * GET /api/v1/ladon/delegations[?state=open|closed|late|reraised|abandoned][&late=1] (AQ-9H LADON Phase 6,
 * plan v6.2 3.1.4, `quox ladon delegations`): the person's own durable hand-offs (lib/ladon/delegations.js),
 * newest first. A READ that changes nothing. Ids, agents, states and times only: the task text was never
 * stored (a sha256 of it is). Same principal rules as /brief: the person comes from the token only, a named
 * principal is 400, no person is 400 person_required. There is no way to read another person's rows.
 */
function registerLadonDelegationsRoute(app, deps = {}) {
  if (typeof deps.requireAuth !== 'function') throw new Error('registerLadonDelegationsRoute requires deps.requireAuth');
  if (typeof deps.resolveOrgId !== 'function') throw new Error('registerLadonDelegationsRoute requires deps.resolveOrgId');
  const { requireAuth, resolveOrgId } = deps;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const store = () => {
    const ds = deps.delegationsStore || require('./delegations.js');
    if (!deps.delegationsStore) {
      if (!require('../lucid/intelligence/worldStore.js').isReady()) {
        const e = new Error('hand-off storage is not ready'); e.status = 503; e.code = 'storage_unavailable'; throw e;
      }
      ds.ensureDelegationTables();
    }
    return ds;
  };

  app.get('/api/v1/ladon/delegations', requireAuth, (req, res) => {
    try {
      if (namesPrincipal(req)) return res.status(400).json({ error: 'principal_not_accepted', message: 'the principal comes from your sign-in, never from the request' });
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(401).json({ error: 'unauthenticated' });
      const who = principalOf(req);
      if (who.actorKind === 'service' && who.principal) {
        const inv = req.delegationInvocation;
        if (!inv || String(inv.org_id || '') !== String(orgId)) return res.status(403).json({ error: 'invocation_org_mismatch', message: 'the delegation does not belong to this organisation' });
      }
      if (!who.principal) return res.status(400).json({ error: 'person_required', message: 'hand-offs are one person\'s: no person on this request' });
      const q = req.query || {};
      const state = typeof q.state === 'string' && q.state ? q.state : undefined;
      const late = q.late === '1' || q.late === 'true';
      const delegations = store().list({ orgId, principalUserId: who.principal, state, late });
      return res.status(200).json({ count: delegations.length, delegations });
    } catch (e) {
      const s = (e && Number.isInteger(e.status)) ? e.status : 500;
      if (s >= 500 && s !== 503) console.error('[ladon] delegations route error:', e && e.message);
      return res.status(s).json(s >= 500 && s !== 503
        ? { error: 'ladon_delegations_failed' }
        : { error: e.code || 'bad_request', message: e.message, ...(e.field ? { field: e.field } : {}) });
    }
  });

  // POST /api/v1/ladon/delegations/:handle/chase (AQ-9H LADON Phase 6 slice 4, `quox ladon delegations chase`): the
  // PERSON raises one of their own late hand-offs again now (late -> reraised, once, witnessed by: person). Nothing is
  // re-run (the task text was never stored). A person only: an agent is 403 human_required. 404 for a handle that is
  // not this person's in this org; 409 not_late naming the state for anything not late.
  app.post('/api/v1/ladon/delegations/:handle/chase', requireAuth, (req, res) => {
    try {
      if (namesPrincipal(req)) return res.status(400).json({ error: 'principal_not_accepted', message: 'the principal comes from your sign-in, never from the request' });
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(401).json({ error: 'unauthenticated' });
      const who = principalOf(req);
      if (who.actorKind === 'service' && who.principal) {
        const inv = req.delegationInvocation;
        if (!inv || String(inv.org_id || '') !== String(orgId)) return res.status(403).json({ error: 'invocation_org_mismatch', message: 'the delegation does not belong to this organisation' });
      }
      if (!who.principal) return res.status(400).json({ error: 'person_required', message: 'hand-offs are one person\'s: no person on this request' });
      if (who.actorKind !== 'human') return res.status(403).json({ error: 'human_required', message: 'only the person can chase their own hand-off' });
      const out = store().chase({ orgId, principalUserId: who.principal, handle: req.params.handle }, now());
      if (!out.ok) return res.status(out.status).json({ error: out.reason, message: out.message, ...(out.state ? { state: out.state } : {}) });
      return res.status(200).json({ delegation: out.delegation });
    } catch (e) {
      const s = (e && Number.isInteger(e.status)) ? e.status : 500;
      if (s >= 500 && s !== 503) console.error('[ladon] delegations chase route error:', e && e.message);
      return res.status(s).json(s >= 500 && s !== 503
        ? { error: 'ladon_delegations_chase_failed' }
        : { error: e.code || 'bad_request', message: e.message });
    }
  });
}

/**
 * The scheduled brief's own surfaces (AQ-9H LADON Phase 3 tranche 2, plan v6.2 3.1.5):
 *   GET  /api/v1/ladon/brief/settings  the person's own schedule (defaults, opted out, if never set)
 *   PUT  /api/v1/ladon/brief/settings  change it: a HUMAN only; an agent is 403 human_required
 *   GET  /api/v1/ladon/brief/history   the person's own stored briefs, ?days=N (default 7, max 60)
 *   POST /api/v1/ladon/brief/settings/asks  register an approval card id for watching (any caller in
 *                                      the org; changes nothing; the scheduler applies a PERSON's choice)
 *   POST /api/v1/ladon/brief/settings/ask   file the brief-settings card for the caller and register it
 *   GET  /api/v1/ladon/rhythm/settings  the person's daily close and weekly review schedule (Phase 7 slice 2)
 *   PUT  /api/v1/ladon/rhythm/settings  change it: a HUMAN only
 *   POST /api/v1/ladon/rhythm/settings/asks, /ask  the same card flow as the brief's, for the rhythm (LADON-P7)
 * Same principal rules as /brief: the person comes from the token only, a principal named in the
 * query or body is 400, no person is 400 person_required. There is no way to read or set another
 * person's row.
 */
function registerLadonBriefScheduleRoutes(app, deps = {}) {
  if (typeof deps.requireAuth !== 'function') throw new Error('registerLadonBriefScheduleRoutes requires deps.requireAuth');
  if (typeof deps.resolveOrgId !== 'function') throw new Error('registerLadonBriefScheduleRoutes requires deps.resolveOrgId');
  const { requireAuth, resolveOrgId } = deps;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const briefStore = () => {
    const bs = deps.briefStore || require('./briefStore.js');
    if (!deps.briefStore) {
      if (!require('../lucid/intelligence/worldStore.js').isReady()) {
        const e = new Error('brief storage is not ready'); e.status = 503; e.code = 'storage_unavailable'; throw e;
      }
      bs.ensureBriefTables();
    }
    return bs;
  };

  const authBase = () => deps.authServiceUrl || process.env.AUTH_SERVICE_URL || 'http://auth:3101';
  const doFetch = deps.fetch || ((...a) => fetch(...a));
  // POST the card to auth's quox ask route with the caller's own Authorization header (never logged).
  const fileDecision = deps.fileDecision || (async ({ orgId, authorization, body }) => {
    let resp;
    try {
      resp = await doFetch(`${authBase()}/api/orgs/${encodeURIComponent(orgId)}/decisions`, {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      });
    } catch { return { ok: false, reason: 'auth_unreachable' }; }
    if (!resp || !resp.ok) return { ok: false, reason: `auth_http_${(resp && resp.status) || 0}` };
    try { return { ok: true, body: await resp.json() }; } catch { return { ok: false, reason: 'auth_bad_json' }; }
  });

  const person = (req, res) => {
    if (namesPrincipal(req)) { res.status(400).json({ error: 'principal_not_accepted', message: 'the principal comes from your sign-in, never from the request' }); return null; }
    const orgId = resolveOrgId(req);
    if (!orgId) { res.status(401).json({ error: 'unauthenticated' }); return null; }
    const who = principalOf(req);
    if (who.actorKind === 'service' && who.principal) {
      const inv = req.delegationInvocation;
      if (!inv || String(inv.org_id || '') !== String(orgId)) { res.status(403).json({ error: 'invocation_org_mismatch', message: 'the delegation does not belong to this organisation' }); return null; }
    }
    if (!who.principal) { res.status(400).json({ error: 'person_required', message: 'a brief schedule is one person\'s: no person on this request' }); return null; }
    return { orgId, userId: who.principal, actorKind: who.actorKind };
  };
  const fail = (res, e, what) => {
    const s = (e && Number.isInteger(e.status)) ? e.status : 500;
    if (s >= 500 && s !== 503) console.error(`[ladon] ${what} route error:`, e && e.message);
    return res.status(s).json(s >= 500 && s !== 503
      ? { error: `ladon_${what}_failed` }
      : { error: e.code || 'bad_request', message: e.message, ...(e.field ? { field: e.field } : {}) });
  };

  app.get('/api/v1/ladon/brief/settings', requireAuth, (req, res) => {
    try {
      const p = person(req, res); if (!p) return undefined;
      return res.status(200).json({ settings: briefStore().getSettings(p) });
    } catch (e) { return fail(res, e, 'brief_settings'); }
  });

  app.put('/api/v1/ladon/brief/settings', requireAuth, (req, res) => {
    try {
      const p = person(req, res); if (!p) return undefined;
      if (p.actorKind !== 'human') return res.status(403).json({ error: 'human_required', message: 'only a person can change their brief schedule; an agent proposes and asks through an approval card' });
      const settings = briefStore().putSettings(p, req.body || {}, now());
      return res.status(200).json({ settings });
    } catch (e) { return fail(res, e, 'brief_settings'); }
  });

  // AQ-9H LADON Phase 7 slice 2: the scheduled daily close and weekly review (rhythmScheduler.js). The person's own
  // ladon.close.* / ladon.review.* settings; the zone and quiet hours stay their brief settings above. PUT is human only.
  const rhythmStore = () => {
    const rs = deps.rhythmStore || require('./rhythmStore.js');
    if (!deps.rhythmStore) {
      if (!require('../lucid/intelligence/worldStore.js').isReady()) {
        const e = new Error('rhythm storage is not ready'); e.status = 503; e.code = 'storage_unavailable'; throw e;
      }
      rs.ensureRhythmTables();
    }
    return rs;
  };
  app.get('/api/v1/ladon/rhythm/settings', requireAuth, (req, res) => {
    try {
      const p = person(req, res); if (!p) return undefined;
      return res.status(200).json({ settings: rhythmStore().getSettings(p) });
    } catch (e) { return fail(res, e, 'rhythm_settings'); }
  });
  app.put('/api/v1/ladon/rhythm/settings', requireAuth, (req, res) => {
    try {
      const p = person(req, res); if (!p) return undefined;
      if (p.actorKind !== 'human') return res.status(403).json({ error: 'human_required', message: 'only a person can change when their close and review arrive' });
      const settings = rhythmStore().putSettings(p, req.body || {}, now());
      return res.status(200).json({ settings });
    } catch (e) { return fail(res, e, 'rhythm_settings'); }
  });

  // T2c: register an approval card for watching. ANY authenticated caller in the org (a person or an
  // agent) may register; registering changes no settings. The brief scheduler applies the choice to
  // the RESPONDER's own settings only once a person answers the card (briefSettingsAsks.js).
  // LADON-P7: the same two routes serve the rhythm (the daily close and weekly review), on its own store, card
  // and kind stamp; settingsAskRoutes below is the one implementation.
  const settingsAskRoutes = ({ base, getStore, card, what, logWhat }) => {
    app.post(`${base}/asks`, requireAuth, (req, res) => {
      try {
        if (namesPrincipal(req)) return res.status(400).json({ error: 'principal_not_accepted', message: 'the principal comes from your sign-in, never from the request' });
        const orgId = resolveOrgId(req);
        if (!orgId) return res.status(401).json({ error: 'unauthenticated' });
        const who = principalOf(req);
        if (who.actorKind === 'service' && who.principal) {
          const inv = req.delegationInvocation;
          if (!inv || String(inv.org_id || '') !== String(orgId)) return res.status(403).json({ error: 'invocation_org_mismatch', message: 'the delegation does not belong to this organisation' });
        }
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        const approvalId = body.approval_id;
        const bs = getStore();
        if (!bs.validApprovalId(approvalId)) return res.status(400).json({ error: 'invalid_approval_id', message: 'approval_id must be an inbox item id (letters, digits, - or _, at most 40)', field: 'approval_id' });
        const registeredBy = who.actorId || who.principal || (who.actorKind ? `${who.actorKind}` : 'unknown');
        // VULCAN T2c FIND 1: a bare registration records WHO registered; it applies only when auth shows the
        // card was created by this same user (and carries the kind stamp, and the timing holds).
        const { ask, created } = bs.registerAsk({ orgId, approvalId, registeredBy, registrarUserId: who.principal || null, origin: 'approval' }, now());
        return res.status(created ? 201 : 200).json({
          ask: { approval_id: ask.approval_id, state: ask.state, registered_at: new Date(ask.registered_at).toISOString() },
          created,
        });
      } catch (e) { return fail(res, e, `${what}_asks`); }
    });

    // VULCAN T2c: the ask flow. Files ONE decision card for the caller's own person through auth's
    // `quox ask` route (POST /api/orgs/:orgId/decisions) with the CALLER's bearer, so auth records
    // created_by = the caller and assigns the card to them; the options are server-defined (PRESETS) and the
    // card carries its payload.kind stamp. Then registers it (origin 'ask', registrar = caller).
    app.post(`${base}/ask`, requireAuth, async (req, res) => {
      try {
        const p = person(req, res); if (!p) return undefined;
        if (p.actorKind === 'service') return res.status(403).json({ error: 'user_token_required', message: 'the card is filed with your own sign-in; a service call cannot file it for a person' });
        const auth = String(req.headers.authorization || '');
        if (!/^Bearer\s+\S+/i.test(auth)) return res.status(401).json({ error: 'unauthenticated' });
        const bs = getStore();
        const cardBody = card.body();
        const filed = await fileDecision({ orgId: p.orgId, authorization: auth, body: cardBody });
        const id = filed && filed.ok && filed.body && filed.body.decision ? filed.body.decision.id : null;
        if (!filed || !filed.ok || !bs.validApprovalId(id)) {
          console.warn(`[ladon] ${logWhat} org=${p.orgId}: card not filed (${(filed && filed.reason) || 'no_id'})`);
          return res.status(502).json({ error: 'ask_not_filed', message: 'the approval card could not be filed; nothing was changed' });
        }
        const { ask, created } = bs.registerAsk({ orgId: p.orgId, approvalId: id, registeredBy: principalOf(req).actorId || p.userId, registrarUserId: p.userId, origin: 'ask' }, now());
        if (!created) return res.status(409).json({ error: 'ask_already_registered', message: 'that card id was already being watched; nothing was changed' });
        return res.status(201).json({
          ask: { approval_id: ask.approval_id, state: ask.state, registered_at: new Date(ask.registered_at).toISOString() },
          approval: { id, title: card.title, expires_at: filed.body.decision.expires_at || null },
        });
      } catch (e) { return fail(res, e, `${what}_ask`); }
    });
  };
  settingsAskRoutes({ base: '/api/v1/ladon/brief/settings', getStore: briefStore, card: { body: settingsAskBody, title: Asks.ASK_TITLE }, what: 'brief_settings', logWhat: 'settings ask' });
  settingsAskRoutes({ base: '/api/v1/ladon/rhythm/settings', getStore: rhythmStore, card: { body: rhythmSettingsAskBody, title: RhythmAsks.ASK_TITLE }, what: 'rhythm_settings', logWhat: 'rhythm settings ask' });

  app.get('/api/v1/ladon/brief/history', requireAuth, (req, res) => {
    try {
      const p = person(req, res); if (!p) return undefined;
      const raw = (req.query || {}).days;
      let days = 7;
      if (raw !== undefined) {
        days = Number(raw);
        if (!Number.isInteger(days) || days < 1 || days > 60) return res.status(400).json({ error: 'invalid_days', message: 'days must be a whole number from 1 to 60' });
      }
      const sinceDate = new Date(now() - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const briefs = briefStore().listHistory(p, { sinceDate });
      return res.status(200).json({ days, count: briefs.length, briefs });
    } catch (e) { return fail(res, e, 'brief_history'); }
  });
}

/**
 * GET /api/v1/ladon/close[?date=YYYY-MM-DD] and GET /api/v1/ladon/review[?week=YYYY-Www] (AQ-9H LADON Phase 7
 * slice 1, `quox ladon close`, `quox ladon review`): the person's daily close and weekly review, composed ONLY
 * from AEE receipt counts plus at most 3 decision memos from their open approval cards (lib/ladon/review.js).
 * READS. Same principal rules as /brief: the person comes from the token only, a named principal is 400, no
 * person is 400 person_required. A malformed date or week is 400. Each composed review is witnessed once as
 * quox.ladon.review.composed, ids and counts only, never the text.
 */
function registerLadonReviewRoutes(app, deps = {}) {
  if (typeof deps.requireAuth !== 'function') throw new Error('registerLadonReviewRoutes requires deps.requireAuth');
  if (typeof deps.resolveOrgId !== 'function') throw new Error('registerLadonReviewRoutes requires deps.resolveOrgId');
  const { requireAuth, resolveOrgId } = deps;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const Review = require('./reviewService.js');

  const serve = (kind) => async (req, res) => {
    try {
      if (namesPrincipal(req)) return res.status(400).json({ error: 'principal_not_accepted', message: 'the principal comes from your sign-in, never from the request' });
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(401).json({ error: 'unauthenticated' });
      const who = principalOf(req);
      if (who.actorKind === 'service' && who.principal) {
        const inv = req.delegationInvocation;
        if (!inv || String(inv.org_id || '') !== String(orgId)) return res.status(403).json({ error: 'invocation_org_mismatch', message: 'the delegation does not belong to this organisation' });
      }
      if (!who.principal) return res.status(400).json({ error: 'person_required', message: 'a review is one person\'s: no person on this request' });
      const auth = String(req.headers.authorization || '');
      const token = /^Bearer\s+\S+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '') : null;
      const q = req.query || {};
      const pick = (v) => (typeof v === 'string' ? v : (v === undefined ? undefined : '\u0000'));
      const ctx = { orgId, userId: who.principal, token, actorKind: who.actorKind };
      const review = await Review.reviewFor(ctx, { kind, date: pick(q.date), week: pick(q.week), now: now() }, {
        db: typeof deps.getAeeDb === 'function' ? deps.getAeeDb : () => null,
        readOpenApprovals: deps.readOpenApprovals,
        tzFor: deps.reviewTzFor,
        whatWords: deps.whatWords || ((a, it) => require('../lucid/intelligence/briefService.js').approvalWhatWords(a, it)),
      });
      if (typeof deps.audit === 'function') {
        try { deps.audit(Review.witnessEnvelope({ orgId, userId: who.principal, review, actorKind: who.actorKind })); } catch (err) { console.warn('[ladon] review witness emit failed (non-fatal):', err && err.message); }
      }
      return res.status(200).json({ caller: { kind: who.actorKind || 'service' }, review });
    } catch (e) {
      const s = (e && Number.isInteger(e.status)) ? e.status : 500;
      if (s >= 500 && s !== 503) console.error(`[ladon] ${kind} route error:`, e && e.message);
      return res.status(s).json(s >= 500 && s !== 503 ? { error: `ladon_${kind === 'close' ? 'close' : 'review'}_failed` } : { error: e.code || 'bad_request', message: e.message });
    }
  };

  app.get('/api/v1/ladon/close', requireAuth, serve('close'));
  app.get('/api/v1/ladon/review', requireAuth, serve('week'));
}

module.exports = { registerLadonStatusRoutes, registerLadonBriefRoute, registerLadonReviewRoutes, registerLadonBriefScheduleRoutes, registerLadonApprovalsRoute, registerLadonDelegationsRoute, feedState, lastBriefFor, settingsAskBody, rhythmSettingsAskBody, NO_BRIEF };
