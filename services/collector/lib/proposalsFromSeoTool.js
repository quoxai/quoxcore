'use strict';
/**
 * QUOXPROPOSALS P3 rung 2: proposals_from_seo, chat's way to turn ONE QuoxSEO finding (a crawl issue type + path, or
 * an Action Queue recommendation id) into ONE pending remediation proposal on a QuoxPlan roadmap. A filer never decides.
 *
 * It runs the SAME core as POST /api/v1/proposals/from-seo (seoProducer.promoteFromSeo): quox-seo is only READ (GET,
 * as the turn's org), dedupe is one proposal per finding per org, the P4 inbox card is nudged. Modelled on
 * proposals_draft: filed AS the agent ({ actorKind: 'agent', actorId: ctx.agentId }) on behalf of the turn's person
 * (onBehalfOf), so that person cannot decide it alone (decision.js self-decision rule). The org comes from ctx.orgId
 * only; the input is an allowlist with no action, state, actor or org field. The person must still be a live, active
 * member (the route's live-member gate, the same lookup the proposals read tools use). The quoxseo entitlement is
 * enforced at the executeTool choke (agentTools.js TOOL_REQUIRES_PLUGIN), like every governed native tool.
 *
 * Caps (in memory, per collector process, same shape as proposals_draft): 3 new filings per turn, 20 per org per
 * rolling hour. A replay of an already-filed finding is never capped. A refusal writes nothing.
 */

const S = require('./proposals/store.js');
const SEO = require('./proposals/seoProducer.js');

const TURN_CAP = 3;
const ORG_CAP_PER_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;
const TURN_WINDOW_MS = HOUR_MS;
const INPUT_KEYS = ['issue_type', 'path', 'recommendation_id', 'roadmap_id'];
// QINTEL 2026-11-24: a held call is re-run on resume with the shared withApprovalGate's own control fields, which the
// gate verifies itself; they pass the allowlist (every other unknown field is still refused), like contactsqTools.
const GATE_CONTROL_FIELDS = ['_approvalId', '_resumeToken'];

// Test seam: quox-seo fetch, the live-membership lookup and the inbox-card nudge. null restores production.
let deps = null;
function _setDepsForTesting(d) { deps = d && typeof d === 'object' ? d : null; }
function seoFetch(url, opts) { return (deps && deps.seoFetch) ? deps.seoFetch(url, opts) : fetch(url, opts); }
function lookupMember(orgId, userId) {
  if (deps && deps.liveMembership) return deps.liveMembership(orgId, userId);
  return require('./proposals/routes.js').defaultLiveMembership(orgId, userId);
}
function nudge() {
  if (deps && deps.onProposalChanged) return deps.onProposalChanged();
  return require('./proposals/inboxCards.js').defaultRunner().nudge();
}
const seoUrl = () => String(process.env.QUOXSEO_URL || 'http://quoxseo:3110').replace(/\/+$/, '');

// quox#1841: durable claims in proposals.db (lib/proposals/filingCaps.js), taken BEFORE the quox-seo await so parallel
// calls cannot overshoot, and kept across a restart. A replay or a refused filing gives its slot back.
const CAPS = require('./proposals/filingCaps.js');
const CAP_TOOL = 'proposals_from_seo';
function _resetFromSeoCaps() { try { CAPS.reset(S.handle(), CAP_TOOL); } catch { /* no store yet */ } }
function _turnCountSize() { try { return CAPS.turnKeyCount(S.handle(), CAP_TOOL); } catch { return 0; } }
function capMessage(reason) {
  return reason === 'turn'
    ? `At most ${TURN_CAP} SEO findings can be turned into proposals in this turn; nothing was filed. Tell the user which were filed and stop.`
    : `This org has reached the limit of ${ORG_CAP_PER_HOUR} SEO proposals per hour; nothing was filed. Say so and try again later.`;
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const refuse = (error) => ({ success: false, error });

function personOf(ctx) {
  const u = ctx && ctx.userId ? String(ctx.userId) : '';
  if (!u || u.toLowerCase() === 'system') return null;
  if (ctx.actorType && !['user', 'human'].includes(String(ctx.actorType).toLowerCase())) return null;
  return u;
}
function turnKeyOf(ctx, userId) {
  return str(ctx.turnId) || str(ctx.turn_id) || str(ctx.corrId) || str(ctx.corr)
    || str(ctx.conversationId) || str(ctx.session_id) || str(ctx.sessionId) || `person:${userId}`;
}

/** Validate the model input against the allowlist. Returns { target, roadmapId } or throws a message string. */
function parseInput(input) {
  if (!isPlainObject(input)) throw 'input must be an object';
  const extra = Object.keys(input).filter((k) => !INPUT_KEYS.includes(k) && !GATE_CONTROL_FIELDS.includes(k));
  if (extra.length) throw `proposals_from_seo accepts only ${INPUT_KEYS.join(', ')}; refused fields: ${extra.join(', ')} (the action, state, actor and org are set by the platform)`;
  const roadmapId = str(input.roadmap_id);
  if (!roadmapId || roadmapId.length > 200) throw 'roadmap_id is required: the QuoxPlan roadmap the remediation stream is filed on (find it with quoxplan_roadmaps)';
  const hasRec = input.recommendation_id !== undefined && input.recommendation_id !== null;
  const hasIssue = (input.issue_type !== undefined && input.issue_type !== null) || (input.path !== undefined && input.path !== null);
  const body = {};
  if (hasRec) body.recommendation_id = input.recommendation_id;
  if (hasIssue) body.issue = { type: input.issue_type, path: input.path };
  const target = SEO.parseTarget(body);
  if (!target) throw 'send exactly one of recommendation_id (a positive integer, the Action Queue id) or issue_type + path (issue_type in a-z and _, as quoxseo_issues reports it, e.g. orphan; path starting with /, as in the issue)';
  return { target, roadmapId };
}

function resultFor(r, roadmapId) {
  const p = r.body.proposal;
  const h = (p && p.action && p.action[S.HANDOFF_KEY]) || {};
  const stream = h.stream || {};
  const filedFor = `Approving it files stream ${stream.id} ("${stream.name}") on roadmap ${h.roadmap_id || roadmapId}. It does not mark the SEO finding resolved; the next crawl does that once the fix is live.`;
  const decider = 'It needs an org owner or admin other than you (the person who asked) to approve or reject it on its card or the /proposals page; I cannot decide it.';
  const note = r.body.replay
    ? `This finding already has proposal ${p.id} (filed earlier); nothing new was filed. Its state is ${p.state}. ${p.state === 'pending' ? `${decider} ` : ''}${filedFor}`
    : `Filed proposal ${p.id}, pending. ${decider} ${filedFor}`;
  return {
    success: true,
    source: 'QuoxProposals store (finding read from QuoxSEO)',
    proposal_id: p.id,
    state: p.state,
    replay: !!r.body.replay,
    title: p.content && p.content.title,
    roadmap_id: h.roadmap_id || roadmapId,
    stream_id: stream.id,
    stream_name: stream.name,
    note,
  };
}

const proposals_from_seo = {
  name: 'proposals_from_seo',
  description: 'QuoxProposals from QuoxSEO: turn ONE SEO finding into ONE pending fix proposal on a QuoxPlan roadmap, for a person to sign off. Use when the user asks to turn a site audit / crawl issue (orphan page, missing title, broken link, sitemap, indexing) or an Action Queue recommendation into a (fix) proposal. Give issue_type + path exactly as quoxseo_issues reports them, or recommendation_id, plus roadmap_id (find it by name with quoxplan_roadmaps). The finding is read from QuoxSEO and the proposal is filed pending; this tool never approves, rejects or decides anything, and filing or approving it does not mark the finding resolved (the next crawl does). After filing, tell the user its id and that an owner or admin other than them must approve it. One proposal per finding; at most 3 per turn.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      issue_type: { type: 'string', description: 'The crawl issue type as quoxseo_issues reports it (a-z and _), e.g. orphan, missing_title. Use with path.' },
      path: { type: 'string', description: 'The page path of the issue, starting with /, exactly as quoxseo_issues reports it. Use with issue_type.' },
      recommendation_id: { type: 'integer', description: 'Instead of issue_type + path: an open QuoxSEO Action Queue recommendation id.' },
      roadmap_id: { type: 'string', description: 'The QuoxPlan roadmap id the remediation stream would be filed on (quoxplan_roadmaps lists them).' },
    },
    required: ['roadmap_id'],
  },
  execute: async (input, ctx) => {
    const c = ctx || {};
    const orgId = str(c.orgId);
    if (!orgId) return refuse('No organization context for this turn; refusing to file a proposal.');
    const userId = personOf(c);
    if (!userId) return refuse('No person behind this turn to file the proposal for; refusing to file a proposal. A person must ask for it.');

    let parsed;
    try { parsed = parseInput(input); } catch (msg) { return refuse(String(msg)); }

    // The route's live-member gate: the turn token can be an hour stale. Fail closed.
    let m;
    try { m = await lookupMember(orgId, userId); } catch (err) {
      return refuse('Membership check unavailable right now, so nothing was filed. Say so and try again later.');
    }
    if (!m || m.active !== true || typeof m.role !== 'string' || !m.role.trim()) {
      return refuse('You are no longer an active member of this org, so nothing was filed. Say so.');
    }

    let db;
    try { db = S.handle(); } catch (err) {
      return refuse('The QuoxProposals store is not available right now; nothing was filed. Say so.');
    }
    const sctx = { orgId, actorKind: 'agent', actorId: String(c.agentId || 'quox'), userId, onBehalfOf: userId };
    const turnKey = turnKeyOf(c, userId);
    const now = Date.now();
    // A replay of an already-filed finding is not a new filing and is never refused by a cap.
    let prior = null;
    try { prior = SEO.priorProposalId(db, orgId, parsed.target); } catch { prior = null; }
    let claimId = null;
    if (!prior) {
      let c2;
      try { c2 = CAPS.claim(db, { tool: CAP_TOOL, orgId, turnKey, now, turnCap: TURN_CAP, orgCapPerHour: ORG_CAP_PER_HOUR, turnWindowMs: TURN_WINDOW_MS }); } catch (err) {
        return refuse('The QuoxProposals store could not record this filing; nothing was filed. Say so.');
      }
      if (!c2.ok) return refuse(capMessage(c2.reason));
      claimId = c2.id;
    }

    try {
      const r = await SEO.promoteFromSeo(db, sctx, {
        ...(parsed.target.recId !== undefined ? { recommendationId: parsed.target.recId } : { issue: parsed.target.issue }),
        roadmapId: parsed.roadmapId,
      }, { seoFetch, seoUrl: seoUrl(), onProposalChanged: nudge });
      if (r.status !== 201) CAPS.release(db, claimId); // a replay or a refusal is not a new filing
      if (r.status === 404) return refuse(`${(r.body && r.body.message) || 'That finding was not found'}; nothing was filed. Say so; check it with quoxseo_issues.`);
      return resultFor(r, parsed.roadmapId);
    } catch (err) {
      CAPS.release(db, claimId); // nothing new was filed
      if (err instanceof S.ProposalError) {
        if (err.code === 'storage_unavailable') return refuse('The QuoxProposals store is not available right now; nothing was filed. Say so.');
        return refuse(`${err.message}; nothing was filed. Say so.`);
      }
      return refuse(`The proposal could not be filed (${(err && err.code) || 'error'}); nothing was filed. Say so.`);
    }
  },
};

module.exports = { PROPOSALS_FROM_SEO_TOOLS: { proposals_from_seo }, TURN_CAP, ORG_CAP_PER_HOUR, TURN_WINDOW_MS, _resetFromSeoCaps, _turnCountSize, _setDepsForTesting };
