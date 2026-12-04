'use strict';
/**
 * Q-ORCH GW-P0 item 6 (AssistantQ plan v6.2 Phase 0): identity on every delegated hop.
 *
 * A delegated child's tool call acts as the human who started the work (the invocation's initiating_user_id), never
 * as 'owner', a service user, a system actor or nobody. executeTool asks identityDecision before running a tool; a
 * user-scoped tool on a delegated hop whose human is missing or does not match is refused (reason 'identity').
 *
 * "User-scoped" reuses metadata that already exists, it is not a hand list:
 *   - every tool the user-owned AssistantQ stores export (InboxQ, NotesQ, Calendar-Q, ContactsQ, commitments), and
 *   - the on-behalf-of set that acts with the caller's own bearer (lib/turnBearerStore.js OBO_TOOLS), except
 *     delegate_to_agent (see userScopedSet).
 * A tool added to one of those maps is user-scoped from that moment.
 *
 * Delegated = the hop carries a delegation invocation (lib/delegationInvocation.js, in-process hops and the CLI hop's
 * bound turn) or a delegation depth above 0. A root turn is never judged here.
 */

let _userScoped = null;

function userScopedSet() {
  if (_userScoped) return _userScoped;
  const s = new Set();
  const add = (map) => { if (map && typeof map === 'object') for (const k of Object.keys(map)) s.add(k); };
  add(require('./inboxqTools.js').INBOXQ_TOOLS);
  add(require('./notesqTools.js').NOTESQ_TOOLS);
  add(require('./calendarqTools.js').CALENDARQ_TOOLS);
  const c = require('./contactsqTools.js');
  add(c.CONTACTSQ_TOOLS); add(c.CONTACTSQ_CONVO_TOOLS);
  add(require('./commanderqCommitmentTools.js').COMMANDERQ_COMMITMENT_TOOLS);
  // delegate_to_agent is in OBO_TOOLS (it forwards the bearer) but touches no one's data itself: the next hop's own
  // tools are judged, and its invocation inherits this hop's initiating user (null stays null), so nothing is lost.
  for (const n of require('./turnBearerStore.js').OBO_TOOLS) if (n !== 'delegate_to_agent') s.add(n);
  _userScoped = s;
  return s;
}

function isUserScopedTool(name) {
  if (!name || typeof name !== 'string') return false;
  return userScopedSet().has(name);
}

function isDelegated(ctx) {
  return !!(ctx && (ctx.delegationInvocation || Number(ctx._delegationDepth) > 0));
}

/** The human the hop acts as: ctx.userId, unless it is a system actor id (a service stand-in is not a person). */
function hopHuman(ctx) {
  const u = ctx && ctx.userId ? String(ctx.userId) : '';
  if (!u) return null;
  if (require('./systemActor.js').isSystemActorId(u)) return null;
  return u;
}

/**
 * null = allowed (not delegated, not user-scoped, or the right human); else { reason: 'identity', why }.
 * why: 'no_user' (the hop carries no human), 'no_initiating_user' (the invocation names none), 'user_mismatch',
 * 'org_mismatch'.
 */
function identityDecision(toolName, ctx = {}) {
  if (!isDelegated(ctx) || !isUserScopedTool(toolName)) return null;
  const inv = ctx.delegationInvocation || null;
  const human = hopHuman(ctx);
  if (!human) return { reason: 'identity', why: 'no_user' };
  if (inv) {
    if (!inv.initiating_user_id) return { reason: 'identity', why: 'no_initiating_user' };
    if (String(inv.initiating_user_id) !== human) return { reason: 'identity', why: 'user_mismatch' };
    if (inv.org_id && ctx.orgId && String(inv.org_id) !== String(ctx.orgId)) return { reason: 'identity', why: 'org_mismatch' };
  }
  return null;
}

function _resetForTest() { _userScoped = null; }

module.exports = { isUserScopedTool, isDelegated, identityDecision, _resetForTest };
