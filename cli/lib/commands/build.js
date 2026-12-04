/**
 * Build commands — DEVSUITE-BUILD step 4 (`quox build`).
 *
 * The governed superset of the thin local `quox-build` client: dispatches a
 * PRE-REGISTERED target on a dev server through the collector's dev-build
 * control plane (oracle-signed envelope over Bastion to the host-side
 * quoxagent dev.build executor), reads live executor state, and reads the
 * durable receipts mirror. The local `quox-build` spool client and the
 * Terminal 9 daemon are untouched and keep working; this group is how any
 * authenticated session drives builds on ANY registered dev server.
 *
 * `quox build <target> --host <hostId>` dispatches. Named subcommands
 * (status/targets/history/latest) win over a target of the same name — a
 * target literally called "status" must be dispatched via
 * `quox build dispatch status --host …`.
 */

import { formatDetail, formatOutput, printSuccess, printWarning } from '../core/output.js';
import { resolveEndpoint } from '../api/endpoints.js';

export function registerBuildCommands(program, ctx) {
  const { client, auth } = ctx;

  const build = program
    .command('build')
    .description('QuoxBuild: dispatch and inspect governed builds on dev servers');

  // Commander (non-positional mode) lets the PARENT consume an option it
  // declares even when the token appears after a subcommand name, so the
  // bare-target sugar's group-level --host/--stream/--phase/--msg would
  // otherwise swallow the flags out from under every verb (found live on
  // the first proof drive). Every verb therefore falls back to the group's
  // own parsed opts.
  const groupOpt = (options, key) => options[key] ?? build.opts()[key];

  // An org with exactly one dev server needs no --host: use it and say so. With several, name them;
  // with none, say so (proof cases code/reach-build-status / -targets exited 1 on a one-server org).
  async function resolveHost(options) {
    const given = groupOpt(options, 'host');
    if (given) return given;
    const listEp = resolveEndpoint('v1.dev.servers.list');
    const list = await client.get(listEp.path, { service: listEp.service });
    const ids = (Array.isArray(list?.servers) ? list.servers : []).map((s) => s.host_id).filter(Boolean);
    if (ids.length === 1) {
      printWarning(`No --host given; using the only dev server: ${ids[0]}`);
      return ids[0];
    }
    if (ids.length === 0) throw new Error('No dev server is registered for this org (register one with `quox dev enable <hostId>`).');
    throw new Error(`--host <hostId> is required: this org has ${ids.length} dev servers (${ids.join(', ')}).`);
  }

  async function dispatch(target, options) {
    auth.requireAuth();
    options = {
      host: await resolveHost(options),
      stream: groupOpt(options, 'stream'),
      phase: groupOpt(options, 'phase'),
      msg: groupOpt(options, 'msg'),
    };
    if (!options.host) {
      throw new Error('--host <hostId> is required (the dev server that runs the build)');
    }
    const body = { target };
    const stream = options.stream || process.env.QUOX_STREAM;
    const phase = options.phase || process.env.QUOX_PHASE;
    if (stream) body.stream = stream;
    if (phase) body.phase = phase;
    if (options.msg) body.msg = options.msg;

    const endpoint = resolveEndpoint('v1.dev.build.dispatch', { hostId: options.host });
    const data = await client.post(endpoint.path, { service: endpoint.service, body });
    formatDetail(data, { format: program.opts().output, title: `Build dispatched on ${options.host}` });
    if (data && data.dispatched) {
      printSuccess(`${(data.targets || [target]).join(', ')} queued on ${options.host} (coalesces within the queue window).`);
      printWarning('Queued is not built: check `quox build status --host ' + options.host + '` and the receipt before claiming green.');
    }
  }

  build
    .command('dispatch')
    .description('Queue a build of a pre-registered target on a dev server')
    .argument('<target>', 'pre-registered target name on that host')
    .option('--host <hostId>', 'dev server host_id')
    .option('--stream <code>', 'roadmap stream code for the receipt (default: $QUOX_STREAM)')
    .option('--phase <phase>', 'stream phase for the receipt (default: $QUOX_PHASE)')
    .option('--msg <text>', 'what changed')
    .action(dispatch);

  build
    .command('status')
    .description('Live executor state on a dev server: readiness, prereqs, building-now, last outcomes')
    .option('--host <hostId>', 'dev server host_id')
    .action(async (options) => {
      auth.requireAuth();
      const host = await resolveHost(options);
      const endpoint = resolveEndpoint('v1.dev.build.status', { hostId: host });
      const data = await client.get(endpoint.path, { service: endpoint.service });
      formatDetail(data, { format: program.opts().output, title: `Build status: ${host}` });
    });

  build
    .command('targets')
    .description("List a dev server's pre-registered build targets")
    .option('--host <hostId>', 'dev server host_id')
    .action(async (options) => {
      auth.requireAuth();
      const host = await resolveHost(options);
      const endpoint = resolveEndpoint('v1.dev.build.targets', { hostId: host });
      const data = await client.get(endpoint.path, { service: endpoint.service });
      formatOutput(data.targets || [], {
        format: program.opts().output,
        columns: ['name', 'description', 'steps', 'verify_count'],
        emptyMessage: 'No pre-registered targets on this host.',
      });
    });

  build
    .command('history')
    .description('Durable build receipts (the witnessed mirror), newest first')
    .option('--host <hostname>', 'filter to one host (receipt hostname)')
    .option('--target <name>', 'filter to one target')
    .option('--result <r>', 'filter by result (ok, FAIL, UNVERIFIED, INTERRUPTED)')
    .option('--limit <n>', 'max rows (default 20)', (v) => parseInt(v, 10), 20)
    .action(async (options) => {
      auth.requireAuth();
      const endpoint = resolveEndpoint('v1.build.receipts.list');
      const params = new URLSearchParams();
      const host = groupOpt(options, 'host');
      if (host) params.set('host', host);
      if (options.target) params.set('target', options.target);
      if (options.result) params.set('result', options.result);
      params.set('limit', String(options.limit));
      const data = await client.get(`${endpoint.path}?${params}`, { service: endpoint.service });
      formatOutput(data.receipts || [], {
        format: program.opts().output,
        columns: ['created_at', 'result', 'target', 'host', 'terminal', 'stream', 'phase', 'duration_seconds'],
        emptyMessage: 'No build receipts recorded yet.',
      });
    });

  build
    .command('latest')
    .description('Latest receipt per target (the build-status board)')
    .action(async () => {
      auth.requireAuth();
      const endpoint = resolveEndpoint('v1.build.status.list');
      const data = await client.get(endpoint.path, { service: endpoint.service });
      formatOutput(data.targets || [], {
        format: program.opts().output,
        columns: ['target', 'result', 'host', 'created_at', 'duration_seconds'],
        emptyMessage: 'No build receipts recorded yet.',
      });
    });

  // DEVSUITE-TERMINAL P12: the LIVE local build daemon queue (what is building now, for how long, what is
  // queued), read by the collector from the daemon's status mirror. Operator org admin/owner only.
  build
    .command('queue')
    .description('Live local build queue: what is building now, for how long, and what is queued')
    .option('--json', 'print the raw JSON')
    .action(async (options) => {
      auth.requireAuth();
      const endpoint = resolveEndpoint('v1.build.queue.live');
      const data = await client.get(endpoint.path, { service: endpoint.service });
      if (options.json || program.opts().output === 'json') {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      printBuildQueue(data);
    });

  // Bare `quox build <target> --host …` sugar: dispatch without typing the
  // verb, matching the muscle memory of the local quox-build client.
  build
    .argument('[target]', 'pre-registered target name (shorthand for `quox build dispatch <target>`)')
    .option('--host <hostId>', 'dev server host_id')
    .option('--stream <code>', 'roadmap stream code (default: $QUOX_STREAM)')
    .option('--phase <phase>', 'stream phase (default: $QUOX_PHASE)')
    .option('--msg <text>', 'what changed')
    .action(async (target, options) => {
      if (!target) {
        build.help();
        return;
      }
      await dispatch(target, options);
    });
}

function fmtElapsed(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return '?';
  const s = Math.max(0, Math.floor(Number(sec)));
  const m = Math.floor(s / 60);
  if (m === 0) return `${s}s`;
  const h = Math.floor(m / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}h ${String(m % 60).padStart(2, '0')}m` : `${m}m ${ss}s`;
}

function badge(stream, phase) {
  if (!stream && !phase) return '';
  return ` [${stream || ''}${phase ? `/${phase}` : ''}]`;
}

/** Human view of GET /api/v1/build-queue/live. Never presents a non-reporting or stale daemon as live. */
export function printBuildQueue(data) {
  const out = (line = '') => console.log(line);
  if (!data || data.reporting !== true) {
    out(`Build queue: ${data && data.state ? data.state.replace(/_/g, ' ') : 'unknown'}`);
    out(data && data.message ? data.message : 'The build daemon is not reporting.');
    return;
  }
  const head = data.host ? `Build queue on ${data.host}` : 'Build queue';
  out(`${head}${data.stale ? '  STALE' : ''}`);
  if (data.stale || data.message) out(data.message || `Last heartbeat ${data.heartbeat_age_seconds ?? '?'}s ago.`);
  const c = data.current;
  if (data.state === 'building' && c) {
    out(`Building  ${c.target}  for ${fmtElapsed(c.elapsed_seconds)}  from ${(c.terminals || []).join(' ') || 'anon'}${badge(c.stream, c.phase)}`);
    if (c.msg) out(`          "${c.msg}"`);
  } else if (data.state === 'idle') {
    out(`Idle${data.last_outcome ? ` (last run: ${data.last_outcome})` : ''}`);
  } else {
    out(`State: ${data.state}`);
  }
  if (Array.isArray(data.in_batch) && data.in_batch.length) out(`Next in this run  ${data.in_batch.join(', ')}`);
  const q = Array.isArray(data.queue) ? data.queue : [];
  if (q.length === 0) {
    out('Nothing queued.');
  } else {
    out(`Queued (${q.length})`);
    for (const r of q) {
      const parts = [`  ${r.target}`, `from ${r.terminal || 'anon'}${badge(r.stream, r.phase)}`];
      if (r.not_before) parts.push(`not before ${r.not_before}`);
      if (r.msg) parts.push(`"${r.msg}"`);
      out(parts.join('  '));
    }
  }
  const recent = Array.isArray(data.recent) ? data.recent : [];
  if (recent.length) {
    out('Recent');
    for (const r of recent.slice(0, 5)) {
      if (!r.target) { out(`  ${r.line || ''}`); continue; }
      out(`  ${r.time || ''}  ${r.result}  ${r.target}${r.duration_seconds != null ? `  ${r.duration_seconds}s` : ''}`);
    }
  }
}
