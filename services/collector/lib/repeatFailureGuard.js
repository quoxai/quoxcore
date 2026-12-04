'use strict';
/**
 * Repeated-identical-failure short-circuit (TOOL-FAILS, 2026-10-30). A model that gets a failure for a tool call
 * retried the SAME call with the SAME args up to 7 times in one turn (ssl_certificates). Within a turn, a call
 * whose (tool, args) already failed returns the prior error without running, with a note to change approach.
 * Per turn, in memory, TTL-bound, same shape as authRefusalGuard. Approval-pending results are not failures.
 */
const TTL_MS = 5 * 60 * 1000;
const MAX_TURNS = 2000;
const failed = new Map(); // turnKey -> Map(callKey -> { at, result })

function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
const turnKeyOf = (ctx) => { const k = ctx && (ctx.turnId || ctx.turn_id); return k ? String(k) : null; };
const callKey = (tool, input) => `${tool}\u0000${stable(input || {})}`;

function prune(now) {
  for (const [k, m] of failed) {
    for (const [ck, v] of m) if (now - v.at > TTL_MS) m.delete(ck);
    if (!m.size) failed.delete(k);
  }
  while (failed.size > MAX_TURNS) failed.delete(failed.keys().next().value);
}

const isPlainFailure = (r) => !!r && typeof r === 'object' && r.success === false
  && !r.approval_required && !r.pending_approval && !r.approvalId && r.status !== 'pending_approval' && !r.short_circuited && !r.repeated_failure;

function noteResult(ctx, tool, input, result) {
  const tk = turnKeyOf(ctx);
  if (!tk || !isPlainFailure(result)) return result;
  const now = Date.now();
  prune(now);
  if (!failed.has(tk)) failed.set(tk, new Map());
  const m = failed.get(tk);
  const ck = callKey(tool, input);
  if (!m.has(ck)) m.set(ck, { at: now, result });
  return result;
}

function shortCircuit(ctx, tool, input) {
  const tk = turnKeyOf(ctx);
  const ck = callKey(tool, input);
  const hit = tk && failed.get(tk) && failed.get(tk).get(ck);
  if (!hit) return null;
  if (Date.now() - hit.at > TTL_MS) { failed.get(tk).delete(ck); return null; }
  return { ...hit.result, repeated_failure: true,
    next_step: `This exact call to ${tool} already failed this turn; it was not run again. Do not repeat it. Change the arguments or use a different tool, or report the error to the user.` };
}

function endTurn(turnId) { if (turnId) failed.delete(String(turnId)); }
function _reset() { failed.clear(); }

module.exports = { noteResult, shortCircuit, endTurn, _reset, turnKeyOf };
