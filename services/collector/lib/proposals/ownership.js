'use strict';

/**
 * QUOXPROPOSALS ownership table (P0). Exactly one owner per fact, frozen so nothing can
 * re-route authority at runtime. docs/QUOXPROPOSALS_OWNERSHIP.md carries the same table.
 *
 * Governing invariant:
 *   - one decision authority per revision + round (decision.js decide(), nothing else);
 *   - execution only with an authorisation bound to that exact operation (operation_id,
 *     derived from the receipt);
 *   - unknown verbs fail closed;
 *   - GETs never decide;
 *   - producers supply content, never approval state, identity or grants.
 */

// The terminal decision verbs: one of these per revision + round, and only approve authorises anything.
const VERBS = Object.freeze(['approve', 'reject']);
// P5 status-model verbs: they change who or when, never what. They authorise nothing (no dispatch
// outbox row, never step-up gated), leave the stored state pending and may repeat within a round.
const STATUS_VERBS = Object.freeze(['defer', 'delegate', 'modify']);
// Every verb decide() accepts. Anything else fails closed.
const ALL_VERBS = Object.freeze([...VERBS, ...STATUS_VERBS]);

const OWNERSHIP = Object.freeze({
  proposal_and_revision: Object.freeze({ owner: 'proposals store (lib/proposals/store.js)', note: 'append-only revisions; content from producers' }),
  decision_receipt: Object.freeze({ owner: 'lib/proposals/decision.js decide() only', note: 'one receipt per org + proposal + revision + round, never updated' }),
  approval_request: Object.freeze({ owner: 'proposals round (P0); QuoxFlow gate subject ref from P1', note: 'the round is the request' }),
  inbox_item: Object.freeze({ owner: 'presentation only', note: 'an inbox item shows a proposal, it never decides one' }),
  execution: Object.freeze({ owner: 'Tasks / QuoxFlow, keyed by operation_id', note: 'dispatch_outbox hands over; executors dedup on operation_id' }),
});

module.exports = { VERBS, STATUS_VERBS, ALL_VERBS, OWNERSHIP };
