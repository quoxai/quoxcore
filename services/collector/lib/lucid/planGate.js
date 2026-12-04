'use strict';

/**
 * LUCID-INTELLIGENCE LI-4 tiers: which LUCID switches this org's plan includes.
 *
 * Owner decision (card 01K7OKBK4F519H6HH014TJ9N1N, answer a, 2026-11-19): feedback on insights,
 * safety marking, the brief and the herald stay FREE; goal ranking (herald setting `value_scorer`)
 * and the daily interruption budget (`focus_budget`, `focus_daily_budget`) are PRO.
 *
 * "Pro" is the existing QuoxMind plan: the org holds `quoxmind-pro` or `quoxmind-complete`
 * (same rule as services/tasks agentSelector QMH-4e and src/services/licenseValidator.js tiers).
 * The check goes through the collector licence gate (lib/licenseGate.js licenseVerdict), so the
 * auth entitlement resolver stays the one source of truth. Nothing here invents a tier.
 *
 * Fail closed: a check that throws or could not run (auth unreachable past the gate's stale grace)
 * means NOT entitled for these two optional switches, and is counted apart from "not on the plan".
 *
 * Most LUCID readers are synchronous (the brief, focusStatus, dryRun), so the latest verdict per org
 * is kept in a small snapshot. The synchronous read is only true for a fresh positive verdict; an
 * unknown or stale org reads as not entitled. Async paths (herald tick, routes) refresh first.
 */

const PRO_PLUGINS = ['quoxmind-pro', 'quoxmind-complete'];
const SNAPSHOT_FRESH_MS = 15 * 60 * 1000; // the herald refreshes orgs using the switches every tick

const FEATURE_NAMES = { value_scorer: 'Goal ranking', focus_budget: 'Interruption budget' };
const REFUSALS = {
  value_scorer: 'Goal ranking is a Pro feature (QuoxMind Pro or Complete), and this org\'s plan does not include it.',
  focus_budget: 'The daily interruption budget is a Pro feature (QuoxMind Pro or Complete), and this org\'s plan does not include it.',
};

const _snap = new Map(); // org -> { entitled, unavailable, at }
const _stats = { checks: 0, entitled: 0, not_entitled: 0, check_failures: 0, last_error: null, last_error_at: null };

function defaultVerdict(orgId, pluginId) {
  return require('../licenseGate.js').licenseVerdict(orgId, pluginId);
}

/**
 * Check the org's plan now. Never throws. Returns { entitled, unavailable }.
 * deps.verdict(orgId, pluginId) -> { licensed, unavailable } (test seam; defaults to the licence gate).
 */
async function refresh(orgId, deps = {}) {
  const verdict = deps.verdict || defaultVerdict;
  const now = (deps.now || Date.now)();
  _stats.checks += 1;
  let out;
  try {
    if (!orgId) throw new Error('org required');
    let unavailable = false;
    let entitled = false;
    for (const p of PRO_PLUGINS) {
      const v = (await verdict(orgId, p)) || {};
      if (v.licensed) { entitled = true; break; }
      if (v.unavailable) unavailable = true;
    }
    out = { entitled, unavailable: !entitled && unavailable };
  } catch (err) {
    out = { entitled: false, unavailable: true, error: err && err.message ? err.message : String(err) };
  }
  if (out.entitled) _stats.entitled += 1;
  else if (out.unavailable) {
    _stats.check_failures += 1;
    _stats.last_error = out.error || 'the licence check could not run';
    _stats.last_error_at = now;
  } else _stats.not_entitled += 1;
  if (orgId) _snap.set(orgId, { entitled: out.entitled, unavailable: out.unavailable, at: now });
  return out;
}

/** Synchronous read: true only for a fresh positive verdict. Unknown or stale = not entitled. */
function isProCached(orgId, now = Date.now()) {
  const s = _snap.get(orgId);
  return !!(s && s.entitled && now - s.at < SNAPSHOT_FRESH_MS);
}

/** The last verdict for this org as { entitled, unavailable } (unknown = not entitled, not unavailable). */
function cachedVerdict(orgId, now = Date.now()) {
  const s = _snap.get(orgId);
  if (!s || now - s.at >= SNAPSHOT_FRESH_MS) return { entitled: false, unavailable: false };
  return { entitled: s.entitled, unavailable: s.unavailable };
}

function featureWords(key, verdict) {
  if (verdict && verdict.entitled) return { available: true };
  if (verdict && verdict.unavailable) {
    return { available: false, reason: 'plan_check_failed', note: `${FEATURE_NAMES[key]}: off, the plan could not be checked just now` };
  }
  return { available: false, reason: 'not_on_plan', note: `${FEATURE_NAMES[key]}: not on your plan` };
}

/** Plain words for both switches, for status routes and `quox lucid herald`. */
function features(verdict) {
  return { value_scorer: featureWords('value_scorer', verdict), focus_budget: featureWords('focus_budget', verdict) };
}

/** Which Pro switches a settings update would turn on (turning them off is always allowed). */
function proKeysRequested(clean) {
  const keys = [];
  if (clean.value_scorer === true) keys.push('value_scorer');
  if (clean.focus_budget === true || clean.focus_daily_budget !== undefined) keys.push('focus_budget');
  return keys;
}

function refusalFor(keys, verdict) {
  if (verdict && verdict.unavailable) {
    return { status: 503, body: { error: 'plan_check_unavailable', message: 'Could not check this org\'s plan just now, so the Pro setting was not changed. Try again shortly.' } };
  }
  return { status: 403, body: { error: 'plan_required', message: REFUSALS[keys[0]], features: keys } };
}

function getStats() { return { ..._stats }; }
function _resetForTests() { _snap.clear(); for (const k of Object.keys(_stats)) _stats[k] = typeof _stats[k] === 'number' ? 0 : null; }

module.exports = { PRO_PLUGINS, refresh, isProCached, cachedVerdict, features, proKeysRequested, refusalFor, getStats, _resetForTests };
