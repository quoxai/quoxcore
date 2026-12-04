'use strict';

// QUOXPROPOSALS P3: QuoxSEO is the second producer. One OPEN Action Queue recommendation in quox-seo, or one
// crawl ISSUE (type + path) from its latest crawl, becomes ONE opportunity plus ONE pending proposal whose action is a governed QuoxPlan remediation stream (the P2a
// quoxplan_handoff kind, executed and read back by handoffExecutor.js once a person approves it).
//
// Authority stays where P0 put it: the caller produces content only; the org comes from the token; a person
// promoting must still be a live, active member; deciding is the normal human decision on the proposal.
// quox-seo is only ever READ here (GET /api/v1/action-queue or GET /api/v1/issues for the caller's org). Nothing in this module writes
// to quox-seo, so promoting or approving never marks the finding resolved: that stays the crawl's job.

const crypto = require('crypto');
const S = require('./store.js');
const { ctxFrom, defaultLiveMembership, personLiveGate } = require('./routes.js');
const { resolveCallerOrgId: realResolveCallerOrgId } = require('../callerOrgScope.js');

const PROMOTE_PATH = '/api/v1/proposals/from-seo';
const QUEUE_PATH = '/api/v1/action-queue';
const ISSUES_PATH = '/api/v1/issues';
const FINDING_PREFIX = 'quoxseo:recommendation:';
const ISSUE_PREFIX = 'quoxseo:issue:';
const MAX_REC_ID = 2 ** 31 - 1;
const ISSUE_TYPE_RE = /^[a-z_]{1,64}$/;
const MAX_ISSUE_PATH = 512;
const SUMMARY_MAX = 2000; // the quoxplan_handoff stream.summary limit (store.js HANDOFF_SUMMARY_MAX)
const STREAM_NAME_MAX = 200;
const MAX_SOURCE_REF = 512; // store.js: a source ref is at most 512 characters
const AFTER_APPROVE = 'Approving files a remediation stream on the roadmap. It does not mark the finding resolved; the next crawl does that once the fix is live.';

function words(s) {
  return String(s || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function where(rec) {
  const ev = rec.evidence && typeof rec.evidence === 'object' ? rec.evidence : {};
  // The real queue evidence is { label, ownership, primary_path } (entity_type 'cluster'); `path` is kept for
  // page-shaped evidence.
  for (const k of ['primary_path', 'path', 'label']) {
    if (typeof ev[k] === 'string' && ev[k].trim()) return ev[k].trim().slice(0, 120);
  }
  return `${words(rec.entity_type) || 'item'} ${rec.entity_id ?? ''}`.trim();
}

/** The opportunity and proposal bodies for one recommendation (pure; exported for tests). */
// recId is the caller's validated integer id, never the row's own id field (VULCAN LOW on 785f9ab7f).
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const capitalised = (s) => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

function draftFromRecommendation(rec, roadmapId, recId) {
  const what = words(rec.recommendation_type) || 'SEO fix';
  const place = where(rec);
  const ref = `${FINDING_PREFIX}${recId}`;
  const label = `${capitalised(what)} on ${place}`;
  const evidence = {
    recommendation_id: recId,
    recommendation_type: rec.recommendation_type,
    priority: rec.priority ?? null,
    entity_type: rec.entity_type ?? null,
    entity_id: rec.entity_id ?? null,
    ...(rec.evidence && typeof rec.evidence === 'object' && !Array.isArray(rec.evidence) ? rec.evidence : {}),
  };
  const summary = `QuoxSEO recommends: ${label} (priority ${rec.priority ?? 'unscored'}).`;
  return {
    opportunity: { summary, source_ref: ref, evidence, producer_key: `quoxseo:rec:${recId}` },
    proposal: {
      content: {
        title: `SEO remediation: ${label}`,
        summary: `${summary} ${AFTER_APPROVE}`,
        recommendation: { id: recId, type: rec.recommendation_type, priority: rec.priority ?? null, entity_type: rec.entity_type ?? null, entity_id: rec.entity_id ?? null },
      },
      action: {
        [S.HANDOFF_KEY]: {
          roadmap_id: roadmapId,
          stream: {
            id: `SEO-REC-${recId}`,
            name: `SEO: ${label}`.slice(0, STREAM_NAME_MAX),
            summary: summary.slice(0, SUMMARY_MAX),
            tags: ['seo-remediation', `quoxseo-rec-${recId}`],
          },
        },
      },
      risk: 'low',
      producer_key: `quoxseo:rec:${recId}`,
    },
    findingRef: ref,
  };
}

/** The opportunity and proposal bodies for one crawl issue (pure; exported for tests). */
// type and path are the caller's validated values, never the row's own fields (the same rule as recId above).
function draftFromIssue(issue, roadmapId, type, path, crawlId) {
  // The store caps a source ref at 512 characters; past that the ref names the path by hash (evidence keeps it whole).
  const fullRef = `${ISSUE_PREFIX}${type}:${path}`;
  const ref = fullRef.length <= MAX_SOURCE_REF ? fullRef : `${ISSUE_PREFIX}${type}:#${sha256(path).slice(0, 16)}`;
  const producerKey = `${ISSUE_PREFIX}${type}:${sha256(path).slice(0, 16)}`;
  const label = `${capitalised(words(type))} on ${path}`;
  const severity = typeof issue.severity === 'string' ? issue.severity : null;
  const detail = typeof issue.detail === 'string' ? issue.detail : (issue.detail == null ? null : String(issue.detail));
  const evidence = { type, severity, path, detail, crawl_id: crawlId ?? null };
  const summary = `QuoxSEO crawl found: ${label} (${severity || 'unrated'} severity)${detail ? `: ${detail}` : '.'}`.slice(0, SUMMARY_MAX);
  return {
    opportunity: { summary, source_ref: ref, evidence, producer_key: producerKey },
    proposal: {
      content: {
        title: `SEO remediation: ${label}`,
        summary: `${summary} ${AFTER_APPROVE}`,
        issue: { type, severity, path, detail, crawl_id: crawlId ?? null },
      },
      action: {
        [S.HANDOFF_KEY]: {
          roadmap_id: roadmapId,
          stream: {
            id: `SEO-ISSUE-${sha256(`${type}\n${path}`).toUpperCase().slice(0, 12)}`,
            name: `SEO: ${label}`.slice(0, STREAM_NAME_MAX),
            summary,
            tags: ['seo-remediation', 'quoxseo-issue'],
          },
        },
      },
      risk: 'low',
      producer_key: producerKey,
    },
    findingRef: ref,
  };
}

// Exactly one of recommendation_id or issue: { type, path }. Returns { recId } or { issue }, or null when invalid.
function parseTarget(body) {
  const hasRec = body.recommendation_id !== undefined;
  const hasIssue = body.issue !== undefined;
  if (hasRec === hasIssue) return null;
  if (hasRec) {
    const recId = body.recommendation_id;
    return Number.isInteger(recId) && recId >= 1 && recId <= MAX_REC_ID ? { recId } : null;
  }
  const i = body.issue;
  if (!i || typeof i !== 'object' || Array.isArray(i)) return null;
  if (typeof i.type !== 'string' || !ISSUE_TYPE_RE.test(i.type)) return null;
  if (typeof i.path !== 'string' || !i.path.startsWith('/') || i.path.length > MAX_ISSUE_PATH) return null;
  return { issue: { type: i.type, path: i.path } };
}

function defaultSeoFetch(url, opts) { return fetch(url, opts); }

/** The dedupe key for one validated target: one proposal per recommendation (or issue) per org. */
function producerKeyFor(target) {
  return target.recId !== undefined
    ? `quoxseo:rec:${target.recId}`
    : `${ISSUE_PREFIX}${target.issue.type}:${sha256(target.issue.path).slice(0, 16)}`;
}

/** The id of the proposal already filed for this target in this org, or null. */
function priorProposalId(db, orgId, target) {
  const row = db.prepare('SELECT id FROM proposals WHERE org_id = ? AND producer_key = ?').get(orgId, producerKeyFor(target));
  return row ? row.id : null;
}

/**
 * The ONE promote core, shared by POST /api/v1/proposals/from-seo and chat's proposals_from_seo tool.
 * ctx is the store ctx (org from the token or the turn, never from input). Exactly one of recommendationId or
 * issue { type, path }, plus roadmapId. Reads quox-seo with GET only, as ctx.orgId. Returns { status, body }
 * (201 created, 200 replay, 404 not found) or throws ProposalError (invalid input, quox-seo unavailable, store errors).
 */
async function promoteFromSeo(db, ctx, { recommendationId, issue, roadmapId } = {}, { seoFetch = defaultSeoFetch, seoUrl = '', onProposalChanged } = {}) {
  const asBody = {};
  if (recommendationId !== undefined) asBody.recommendation_id = recommendationId;
  if (issue !== undefined) asBody.issue = issue;
  const target = parseTarget(asBody);
  if (!target) throw new S.ProposalError('invalid_input', 400, 'send exactly one of recommendation_id (a positive integer, the Action Queue id) or issue: { type, path } (type in a-z and _, path starting with / and at most 512 characters)');
  const rid = typeof roadmapId === 'string' ? roadmapId.trim() : '';
  if (!rid || rid.length > 200) throw new S.ProposalError('invalid_input', 400, 'roadmap_id is required: the roadmap the remediation stream is filed on');
  const base = String(typeof seoUrl === 'function' ? seoUrl() : seoUrl || '').replace(/\/+$/, '');

  // One GET to quox-seo, read as that org. Throws on anything but a 2xx so an outage is never "not found".
  async function readSeo(orgId, pathAndQuery, what) {
    let resp;
    try {
      resp = await seoFetch(`${base}${pathAndQuery}`, { method: 'GET', headers: { Accept: 'application/json', 'X-Quoxseo-Org': orgId } });
    } catch (err) {
      throw new S.ProposalError('quoxseo_unavailable', 502, 'QuoxSEO could not be reached, so nothing was promoted');
    }
    if (!resp || !resp.ok) throw new S.ProposalError('quoxseo_unavailable', 502, `QuoxSEO answered ${resp ? resp.status : 'nothing'}, so nothing was promoted`);
    const body = await resp.json().catch(() => null);
    if (body === null) throw new S.ProposalError('quoxseo_unavailable', 502, `QuoxSEO returned an unreadable ${what}, so nothing was promoted`);
    return body;
  }

  // The org's open queue.
  async function readOpenQueue(orgId) {
    const body = await readSeo(orgId, QUEUE_PATH, 'queue');
    const rows = body && Array.isArray(body.data) ? body.data : (Array.isArray(body) ? body : null);
    if (!rows) throw new S.ProposalError('quoxseo_unavailable', 502, 'QuoxSEO returned an unreadable queue, so nothing was promoted');
    return rows;
  }

  // The org's latest-crawl issues of one type.
  async function readIssues(orgId, type) {
    const body = await readSeo(orgId, `${ISSUES_PATH}?type=${encodeURIComponent(type)}&limit=1000`, 'issue list');
    if (!body || typeof body !== 'object' || !Array.isArray(body.issues)) throw new S.ProposalError('quoxseo_unavailable', 502, 'QuoxSEO returned an unreadable issue list, so nothing was promoted');
    return body;
  }

  // Resolves the draft for the validated target, or a 404 result ({ notFound }).
  async function draftFor(orgId) {
    if (target.recId !== undefined) {
      const recId = target.recId;
      const rows = await readOpenQueue(orgId);
      const rec = rows.find((r) => r && Number(r.id) === recId && (r.state === undefined || r.state === 'open'));
      if (!rec) return { notFound: { error: 'recommendation_not_open', message: `recommendation ${recId} is not in this org's open Action Queue (it may be dismissed, done, outside the 200 highest-priority open items, or another org's)` } };
      return { draft: draftFromRecommendation(rec, rid, recId) };
    }
    const { type, path } = target.issue;
    const body = await readIssues(orgId, type);
    const found = body.issues.find((i) => i && i.type === type && i.path === path);
    if (!found) return { notFound: { error: 'issue_not_found', message: `no ${type} issue on ${path} in this org's latest QuoxSEO crawl (it may be fixed already, or another org's)` } };
    return { draft: draftFromIssue(found, rid, type, path, body.crawl_id) };
  }

  const producerKey = producerKeyFor(target);
  // One proposal per recommendation (or issue) per org: a repeat promote returns it, whoever asks and whatever the
  // queue says now (a revision is the way to change it, by its producer).
  const prior = () => db.prepare('SELECT id FROM proposals WHERE org_id = ? AND producer_key = ?').get(ctx.orgId, producerKey);
  const replayOf = (row) => {
    const proposal = S.getProposal(db, ctx, row.id);
    const opp = db.prepare('SELECT id FROM opportunities WHERE org_id = ? AND producer_key = ?').get(ctx.orgId, producerKey);
    return { status: 200, body: { proposal, opportunity: opp ? S.listOpportunities(db, ctx).find((o) => o.id === opp.id) || { id: opp.id } : null, replay: true } };
  };
  const existing = prior();
  if (existing) return replayOf(existing);

  const found = await draftFor(ctx.orgId);
  if (found.notFound) return { status: 404, body: found.notFound };
  const { draft } = found;
  let created;
  try {
    const o = S.createOpportunity(db, ctx, draft.opportunity);
    const proposal = S.createProposal(db, ctx, {
      ...draft.proposal,
      sources: [{ type: 'finding', ref: draft.findingRef }, { type: 'opportunity', ref: o.opportunity.id }],
    });
    created = { proposal, opportunity: o.opportunity };
  } catch (err) {
    // A concurrent promote of the same recommendation or issue won the unique producer_key: return its proposal.
    const raced = /UNIQUE/i.test(String(err && err.message)) ? prior() : null;
    if (raced) return replayOf(raced);
    throw err;
  }
  // P4: file the deciders' inbox card now rather than on the next tick. Never awaited, never fails the write.
  if (typeof onProposalChanged === 'function') {
    try { Promise.resolve(onProposalChanged()).catch(() => {}); } catch { /* the card scheduler catches up */ }
  }
  return { status: 201, body: { ...created, replay: false } };
}

function mount(app, deps = {}) {
  const auth = deps.requireServiceOrUserAuth();
  const entitled = deps.requirePluginEntitlement('quoxseo');
  const resolveOrg = deps.resolveCallerOrgId || realResolveCallerOrgId;
  const liveMembership = deps.liveMembership || defaultLiveMembership;
  const seoFetch = deps.seoFetch || defaultSeoFetch;
  const seoUrl = () => String(deps.quoxseoUrl || process.env.QUOXSEO_URL || 'http://quoxseo:3110').replace(/\/+$/, '');

  app.post(PROMOTE_PATH, auth, entitled, async (req, res) => {
    const body = req.body || {};
    const bad = S.forbiddenProducerFields(body);
    if (bad.length) return res.status(422).json({ error: 'producer_field_forbidden', message: 'a producer supplies content only; these fields are set by the platform', fields: bad });
    const target = parseTarget(body);
    if (!target) return res.status(400).json({ error: 'invalid_input', message: 'send exactly one of recommendation_id (a positive integer, the Action Queue id) or issue: { type, path } (type in a-z and _, path starting with / and at most 512 characters)' });
    const roadmapId = typeof body.roadmap_id === 'string' ? body.roadmap_id.trim() : '';
    if (!roadmapId || roadmapId.length > 200) return res.status(400).json({ error: 'invalid_input', message: 'roadmap_id is required: the roadmap the remediation stream is filed on' });
    if (!S.isReady()) return res.status(503).json({ error: 'storage_unavailable' });
    const ctx = ctxFrom(req, resolveOrg);
    if (!ctx.actorKind) return res.status(401).json({ error: 'actor_required' });
    if (!ctx.orgId) return res.status(400).json({ error: 'org_context_required' });
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    try {
      const r = await promoteFromSeo(S.handle(), ctx, {
        ...(target.recId !== undefined ? { recommendationId: target.recId } : { issue: target.issue }),
        roadmapId,
      }, { seoFetch, seoUrl: seoUrl(), onProposalChanged: deps.onProposalChanged });
      return res.status(r.status).json(r.body);
    } catch (err) {
      if (err instanceof S.ProposalError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
      console.error('[Proposals] SEO promote failed:', err && err.message);
      return res.status(500).json({ error: 'proposals_failed' });
    }
  });
}

module.exports = { PROMOTE_PATH, mount, promoteFromSeo, parseTarget, producerKeyFor, priorProposalId, draftFromRecommendation, draftFromIssue };
