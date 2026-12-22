'use strict';
/**
 * TRUST-LAYER AUDITUS-A: the check engine behind `quox trust audit`.
 *
 * A check is { id, title, phase, run(ctx) } or { id, title, phase, notBuilt: true }.
 * run() returns { status, detail, evidence } with status pass | pinned | fail | error.
 *
 * Scoring rules (pinned by test/trustAuditEngine.test.js):
 *  - a check that throws, times out, or returns no valid status is `error`, never pass. Failures are counted
 *    distinctly from empty results: "could not check" is never "checked and fine".
 *  - `not_built` checks are listed with the phase that builds them and excluded from the score denominator.
 *  - `pinned` (covered by a named regression test, not probed live) counts as a pass but stays labelled.
 *  - score = (pass + pinned) / (pass + pinned + fail + error); null when nothing was scored.
 *  - engine checks (opts.engineChecks, TRUST-LAYER P3) run after the scored checks and are appended to results with
 *    scope 'engine' and a label; they never enter counts or score (they prove the rule engine, not this deployment).
 */

const STATUSES = Object.freeze(['pass', 'pinned', 'fail', 'error', 'not_built']);
const RUNTIME_STATUSES = new Set(['pass', 'pinned', 'fail', 'error']);
const PASSING = new Set(['pass', 'pinned']);
const CHECK_TIMEOUT_MS = 30_000;
const PINNED_LABEL = 'pinned by a named regression test (not probed live)';
const ENGINE_LABEL = 'engine check with throwaway keys (not scored)';

function errText(err) {
  if (!err) return 'unknown error';
  return String(err.message || err).slice(0, 300);
}

function withTimeout(promise, ms, id) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`check ${id} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function runCheck(check, ctx, { timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  const base = { id: check.id, title: check.title, phase: check.phase };
  if (check.notBuilt) {
    return { ...base, status: 'not_built', detail: `Not built yet: phase ${check.phase} builds this check.`, evidence: {} };
  }
  const t0 = Date.now();
  try {
    const out = await withTimeout(Promise.resolve().then(() => check.run(ctx)), timeoutMs, check.id);
    const ms = Date.now() - t0;
    if (!out || !RUNTIME_STATUSES.has(out.status)) {
      return { ...base, status: 'error', detail: `check returned no valid status (${out && out.status})`, evidence: {}, ms };
    }
    const result = { ...base, status: out.status, detail: String(out.detail || ''), evidence: out.evidence || {}, ms };
    if (out.status === 'pinned') result.label = PINNED_LABEL;
    return result;
  } catch (err) {
    const evidence = { error: errText(err) };
    if (err && Number.isInteger(err.httpStatus)) evidence.http_status = err.httpStatus;
    if (err && err.url) evidence.url = err.url;
    return { ...base, status: 'error', detail: `check errored: ${errText(err)}`, evidence, ms: Date.now() - t0 };
  }
}

function scoreResults(results) {
  const counts = { pass: 0, pinned: 0, fail: 0, error: 0, not_built: 0, total: 0 };
  for (const r of results) {
    if (Object.prototype.hasOwnProperty.call(counts, r.status) && r.status !== 'total') counts[r.status] += 1;
    else counts.error += 1; // an unknown status is never quietly dropped from the denominator
    counts.total += 1;
  }
  const passed = counts.pass + counts.pinned;
  const scored = passed + counts.fail + counts.error;
  return { counts, passed, scored, score: scored > 0 ? passed / scored : null };
}

async function runAudit(checks, ctx, opts = {}) {
  const started_at = new Date().toISOString();
  const results = [];
  for (const check of checks) {
    // Sequential on purpose: the checks share the collector's public verify rate limit and outbound fetches.
    results.push(await runCheck(check, ctx, opts));
  }
  const scored = scoreResults(results);
  for (const check of Array.isArray(opts.engineChecks) ? opts.engineChecks : []) {
    results.push({ ...(await runCheck(check, ctx, opts)), scope: 'engine', label: ENGINE_LABEL });
  }
  const finished_at = new Date().toISOString();
  return { started_at, finished_at, results, ...scored };
}

module.exports = { STATUSES, PASSING, CHECK_TIMEOUT_MS, PINNED_LABEL, ENGINE_LABEL, runCheck, runAudit, scoreResults };
