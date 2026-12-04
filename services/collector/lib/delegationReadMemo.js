'use strict';
/**
 * Per-delegation read memo (QUOXON 2026-11-04). A delegated specialist re-ran the SAME read with
 * IDENTICAL arguments inside one delegation (keeper: keeper_audit_log {limit:50} three times; SEER:
 * quoxseo_verify five times) and burned the 90 s delegation deadline, so the parent got
 * "Still working". Within one delegation, a READ called again with identical canonicalised args
 * returns the earlier result without running, marked repeated_call, telling the model it already
 * has it. Never a write (and a write forgets the delegation's reads, which it may have changed).
 * Never a failure, an approval-pending or a short-circuited result.
 *
 * Scope: only keys registered with beginDelegation (a delegated sub-turn: the CLI dispatcher
 * registers its turn token's turn_id, the Messages dispatcher a minted key it puts on the tool ctx
 * as delegationMemoKey). Top-level turns are untouched. In memory, TTL-bound, process-local, the
 * same shape as repeatFailureGuard.
 */
const { isStateChangingTool, isWriteAction } = require('./turnToolSelection.js');

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const MAX_DELEGATIONS = 500;
const MAX_ENTRIES = 64;
// Never memoised whatever their name says: generic runners (the args do not say read or write),
// delegation itself, and the capability/widening meta tools.
const NEVER = new Set(['delegate_to_agent', 'quox_cli', 'quox_cli_write', 'more_tools', 'terminal_suggest_command', 'bash']);
const NEVER_RE = /(?:^|_)(?:exec|run|shell|command|cli)(?:_|$)|^hat_/;

const scopes = new Map(); // key -> { until, entries: Map(callKey -> result) }

function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
const callKey = (tool, input) => `${tool}\u0000${stable(input || {})}`;
const keyOf = (ctx) => {
  const k = ctx && (ctx.delegationMemoKey || ctx.turnId || ctx.turn_id);
  return k ? String(k) : null;
};

function prune(now) {
  for (const [k, s] of scopes) if (now > s.until) scopes.delete(k);
  while (scopes.size > MAX_DELEGATIONS) scopes.delete(scopes.keys().next().value);
}

function liveScope(ctx) {
  const k = keyOf(ctx);
  const s = k && scopes.get(k);
  if (!s) return null;
  if (Date.now() > s.until) { scopes.delete(k); return null; }
  return s;
}

/** Mark key as one delegated sub-turn. Calls on it are memoised until endDelegation or the TTL. */
function beginDelegation(key, { ttlMs = DEFAULT_TTL_MS } = {}) {
  if (!key) return;
  const now = Date.now();
  prune(now);
  scopes.set(String(key), { until: now + Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS), entries: new Map() });
}
function endDelegation(key) { if (key) scopes.delete(String(key)); }

function isWrite(tool, input) {
  return isStateChangingTool({ name: tool }) || isWriteAction(tool, input);
}
function memoisable(tool, input) {
  const name = String(tool || '').toLowerCase();
  if (!name || NEVER.has(name) || NEVER_RE.test(name)) return false;
  return !isWrite(tool, input);
}
const isPlainSuccess = (r) => !!r && typeof r === 'object' && !Array.isArray(r) && r.success !== false && !r.error
  && !r.approval_required && !r.pending_approval && !r.needs_approval && !r.approvalId && r.status !== 'pending_approval'
  && !r.short_circuited && !r.repeated_failure && !r.repeated_call && !r.degraded;

/** executeTool hook, before running: the earlier result of this exact read in this delegation, or null. */
function shortCircuit(ctx, tool, input) {
  const s = liveScope(ctx);
  if (!s || !memoisable(tool, input)) return null;
  const hit = s.entries.get(callKey(tool, input));
  if (!hit) return null;
  return { ...hit, repeated_call: true,
    next_step: `You already have this result: ${tool} was called with these exact arguments earlier in this delegation, so it was not run again. Use the result you have and do not call it again with the same arguments; answer now, or change the arguments if you need different data.` };
}

/** executeTool hook, after running: remember a successful read; a write forgets this delegation's reads. */
function noteResult(ctx, tool, input, result) {
  const s = liveScope(ctx);
  if (!s) return result;
  if (isWrite(tool, input)) { s.entries.clear(); return result; }
  if (!memoisable(tool, input) || !isPlainSuccess(result)) return result;
  if (s.entries.size >= MAX_ENTRIES) s.entries.delete(s.entries.keys().next().value);
  s.entries.set(callKey(tool, input), result);
  return result;
}

function _reset() { scopes.clear(); }

module.exports = { beginDelegation, endDelegation, shortCircuit, noteResult, _reset, memoisable };
