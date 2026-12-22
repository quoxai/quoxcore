/**
 * Monitoring commands: platform health and governance incidents.
 *
 * `quox status` (lib/commands/status.js) and `quox service health`
 * (lib/commands/service.js) already cover aggregate platform health and
 * per-service reachability — this group focuses on the gap: governance
 * incidents, which had no CLI surface at all.
 *
 * Endpoints wired (services/collector/server.js):
 *   GET /api/v1/health/aggregate     — same endpoint `quox status` uses
 *   GET /governance/incidents        — list
 *   GET /governance/incidents/:id    — detail + linked AEE envelopes
 *   POST /governance/incidents/:id/transition — claim (self only) / move status, witnessed
 *                                       (quox.governance.incident.updated; lib/governanceIncidentLifecycle.js)
 *   POST /governance/incidents/:id/assign — hand it to a slot (notified there) or a registered agent, witnessed
 *                                       (same envelope, path 'assign'; createIncidentAssignHandler)
 *   (none) incidents simulate --fixture <file>: VIGIL incident correlation P1: replays a fixture of alert events
 *                                       through the alert correlator locally (lib/monitoring/alertCorrelator.cjs, a
 *                                       byte-identical copy of services/collector/lib/alertCorrelator.js); no call, nothing created
 *   POST /governance/incidents/resolve-bulk — bulk close qtrust:integrity incidents witnessed before a cut, dry run
 *                                       by default, one quox.governance.incidents.bulk_resolved envelope (lib/governanceIncidentBulkResolve.js)
 *
 * `incidents list --json` prints a bare array of incidents, the CLI-wide
 * formatOutput convention for list verbs; proof cases read it by index
 * (docs/matrix/suites/monitoring.json mon-incidents-open, mon-incident-detail),
 * so the shape stays as is. `get --json` prints the incident object.
 */

import { formatOutput, formatDetail } from '../core/output.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxError } from '../core/errors.js';
import { afterClaimLine, afterAssignLines, nextStep } from '../core/incidentFlow.js';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { createRequire } from 'node:module';

const requireCjs = createRequire(import.meta.url);

// WAZ P11 slice 1b: statuses a person can move an incident to from the CLI. The collector
// validates against INCIDENT_STATUSES and enforces the resolution rule too; this only saves a call.
export const MOVE_STATUSES = ['investigating', 'resolved', 'closed', 'false_positive'];
const NEEDS_RESOLUTION = new Set(['resolved', 'closed', 'false_positive']);
const RESOLUTION_MAX = 500;

function printTransition(verb, id, data) {
  const inc = data.incident || {};
  const t = data.transition || {};
  const w = data.witnessed || {};
  const who = inc.assigned_to ? ` · assigned to ${inc.assigned_to}` : '';
  const move = t.from && t.to ? `${t.from} -> ${t.to}` : (inc.status || '-');
  const wit = w.stored ? `witnessed${w.id ? ` (${w.id})` : ''}` : `NOT witnessed (${w.reason || 'no envelope stored'})`;
  console.log(`${w.stored ? '✔' : '⚠'} incidents ${verb} │ ${inc.id || id} · ${move}${who} │ ${wit}`);
  if (inc.resolution && NEEDS_RESOLUTION.has(inc.status)) console.log(`  resolution: ${inc.resolution}`);
  if (verb === 'claim' && inc.id) console.log(`  ${afterClaimLine(inc)}`);
}

// QUOXON incidents-tui: the name shape the collector accepts (it validates against the org roster too).
const ASSIGNEE_RE = /^(?:(?:slot|agent):)?[a-z0-9][a-z0-9_.-]{0,63}$/i;

// Module level (not a closure) so cli/scripts/export-leaf-methods.mjs sees the POST as evidence for both leaves.
async function postTransition(client, program, verb, id, body) {
  const ep = resolveEndpoint('governance.incidents.transition', { id });
  const data = await client.post(ep.path, { service: ep.service, body });
  if (!data || data.error || !data.incident) {
    throw new QuoxError(`quox monitoring incidents ${verb}: ${ep.method} ${ep.path} returned an error body: ${(data && (data.error || data.message)) || 'response had no incident'}`, 1);
  }
  if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
  printTransition(verb, id, data);
}

// VULCAN (owner 2026-11-17): bulk close of qtrust:integrity evidence_mismatch incidents. Module level so
// cli/scripts/export-leaf-methods.mjs sees the POST as the leaf's evidence.
const BULK_PREFIX = 'qtrust:integrity:';
const BULK_MAX = 300000;
async function postResolveBulk(client, program, body) {
  const ep = resolveEndpoint('governance.incidents.resolveBulk');
  const data = await client.post(ep.path, { service: ep.service, body });
  if (!data || data.error || data.success !== true) {
    throw new QuoxError(`quox monitoring incidents resolve-bulk: ${ep.method} ${ep.path} returned an error body: ${(data && (data.error || data.message)) || 'response had no success flag'}`, 1);
  }
  if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
  const sk = data.skipped || {};
  const skipped = `skipped: ${sk.witnessed_after || 0} witnessed after the cut, ${sk.no_ward_entry || 0} with no WARD entry`;
  if (data.dry_run) {
    console.log(`◐ incidents resolve-bulk │ dry run │ ${data.matched} matched of ${data.scanned ?? '?'} open · ${skipped}${data.capped ? ` · capped at ${data.max}` : ''}`);
  } else {
    const w = data.witnessed || {};
    const wit = w.stored ? `witnessed${w.id ? ` (${w.id})` : ''}` : `NOT witnessed (${w.reason || 'no envelope stored'})`;
    console.log(`${w.stored ? '✔' : '⚠'} incidents resolve-bulk │ ${data.resolved} of ${data.matched} matched -> ${body.status} in ${data.chunks ?? 0} chunk(s) │ ${wit}`);
    if (data.capped) console.log(`  capped at ${data.max}: run it again to resolve the rest`);
  }
  if (Array.isArray(data.sample) && data.sample.length) console.log(`  sample: ${data.sample.join(', ')}`);
  if (data.oldest) console.log(`  oldest: ${data.oldest.id} (seq ${data.oldest.seq}, witnessed ${data.oldest.witnessed_at})`);
  if (data.newest) console.log(`  newest: ${data.newest.id} (seq ${data.newest.seq}, witnessed ${data.newest.witnessed_at})`);
  if (data.dry_run) console.log('  Nothing changed. Add --apply to resolve these.');
}

// VIGIL incident correlation P1: a dry run of the grouping. Reads a local fixture, never calls the collector.
const SIM_MAX_S = 86400;
function simIntOpt(name, raw, dflt) {
  if (raw === undefined) return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > SIM_MAX_S) {
    throw new QuoxError(`quox monitoring incidents simulate: --${name} must be a whole number of seconds from 0 to ${SIM_MAX_S} (got "${raw}").`, 1);
  }
  return n;
}
// VULCAN (10ff26e25 review): the path is the caller's, so errors name only the basename and a fixed reason,
// never the error text or any slice of the file (a JSON.parse message quotes the input). Regular files and
// stdin only, capped at 5 MB before reading. The leaf is classed never, so chat cannot drive it at all.
const SIM_MAX_BYTES = 5 * 1024 * 1024;
const defaultReadStdin = () => readFileSync(0, 'utf8');
function readFixtureText(file, readStdin) {
  const fail = (msg) => { throw new QuoxError(`quox monitoring incidents simulate: ${msg}`, 1); };
  if (file === '-') {
    let text;
    try { text = String(readStdin()); } catch { fail('cannot read the fixture: fixture not found or not readable (stdin).'); }
    if (Buffer.byteLength(text, 'utf8') > SIM_MAX_BYTES) fail('the fixture is over 5 MB (stdin).');
    return { text, name: 'stdin' };
  }
  const name = basename(file) || 'fixture';
  let st;
  try { st = statSync(file); } catch { fail(`cannot read the fixture: fixture not found or not readable (${name}).`); }
  if (!st.isFile()) fail(`the fixture is not a regular file (${name}).`);
  if (st.size > SIM_MAX_BYTES) fail(`the fixture is over 5 MB (${name}).`);
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { fail(`cannot read the fixture: fixture not found or not readable (${name}).`); }
  if (Buffer.byteLength(text, 'utf8') > SIM_MAX_BYTES) fail(`the fixture is over 5 MB (${name}).`);
  return { text, name };
}
function runSimulate(program, options, readStdin = defaultReadStdin) {
  const fail = (msg) => { throw new QuoxError(`quox monitoring incidents simulate: ${msg}`, 1); };
  const file = String(options.fixture || '');
  const { text, name } = readFixtureText(file, readStdin);
  let parsed;
  try { parsed = JSON.parse(text); } catch { fail(`the fixture is not JSON: fixture is not valid JSON (${name}).`); }
  const events = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.events) ? parsed.events : null);
  if (!events) fail(`the fixture (${name}) must be an array of alert events, or an object with an "events" array.`);
  const { simulate, DEFAULTS } = requireCjs('../monitoring/alertCorrelator.cjs');
  const windowS = simIntOpt('window', options.window, DEFAULTS.windowS);
  const settleS = simIntOpt('settle', options.settle, DEFAULTS.settleS);
  const r = simulate(events, { windowS, settleS });
  const o = program.opts();
  if (o.json || o.output === 'json') { console.log(JSON.stringify({ fixture: file, ...r }, null, 2)); return; }
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  console.log(`◐ incidents simulate │ ${plural(r.events, 'alert event')} · window ${r.window_s}s · settle ${r.settle_s}s │ ${plural(r.incidents.length, 'incident')} · notifications ${r.before} -> ${r.after}`);
  for (const inc of r.incidents) {
    const shared = inc.shared_keys.length ? ` · shared ${inc.shared_keys.map((k) => k.replace(':', ' ')).join(', ')}` : '';
    const coin = inc.coincident.length ? ` · coincident ${inc.coincident.join(', ')}` : '';
    const state = inc.quiet ? 'resolved inside settle, nothing sent' : inc.status;
    console.log(`  ${inc.id}  ${inc.org_id}  ${inc.severity}  ${state}  ${plural(inc.members.length, 'member')}${shared}${coin}`);
    console.log(`      ${inc.members.map((m) => (m.source === 'kuma' ? m.source_ref : `${m.source}:${m.source_ref}`)).join(', ')}`);
  }
  if (r.notifications.length) {
    console.log('  notifications it would send:');
    for (const n of r.notifications) console.log(`    ${n.at}  ${n.kind.padEnd(8)}  ${n.outage_id}  ${n.title}`);
  }
  if (r.rejected) console.log(`  ⚠ ${plural(r.rejected, 'event')} rejected (needs org_id, source, source_ref and a parseable at)`);
  console.log('  Nothing was created: this is a dry run of the grouping, run locally on the fixture.');
}

export function registerMonitoringCommands(program, ctx) {
  const { client, auth } = ctx;

  const monitoring = program
    .command('monitoring')
    .description('Platform health and governance incidents');

  // GET /api/v1/health/aggregate — see `quox status` for the human-readable
  // pulse view; this subcommand exists for scripting/discoverability under
  // the monitoring namespace.
  monitoring
    .command('health')
    .description('Show aggregate platform health (services, fleet, sessions)')
    .action(async () => {
      // fleet #602: dropped noAuth: true, which suppressed the Authorization
      // header and 401'd on an authenticated collector (the same bug fixed in
      // `quox status`). Logged-out still works (client sends no header when
      // nothing is stored); logged-in now actually sends the token.
      const data = await client.get(resolveEndpoint('v1.health.aggregate.list').path, {
        service: resolveEndpoint('v1.health.aggregate.list').service,
        timeout: 15000, // #930: aggregate fan-out, 5s too tight under load
      });
      formatDetail(data, { format: program.opts().output, title: 'Platform Health' });
    });

  const incidents = monitoring
    .command('incidents')
    .description('Governance incidents');

  incidents
    .command('list')
    .description('List governance incidents')
    .option('--severity <severity>', 'filter by severity')
    .option('--status <status>', 'filter by status (open|assigned|investigating|resolved|closed|false_positive)')
    .option('--type <type>', 'filter by incident type')
    .option('--agent <id>', 'filter by agent ID')
    .option('--corr <id>', 'filter by correlation ID')
    .option('--since <date>', 'start date (ISO)')
    .option('--until <date>', 'end date (ISO)')
    .option('--limit <n>', 'max results', '100')
    .action(async (options) => {
      auth.requireAuth();
      const query = { limit: options.limit };
      if (options.severity) query.severity = options.severity;
      if (options.status) query.status = options.status;
      if (options.type) query.incident_type = options.type;
      if (options.agent) query.agent_id = options.agent;
      if (options.corr) query.corr = options.corr;
      if (options.since) query.since = options.since;
      if (options.until) query.until = options.until;

      const data = await client.get(resolveEndpoint('governance.incidents.list').path, { service: resolveEndpoint('governance.incidents.list').service, query });
      formatOutput({
        columns: ['id', 'severity', 'status', 'incident_type', 'agent_id', 'created_at'],
        headers: ['ID', 'Severity', 'Status', 'Type', 'Agent', 'Created'],
        rows: data.data || data.incidents || data,
      }, { format: program.opts().output, emptyMessage: 'No incidents found.' });
    });

  incidents
    .command('get')
    .description('Show incident details and linked AEE envelopes')
    .argument('<id>', 'incident ID')
    .action(async (id) => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('governance.incidents.get', { id }).path, { service: resolveEndpoint('governance.incidents.get', { id }).service });
      const inc = data.incident || data;
      // WAZ-11 (audit batch 5, N3): on a Wazuh incident the governance `escalated` flag means escalated as UNOWNED
      // (inbox item + LUCID ask), not sent to QuoxSecurity; the human label says so. The field (and --json) is unchanged.
      const labels = inc && inc.incident_type === 'wazuh_alert' ? { escalated: 'unowned-escalated' } : undefined;
      formatDetail(inc, { format: program.opts().output, title: `Incident: ${id}`, ...(labels ? { labels } : {}) });
    });

  incidents
    .command('claim')
    .description('Claim a governance incident: assigns it to you and moves open or assigned to investigating (witnessed)')
    .argument('<id>', 'incident ID from `quox monitoring incidents list`')
    .action(async (id) => {
      auth.requireAuth();
      await postTransition(client, program, 'claim', id, { assigned_to: 'me' });
    });

  incidents
    .command('assign')
    .description('Hand a governance incident to a slot (it is told in its slot) or a registered agent, open moves to assigned; slot:<name> or agent:<id> picks the kind (witnessed)')
    .argument('<id>', 'incident ID from `quox monitoring incidents list`')
    .argument('<agent>', 'a slot name or agent id in your org (`quox monitoring incidents suggest <id>` names one)')
    .action(async (id, agent) => {
      const name = String(agent || '').trim();
      if (!ASSIGNEE_RE.test(name)) {
        throw new QuoxError(`quox monitoring incidents assign: "${name}" is not a slot or agent name (letters, digits, - _ .; slot:<name> or agent:<id> picks the kind).`, 1);
      }
      auth.requireAuth();
      const ep = resolveEndpoint('governance.incidents.assign', { id });
      const data = await client.post(ep.path, { service: ep.service, body: { agent: name } });
      if (!data || data.error || !data.incident) {
        throw new QuoxError(`quox monitoring incidents assign: ${ep.method} ${ep.path} returned an error body: ${(data && (data.error || data.message)) || 'response had no incident'}`, 1);
      }
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      const inc = data.incident;
      const w = data.witnessed || {};
      const a = data.assignee || {};
      const t = data.transition || {};
      const state = t.from && t.to && t.from !== t.to ? `${t.from} -> ${t.to}` : `still ${inc.status}`;
      const wit = w.stored ? `witnessed${w.id ? ` (${w.id})` : ''}` : `NOT witnessed (${w.reason || 'no envelope stored'})`;
      console.log(`${w.stored ? '✔' : '⚠'} incidents assign │ ${inc.id || id} · assigned to ${a.name || inc.assigned_to} (${a.kind || 'assignee'}) · ${state} │ ${wit}`);
      for (const l of afterAssignLines(data)) console.log(`  ${l.text}`);
    });

  incidents
    .command('suggest')
    .description('Name the suggested agent for a governance incident (from the agents that hold its domain\'s tools)')
    .argument('<id>', 'incident ID from `quox monitoring incidents list`')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('governance.incidents.get', { id });
      const data = await client.get(ep.path, { service: ep.service });
      const inc = (data && data.incident) || data || {};
      if (program.opts().output === 'json') {
        console.log(JSON.stringify({ id: inc.id || id, suggested_agent: inc.suggested_agent || null, suggested_domain: inc.suggested_domain || null, candidates: inc.suggested_candidates || [] }, null, 2));
        return;
      }
      if (!inc.suggested_agent) {
        console.log(`No suggested agent for ${inc.id || id}: no registered agent holds tools for this kind of incident. Assign by name: quox monitoring incidents assign ${inc.id || id} <slot|agent>`);
      } else {
        const others = (inc.suggested_candidates || []).filter((a) => a !== inc.suggested_agent);
        console.log(`Suggested: ${inc.suggested_agent} (${inc.suggested_domain || 'domain'})${others.length ? ` · also: ${others.join(', ')}` : ''}`);
        console.log(`  assign: quox monitoring incidents assign ${inc.id || id} ${inc.suggested_agent}`);
      }
      console.log(`  Next: ${nextStep(inc).long}`);
    });

  incidents
    .command('status')
    .description(`Move a governance incident to ${MOVE_STATUSES.join('|')}; resolved, closed and false_positive need --resolution (witnessed)`)
    .argument('<id>', 'incident ID from `quox monitoring incidents list`')
    .argument('<status>', MOVE_STATUSES.join('|'))
    .option('--resolution <text>', `what was done or why it is closing (required for resolved, closed, false_positive; max ${RESOLUTION_MAX} chars)`)
    .action(async (id, status, options) => {
      if (!MOVE_STATUSES.includes(status)) {
        throw new QuoxError(`quox monitoring incidents status: status must be one of: ${MOVE_STATUSES.join(', ')} (got "${status}").`, 1);
      }
      const resolution = typeof options.resolution === 'string' ? options.resolution.trim() : '';
      if (NEEDS_RESOLUTION.has(status) && !resolution) {
        throw new QuoxError(`quox monitoring incidents status: moving to ${status} needs --resolution "<what was done>".`, 1);
      }
      if (resolution.length > RESOLUTION_MAX) {
        throw new QuoxError(`quox monitoring incidents status: --resolution is at most ${RESOLUTION_MAX} characters (got ${resolution.length}).`, 1);
      }
      auth.requireAuth();
      const body = { status };
      if (resolution) body.resolution = resolution;
      await postTransition(client, program, 'status', id, body);
    });

  incidents
    .command('simulate')
    .description('Dry run of alert correlation: replay a fixture of alert events and print the incidents it would create and the notification count before and after (local, nothing created)')
    .requiredOption('--fixture <file>', 'JSON file (or - for stdin, at most 5 MB): an array of alert events {source, source_ref, org_id, at, severity, state, infra}, or {events: [...]}')
    .option('--window <seconds>', 'join window W: an alert joins an outage within this many seconds of its last member (default 300)')
    .option('--settle <seconds>', 'settle window S: hold the first notification this many seconds (default 60)')
    .action((options) => runSimulate(program, options, ctx.readStdin || defaultReadStdin));

  incidents
    .command('resolve-bulk')
    .description('Bulk close qtrust:integrity evidence incidents whose WARD entry was witnessed before a cut (dry run unless --apply; human owner/admin of the operator org; one witnessed batch event)')
    .requiredOption('--corr-prefix <prefix>', `incident corr prefix; must start with ${BULK_PREFIX}`)
    .requiredOption('--title-contains <text>', 'only incidents whose title contains this text')
    .requiredOption('--witnessed-before <iso>', 'only incidents whose WARD entry was witnessed before this ISO time')
    .requiredOption('--status <status>', 'resolved|closed|false_positive')
    .requiredOption('--resolution <text>', `why they are closing (max ${RESOLUTION_MAX} chars)`)
    .option('--max <n>', `resolve at most this many in one run (default and ceiling ${BULK_MAX})`)
    .option('--apply', 'really change them (without it this is a dry run that changes nothing)')
    .action(async (options) => {
      const fail = (msg) => { throw new QuoxError(`quox monitoring incidents resolve-bulk: ${msg}`, 1); };
      const prefix = String(options.corrPrefix || '');
      if (!prefix.startsWith(BULK_PREFIX) || prefix.length <= BULK_PREFIX.length) fail(`--corr-prefix must start with ${BULK_PREFIX} and name a chain (got "${prefix}").`);
      const status = options.status;
      if (!NEEDS_RESOLUTION.has(status)) fail(`--status must be one of: ${[...NEEDS_RESOLUTION].join(', ')} (got "${status}").`);
      const resolution = String(options.resolution || '').trim();
      if (!resolution) fail('--resolution "<why>" is required.');
      if (resolution.length > RESOLUTION_MAX) fail(`--resolution is at most ${RESOLUTION_MAX} characters (got ${resolution.length}).`);
      const title = String(options.titleContains || '');
      if (!title.trim()) fail('--title-contains is required.');
      if (!Number.isFinite(Date.parse(options.witnessedBefore))) fail(`--witnessed-before must be an ISO timestamp (got "${options.witnessedBefore}").`);
      const body = {
        corr_prefix: prefix, title_contains: title, witnessed_before: options.witnessedBefore,
        status, resolution, dry_run: !options.apply,
      };
      if (options.max !== undefined) {
        const max = Number(options.max);
        if (!Number.isInteger(max) || max < 1 || max > BULK_MAX) fail(`--max must be an integer from 1 to ${BULK_MAX}.`);
        body.max = max;
      }
      auth.requireAuth();
      await postResolveBulk(client, program, body);
    });
}
