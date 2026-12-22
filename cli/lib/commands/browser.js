/**
 * `quox browser`: one browser surface over two planes (BROWSERQ Phase 1, PHASE1_DESIGN.md).
 *
 *   Inspect = Qlarity through the collector proxy (`qlarity.*` endpoints, the same calls `quox qlarity` makes).
 *   Act     = screencap through the governed `browser_*` tools (the person-only POST /api/v1/browser/act/execute for
 *             the route's tools, POST /api/v1/tools/execute for the rest).
 *
 * This file (slice S1) owns the group and the meta verbs: `capabilities`, `describe`, `doctor`. The plane verbs are
 * registered by browserInspect.js (S2), browserAct.js (S3) and browserRun.js (S4); each calls browserGroup(program)
 * to find this group rather than create a second one. Every leaf answers one `quox.browser/v1` envelope
 * (lib/browser/contract.js) and reads its effect/engine/tool from lib/browser/registry.js.
 *
 * It also owns the BrowserQ library leaves (gripe quox#1886): `sequence list|delete` and `video list|delete`, over
 * the JWT-verified, org-scoped screencap REST routes (cli/lib/api/endpoints/browser.js). Deletes are person-approved:
 * screencap refuses an agent principal with 403 human_required, and the CLI asks before deleting unless -y.
 *
 * Section 8 items resolved here by reading origin/main:
 *   - `tools.list` (GET /api/orgs/:orgId/tools, services/auth/routes/tools.js) lists the org's OWN tool rows, not the
 *     collector's built-in TOOL_DEFS, and carries no licence or grant state. `v1.tools.list` (collector) returns
 *     TOOL_DEFS with input_schema but is not per-org either. So `capabilities` marks every Act verb
 *     `availability: 'unknown'` and says why; it never guesses. `describe` uses `v1.tools.list?agent_id=all` only
 *     for the input schema.
 */

import fs from 'node:fs';
import { browserOrgId } from '../browser/org.js';
import os from 'node:os';
import path from 'node:path';
import { resolveEndpoint } from '../api/endpoints.js';
import { executeActTool } from '../browser/actTool.js';
import {
  SCHEMA, EXIT, EXIT_CODE_TABLE, envelope, failure, fromError, fromToolResult, emit,
} from '../browser/contract.js';
import { BROWSER_VERBS, entryFor } from '../browser/registry.js';
import { QuoxValidationError } from '../core/errors.js';
import { formatOutput, printInfo } from '../core/output.js';
import { printEvent, line as glyphLine } from '../core/quoxglyph.js';

const PLANES = ['meta', 'inspect', 'act', 'library'];

/** Find-or-create the `browser` command. Every browser registrar calls this; only the first creates it. */
export function browserGroup(program) {
  const existing = program.commands.find((c) => c.name() === 'browser');
  if (existing) return existing;
  return program
    .command('browser')
    .description('Browser: inspect pages (Qlarity) and act on them (ScreenCap), one envelope, governed');
}

async function call(client, id, params = {}, body) {
  const ep = resolveEndpoint(id, params);
  const opts = { service: ep.service };
  if (body) opts.body = body;
  switch (ep.method) {
    case 'POST': return client.post(ep.path, opts);
    case 'DELETE': return client.delete(ep.path, opts);
    case 'PUT': return client.put(ep.path, opts);
    case 'PATCH': return client.patch(ep.path, opts);
    default: return client.get(ep.path, opts);
  }
}

function isSignedIn(auth, env) {
  if (env && (env.QUOX_AUTH_TOKEN || env.QUOX_AUTH_TOKEN_FILE)) return true;
  try { return typeof auth?.isLoggedIn === 'function' ? !!auth.isLoggedIn() : false; } catch { return false; }
}

const META = (verb) => ({ verb, plane: 'meta', engine: null });

// ---------------------------------------------------------------- capabilities

function capabilityRow(e) {
  const row = { ...e, proof: { ...e.proof } };
  if (e.plane === 'act') row.availability = 'unknown';
  return row;
}

function matchesSearch(e, term) {
  const t = term.toLowerCase();
  const hay = [e.verb, e.tool, e.effect, e.plane, ...Object.values(e.tools_by_kind || {})].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(t);
}

function humanCapabilities(env) {
  const lines = [];
  for (const c of env.data.capabilities) {
    const tool = c.tool ? `  ${c.tool}` : '';
    lines.push(`  ${c.verb.padEnd(26)} ${c.plane.padEnd(8)} ${c.effect.padEnd(15)} ${c.chat_class.padEnd(6)}${tool}`);
  }
  if (env.data.inspectors) lines.push('', `inspectors: ${env.data.inspectors.map((i) => i.name).join(', ')}`);
  for (const w of env.warnings) lines.push(`note: ${w}`);
  return lines.join('\n');
}

export async function runCapabilities({ client, auth, options = {}, env = process.env }) {
  const verb = 'browser capabilities';
  if (options.plane && !PLANES.includes(options.plane)) {
    return failure({ ...META(verb), code: 'bad_args', message: `--plane must be one of ${PLANES.join(', ')}`, hint: 'quox browser capabilities --plane inspect' });
  }
  let rows = BROWSER_VERBS.map(capabilityRow);
  if (options.plane) rows = rows.filter((r) => r.plane === options.plane);
  if (options.search) rows = rows.filter((r) => matchesSearch(r, String(options.search)));
  const warnings = [];
  if (rows.some((r) => r.plane === 'act')) {
    warnings.push('Act availability is unknown: no endpoint reports per-org licence or grant state for browser tools yet; `quox browser doctor` checks the licence live.');
  }
  let inspectors = null;
  if (isSignedIn(auth, env)) {
    try {
      const d = await call(client, 'qlarity.inspectors.list');
      inspectors = Array.isArray(d?.inspectors) ? d.inspectors : [];
    } catch (err) {
      warnings.push(`live inspector list unavailable: ${String(err?.message || err).split('\n')[0]}`);
    }
  } else {
    warnings.push('live inspector list skipped: not signed in');
  }
  return envelope({ ...META(verb), data: { capabilities: rows, inspectors }, warnings });
}

// ---------------------------------------------------------------- describe

function humanDescribe(env) {
  const { entry: e, exit_codes: codes, input_schema: schema, input_schema_source: src } = env.data;
  const lines = [
    `${e.verb}  (${e.plane}${e.engine ? `, ${e.engine}` : ''})`,
    `  ${e.summary || ''}`,
    `  effect: ${e.effect}   chat: ${e.chat_class}${e.override_reason ? ` (override: ${e.override_reason})` : ''}   approval: ${e.approval}`,
  ];
  if (e.tool) lines.push(`  tool: ${e.tool}${e.tools_by_kind ? ` (+ ${Object.values(e.tools_by_kind).filter((t) => t !== e.tool).join(', ')})` : ''}`);
  if (e.endpoints.length) lines.push(`  endpoints: ${e.endpoints.join(', ')}`);
  lines.push(`  flags: ${e.flags.join(' ') || '(none)'}`);
  if (src === 'collector') lines.push(`  input schema (collector): ${JSON.stringify(schema)}`);
  lines.push(`  proof: ${e.proof.status}${e.proof.matrix_case_ids.length ? ` (${e.proof.matrix_case_ids.join(', ')})` : ''}`);
  if (codes) {
    lines.push('', 'exit codes:');
    for (const c of codes) lines.push(`  ${String(c.exit).padStart(2)}  ${c.meaning}${c.codes.length ? `  [${c.codes.join(', ')}]` : ''}`);
  }
  return lines.join('\n');
}

export async function runDescribe({ client, auth, name, options = {}, env = process.env }) {
  const verb = 'browser describe';
  const e = entryFor(name);
  if (!e) {
    return failure({ ...META(verb), code: 'unknown_capability', message: `No browser verb or tool named '${name}'.`, hint: 'quox browser capabilities lists every verb.' });
  }
  const warnings = [];
  let inputSchema = e.flags;
  let source = 'registry_flags';
  if (e.tool && isSignedIn(auth, env)) {
    try {
      const ep = resolveEndpoint('v1.tools.list');
      const d = await client.get(ep.path, { service: ep.service, query: { agent_id: 'all' } });
      const list = Array.isArray(d) ? d : (d?.tools || []);
      const def = list.find((t) => t && t.name === e.tool);
      if (def && def.input_schema) { inputSchema = def.input_schema; source = 'collector'; }
      else warnings.push(`${e.tool} is not defined on this collector yet; showing the CLI flags`);
    } catch (err) {
      warnings.push(`collector tool schema unavailable: ${String(err?.message || err).split('\n')[0]}`);
    }
  }
  const data = { entry: { ...e, proof: { ...e.proof } }, input_schema: inputSchema, input_schema_source: source };
  if (options.exitCodes) data.exit_codes = EXIT_CODE_TABLE;
  return envelope({ ...META(verb), data, warnings });
}

// ---------------------------------------------------------------- doctor

export const DOCTOR_CHECKS = ['auth', 'inspect_reachable', 'inspect_licence', 'org_origins', 'act_reachable', 'act_sessions', 'local_bookkeeping', 'contract', 'probe'];

const ACT_SESSION_WARN = 3;

function rowOf(check, status, detail, next = null, code = null) {
  const r = { check, status, detail, next };
  if (code) r.code = code;
  return r;
}

function firstLine(err) {
  return String(err?.headline || err?.message || err || 'error').split('\n')[0];
}

function localFiles(homeDir) {
  const dir = path.join(homeDir, '.local', 'share', 'quox');
  return { qlarity: path.join(dir, 'qlarity-sessions.json'), browser: path.join(dir, 'browser-sessions.json') };
}

function readMap(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function entrySessionId(key, v) {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') return v.sessionId || v.session_id || v.id || key;
  return key;
}

function liveIds(list) {
  if (!Array.isArray(list)) return null;
  return new Set(list.map((s) => (typeof s === 'string' ? s : s && (s.id || s.session_id || s.sessionId))).filter(Boolean));
}

/** Act session list out of a browser_session_list result, or null when the shape is not a list. */
function actSessionsOf(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.sessions)) return data.sessions;
  return null;
}

/**
 * The nine checks of PHASE1_DESIGN.md section 4, as rows {check, status: pass|warn|fail|skip, detail, next}.
 * `skip` marks a check that did not run (not signed in, no --url), so a row never claims a pass it did not earn.
 * Never prints a token, cookie or credential: rows name config locations only.
 */
export async function runBrowserDoctor({ client, auth, program, options = {}, env = process.env, homeDir = os.homedir(), executeTool = executeActTool }) {
  const rows = {};

  // 1. signed in and org resolved
  const signedIn = isSignedIn(auth, env);
  let orgId = null;
  orgId = browserOrgId({ auth, program, env });
  const turn = !!(env.QUOX_AUTH_TOKEN || env.QUOX_AUTH_TOKEN_FILE);
  if (!signedIn) rows.auth = rowOf('auth', 'fail', 'not signed in', 'quox login', 'auth_required');
  else if (!orgId && !turn) rows.auth = rowOf('auth', 'fail', 'signed in, but no organisation resolved', 'quox org switch <org>, or pass --org <org>', 'auth_required');
  else rows.auth = rowOf('auth', 'pass', turn ? 'per-turn credential; org comes from it' : `signed in, org ${orgId}`);

  const skip = (check, why) => rowOf(check, 'skip', `skipped: ${why}`);
  let qlarityLive = null;
  let actLive = null;

  if (rows.auth.status === 'fail') {
    for (const c of ['inspect_reachable', 'inspect_licence', 'org_origins', 'act_reachable', 'act_sessions']) rows[c] = skip(c, 'not signed in');
  } else {
    // 2 + 3. Inspect reachable, Inspect licence
    try {
      const h = await call(client, 'qlarity.health');
      rows.inspect_reachable = rowOf('inspect_reachable', 'pass', `${h?.status ?? 'answered'}, ${h?.sessions ?? 0} session(s), egress ${h?.egress ?? 'unknown'}`);
      rows.inspect_licence = rowOf('inspect_licence', 'pass', 'licensed (the proxy answered)');
    } catch (err) {
      const f = fromError(err, { verb: 'browser doctor', plane: 'inspect', engine: 'qlarity-playwright', effect: 'read' });
      if (f.error.outcome === 'refused') {
        rows.inspect_reachable = rowOf('inspect_reachable', 'pass', 'the proxy answered (and refused)');
        rows.inspect_licence = f.error.code === 'not_licensed'
          ? rowOf('inspect_licence', 'fail', 'Qlarity is not licensed for this org: the licence gate working, not a fault', 'an admin checks with quox licence status', 'not_licensed')
          : rowOf('inspect_licence', 'fail', `refused: ${firstLine(err)}`, f.error.hint, f.error.code);
      } else {
        rows.inspect_reachable = rowOf('inspect_reachable', 'fail', `not reachable: ${firstLine(err)}`, 'quox service health', f.error.code);
        rows.inspect_licence = rowOf('inspect_licence', 'warn', 'unknown: the service did not answer');
      }
    }

    // 4. org origins
    try {
      const d = await call(client, 'qlarity.orgAllowlist.list');
      const n = Array.isArray(d?.origins) ? d.origins.length : 0;
      const wide = Array.isArray(d?.install_wide) ? d.install_wide.length : 0;
      rows.org_origins = n === 0
        ? rowOf('org_origins', 'warn', `no origins declared for this org${wide ? ` (${wide} install-wide)` : ''}: nothing can be inspected yet`, 'quox browser origins add <origin>')
        : rowOf('org_origins', 'pass', `${n} origin(s) declared for this org${wide ? `, ${wide} install-wide` : ''}`);
    } catch (err) {
      const f = fromError(err, { verb: 'browser doctor', plane: 'inspect', engine: 'qlarity-playwright', effect: 'read' });
      rows.org_origins = rowOf('org_origins', 'fail', `could not read origins: ${firstLine(err)}`, f.error.hint, f.error.code);
    }

    // Inspect live sessions, for the local bookkeeping check only
    try { qlarityLive = liveIds((await call(client, 'qlarity.sessions.list'))?.sessions); } catch { qlarityLive = null; }

    // 5 + 6. Act reachable and licensed, Act sessions
    const tool = 'browser_session_list';
    let env5;
    try {
      const raw = await executeTool({ client, auth, program }, tool, {}, { reason: 'quox browser doctor: list this org\'s browser sessions' });
      env5 = fromToolResult(raw, { verb: 'browser doctor', tool, effect: 'read' });
    } catch (err) {
      env5 = fromError(err, { verb: 'browser doctor', plane: 'act', engine: 'screencap-puppeteer', effect: 'read' });
    }
    if (env5.ok) {
      const list = actSessionsOf(env5.data);
      actLive = liveIds(list);
      rows.act_reachable = rowOf('act_reachable', 'pass', 'ScreenCap answered and the browser-q licence allowed it');
      if (!list) rows.act_sessions = rowOf('act_sessions', 'warn', 'the session list came back in an unexpected shape');
      else if (list.length > ACT_SESSION_WARN) rows.act_sessions = rowOf('act_sessions', 'warn', `${list.length} open sessions for this org (more than ${ACT_SESSION_WARN}; ScreenCap has no per-org cap yet)`, 'quox browser session close <id>');
      else rows.act_sessions = rowOf('act_sessions', 'pass', `${list.length} open session(s) for this org`);
    } else {
      const e = env5.error;
      const msg = e.message || '';
      if (/unknown_tool|unknown tool/i.test(msg)) {
        rows.act_reachable = rowOf('act_reachable', 'warn', `${tool} is not defined on this collector yet, so the Act plane cannot be checked`, 'update the collector', 'tool_not_defined');
      } else if (e.code === 'not_licensed') {
        rows.act_reachable = rowOf('act_reachable', 'fail', 'Browser-Q is not licensed for this org: the licence gate working, not a fault', 'an admin checks with quox licence status', 'not_licensed');
      } else if (e.code === 'held_for_approval') {
        rows.act_reachable = rowOf('act_reachable', 'warn', `the session list was held for approval (${env5.evidence.approval_id}); nothing ran`, null, e.code);
      } else if (e.code === 'screencap_unavailable') {
        rows.act_reachable = rowOf('act_reachable', 'fail', 'ScreenCap is not reachable from the collector', 'quox service health', 'screencap_unavailable');
      } else {
        rows.act_reachable = rowOf('act_reachable', 'fail', `${e.code}: ${msg.split('\n')[0]}`, e.hint, e.code);
      }
      rows.act_sessions = skip('act_sessions', 'the Act session list is not available');
    }
  }

  // 7. local bookkeeping (local files only; --fix drops stale entries)
  {
    const files = localFiles(homeDir);
    let stale = 0;
    let dropped = 0;
    const unjudged = [];
    const seen = [];
    for (const [kind, file] of Object.entries(files)) {
      const map = readMap(file);
      if (!map || !Object.keys(map).length) continue;
      seen.push(path.basename(file));
      const live = kind === 'qlarity' ? qlarityLive : actLive;
      if (!live) { unjudged.push(path.basename(file)); continue; }
      const staleKeys = Object.entries(map).filter(([k, v]) => !live.has(entrySessionId(k, v))).map(([k]) => k);
      stale += staleKeys.length;
      if (options.fix && staleKeys.length) {
        for (const k of staleKeys) delete map[k];
        try { fs.writeFileSync(file, JSON.stringify(map, null, 2)); dropped += staleKeys.length; } catch { /* reported below */ }
      }
    }
    const note = unjudged.length ? `; not judged (server list unavailable): ${unjudged.join(', ')}` : '';
    if (!seen.length) rows.local_bookkeeping = rowOf('local_bookkeeping', 'pass', 'no local session records');
    else if (stale && options.fix && dropped === stale) rows.local_bookkeeping = rowOf('local_bookkeeping', 'pass', `dropped ${dropped} stale local record(s)${note}`);
    else if (stale) rows.local_bookkeeping = rowOf('local_bookkeeping', 'warn', `${stale} stale local record(s) the server no longer lists${note}`, 'quox browser doctor --fix');
    else if (unjudged.length === seen.length) rows.local_bookkeeping = rowOf('local_bookkeeping', 'warn', `local records present but not judged${note}`);
    else rows.local_bookkeeping = rowOf('local_bookkeeping', 'pass', `local records match the server${note}`);
  }

  // 8. contract
  {
    const t = env.QUOX_TOOL_EXEC_TIMEOUT_MS;
    rows.contract = rowOf('contract', 'pass', `schema ${SCHEMA}; QUOX_TOOL_EXEC_TIMEOUT_MS ${t ? `= ${t}` : 'not set (120000 ms default)'}`);
  }

  // 9. optional Inspect probe (never an Act probe: an Act navigate is local_ui)
  if (!options.url) {
    rows.probe = skip('probe', 'no --url given');
  } else if (rows.auth.status === 'fail') {
    rows.probe = skip('probe', 'not signed in');
  } else {
    const started = Date.now();
    let sessionId = null;
    try {
      const s = await call(client, 'qlarity.session.create', {}, {});
      sessionId = s?.id || null;
      await call(client, 'qlarity.session.open', { sessionId }, { url: options.url });
      const r = await call(client, 'qlarity.session.inspect', { sessionId }, { inspector: 'count', selector: 'body' });
      const n = r?.result?.count ?? r?.result;
      rows.probe = rowOf('probe', 'pass', `read ${options.url} (count body = ${typeof n === 'object' ? JSON.stringify(n) : n}) in ${Date.now() - started} ms`);
    } catch (err) {
      const f = fromError(err, { verb: 'browser doctor', plane: 'inspect', engine: 'qlarity-playwright', effect: 'read' });
      rows.probe = rowOf('probe', 'fail', `${f.error.code}: ${firstLine(err)} (after ${Date.now() - started} ms)`, f.error.hint, f.error.code);
    } finally {
      if (sessionId) { try { await call(client, 'qlarity.session.close', { sessionId }); } catch { /* the reaper takes it */ } }
    }
  }

  const checks = DOCTOR_CHECKS.map((c) => rows[c]);
  return { checks, failed: checks.some((c) => c.status === 'fail') };
}

function humanDoctor(env) {
  const mark = { pass: 'ok  ', warn: 'warn', fail: 'FAIL', skip: 'skip' };
  const lines = env.data.checks.map((c) => `  ${mark[c.status] || c.status}  ${c.check.padEnd(18)} ${c.detail}${c.next ? `\n        next: ${c.next}` : ''}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- library (sequences, videos; quox#1886)

function wantsJson(options, program) {
  const root = program.opts();
  return Boolean(options.json || root.json || root.output === 'json');
}

async function confirmDelete(program, message) {
  if (program.opts().yes) return true;
  const { default: inquirer } = await import('inquirer');
  const ans = await inquirer.prompt([{ type: 'confirm', name: 'confirm', message, default: false }]);
  return Boolean(ans.confirm);
}

function fmtBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function fmtDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return '';
  return `${seconds.toFixed(1)}s`;
}

// ---------------------------------------------------------------- registrar

export function registerBrowserCommands(program, ctx) {
  const { client, auth } = ctx;
  const b = browserGroup(program);

  b.command('capabilities')
    .description('Every browser verb: plane, engine, effect, chat class and approval; merges the live inspector list')
    .option('--plane <plane>', 'only one plane: meta, inspect, act or library')
    .option('--search <text>', 'filter on verb, tool, effect or plane')
    .option('--json', 'print the quox.browser/v1 envelope')
    .action(async (options) => {
      let env;
      try { env = await runCapabilities({ client, auth, options }); } catch (err) { env = fromError(err, META('browser capabilities')); }
      emit(env, { program, options, human: humanCapabilities });
    });

  b.command('describe')
    .description('One browser verb or tool in full: effect, approval, input schema, proving cases')
    .argument('<verb...>', 'a verb (click, "session open") or a tool name (browser_click)')
    .option('--exit-codes', 'include the exit code table')
    .option('--json', 'print the quox.browser/v1 envelope')
    .action(async (words, options) => {
      let env;
      try { env = await runDescribe({ client, auth, name: words.join(' '), options }); } catch (err) { env = fromError(err, META('browser describe')); }
      emit(env, { program, options, human: humanDescribe });
    });

  b.command('doctor')
    .description('Check sign-in, both browser planes, licences, origins, sessions and local records')
    .option('--url <url>', 'also run one Inspect read round trip against this page')
    .option('--fix', 'drop stale entries from the local session files (local files only)')
    .option('--json', 'print the quox.browser/v1 envelope')
    .action(async (options) => {
      const verb = 'browser doctor';
      let env;
      try {
        if (options.url) {
          try { new URL(options.url); } catch { throw new QuoxValidationError(`--url is not a URL: ${options.url}`); }
        }
        const res = await runBrowserDoctor({ client, auth, program, options });
        env = res.failed
          ? failure({ ...META(verb), code: 'doctor_checks_failed', message: `${res.checks.filter((c) => c.status === 'fail').length} check(s) failed`, hint: res.checks.find((c) => c.status === 'fail')?.next || null, data: { checks: res.checks } })
          : envelope({ ...META(verb), data: { checks: res.checks } });
      } catch (err) {
        env = fromError(err, META(verb));
      }
      emit(env, { program, options, human: (e) => (e.data ? humanDoctor(e) : null) });
    });

  // ── sequences ─────────────────────────────────────────────────────────────

  const sequence = b
    .command('sequence')
    .description('Saved browser action sequences');

  sequence
    .command('list')
    .description('List the saved sequences in your org')
    .option('--json', 'output JSON')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('browser.sequences.list');
      const data = await client.get(ep.path, { service: ep.service });
      const rows = Array.isArray(data?.sequences) ? data.sequences : [];
      formatOutput({
        columns: ['id', 'name', 'steps_count', 'created_at', 'last_run'],
        headers: ['ID', 'Name', 'Steps', 'Created', 'Last Run'],
        rows,
      }, { format: wantsJson(options, program) ? 'json' : undefined, raw: rows, emptyMessage: 'No saved sequences.' });
    });

  sequence
    .command('delete')
    .description('Delete a saved sequence (person-approved; asks first unless -y)')
    .argument('<sequence_id>', 'sequence ID')
    .action(async (id) => {
      auth.requireAuth();
      if (!(await confirmDelete(program, `Delete sequence ${id}? This cannot be undone.`))) {
        printInfo('Cancelled.');
        return;
      }
      const ep = resolveEndpoint('browser.sequences.delete', { id });
      await client.delete(ep.path, { service: ep.service });
      printEvent(glyphLine('quox', 'browser sequence deleted', { result: id, status: 'ok' }));
    });

  // ── videos ────────────────────────────────────────────────────────────────

  const video = b
    .command('video')
    .description('Recorded browser session videos');

  video
    .command('list')
    .description('List the recorded videos in your org')
    .option('--json', 'output JSON')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('browser.videos.list');
      const data = await client.get(ep.path, { service: ep.service });
      const rows = Array.isArray(data?.videos) ? data.videos : [];
      formatOutput({
        columns: ['id', 'url', 'duration', 'size', 'created_at'],
        headers: ['ID', 'URL', 'Duration', 'Size', 'Created'],
        rows: rows.map((v) => ({
          ...v,
          url: v.metadata?.url || '',
          duration: fmtDuration(v.duration),
          size: fmtBytes(v.size_bytes),
        })),
      }, { format: wantsJson(options, program) ? 'json' : undefined, raw: rows, emptyMessage: 'No recorded videos.' });
    });

  video
    .command('delete')
    .description('Delete a recorded video (person-approved; asks first unless -y)')
    .argument('<video_id>', 'video ID')
    .action(async (id) => {
      auth.requireAuth();
      if (!(await confirmDelete(program, `Delete video ${id}? This cannot be undone.`))) {
        printInfo('Cancelled.');
        return;
      }
      const ep = resolveEndpoint('browser.videos.delete', { id });
      await client.delete(ep.path, { service: ep.service });
      printEvent(glyphLine('quox', 'browser video deleted', { result: id, status: 'ok' }));
    });

  return b;
}

export { EXIT };
export default registerBrowserCommands;
