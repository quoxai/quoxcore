'use strict';

/**
 * Agent capture into the commitments store (AQ-9H LADON Phase 1a, plan v6.2 section 3.1.1,
 * "How an agent captures").
 *
 * An agent path writes `proposed` only, EXCEPT explicit_user capture (mode 'add', the
 * commitments_add tool), which lands `open` only when the SERVER verifies all three:
 *   1. approvalTurnContext.getTurn(conversation, org) returns the recorded human turn for
 *      this conversation (on a delegated hop, the root conversation carried on the trusted
 *      invocation, never a model-supplied key);
 *   2. that turn's userId IS the principal (another user's words never count);
 *   3. source_quote is a byte-exact substring of that turn's recorded text.
 * Any check failing lands `proposed` with quote_verified=0. The model never decides which,
 * and an input naming a status, a verification flag, an org or a principal is refused.
 *
 * KNOWN LIMIT (for STATUS): getTurn reads an in-memory Map with a 2 h TTL and a 500-char
 * clip, so after a collector restart, two idle hours, or a very long turn, explicit capture
 * fails closed to `proposed` and the person confirms it.
 */

const store = require('./store.js');
const approvalTurnContext = require('../approvalTurnContext.js');

const NON_PRINCIPALS = new Set(['service', 'system', 'anonymous', 'agent', 'quox']);

/**
 * The principal for an agent call: the trusted delegation invocation's initiating user
 * (Q-ORCH GW-P0; may not exist yet, read defensively) or the ctx user. Never the input.
 */
function principalFromCtx(ctx) {
  const inv = ctx && ctx.delegationInvocation && typeof ctx.delegationInvocation === 'object' ? ctx.delegationInvocation : null;
  const fromInv = inv && typeof inv.initiating_user_id === 'string' ? inv.initiating_user_id : '';
  const fromCtx = ctx && typeof ctx.userId === 'string' ? ctx.userId : '';
  const p = fromInv || fromCtx;
  if (!p || NON_PRINCIPALS.has(p.toLowerCase()) || p.startsWith('agent.') || p.startsWith('service')) return null;
  return p;
}

/** The conversation whose recorded human turn may verify a quote. */
function conversationKey(ctx) {
  const inv = ctx && ctx.delegationInvocation && typeof ctx.delegationInvocation === 'object' ? ctx.delegationInvocation : null;
  if (inv && typeof inv.root_conversation_id === 'string' && inv.root_conversation_id) return inv.root_conversation_id;
  return (ctx && (ctx.conversationId || ctx.session_id)) || null;
}

function agentActor(ctx) {
  const id = String((ctx && ctx.agentId) || 'unknown').trim().toLowerCase() || 'unknown';
  return { id: `agent.${id}`, kind: 'agent' };
}

/** Build the store scope for an agent call. Throws 400 without an org or a principal. */
function agentScope(ctx) {
  if (!ctx || typeof ctx.orgId !== 'string' || !ctx.orgId) throw new store.CommitmentError('org_context_required', 400, 'an authenticated org is required');
  const principal = principalFromCtx(ctx);
  if (!principal) throw new store.CommitmentError('principal_required', 400, 'no person on this call: commitments are per person');
  return { orgId: ctx.orgId, principalUserId: principal, actor: agentActor(ctx) };
}

/**
 * Server-side verification of an explicit_user capture. Returns { verified, conv }.
 */
function verifyExplicit(ctx, principal, quote) {
  const conv = conversationKey(ctx);
  if (!conv) return { verified: false, conv: null };
  const turn = approvalTurnContext.getTurn(conv, ctx.orgId);
  if (!turn) return { verified: false, conv };
  if (!turn.userId || turn.userId !== principal) return { verified: false, conv };
  if (turn.orgId !== ctx.orgId) return { verified: false, conv };
  const text = typeof turn.text === 'string' ? turn.text : '';
  if (!quote || !text.includes(quote)) return { verified: false, conv };
  return { verified: true, conv };
}

/**
 * Capture from an agent. mode: 'add' (commitments_add, explicit_user) | 'propose'
 * (commitments_propose, always proposed). Returns the stored row.
 */
function captureFromAgent(ctx, input, { mode }) {
  if (mode !== 'add' && mode !== 'propose') throw new store.CommitmentError('invalid_mode', 400);
  const scope = agentScope(ctx);
  const raw = { ...(input || {}) };
  if (mode === 'add') {
    // explicit_user: the source is this chat turn; the server sets source_ref once verified.
    if (raw.source_kind == null) raw.source_kind = 'chat';
    const conv = conversationKey(ctx);
    if (raw.source_ref == null || raw.source_ref === '') raw.source_ref = conv ? `turn:${conv}` : 'turn:unrecorded';
  }
  const fields = store.validateAddInput(raw);
  if (mode === 'add') {
    const v = verifyExplicit(ctx, scope.principalUserId, fields.source_quote);
    if (v.verified) {
      fields.source_kind = 'chat';
      fields.source_ref = `turn:${v.conv}`;
      return store._insert(scope, fields, {
        status: 'open', capture_mode: 'explicit_user', quote_verified: true,
        confirmed_by: scope.principalUserId, op: 'create',
        history: { verified_against: 'recorded_turn' },
      });
    }
    return store._insert(scope, fields, { status: 'proposed', capture_mode: 'explicit_user', quote_verified: false, op: 'propose',
      history: { verified_against: null, fell_back: 'unverified_explicit_capture' } });
  }
  return store._insert(scope, fields, { status: 'proposed', capture_mode: 'explicit_user', quote_verified: false, op: 'propose' });
}

module.exports = { captureFromAgent, principalFromCtx, conversationKey, agentScope, agentActor, verifyExplicit };
