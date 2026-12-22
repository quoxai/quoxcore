/**
 * quox collector status | jobs : what the collector is doing right now (COLLECTOR-RES P0c).
 *
 *   quox collector status [--json]             boot state (booting, catching_up, serving, degraded), loop lag
 *                                              p50/p99/max over 1/5/60 min, blocks over 1 s in the last hour,
 *                                              in-flight and parked long-poll requests, boot started/listening/serving
 *                                              and time to serving, the running job, catch-up pending
 *   quox collector jobs [--limit N] [--json]   the running job, the last N job runs (duration, outcome), and the
 *                                              failing, backing-off and retired jobs
 *
 *   quox collector read-model [--json]        COLLECTOR-RES P3b/P3c: the conversation read model, READ only: the mode
 *                                              and backfill progress (operator: every org and the drain backlog; org
 *                                              admin: its own org). One GET, nothing changes.
 *   quox collector read-model set <off|shadow|on>
 *                                              WRITE: sets the mode (operator only, persisted in collector-runtime.db,
 *                                              POST /api/v1/collector/read-model, witnessed by one AEE envelope)
 *   quox collector read-model parity [--json]  READ: recent parity results (old vs summary SQL per sampled ready org)
 *                                              plus one corr-sample line per org (corrs recomputed from envelopes:
 *                                              checks, mismatches, skipped; a big org is marked, its page scans skipped)
 *   quox collector read-model parity run       WRITE: runs one parity pass now (operator only, POST .../parity). A
 *                                              pass still running after 8 s answers 202 { pending, run_id }: the CLI
 *                                              prints that and polls `read-model parity` every 5 s for up to 10 min,
 *                                              printing this run's results when done (or that it is still running,
 *                                              exit 0). A 409 parity_running names the running run id, exit 1
 *   quox collector read-model triggers [--json]
 *                                              COLLECTOR-RES P3d, READ: whether the summary's delta triggers exist
 *                                              (on, off or partial; GET /api/v1/collector/read-model/triggers)
 *   quox collector read-model triggers off|on  WRITE, break-glass (operator only, POST .../triggers, witnessed by one
 *                                              AEE envelope): off drops the triggers (envelope writes keep working,
 *                                              every org goes stale and reads use the old path); on recreates them from
 *                                              the migration 084 SQL and rebuilds every org (new epoch, generation + 1)
 *   The reads and the writes are separate leaves so the leaf policy can run a read directly and hold only a write.
 *
 * Backend: GET /api/v1/collector/runtime (services/collector/lib/jobs/runtimeRoute.js). The view is decided
 * server-side: the instance operator sees everything; an org admin sees the global loop numbers, boot state and only
 * its own org's job runs; a member gets 403. A non-2xx answer is reported as an error with its status, never parsed
 * as data. Exit code 1 on a failed read, 2 when the collector reports degraded (text mode; --json exits 0 on a good read).
 */

import { resolveEndpoint } from '../api/endpoints.js';
import { formatOutput } from '../core/output.js';
import { announce, announceFailure } from '../core/announce.js';

const iso = (ms) => (ms == null ? '-' : new Date(ms).toISOString());
const secs = (ms) => (ms == null ? '-' : `${(ms / 1000).toFixed(1)} s`);
const msv = (v) => (v == null ? '-' : `${v} ms`);

const STATE_STATUS = { serving: 'ok', catching_up: 'busy', booting: 'busy', degraded: 'warn' };

function failMessage(verb, ep, err) {
  const status = err && (err.status ?? err.statusCode);
  const body = err && (err.body || err.data);
  const detail = (body && (body.error || body.message)) || (err && err.message) || String(err);
  return `quox collector ${verb}: ${ep.method} ${ep.path} failed${status ? ` with HTTP ${status}` : ''}: ${detail}`;
}

function jobLabel(j) {
  if (!j) return 'none';
  if (j.other_org) return `a job for another organisation (${j.age_ms ?? '?'} ms)`;
  return `${j.name}${j.org ? ` org=${j.org}` : ''} (${j.age_ms ?? '?'} ms)`;
}

export function formatStatus(rt) {
  const lines = [];
  const b = rt.boot || {};
  const loop = rt.loop || {};
  const w = loop.windows || {};
  const blocks = rt.blocks || {};
  const req = rt.requests || {};
  const cu = rt.catchup || {};
  lines.push(`state      ${rt.state}${rt.view ? `  (view: ${rt.view === 'org_admin' ? `org admin, ${rt.org_id}` : rt.view})` : ''}`);
  // COLLECTOR-RES P1a: which process answered; api arms no background jobs, worker runs them, all is one process.
  if (rt.role) lines.push(`role       ${rt.role}${rt.role === 'api' ? ' (requests only, background jobs run in the worker)' : rt.role === 'worker' ? ' (background jobs)' : ' (one process: requests and jobs)'}`);
  if (rt.state === 'degraded') {
    const why = Array.isArray(rt.degraded_reasons) ? rt.degraded_reasons.filter(Boolean) : [];
    const noWhy = rt.view === 'org_admin' ? 'the reason is for the instance operator (ask them to run quox collector status)' : 'this server gave no reason (older collector)';
    lines.push(`why        ${why.length ? why.join(' · ') : noWhy}`);
  }
  for (const k of ['1m', '5m', '60m']) {
    const x = w[k];
    if (!x) continue;
    lines.push(`loop ${k.padEnd(4)}  p50 ${msv(x.p50_ms)} · p99 ${msv(x.p99_ms)} · max ${msv(x.max_ms)}  (${x.samples ?? 0} samples)`);
  }
  if (!w['1m']) lines.push(`loop 1m    p50 ${msv(loop.p50_ms)} · p99 ${msv(loop.p99_ms)} · max ${msv(loop.max_ms)}`);
  lines.push(`blocks     ${blocks.last_hour ?? '-'} over 1 s in the last hour · ${blocks.total_since_boot ?? '-'} since boot`);
  lines.push(`requests   ${req.in_flight ?? '-'} in flight · ${req.waiting_long_poll ?? '-'} parked long-polls`);
  const plus = (at) => (at != null && b.started_at != null ? ` (+${secs(at - b.started_at)})` : '');
  lines.push(`boot       started ${iso(b.started_at)} · listening ${iso(b.listening_at)}${plus(b.listening_at)} · serving ${iso(b.serving_at)}${plus(b.serving_at)}`);
  lines.push(`           time to serving ${b.time_to_serving_ms == null ? 'not reached yet' : secs(b.time_to_serving_ms)} · catch-up drained ${b.time_to_caught_up_ms == null ? 'not yet' : `after ${secs(b.time_to_caught_up_ms)}`}`);
  lines.push(`running    ${jobLabel(rt.running_job)}`);
  lines.push(`catch-up   ${cu.pending ?? 0} pending${cu.running ? ` · running ${cu.running}` : ''}${Array.isArray(cu.retired) && cu.retired.length ? ` · RETIRED ${cu.retired.join(', ')}` : ''}`);
  // COLLECTOR-RES 2026-12-01: feed-ingest's gate counters (operator view only). Ticks skipped while the event loop was
  // degraded or the feed paused, the current streak, and forced runs (the starvation ceiling let a tick through).
  const fs = rt.feed_scheduler;
  if (fs) {
    lines.push(`feed       ${fs.gated_skips ?? 0} gated skip(s)${fs.consecutive_gated_skips ? ` · ${fs.consecutive_gated_skips} in a row` : ''}${fs.last_skip ? ` · last ${fs.last_skip} ${iso(fs.last_skip_at)}` : ''}${fs.forced_runs ? ` · ${fs.forced_runs} forced run(s), last ${iso(fs.last_forced_at)}` : ''}${fs.recheck_pending ? ' · re-check pending' : ''}`);
  }
  // COLLECTOR-RES 2026-12-11: where collector-runtime.db's WAL checkpoint runs (operator view only). 'worker' = off the
  // event loop on the checkpoint thread; 'auto' = SQLite's default inside the main connection's commits (before the
  // worker's first report, or after it retired, whose reason is shown).
  const rs = rt.runtime_store;
  if (rs) {
    const last = rs.last ? ` · last ${iso(rs.last.at)} ${rs.last.checkpointed ?? 0}/${rs.last.log ?? 0} WAL frames${rs.last.busy ? ' (busy)' : ''}` : ' · no checkpoint reported yet';
    lines.push(`store      WAL checkpoint ${rs.mode === 'worker' ? 'off-thread (worker)' : `on the main connection (auto)`}${rs.mode === 'worker' || !rs.retired ? last : ''}${rs.failures ? ` · ${rs.failures} failure(s)` : ''}${rs.incomplete ? ` · ${rs.incomplete} incomplete in a row (WAL frames left behind: a reader pinned the WAL)` : ''}${rs.retired ? ` · worker RETIRED: ${rs.retired}` : ''}`);
  }
  return lines;
}

export function formatJobs(rt) {
  const lines = [];
  const cu = rt.catchup || {};
  lines.push(`running job: ${jobLabel(rt.running_job)}`);
  lines.push(`catch-up: ${cu.pending ?? 0} pending${cu.running ? `, running ${cu.running}` : ''}${Array.isArray(cu.retired) && cu.retired.length ? `, retired ${cu.retired.join(', ')}` : ''}`);
  if (rt.jobs) {
    const f = rt.jobs.failing || [];
    const bo = rt.jobs.backing_off || [];
    const re = rt.jobs.retired || [];
    lines.push(`failing: ${f.length ? f.map((j) => `${j.name} (${j.consecutive_failures} in a row: ${j.last_error || 'no error text'})`).join('; ') : 'none'}`);
    lines.push(`backing off: ${bo.length ? bo.map((j) => `${j.name} until ${iso(j.next_allowed_at)}`).join('; ') : 'none'}`);
    lines.push(`retired: ${re.length ? re.map((j) => j.name).join(', ') : 'none'}`);
  } else {
    lines.push('failing, backing-off and retired job lists are for the instance operator; runs below are your organisation\'s only');
  }
  return lines;
}

const READ_MODEL_MODES = ['off', 'shadow', 'on'];

// rows_done/rows_estimate (COLLECTOR-RES P3d). The estimate is a one-off count, so done can pass it: capped at 100%.
function progress(o) {
  const done = o.rows_done ?? 0;
  if (o.rows_estimate == null) return `${done} rows (no estimate yet)`;
  const pct = o.rows_estimate > 0 ? Math.min(100, Math.floor((done / o.rows_estimate) * 100)) : 100;
  return `${done}/${o.rows_estimate} rows (${pct}%)`;
}

export function formatReadModel(rt) {
  const rm = rt.read_model;
  if (!rm) return ['read model: not reported by this collector'];
  const lines = [`read model mode: ${rm.mode ?? '-'}`];
  if (rm.drain) {
    const d = rm.drain;
    lines.push(`drain: backlog ${d.backlog ?? '-'} · oldest ${d.oldest_delta_age_ms == null ? '-' : secs(d.oldest_delta_age_ms)} · last fold ${iso(d.last_fold_at)}${d.retired ? ' · RETIRED' : ''}${d.consecutive_failures ? ` · ${d.consecutive_failures} failures in a row` : ''}`);
  }
  if (Array.isArray(rm.orgs)) {
    const by = {};
    for (const o of rm.orgs) by[o.state] = (by[o.state] || 0) + 1;
    lines.push(`orgs: ${Object.entries(by).map(([k, v]) => `${v} ${k}`).join(' · ') || 'none'}`);
    // COLLECTOR-RES P3d: per-org progress, rows_done/rows_estimate (the '*' row is org discovery, not an org).
    for (const o of rm.orgs) if (o.org_id !== '*') lines.push(`org ${o.org_id}: ${o.state} · ${progress(o)}`);
  }
  if ('org' in rm) {
    lines.push(rm.org ? `your org: ${rm.org.state} · ${rm.org.rows_done ?? 0} rows backfilled${rm.org.rows_estimate != null ? ` · ${progress(rm.org)}` : ''}${rm.org.ready_at ? ` · ready ${rm.org.ready_at}` : ''}` : 'your org: not discovered yet');
  }
  return lines;
}

export function registerCollectorCommands(program, ctx) {
  const { client, auth } = ctx;
  // COLLECTOR-RES P3: the async parity run poll (injectable for tests).
  const parityPoll = { intervalMs: 5000, maxMs: 600000, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), ...(ctx.parityPoll || {}) };
  const wantsJson = (opts) => Boolean(opts.json || program.opts().json || program.opts().output === 'json');

  async function read(verb, query) {
    auth.requireAuth();
    const ep = resolveEndpoint('collector.runtime');
    let data;
    try {
      data = await client.get(ep.path, { service: ep.service, ...(query ? { query } : {}) });
    } catch (err) {
      announceFailure('quox', `collector ${verb}`, err);
      console.error(failMessage(verb, ep, err));
      process.exitCode = 1;
      return null;
    }
    if (!data || data.success === false || typeof data.state !== 'string') {
      const why = (data && (data.error || data.error_code)) || 'no state in the response';
      console.error(`quox collector ${verb}: ${ep.method} ${ep.path} returned an error body: ${why}`);
      announce('quox', `collector ${verb}`, { result: 'error body', status: 'fail' });
      process.exitCode = 1;
      return null;
    }
    return data;
  }

  const collector = program
    .command('collector')
    .description('Collector runtime: boot state, loop lag and blocks (status), background jobs (jobs), conversation read model (read-model)');

  collector
    .command('status')
    .description('Boot state, loop lag p50/p99/max, blocks over 1 s, in-flight and parked requests, time to serving, catch-up')
    .option('--json', 'print the runtime read as JSON')
    .addHelpText('after', '\nExit codes:\n  0  serving, booting or catching up\n  1  the runtime read failed (no access, unreachable or an error body)\n  2  degraded (text mode; --json exits 0 on a successful read, the state is in the body)\n\nExample:  quox collector status')
    .action(async (opts) => {
      const rt = await read('status');
      if (!rt) return;
      if (wantsJson(opts)) {
        console.log(JSON.stringify(rt, null, 2));
      } else {
        for (const l of formatStatus(rt)) console.log(l);
        const p99 = rt.loop && rt.loop.p99_ms != null ? ` · p99 ${rt.loop.p99_ms}ms` : '';
        announce('quox', 'collector status', { result: `${rt.state}${p99}`, status: STATE_STATUS[rt.state] || 'warn' });
      }
      // Exit 2 on degraded is for people and probes reading the text. A --json read is data: the state is in the
      // body and a non-zero exit would fail scripted readers (set -e, the proof engine's truth step) on a good read.
      if (rt.state === 'degraded' && !wantsJson(opts)) process.exitCode = 2;
    });

  collector
    .command('jobs')
    .description('Running job, last N job runs with duration and outcome, failing, backing-off and retired jobs')
    .option('--limit <n>', 'how many recent runs (default 50, max 200)')
    .option('--json', 'print the runtime read as JSON')
    .addHelpText('after', '\nExample:  quox collector jobs --limit 20')
    .action(async (opts) => {
      const rt = await read('jobs', opts.limit ? { limit: opts.limit } : undefined);
      if (!rt) return;
      if (wantsJson(opts)) {
        console.log(JSON.stringify({ running_job: rt.running_job, catchup: rt.catchup, jobs: rt.jobs, runs: rt.runs, view: rt.view }, null, 2));
        return;
      }
      for (const l of formatJobs(rt)) console.log(l);
      const runs = Array.isArray(rt.runs) ? rt.runs : [];
      formatOutput({
        columns: ['started_at', 'name', 'org_id', 'cls', 'ms', 'outcome', 'error'],
        headers: ['Started', 'Job', 'Org', 'Class', 'ms', 'Outcome', 'Error'],
        rows: runs.map((r) => ({ ...r, started_at: iso(r.started_at), org_id: r.org_id || '-', cls: r.cls || '-', error: r.error || '' })),
      }, { format: 'table', emptyMessage: 'No job runs recorded yet.' });
      const failed = runs.filter((r) => r.outcome === 'failed').length;
      announce('quox', 'collector jobs', { result: `${runs.length} runs · ${failed} failed`, status: failed ? 'warn' : 'ok' });
    });


  // COLLECTOR-RES P3c: the reads only GET (client.get) and the writes POST from their own handlers, so the static
  // method scan (cli/scripts/export-leaf-methods.mjs) sees exactly which leaf changes state.
  async function getOnly(verb, name) {
    auth.requireAuth();
    const ep = resolveEndpoint(name);
    try {
      return await client.get(ep.path, { service: ep.service });
    } catch (err) {
      announceFailure('quox', `collector ${verb}`, err);
      console.error(failMessage(verb, ep, err));
      process.exitCode = 1;
      return null;
    }
  }
  // `call` is the handler's own client.post, so the method scan attributes the POST to the write leaf that issues it.
  async function postNow(verb, ep, call) {
    auth.requireAuth();
    try {
      return await call();
    } catch (err) {
      announceFailure('quox', `collector ${verb}`, err);
      console.error(failMessage(verb, ep, err));
      process.exitCode = 1;
      return null;
    }
  }
  function printParity(verb, data, opts) {
    if (data.success === false || !Array.isArray(data.results)) {
      console.error(`quox collector ${verb}: returned an error body: ${(data && (data.error || data.error_code)) || 'no results in the response'}`);
      announce('quox', `collector ${verb}`, { result: 'error body', status: 'fail' });
      process.exitCode = 1;
      return;
    }
    if (wantsJson(opts)) { console.log(JSON.stringify(data, null, 2)); return; }
    formatOutput({
      columns: ['at', 'org_id', 'checks', 'mismatches', 'mismatch_corrs', 'legacy_divergence', 'action', 'error'],
      headers: ['At', 'Org', 'Checks', 'Mismatches', 'Corrs', 'Legacy div.', 'Action', 'Error'],
      rows: data.results.map((r) => ({ ...r, at: iso(r.at), mismatch_corrs: (r.mismatch_corrs || []).join(' '), legacy_divergence: r.legacy_divergence ?? '-', action: r.action || '', error: r.error || '' })),
    }, { format: 'table', emptyMessage: 'No parity results recorded yet.' });
    // COLLECTOR-RES P3: the corr-sample family per org (corrs recomputed from envelopes); a big org skips the page scans.
    for (const r of data.results) {
      const c = (Array.isArray(r.families) ? r.families : []).find((f) => f && f.family === 'corr-sample');
      if (!c) continue;
      const big = c.big_org === true || (r.families || []).some((f) => f && f.big_org === true);
      console.log(`corr-sample ${r.org_id}: ${c.checks} checks · ${c.mismatches} mismatches · ${c.skipped ?? 0} skipped`
        + (big ? ' · big org: whole-page parity not attempted' : '') + (c.error ? ` · error: ${c.error}` : ''));
    }
    const bad = data.results.filter((r) => r.mismatches > 0 || r.error).length;
    announce('quox', `collector ${verb}`, { result: `${data.results.length} orgs · ${bad} with mismatches or errors`, status: bad ? 'warn' : 'ok' });
    if (bad) process.exitCode = 2;
  }

  const readModel = collector
    .command('read-model')
    .description('Conversation read model: show the mode and backfill progress (read); change it with `read-model set`')
    .argument('[mode]', 'not accepted here: a mode is set with `quox collector read-model set <mode>`')
    .option('--json', 'print the answer as JSON')
    .addHelpText('after', '\nExamples:\n  quox collector read-model\n  quox collector read-model set on\n  quox collector read-model parity\n  quox collector read-model parity run')
    .action(async (mode, opts) => {
      if (mode !== undefined) {
        console.error(`quox collector read-model: this only reads; to change the mode run: quox collector read-model set ${mode}`);
        process.exitCode = 1;
        return;
      }
      const rt = await read('read-model');
      if (!rt) return;
      if (wantsJson(opts)) { console.log(JSON.stringify({ view: rt.view, read_model: rt.read_model ?? null }, null, 2)); return; }
      for (const l of formatReadModel(rt)) console.log(l);
      announce('quox', 'collector read-model', { result: `mode ${rt.read_model?.mode ?? 'unknown'}`, status: rt.read_model ? 'ok' : 'warn' });
    });

  readModel
    .command('set <mode>')
    .description('Set the conversation read model mode off|shadow|on (instance operator only; witnessed)')
    .option('--json', 'print the answer as JSON')
    .addHelpText('after', '\nModes: off reads the old statements and PAUSES the summary backfill (each tick skips as paused);\n  shadow and on let it run.\n\nExample:  quox collector read-model set on')
    .action(async (mode, opts) => {
      const verb = 'read-model set';
      if (!READ_MODEL_MODES.includes(mode)) {
        console.error(`quox collector ${verb}: unknown mode '${mode}'; use one of ${READ_MODEL_MODES.join(', ')}`);
        process.exitCode = 1;
        return;
      }
      const ep = resolveEndpoint('collector.readModel');
      const data = await postNow(verb, ep, () => client.post(ep.path, { service: ep.service, body: { mode } }));
      if (!data) return;
      if (data.success === false || data.mode !== mode) {
        console.error(`quox collector ${verb}: returned an error body: ${(data && (data.error || data.error_code)) || 'the mode was not confirmed'}`);
        announce('quox', `collector ${verb}`, { result: 'error body', status: 'fail' });
        process.exitCode = 1;
        return;
      }
      const unwitnessed = data.changed !== false && data.witnessed === false;
      if (unwitnessed) {
        console.error(`quox collector ${verb}: the mode changed but the change was NOT witnessed: ${data.witness_error || 'unknown reason'}`);
        process.exitCode = 2;
      }
      if (wantsJson(opts)) { console.log(JSON.stringify(data, null, 2)); return; }
      if (data.changed === false) {
        console.log(`read model mode: already ${data.mode}, nothing changed`);
        announce('quox', `collector ${verb}`, { result: `mode ${data.mode} · no change`, status: 'ok' });
        return;
      }
      console.log(`read model mode: ${data.previous ?? '-'} -> ${data.mode}`);
      if (data.witnessed === true) console.log(`witnessed: ${data.envelope_id ?? '-'}`);
      announce('quox', `collector ${verb}`, { result: `mode ${data.mode}${unwitnessed ? ' · not witnessed' : ''}`, status: unwitnessed ? 'warn' : 'ok' });
    });

  const parity = readModel
    .command('parity')
    .description('Recent read model parity results, old vs summary SQL per sampled ready org (read); run one pass with `parity run`')
    .option('--json', 'print the answer as JSON')
    .addHelpText('after', '\nExamples:\n  quox collector read-model parity\n  quox collector read-model parity run')
    .action(async (opts) => {
      const verb = 'read-model parity';
      const data = await getOnly(verb, 'collector.readModelParity');
      if (!data) return;
      printParity(verb, data, opts);
    });

  // COLLECTOR-RES P3d: the delta triggers break-glass. `triggers` only GETs; `triggers off` and `triggers on` each POST
  // from their own handler, so the method scan classes the read and the two writes apart.
  function printTriggersChange(verb, state, data, opts) {
    if (!data) return;
    if (data.success === false || data.state !== state) {
      console.error(`quox collector ${verb}: returned an error body: ${(data && (data.error || data.error_code)) || 'the change was not confirmed'}`);
      announce('quox', `collector ${verb}`, { result: 'error body', status: 'fail' });
      process.exitCode = 1;
      return;
    }
    const unwitnessed = data.changed !== false && data.witnessed === false;
    if (unwitnessed) {
      console.error(`quox collector ${verb}: the triggers changed but the change was NOT witnessed: ${data.witness_error || 'unknown reason'}`);
      process.exitCode = 2;
    }
    if (wantsJson(opts)) { console.log(JSON.stringify(data, null, 2)); return; }
    if (data.changed === false) {
      console.log(`read model delta triggers: already ${data.state}, nothing changed`);
      announce('quox', `collector ${verb}`, { result: `${data.state} · no change`, status: 'ok' });
      return;
    }
    console.log(`read model delta triggers: ${data.previous ?? '-'} -> ${data.state}`);
    console.log(state === 'off'
      ? 'every org is stale; reads use the old path until `triggers on`'
      : 'every org is building again from the table (new epoch, generation + 1)');
    if (data.witnessed === true) console.log(`witnessed: ${data.envelope_id ?? '-'}`);
    announce('quox', `collector ${verb}`, { result: `${data.state}${unwitnessed ? ' · not witnessed' : ''}`, status: unwitnessed ? 'warn' : 'ok' });
  }

  // COLLECTOR-RES 2026-12-01: why does one conversation's read-model row differ from its envelopes (or not exist)?
  readModel
    .command('corr <corr>')
    .description('One conversation (corr) in the read model against its envelopes: summary row, pending delta, dirty row, recomputed count (read)')
    .option('--org <id>', 'instance operator only: the organisation that owns the corr (an org admin reads their own org)')
    .option('--json', 'print the answer as JSON')
    .addHelpText('after', '\nExamples:\n  quox collector read-model corr CONV_01ABC\n  quox collector read-model corr QXC_afde6bbb --org 01M6F8M1GYJMT386EC2DQPJAHF')
    .action(async (corr, opts) => {
      const verb = 'read-model corr';
      auth.requireAuth();
      const ep = resolveEndpoint('collector.readModelCorr', { corr, org: opts.org });
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service });
      } catch (err) {
        announceFailure('quox', `collector ${verb}`, err);
        console.error(failMessage(verb, ep, err));
        process.exitCode = 1;
        return;
      }
      if (!data || data.success === false || typeof data.verdict !== 'string') {
        console.error(`quox collector ${verb}: returned an error body: ${(data && (data.error || data.error_code)) || 'no verdict in the response'}`);
        announce('quox', `collector ${verb}`, { result: 'error body', status: 'fail' });
        process.exitCode = 1;
        return;
      }
      if (wantsJson(opts)) { console.log(JSON.stringify(data, null, 2)); return; }
      const s = data.summary; const r = data.recompute;
      console.log(`corr ${data.corr} in org ${data.org_id}: ${data.verdict}`);
      console.log(`  envelopes  ${r ? `${r.count} rows, ${r.first_ts || '-'} to ${r.last_ts || '-'}, ${r.error_count || 0} errors` : 'none'}`);
      console.log(`  summary    ${s ? `${s.count} rows, ${s.first_ts} to ${s.last_ts}, ${s.error_count || 0} errors, family ${s.family}` : 'no row'}`);
      console.log(`  pending    ${data.pending.length} delta row(s)${data.dirty ? ` · dirty (${data.dirty.reason || 'no reason'})` : ''}`);
      if (data.backfill) console.log(`  backfill   ${data.backfill.state} · generation ${data.backfill.generation} · epoch rowid ${data.backfill.epoch_rowid}${data.rowids ? ` · corr rowids ${data.rowids.lo} to ${data.rowids.hi}${data.rows_above_epoch === false ? ' (at or below the epoch: counted by the backfill, not the drain)' : ''}` : ''}`);
      const words = { match: 'the read model agrees with the envelopes', pending: 'a delta or repair is still in flight for it', missing: 'envelopes exist but the read model has no row and nothing pending: the fold dropped it', orphan: 'the read model has a row but no envelopes remain', stale: 'both exist and differ with nothing pending', absent: 'neither the envelopes nor the read model know this corr in this org' };
      console.log(`  ${words[data.verdict] || data.verdict}`);
      if (data.verdict === 'match' || data.verdict === 'absent') process.exitCode = 0; else process.exitCode = 2;
      announce('quox', `collector ${verb}`, { result: data.verdict, status: data.verdict === 'match' ? 'ok' : 'warn' });
    });

  const triggers = readModel
    .command('triggers')
    .description('Whether the read model delta triggers exist on envelopes (read); break-glass change with `triggers off` or `triggers on`')
    .option('--json', 'print the answer as JSON')
    .addHelpText('after', '\nExamples:\n  quox collector read-model triggers\n  quox collector read-model triggers off\n  quox collector read-model triggers on')
    .action(async (opts) => {
      const verb = 'read-model triggers';
      const data = await getOnly(verb, 'collector.readModelTriggers');
      if (!data) return;
      if (data.success === false || typeof data.state !== 'string') {
        console.error(`quox collector ${verb}: returned an error body: ${(data && (data.error || data.error_code)) || 'no state in the response'}`);
        announce('quox', `collector ${verb}`, { result: 'error body', status: 'fail' });
        process.exitCode = 1;
        return;
      }
      if (data.state === 'partial') process.exitCode = 2;
      if (wantsJson(opts)) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(`read model delta triggers: ${data.state}`);
      if (data.state === 'partial') console.log('some delta triggers are missing: run `quox collector read-model triggers on` to recreate them and rebuild');
      announce('quox', `collector ${verb}`, { result: data.state, status: data.state === 'on' ? 'ok' : 'warn' });
    });

  triggers
    .command('off')
    .description('Break-glass: drop the read model delta triggers (instance operator only; witnessed). Every org goes stale, reads use the old path')
    .option('--json', 'print the answer as JSON')
    .addHelpText('after', '\nExample:  quox collector read-model triggers off')
    .action(async (opts) => {
      const verb = 'read-model triggers off';
      const ep = resolveEndpoint('collector.readModelTriggersSet');
      const data = await postNow(verb, ep, () => client.post(ep.path, { service: ep.service, body: { state: 'off' } }));
      printTriggersChange(verb, 'off', data, opts);
    });

  triggers
    .command('on')
    .description('Recreate the read model delta triggers from migration 084 and rebuild every org (instance operator only; witnessed)')
    .option('--json', 'print the answer as JSON')
    .addHelpText('after', '\nExample:  quox collector read-model triggers on')
    .action(async (opts) => {
      const verb = 'read-model triggers on';
      const ep = resolveEndpoint('collector.readModelTriggersSet');
      const data = await postNow(verb, ep, () => client.post(ep.path, { service: ep.service, body: { state: 'on' } }));
      printTriggersChange(verb, 'on', data, opts);
    });

  parity
    .command('run')
    .description('Run one read model parity pass now (instance operator only)')
    .option('--json', 'print the answer as JSON')
    .addHelpText('after', '\nExample:  quox collector read-model parity run')
    .action(async (opts) => {
      const verb = 'read-model parity run';
      const ep = resolveEndpoint('collector.readModelParityRun');
      let busy = null;
      const data = await postNow(verb, ep, async () => {
        try {
          return await client.post(ep.path, { service: ep.service });
        } catch (err) {
          const body = err && (err.body || err.data);
          if ((err && (err.status ?? err.statusCode)) === 409 && body && body.error === 'parity_running') { busy = body; return null; }
          throw err;
        }
      });
      if (busy) {
        console.error(`quox collector ${verb}: a parity pass is already running (run ${busy.run_id || '?'}); quox collector read-model parity shows it when done`);
        announce('quox', `collector ${verb}`, { result: `already running · run ${busy.run_id || '?'}`, status: 'warn' });
        process.exitCode = 1;
        return;
      }
      if (!data) return;
      if (data.pending !== true || !data.run_id) { printParity(verb, data, opts); return; }
      // 202: the pass runs on in the collector. Poll the read until this run is no longer running and its rows are in.
      const runId = data.run_id;
      const started = `◐ parity pass started (run ${runId}); polling`;
      if (wantsJson(opts)) console.error(started); else console.log(started);
      const tries = Math.max(1, Math.floor(parityPoll.maxMs / parityPoll.intervalMs));
      for (let i = 0; i < tries; i++) {
        await parityPoll.sleep(parityPoll.intervalMs);
        const now = await getOnly('read-model parity', 'collector.readModelParity');
        if (!now) return;
        if (now.success === false || !Array.isArray(now.results)) { printParity(verb, now, opts); return; }
        const mine = now.results.filter((r) => r.run_id === runId);
        const stillMine = now.running && now.running.run_id === runId;
        const finished = now.running === undefined ? mine.length > 0 : !stillMine;
        if (finished) { printParity(verb, { ...now, run_id: runId, results: mine }, opts); return; }
      }
      console.log('still running; quox collector read-model parity shows it when done');
      announce('quox', `collector ${verb}`, { result: `run ${runId} still running`, status: 'busy' });
    });
}
