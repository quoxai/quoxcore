'use strict';
/**
 * Q-ORCH GW-P0 items 1 and 5 (AssistantQ plan v6, Phase 0; A20 owner-accepted 2026-11-10): the trusted invocation.
 *
 * Every delegate_to_agent hop is minted a server-side record naming who started the work (org + user), the turn it
 * came from, the chain of agents above it, the tools the child may use (authorized_scope) and one budget shared by
 * every hop of the same root turn. The nested /chat/claude hop carries only the record's id; the receiving side
 * resolves it here, and only on a verified loopback delegation hop (lib/delegationInvocationAttach.js), so nothing a
 * model or an outside caller writes into a body can widen a child's authority.
 *
 * authorized_scope (a Set of tool names, or null = the human's full authority, not narrowed by any agent's grant):
 *   parentScope =
 *     the parent's own invocation scope, when the parent runs under one and that scope is a Set;
 *     else null, when the parent is the orchestrator (A20: quox is the user's proxy and its grant is thin by design,
 *       so its hop is never narrowed by quox's own grant; under an enforced hat the child wears the same hat and its
 *       own P-B gate binds it);
 *     else the parent's hat authorization set when a hat is enforced, else the parent's own resolved grant (a
 *       non-orchestrator agent: a human talking to it directly, or a child of the orchestrator hop delegating on).
 *   child scope = parentScope === null ? null : (parentScope INTERSECT childGrant) UNION the universal floor
 *     (hatManifest GOVERNANCE_TOOLS + TIER0_READ_TOOLS). Never widens beyond the parent except that floor.
 *
 * In memory, process-local (the loopback hop runs in the same process), TTL-bound and size-capped.
 */

const crypto = require('crypto');

const INVOCATION_TTL_MS = 30 * 60 * 1000;
const MAX_INVOCATIONS = 5000;
const BUDGET_CAP = 8; // delegations per root turn, shared by every hop below it

const invocations = new Map(); // invocation_id -> record
const rootBudgets = new Map(); // `${org}|${rootKey}` -> shared_budget
const turnBindings = new Map(); // CLI hop turn_id -> { invocation_id, until }

let now = () => Date.now();

function universalFloor() {
  const { GOVERNANCE_TOOLS, TIER0_READ_TOOLS } = require('./hatManifest');
  return [...GOVERNANCE_TOOLS, ...TIER0_READ_TOOLS];
}

const lc = (s) => String(s || '').toLowerCase();

// Entries carry a near-constant TTL and are inserted in time order, so expired ones sit at the head: drop from the
// head until the first live one (reads re-check expiry anyway), then cap the size by evicting the oldest.
function prune(map, t) {
  for (const [k, v] of map) {
    const until = v.expires_at || v.until;
    if (!(until && t > until)) break;
    map.delete(k);
  }
  while (map.size > MAX_INVOCATIONS) map.delete(map.keys().next().value);
}

/** The parent's scope by the A20 rules above. parentGrant/hat sets are passed in (no I/O here). */
function parentScopeFor({ parentInvocation, parentIsOrchestrator, hatManifest, parentGrant }) {
  if (parentInvocation && parentInvocation.authorized_scope instanceof Set) return parentInvocation.authorized_scope;
  if (parentIsOrchestrator) return null;
  if (hatManifest && hatManifest.enforced && hatManifest.authzToolNames instanceof Set) return hatManifest.authzToolNames;
  return new Set(Array.isArray(parentGrant) || parentGrant instanceof Set ? [...parentGrant] : []);
}

/** child scope = parentScope INTERSECT childGrant, plus the universal floor; null stays null. */
function childScopeFor(parentScope, childGrant) {
  if (parentScope === null || parentScope === undefined) return null;
  const grant = new Set(Array.isArray(childGrant) || childGrant instanceof Set ? [...childGrant] : []);
  const out = new Set();
  for (const n of parentScope) if (grant.has(n)) out.add(n);
  for (const n of universalFloor()) out.add(n);
  return out;
}

/** True when the parent needs its own resolved grant to compute its scope (the caller resolves it only then). */
function needsParentGrant({ parentInvocation, parentIsOrchestrator, hatManifest }) {
  if (parentInvocation && parentInvocation.authorized_scope instanceof Set) return false;
  if (parentIsOrchestrator) return false;
  return !(hatManifest && hatManifest.enforced && hatManifest.authzToolNames instanceof Set);
}

/** The root turn's key for a parent with no invocation: a per-turn key a dispatcher put on ctx, else none. */
function rootKeyOf(ctx) {
  const k = ctx && (ctx.delegationRootKey || ctx.turnId || ctx.turn_id);
  return k ? String(k) : null;
}

/**
 * The shared budget this delegation draws from: the parent invocation's (same object), else the root turn's,
 * else a fresh one (a caller with no per-turn key; the depth guard still bounds the chain).
 */
function budgetFor(ctx) {
  const inv = ctx && ctx.delegationInvocation;
  if (inv && inv.shared_budget && typeof inv.shared_budget === 'object') return inv.shared_budget;
  const t = now();
  const rk = rootKeyOf(ctx);
  const key = rk ? `${(ctx && ctx.orgId) || ''}|${rk}` : null;
  const hit = key ? rootBudgets.get(key) : null;
  if (hit && t <= hit.until) return hit;
  if (hit) rootBudgets.delete(key);
  // The turn's wall-time end is NOT carried here: quox#1090 pins delegate_to_agent's deadline line as the only reader of
  // the turn end (test/delegateTurnBudget1090.test.js). The count budget is what this record enforces.
  const b = { root_key: rk, used: 0, cap: BUDGET_CAP, until: t + INVOCATION_TTL_MS };
  if (key) { rootBudgets.set(key, b); prune(rootBudgets, t); }
  return b;
}

/** null when the target is not already in the chain, else the chain that would loop. */
function cycleDecision(ctx, targetId, parentAgent) {
  const inv = ctx && ctx.delegationInvocation;
  const chain = inv && Array.isArray(inv.ancestor_chain) ? inv.ancestor_chain : [lc(parentAgent || (ctx && ctx.agentId))];
  return chain.map(lc).includes(lc(targetId)) ? { reason: 'cycle', chain: chain.map(lc) } : null;
}

/** null when the budget has room, else the exhausted budget. */
function budgetDecision(budget) {
  if (budget && Number(budget.used) >= Number(budget.cap)) return { reason: 'budget', used: budget.used, cap: budget.cap };
  return null;
}

/** Draw one unit from the shared budget now (synchronously after budgetDecision), so concurrent hops cannot overdraw. */
function reserveBudget(budget) {
  if (budget && typeof budget === 'object') budget.used = (Number(budget.used) || 0) + 1;
}

/**
 * Mint the child's invocation. Draws one unit from the shared budget (callers check budgetDecision first), unless the
 * caller already drew it with reserveBudget (reserved: true).
 * @param {object} a
 * @param {string} [a.parentAgent]  defaults to ctx.agentId
 * @param {object} a.ctx              the parent's tool ctx (orgId, userId, agentId, delegationInvocation, hatManifest ...)
 * @param {string} a.childAgent
 * @param {boolean} a.parentIsOrchestrator
 * @param {Iterable<string>} [a.parentGrant]  the parent's resolved grant (needed only when needsParentGrant)
 * @param {Iterable<string>} [a.childGrant]   the child's resolved grant (needed only when the parent scope is a Set)
 * @param {number} [a.depth]
 * @param {object} [a.budget]          from budgetFor(ctx)
 * @param {boolean} [a.reserved]       true when reserveBudget already drew this hop's unit
 */
function mintInvocation({ ctx = {}, parentAgent: parentAgentIn, childAgent, parentIsOrchestrator = false, parentGrant, childGrant, depth, budget, reserved = false, expectTool, expectToolSource } = {}) {
  const parentInv = ctx.delegationInvocation || null;
  const parentAgent = lc(parentAgentIn || ctx.agentId);
  const child = lc(childAgent);
  const parentScope = parentScopeFor({ parentInvocation: parentInv, parentIsOrchestrator, hatManifest: ctx.hatManifest, parentGrant });
  const authorized_scope = childScopeFor(parentScope, childGrant);
  const shared_budget = budget || budgetFor(ctx);
  if (!reserved) reserveBudget(shared_budget);
  const t = now();
  const rec = {
    invocation_id: `INV_${crypto.randomBytes(12).toString('hex')}`,
    org_id: (parentInv ? parentInv.org_id : ctx.orgId) || null,
    initiating_user_id: (parentInv ? parentInv.initiating_user_id : ctx.userId) || null,
    turn_id: parentInv ? parentInv.turn_id : (rootKeyOf(ctx) || ctx.session_id || ctx.conversationId || null),
    parent_agent: parentAgent,
    child_agent: child,
    ancestor_chain: [...(parentInv && Array.isArray(parentInv.ancestor_chain) ? parentInv.ancestor_chain : [parentAgent]), child],
    authorized_scope,
    shared_budget,
    depth: Number(depth) || ((parentInv ? Number(parentInv.depth) || 0 : 0) + 1),
    // WAZ (VULCAN ruling 2026-11-16): the specialist tool this hop exists to use (delegate_to_agent expect_tool) and
    // the parent's own conversation keys, recorded HERE from the parent's server ctx so the approval gate reads them
    // only from the trusted record (never from a body). approvalGate delegatedDirectAskAuthorizes uses both.
    expect_tool: typeof expectTool === 'string' && expectTool.trim() ? expectTool.trim() : null,
    // where expect_tool came from: 'model' (named on delegate_to_agent) or 'person_ask' (derived server-side from the
    // person's own words, lib/delegationExpectTool.js); null when there is none.
    expect_tool_source: typeof expectTool === 'string' && expectTool.trim() ? (expectToolSource === 'person_ask' ? 'person_ask' : 'model') : null,
    conversation_keys: [...new Set([ctx.conversationId, ctx.session_id].filter(Boolean).map(String))],
    issued_at: t,
    expires_at: t + INVOCATION_TTL_MS,
  };
  invocations.set(rec.invocation_id, rec);
  prune(invocations, t);
  return rec;
}

/** The record for id only when org, user and child agent all match and it has not expired; else null. */
function resolveInvocation(id, { orgId, userId, childAgent } = {}) {
  if (!id || typeof id !== 'string') return null;
  const rec = invocations.get(id);
  if (!rec) return null;
  if (now() > rec.expires_at) { invocations.delete(id); return null; }
  if (String(rec.org_id || '') !== String(orgId || '')) return null;
  if (String(rec.initiating_user_id || '') !== String(userId || '')) return null;
  if (rec.child_agent !== lc(childAgent)) return null;
  return rec;
}

/**
 * OAuth Claude CLI hop: the hop's per-turn token turn_id (a signed claim of a token the collector minted) is bound
 * to the hop's invocation server-side, so its MCP tool calls (/api/v1/tools/execute) run under the same record.
 */
function bindTurnInvocation(turnId, invocation, { ttlMs = INVOCATION_TTL_MS } = {}) {
  if (!turnId || !invocation || !invocation.invocation_id) return;
  const t = now();
  turnBindings.set(String(turnId), { invocation_id: invocation.invocation_id, until: t + Math.max(1000, Number(ttlMs) || INVOCATION_TTL_MS) });
  prune(turnBindings, t);
}
function releaseTurnInvocation(turnId) { if (turnId) turnBindings.delete(String(turnId)); }
function invocationForTurn(turnId, { orgId, userId, agentId } = {}) {
  if (!turnId) return null;
  const b = turnBindings.get(String(turnId));
  if (!b) return null;
  if (now() > b.until) { turnBindings.delete(String(turnId)); return null; }
  const stored = invocations.get(b.invocation_id);
  const gone = !stored || now() > stored.expires_at;
  const rec = resolveInvocation(b.invocation_id, { orgId, userId, childAgent: agentId });
  if (rec || !gone) return rec;
  // VULCAN 2026-11-10: a live binding whose record is GONE (the record's 30 min TTL ran out before the binding's, or a
  // restart) fails CLOSED, as attachDelegatedInvocation does: the hop's tool calls run under an empty scope, never
  // unattenuated. An org/user/agent mismatch on a live record still returns null: the agent and identity come from the
  // hop's own signed turn token, so a mismatch is a different caller, not this hop.
  console.warn(`[Delegation][GW-P0] CLI hop turn ${String(turnId).slice(0, 24)} is bound to an invocation that no longer resolves: failing closed, no tools`);
  return Object.freeze({
    invocation_id: null, fail_closed: true, reason: 'unresolved',
    org_id: orgId || null, initiating_user_id: userId || null, child_agent: lc(agentId),
    ancestor_chain: [], authorized_scope: new Set(), depth: 1,
  });
}

/**
 * Receiving /chat/claude: attach the hop's invocation to req ONLY on a verified loopback delegation hop
 * (req._delegatedHop: the service key + the _internal_delegation flag). A body-supplied _invocation_id from any other
 * caller is ignored, never trusted. Returns the record or null; sets req.delegationInvocation either way.
 */
function attachDelegatedInvocation(req, { selectedAgent } = {}) {
  if (!req) return null;
  req.delegationInvocation = null;
  if (req._delegatedHop !== true) return null;
  const body = req.body || {};
  const child = selectedAgent || body.selected_agent;
  const rec = resolveInvocation(body._invocation_id, { orgId: body.org_id, userId: body.user_id, childAgent: child });
  if (rec) { req.delegationInvocation = rec; return rec; }
  // Fail CLOSED (quoxify: cold start denies with a real empty authorization set). Only delegate_to_agent sets the
  // delegated-hop flag and it always mints a record, so a verified hop with no resolvable record (expired, collector
  // restarted mid-hop, org/user/agent mismatch) runs with NO tool authority rather than unattenuated.
  console.warn(`[Delegation][GW-P0] verified delegated hop to ${child} has no resolvable invocation (${body._invocation_id ? 'expired or org/user/agent mismatch' : 'none sent'}): failing closed, no tools`);
  const closed = Object.freeze({
    invocation_id: null, fail_closed: true, reason: body._invocation_id ? 'unresolved' : 'missing',
    org_id: body.org_id || null, initiating_user_id: body.user_id || null, child_agent: lc(child),
    ancestor_chain: [], authorized_scope: new Set(), depth: Number(body._delegation_depth) || 1,
  });
  req.delegationInvocation = closed;
  return null; // nothing RESOLVED; the attached fail-closed record is what the hop runs under
}

/**
 * The fail-closed record (the same shape attachDelegatedInvocation and invocationForTurn return): a delegated hop on a
 * path that has no resolvable invocation runs under it, so executeTool refuses every tool (empty authorized_scope).
 */
function failClosedInvocation({ orgId, userId, childAgent, reason = 'missing', depth = 1 } = {}) {
  return Object.freeze({
    invocation_id: null, fail_closed: true, reason,
    org_id: orgId || null, initiating_user_id: userId || null, child_agent: lc(childAgent),
    ancestor_chain: [], authorized_scope: new Set(), depth: Number(depth) || 1,
  });
}

/**
 * /api/v1/tools/execute: a CLI hop's tool call runs under the invocation bound to its per-turn token's turn_id. Only
 * for a verified turn token (aud = the turn-token audience); the org, user and agent must match the record.
 */
function invocationForToolExecute(user, { orgId, userId, agentId } = {}) {
  if (!user || !user.turn_id) return null;
  let aud = null;
  try { aud = require('./turnToken.js').TURN_TOKEN_AUDIENCE; } catch { aud = null; }
  if (!aud || user.aud !== aud) return null;
  // Q-ORCH GW-P0 item 6: a hop whose parent carried no user runs under a system actor turn token (sub system:...);
  // its bound invocation names no initiating user, so the system id stands for "no user" here and the record still
  // applies (executeTool then refuses its user-scoped tools for identity). The turn_id is signed, the binding server-set.
  let who = userId;
  try { if (require('./systemActor.js').isSystemActorId(String(userId || ''))) who = ''; } catch { /* keep the id */ }
  const rec = invocationForTurn(user.turn_id, { orgId, userId: who, agentId });
  if (rec || user.delegated_hop !== true) return rec;
  // VULCAN follow-up (2): the token says this turn is a delegated hop (a signed claim the dispatcher sets), but no live
  // record resolves for it: never bound (the hop's invocation did not resolve), evicted, expired, or bound to another
  // agent or identity. Fail CLOSED (no tools), never run as a root turn. An unmarked token (a root turn) is unchanged.
  console.warn(`[Delegation][GW-P0] delegated CLI hop turn ${String(user.turn_id).slice(0, 24)} has no resolvable invocation binding: failing closed, no tools`);
  return failClosedInvocation({ orgId, userId: who, childAgent: agentId, reason: 'unbound' });
}

/** The tool result for a denied delegation, in plain words the parent model can act on. */
function delegationRefusal({ reason, parent, target, chain, used, cap, tool }) {
  const base = { success: false, error_code: 'delegation_denied', reason, parent: parent || null, target: target || null };
  if (reason === 'cycle') {
    return { ...base, chain, error: `${parent} may not hand work to ${target}: ${target} is already in this delegation chain (${chain.join(' -> ')}), so it would loop. Answer with what you have.` };
  }
  if (reason === 'budget') {
    return { ...base, used, cap, error: `Not delegated: this request has already used its ${cap} delegations. Answer with what you have, or tell the user what is still open.` };
  }
  if (reason === 'identity') {
    return { ...base, tool, error: `Not run: ${tool} works on one person's own data, and this handed-on task no longer says which person asked for it, so ${target || 'this agent'} will not run it as anyone else. Answer with what you have, or ask the user to make the request directly.` };
  }
  return { ...base, tool, error: `Not run: ${tool} is outside what ${target || 'this agent'} may use on this task, because ${parent || 'the agent'} that handed it on could not use it either. Answer with what you have, or tell the user who can do it.` };
}

function _resetForTest() { invocations.clear(); rootBudgets.clear(); turnBindings.clear(); now = () => Date.now(); }
function _setNowForTest(fn) { now = fn; }
function _sizeForTest() { return invocations.size; }

module.exports = {
  INVOCATION_TTL_MS, MAX_INVOCATIONS, BUDGET_CAP,
  parentScopeFor, childScopeFor, needsParentGrant, budgetFor, cycleDecision, budgetDecision, reserveBudget,
  mintInvocation, resolveInvocation, attachDelegatedInvocation, invocationForToolExecute, bindTurnInvocation, releaseTurnInvocation, invocationForTurn, delegationRefusal, failClosedInvocation,
  _resetForTest, _setNowForTest, _sizeForTest,
};
