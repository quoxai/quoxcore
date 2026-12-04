'use strict';
/**
 * QINTEL proposals loop piece 4 (VULCAN ruling 2026-11-27 21:19Z): proposals_request_decision. Chat FILES a decision
 * request as an approval card; a PERSON decides it. Chat itself never decides.
 *
 * The card is the shared approval machinery (withApprovalGate, AGENT_ALWAYS_PROPOSE_TOOLS in approvalGate.js), reached
 * FIRST: the binding and every refusal run inside the gate's preCardRefusal, before any card is filed. The binding
 * pins the proposal id, its current_revision, current_round and action_hash plus the verb (and until / comment) into
 * the gate input, so the gate's input fingerprint covers exactly what the person approves. One card per proposal and
 * round across the org: a second request returns the pending card that already exists.
 *
 * Who answers is the existing inbox boundary: approval cards are high priority, so the auth inbox asks for the step-up
 * PIN, refuses self-approval and refuses agents and service keys without a human decision token. Execution runs ONLY
 * on the human resume (toolResume.js sets ctx._claimedApproval for THIS approval, tool and org, server side) and only
 * when the stored decision says a human made it (decided_is_human). The approver must still be a live owner or admin
 * (the same lookup the decide route runs), and the decision goes through D.decide, the function the decide route
 * calls, AS the approver: the receipt names them. A high or critical risk revision also needs the PIN to have been
 * verified on that decision. If the bound revision or round is no longer current, nothing is decided (stale_ref) and
 * the request must be filed again: it never retargets.
 *
 * Known limit: a proposal drafted at the approver's own request, in an org where they are the only owner or admin
 * (the QINTEL-R1 solo-owner exception), needs a PIN bound to that exact decision, which a card cannot carry. decide()
 * keeps its refusal there; that person decides with `quox proposals decide` or on /proposals.
 */

const S = require('./proposals/store.js');
const D = require('./proposals/decision.js');

const TOOL = 'proposals_request_decision';
const VERBS = ['approve', 'reject', 'defer'];
const USER_KEYS = ['proposal', 'verb', 'until', 'comment'];
const BOUND_KEYS = ['proposal_id', 'verb', 'revision', 'round', 'action_hash', 'until', 'comment'];
const GATE_CONTROL_FIELDS = ['_approvalId', '_resumeToken'];
const COMMENT_MAX = 2000;
const HANDLE_FLOOR = 4;
const HIGH_RISK = new Set(['high', 'critical']);
// ALLOWLIST: the approver must be a human user id exactly as the auth inbox respond handler sends it (a ULID).
const HUMAN_USER_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const VERB_WORDS = { approve: 'approve', reject: 'reject', defer: 'defer' };

let _gateOverride = null;
function _setGateForTest(fn) { _gateOverride = typeof fn === 'function' ? fn : null; }
function gate() { return _gateOverride || require('./approvalGate.js').withApprovalGate; }

// Test seam for the live membership lookup (the decide route's default); null restores the default.
let liveMembership = null;
function setLiveMembership(fn) { liveMembership = typeof fn === 'function' ? fn : null; }
function lookup(orgId, userId) {
  if (liveMembership) return liveMembership(orgId, userId);
  return require('./proposals/routes.js').defaultLiveMembership(orgId, userId);
}

const refuse = (error, code) => ({ success: false, error, ...(code ? { error_code: code } : {}) });
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const orgOf = (ctx) => (ctx && typeof ctx.orgId === 'string' && ctx.orgId ? ctx.orgId : null);

function personOf(ctx) {
  const u = ctx && ctx.userId ? String(ctx.userId) : '';
  if (!u || u.toLowerCase() === 'system' || u.startsWith('system:')) return null;
  if (ctx.actorType && !['user', 'human'].includes(String(ctx.actorType).toLowerCase())) return null;
  return u;
}

/** Markdown-inert one line of producer text (a proposal title is untrusted). */
function plain(s, max = 200) {
  return String(s || '').replace(/[\r\n\t]+/g, ' ').replace(/[`*_[\]<>#|\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function dayText(ms) {
  const d = new Date(Number(ms));
  return Number.isFinite(d.getTime()) ? d.toISOString().replace('T', ' ').replace(/:\d\d\.\d{3}Z$/, ' UTC') : String(ms);
}

/** A full prp_ id as given, else a unique id prefix (the short handle `quox proposals list` prints) in this org. */
function resolveProposal(db, orgId, given) {
  const s = str(given);
  if (!s) return { error: 'Name the proposal: its id or the short handle from proposals_list. Nothing was filed.' };
  if (s.startsWith('prp_')) {
    const p = S.proposalRow(db, orgId, s);
    return p ? { p } : { error: `Proposal ${plain(s, 60)} was not found in this org, so nothing was filed. Do not guess; proposals_list lists them.` };
  }
  if (!/^[0-9a-z]+$/i.test(s) || s.length < HANDLE_FLOOR) {
    return { error: `"${plain(s, 60)}" is not a proposal id or handle (a handle is at least ${HANDLE_FLOOR} letters or digits). Use proposals_list to find the proposal, then pass its id. Nothing was filed.` };
  }
  const rows = db.prepare("SELECT id FROM proposals WHERE org_id = ? AND lower(substr(id, 5)) LIKE ? || '%' AND id LIKE 'prp\\_%' ESCAPE '\\' LIMIT 11")
    .all(orgId, s.toLowerCase());
  if (rows.length === 1) return { p: S.proposalRow(db, orgId, rows[0].id) };
  if (rows.length === 0) return { error: `No proposal id starts with "${plain(s, 60)}" in this org, so nothing was filed. Do not guess; proposals_list lists them.` };
  return { error: `"${plain(s, 60)}" matches more than one proposal (${rows.slice(0, 10).map((r) => r.id).join(', ')}), so nothing was filed. Use the full id.` };
}

function titleOf(db, p) {
  const rev = S.revisionRow(db, p.org_id, p.id, p.current_revision);
  let c = null;
  try { c = rev && rev.content_json ? JSON.parse(rev.content_json) : null; } catch { c = null; }
  return plain((c && (c.title || c.summary)) || p.id);
}

/**
 * The pending card for this proposal and round, if one exists (one card per proposal + round, org-wide). Reads the
 * tool approval store, which holds the bound input of every pending card.
 */
function pendingCardFor(orgId, proposalId, round) {
  const rows = require('./toolApprovalStore.js').listPendingForTool({ org_id: orgId, tool_name: TOOL });
  for (const r of rows) {
    let i = null;
    try { i = JSON.parse(r.input_json || 'null'); } catch { i = null; }
    if (i && i.proposal_id === proposalId && i.round === round) return r;
  }
  return null;
}

/** Refuse any field outside the allowlist. Bound fields are only ever accepted on the gate's own resume. */
function shapeRefusal(input) {
  if (!isObj(input)) return refuse('input must be an object. Nothing was filed.');
  const resuming = !!(input._approvalId && input._resumeToken);
  if (input._resumeToken && !input._approvalId) return refuse('A resume token comes only from the approval resume, never from chat. Nothing was filed.');
  const allowed = resuming ? BOUND_KEYS : USER_KEYS;
  const extra = Object.keys(input).filter((k) => !allowed.includes(k) && !GATE_CONTROL_FIELDS.includes(k));
  if (extra.length) {
    return refuse(`${TOOL} accepts only ${USER_KEYS.join(', ')}; refused fields: ${extra.join(', ')} (the revision, round and action are bound by the platform, and the org and the decider are never set by chat). Nothing was filed.`);
  }
  return null;
}

/**
 * Inside the gate, before any card: validate, resolve, bind (into gateInput, in place, so the card and the
 * fingerprint carry the binding) and dedupe. Returns null to carry on, or the result that ends the call.
 */
async function bindBeforeCard(input, gateInput, ctx) {
  const bad = shapeRefusal(input);
  if (bad) return bad;
  if (input._approvalId && input._resumeToken) return null; // the gate verifies the token and the fingerprint
  const orgId = orgOf(ctx);
  if (!orgId) return refuse('No organization context for this turn; refusing to file a decision request.');
  const userId = personOf(ctx);
  if (!userId) return refuse('A decision request is filed for a person in a conversation; there is no person behind this turn, so nothing was filed.');
  let m;
  try { m = await lookup(orgId, userId); } catch (err) {
    return refuse('Membership check unavailable right now, so nothing was filed. Say so and try again later.');
  }
  if (!m || m.active !== true || !str(m.role)) return refuse('You are no longer a member of this org, so no decision request was filed. Say so.');

  const verb = str(input.verb);
  if (!VERBS.includes(verb)) return refuse(`verb must be one of ${VERBS.join(', ')}. Nothing was filed.`);
  let until;
  if (verb === 'defer') {
    try { until = S.toMs(input.until, 'until'); } catch { until = null; }
    if (!until) return refuse('defer needs until: an ISO date or time in the future (work out the date the person means, e.g. next Monday 09:00). Nothing was filed.');
    if (until <= Date.now()) return refuse('until must be in the future. Nothing was filed.');
  } else if (input.until !== undefined && input.until !== null && input.until !== '') {
    return refuse('until is only for defer. Nothing was filed.');
  }
  const comment = input.comment === undefined || input.comment === null || input.comment === '' ? null : input.comment;
  if (comment !== null && (typeof comment !== 'string' || comment.length > COMMENT_MAX)) return refuse(`comment must be at most ${COMMENT_MAX} characters. Nothing was filed.`);

  let db;
  try { db = S.handle(); } catch { return refuse('The QuoxProposals store is not available right now; nothing was filed. Say so.'); }
  const found = resolveProposal(db, orgId, input.proposal);
  if (found.error) return refuse(found.error);
  const p = found.p;
  const rev = S.revisionRow(db, orgId, p.id, p.current_revision);
  const state = rev ? S.effectiveState(p.state, rev, Date.now()) : p.state;
  if (state !== 'pending' || !rev) return refuse(`Proposal ${p.id} is ${state}, so there is nothing to decide and nothing was filed. Say so plainly.`);

  const existing = pendingCardFor(orgId, p.id, p.current_round);
  if (existing) {
    return {
      success: false, pending: true, deduplicated: true, approvalId: existing.approval_id, proposal_id: p.id,
      message: `A decision card for proposal ${p.id} (revision ${p.current_revision}, round ${p.current_round}) is already waiting for a person (approval ${existing.approval_id}); no second card was filed. Nothing has been decided.`,
      _approval: { id: existing.approval_id, status: 'pending' },
    };
  }

  for (const k of USER_KEYS) delete gateInput[k];
  Object.assign(gateInput, { proposal_id: p.id, verb, revision: p.current_revision, round: p.current_round, action_hash: rev.action_hash });
  if (until) gateInput.until = new Date(until).toISOString();
  if (comment !== null) gateInput.comment = comment;
  return null;
}

/** Card text (approvalGate.buildAgentGateProposal): the title, the verb and the revision in plain words. */
function describeDecisionRequest(input, ctx = {}) {
  const refuseCard = (why) => { throw new Error(`approval_undescribed: ${why} (refused before anything was filed)`); };
  const i = isObj(input) ? input : {};
  if (!str(i.proposal_id) || !Number.isInteger(i.revision) || !Number.isInteger(i.round) || !VERBS.includes(i.verb)) refuseCard('the decision request is not bound to a proposal revision');
  const orgId = orgOf(ctx);
  let db;
  try { db = S.handle(); } catch { refuseCard('the QuoxProposals store is unavailable'); }
  const p = S.proposalRow(db, orgId, i.proposal_id);
  if (!p) refuseCard(`proposal ${i.proposal_id} is not in this org`);
  const rev = S.revisionRow(db, orgId, p.id, i.revision);
  if (!rev || p.current_revision !== i.revision || p.current_round !== i.round || rev.action_hash !== i.action_hash) refuseCard(`proposal ${p.id} changed while the card was being filed`);
  const title = titleOf(db, p);
  const agentLabel = String(ctx.agentId || 'quox').toUpperCase();
  const risk = rev.risk || 'unknown';
  const yes = {
    approve: `approves this proposal at revision ${i.revision}, as you, which authorises its action (action hash ${String(i.action_hash).slice(0, 12)})`,
    reject: `rejects this proposal at revision ${i.revision}, as you; its action is not authorised`,
    defer: `defers this proposal at revision ${i.revision}, as you, until ${dayText(Date.parse(i.until))}; it stays pending and nothing is authorised`,
  }[i.verb];
  const bodyMd = `**Chat (${agentLabel})** asks you to **${VERB_WORDS[i.verb]}** the proposal **${title}** (\`${p.id}\`, revision ${i.revision}, round ${i.round}, risk ${plain(risk, 20)}).\n\n`
    + `Approving this card ${yes}. The decision receipt names you. Chat files this card only; it cannot decide the proposal.\n\n`
    + (i.comment ? `Comment that goes with the decision: ${plain(i.comment, 500)}\n\n` : '')
    + 'If the proposal changes before you answer, nothing is decided and chat must ask again. Deny this card if it is not what you want.';
  return {
    targetId: `${p.id}:r${i.revision}:round${i.round}`,
    reason: '',
    title: `Chat (${agentLabel}) asks: ${VERB_WORDS[i.verb]} proposal "${plain(title, 120)}" (revision ${i.revision})`,
    bodyMd,
    risk,
    what: {
      action: `proposals ${i.verb}`,
      target: `proposal ${p.id} revision ${i.revision} round ${i.round}`.slice(0, 200),
      summary: `${i.verb} proposal "${plain(title, 80)}" at revision ${i.revision}, as the person who approves this card`,
    },
  };
}

function decideFailure(err) {
  if (err instanceof S.ProposalError) {
    const cur = err.extra && err.extra.current;
    const now = cur ? ` It is now ${cur.state || 'pending'} at revision ${cur.revision} round ${cur.round}.` : '';
    switch (err.code) {
      case 'stale_revision':
      case 'action_changed':
      case 'changes_requested':
        return refuse(`stale_ref: the proposal changed after this card was filed, so nothing was decided.${now} Read it again and ask for a new card; this card never moves to the new revision.`, 'stale_ref');
      case 'conflict':
      case 'expired':
        return refuse(`stale_ref: ${err.message}, so nothing was decided.${now}`, 'stale_ref');
      case 'decide_forbidden':
      case 'human_required':
        return refuse('The person who approved this card cannot decide proposals here (only an org owner or admin can), so nothing was decided.', err.code);
      case 'self_decision_forbidden':
        return refuse(`Nothing was decided: ${err.message}. If you are the only owner or admin, decide it with quox proposals decide or on /proposals, where your PIN is bound to this exact decision.`, err.code);
      case 'delegated_to_other':
        return refuse('This proposal was delegated to another owner or admin, so nothing was decided.', err.code);
      case 'busy':
      case 'storage_unavailable':
        return refuse('The QuoxProposals store is busy or unavailable, so nothing was decided. Say so.', err.code);
      default:
        return refuse(`Nothing was decided: ${err.message}.`, err.code);
    }
  }
  console.error('[proposals_request_decision] decide failed:', err && err.message);
  return refuse(`The decision could not be written (${(err && err.code) || 'error'}), so nothing was decided. Say so.`);
}

/** Runs only as the gate's executeAction. Decides AS the human who approved THIS card, or refuses. */
async function decideAsApprover(gateInput, ctx) {
  const c = ctx && ctx._claimedApproval;
  const orgId = orgOf(ctx);
  const NEEDS = refuse('human_approval_required: a proposal is decided only when a person approves its decision card. Nothing was decided.', 'human_approval_required');
  if (!c || !gateInput._approvalId || c.approval_id !== gateInput._approvalId || c.tool_name !== TOOL || !orgId || c.org_id !== orgId) return NEEDS;
  const approver = typeof c.approver === 'string' ? c.approver.trim() : '';
  const row = require('./toolApprovalStore.js').getByApprovalId(c.approval_id);
  const actorType = row && row.decided_actor_type ? String(row.decided_actor_type).toLowerCase() : '';
  if (!approver || !HUMAN_USER_ID_RE.test(approver) || (ctx.agentId && approver.toLowerCase() === String(ctx.agentId).toLowerCase())
    || !row || row.org_id !== orgId || row.tool_name !== TOOL || row.decided_by !== approver || row.decided_is_human !== 1
    || !['user', 'human'].includes(actorType)) {
    return refuse('Only a person can answer a decision card; this one was not answered by a verified person (an agent, a turn token or a service key cannot), so nothing was decided.', 'human_required');
  }
  let m;
  try { m = await lookup(orgId, approver); } catch {
    return refuse('Could not check the approver\'s org membership, so nothing was decided. Try again.', 'membership_check_unavailable');
  }
  const role = m && typeof m.role === 'string' ? m.role.trim().toLowerCase() : '';
  if (!m || m.active !== true || !D.DECIDER_ROLES.has(role)) {
    return refuse('The person who approved this card is not an active owner or admin of this org, so they cannot decide proposals here. Nothing was decided.', 'decide_forbidden');
  }
  let db;
  try { db = S.handle(); } catch { return refuse('The QuoxProposals store is not available, so nothing was decided. Say so.', 'storage_unavailable'); }
  const stepUp = row.decided_step_up === 1;
  if (gateInput.verb === 'approve' && HIGH_RISK.has(S.revisionRisk(db, orgId, gateInput.proposal_id, gateInput.revision)) && !stepUp) {
    return refuse('This is a high or critical risk proposal, and the card was approved without a step-up PIN, so nothing was decided. Approve it again with your PIN.', 'step_up_required');
  }
  try {
    const out = D.decide(db, { orgId, actorKind: 'human', userId: approver, actorId: approver, role, stepUp }, {
      proposal_id: gateInput.proposal_id, verb: gateInput.verb, revision: gateInput.revision, round: gateInput.round,
      action_hash: gateInput.action_hash, comment: gateInput.comment, until: gateInput.until,
      idem_key: `card:${c.approval_id}`,
    });
    const r = out.receipt || {};
    return {
      success: true, source: 'QuoxProposals store', proposal_id: r.proposal_id, verb: r.verb, revision: r.revision, round: r.round,
      receipt_id: r.receipt_id, decided_by: r.decided_by, operation_id: out.operation_id || null, approval_id: c.approval_id,
      message: `The person who approved the card decided proposal ${r.proposal_id}: ${r.verb} at revision ${r.revision}. The receipt ${r.receipt_id} names them.`,
    };
  } catch (err) { return decideFailure(err); }
}

const proposals_request_decision = {
  name: TOOL,
  description: 'QuoxProposals: FILE a decision request (approve, reject or defer a proposal) as an approval card for a person to answer. Use when the user asks to approve, reject or defer a proposal ("approve the meta description proposal", "reject mwq8m2u", "defer that proposal until Monday"). Find the proposal first with proposals_list or proposals_show and pass its id or short handle. This tool never decides: it files ONE card bound to the proposal\'s current revision and round, and the proposal is decided only when an owner or admin approves the card (with their step-up PIN); the decision receipt names them. If the proposal changes before they answer, nothing is decided and a new request is needed. One card per proposal and round: asking again returns the card already waiting. A solo owner deciding a proposal drafted at their own request must use quox proposals decide or /proposals instead. After filing, tell the user a card is waiting and that nothing is decided yet.',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      proposal: { type: 'string', description: 'The proposal id (prp_...) or the short handle proposals_list shows.' },
      verb: { type: 'string', enum: VERBS, description: 'What the person is asked to decide.' },
      until: { type: 'string', description: 'For defer only: when it comes back, an ISO date or time in the future.' },
      comment: { type: 'string', description: 'Optional comment to go with the decision, at most 2000 characters.' },
    },
    required: ['proposal', 'verb'],
  },
  execute: async (input, ctx) => {
    const c = ctx || {};
    // A re-invocation with an approval id but no resume token is chat polling: it never decides.
    if (isObj(input) && input._approvalId && !input._resumeToken) {
      try {
        const stored = require('./approvalResult.js').storedApprovalOutcome(input._approvalId, TOOL, c);
        if (stored) return stored;
      } catch { /* fall through */ }
      return { success: false, pending: true, message: 'Nothing is decided until a person approves the decision card.' };
    }
    const gateInput = isObj(input) ? { ...input } : {};
    try {
      return await gate()(TOOL, gateInput, () => decideAsApprover(gateInput, c), c, { preCardRefusal: () => bindBeforeCard(input, gateInput, c) });
    } catch (e) {
      return refuse(`No decision card was filed: ${String((e && e.message) || e)}`);
    }
  },
};

module.exports = { PROPOSALS_DECISION_REQUEST_TOOLS: { proposals_request_decision }, describeDecisionRequest, setLiveMembership, _setGateForTest };
