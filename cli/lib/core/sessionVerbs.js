/**
 * QUOXIDENTITY Agent Sessions (AS-3): `quox sessions peek|attach|kill <name>`.
 * <name> goes through the one resolver (sessionResolve.js). peek is read-only:
 * it only runs `tmux capture-pane -p`, never send-keys, never a focus change.
 * attach can start an agent that is off (after a y/N, or --detached).
 * kill ends the process; the conversation and the slot address stay.
 */
import os from 'node:os';
import path from 'node:path';
import { statSync as realStatSync } from 'node:fs';
import readline from 'node:readline';
import { spawnSync as realSpawnSync } from 'node:child_process';
import { PREFIX, validateName, startDetached, resumeHintFor, programOf, bareName } from './governedSession.js';
import { gatherLocal, resolveSessionName, resolveLooseSession, slotOf } from './sessionResolve.js';
import { formatAge } from './claudeLs.js';
import { startHeartbeat as realStartHeartbeat } from './sessionHeartbeat.js';
import { findSavedConversation, RESUMABLE_NAME, SESSION_ID } from './savedConversations.js';
import { applyFooter, backKey, exitWords, sessionExitCommand } from './sessionFooter.js';
import { targetKindOf } from './sessionWitness.js';
import { attachHandover, readTmuxVersion, popupFailed } from './attachHandover.js';

export const PEEK_DEFAULT = 40;
export const PEEK_MAX = 500;

const glyph = (verb, result) => `Ⓠ QUOX │ ${verb} │ ${result}`;

async function askTTY(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = await new Promise((resolve) => {
      rl.question(`${question} `, resolve);
      rl.once('close', () => resolve(''));
    });
    return /^y(es)?$/i.test(String(a).trim());
  } finally {
    rl.close();
  }
}

function defaults(over = {}) {
  const injected = !!over.spawnSync;
  return {
    spawnSync: realSpawnSync,
    env: process.env,
    hostname: () => os.hostname(),
    now: () => new Date(),
    write: (s) => process.stdout.write(s),
    isTTY: !!(process.stdin.isTTY && process.stdout.isTTY),
    ask: askTTY,
    // Tests inject spawnSync; then nothing reads this box's real kits or slots unless injected too.
    // AS-5: saved(name) -> the saved Claude conversation called name, or null (savedConversations.js).
    // VULCAN (AS-5): isDir(p) -> is p a directory (stat); tests inject it, the absolute-path rule is never injectable.
    // AS-6: sessionExit() -> is the `/session exit` Claude command installed here (sessionFooter.js); tests inject it.
    // AS-6 (evidence): witness(info) -> Promise, the one AEE envelope for an attach/resume/stop (sessionWitness.js).
    // The CLI wiring passes the real one (it holds the client); the default sends nothing.
    witness: async () => false,
    // AS-6: reexec(argv, env) -> exit code, re-running quox as the person after their yes; tests inject it.
    reexec: injected ? () => 1 : realReexec,
    ...(injected ? { attachAgents: () => [], held: () => ({}), startHeartbeat: () => {}, saved: () => null, isDir: () => true, sessionExit: () => false } : { startHeartbeat: realStartHeartbeat, saved: (n) => findSavedConversation(n), isDir: statIsDir, sessionExit: () => sessionExitCommand() }),
    ...over,
  };
}

function statIsDir(p) {
  try { return realStatSync(p).isDirectory(); } catch { return false; }
}

/** VULCAN (AS-5): a resume runs in cwd only when it is an absolute path to a directory that exists now. */
export function cwdUsable(cwd, isDir = statIsDir) {
  if (typeof cwd !== 'string' || !cwd || !path.isAbsolute(cwd)) return false;
  try { return !!isDir(cwd); } catch { return false; }
}

/** VULCAN (AS-5): null, or the plain line refusing to resume a saved conversation whose folder is gone. */
export function resumeRefusal(t, over) {
  if (!t || !t.saved) return null;
  const d = defaults(over);
  if (cwdUsable(t.saved.cwd, d.isDir)) return null;
  return `Cannot resume ${t.label || t.name}: its folder ${t.saved.cwd} is gone.`;
}

/** Last n rows of a capture, trailing blank rows (the empty bottom of the pane) dropped. */
export function trimCapture(out, n = PEEK_DEFAULT) {
  const rows = String(out || '').replace(/\r/g, '').split('\n');
  while (rows.length && rows[rows.length - 1].trim() === '') rows.pop();
  return rows.slice(-n);
}

/**
 * Resolve <name> against this box. An exact live tmux name wins outright (the
 * old `sessions attach NAME` contract); otherwise the shared resolver.
 * AS-13 loose (connect, peek): a name that resolves to nothing, and is not a saved conversation, may still be a
 * unique prefix or name part of a live session (WAZUH -> WAZUH-AUDIT); several is ambiguous (sessionResolve.js).
 * -> { L, r, s } where s is the local session record when one resolved.
 */
function locate(input, d, { loose = false } = {}) {
  const L = gatherLocal(d);
  let r;
  if (validateName(input)) {
    const has = d.spawnSync('tmux', ['has-session', '-t', '=' + PREFIX + input], { stdio: 'ignore' });
    if (has && has.status === 0) {
      const s = L.sessions.find((x) => x.name === input);
      r = { kind: 'session', session: input, agent: (s && s.agents[0]) || null, via: 'session' };
    }
  }
  if (!r) r = resolveSessionName(input, L);
  if (loose && (r.kind === 'none' || r.kind === 'agent') && !savedNamed(input, d)) r = resolveLooseSession(input, L);
  const s = r.kind === 'session' ? (L.sessions.find((x) => x.name === r.session) || { name: r.session, tmux: PREFIX + r.session, agents: [], status: null }) : null;
  return { L, r, s };
}

/** An exact saved conversation name beats a loose live match (connect resumes it). Best effort. */
function savedNamed(input, d) {
  try { return Boolean(validateName(input) && d.saved(input)); } catch { return false; }
}

/** AS-5: the same lookup for Quoxon (`/sessions peek|attach|connect|kill`), with the same injectable deps. -> { L, r, s }. */
export function locateSession(input, over, opts) {
  return locate(input, defaults(over), opts);
}

/** Print why <name> did not land on a running session. Returns the exit code. */
function explain(input, r, d, { verb }) {
  if (r.kind === 'invalid') {
    d.write(`"${input}" is not a session name. Use letters, digits, dot, underscore or hyphen.\n`);
    return 2;
  }
  if (r.kind === 'ambiguous') {
    d.write(`${glyph(`${verb} ${input}`, 'matches more than one')}\nWhich one? ${r.options.join(', ')}\n`);
    return 1;
  }
  if (verb === 'connect' && r.kind !== 'agent') { // AS-13 (owner): name the close ones, never a command to paste
    const close = r.suggestions && r.suggestions.length ? ` Close ones: ${r.suggestions.join(', ')}.` : '';
    d.write(`${glyph(`connect ${input}`, 'no match')}\nNothing called ${input} is running here.${close} Nothing was done.\n`);
    return 1;
  }
  if (r.kind === 'agent') {
    d.write(`${r.label} is not running. Start it: quox sessions attach ${r.agent}\n`);
    return 1;
  }
  const hint = r.suggestions && r.suggestions.length ? ` Did you mean: ${r.suggestions.join(', ')}?` : '';
  d.write(`No session, agent or slot called ${input}.${hint} See: quox sessions all\n`);
  return 1;
}

/** AS-5: the same "why not" lines for Quoxon. Writes through over.write; returns the exit code. */
export function explainMiss(input, r, verb, over) {
  return explain(input, r, defaults(over), { verb });
}

/** `quox sessions peek <name> [--lines N] [--json]`: header, then the tail of its screen. */
export function runPeek(input, { lines, json = false } = {}, over) {
  const d = defaults(over);
  const n = Math.min(PEEK_MAX, Math.max(1, Number.parseInt(lines, 10) || PEEK_DEFAULT));
  const { r, s } = locate(input, d, { loose: true }); // AS-13: peek WAZUH reads WAZUH-AUDIT
  if (!s) return explain(input, r, d, { verb: 'peek' });
  const cap = d.spawnSync('tmux', ['capture-pane', '-p', '-t', `=${s.tmux}:`, '-S', `-${n}`], { encoding: 'utf8' });
  if (!cap || cap.error || cap.status !== 0) {
    d.write(`Could not read the screen of ${s.name} (tmux capture-pane exit ${cap && cap.status}).\n`);
    return 1;
  }
  const rows = trimCapture(cap.stdout, n);
  const host = d.hostname();
  const nowS = d.now().getTime() / 1000;
  const uptime = s.created ? Math.max(0, Math.round(nowS - s.created)) : null;
  const agent = r.agent || (s.agents && s.agents[0]) || null;
  if (json) {
    d.write(JSON.stringify({ name: s.name, tmux: s.tmux, agent, status: s.status || null, uptime_s: uptime, host, lines: rows }, null, 2) + '\n');
    return 0;
  }
  const bits = [s.status || 'running', agent ? `agent ${agent}` : null, uptime != null ? `up ${formatAge(uptime)}` : null, host].filter(Boolean);
  d.write(`${glyph(`peek ${s.name}`, bits.join(' · '))}\n${rows.join('\n')}\n`);
  return 0;
}

function enter(s, d, verb = 'attach') {
  let exitCmd = false;
  try { exitCmd = d.sessionExit() || false; } catch { exitCmd = false; }
  const w = exitWords(exitCmd); // the exact form: /session exit, or /<plugin>:session exit for a plugin-only copy
  // AS-28 (quox#2016): inside tmux a popup runs a nested attach, so the plain Ctrl-b d brings the person back here
  // with their own client untouched; tmux older than 3.2 (or a popup that fails at once) falls back to switch-client.
  const version = d.env.TMUX ? (typeof d.tmuxVersion === 'function' ? safeCall(d.tmuxVersion) : readTmuxVersion(d.spawnSync)) : null;
  const plan = attachHandover(s.tmux, d.env, { version });
  if (!plan) { d.write(`Could not attach: ${s.tmux} is not a session name Quox goes into.\n`); return 2; }
  const go = (p, mode) => {
    if (p.notice) d.write(`${p.notice}\n`); // the right key, in one plain line, before a switch-client
    d.write(`${glyph(`${verb} ${s.name}`, `${backKey({ inTmux: mode === 'switch' })}${w ? ` or ${w}` : ''} to come back`)}\n`);
    applyFooter(d.spawnSync, s.tmux, { inTmux: mode === 'switch', exitCmd }); // AS-6: the way back stays on screen while inside
    const t0 = Date.now();
    const r = d.spawnSync('tmux', p.args, { stdio: 'inherit' }); // exact =quox-NAME, never a prefix match
    return { r, ms: Date.now() - t0 };
  };
  let { r, ms } = go(plan, plan.mode);
  if (plan.mode === 'popup' && plan.fallback && popupFailed(r, ms)) ({ r } = go(plan.fallback, 'switch'));
  if (r && r.error) {
    d.write(`Could not attach: ${r.error.message || r.error.code}\n`);
    return 1;
  }
  return r && typeof r.status === 'number' ? r.status : 0;
}
function safeCall(f) { try { return f() || null; } catch { return null; } }

/**
 * AS-5: what attach would start for a name that is not running. -> null (nothing it can start: explain why)
 *  | { name, label, agent, saved } where saved is the saved conversation to resume, or null (a new one, agents only).
 */
function startTarget(input, r, d, native = []) {
  const lookup = (n) => { try { return n ? d.saved(n) : null; } catch { return null; } };
  let t = null;
  if (r.kind === 'agent') {
    const saved = lookup(r.label) || (r.agent !== r.label ? lookup(r.agent) : null);
    t = { name: validateName(r.label) ? r.label : r.agent, label: r.label, agent: r.agent, saved };
  } else if (r.kind === 'none') {
    const saved = lookup(input);
    t = saved ? { name: saved.name, label: saved.name, agent: null, saved } : null;
  }
  if (!t) return null;
  // One process per conversation: a claude already running it outside a quox tmux session (claude agents --json
  // lists it by name or session id) is never started a second time.
  const lc = (v) => String(v || '').toLowerCase();
  const live = (Array.isArray(native) ? native : []).find((n) => n && ((n.name && lc(n.name) === lc(t.name)) || (t.saved && n.sessionId && n.sessionId === t.saved.sessionId)));
  return live ? { ...t, running: { pid: live.pid ?? null } } : t;
}

/** The line for a start target that is already running outside a quox tmux session. */
export const runningElsewhereLine = (t) => `${t.label} is already running${t.running && t.running.pid ? ` (pid ${t.running.pid})` : ''} outside a quox tmux session. Nothing was done here; use the terminal it runs in.`;

/** AS-5: the same lookup for Quoxon. -> null | { name, label, agent, saved, running? }. */
export function startTargetFor(input, r, over, native) {
  return startTarget(input, r, defaults(over), native);
}

/** AS-5: the y/N question for a start, the same words in the CLI and in Quoxon (Quoxon drops the [y/N]). */
export function startQuestion(t, nowMs) {
  if (t.saved) return `${t.label} is off. Resume its conversation (last active ${formatAge(Math.max(0, nowMs - t.saved.lastActive) / 1000)} ago)?`;
  return `${t.label} is off. Start a new conversation?`;
}

export const unsafeResumeLine = (name) => `"${name}" is not a session name here: use letters, digits, - and _ only. Nothing was done.`;

/**
 * AS-6 (evidence): one witnessed envelope per human act, AFTER the yes, bounded (sessionWitness.js), awaited so an
 * attach is witnessed before the terminal is handed over. Never throws; a failed witness never stops the act.
 */
async function witnessAct(d, info) {
  try { await d.witness({ host: safeHost(d), ...info }); } catch { /* best effort */ }
}
function safeHost(d) {
  try { return d.hostname(); } catch { return null; }
}

/**
 * AS-6 (live finding 2026-11-13): attach and kill|stop are acts by a person at their own terminal, as Quoxon's
 * sessionActRefusal rules for /sessions. The CLI uses Quoxon's agent-login test (quoxon/main.js: the active profile is
 * a resident login, which `--as self` does not change) and also treats acting as an agent (`--as NAME`, an inherited
 * QUOX_AS, this session's attach; the one resolveActing the client uses) as an agent login.
 * -> { agent, human, acting } (human = a signed-in person profile here, for the hint; acting = the agent acted as).
 */
export async function sessionsAgentLogin({ config, resolveActing } = {}) {
  const residents = new Set(((config && config.listResidentProfiles && config.listResidentProfiles()) || []).map((r) => r.name));
  const active = config && config.getActiveProfileName ? config.getActiveProfileName() : null;
  let acting = null;
  try { acting = resolveActing ? ((await resolveActing()) || {}).name || null : null; } catch { acting = null; }
  const human = (((config && config.listProfiles && config.listProfiles()) || []).find((p) => p.loggedIn && !residents.has(p.name)) || {}).name || null;
  return { agent: Boolean((active && residents.has(active)) || acting), human, acting };
}
/** Quoxon's refusal words, for the CLI. verb: attach | connect | kill | stop. */
export function agentRefusalLine({ verb = 'attach', name = '', human = null, acting = null } = {}) {
  const v = verb === 'attach' || verb === 'connect' ? verb : 'kill';
  return `Not done: this login is an agent, and only a person can ${v === 'kill' ? 'stop' : 'go into'} ${name || 'a session'}. `
    + `Use your own login (quox -p ${human || '<human>'}${acting ? ' --as self' : ''} sessions ${v} ${name}).`;
}
/** AS-6: the offer an agent login makes on a TTY when a person profile is signed in here (Quoxon's "Restart as you"). */
export const asYouQuestion = (human) => `This login is an agent. Do it as you (${human})? [y/N]`;
/** The same verb re-run as the person: their own login, never the agent's acting identity. flags: only what was typed. */
export function asYouArgv({ verb, name, human, acting = null, flags = [] }) {
  return ['-p', human, ...(acting ? ['--as', 'self'] : []), 'sessions', verb === 'attach' || verb === 'connect' ? verb : 'kill', String(name), ...flags];
}
function asYouEnv(env) {
  const e = { ...(env || {}) };
  delete e.QUOX_AS; delete e.QUOX_AS_FLAG; // an inherited agent attach must not follow the person's re-run
  return e;
}
function realReexec(argv, env) {
  const r = realSpawnSync(process.execPath, [process.argv[1], ...argv], { stdio: 'inherit', env });
  return r && typeof r.status === 'number' ? r.status : 1;
}
/**
 * An agent login: on a TTY with a person profile here, ask once to do it as them (--yes never answers this; it only
 * answers the verb's own y/N in the re-run); y re-runs the verb as that profile. Otherwise Quoxon's refusal.
 * -> null (a person: go on) | exit code.
 */
async function refuseAgent(d, verb, input, flags = []) {
  const raw = d.agentLogin;
  const a = raw && typeof raw === 'object' ? raw : { agent: Boolean(raw) };
  if (!a.agent) return null;
  const name = String(input ?? '');
  if (a.human && d.isTTY && !name.startsWith('-')) {
    const ok = await d.ask(asYouQuestion(a.human));
    if (ok) return d.reexec(asYouArgv({ verb, name, human: a.human, acting: a.acting || null, flags }), asYouEnv(d.env));
  }
  d.write(`${agentRefusalLine({ verb, name, human: a.human || null, acting: a.acting || null })}\n`);
  return 1;
}

/**
 * QUOXIDENTITY AS-13 (owner order + VULCAN design): `quox sessions attach <NAME> --as <agent>` asks a RUNNING session
 * to attach as an agent without going in or typing into it (never tmux send-keys): a typed attach request is posted to
 * the slot the session holds (d.sendAttachRequest({ slot, agent })), and the session runs quox agent attach itself.
 * A person's act only, failing closed like sessions start. -> 0 sent, 1 refused, 2 bad input.
 */
async function runAttachRequest(input, as, d, takeover = false) {
  const name = String(input ?? '');
  const login = d.agentLogin;
  if (!login || typeof login !== 'object' || login.agent !== false) { // fails closed: unknown is an agent
    d.write(`Not sent: this login is an agent (or could not be told apart from one), and only a person can ask ${name || 'a session'} to attach as an agent. Use your own login${login && typeof login === 'object' && login.human ? ` (quox -p ${login.human} sessions attach ${name} --as ${as})` : ''}.\n`);
    return 1;
  }
  if (typeof as !== 'string' || !START_ID_RE.test(as)) { d.write(`"${as}" is not an agent id: letters, digits, - and _ only. Nothing was sent.\n`); return 2; }
  const { L, r, s } = locate(input, d);
  if (!s) {
    if (r.kind === 'invalid') return explain(input, r, d, { verb: 'attach' });
    d.write(`${r.label || name} is not running, so there is no session to ask. Nothing was sent. Start it attached instead: quox sessions start ${name} --as ${as}\n`);
    return 1;
  }
  const slot = slotOf(L.held, s.name);
  if (!slot) { d.write(`${s.name} holds no slot, so there is nowhere to send the request. Nothing was sent.\n`); return 1; }
  if (typeof d.sendAttachRequest !== 'function') { d.write('Not sent: no way to reach the collector from here.\n'); return 1; }
  try {
    await d.sendAttachRequest({ slot, agent: as, ...(takeover === true ? { takeover: true } : {}) }); // VULCAN: takeover is the person's typed call
  } catch (err) {
    d.write(`Not sent: ${(err && err.message) || 'the request failed'}${err && err.status ? ` (${err.status})` : ''}.\n`);
    return 1;
  }
  d.write(`${glyph(`attach ${s.name} --as ${as}`, 'asked ✔')}\nAsked ${s.name} (slot ${slot}) to attach as ${as}; it runs quox agent attach itself.${takeover === true ? ' It asked for a take-over: taking it over from any session that holds it now.' : ''}\n`);
  return 0;
}

/** `quox sessions attach <name> [--detached] [--yes] [--as <agent> [--takeover]]`. Without --as: the old word for connect. */
export async function runAttachName(input, { detached = false, yes = false, as = null, takeover = false } = {}, over) {
  const d = defaults(over);
  if (takeover === true && (as === null || as === undefined)) { d.write('--takeover only goes with --as <agent> (it asks the session to take that agent over). Nothing was done.\n'); return 2; }
  if (as !== null && as !== undefined) return runAttachRequest(input, as, d, takeover === true); // AS-13: never goes in
  return goInto(input, { detached, yes }, d, 'attach');
}

/**
 * QUOXIDENTITY AS-13 (owner 2026-11-18): `quox sessions connect <name> [--detached] [--yes]` goes into a session, what
 * `sessions attach <name>` did: the same agent-login refusal, the same y/N for something that is off, the same witness.
 * 'attach' now means agent identity only. The name is loose: case-insensitive, then a unique prefix or name part of a
 * live session (WAZUH -> WAZUH-AUDIT); several: which one; none: the close ones, never a command to paste.
 */
export async function runConnectName(input, { detached = false, yes = false } = {}, over) {
  return goInto(input, { detached, yes }, defaults(over), 'connect');
}

async function goInto(input, { detached, yes }, d, verb) {
  const refused = await refuseAgent(d, verb, input, [...(detached ? ['--detached'] : []), ...(yes ? ['--yes'] : [])]); // before any ask, tmux call or witness; --yes never bypasses it
  if (refused !== null) return refused;
  const { L, r, s } = locate(input, d, { loose: verb === 'connect' });
  if (s) {
    if (detached) { d.write(`${glyph(`start ${s.name}`, 'already running')}\n`); return 0; }
    await witnessAct(d, { act: 'attach', name: s.name, program: programOf(s.name), targetKind: targetKindOf(r) });
    return enter(s, d, verb);
  }
  const t = startTarget(input, r, d, L.native);
  if (!t) return explain(input, r, d, { verb });
  if (t.running) { d.write(`${runningElsewhereLine(t)}\n`); return 1; }
  // A resumed conversation becomes the tmux target =quox-NAME: nothing tmux reads as target syntax.
  if (t.saved && !RESUMABLE_NAME.test(t.name)) { d.write(`${unsafeResumeLine(t.name)}\n`); return 2; }
  const gone = resumeRefusal(t, d);
  if (gone) { d.write(`${gone}\n`); return 1; }
  const { name } = t;
  if (!detached && !yes) {
    if (!d.isTTY) {
      d.write(t.saved
        ? `${t.label} is off. No terminal to answer y/N here: re-run with --yes to resume and enter it, or --detached to resume it in the background.\n`
        : `${t.label} is not running. No terminal to answer y/N here: re-run with --yes to start and enter it, or --detached to start it in the background.\n`);
      return 2;
    }
    const ok = await d.ask(`${startQuestion(t, d.now().getTime())} [y/N]`);
    if (!ok) { d.write('Not started.\n'); return 1; }
  }
  const st = startDetached(t.saved
    ? { name, agent: t.agent, args: ['--resume', t.saved.sessionId], cwd: t.saved.cwd, holds: [t.saved.sessionId] }
    : { name, agent: t.agent }, d);
  if (st.status === 'failed') {
    d.write(`${glyph(`start ${name}`, 'failed ✖')}\n${st.reason || ''}\n`);
    return 1;
  }
  const act = {
    act: t.saved && st.status === 'started' ? 'resume' : 'attach',
    name: st.tmuxSession ? st.tmuxSession.slice(PREFIX.length) : name,
    program: programOf(st.tmuxSession ? st.tmuxSession.slice(PREFIX.length) : name),
    targetKind: targetKindOf(r),
    conversationId: t.saved ? t.saved.sessionId : null,
    detached,
  };
  if (detached) {
    if (st.status === 'started') await witnessAct(d, act);
    const how = st.status !== 'started' ? 'already running' : t.saved ? 'resumed in the background' : 'running in the background';
    d.write(`${glyph(`start ${name}`, how)}\nGo in: quox sessions attach ${t.agent || name}\n`);
    return 0;
  }
  if (!st.tmuxSession) {
    d.write(`${name} is already running outside tmux (pid ${st.pid}), so there is nothing to attach to.\n`);
    return 1;
  }
  await witnessAct(d, act);
  return enter({ name: st.tmuxSession.slice(PREFIX.length), tmux: st.tmuxSession }, d, verb);
}

/** `quox sessions kill|stop <name> [--yes]`: end the process; conversation and address stay. */
export async function runStopName(input, { yes = false } = {}, over) {
  const d = defaults(over);
  const refused = await refuseAgent(d, 'kill', input, yes ? ['--yes'] : []); // before any ask, tmux call or witness; --yes never bypasses it
  if (refused !== null) return refused;
  const { L, r, s } = locate(input, d);
  if (!s) {
    if (r.kind === 'agent') { d.write(`${r.label} is not running. Nothing to stop.\n`); return 0; }
    return explain(input, r, d, { verb: 'stop' });
  }
  if (!yes) {
    if (!d.isTTY) {
      d.write(`No terminal to answer y/N here. Re-run with --yes to stop ${s.name}.\n`);
      return 2;
    }
    const ok = await d.ask(`Stop ${s.name}? Its conversation and address are kept. [y/N]`);
    if (!ok) { d.write('Kept running.\n'); return 1; }
  }
  // Exact target: without '=' tmux falls back to a prefix match, so a gone quox-SEER could hit quox-SEER-TERMINAL.
  const k = d.spawnSync('tmux', ['kill-session', '-t', '=' + s.tmux], { stdio: 'ignore' });
  if (!k || k.status !== 0) {
    d.write(`${glyph(`stop ${s.name}`, 'failed ✖')}\n`);
    return 1;
  }
  await witnessAct(d, { act: 'stop', name: s.name, program: programOf(s.name), targetKind: targetKindOf(r) });
  const slot = slotOf(L.held, s.name);
  const agent = r.agent || (s.agents && s.agents[0]) || null;
  const out = [glyph(`stop ${s.name}`, 'stopped ✔'), `Conversation kept: ${resumeHintFor(programOf(s.name), bareName(s.name), s.name)}`];
  // AS-5: attach resumes a saved claude conversation, so this one command really starts it again.
  if (programOf(s.name) === 'claude') out.push(`Start it again: quox sessions attach ${s.name}`);
  if (slot) out.push(`Address kept: slot ${slot}`);
  else if (agent) out.push(`Address kept: agent ${agent} (quox sessions attach ${agent} starts it again)`);
  d.write(out.join('\n') + '\n');
  return 0;
}

/** An agent id or a slot name for `sessions start`: what `quox agent attach` / `quox slot checkout` take, never a flag. */
export const START_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
export const START_UP_TIMEOUT_MS = 60000;
export const START_UP_EVERY_MS = 2000;

/**
 * `quox sessions start <NAME> [--as <agent>] [--slot <slot>] [--yes]` (owner order 2026-11-17: "fire up the tmux
 * session for HERALD, not tell me to run commands"). One verb for the whole bring-up: a detached governed tmux session
 * (startDetached) whose own start hook attaches the agent and checks out the slot (QUOX_PREATTACH_*, created if new),
 * then it waits until the session, the attach and the slot are all seen on this box and says which. The slot defaults
 * to the name in lower case (session UPPERCASE = slot lowercase). A person's act: an agent login, or one whose kind is
 * unknown, is refused before any tmux call; --yes answers only the y/N.
 */
export async function runStartName(input, { as = null, slot, yes = false } = {}, over) {
  const d = defaults(over);
  const name = String(input ?? '');
  const login = d.agentLogin;
  if (!login || typeof login !== 'object' || login.agent !== false) { // fails closed: unknown is an agent
    d.write(`Not done: this login is an agent (or could not be told apart from one), and only a person can start ${name || 'a session'}. Use your own login${login && login.human ? ` (quox -p ${login.human} sessions start ${name})` : ''}.\n`);
    return 1;
  }
  const want = slot === false ? null : (slot == null ? name.toLowerCase() : String(slot));
  if (!RESUMABLE_NAME.test(name) || !validateName(name)) { d.write(`${unsafeResumeLine(name)}\n`); return 2; }
  if (as != null && !START_ID_RE.test(String(as))) { d.write(`"${as}" is not an agent id: letters, digits, - and _ only. Nothing was done.\n`); return 2; }
  if (want != null && !START_ID_RE.test(want)) { d.write(`"${want}" is not a slot name: letters, digits, - and _ only. Nothing was done.\n`); return 2; }
  const what = [as ? `attached as ${as}` : null, want ? `holding slot ${want}` : null].filter(Boolean).join(', ');
  const live = d.spawnSync('tmux', ['has-session', '-t', '=' + PREFIX + name], { stdio: 'ignore' });
  if (live && live.status === 0) {
    d.write(`${glyph(`start ${name}`, 'already running')}\n${name} is already running; nothing was started. Open it: quox sessions attach ${name}\n`);
    return 0;
  }
  if (!yes) {
    if (!d.isTTY) { d.write(`No terminal to answer y/N here. Re-run with --yes to start ${name}${what ? ` (${what})` : ''}.\n`); return 2; }
    const ok = await d.ask(`Start ${name}${what ? `, ${what}` : ''}? It runs in the background in its own tmux session. [y/N]`);
    if (!ok) { d.write('Not started.\n'); return 1; }
  }
  const st = startDetached({ name, agent: as || null, slot: want }, d);
  if (st.status === 'failed') { d.write(`${glyph(`start ${name}`, 'failed ✖')}\n${st.reason || ''}\n`); return 1; }
  if (st.status === 'running') {
    d.write(`${glyph(`start ${name}`, 'already running')}\n${name} is already running; nothing was started. Open it: quox sessions attach ${name}\n`);
    return 0;
  }
  await witnessAct(d, { act: 'start', name, program: 'claude', targetKind: 'session' });
  // Wait for the start hook: the tmux pane, the agent's attach kit under its pid, the slot held for this session.
  const sleep = d.sleep || ((ms) => new Promise((res) => setTimeout(res, ms)));
  const every = d.upEveryMs || START_UP_EVERY_MS;
  const deadline = (d.upTimeoutMs || START_UP_TIMEOUT_MS);
  let seen = { up: false, agent: !as, slot: !want };
  for (let waited = 0; ; waited += every) {
    const L = gatherLocal(d);
    const s = L.sessions.find((x) => x.name === name);
    seen = { up: !!s, agent: !as || !!(s && (s.agents || []).includes(String(as))), slot: !want || slotOf(L.held, name) === want };
    if ((seen.up && seen.agent && seen.slot) || waited >= deadline) break;
    await sleep(every);
  }
  if (seen.up && seen.agent && seen.slot) {
    d.write(`${glyph(`start ${name}`, 'up ✔')}\n${name} is up${what ? `: ${what}` : ''}. Open it: quox sessions attach ${name}\n`);
    return 0;
  }
  const missing = [
    !seen.up ? `not showing in tmux yet` : null,
    !seen.agent ? `not attached as ${as} yet` : null,
    !seen.slot ? `not holding slot ${want} yet` : null,
  ].filter(Boolean);
  d.write(`${glyph(`start ${name}`, 'started ◐')}\n${name} is running in tmux ${st.tmuxSession}, but after ${Math.round(deadline / 1000)} s it is ${missing.join(' and ')}. Look at it: quox sessions peek ${name}\n`);
  return 1;
}

/**
 * `quox sessions restart <NAME> [--yes]` (owner order 2026-11-17: "restart Z" for me). Stops a running governed
 * session and resumes the SAME saved conversation, attached as the same agent and holding the same slot (read before
 * the stop), then waits until the pane, the attach and the slot are seen again and says which. A person's act: an
 * agent login, or one whose kind is unknown, is refused before any tmux call. Nothing is stopped when the session is
 * not running or has no saved conversation to resume.
 */
export async function runRestartName(input, { yes = false } = {}, over) {
  const d = defaults(over);
  const name = String(input ?? '');
  const login = d.agentLogin;
  if (!login || typeof login !== 'object' || login.agent !== false) { // fails closed: unknown is an agent
    d.write(`Not done: this login is an agent (or could not be told apart from one), and only a person can restart ${name || 'a session'}. Use your own login${login && login.human ? ` (quox -p ${login.human} sessions restart ${name})` : ''}.\n`);
    return 1;
  }
  const p = restartPreview(name, d);
  if (!p.ok) {
    // AS-18 (owner 2026-11-18): off, but running before the last reboot (the durable record): offer restore instead.
    if (p.notRunning && typeof d.restorePlanRow === 'function' && typeof d.restoreRun === 'function') {
      let row = null;
      try { row = await d.restorePlanRow(name); } catch { row = null; }
      if (row && row.recorded && (row.session_id || row.handover)) return offerRestore(name, row, { yes }, d);
    }
    d.write(`${p.line}\n`);
    return p.code;
  }
  const { s, saved, agent, slot, what } = p;
  if (!yes) {
    if (!d.isTTY) { d.write(`No terminal to answer y/N here. Re-run with --yes to restart ${name}.\n`); return 2; }
    const ok = await d.ask(`${p.question} [y/N]`);
    if (!ok) { d.write('Kept running.\n'); return 1; }
  }
  // Exact target ('='), as runStopName: never a prefix match on another session.
  const k = d.spawnSync('tmux', ['kill-session', '-t', '=' + s.tmux], { stdio: 'ignore' });
  if (!k || k.status !== 0) { d.write(`${glyph(`restart ${name}`, 'stop failed ✖')}\nNothing was restarted.\n`); return 1; }
  const st = startDetached({ name, agent, slot, args: ['--resume', saved.sessionId], cwd: saved.cwd || null, holds: [saved.sessionId] }, d);
  if (st.status === 'failed') { d.write(`${glyph(`restart ${name}`, 'failed ✖')}\n${name} was stopped but did not start again: ${st.reason || 'tmux refused'}. Start it: quox sessions attach ${name}\n`); return 1; }
  await witnessAct(d, { act: 'restart', name, program: 'claude', targetKind: 'session', conversationId: saved.sessionId });
  const seen = await waitUp(d, { name, agent, slot });
  if (seen.up && seen.agent && seen.slot) {
    d.write(`${glyph(`restart ${name}`, 'up ✔')}\n${name} is up${what ? `: ${what}` : ''}. Open it: quox sessions attach ${name}\n`);
    return 0;
  }
  d.write(`${glyph(`restart ${name}`, 'started ◐')}\n${name} was restarted but is ${missingWords(seen, { agent, slot }).join(' and ')}. Look at it: quox sessions peek ${name}\n`);
  return 1;
}

/** AS-18: restart's answer for a session that is off but in the restore record: one y/N, then the restore engine. */
async function offerRestore(name, row, { yes }, d) {
  const what = [row.agent ? `attached as ${row.agent}` : null, row.slot ? `holding slot ${row.slot}` : null].filter(Boolean).join(', ');
  const how = row.session_id ? 'It resumes the same conversation in the background' : 'It starts fresh from its handover in the background';
  d.write(`${name} is not running here, but it was running before the last reboot.\n`);
  if (!yes) {
    if (!d.isTTY) { d.write(`No terminal to answer y/N here. Re-run with --yes, or: quox sessions restore ${name}\n`); return 2; }
    const ok = await d.ask(`Restore ${name}? ${how}${what ? `, ${what}` : ''}. [y/N]`);
    if (!ok) { d.write('Not restored.\n'); return 1; }
  }
  return d.restoreRun(name);
}

/**
 * What a restart of NAME would do, read before anything is stopped (the CLI and Quoxon ask the same question):
 * -> { ok: true, s, saved, agent, slot, what, question } | { ok: false, code, line }.
 */
export function restartPreview(input, over) {
  const d = over && over.write ? over : defaults(over);
  const name = String(input ?? '');
  if (!RESUMABLE_NAME.test(name) || !validateName(name)) return { ok: false, code: 2, line: unsafeResumeLine(name) };
  const L = gatherLocal(d);
  const s = L.sessions.find((x) => x.name === name);
  if (!s) return { ok: false, code: 1, notRunning: true, line: `${name} is not running here, so there is nothing to restart. Start it: quox sessions attach ${name}` };
  const saved = d.saved(name);
  if (!saved || !saved.sessionId) return { ok: false, code: 1, line: `${name} has no saved conversation to resume, so it was not stopped. Nothing was done.` };
  // VULCAN: only a UUID reaches claude --resume, so a hand-edited state file cannot pass a leading-dash option.
  if (!SESSION_ID.test(String(saved.sessionId))) return { ok: false, code: 1, line: `${name}'s saved conversation id is not a conversation id, so it was not stopped. Nothing was done.` };
  const agent = (s.agents || [])[0] || null;
  const slot = slotOf(L.held, name);
  const what = [agent ? `attached as ${agent}` : null, slot ? `holding slot ${slot}` : null].filter(Boolean).join(', ');
  return { ok: true, s, saved, agent, slot, what, question: `Restart ${name}? It stops and resumes the same conversation${what ? `, ${what}` : ''}.` };
}

/** Poll this box until the session's pane, its attach kit and its held slot are all seen, or the time is up. */
async function waitUp(d, { name, agent, slot }) {
  const sleep = d.sleep || ((ms) => new Promise((res) => setTimeout(res, ms)));
  const every = d.upEveryMs || START_UP_EVERY_MS;
  const deadline = d.upTimeoutMs || START_UP_TIMEOUT_MS;
  let seen = { up: false, agent: !agent, slot: !slot };
  for (let waited = 0; ; waited += every) {
    const L = gatherLocal(d);
    const s = L.sessions.find((x) => x.name === name);
    seen = { up: !!s, agent: !agent || !!(s && (s.agents || []).includes(String(agent))), slot: !slot || slotOf(L.held, name) === slot };
    if ((seen.up && seen.agent && seen.slot) || waited >= deadline) return seen;
    await sleep(every);
  }
}
const missingWords = (seen, { agent, slot }) => [
  !seen.up ? 'not showing in tmux yet' : null,
  !seen.agent ? `not attached as ${agent} yet` : null,
  !seen.slot ? `not holding slot ${slot} yet` : null,
].filter(Boolean);
