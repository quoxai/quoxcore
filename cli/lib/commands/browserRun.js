/**
 * `quox browser run start|list|show|wait|cancel`: BROWSERQ Phase 1 slice S4, the CLI side of quox#1716
 * (PHASE1_DESIGN.md sections 2.3, 3 and 7 S4).
 *
 * Multi-step browser work never runs inline: `run start` calls `browser_objective_run`, which answers at once with
 * the screencap objective id, and that id is the run id (`execution.run_id`). `run show` and `run wait` read it back
 * with `browser_objective_get`, so a chat turn only ever does a start or a poll and nothing dies at a turn budget.
 *
 *   wait exits: completed 0, failed 1, paused at a HITL step 10, cancelled 1;
 *               its own --timeout passing 11 with the id (the run keeps going; NO cancel call is ever made);
 *               N fetch errors in a row 8 (lib/browser/runPoll.js, the house loop triad).
 *
 * Every call goes through executeGovernedTool (POST /api/v1/tools/execute); the CLI never sends an org field, the
 * collector scopes the objective to the caller's org (resolveToolOrgId). Effect, tool and engine come from the
 * registry entry, so a verb cannot claim a different effect from what `quox browser describe` prints.
 */

import { browserGroup } from './browser.js';
import { executeGovernedTool } from './tool.js';
import { envelope, failure, fromError, fromToolResult, emit, exitCodeFor, EXIT } from '../browser/contract.js';
import { entryFor } from '../browser/registry.js';
import { pollRun, clampWaitTimeout, POLL_DEFAULTS } from '../browser/runPoll.js';
import { QuoxValidationError } from '../core/errors.js';

const PLANE = 'act';
const ENGINE = 'screencap-puppeteer';
const TERMINAL = ['completed', 'failed', 'paused', 'cancelled'];
const STATUSES = ['created', 'planned', 'running', 'paused', 'completed', 'failed', 'cancelled'];
const INTERVAL_MAX_S = 60;
const LIST_FILTER_LIMIT = 100;

function spec(verb) {
  const e = entryFor(verb);
  return { verb: e.verb, tool: e.tool, effect: e.effect };
}

function ctxOf(s) {
  return { verb: s.verb, plane: PLANE, engine: ENGINE, effect: s.effect };
}

/** The screencap answers that have a stable code of their own but arrive as plain tool text. */
function refine(env, runId) {
  if (runId !== undefined) env.execution.run_id = runId ?? null;
  if (env.ok || !env.error) return env;
  const msg = String(env.error.message || '');
  if (['tool_failed', 'not_found'].includes(env.error.code) && /objective not found/i.test(msg)) {
    env.error.code = 'run_not_found';
    env.error.hint = env.error.hint || 'quox browser run list';
  } else if (env.error.code === 'tool_failed' && /cannot cancel objective in status/i.test(msg)) {
    env.error.code = 'run_finished';
    env.error.hint = env.error.hint || `quox browser run show ${runId}`;
  }
  return env;
}

async function callTool({ client, auth, program }, s, input, reason) {
  try {
    const raw = await executeGovernedTool({ client, auth, program }, s.tool, input, reason ? { reason } : {});
    return fromToolResult(raw, { verb: s.verb, tool: s.tool, effect: s.effect });
  } catch (err) {
    const env = fromError(err, ctxOf(s));
    env.execution.tool = s.tool;
    return env;
  }
}

function usage(s, message, hint) {
  return failure({ ...ctxOf(s), code: 'bad_args', message, hint: hint ?? null, execution: { tool: s.tool, effect: s.effect } });
}

// ---------------------------------------------------------------- start

export async function runStart(io, { url, intent, reason }) {
  const s = spec('run start');
  let parsed = null;
  try { parsed = new URL(String(url)); } catch { parsed = null; }
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return usage(s, `not an http(s) URL: ${url}`, 'quox browser run start https://example.com "what to do"');
  if (!String(intent || '').trim()) return usage(s, 'say what the run should do', 'quox browser run start <url> "what to do"');

  const env = await callTool(io, s, { url: String(url), intent: String(intent).trim() }, reason);
  env.execution.requested_url = String(url);
  if (!env.ok) return refine(env, null);

  const data = env.data && typeof env.data === 'object' ? env.data : {};
  const id = typeof data.objective_id === 'string' && data.objective_id ? data.objective_id : null;
  if (!id) {
    // The start was sent and answered without an id: something may be running that the CLI cannot name.
    return failure({
      ...ctxOf(s), code: 'outcome_unknown', outcome: 'unknown', data: env.data,
      message: 'The run was sent but no run id came back, so it cannot be tracked from here.',
      hint: 'do not retry; check quox browser run list for a new run.',
      execution: { tool: s.tool, effect: s.effect, requested_url: String(url) },
    });
  }
  env.execution.run_id = id;
  env.data = { ...data, status: 'running', tool_status: data.status ?? null };
  return env;
}

function humanStart(env) {
  return `Started run ${env.execution.run_id} (running).\nStatus: quox browser run show ${env.execution.run_id}\nWait:   quox browser run wait ${env.execution.run_id}`;
}

// ---------------------------------------------------------------- list

export async function runList(io, { status }) {
  const s = spec('run list');
  if (status !== undefined && !STATUSES.includes(status)) return usage(s, `--status must be one of ${STATUSES.join(', ')}`);
  const env = await callTool(io, s, status ? { limit: LIST_FILTER_LIMIT } : {});
  if (!env.ok || !status) return env;
  const all = Array.isArray(env.data?.objectives) ? env.data.objectives : [];
  const objectives = all.filter((o) => o && o.status === status);
  env.data = { ...env.data, objectives, count: objectives.length };
  env.warnings.push(`--status filters the latest ${LIST_FILTER_LIMIT} runs on this side; older runs are not searched.`);
  return env;
}

function humanList(env) {
  const rows = Array.isArray(env.data?.objectives) ? env.data.objectives : [];
  if (!rows.length) return 'No browser runs.';
  const lines = rows.map((o) => `  ${String(o.id).padEnd(28)} ${String(o.status || '').padEnd(10)} ${o.url || ''}  ${o.intent || ''}`);
  for (const w of env.warnings) lines.push(`note: ${w}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- show

export async function runShow(io, { id }) {
  const s = spec('run show');
  return refine(await callTool(io, s, { objective_id: String(id) }), String(id));
}

function objectiveLines(o) {
  if (!o || typeof o !== 'object') return [];
  const steps = Array.isArray(o.steps) ? o.steps : [];
  const done = steps.filter((x) => x && x.status === 'completed').length;
  const lines = [`Run ${o.id}: ${o.status}`];
  if (o.url) lines.push(`  url:    ${o.url}`);
  if (o.intent) lines.push(`  intent: ${o.intent}`);
  if (steps.length) lines.push(`  steps:  ${done} of ${steps.length} completed`);
  if (o.error) lines.push(`  error:  ${o.error}`);
  return lines;
}

function humanShow(env) {
  return env.data ? objectiveLines(env.data.objective).join('\n') : null;
}

// ---------------------------------------------------------------- wait

function parseInterval(raw) {
  if (raw === undefined || raw === null) return { ms: POLL_DEFAULTS.intervalMs, clampedFrom: null };
  const s = String(raw).trim();
  const n = s === '' ? NaN : Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new QuoxValidationError(`--interval must be a positive number of seconds (got "${raw}")`);
  if (n > INTERVAL_MAX_S) return { ms: INTERVAL_MAX_S * 1000, clampedFrom: n };
  return { ms: Math.round(n * 1000), clampedFrom: null };
}

/** A poll answer is worth retrying only when the collector or ScreenCap could not answer (network, 5xx, timeout). */
function retryable(env) {
  const code = env.error?.code;
  if (code === 'screencap_timeout') return true;
  const exit = exitCodeFor(env);
  return exit === EXIT.NETWORK || exit === EXIT.UPSTREAM;
}

function pausedStep(o) {
  const steps = Array.isArray(o?.steps) ? o.steps : [];
  return steps.find((x) => x && x.status === 'awaiting_approval') || null;
}

export async function runWait(io, { id, timeout, interval }, deps = {}) {
  const s = spec('run wait');
  const runId = String(id);
  const warnings = [];
  let t;
  let iv;
  try {
    try { t = clampWaitTimeout(timeout); } catch (e) { throw new QuoxValidationError(e.message); }
    iv = parseInterval(interval);
  } catch (err) {
    return usage(s, err.message, 'quox browser run wait <id> --timeout 600 --interval 5');
  }
  if (t.clampedFrom !== null) warnings.push(`--timeout ${t.clampedFrom} is above the 900 s cap; waiting 900 s.`);
  if (iv.clampedFrom !== null) warnings.push(`--interval ${iv.clampedFrom} is above ${INTERVAL_MAX_S} s; polling every ${INTERVAL_MAX_S} s at most.`);

  const fetchRun = async () => {
    const env = refine(await callTool(io, s, { objective_id: runId }), runId);
    if (env.ok) return { ok: true, value: env.data?.objective ?? null, env };
    return { ok: false, retryable: retryable(env), error: env };
  };
  const res = await pollRun({
    fetchRun,
    isTerminal: (o) => !!o && TERMINAL.includes(o.status),
    now: deps.now,
    sleep: deps.sleep,
    timeoutMs: t.seconds * 1000,
    intervalMs: iv.ms,
    maxIntervalMs: Math.max(POLL_DEFAULTS.maxIntervalMs, iv.ms),
  });

  const wait = {
    polls: res.polls, running_polls: res.running, fetch_errors: res.fetchErrors,
    waited_ms: res.elapsedMs, timeout_s: t.seconds,
  };
  const data = { objective: res.value, wait };
  const execution = { run_id: runId, tool: s.tool, effect: s.effect };
  const base = { ...ctxOf(s), execution, data, warnings };

  if (res.kind === 'fatal') {
    const env = res.error;
    env.data = data;
    env.warnings = [...warnings, ...(env.warnings || [])];
    env.execution.run_id = runId;
    return env;
  }
  if (res.kind === 'gave_up') {
    const last = res.error?.error?.message || res.error?.message || 'no answer';
    return failure({
      ...base, code: 'run_poll_failed',
      message: `Gave up waiting on run ${runId} after ${res.consecutiveErrors} failed checks in a row (last: ${last}).`,
      hint: `the run itself was not touched; check it later with quox browser run show ${runId}`,
    });
  }
  if (res.kind === 'timeout') {
    return failure({
      ...base, code: 'run_wait_timeout', outcome: 'unknown',
      message: `Run ${runId} is still ${res.value?.status || 'not finished'} after ${t.seconds} s; it keeps going.`,
      hint: `wait again with quox browser run wait ${runId}, or stop it with quox browser run cancel ${runId}`,
    });
  }

  const o = res.value;
  if (o.status === 'completed') return envelope({ ...base });
  if (o.status === 'paused') {
    const step = pausedStep(o);
    return failure({
      ...base, code: 'run_paused', outcome: 'held',
      message: `Run ${runId} is paused at a step that needs a person${step ? ` (step ${step.id || '?'}${step.description ? `: ${step.description}` : ''})` : ''}; nothing past it ran.`,
      hint: 'a person approves the step in Browser-Q, then wait again.',
    });
  }
  if (o.status === 'cancelled') {
    return failure({ ...base, code: 'run_cancelled', message: `Run ${runId} was cancelled.`, hint: null });
  }
  return failure({
    ...base, code: 'run_failed',
    message: `Run ${runId} failed${o.error ? `: ${o.error}` : ''}.`,
    hint: `details: quox browser run show ${runId}`,
  });
}

function humanWait(env) {
  const lines = env.data?.objective ? objectiveLines(env.data.objective) : [];
  const w = env.data?.wait;
  if (w) lines.push(`  waited ${Math.round(w.waited_ms / 1000)} s, ${w.polls} check(s)${w.fetch_errors ? `, ${w.fetch_errors} failed` : ''}`);
  for (const x of env.warnings) lines.push(`note: ${x}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- cancel

export async function runCancel(io, { id, reason }) {
  const s = spec('run cancel');
  return refine(await callTool(io, s, { objective_id: String(id) }, reason), String(id));
}

function humanCancel(env) {
  return `Cancelled run ${env.execution.run_id}.`;
}

// ---------------------------------------------------------------- registrar

export function registerBrowserRunCommands(program, ctx = {}) {
  const { client, auth } = ctx;
  const io = { client, auth, program };
  const pollDeps = ctx.runPollDeps || {};
  const b = browserGroup(program);
  const r = b.command('run').description('Long browser runs behind a run id: start, list, show, wait, cancel');

  const act = (verb, fn, human) => async (...args) => {
    const options = args[args.length - 2] || {};
    let env;
    try { env = await fn(...args); } catch (err) { env = fromError(err, ctxOf(spec(verb))); }
    // A failure renders through the verb's human view only for wait, whose failures still carry the run's state.
    emit(env, { program, options, human: (e) => ((e.ok || (verb === 'run wait' && e.data)) ? human(e) : null) });
  };

  r.command('start')
    .description('Start a multi-step browser run; returns its run id at once')
    .argument('<url>', 'the page to start on')
    .argument('<intent...>', 'what the run should do, in plain words')
    .option('--reason <text>', 'why (recorded on the approval card and receipt)')
    .option('--json', 'print the quox.browser/v1 envelope')
    .action(act('run start', (url, intent, options) => runStart(io, { url, intent: intent.join(' '), reason: options.reason }), humanStart));

  r.command('list')
    .description('This org\'s browser runs')
    .option('--status <status>', `only runs in this status (${STATUSES.join(', ')})`)
    .option('--json', 'print the quox.browser/v1 envelope')
    .action(act('run list', (options) => runList(io, { status: options.status }), humanList));

  r.command('show')
    .description('One run\'s status and result')
    .argument('<id>', 'the run id')
    .option('--json', 'print the quox.browser/v1 envelope')
    .action(act('run show', (id) => runShow(io, { id }), humanShow));

  r.command('wait')
    .description('Poll a run until it ends or the timeout passes (the run keeps going)')
    .argument('<id>', 'the run id')
    .option('--timeout <s>', 'stop waiting after this many seconds (default 600, max 900)')
    .option('--interval <s>', 'first poll interval in seconds; it backs off from there (default 5)')
    .option('--json', 'print the quox.browser/v1 envelope')
    .action(act('run wait', (id, options) => runWait(io, { id, timeout: options.timeout, interval: options.interval }, pollDeps), humanWait));

  r.command('cancel')
    .description('Cancel a run')
    .argument('<id>', 'the run id')
    .option('--reason <text>', 'why (recorded on the approval card and receipt)')
    .option('--json', 'print the quox.browser/v1 envelope')
    .action(act('run cancel', (id, options) => runCancel(io, { id, reason: options.reason }), humanCancel));

  return b;
}

export default registerBrowserRunCommands;
