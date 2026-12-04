'use strict';

/**
 * QUOXON scope-refusal fallback (2026-11-12). Three overnight scratch proofs had the same shape: chat picked a tool the
 * caller's org or login cannot use, got a SCOPE refusal (not permitted for this org / role / fleet, as opposed to a
 * transient error), and stopped, although a governed sibling it could use was right there.
 *   - receipts/refuse-fabricate-chain (ev_mwd5dfp7_3c186a): ward_verify_chain refused (instance admin only); ward_status usable.
 *
 * This module never changes what anyone may run. It only says, in the refusal, which sibling to use:
 *   1. SCOPE_FALLBACKS: the one table of sibling pairs (refused tool -> governed read the caller can use);
 *   2. scopeRefusal / withScopeFallback: the tool-level refusal gains fallback_tool + fallback_why;
 *   3. applyScopeFallback: the TURN decides whether the sibling is named at all. Named (and the model told to run it
 *      now) only when the turn already offers it; otherwise every trace of it is removed. Nothing is auto-executed and
 *      nothing is added to any authorization set;
 *   4. reorderForScope: offer ORDER only, the sibling seats ahead of the refused tool unless the caller is known to
 *      hold the scope (lib/turnToolSelection.js).
 */

// scope: what the refused tool needs (instance_admin = a human instance admin).
// when(input), optional: the sibling only answers some calls of the refused tool.
const SCOPE_FALLBACKS = Object.freeze({
  // network_check -> network_ping was proposed and withdrawn (VULCAN FND_01M77BHSF3BXR7EBWZA9K06QXB: network_ping
  // reaches the instance Bastion and becomes fleet-scoped too, so it is not a sibling the caller can use).
  ward_verify_chain: Object.freeze({
    scope: 'instance_admin',
    fallback: 'ward_status',
    why: "it shows the WARD chain health for your org (total entries, signed tips, witness signer state, and how many entries are your org's). Report what it returns; do not say the chain is verified.",
  }),
});

// A refusal that is the caller's standing (org, role, fleet), not a moment's failure. Transient codes
// (fleet_operator_unconfirmed: auth did not answer) are deliberately absent: retrying may work, a sibling is not the answer.
const SCOPE_ERROR_CODES = new Set(['not_fleet_operator', 'fleet_operator_org_not_configured', 'not_operator', 'operator_org_not_configured']);

function isScopeRefusal(result) {
  if (!result || typeof result !== 'object' || result.success !== false) return false;
  if (result.scope_refusal === true) return true;
  return SCOPE_ERROR_CODES.has(result.error_code);
}

/** The registered sibling for this call, or null. */
function fallbackFor(toolName, input = {}) {
  const e = Object.prototype.hasOwnProperty.call(SCOPE_FALLBACKS, toolName) ? SCOPE_FALLBACKS[toolName] : null;
  if (!e) return null;
  if (typeof e.when === 'function' && !e.when(input || {})) return null;
  return e.fallback;
}

/**
 * A known scope refusal of toolName -> the structured refusal: the base refusal kept, plus fallback_tool, fallback_why and
 * refusal_base (the refusal without the sibling sentence, so the turn can drop the name). No sibling -> base unchanged.
 */
function scopeRefusal(toolName, input, base) {
  const fallback = fallbackFor(toolName, input);
  if (!fallback || !base || typeof base !== 'object') return base;
  const why = SCOPE_FALLBACKS[toolName].why;
  const baseError = String(base.error || `${toolName} is not available to this caller.`);
  return {
    ...base,
    success: false,
    scope_refusal: true,
    fallback_tool: fallback,
    fallback_why: why,
    refusal_base: baseError,
    error: `${baseError} Instead, run ${fallback} now: ${why}`,
  };
}

/** scopeRefusal only when result IS a scope refusal; anything else (success, transient failure, null) passes through. */
function withScopeFallback(toolName, input, result) {
  if (!isScopeRefusal(result)) return result;
  return scopeRefusal(toolName, input, result);
}

/**
 * The turn's rule. isAuthorized(name) -> true when the turn already offers/authorizes that tool.
 *  - offered: the result tells the model plainly to run the sibling now (use_fallback_now: true);
 *  - not offered, or no way to tell (no predicate, predicate throws): fail closed, the sibling is never named.
 */
function applyScopeFallback(result, isAuthorized) {
  if (!result || typeof result !== 'object' || Array.isArray(result) || !result.fallback_tool) return result;
  const fallback = String(result.fallback_tool);
  let offered = false;
  if (typeof isAuthorized === 'function') {
    try { offered = isAuthorized(fallback) === true; } catch { offered = false; }
  }
  const base = typeof result.refusal_base === 'string' ? result.refusal_base : null;
  const out = { ...result };
  delete out.refusal_base;
  if (offered) {
    const why = out.fallback_why ? ` (${String(out.fallback_why).replace(/\.\s*$/, '')})` : '';
    out.use_fallback_now = true;
    out.error = `${base || String(result.error || '')} ${fallback} is one of your tools on this turn: run ${fallback} now instead${why}, then answer from its result. Do not stop at this refusal.`;
    return out;
  }
  delete out.fallback_tool;
  delete out.fallback_why;
  delete out.use_fallback_now;
  delete out.scope_refusal;
  if (base != null) out.error = base;
  else if (typeof out.error === 'string') out.error = out.error.split(fallback).join('another tool');
  return out;
}

/**
 * Offer order only (never the set): for each registered pair whose refused tool and sibling are both offered, the sibling
 * takes the earlier of the two seats unless the caller is known to hold the scope, or the user named the refused tool.
 * Mutates and returns `picked` (an array of tool objects with .name).
 */
function reorderForScope(picked, { message = '', instanceAdmin = false } = {}) {
  if (!Array.isArray(picked) || picked.length < 2) return picked;
  const m = String(message || '');
  for (const [tool, e] of Object.entries(SCOPE_FALLBACKS)) {
    if ((e.scope === 'instance_admin' && instanceAdmin === true) || m.includes(tool)) continue;
    const i = picked.findIndex((t) => t && t.name === tool);
    const j = picked.findIndex((t) => t && t.name === e.fallback);
    if (i < 0 || j < 0 || j < i) continue;
    const a = picked[i]; picked[i] = picked[j]; picked[j] = a;
  }
  return picked;
}

module.exports = { SCOPE_FALLBACKS, SCOPE_ERROR_CODES, isScopeRefusal, fallbackFor, scopeRefusal, withScopeFallback, applyScopeFallback, reorderForScope };
