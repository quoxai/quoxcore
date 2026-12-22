/**
 * BROWSERQ P1: the `quox.browser/v1` response envelope and exit codes (PHASE1_DESIGN.md sections 1.1 and 1.2).
 *
 * Every `quox browser` leaf builds ONE object with envelope() or failure() and hands it to emit(). JSON output and the
 * human rendering come from that same object, so the two cannot drift. S1 owns this file and its exported names are
 * the pinned interface S2 to S4 code against; add fields, never rename or remove them (a rename is /v2).
 *
 * Exit codes: the house owns 0 to 8 (lib/core/errors.js statusToExitCode) with fixed meanings. Two are new here:
 * 10 = held for approval, nothing ran; 11 = outcome unknown, a write may have happened (never retried by the CLI).
 * The outcome decides 10 and 11; every other exit comes from error.code through CODE_EXIT.
 *
 * Receipts (section 8 item, resolved on origin/main): POST /api/v1/tools/execute answers
 * `plainToolResult(tool_name, result)` (services/collector/server.js, toolsExec). The route stores its
 * ops.tool.executed receipt server-side and returns no receipt id, so `evidence.receipt_ref` is null unless the
 * body itself carries a string `receipt_id` / `receipt_ref`. It is never invented.
 */

import {
  QuoxApiError, QuoxAuthError, QuoxNetworkError, QuoxValidationError, QuoxUserError,
  explainError, explainLocal, handleError,
} from '../core/errors.js';

export const SCHEMA = 'quox.browser/v1';

export const EXIT = { OK: 0, FAILED: 1, USAGE: 2, AUTH: 3, REFUSED: 4, NOT_FOUND: 5, CONFLICT: 6, NETWORK: 7, UPSTREAM: 8, HELD: 10, UNKNOWN: 11 };

export const OUTCOMES = ['confirmed', 'held', 'refused', 'failed', 'unknown'];

/** Effects that may change something, so a lost answer is outcome `unknown`, never `failed`. */
const WRITE_EFFECTS = new Set(['local_ui', 'external_write', 'privileged']);

/** Stable error.code -> exit. A code not listed exits 1 (ran and failed). Additive: slices may add rows here. */
export const CODE_EXIT = {
  // 2: bad usage, caught before any session exists
  bad_args: EXIT.USAGE, invalid_viewport: EXIT.USAGE, selector_required: EXIT.USAGE,
  viewport_not_supported: EXIT.USAGE, refs_not_available: EXIT.USAGE,
  // 3
  auth_required: EXIT.AUTH,
  // 4: refused by role, licence, origin or egress
  not_licensed: EXIT.REFUSED, origin_not_allowed: EXIT.REFUSED, egress_denied: EXIT.REFUSED,
  forbidden: EXIT.REFUSED, refused_by_policy: EXIT.REFUSED, human_required: EXIT.REFUSED,
  // 5
  not_found: EXIT.NOT_FOUND, session_not_found: EXIT.NOT_FOUND, run_not_found: EXIT.NOT_FOUND, unknown_capability: EXIT.NOT_FOUND,
  // 6
  conflict: EXIT.CONFLICT, session_busy: EXIT.CONFLICT, run_finished: EXIT.CONFLICT,
  // 7
  network: EXIT.NETWORK,
  // 8
  service_unavailable: EXIT.UPSTREAM, screencap_http_error: EXIT.UPSTREAM, screencap_unavailable: EXIT.UPSTREAM,
  licence_unavailable: EXIT.UPSTREAM,
  // S4 runs: a run that ended failed or cancelled exits 1; a wait that gave up polling exits 8.
  // run_paused (10) and run_wait_timeout (11) take their exit from the outcome (held / unknown).
  run_failed: EXIT.FAILED, run_cancelled: EXIT.FAILED, run_poll_failed: EXIT.UPSTREAM,
};

/** The documented table `quox browser describe --exit-codes` prints. */
export const EXIT_CODE_TABLE = [
  { exit: 0, meaning: 'ok:true, outcome confirmed', codes: [] },
  { exit: 1, meaning: 'ran and failed (tool success:false)', codes: ['tool_failed', 'selector_not_found', 'login_not_confirmed', 'run_failed', 'run_cancelled'] },
  { exit: 2, meaning: 'bad usage, caught before any session exists', codes: ['bad_args', 'invalid_viewport', 'selector_required', 'viewport_not_supported', 'refs_not_available'] },
  { exit: 3, meaning: 'not signed in', codes: ['auth_required'] },
  { exit: 4, meaning: 'refused: role, licence, origin not allowlisted, egress denied, person-only route called with an agent token', codes: ['not_licensed', 'origin_not_allowed', 'egress_denied', 'forbidden', 'refused_by_policy', 'human_required'] },
  { exit: 5, meaning: 'session, run or capability not found', codes: ['not_found', 'session_not_found', 'run_not_found', 'unknown_capability'] },
  { exit: 6, meaning: 'conflict: session busy, session of another org, run already finished', codes: ['conflict', 'session_busy', 'run_finished'] },
  { exit: 7, meaning: 'network to the collector', codes: ['network'] },
  { exit: 8, meaning: 'upstream service error', codes: ['service_unavailable', 'screencap_http_error', 'screencap_unavailable', 'licence_unavailable', 'run_poll_failed'] },
  { exit: 10, meaning: 'held for approval, nothing ran', codes: ['held_for_approval', 'run_paused'] },
  { exit: 11, meaning: 'outcome unknown: a write may have happened (never retried)', codes: ['outcome_unknown', 'screencap_timeout', 'effect_unknown', 'run_wait_timeout'] },
];

const EXIT_TO_CODE = { 2: 'bad_args', 3: 'auth_required', 4: 'forbidden', 5: 'not_found', 6: 'conflict', 7: 'network', 8: 'service_unavailable' };

function baseExecution(engine, execution = {}) {
  return {
    run_id: null, engine: engine ?? null, tool: null, org_id: null, session_id: null,
    requested_url: null, final_url: null, effect: null, outcome: 'confirmed', elapsed_ms: null,
    ...(execution || {}),
  };
}

function baseEvidence(evidence = {}) {
  return { receipt_ref: null, screenshot_ref: null, approval_id: null, blocked: [], ...(evidence || {}) };
}

export function envelope({ verb, plane, engine, data, execution, evidence, warnings } = {}) {
  return {
    schema: SCHEMA,
    ok: true,
    verb: verb ?? null,
    plane: plane ?? null,
    data: data === undefined ? null : data,
    execution: { ...baseExecution(engine, execution), outcome: 'confirmed' },
    evidence: baseEvidence(evidence),
    error: null,
    warnings: Array.isArray(warnings) ? warnings : [],
  };
}

/** `data` and `warnings` are optional additions (doctor keeps its rows on a failing run). */
export function failure({ verb, plane, engine, code, message, hint, outcome, execution, evidence, data, warnings } = {}) {
  const out = OUTCOMES.includes(outcome) && outcome !== 'confirmed' ? outcome : 'failed';
  return {
    schema: SCHEMA,
    ok: false,
    verb: verb ?? null,
    plane: plane ?? null,
    data: data === undefined ? null : data,
    execution: { ...baseExecution(engine, execution), outcome: out },
    evidence: baseEvidence(evidence),
    error: { code: code || 'error', message: String(message ?? ''), hint: hint ?? null, outcome: out },
    warnings: Array.isArray(warnings) ? warnings : [],
  };
}

function hideError(env, err) {
  Object.defineProperty(env, '_err', { value: err, enumerable: false });
  return env;
}

function isTimeout(err) {
  const m = String(err?.message || '');
  return /^Request timed out after \d+ms/.test(m) || err?.name === 'TimeoutError' || err?.cause?.name === 'TimeoutError';
}

function refusalCode(text) {
  if (/not[ _]licen[cs]ed|licen[cs]e_required/i.test(text)) return 'not_licensed';
  if (/egress_denied/i.test(text)) return 'egress_denied';
  if (/not_in_allowlist|origin not allowed|origin_not_allowed/i.test(text)) return 'origin_not_allowed';
  return null;
}

function hintFor(err) {
  try {
    const ex = explainError(err) || explainLocal(err);
    return (ex && ex.next) || null;
  } catch { return null; }
}

/**
 * Any thrown error -> failure(). A write effect whose answer was lost (client timeout, 504) is outcome `unknown`
 * (exit 11): the request was sent and the CLI cannot say whether it happened.
 */
export function fromError(err, { verb, plane, engine, effect } = {}) {
  const ctx = { verb, plane, engine, execution: { effect: effect ?? null } };
  const write = WRITE_EFFECTS.has(effect);
  const message = String(err?.headline || err?.message || err || 'error').split('\n')[0];
  const hint = hintFor(err);
  let code = 'error';
  let outcome = 'failed';

  if (err instanceof QuoxValidationError) {
    code = 'bad_args';
  } else if (err instanceof QuoxAuthError) {
    code = 'auth_required'; outcome = 'refused';
  } else if (err instanceof QuoxNetworkError) {
    code = 'network';
    if (write && isTimeout(err)) { code = 'outcome_unknown'; outcome = 'unknown'; }
  } else if (err instanceof QuoxUserError) {
    // Its own code when the table knows it; else the canonical code for its exit, so the exit is kept.
    const own = typeof err.code === 'string' && err.code !== 'user_error' ? err.code : null;
    if (own && CODE_EXIT[own] !== undefined) code = own;
    else if (EXIT_TO_CODE[err.exitCode]) code = EXIT_TO_CODE[err.exitCode];
    else code = own || 'error';
    if (CODE_EXIT[code] === EXIT.REFUSED || CODE_EXIT[code] === EXIT.AUTH) outcome = 'refused';
  } else if (err instanceof QuoxApiError) {
    const s = err.status;
    const text = `${typeof err.code === 'string' ? err.code : ''} ${err.message || ''} ${typeof err.body?.error === 'string' ? err.body.error : ''}`;
    const apiCode = typeof err.code === 'string' && /^[a-z][a-z0-9_]*$/.test(err.code) ? err.code : null;
    if (s === 401) { code = 'auth_required'; outcome = 'refused'; }
    else if (s === 402 || s === 403) { code = refusalCode(text) || 'forbidden'; outcome = 'refused'; }
    else if (s === 404) { code = apiCode && CODE_EXIT[apiCode] === EXIT.NOT_FOUND ? apiCode : 'not_found'; }
    else if (s === 409) { code = apiCode && CODE_EXIT[apiCode] === EXIT.CONFLICT ? apiCode : 'conflict'; }
    else if (s === 504 && write) { code = 'outcome_unknown'; outcome = 'unknown'; }
    else if (s >= 500) { code = 'service_unavailable'; }
    else { code = refusalCode(text) || apiCode || 'bad_request'; if (CODE_EXIT[code] === EXIT.REFUSED) outcome = 'refused'; }
  } else if (write && isTimeout(err)) {
    code = 'outcome_unknown'; outcome = 'unknown';
  }
  return hideError(failure({ ...ctx, code, message, hint, outcome }), err);
}

function heldApprovalId(r) {
  if (!r || typeof r !== 'object') return null;
  const held = (r._approval && r._approval.status === 'pending')
    || r.status === 'pending_approval' || r.status === 'held'
    || (r.pending === true && !!(r.approvalId || r.approval_id));
  if (!held) return null;
  return (r._approval && r._approval.id) || r.approvalId || r.approval_id || 'unknown';
}

function urlFrom(d) {
  if (!d || typeof d !== 'object') return null;
  for (const k of ['final_url', 'url', 'current_url', 'currentUrl']) if (typeof d[k] === 'string' && d[k]) return d[k];
  return null;
}

/**
 * A POST /api/v1/tools/execute body -> envelope or failure. Mirrors the collector's own held rule
 * (services/collector/lib/toolRouteReceipts.js isHeld) so the CLI and the receipts agree on what "held" is.
 */
export function fromToolResult(raw, { verb, tool, effect, sessionId } = {}) {
  const plane = 'act';
  const engine = 'screencap-puppeteer';
  const write = WRITE_EFFECTS.has(effect);
  const execution = { tool: tool ?? null, effect: effect ?? null, session_id: sessionId ?? null };
  const evidence = {};
  if (raw && typeof raw === 'object') {
    for (const k of ['receipt_id', 'receipt_ref']) if (typeof raw[k] === 'string' && raw[k]) { evidence.receipt_ref = raw[k]; break; }
  }

  const approvalId = heldApprovalId(raw);
  if (approvalId) {
    return failure({
      verb, plane, engine, code: 'held_for_approval', outcome: 'held', execution,
      message: `Held for approval, not run: approval ${approvalId}`,
      hint: `a person decides it in the approvals inbox (quox approvals show ${approvalId}); nothing ran yet.`,
      evidence: { ...evidence, approval_id: approvalId },
    });
  }
  if (raw && typeof raw === 'object' && raw.pending === true) {
    return failure({
      verb, plane, engine, code: 'outcome_unknown', outcome: 'unknown', execution, evidence,
      message: String(raw.message || raw.error || 'Still running; nothing confirmed yet.'),
      hint: 'do not retry; check the result later.',
    });
  }

  const result = raw && typeof raw === 'object' && raw.result !== undefined ? raw.result : raw;
  const failed = !!(raw && typeof raw === 'object' && (raw.success === false || (result && typeof result === 'object' && result.success === false)));
  if (failed) {
    const src = raw.success === false ? raw : result;
    const ec = typeof src.error_code === 'string' ? src.error_code : (typeof raw.error_code === 'string' ? raw.error_code : null);
    const msg = typeof src.error === 'string' ? src.error : (src.message || (src.error ? JSON.stringify(src.error) : 'the tool reported a failure'));
    let code = 'tool_failed';
    let outcome = 'failed';
    if (src.licenseRequired || raw.licenseRequired) { code = 'not_licensed'; outcome = 'refused'; }
    else if (src.licenseUnavailable || raw.licenseUnavailable) { code = 'licence_unavailable'; }
    else if (ec === 'screencap_timeout' || ec === 'effect_unknown') { code = ec; outcome = write ? 'unknown' : 'failed'; }
    else if (ec && /^[a-z][a-z0-9_]*$/.test(ec)) { code = ec; }
    else if (raw.dropped || src.status === 'denied') { code = 'refused_by_policy'; outcome = 'refused'; }
    if (CODE_EXIT[code] === EXIT.REFUSED) outcome = 'refused';
    return failure({ verb, plane, engine, code, message: msg, hint: null, outcome, execution, evidence });
  }

  return envelope({
    verb, plane, engine, data: result === undefined ? null : result,
    execution: { ...execution, final_url: urlFrom(result) },
    evidence,
  });
}

export function exitCodeFor(env) {
  if (!env || typeof env !== 'object') return EXIT.FAILED;
  if (env.ok) return EXIT.OK;
  const outcome = env.error?.outcome || env.execution?.outcome;
  if (outcome === 'held') return EXIT.HELD;
  if (outcome === 'unknown') return EXIT.UNKNOWN;
  const mapped = CODE_EXIT[env.error?.code];
  return mapped === undefined ? EXIT.FAILED : mapped;
}

export function wantsJson(program, options = {}) {
  let output;
  try { output = program && typeof program.opts === 'function' ? program.opts().output : undefined; } catch { output = undefined; }
  return Boolean(options && options.json) || output === 'json' || !process.stdout.isTTY;
}

function defaultHuman(env) {
  if (!env.ok) return null;
  return typeof env.data === 'string' ? env.data : JSON.stringify(env.data, null, 2);
}

function houseStderr(env) {
  if (env._err) { handleError(env._err, 'json'); return; }
  if (env.error?.code === 'held_for_approval') {
    process.stderr.write(`HELD, not run: approval ${env.evidence?.approval_id}\n`);
    return;
  }
  const obj = { error: true, code: env.error?.code, message: env.error?.message };
  if (env.error?.message) obj.headline = env.error.message;
  if (env.error?.hint) obj.next = env.error.hint;
  process.stderr.write(JSON.stringify(obj) + '\n');
}

/** Print JSON (stdout) or human(env), set process.exitCode. Never throws. */
export function emit(env, { program, options, human } = {}) {
  try {
    process.exitCode = exitCodeFor(env);
  } catch { process.exitCode = EXIT.FAILED; }
  try {
    if (wantsJson(program, options)) {
      process.stdout.write(JSON.stringify(env, null, 2) + '\n');
      if (!env.ok) houseStderr(env);
      return;
    }
    let text = null;
    try { text = (human || defaultHuman)(env); } catch { text = defaultHuman(env); }
    if (text != null && text !== '') process.stdout.write(String(text).replace(/\n?$/, '\n'));
    if (!env.ok) {
      const e = env.error || {};
      process.stderr.write(`${e.message || e.code}\n${e.hint ? `next: ${e.hint}\n` : ''}`);
    }
  } catch { /* emit never throws */ }
}
