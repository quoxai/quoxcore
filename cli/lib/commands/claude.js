/**
 * quox claude / codex / run / sessions: governed tmux sessions. The runner
 * lives in core/governedSession.js; this file holds argument parsing and the
 * commander wiring. argv arrays only; user input never reaches a shell string.
 */
import { markForwardsRawArgs } from '../core/global-flags.js';
import * as gs from '../core/governedSession.js';
import { validateName, PROGRAMS } from '../core/governedSession.js';
import { runClaudeLs } from '../core/claudeLs.js';
import { gatherReport } from '../core/liveSessionsReport.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { formatOutput } from '../core/output.js';
import { resolveOrgId } from './helpers.js';
import { hostname as osHostname } from 'node:os';
import { runSessionsOverview } from '../core/sessionsOverview.js';
import { runTypeOverride, readTypeOverrides } from '../core/sessionsTypes.js';
import { resolveSessionArg, fileLastList } from '../core/sessionsPickCli.js';
import { listSavedConversations } from '../core/savedConversations.js';
import { lastActiveFor } from '../core/sessionLastActive.js';
import { readNative, gatherLocal } from '../core/sessionResolve.js';
import { loadBundledAssistantsRoster } from '../core/agentAlias.js';
import { runPeek, runAttachName, runConnectName, runStopName, runStartName, runRestartName, PEEK_DEFAULT, sessionsAgentLogin } from '../core/sessionVerbs.js';
import { resolveActing, actingAsName } from '../core/actingAs.js';
import { okProfileName } from '../quoxon/profileSwitch.js';
import { makeSessionWitness } from '../core/sessionWitness.js';
import { runStalls, gatherStalls, QUIET_DEFAULT } from '../core/sessionStalls.js';
import { runProgressReport, runStatusSet, runStatusShow, readLandLogFile, ACTIVE_IDLE_MIN } from '../core/sessionsProgress.js';
import { spawnSync as realSpawnSync } from 'node:child_process';
import { runWatch, WATCH_EVERY_DEFAULT } from '../core/sessionsWatch.js';
import { runRally, RALLY_IDLE_DEFAULT } from '../core/sessionsRally.js';
import { createApi } from '../quoxon/api.js';
import {
  buildBeat, probeTmux, runHeartbeatLoop, pidLock, fileLogger, DEFAULT_INTERVAL_S,
} from '../core/sessionHeartbeat.js';

export {
  validateName, autoName, planLaunch, parseSessions, renderIntro, runKill, runLs, runAttach,
} from '../core/governedSession.js';

/**
 * Split raw args after `quox claude`: strip quox's own --no-tmux, --as <agent>
 * and --slot <name> (also --as=x / --slot=x; consumed only before a bare `--`),
 * find --resume <name> (else -n/--name). Claude's own --agent is NOT ours and
 * passes through verbatim, as does everything else, in order.
 */
export function parseClaudeArgs(raw) {
  let noTmux = false;
  let force = false;
  let as;
  let slot;
  const args = [];
  let past = false;
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (past) { args.push(a); continue; }
    if (a === '--') { past = true; args.push(a); continue; }
    if (a === '--no-tmux') noTmux = true;
    else if (a === '--force') force = true;
    else if ((a === '--as' || a === '--slot') && raw[i + 1] && !raw[i + 1].startsWith('-')) {
      if (a === '--as') as = raw[i + 1]; else slot = raw[i + 1];
      i++;
    } else if (a.startsWith('--as=') && a.length > 5) as = a.slice(5);
    else if (a.startsWith('--slot=') && a.length > 7) slot = a.slice(7);
    else args.push(a);
  }
  let name;
  let resume = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a === '--resume' || a === '-r') {
      resume = true;
      if (args[i + 1] && !args[i + 1].startsWith('-')) name = args[i + 1];
      break;
    }
    if (a.startsWith('--resume=')) {
      resume = true;
      name = a.slice('--resume='.length) || undefined;
      break;
    }
  }
  // Claude's own -n/--name also names the tmux session, so a session started
  // as `quox claude -n VULCAN` comes back with `quox claude --resume VULCAN`.
  if (!resume) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') break;
      if ((a === '-n' || a === '--name') && args[i + 1] && !args[i + 1].startsWith('-')) { name = args[i + 1]; break; }
      if (a.startsWith('--name=')) { name = a.slice('--name='.length) || undefined; break; }
    }
  }
  if (name !== undefined && !validateName(name)) name = undefined;
  return { args, name, resume, noTmux, ...(force ? { force } : {}), as, slot };
}

/**
 * quox codex <args>: verbatim to `codex`. Codex has no --resume flag; it
 * resumes with the subcommand `codex resume [SESSION_ID|NAME]`, so
 * `quox codex resume NAME` names the tmux session after NAME.
 */
export function parseCodexArgs(raw) {
  let noTmux = false;
  const args = [];
  for (const a of raw) {
    if (a === '--no-tmux') noTmux = true;
    else args.push(a);
  }
  let name;
  let resume = false;
  if (args[0] === 'resume') {
    resume = true;
    if (args[1] && !args[1].startsWith('-') && validateName(args[1])) name = args[1];
  }
  return { args, name, resume, noTmux };
}

/**
 * QUOXIDENTITY AS-18: read one host's durable restore record (collector restore points). An answer without a points
 * list (an error body) is thrown, never read as "nothing was running".
 */
export const restoreRecordFetcher = ({ client, orgId = null }) => async (host) => {
  const ep = resolveEndpoint('v1.liveSessions.restorePoints');
  const data = await client.get(ep.path, { service: ep.service, retries: 0, query: { host, ...(orgId ? { org_id: orgId } : {}) } });
  if (!data || typeof data !== 'object' || !Array.isArray(data.points)) throw new Error((data && data.error) || 'the record answer had no points');
  return data.points;
};

/**
 * Owner 2026-11-20 ("SEER is running but has no slot"): the restore's slot calls (core/sessionRestore.js
 * reclaimRecordedSlot). slotRows lists the org's slots (an answer with no list is thrown); takeSlot is the checkout the
 * start hook runs, with take (the same person's renamed or restarted session), never create and never force.
 */
export const restoreSlotDeps = ({ client, orgId = null, host = null }) => ({
  slotRows: async () => {
    const ep = resolveEndpoint('v1.slots.list');
    const data = await client.get(ep.path, { service: ep.service, retries: 0, ...(orgId ? { query: { org_id: orgId } } : {}) });
    const rows = Array.isArray(data) ? data : data && Array.isArray(data.slots) ? data.slots : null;
    if (!rows) throw new Error((data && data.error) || 'the slot list answer had no slots');
    return rows;
  },
  takeSlot: async (slot, session) => {
    const ep = resolveEndpoint('v1.slots.checkout', { name: slot });
    try {
      await client.post(ep.path, { service: ep.service, body: { holder_session: session, holder_kind: 'interactive', host_id: host, org_id: orgId, force: false, create: false, take: true } });
      return { ok: true };
    } catch (e) {
      if (e && e.status === 409) return { ok: false, message: e.detail && e.detail.holder_session ? `slot ${slot} is held by ${e.detail.holder_session}` : `slot ${slot} is held by another session` };
      return { ok: false, message: (e && e.message) || 'failed' };
    }
  },
});

/** `--as` / `--slot` become the preattach request that runGoverned exports as QUOX_PREATTACH_*. */
/**
 * QUOXIDENTITY AS-20 live defect (2026-11-20): `quox sessions status set` inside a session attached as an agent was
 * refused 403 not_own ("registered by another login"); only `--as self` worked. A session setting its OWN status
 * writes as the login itself by default (noActAs: the same identity as --as self), and only when that is refused
 * not_own and this session is attached (resolveActing source 'default') does it try once as the attached agent (a row
 * the agent registered). An explicit --as <agent> / QUOX_AS is sent as given. The body (its own tmux name and pane
 * pids) is never changed, so no retry can reach another session's row. The first refusal is the one reported.
 */
export function statusWriteDeps({ client, auth = null, org = () => null, env = process.env, resolveActing: acting = resolveActing } = {}) {
  const explicit = actingAsName(env);
  const asSelf = !explicit || explicit.toLowerCase() === 'self';
  const withOrg = (q) => (org() ? { ...q, org_id: org() } : q);
  const send = (body, self) => {
    const ep = resolveEndpoint('v1.liveSessions.status.set');
    return client.post(ep.path, { service: ep.service, retries: 0, body: withOrg(body), ...(self ? { noActAs: true } : {}) });
  };
  return {
    asSelf,
    postStatus: async (body) => {
      if (auth) auth.requireAuth();
      if (!asSelf) return send(body, false);
      try {
        return await send(body, true);
      } catch (e) {
        if (!(e && e.status === 403)) throw e;
        let a = null;
        try { a = await acting({ env }); } catch { a = null; }
        if (!a || a.source !== 'default' || !a.name) throw e;
        try { return await send(body, false); } catch { throw e; }
      }
    },
  };
}

export const runClaude = ({ as, slot, ...opts } = {}, over) => gs.runGoverned({
  ...opts,
  program: 'claude',
  ...(as || slot ? { preattach: { agent: as, slot, session: opts.name } } : {}),
}, over);
/**
 * quox wrap <program> [args...]: wrap ANY command. Known programs use their
 * registry entry (so `quox wrap codex` == `quox codex`); unknown ones get the
 * generic tag and attach-based resume hint. Args are passed verbatim.
 */
export function parseRunArgs(raw) {
  let noTmux = false;
  const rest = [];
  for (const a of raw) {
    if (a === '--no-tmux' && rest.length === 0) noTmux = true;
    else rest.push(a);
  }
  const [bin, ...args] = rest;
  return { bin, args, noTmux };
}

export function runRun({ bin, args = [], noTmux = false } = {}, over) {
  const known = ['claude', 'codex'].find((k) => PROGRAMS[k].bin === bin);
  if (known) return gs.runGoverned({ program: known, args, noTmux }, over);
  return gs.runGoverned({ program: 'run', bin, args, noTmux }, over);
}

export const runCodex = (opts, over) => gs.runGoverned({ ...opts, program: 'codex' }, over);
export const runTui = (opts, over) => gs.runGoverned({ ...opts, program: 'tui' }, over);
export const runHelp = gs.runHelp;

/** `quox tui --governed [screen] [--name N]`: the inner command is plain `quox tui [screen]`. */
export function runTuiGoverned({ screen, name, noTmux = false } = {}, over) {
  return runTui({ args: screen ? [screen] : [], name, resume: !!name, noTmux }, over);
}

/** True when --help/-h appears before a bare `--` (after it, flags belong to claude). */
export function wantsWrapperHelp(args) {
  for (const a of args) {
    if (a === '--') return false;
    if (a === '--help' || a === '-h') return true;
  }
  return false;
}

export const CLAUDE_WRAPPER_HELP = `Usage: quox claude [options] [-- claude-args...]

Run Claude Code in a governed tmux session that survives sleep and drops.
All other arguments are passed to claude exactly as given.

quox's own flags (consumed here, not passed to claude):
  --as <agent>    start already attached to a Quox agent
  --slot <name>   start already holding a dev slot
  --no-tmux       run claude directly, without tmux
  --force         with --resume: start a second copy even if that conversation is already running
  -n, --name <n>  name the session (also names the tmux session; claude's own flag)
  --resume <n>    resume the named session (claude's own flag)
  -h, --help      show this help

To pass --help (or any flag) through to claude itself:
  quox claude -- --help`;

export function registerClaudeCommands(program, ctx, over) {
  // `quox claude <args>` behaves exactly like `claude <args>`: every arg is
  // forwarded verbatim. Only --no-tmux is quox's own. Management lives in
  // `quox sessions` so it can never collide with claude's own arguments.
  markForwardsRawArgs(program
    .command('claude'), 'forwards argv after the verb verbatim')
    .description('Run Claude Code (same arguments as claude) in a tmux session that survives sleep and drops')
    .argument('[args...]', 'passed to claude exactly as given (quox adds only --no-tmux, --as, --slot)')
    .addHelpText('after', `
quox's own flags (consumed here, not passed to claude):
  --as <agent>    start already attached to a Quox agent (quox agent attach <agent> at session start)
  --slot <name>   start already holding a dev slot (talk to it from Discord)
  --no-tmux       run claude directly, without tmux
Subcommand: quox claude ls [--json] lists running quox-* tmux sessions.
Claude's own --agent is untouched and passes through to claude.`)
    .helpOption(false)
    .allowUnknownOption()
    .allowExcessArguments()
    .action((_a, _o, cmd) => {
      const raw = (cmd.parent && cmd.parent.rawArgs) || process.argv;
      const i = raw.indexOf('claude', 2);
      const rest = i >= 0 ? raw.slice(i + 1) : [];
      if (wantsWrapperHelp(rest)) { console.log(CLAUDE_WRAPPER_HELP); process.exitCode = 0; return; }
      // `quox claude ls [--json]` lists sessions instead of launching claude.
      if (rest[0] === 'ls' && rest.slice(1).every((a) => a === '--json')) {
        process.exitCode = runClaudeLs({ json: rest.includes('--json') }, over);
        return;
      }
      const parsed = parseClaudeArgs(rest);
      process.exitCode = runClaude(parsed, over);
    });
  markForwardsRawArgs(program
    .command('codex'), 'forwards argv after the verb verbatim')
    .description('Run Codex (same arguments as codex) in a tmux session that survives sleep and drops')
    .argument('[args...]', 'passed to codex exactly as given (quox adds only --no-tmux)')
    .helpOption(false)
    .allowUnknownOption()
    .allowExcessArguments()
    .action((_a, _o, cmd) => {
      const raw = (cmd.parent && cmd.parent.rawArgs) || process.argv;
      const i = raw.indexOf('codex', 2);
      const parsed = parseCodexArgs(i >= 0 ? raw.slice(i + 1) : []);
      process.exitCode = runCodex(parsed, over);
    });
  markForwardsRawArgs(program
    .command('wrap'), 'forwards argv after the verb verbatim')
    .description('Run any program in a governed tmux session: quox wrap <program> [args...]')
    .argument('<program>', 'command name on PATH')
    .argument('[args...]', 'passed to the program exactly as given')
    .helpOption(false)
    .allowUnknownOption()
    .allowExcessArguments()
    .action((_prog, _args, _opts, cmd) => {
      // Two declared arguments => commander passes (program, args, opts, command).
      const raw = (cmd && cmd.parent && cmd.parent.rawArgs) || process.argv;
      const i = raw.indexOf('wrap', 2);
      const rest = i >= 0 ? raw.slice(i + 1) : [];
      // `quox wrap --help` / `-h` (program position only) shows usage instead
      // of being refused as a program name.
      if (rest.length === 0 || rest[0] === '--help' || rest[0] === '-h') {
        cmd.outputHelp();
        return;
      }
      process.exitCode = runRun(parseRunArgs(rest), over);
    });
  const orgOrNull = (auth) => { try { return resolveOrgId(auth, program) || null; } catch { return null; } };
  // Bare `quox sessions`: the org-wide live index (QUOXON J2). Subcommands keep working.
  // AS-2: the overview's live deps. Native busy/idle comes from `claude agents --json` on this
  // host (read-only listing); injected fetchIndex (tests) means no real local reads unless injected.
  const overviewDeps = () => {
    const so = (over && over.sessionsOverview) || {};
    const fetchIndex = so.fetchIndex || (async () => {
      const { client, auth } = ctx;
      auth.requireAuth();
      const ep = resolveEndpoint('v1.sessions.index');
      const org = orgOrNull(auth);
      return client.get(ep.path, { service: ep.service, retries: 0, ...(org ? { query: { org_id: org } } : {}) });
    });
    const real = !so.fetchIndex;
    return {
      ...so,
      fetchIndex,
      native: so.native || (real ? () => readNative() : null),
      roster: so.roster || loadBundledAssistantsRoster(),
      localAgents: so.localAgents || (real ? () => new Set(gatherLocal({ native: () => [] }).sessions.flatMap((x) => x.agents)) : null),
      // AS-5: when the collector is unreachable, bare `quox sessions` shows this host's own view instead of failing.
      local: so.local !== undefined ? so.local : (real ? () => gatherLocal() : null),
      // AS-22: the numbers of the last list shown (names only, ~/.quox/sessions-last-list.json), so N is the row seen.
      lastList: so.lastList !== undefined ? so.lastList : (real ? fileLastList() : null),
      // AS-5: `sessions all` lists saved conversations that are off but resumable (last 14 days).
      saved: so.saved || (real ? () => listSavedConversations() : null),
      liveNames: so.liveNames || (real ? () => gatherLocal({ native: () => [] }).sessions.map((x) => x.name) : null),
      // AS-13: when each session here last did real work (its transcript's last real tool call).
      lastActive: so.lastActive || (real ? (list) => lastActiveFor(list) : null),
      // AS-22: what each row's type is worked out from, read once per listing and only when a type is needed (best
      // effort: a failed read is simply missing): QuoxPlan stream ids, the register's status streams, local overrides.
      streamIds: so.streamIds || (real ? async () => {
        const { client, auth } = ctx;
        auth.requireAuth();
        const rl = resolveEndpoint('quoxplan.roadmaps.list');
        const rms = ((await client.get(rl.path, { service: rl.service, retries: 0 })) || {}).roadmaps || [];
        const ids = [];
        for (const rm of rms.slice(0, 3)) {
          const ep = resolveEndpoint('quoxplan.roadmap.streams.list', { roadmapId: encodeURIComponent(rm.id) });
          const d = await client.get(ep.path, { service: ep.service, retries: 0, query: { lens: 'all' } });
          for (const x of (d && d.streams) || []) if (x && x.id) ids.push(x.id);
        }
        return ids;
      } : null),
      register: so.register || (real ? async () => {
        const { client, auth } = ctx;
        auth.requireAuth();
        const ep = resolveEndpoint('v1.liveSessions.list');
        const org = orgOrNull(auth);
        const d = await client.get(ep.path, { service: ep.service, retries: 0, ...(org ? { query: { org_id: org } } : {}) });
        return (d && d.sessions) || [];
      } : null),
      typeOverrides: so.typeOverrides || (real ? () => readTypeOverrides() : null),
    };
  };
  const typeOpt = (v, prev) => [...(prev || []), v]; // AS-22: --type is repeatable
  const sessions = program.command('sessions')
    .description('What is running, busy or idle (bare); all, peek, connect, kill <name> work on a session, agent or slot name')
    .option('--json', 'print the raw index as JSON')
    .option('--watch', 'refresh every 2 s until Ctrl-C')
    .option('--all', 'show every conversation (default: the 5 most recent plus any working or waiting)')
    .option('--detailed', 'the wide rows: kind, host, agent, slot, up and the Off group (default: number, status, name, last active)')
    .option('--type <type>', 'only these session types: stream, crew, agent or adhoc (repeatable)', typeOpt)
    .addHelpText('after', `
Four words, one example each (a name can be a session, an agent or a slot):
  quox sessions all              what is running, busy or idle, and agents that are off
  quox sessions peek vulcan      its last ${PEEK_DEFAULT} lines, read only, never types
  quox sessions stalls           which are stuck: usage limit, a permission question, quiet while busy
  quox sessions watch            keep checking; alert hitl once when one stalls (--nudge pages idle ones)
  quox sessions rally --idle     nudge every idle session here that holds a slot, once (a y/N first)
  quox sessions connect vulcan   go in; an agent that is off starts after a y/N (wazuh finds WAZUH-AUDIT)
  quox sessions kill vulcan      stop it; its conversation and address are kept
A row number from the list works too: quox sessions connect 3 (a session named 3: quox sessions connect =3)
attach is now only for agent identity: quox agent attach <agent>, quox sessions attach <name> --as <agent>`)
    .action(async (o) => {
      const json = !!o.json || program.opts().output === 'json';
      process.exitCode = await runSessionsOverview({ json, watch: !!o.watch, all: !!o.all, detailed: !!o.detailed, types: o.type || null }, overviewDeps());
    });
  // QUOXIDENTITY AS-22: `quox sessions list` is bare `quox sessions` by name, with --type.
  sessions.command('list').description('The sessions list (the same as bare quox sessions); --type stream|crew|agent|adhoc picks the kinds. Example: quox sessions list --type stream')
    .option('--type <type>', 'only these session types: stream, crew, agent or adhoc (repeatable)', typeOpt)
    .option('--all', 'every type and every conversation')
    .option('--detailed', 'the wide rows')
    .option('--json', 'print the index as JSON (rows carry type)')
    .action(async (o) => {
      const p = sessions.opts();
      const json = !!o.json || !!p.json || program.opts().output === 'json';
      const types = [...(p.type || []), ...(o.type || [])];
      process.exitCode = await runSessionsOverview({ json, all: !!o.all || !!p.all, detailed: !!o.detailed || !!p.detailed, types: types.length ? types : null }, overviewDeps());
    });
  // AS-22: a person's own type for a session, when the automatic one is wrong. Stored on THIS machine only
  // (~/.quox/session-types.json): the register's one per-row write is a session's own status, never another's.
  const typeCmd = sessions.command('type').description('Set or clear a session\'s type by hand (this machine only). Example: quox sessions type set W-17 stream');
  typeCmd.command('set <name> <type>').description('Set a session\'s type: stream, crew, agent or adhoc. Example: quox sessions type set W-17 stream')
    .action((name, type) => { process.exitCode = runTypeOverride('set', name, type, (over && over.sessionsTypes) || {}); });
  typeCmd.command('clear <name>').description('Go back to the automatic type. Example: quox sessions type clear W-17')
    .action((name) => { process.exitCode = runTypeOverride('clear', name, null, (over && over.sessionsTypes) || {}); });
  sessions.command('all').description('Everything running, busy or idle, plus agents that are off. Example: quox sessions all')
    .option('--json', 'print the raw index as JSON')
    .option('--sort <order>', 'idle: longest idle first (by last real tool call)')
    .action(async (o) => {
      const json = !!o.json || !!sessions.opts().json || program.opts().output === 'json';
      process.exitCode = await runSessionsOverview({ json, all: true, offAgents: true, sort: o.sort ?? null }, overviewDeps());
    });
  sessions.command('peek <name>').description('Show the last lines of a session screen, read only. Example: quox sessions peek vulcan')
    .option('--lines <n>', `how many lines (default ${PEEK_DEFAULT})`)
    .option('--json', 'print header and lines as JSON')
    .action(async (arg, o) => {
      const json = !!o.json || !!sessions.opts().json || program.opts().output === 'json';
      const p = await resolveSessionArg('peek', arg, overviewDeps, { quiet: json }); // AS-5: a row number works too
      if (p.code != null) { process.exitCode = p.code; return; }
      process.exitCode = runPeek(p.name, { lines: o.lines, json }, over);
    });
  // quoxai/quox#1819: which quox-* sessions on this host are stuck (usage limit, permission dialog, quiet while busy). Read only.
  sessions.command('stalls').description('Which sessions here are stuck: on the usage limit, waiting on a permission answer, or quiet while busy (read only). Example: quox sessions stalls')
    .option('--quiet-min <n>', `minutes of no screen change before a busy session counts as quiet (default ${QUIET_DEFAULT})`)
    .option('--json', 'print the result as JSON')
    .action(async (o) => {
      const json = !!o.json || !!sessions.opts().json || program.opts().output === 'json';
      process.exitCode = runStalls({ quietMin: o.quietMin, json }, (over && over.sessionsStalls) || undefined);
    });
  // QUOXIDENTITY AS-20 (owner 2026-11-19: "it's just hard to know when everything is tmux, not sure if busy etc."):
  // each session's own small status (status set|show) and one line per session here (progress-report). The module is
  // core/sessionsProgress.js; an injected over.sessionsProgress (tests) replaces every outside read.
  const progressDeps = () => {
    const injected = over && over.sessionsProgress;
    if (injected) return injected;
    const { client, auth } = ctx;
    const org = () => orgOrNull(auth);
    const withOrg = (q) => (org() ? { ...q, org_id: org() } : q);
    const sw = statusWriteDeps({ client, auth, org, env: process.env });
    return {
      hostname: () => osHostname(),
      now: () => new Date(),
      env: process.env,
      local: () => gatherLocal(),
      lastActive: (list) => lastActiveFor(list),
      listRegister: async () => {
        auth.requireAuth();
        const ep = resolveEndpoint('v1.liveSessions.list');
        const d = await client.get(ep.path, { service: ep.service, retries: 0, query: withOrg({}) });
        return (d && d.sessions) || [];
      },
      planStream: async (id) => {
        auth.requireAuth();
        const ep = resolveEndpoint('quoxplan.stream.get', { id: encodeURIComponent(id) });
        return client.get(ep.path, { service: ep.service, retries: 0 });
      },
      stalls: ({ only } = {}) => gatherStalls({ quietMin: QUIET_DEFAULT, only }),
      // Owner 2026-11-20: a session with no task shows its slot's last message (one list read, then one newest
      // message per existing slot, capped in core/sessionsProgress.js readSlotMessages). Read only: no holder_session
      // is sent, so nothing is marked read.
      slots: async () => {
        auth.requireAuth();
        const ep = resolveEndpoint('v1.slots.list');
        const d = await client.get(ep.path, { service: ep.service, retries: 0, query: withOrg({}) });
        const rows = Array.isArray(d) ? d : d && Array.isArray(d.slots) ? d.slots : null;
        if (!rows) throw new Error('the slot list answer had no slots');
        return rows;
      },
      slotMessages: async (name, limit = 1) => {
        auth.requireAuth();
        const ep = resolveEndpoint('v1.slots.messages', { name });
        const d = await client.get(ep.path, { service: ep.service, retries: 0, query: withOrg({ limit }) });
        if (!d || !Array.isArray(d.messages)) throw new Error('unexpected response');
        return d.messages;
      },
      // AS-29 (owner 2026-11-28): the land queue log (core/sessionsProgress.js LAND_LOG_PATH), read only.
      landLog: (path) => readLandLogFile(path),
      postStatus: (body) => sw.postStatus(body),
      report: async () => {
        const payload = gatherReport({ native: () => readNative() });
        if (!payload) return null;
        const ep = resolveEndpoint('v1.liveSessions.report');
        // AS-20: with the status write as the login itself, a missing row is registered by the same login.
        return client.post(ep.path, { service: ep.service, body: withOrg(payload), ...(sw.asSelf ? { noActAs: true } : {}) });
      },
    };
  };
  const withSpawn = (d) => (d.spawnSync ? d : { ...d, spawnSync: realSpawnSync });
  sessions.command('progress-report [names...]').description('How every session here is doing, one block each: busy or idle, x of y stages, task, blocker; blocked on you first (read only). Example: quox sessions progress-report --active')
    .option('--active', `hide sessions idle over ${ACTIVE_IDLE_MIN} minutes`)
    .option('--all', 'also show the quiet sessions (no status, no stream, no slot message, idle), folded into one count by default')
    .option('--compact', 'one line per session (wrapped, never cut)')
    .option('--detailed', 'add each status line and the stall facts (unsent words, quiet while busy)')
    .option('--json', 'print the rows as JSON')
    .action(async (names, o) => {
      const json = !!o.json || !!sessions.opts().json || program.opts().output === 'json';
      // Owner 2026-11-20: one block per session, wrapped to these columns; a stale status dims only on a colour terminal.
      const tty = Boolean(process.stdout.isTTY);
      process.exitCode = await runProgressReport({ names, active: !!o.active, detailed: !!o.detailed || !!sessions.opts().detailed, all: !!o.all || !!sessions.opts().all, json, compact: !!o.compact, width: process.stdout.columns || 80, color: tty && !process.env.NO_COLOR && process.env.QUOX_COLOR !== '0' }, progressDeps()); // AS-20: the parent's --detailed takes the flag first, as --json
    });
  const status = sessions.command('status').description('Each session\'s own small status: stage, stream, task, blocker (set it from inside the session). Example: quox sessions status show VULCAN');
  status.command('set').description('Set THIS session\'s status on its register row (only its own). Example: quox sessions status set --stream QINTEL --task "land the auth fix" --blocker none')
    .option('--stage <xofy>', 'free-text stage like "2 of 5" (shown only when no --stream; up to 40 characters)')
    .option('--stream <id>', 'the QuoxPlan stream: the stage is counted from its phases (DONE of all)')
    .option('--task <text>', 'what it is doing now (up to 200 characters; "" clears)')
    .option('--blocker <text>', 'what it is waiting on (up to 200 characters; none or "" clears)')
    .action(async (o) => {
      process.exitCode = await runStatusSet({ stage: o.stage, stream: o.stream, task: o.task, blocker: o.blocker }, withSpawn(progressDeps()));
    });
  status.command('show [name]').description('Show a session\'s status (no name: this session\'s own), read only. Example: quox sessions status show seer')
    .option('--json', 'print it as JSON')
    .action(async (name, o) => {
      const json = !!o.json || !!sessions.opts().json || program.opts().output === 'json';
      process.exitCode = await runStatusShow(name || null, { json }, withSpawn(progressDeps()));
    });
  // quoxai/quox#1819 slice 2: a foreground watcher over the same stalls. A WRITE leaf: it posts room alerts (limit,
  // quiet) and, with --nudge, pages idle sessions through the /page call. Never types into a session.
  sessions.command('watch [names...]').description('Watch this host\'s sessions: alert a slot once when one stalls (usage limit, quiet while busy); --nudge pages idle ones. Example: quox sessions watch --once')
    .option('--every <sec>', `seconds between checks (default ${WATCH_EVERY_DEFAULT})`)
    .option('--alert <slot>', 'the slot whose room gets the alerts (default hitl)')
    .option('--nudge', 'page an idle session through its slot once ("are you there?"); a person\'s login only')
    .option('--once', 'check once and exit')
    .option('--session <s>', 'the session name the alerts post as (default: $QUOX_STREAM, else watch-<host>)')
    .option('--quiet-min <n>', `minutes of no screen change before a busy session counts as quiet (default ${QUIET_DEFAULT})`)
    .option('--oculus', 'the OCULUS watcher: watch what quox oculus on chose, nothing while it is off')
    .action(async (names, o) => {
      const injected = over && over.sessionsWatch;
      const deps = injected || {
        api: createApi({ client: ctx.client, config: ctx.config, auth: ctx.auth }),
        agentLogin: () => agentLoginNow(), // the same agent-login test attach and kill use
      };
      process.exitCode = await runWatch({ names, every: o.every, alert: o.alert, nudge: !!o.nudge, once: !!o.once, session: o.session, quietMin: o.quietMin, oculus: !!o.oculus }, deps);
    });
  // `quox active [sessions|slots|agents]`: one short summary of who is doing what (QUOXON-1208).
  program.command('active [filter]')
    .description('Who is doing what: one line per active worker, grouped working / waiting on you / idle; filter: sessions, slots, agents')
    .option('--json', 'print the summary as JSON')
    .option('--all', 'show every worker (default: top 10 per group)')
    .option('--lines', 'the older one-line-per-worker layout with state and age columns')
    .action(async (filter, o) => {
      const so = (over && over.sessionsOverview) || {};
      const fetchIndex = so.fetchIndex || (async () => {
        const { client, auth } = ctx;
        auth.requireAuth();
        const ep = resolveEndpoint('v1.sessions.index');
        const org = orgOrNull(auth);
        return client.get(ep.path, { service: ep.service, retries: 0, ...(org ? { query: { org_id: org } } : {}) });
      });
      const json = !!o.json || program.opts().output === 'json';
      const { runActive } = await import('../core/activeSummary.js');
      const fetchSlots = so.fetchSlots || (async () => {
        const { client, auth } = ctx;
        const ep = resolveEndpoint('v1.slots.list');
        const r = await client.get(ep.path, { service: ep.service, retries: 0 });
        return Array.isArray(r) ? r : (r?.slots || r?.data || []);
      });
      process.exitCode = await runActive({ filter: filter || null, json, all: !!o.all, lines: !!o.lines }, { ...so, fetchIndex, fetchSlots });
    });
  sessions.command('heartbeat <tmuxSession>', { hidden: true })
    .description('Heartbeat one wrapped tmux session to the org session index (started by quox claude)')
    .option('--loop', 'keep beating until the tmux session ends')
    .option('--backend <program>', 'claude, codex, ...')
    .option('--agent <agent>', 'agent the session started attached to (--as)')
    .option('--slot <slot>', 'slot the session started holding (--slot)')
    .action(async (name, o) => {
      const { client, auth } = ctx;
      auth.requireAuth();
      const org = orgOrNull(auth);
      const host = osHostname();
      const hb = resolveEndpoint('v1.sessions.heartbeat');
      const en = resolveEndpoint('v1.sessions.end');
      const withOrg = (b) => (org ? { ...b, org_id: org } : b);
      const post = (session) => client.post(hb.path, { service: hb.service, retries: 0, body: withOrg({ host, session }) });
      const end = () => client.post(en.path, { service: en.service, retries: 0, body: withOrg({ host, name }) });
      if (!o.loop) {
        const p = probeTmux(name);
        if (!p) { process.stderr.write(`No tmux session named ${name}.\n`); process.exitCode = 1; return; }
        const r = await post(buildBeat({ probe: p, backend: o.backend, agent: o.agent, slot: o.slot, native: readNative() }));
        process.stdout.write(`Registered ${name} (expires after ${r && r.expires_after_s ? r.expires_after_s : 3 * DEFAULT_INTERVAL_S}s without a beat).\n`);
        return;
      }
      const r = await runHeartbeatLoop({
        tmuxName: name, backend: o.backend || null, agent: o.agent || null, slot: o.slot || null,
        post, end, log: fileLogger(name), lock: pidLock(name), native: () => readNative(),
      });
      process.exitCode = r.exit === 'retired' ? 1 : 0;
    });
  sessions.command('help').description('Show how governed sessions work (also Ctrl-b then h)')
    .option('--wait', 'wait for a key before exiting (used by the popup)')
    .action((o) => {
      process.exitCode = runHelp({ wait: !!o.wait }, over);
    });
  sessions.command('ls').description('List Quox sessions with when each last did real work (--all: the org-wide live register)')
    .option('--all', 'list the org-wide register of live sessions from the collector')
    .option('--json', 'print the rows as JSON (with last_active_at)')
    .option('--sort <order>', 'idle: longest idle first (by last real tool call)')
    .action(async (o) => {
      // The bare overview also has --all, and commander hands `sessions ls --all` to the parent;
      // either spelling means the org-wide register here.
      if (!o.all && !sessions.opts().all) {
        const json = !!o.json || !!sessions.opts().json || program.opts().output === 'json';
        process.exitCode = gs.runLs(over, { json, sort: o.sort ?? null });
        return;
      }
      const { client, auth } = ctx;
      auth.requireAuth();
      const ep = resolveEndpoint('v1.liveSessions.list');
      const data = await client.get(ep.path, { service: ep.service, query: { org_id: resolveOrgId(auth, program) } });
      const rows = (data.sessions || []).map((s) => ({
        NAME: s.name, HOST: s.host, PROGRAM: s.program || '-', TMUX: s.tmux ? 'yes' : 'no',
        SLOT: s.slot || '-', AGENT: s.agent || '-', STREAM: s.stream || '-',
        'LAST-SEEN': s.last_seen_at, LIVE: s.live ? 'yes' : 'no',
      }));
      formatOutput(rows, {
        format: program.opts().output,
        columns: ['NAME', 'HOST', 'PROGRAM', 'TMUX', 'SLOT', 'AGENT', 'STREAM', 'LAST-SEEN', 'LIVE'],
        emptyMessage: 'No sessions registered. Run `quox sessions report` on a dev host.',
        raw: data.sessions || [],
      });
    });
  sessions.command('report').description('Report this host\'s tmux sessions to the org live-session register').action(async () => {
    const { client, auth } = ctx;
    auth.requireAuth();
    const { procInfo } = await import('../core/restoreRecord.js'); // AS-18: cwd + model for the restore record
    const payload = gatherReport({ native: () => readNative(), procInfo: (pid) => procInfo(pid) });
    if (!payload) {
      process.stderr.write('tmux is not installed; nothing to report.\n');
      process.exitCode = 1;
      return;
    }
    const ep = resolveEndpoint('v1.liveSessions.report');
    const data = await client.post(ep.path, {
      service: ep.service,
      body: { ...payload, org_id: resolveOrgId(auth, program) },
    });
    process.stdout.write(`Reported ${payload.sessions.length} session(s) from ${payload.host} (ended ${data.ended ?? 0}).\n`);
  });
  const yesOf = (o) => !!o.yes || !!(program.opts && program.opts().yes);
  // AS-6 (evidence): attach/resume/stop each send one witnessed AEE envelope (core/sessionWitness.js); an injected
  // over.witness (tests) wins; a test over (injected spawnSync) never gets the real client; with no client nothing is sent.
  const withWitness = () => (over && over.spawnSync ? over : { ...(ctx && ctx.client ? { witness: makeSessionWitness(ctx.client) } : {}), ...(over || {}) });
  // AS-6 (live finding 2026-11-13): attach and kill|stop refuse an agent login, as Quoxon does (sessionVerbs.js).
  // ctx.config / ctx.resolveActing are the real login (kuma.js precedent); a test over (injected spawnSync) without
  // them never reads this box's real QUOX_AS or attach.
  const agentLoginNow = async () => {
    const real = !(over && over.spawnSync);
    const acting = (ctx && ctx.resolveActing) || (real ? () => resolveActing({ explicitProfile: Boolean(ctx && ctx.config && ctx.config._explicitProfile) }) : null);
    const who = await sessionsAgentLogin({ config: ctx && ctx.config, resolveActing: acting });
    return okProfileName(who.human) ? who : { ...who, human: null }; // Quoxon's profile-name rule before it reaches argv
  };
  // QUOXIDENTITY AS-13 (owner 2026-11-18): going into a session is `connect`; attach is agent identity.
  sessions.command('connect [name]').description('Go into a live session (a name, a unique part of one, or a row number; none: pick from a list); an agent that is off starts after a y/N. Example: quox sessions connect vulcan')
    .option('--detached', 'start an agent that is off without going in')
    .option('-y, --yes', 'start an agent that is off without asking')
    .action(async (arg, o) => {
      const p = await resolveSessionArg('connect', arg, overviewDeps, { yes: yesOf(o) }); // a row number (never with --yes), or no name: pick one
      if (p.code != null) { process.exitCode = p.code; return; }
      process.exitCode = await runConnectName(p.name, { detached: !!o.detached, yes: yesOf(o) }, { ...withWitness(), agentLogin: await agentLoginNow() });
    });
  sessions.command('attach [name]').description('Now called connect: goes into a live session (quox sessions connect vulcan). With --as it asks a running session to attach as an agent. Example: quox sessions attach HERALD --as xtwitter')
    .option('--detached', 'start an agent that is off without going in')
    .option('-y, --yes', 'start an agent that is off without asking')
    .option('--as <agent>', 'do not go in: ask the running session to attach as this agent (a typed request to the slot it holds)')
    .option('--takeover', 'with --as: the request also asks the session to take the agent over from any session that holds it now')
    .action(async (arg, o) => {
      const p = await resolveSessionArg('attach', arg, overviewDeps, { yes: yesOf(o) }); // AS-5: a row number (never with --yes), or no name: pick one
      if (p.code != null) { process.exitCode = p.code; return; }
      // AS-13: --as posts a typed attach request (attach_request: { agent }) to the session's slot; the server sets
      // the author from the credential. A test over without a client never reaches the real collector.
      const sendAttachRequest = ctx && ctx.client ? async ({ slot, agent, takeover }) => {
        const ep = resolveEndpoint('v1.slots.say', { name: slot });
        return ctx.client.post(ep.path, { service: ep.service, body: { attach_request: { agent, ...(takeover === true ? { takeover: true } : {}) }, org_id: resolveOrgId(ctx.auth, program) } });
      } : undefined;
      process.exitCode = await runAttachName(p.name, { detached: !!o.detached, yes: yesOf(o), as: o.as ?? null, takeover: o.takeover === true }, { ...(sendAttachRequest ? { sendAttachRequest } : {}), ...withWitness(), agentLogin: await agentLoginNow() });
    });
  sessions.command('start <name>').description('Start a governed session in the background, attached as an agent and holding a slot, and confirm it is up. Example: quox sessions start HERALD --as xtwitter')
    .option('--as <agent>', 'start it attached as this agent')
    .option('--slot <slot>', 'the slot it holds (default: the name in lower case)')
    .option('--no-slot', 'hold no slot')
    .option('-y, --yes', 'start without asking')
    .action(async (name, o) => {
      process.exitCode = await runStartName(name, { as: o.as || null, slot: o.slot, yes: yesOf(o) }, { ...withWitness(), agentLogin: await agentLoginNow() });
    });
  sessions.command('restart <name>').description('Stop a running session and resume the same conversation, with the same agent and slot, and confirm it is up. Example: quox sessions restart HERALD')
    .option('-y, --yes', 'restart without asking')
    .action(async (name, o) => {
      const agentLogin = await agentLoginNow();
      // AS-18: off but in the restore record -> restart offers restore (the same engine as `quox sessions restore`).
      const restoreBox = async () => {
        const { restoreDefaults } = await import('../core/sessionRestore.js');
        const so = (over && over.sessionsRestore) || {};
        const fetchRecord = so.fetchRecord || (ctx && ctx.client && typeof ctx.client.get === 'function' ? restoreRecordFetcher({ client: ctx.client, orgId: orgOrNull(ctx.auth) }) : null);
        const slotDeps = ctx && ctx.client && typeof ctx.client.get === 'function' ? restoreSlotDeps({ client: ctx.client, orgId: orgOrNull(ctx.auth), host: osHostname() }) : {};
        return restoreDefaults({ fetchIndex: null, fetchRecord, ...slotDeps, ...withWitness(), agentLogin, ...so });
      };
      const restorePlanRow = async (n) => {
        const d = await restoreBox();
        const { plan } = await d.gather();
        return plan.rows.find((r) => r.name.toLowerCase() === String(n).toLowerCase()) || null;
      };
      const restoreRun = async (n) => {
        const { runRestore } = await import('../core/sessionRestore.js');
        return runRestore({ names: [n], yes: true }, await restoreBox());
      };
      process.exitCode = await runRestartName(name, { yes: yesOf(o) }, { ...withWitness(), agentLogin, restorePlanRow, restoreRun });
    });
  // QUOXIDENTITY AS-19 (owner OK 2026-11-18, "wake everyone"): one nudge to every running session here that holds a
  // slot, through the same page call `sessions watch --nudge` uses. A WRITE leaf; a person only (fails closed), one y/N,
  // at most one rally per 10 minutes per host. Never types into a session.
  sessions.command('rally [message...]').description('Nudge every running session here that holds a slot (or only idle ones) to pick up its next step. Example: quox sessions rally --idle')
    .option('--idle [min]', `only sessions whose last real tool call is older than this many minutes (default ${RALLY_IDLE_DEFAULT})`)
    .option('--session <s>', 'who the nudge says it is from (default: $QUOX_STREAM, else rally-<host>)')
    .option('-y, --yes', 'nudge without asking')
    .action(async (message, o) => {
      let idle = o.idle;
      let words = Array.isArray(message) ? message : [];
      if (typeof idle === 'string' && !/^\d+$/.test(idle)) { words = [idle, ...words]; idle = true; } // `--idle wake up`: the word is the message
      const deps = (over && over.sessionsRally) || {
        api: createApi({ client: ctx.client, config: ctx.config, auth: ctx.auth }),
        agentLogin: () => agentLoginNow(), // the same agent-login test start and attach use
      };
      process.exitCode = await runRally({ idle, message: words.length ? words : null, yes: yesOf(o), session: o.session || null }, deps);
    });
  sessions.command('kill <name>').alias('stop').description('Stop a session; its conversation and address are kept. Example: quox sessions kill vulcan')
    .option('-y, --yes', 'stop without asking')
    .action(async (arg, o) => {
      const p = await resolveSessionArg('kill', arg, overviewDeps, { yes: yesOf(o) }); // AS-5: a row number works too, never with --yes
      if (p.code != null) { process.exitCode = p.code; return; }
      process.exitCode = await runStopName(p.name, { yes: yesOf(o) }, { ...withWitness(), agentLogin: await agentLoginNow() });
    });
  // Owner 2026-11-16 (a reboot killed ~21 sessions): what was running before the last boot, what to bring back, and
  // start the ticked ones detached (core/sessionRestore.js, the one engine for the CLI, Quoxon /restore and chat).
  const restoreAction = async (names, o) => {
    const { runRestore, restoreDefaults } = await import('../core/sessionRestore.js');
    const json = !!o.json || !!sessions.opts().json || program.opts().output === 'json';
    const hours = o.hours != null ? Number.parseFloat(o.hours) : undefined;
    const parallel = o.parallel != null ? Number.parseInt(o.parallel, 10) : undefined;
    const stagger = o.stagger != null ? Number.parseFloat(o.stagger) : undefined;
    if ((hours !== undefined && !(hours > 0 && hours <= 24 * 30)) || (parallel !== undefined && !(parallel >= 1 && parallel <= 4)) || (stagger !== undefined && !(stagger >= 0 && stagger <= 300))) {
      process.stdout.write('--hours takes 1 to 720, --parallel 1 to 4 and --stagger 0 to 300.\n');
      process.exitCode = 2;
      return;
    }
    const so = (over && over.sessionsRestore) || {};
    const ov = overviewDeps();
    const readOnly = json || !!o.dryRun;
    // AS-18: the durable record for this host (a test over without a real client never reaches the collector).
    const fetchRecord = so.fetchRecord || (ctx && ctx.client && typeof ctx.client.get === 'function' ? restoreRecordFetcher({ client: ctx.client, orgId: orgOrNull(ctx.auth) }) : null);
    // owner 2026-11-20: the recorded slot is re-taken under the session's current name (never on a read)
    const slotDeps = !readOnly && ctx && ctx.client && typeof ctx.client.get === 'function' ? restoreSlotDeps({ client: ctx.client, orgId: orgOrNull(ctx.auth), host: osHostname() }) : {};
    const d = restoreDefaults({
      fetchIndex: ov.fetchIndex, fetchRecord, hours, ...slotDeps, ...(stagger !== undefined ? { staggerMs: Math.round(stagger * 1000) } : {}), ...withWitness(),
      // a read (--json, --dry-run) needs no identity check; acting does (only a person restores)
      agentLogin: readOnly ? { agent: false } : await agentLoginNow(),
      ...so,
    });
    process.exitCode = await runRestore({
      json, dryRun: !!o.dryRun, yes: yesOf(o), last: !!o.last, only: o.only, exclude: o.skip, fresh: o.fresh, resume: o.resume, parallel,
      names: Array.isArray(names) ? names : [], all: !!o.all,
    }, d);
  };
  const restoreOptions = (c) => c
    .option('-y, --yes', 'take the suggested (✔) rows without the checklist')
    .option('--only <names>', 'restore just these (comma separated)')
    .option('--skip <names>', 'leave these out')
    .option('--fresh <names>', 'start these as a new conversation pointed at their handover')
    .option('--resume <names>', 'resume these conversations')
    .option('--last', 'the same choices as the last restore')
    .option('--hours <n>', 'how long before the boot a session must have been active (default 24)')
    .option('--parallel <n>', 'how many start at once (default 2, max 4)')
    .option('--all', 'every session that was running and has something to start from')
    .option('--stagger <s>', 'seconds between starts (default 20)')
    .option('--dry-run', 'show what would start, start nothing')
    .option('--json', 'print the plan as JSON, start nothing')
    .action(restoreAction);
  // Owner 2026-11-16 20:23Z: the core set, the sessions that should always run (NAME upper case, slot = name lower case).
  sessions.command('core [action] [name]').description('Your core sessions (always running; quox restore ticks them): list, add NAME [--agent id], remove NAME, suggest. Example: quox sessions core add VULCAN --agent forge')
    .option('--agent <id>', 'the agent to attach (add)')
    .option('--json', 'print the core set as JSON')
    .action(async (action, name, o) => {
      const rc = await import('../core/restoreCore.js');
      const so = (over && over.sessionsCore) || {};
      const io = { fs: so.fs, path: so.path };
      const write = so.write || ((s) => process.stdout.write(s));
      const roster = so.roster || loadBundledAssistantsRoster();
      const core = rc.loadCore(io);
      const act = String(action || 'list').toLowerCase();
      if (act === 'list' || act === 'ls') {
        if (o.json || program.opts().output === 'json') { write(`${JSON.stringify(core, null, 2)}\n`); return; }
        const live = new Set((so.live ? so.live() : gatherLocal({ native: () => [] }).sessions.map((x) => x.name)).map((n) => String(n).toLowerCase()));
        write(`${rc.coreLines(core, { live, roster }).join('\n')}\n`);
        return;
      }
      if (act === 'suggest') {
        const s = rc.suggestCore(core.sessions, roster);
        write(`${s.length ? s.map((e) => `  ${e.name.padEnd(20)} agent ${e.agent} · slot ${e.slot}   quox sessions core add ${e.name} --agent ${e.agent}`).join('\n') : 'No more suggestions: every agent is in your core set.'}\n`);
        return;
      }
      if (act !== 'add' && act !== 'remove' && act !== 'rm') { write('Usage: quox sessions core [list | add NAME [--agent id] | remove NAME | suggest]\n'); process.exitCode = 2; return; }
      const who = so.agentLogin || await agentLoginNow();
      if (who && who.agent) { write('Not done: this login is an agent, and only a person sets their core sessions. Use your own login.\n'); process.exitCode = 1; return; }
      const r = act === 'add' ? rc.addCore(core.sessions, name, o.agent || null) : rc.removeCore(core.sessions, name);
      if (!r.ok) { write(`${r.line}\n`); process.exitCode = 2; return; }
      rc.saveCore(r.sessions, io);
      write(`${r.line}\n`);
    });
  restoreOptions(sessions.command('restore [names...]')
    .description('After a reboot: what was running, what to bring back, and start them detached, each resumed by its exact conversation. Example: quox sessions restore VULCAN SEER'));
  restoreOptions(program.command('restore [names...]')
    .description('Same as quox sessions restore: bring back the sessions a reboot stopped. Example: quox restore --all --dry-run'));
}
