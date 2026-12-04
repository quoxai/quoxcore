'use strict';

/**
 * applyTransition: THE single executor for every commitment status change (AQ-9H LADON
 * Phase 1a, plan v6.2 section 3.1.1, owner S4 and A18). No other path mutates `status`:
 * the human REST route (api.js), the approval card's resume (tools.js
 * commitments_request_transition, after a human approves through the existing gate), the
 * P8 wrapper (p8Wrappers.js, agent_promise rows only) and, from Phase 3, the at-risk loop
 * all call this.
 *
 * Status machine:
 *   proposed -> open        human principal only ("confirm")
 *   proposed -> dropped     human principal only, reason required ("reject a proposal")
 *   open -> at_risk         service only (the deterministic at-risk loop, Phase 3)
 *   at_risk -> open         service only (reversible: evidence arrived / window moved)
 *   open|at_risk -> done    human principal only
 *   open|at_risk -> dropped human principal only, reason required
 *   open -> escalated       P8 wrapper only, agent_promise rows only
 *   agent_promise rows: the P8 wrapper may also close (done) or cancel (dropped) its own
 *                       promise, preserving COMMANDERQ P8 semantics for the agent's OWN
 *                       promises; i_owe / owed_to_me rows are never agent-transitionable.
 *   done, dropped           terminal (also a DB trigger)
 *
 * The actor is always server-derived: the authenticated human (api.js), the approving human
 * (ctx._claimedApproval.approver, set by toolResume from the auth inbox decide, which runs
 * under requireHumanDecider), or the trusted ctx agent (P8 wrapper). A human actor must BE
 * the principal: commitments are per person (D1); an admin cannot close someone else's.
 */

const store = require('./store.js');

const INTENT_FOR = {
  open: (from) => (from === 'proposed' ? 'confirmed' : 'reopened'),
  at_risk: () => 'at_risk',
  done: () => 'done',
  dropped: () => 'dropped',
  escalated: () => 'escalated',
};

// [from, to] -> who may do it.
const RULES = {
  'proposed>open': 'human',
  'proposed>dropped': 'human',
  'open>at_risk': 'service',
  'at_risk>open': 'service',
  'open>done': 'human',
  'at_risk>done': 'human',
  'open>dropped': 'human',
  'at_risk>dropped': 'human',
  'open>escalated': 'p8',
};

const P8_TARGETS = new Set(['done', 'dropped', 'escalated']);

/** The transitions a human may request for a row in this status (used to vet a card before filing it). */
function humanTargetsFrom(status) {
  return Object.keys(RULES).filter((k) => k.startsWith(`${status}>`) && RULES[k] === 'human').map((k) => k.split('>')[1]);
}

function fail(error, extra = {}) { return { ok: false, error, ...extra }; }

/**
 * @param {object} p
 * @param {string} p.orgId
 * @param {string} p.principalUserId
 * @param {string} p.commitmentId
 * @param {string} p.to                 target status
 * @param {{id:string, kind:'human'|'agent'|'service'}} p.actor   server-derived
 * @param {string} [p.reason]           required for dropped by a human
 * @param {string} [p.evidenceRef]      closed_evidence_ref for done
 * @param {string} [p.via]              'rest' | 'approval:<id>' | 'p8' | 'at_risk_loop'
 * @param {boolean} [p.p8]              set ONLY by p8Wrappers.js
 * @returns {{ok:true, from, status, commitment} | {ok:false, error}}
 */
function applyTransition(p = {}) {
  const { orgId, principalUserId, commitmentId, to, actor } = p;
  if (!orgId || !principalUserId) return fail('scope_required');
  if (!actor || typeof actor.id !== 'string' || !actor.id || !['human', 'agent', 'service'].includes(actor.kind)) return fail('actor_required');
  if (!store.STATUSES.includes(to)) return fail('invalid_status');
  const scope = { orgId, principalUserId };
  const row = store.getCommitment(scope, commitmentId);
  if (!row) return fail('not_found');
  const from = row.status;
  if (store.TERMINAL.includes(from)) return fail('illegal_transition', { from, to });
  let who = RULES[`${from}>${to}`];
  // The P8 wrapper's own-promise lane: agent_promise rows only.
  if (p.p8 === true) {
    if (row.direction !== 'agent_promise') return fail('human_required', { from, to });
    if (!P8_TARGETS.has(to) || (from !== 'open' && from !== 'at_risk')) return fail('illegal_transition', { from, to });
    who = 'p8';
  }
  if (!who) return fail('illegal_transition', { from, to });
  if (who === 'p8' && p.p8 !== true) return fail('illegal_transition', { from, to });
  if (who === 'human') {
    if (actor.kind !== 'human') return fail('human_required', { from, to });
    if (actor.id !== principalUserId) return fail('not_principal', { from, to });
  }
  if (who === 'service' && actor.kind !== 'service') return fail('service_only', { from, to });

  const reason = typeof p.reason === 'string' ? p.reason.trim() : '';
  if (to === 'dropped' && who === 'human' && !reason) return fail('reason_required', { from, to });

  const now = Date.now();
  const at = new Date(now).toISOString();
  const patch = { status: to, now };
  if (to === 'open' && from === 'proposed') { patch.confirmed_by = actor.id; patch.confirmed_at = at; }
  if (to === 'done' || to === 'dropped') {
    patch.closed_at = at;
    if (p.evidenceRef) patch.closed_evidence_ref = String(p.evidenceRef).slice(0, 300);
  }
  if (reason || (p.note != null && p.note !== '')) patch.close_note = String(reason || p.note).slice(0, 2000);

  const updated = store._setStatus(scope, row.commitment_id, from, patch, actor,
    { via: p.via || null, reason_len: reason.length, ...(p.evidenceRef ? { evidence_ref: String(p.evidenceRef).slice(0, 300) } : {}) },
    INTENT_FOR[to](from));
  if (!updated) return fail('conflict', { from, to });
  return { ok: true, from, status: to, commitment: updated };
}

module.exports = { applyTransition, humanTargetsFrom, RULES };
