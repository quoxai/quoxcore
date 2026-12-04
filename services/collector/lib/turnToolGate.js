'use strict';
/**
 * Per-turn tool gate for the Claude CLI tools path (2026-10-19, rel424-evidence on dev).
 *
 * The turn's tool selection was enforced only at OFFER: the CLI path lists its tools in the prompt and
 * the model runs them by name through `quox tool exec`, so a withheld tool (quoxbrain_search on a packs
 * question) still ran. Now the dispatcher registers exactly the names its prompt lists (catalogue +
 * index) under the turn token's turn_id, signs the token tools_gated, and POST /api/v1/tools/execute
 * refuses anything else for that turn. Covers cold spawns and warm spares alike (both carry this turn's
 * token); a native-name call the CLI refuses comes back through the same route.
 *
 * Collector memory only, TTL-capped, released at turn end. A gated token whose set is missing (released,
 * expired, collector restarted) fails CLOSED.
 */

const MAX_TTL_MS = 2 * 3600 * 1000;
const MAX_ENTRIES = 2000;
const entries = new Map(); // turnId -> { names: Set<string>, expiresAt, widener|null, agent, holdersOf }

// QUOXON proof vault/vault-test-brave (2026-11-08): a refused tool another agent holds is reachable through
// delegate_to_agent when the turn offers it. The holders come from agentTools (the same helper the per-turn offer uses).
const defaultHoldersOf = (tool, agent) => { try { return require('./agentTools.js').holdersOfTool(tool, agent) || []; } catch { return []; } };

function sweep(now) {
  for (const [k, v] of entries) if (v.expiresAt <= now) entries.delete(k);
}

// widener (optional, turn-gate recovery 2026-10-19): turnToolSelection.createTurnWidener over the hat-AUTHORIZED
// pool. A tool it can widen to is refused as RECOVERABLE (run more_tools) and becomes runnable once more_tools
// returns it; a tool it cannot (not authorized, or withheld for this ask by the selector's rule) stays refused.
function registerTurnTools({ turnId, names, ttlMs, widener = null, agent = '', holdersOf = defaultHoldersOf, steer = '', now = Date.now() } = {}) {
  if (!turnId) return false;
  sweep(now);
  if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value);
  const ttl = Math.min(MAX_TTL_MS, Math.max(1000, Number(ttlMs) || 0));
  const set = new Set((Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && n));
  // offeredAtStart: the route's own offer, frozen here; more_tools / bundle widening only ever grows `names` (VULCAN on 2561dc6d3).
  entries.set(String(turnId), { names: set, offeredAtStart: new Set(set), expiresAt: now + ttl, widener: widener && typeof widener.canWiden === 'function' ? widener : null, agent: String(agent || ''), steer: typeof steer === 'string' ? steer.trim() : '', holdersOf: typeof holdersOf === 'function' ? holdersOf : defaultHoldersOf });
  return true;
}

function releaseTurnTools(turnId) {
  if (turnId) entries.delete(String(turnId));
}

/** null = may run; else the route's JSON body (a tool result the model reads). Only gated turn tokens are checked. */
function turnToolRefusal(user, toolName, { now = Date.now() } = {}) {
  if (!user || user.tools_gated !== true) return null;
  const e = user.turn_id ? entries.get(String(user.turn_id)) : null;
  if (e && e.expiresAt > now && e.names.has(toolName)) return null;
  const live = !!(e && e.expiresAt > now);
  const recoverable = live && !!e.widener && e.widener.canWiden(toolName);
  let holders = [];
  if (live && !recoverable && e.names.has('delegate_to_agent')) {
    const self = e.agent.toLowerCase();
    try { holders = (e.holdersOf(toolName, e.agent) || []).map(String).filter((a) => a && a.toLowerCase() !== self); } catch { holders = []; }
  }
  const delegable = holders.length > 0;
  const why = recoverable
    ? `Not run yet: ${toolName} was not offered on this turn, but this request may use it. Ask for it first: quox tool exec more_tools --args '{"query":"${toolName}"}' then run ${toolName} again.`
    : delegable
      ? `Not run: ${toolName} is not yours to run on this turn; it is held by ${holders.slice(0, 4).join(', ')}. Call delegate_to_agent with agent "${holders[0]}" and a task that tells it to run ${toolName}, then answer from its result.`
    : live
      // quox#2072: a turn whose route named the call to make repeats it here, so a model that reached for a withheld
      // tool (a delegation carried over from an earlier turn) is pointed back at the route's tool, not left to guess.
      ? `Not run: ${toolName} is not available in this turn (it was not offered for this request). Use only the tools listed in your prompt; if none of them can answer, say so plainly.${e.steer ? ` For this request: ${e.steer}` : ''}`
      : `Not run: ${toolName} is not available in this turn (this turn's tool set has ended). Answer with what you already have.`;
  try { console.warn(`[TurnToolGate] refused ${toolName}: not offered on turn ${user.turn_id || '-'}${e ? '' : ' (no turn set)'}${recoverable ? ' (recoverable via more_tools)' : ''}${delegable ? ` (delegable to ${holders[0]})` : ''}`); } catch { /* log only */ }
  return { success: false, dropped: true, not_offered: true, ...(recoverable ? { recoverable: true } : {}), ...(delegable ? { delegate_to: holders.slice(0, 4) } : {}), error: why };
}

/**
 * more_tools on a gated CLI turn (POST /api/v1/tools/execute, before the gate). null = not a gated turn (the route
 * carries on as before). Otherwise a tool result: the tools the turn's widener returns are recorded in the turn's
 * set, so they run for the rest of the turn. A gated token with no live set fails CLOSED (nothing widens).
 */
function turnMoreTools(user, input, { now = Date.now() } = {}) {
  if (!user || user.tools_gated !== true) return null;
  const e = user.turn_id ? entries.get(String(user.turn_id)) : null;
  if (!e || e.expiresAt <= now) {
    return { success: false, tools: [], error: 'more_tools: this turn\'s tool set has ended. Answer with what you already have.' };
  }
  if (!e.widener) return { success: true, tools: [], withheld: [], note: 'No other tool is available on this turn. Use the tools listed in your prompt, or say what is missing.' };
  let r;
  try { r = e.widener.moreTools(input || {}); } catch (err) { return { success: false, tools: [], error: `more_tools failed: ${err && err.message}` }; }
  const added = (r && Array.isArray(r.tools) ? r.tools : []).map((t) => t && t.name).filter(Boolean);
  for (const n of added) e.names.add(n);
  try { console.log(`[TurnToolGate] widened turn ${user.turn_id}: ${added.join(',') || '-'}${r && r.withheld && r.withheld.length ? ` withheld=${r.withheld.slice(0, 6).join(',')}` : ''}`); } catch { /* log only */ }
  return r;
}

/**
 * Is toolName in this gated turn's live set (offered, or widened by more_tools)? Used only to decide whether a scope
 * refusal may NAME a sibling (lib/scopeRefusalFallback.js); never grants anything. Not a gated turn, no live set: false.
 */
function isTurnToolOffered(user, toolName, { now = Date.now() } = {}) {
  if (!user || user.tools_gated !== true || !user.turn_id) return false;
  const e = entries.get(String(user.turn_id));
  return !!(e && e.expiresAt > now && e.names.has(toolName));
}

/**
 * Did this gated turn offer toolName AT REGISTRATION (the route's own offer, before any more_tools or bundle widening)?
 * The read-turn drop on POST /api/v1/tools/execute exempts only these: a withheld filing tool or hat switch widened in
 * mid-turn stays dropped on a read turn (VULCAN follow-up on 2561dc6d3). Never grants anything else. No live set: false.
 */
function isTurnToolOfferedAtStart(user, toolName, { now = Date.now() } = {}) {
  if (!user || user.tools_gated !== true || !user.turn_id) return false;
  const e = entries.get(String(user.turn_id));
  return !!(e && e.expiresAt > now && e.offeredAtStart && e.offeredAtStart.has(toolName));
}

/**
 * SEER ev_mwldz1on_16c907: hat_load_bundle on a gated CLI turn said its tools work only "from the next turn", so the
 * auditus hop stopped and told the user the seal check "only becomes available on your next message". A bundle's tools
 * this turn may ALREADY reach (offered, or widenable: the hat-authorized pool under the selector's eligibility rule for
 * this ask, exactly what more_tools would return) are recorded in this turn's set now. Anything else stays refused:
 * bundle membership is presentation, never authority, so loading never widens beyond the agent's grant.
 * -> the result unchanged (not a gated turn, or a failed load), else the result with runnable_now / not_runnable and a
 * note that matches them.
 */
function withSameTurnBundle(user, result, { now = Date.now() } = {}) {
  if (!user || user.tools_gated !== true || !result || result.success !== true) return result;
  const names = [...new Set(((result.bundle && Array.isArray(result.bundle.tools)) ? result.bundle.tools : []).filter((n) => typeof n === 'string' && n))];
  const e = user.turn_id ? entries.get(String(user.turn_id)) : null;
  const live = !!(e && e.expiresAt > now);
  const runnable = [];
  const notRunnable = [];
  for (const n of names) {
    if (live && (e.names.has(n) || (e.widener && e.widener.canWiden(n)))) { e.names.add(n); runnable.push(n); } else notRunnable.push(n);
  }
  if (runnable.length) { try { console.log(`[TurnToolGate] bundle loaded on turn ${user.turn_id}: runnable now ${runnable.join(',')}${notRunnable.length ? ` not_runnable=${notRunnable.join(',')}` : ''}`); } catch { /* log only */ } }
  const notes = ['Bundle loaded.'];
  if (runnable.length) notes.push(`These tools can be run on this turn now (quox tool exec <name>): ${runnable.join(', ')}. Use them to finish the request in this reply; do not tell the user to send another message.`);
  if (notRunnable.length) notes.push(live
    ? `Not available to you on this turn: ${notRunnable.join(', ')} (not authorized for this request). If one is needed, say so plainly.`
    : `This turn's tool set has ended, so ${notRunnable.join(', ')} cannot run now. Answer with what you already have.`);
  if (!names.length) notes.push('It added no tools.');
  return { ...result, runnable_now: runnable, not_runnable: notRunnable, note: notes.join(' ') };
}

function _reset() { entries.clear(); }

module.exports = { registerTurnTools, releaseTurnTools, turnToolRefusal, turnMoreTools, isTurnToolOffered, isTurnToolOfferedAtStart, withSameTurnBundle, _reset };
