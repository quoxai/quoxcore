'use strict';
/**
 * QINTEL-Q6: proposals_draft, the proposal drafter on QUOXPROPOSALS. A drafter never decides.
 *
 * Chat (or an attached agent) FILES one pending proposal for a person to decide. The only action it can build is
 * { quoxplan_handoff: { roadmap_id, stream } } (P2a), checked by the same validator the store runs at create. It
 * goes through the store's createProposalIdempotent, the function POST /api/v1/proposals uses, as producer
 * { actorKind: 'agent', actorId: ctx.agentId }, org ONLY from ctx.orgId. The model can never pass an action
 * object, a quoxflow action, or any state, actor, decision, approval or org field: the input is an allowlist.
 *
 * Idempotency key draft:<conversation or turn id>:<stream.id>, so a retried turn replays and never files twice.
 * Caps (in memory, per collector process): 3 new drafts per turn, 20 per org per rolling hour. A refusal writes
 * nothing. No decide, approve or reject path exists here; deciding stays a person's act on the proposal's card.
 */

const S = require('./proposals/store.js');

const TURN_CAP = 3;
const ORG_CAP_PER_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;
const TURN_WINDOW_MS = HOUR_MS; // a turn's counter is dropped after this (no unbounded growth)
const SUMMARY_MAX = 2000;
const TITLE_MAX = 200;
const INPUT_KEYS = ['title', 'summary', 'roadmap_id', 'stream', 'sources', 'risk'];
// QINTEL 2026-11-24: a held call is re-run on resume with the shared withApprovalGate's own control fields, which the
// gate verifies itself; they pass the allowlist (every other unknown field is still refused), like contactsqTools.
const GATE_CONTROL_FIELDS = ['_approvalId', '_resumeToken'];
const STREAM_KEYS = ['id', 'name', 'summary', 'tags'];
const DRAFT_RISKS = ['low', 'medium', 'high']; // a drafter never files critical
const DECIDE_NOTE = 'Filed for a person to decide. A person must approve or reject it on its card or the /proposals page; I cannot approve, reject or decide it.';

// quox#1841: the caps are durable claims in proposals.db (lib/proposals/filingCaps.js), so a restart keeps them.
const CAPS = require('./proposals/filingCaps.js');
const CAP_TOOL = 'proposals_draft';
function _resetDraftCaps() { try { CAPS.reset(S.handle(), CAP_TOOL); } catch { /* no store yet */ } }
function _turnCountSize() { try { return CAPS.turnKeyCount(S.handle(), CAP_TOOL); } catch { return 0; } }

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const refuse = (error) => ({ success: false, error });

function turnKeyOf(ctx) { return str(ctx.turnId) || str(ctx.turn_id) || str(ctx.corrId) || str(ctx.corr) || ''; }
function convKeyOf(ctx) { return str(ctx.conversationId) || str(ctx.session_id) || str(ctx.sessionId) || ''; }

/** Validate the model input against the allowlist and build the store body. Throws a message string. */
function buildBody(input) {
  if (!isPlainObject(input)) throw 'input must be an object';
  const extra = Object.keys(input).filter((k) => !INPUT_KEYS.includes(k) && !GATE_CONTROL_FIELDS.includes(k));
  if (extra.length) throw `proposals_draft accepts only ${INPUT_KEYS.join(', ')}; refused fields: ${extra.join(', ')} (the action, state, actor and org are set by the platform, never by a drafter)`;
  const title = str(input.title);
  if (!title || title.length > TITLE_MAX) throw `title is required (at most ${TITLE_MAX} characters)`;
  const summary = str(input.summary);
  if (!summary || summary.length > SUMMARY_MAX) throw `summary is required (at most ${SUMMARY_MAX} characters)`;
  const roadmapId = str(input.roadmap_id);
  if (!roadmapId) throw 'roadmap_id is required';
  if (!isPlainObject(input.stream)) throw 'stream is required ({ id, name, summary?, tags? })';
  const streamExtra = Object.keys(input.stream).filter((k) => !STREAM_KEYS.includes(k));
  if (streamExtra.length) throw `stream accepts only ${STREAM_KEYS.join(', ')}; refused fields: ${streamExtra.join(', ')}`;
  const stream = {};
  for (const k of STREAM_KEYS) if (input.stream[k] !== undefined && input.stream[k] !== null) stream[k] = input.stream[k];
  const risk = input.risk === undefined || input.risk === null || input.risk === '' ? 'medium' : input.risk;
  if (!DRAFT_RISKS.includes(risk)) throw `risk must be one of ${DRAFT_RISKS.join(', ')}`;
  const action = { [S.HANDOFF_KEY]: { roadmap_id: roadmapId, stream } };
  try { S.validateHandoffAction(action); } catch (e) {
    const msg = (e && e.message) || 'invalid quoxplan_handoff';
    // quox#1958: a lower case id is still refused, but the refusal names the exact id to resend so one retry lands.
    const upper = typeof stream.id === 'string' ? stream.id.toUpperCase() : '';
    if (upper && upper !== stream.id && S.STREAM_ID_RE.test(upper)) throw `${msg}; resend with stream.id ${upper}`;
    throw msg;
  }
  const body = { content: { title, summary }, action, risk };
  if (input.sources !== undefined && input.sources !== null) body.sources = input.sources;
  return { body, streamId: stream.id };
}

function capMessage(reason) {
  return reason === 'turn'
    ? `At most ${TURN_CAP} proposals can be drafted in this turn; nothing was filed. Tell the user which drafts were filed and stop.`
    : `This org has reached the limit of ${ORG_CAP_PER_HOUR} drafted proposals per hour; nothing was filed. Say so and try again later.`;
}

const proposals_draft = {
  name: 'proposals_draft',
  description: 'QuoxProposals drafter: FILE one proposal for a person to decide, proposing a new QuoxPlan stream on a roadmap (the only action a draft can carry is a QuoxPlan handoff: roadmap_id + stream). Use when the user asks you to draft, file or raise a proposal for a new stream, or to turn a finding or opportunity into a proposal (cite it in sources). The proposal is filed pending; this tool never approves, rejects or decides anything, and a drafted proposal is not a decision or a created stream. After filing, tell the user its id and that a person must approve it on its card or the /proposals page. At most 3 drafts per turn.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      title: { type: 'string', description: 'Short proposal title (what a person is being asked to decide).' },
      summary: { type: 'string', description: 'Why this stream should exist, at most 2000 characters.' },
      roadmap_id: { type: 'string', description: 'The QuoxPlan roadmap the stream would be added to.' },
      stream: {
        type: 'object',
        additionalProperties: false,
        description: 'The proposed stream.',
        properties: {
          id: { type: 'string', description: 'Stream id, upper case letters, digits and hyphens (e.g. SEO-CRAWL).' },
          name: { type: 'string', description: 'Stream name.' },
          summary: { type: 'string', description: 'Optional stream summary.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
        },
        required: ['id', 'name'],
      },
      sources: {
        type: 'array',
        description: 'Optional findings or opportunities this proposal comes from.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { type: { type: 'string', enum: ['finding', 'opportunity'] }, ref: { type: 'string' } },
          required: ['type', 'ref'],
        },
      },
      risk: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Risk of the proposed change; defaults to medium.' },
    },
    required: ['title', 'summary', 'roadmap_id', 'stream'],
  },
  execute: async (input, ctx) => {
    const c = ctx || {};
    const orgId = str(c.orgId);
    if (!orgId) return refuse('No organization context for this turn; refusing to file a proposal.');
    const convKey = convKeyOf(c);
    const turnKey = turnKeyOf(c) || convKey;
    const replayKey = convKey || turnKey;
    if (!replayKey) return refuse('No conversation or turn id for this turn, so a retry could file twice; refusing to file a proposal.');

    let built;
    try { built = buildBody(input); } catch (msg) { return refuse(String(msg)); }

    const sctx = { orgId, actorKind: 'agent', actorId: String(c.agentId || 'quox'), userId: c.userId ? String(c.userId) : null, onBehalfOf: c.userId ? String(c.userId) : null };
    const idemKey = `draft:${replayKey}:${built.streamId}`;
    const now = Date.now();

    let db;
    try { db = S.handle(); } catch (err) {
      return refuse('The QuoxProposals store is not available right now; nothing was filed. Say so.');
    }
    // A replay of an already-filed draft is not a new filing and is never refused by a cap.
    let prior = null;
    try {
      prior = db.prepare('SELECT proposal_id FROM proposal_idempotency WHERE org_id = ? AND producer_kind = ? AND producer_id = ? AND idem_key = ?')
        .get(orgId, 'agent', sctx.actorId, idemKey);
    } catch { prior = null; }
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
      const r = S.createProposalIdempotent(db, sctx, built.body, idemKey, { now });
      if (r.replay) CAPS.release(db, claimId); // a replay is not a new filing: give the slot back
      return {
        success: true,
        source: 'QuoxProposals store',
        proposal_id: r.proposal.id,
        state: r.proposal.state,
        replay: r.replay,
        title: built.body.content.title,
        note: DECIDE_NOTE,
      };
    } catch (err) {
      CAPS.release(db, claimId); // nothing new was filed
      if (err instanceof S.ProposalError) {
        if (err.code === 'idempotency_conflict') return refuse(`A different draft for stream ${built.streamId} was already filed in this conversation (${(err.extra && err.extra.proposal_id) || 'see proposals_list'}); nothing new was filed.`);
        if (err.code === 'storage_unavailable') return refuse('The QuoxProposals store is not available right now; nothing was filed. Say so.');
        return refuse(err.message);
      }
      return refuse(`The proposal could not be filed (${(err && err.code) || 'error'}); nothing was filed. Say so.`);
    }
  },
};

// buildBody and INPUT_KEYS are shared with the person's twin, POST /api/v1/proposals/drafts (lib/proposals/draftRoute.js).
module.exports = { PROPOSALS_DRAFT_TOOLS: { proposals_draft }, buildBody, INPUT_KEYS, CAP_TOOL, TURN_CAP, ORG_CAP_PER_HOUR, TURN_WINDOW_MS, _resetDraftCaps, _turnCountSize };
