/**
 * QUOXIDENTITY AS-5: `/sessions peek|attach|kill <name>` in Quoxon. The same four words as `quox sessions`,
 * the same one resolver (core/sessionResolve.js) and the same verbs (core/sessionVerbs.js). This module is the
 * Quoxon half: parse, read the screen into transcript lines, and plan a hand-over. No ask, no PIN, no spawn here:
 * app.js owns those (the agent-login refusal, the yes-or-no ask, handOverRun).
 *
 * peek never takes the terminal: it runs `tmux capture-pane -p` and prints the lines inline.
 * attach hands the terminal over through handOverRun, printing the way back first; the web PTY refuses that,
 * so attach falls back to peek there. kill ends the process; conversation and address are kept.
 */
import { execFile, spawnSync } from 'node:child_process';
import { readHeldSlotsSafe } from '../../core/liveSessionsReport.js';
import { subOf } from './subcommands.js';
import { runPeek, runAttachName, runStartName, runRestartName, restartPreview, START_ID_RE, locateSession, explainMiss, startTargetFor, startQuestion, runningElsewhereLine, resumeRefusal } from '../../core/sessionVerbs.js';
import { parseNativeAgents, slotOf } from '../../core/sessionResolve.js';
import { exitWords } from '../../core/sessionFooter.js';
import { attachHandover } from '../../core/attachHandover.js';
import { runStalls } from '../../core/sessionStalls.js';
import { gatherProgress, progressLines } from '../../core/sessionsProgress.js';

/**
 * VULCAN (AS-5 review): a name that reaches a tmux target is letters, digits, - and _ only. Anything tmux reads as
 * target syntax (: . { } $ @ % and the rest) is refused before any tmux call, typed or resolved.
 */
export const SAFE_NAME = /^[A-Za-z0-9_-]{1,48}$/;
export const unsafeNameLine = (name) => `"${name}" is not a session name here: use letters, digits, - and _ only. Nothing was done.`;
import { PREFIX, resumeHintFor, programOf, bareName } from '../../core/governedSession.js';

export const SESSIONS_VERB_USAGE = 'Usage: /sessions [all|refs|detailed] [streams|crew|agents|adhoc]  ·  /sessions stalls [all] [minutes]  ·  /sessions peek|connect|kill <name>  (a session, an agent or a slot name; /session connect|peek <name> too)  ·  /sessions start <NAME> [--as <agent>] [--slot <slot>]  ·  /sessions restart <NAME>';
const VERBS = new Set(['peek', 'attach', 'connect', 'kill', 'start', 'restart']);

/** `/sessions <verb> <name>` -> { verb, name } ; bare/all/refs -> null (the list keeps its own path). */
export function parseSessionsVerb(restArg) {
  const w = String(restArg || '').trim().split(/\s+/).filter(Boolean);
  const verb = w.length ? subOf('sessions', w[0]) : null;
  if (!VERBS.has(verb)) return null;
  return { verb, name: w[1] || null, extra: w.slice(2) };
}

/** The CLI wording in a line, made Quoxon wording: `quox sessions attach x` -> `/sessions attach x`. */
const slashy = (s) => String(s).replace(/\bquox sessions /g, '/sessions ');

/** `claude agents --json`, async (never blocks the window), best effort: an error is simply no data. */
export function readNativeAsync({ timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile('claude', ['agents', '--json'], { encoding: 'utf8', timeout: timeoutMs }, (err, out) => resolve(err ? [] : parseNativeAgents(out)));
    } catch { resolve([]); }
  });
}

/** Collect what a core verb writes, as transcript lines. */
function collector(over) {
  const buf = [];
  return { over: { ...over, write: (s) => buf.push(String(s)) }, lines: () => buf.join('').replace(/\n$/, '').split('\n') };
}

/** peek: -> { code, lines } (the header, then the tail of the screen). Read-only: capture-pane only. */
export function peekLines(name, { lines } = {}, over = {}) {
  const c = collector(over);
  const code = runPeek(name, { lines }, c.over);
  return { code, lines: c.lines().map(slashy) };
}

/**
 * quoxai/quox#1819: `/sessions stalls [minutes]`, the same rows as `quox sessions stalls`, in Quoxon words. Read only:
 * tmux list-panes and capture-pane, nothing else. -> { code, lines }.
 */
export function stallsLines({ quietMin } = {}, over = {}) {
  const c = collector(over);
  const code = runStalls({ quietMin }, c.over);
  return { code, lines: c.lines().map(slashy) };
}

export const PROGRESS_USAGE = 'Usage: /progress-report [--active] [--all] [--compact] [--detailed] [NAME...]  (read only: one block per session here, blocked on you first)';

/**
 * `/progress-report [--active] [--all] [--detailed] [NAME...]` -> { names, active, detailed, all? } | { error }. Names are
 * session-name shaped. all is only present when given (--all: the quiet sessions too).
 */
export function parseProgressArgs(restArg) {
  const out = { names: [], active: false, detailed: false };
  for (const w of String(restArg || '').trim().split(/\s+/).filter(Boolean)) {
    if (w === '--active' || w === 'active') out.active = true;
    else if (w === '--detailed' || w === 'detailed') out.detailed = true;
    else if (w === '--all' || w === 'all') out.all = true;
    else if (w === '--compact' || w === 'compact') out.compact = true; // one line per session (owner mockup 2026-11-23)
    else if (/^-/.test(w) || !SAFE_NAME.test(w)) return { error: `${PROGRESS_USAGE}. "${w.slice(0, 40)}" is not a flag or a session name.` };
    else out.names.push(w);
  }
  return out;
}

/**
 * QUOXIDENTITY AS-20: `/progress-report`, the same rows as `quox sessions progress-report` (core/sessionsProgress.js).
 * Read only. deps: the same as gatherProgress (local, lastActive, listRegister, planStream, stalls, hostname, now).
 * -> { code, lines, res }.
 */
export async function progressReportLines({ names = [], active = false, detailed = false, all = false, compact = false, width = 80 } = {}, deps = {}) {
  const res = await gatherProgress({ names: names.length ? names : null, active, detailed }, deps);
  const lines = progressLines(res, { detailed, all, compact, width });
  return { code: names.length && !res.rows.length ? 1 : 0, lines, res };
}

/**
 * Where attach or kill would act. -> { kind: 'session', s, agent } (running here)
 *  | { kind: 'agent', agent, label, saved } (an agent that is not running; saved = its saved conversation or null)
 *  | { kind: 'resting', name, label, saved } (AS-5: not an agent, not running, its conversation is saved)
 *  | { kind: 'miss', lines }.
 */
export function sessionTarget(name, verb, over = {}) {
  const { L, r, s } = locateSession(name, over, { loose: verb === 'connect' }); // AS-13: connect WAZUH finds WAZUH-AUDIT
  if (s) return { kind: 'session', s, agent: r.agent || (s.agents && s.agents[0]) || null, via: r.via || 'session' }; // AS-6: via = what the name resolved through (witness target_kind)
  const t = startTargetFor(name, r, over, L && L.native); // the same lookup `quox sessions attach` uses
  if (t && t.running) return { kind: 'miss', lines: [runningElsewhereLine(t)] };
  const gone = verb === 'attach' || verb === 'connect' ? resumeRefusal(t, over) : null; // VULCAN: a gone folder is refused before the yes-or-no
  if (gone) return { kind: 'miss', lines: [gone] };
  if (r.kind === 'agent') return { kind: 'agent', agent: r.agent, label: r.label, saved: (t && t.saved) || null };
  if (t && t.saved) return { kind: 'resting', name: t.name, label: t.label, saved: t.saved };
  const c = collector(over);
  explainMiss(name, r, verb, c.over);
  return { kind: 'miss', lines: c.lines().map(slashy) };
}

/** AS-13: the live session a loose name means (connect WAZUH -> WAZUH-AUDIT), or the name as typed. Never throws. */
export function looseSessionName(name, over = {}) {
  try {
    const { r } = locateSession(name, over, { loose: true });
    return r && r.kind === 'session' && r.via === 'loose' ? r.session : name;
  } catch { return name; }
}

/**
 * The hand-over for attach: argv only (no shell string), and the way back printed BEFORE the terminal goes.
 * AS-28 (quox#2016): inside tmux a full-size popup runs a nested attach on the same server, so the plain Ctrl-b d
 * closes it and the person is back here, their own client never moved; tmux older than 3.2 falls back to
 * switch-client (Ctrl-b L comes back, said first). Outside tmux, attach-session. core/attachHandover.js.
 */
export function attachPlan(s, env = process.env, { exitCmd = false, tmuxVersion = null } = {}) {
  // AS-6: `/session exit` is named only when that Claude command is installed (core/sessionFooter.js).
  const w = exitWords(exitCmd); // the exact form that works here: /session exit or /<plugin>:session exit
  const backFor = (mode) => `${mode === 'switch' ? 'Ctrl-b L' : 'Ctrl-b d'}${w ? ` or ${w}` : ''} to come back to Quoxon`;
  const ok = SAFE_NAME.test(String((s && s.name) || ''));
  const h = ok ? attachHandover(PREFIX + s.name, env, { version: tmuxVersion }) : null;
  const back = backFor(h ? h.mode : (env && env.TMUX ? 'popup' : 'attach'));
  // VULCAN: checked here too, not only by the callers: an unsafe name never becomes a tmux target.
  if (!ok || !h) return { ok: false, line: unsafeNameLine(s && s.name), back, file: null, args: null, shared: false };
  return {
    ok: true,
    file: 'tmux',
    args: h.args,
    mode: h.mode,
    target: PREFIX + s.name, // the session the footer goes on (never parsed back out of args)
    notice: h.notice, // switch mode: the one line said before the switch
    fallback: h.fallback ? { file: 'tmux', args: h.fallback.args, notice: h.fallback.notice, back: backFor('switch') } : null,
    back,
    shared: Boolean(s.attached),
  };
}

/**
 * kill: one exact tmux target, `=quox-NAME`, one argv element, no shell. Conversation and address are kept and said.
 * -> { code, lines }.
 */
export function killLines(s, over = {}) {
  const spawn = over.spawnSync || spawnSync;
  if (!SAFE_NAME.test(String(s.name || ''))) return { code: 2, lines: [unsafeNameLine(s.name)] };
  const k = spawn('tmux', ['kill-session','-t', '=' + PREFIX + s.name], { stdio: 'ignore' });
  if (!k || k.error || k.status !== 0) return { code: 1, lines: [`Ⓠ QUOX │ stop ${s.name} │ failed ✖`] };
  const held = typeof over.held === 'function' ? over.held() : (over.spawnSync ? {} : readHeldSlotsSafe());
  const slot = slotOf(held || {}, s.name);
  const out = [`Ⓠ QUOX │ stop ${s.name} │ stopped ✔`, `Conversation kept: ${resumeHintFor(programOf(s.name), bareName(s.name), s.name)}`];
  if (programOf(s.name) === 'claude') out.push(`Start it again: /sessions attach ${s.name}`); // AS-5: attach resumes it
  if (slot) out.push(`Address kept: slot ${slot}`);
  else if (s.agent) out.push(`Address kept: agent ${s.agent} (/sessions attach ${s.agent} starts it again)`);
  return { code: 0, lines: out };
}
/**
 * AS-5: the yes-or-no question before attach starts something, in the CLI's words: a saved conversation is resumed
 * (`VULCAN is off. Resume its conversation (last active 3h ago)?`), otherwise it is a new one.
 */
export function startAsk(t, nowMs) {
  if (t.saved) return startQuestion(t, nowMs);
  return `${t.label} is off. Start a new conversation?`;
}
export async function startLines(name, over = {}) {
  const c = collector(over);
  // AS-6 (evidence): the start is NOT witnessed here; what it would have said (resume or not, the conversation id)
  // is handed back so Quoxon sends ONE envelope for the whole act, before the terminal is handed over.
  let started = null;
  const code = await runAttachName(name, { detached: true, yes: true }, { ...c.over, witness: async (info) => { started = info; } });
  return { code, lines: c.lines().map(slashy), started };
}

/**
 * VULCAN (AS-5 review): attach and kill are local tmux acts by the person at their own terminal. The gates: an agent
 * login is refused before any ask (as the run-request decide refuses human_only), then a yes or no. No step-up PIN: a
 * PIN checked only in this window protects nothing here, and the run-request token scope is not reused
 * (FND_01M76WW9TB26ZRPN7FK4DGE2Y6).
 * -> null (may proceed to the PIN) | refusal line.
 */
/**
 * AS-6 (owner live test 2026-11-13): the act an agent window hands to its restart as the person. One string,
 * `attach:NAME` or `kill:NAME`, NAME passing SAFE_NAME; anything else is dropped (null), never carried or run.
 */
export function sessionsCarry(verb, name) {
  if (verb !== 'attach' && verb !== 'kill') return null;
  return SAFE_NAME.test(String(name || '')) ? `${verb}:${name}` : null;
}
export function parseSessionsCarry(v) {
  const m = /^(attach|kill):([^:]*)$/.exec(String(v ?? ''));
  return m && SAFE_NAME.test(m[2]) ? { verb: m[1], name: m[2] } : null;
}
/** AS-6: the one offer an agent window makes when a human profile is signed in here: restart as you, then the act. */
export const sessionsSwitchQuestion = (human, verb, name) => `This window is signed in as an agent. Restart as you (${human}) and ${verb === 'kill' ? 'stop' : 'go into'} ${name}?`;

export function sessionActRefusal({ agentLogin, verb = 'attach', name = '' } = {}) {
  // VULCAN FND_01M7NSSXZG31NKT2E3JTGZB86A: fails closed; a login whose kind is not known yet (undefined, null) is not a person.
  if (agentLogin !== false) return `Not done: this window is signed in as an agent, and only a person can ${verb === 'kill' ? 'stop' : 'go into'} ${name || 'a session'}. Switch to your own login (/profile) or run quox sessions ${verb} ${name} in your own terminal.`;
  return null;
}

/**
 * Owner order 2026-11-17: `/sessions start <NAME> [--as <agent>] [--slot <slot> | --no-slot]` (also `as <agent>`).
 * -> { name, as, slot, refusal } ; slot: undefined = the name in lower case, false = none. Names are checked here,
 * before any ask or tmux call, by the same rules as `quox sessions start`.
 */
export function parseStartArgs(name, extra = []) {
  const w = [...extra];
  let as = null; let slot; let refusal = null;
  for (let i = 0; i < w.length; i += 1) {
    const k = w[i];
    if ((k === '--as' || k === 'as') && i + 1 < w.length) { as = w[i += 1]; continue; }
    if (k === '--slot' && i + 1 < w.length) { slot = w[i += 1]; continue; }
    if (k === '--no-slot') { slot = false; continue; }
    refusal = `Not understood: "${k}". ${'Usage: /sessions start <NAME> [--as <agent>] [--slot <slot>]'}`; break;
  }
  const want = slot === false ? null : (slot == null ? String(name || '').toLowerCase() : String(slot));
  if (!refusal && !SAFE_NAME.test(String(name || ''))) refusal = unsafeNameLine(name);
  if (!refusal && as != null && !START_ID_RE.test(String(as))) refusal = `"${as}" is not an agent id: letters, digits, - and _ only. Nothing was done.`;
  if (!refusal && want != null && !START_ID_RE.test(want)) refusal = `"${want}" is not a slot name: letters, digits, - and _ only. Nothing was done.`;
  return { name, as, slot: want, refusal };
}
export const startAskText = ({ name, as, slot }) => `Start ${name}${[as ? `attached as ${as}` : null, slot ? `holding slot ${slot}` : null].filter(Boolean).map((x) => `, ${x}`).join('')}? It runs in the background in its own tmux session.`;
/** After the person's y in the window: the CLI verb, its y/N already answered; app.js has refused an agent window. */
export async function startUpLines({ name, as, slot }, over = {}) {
  const c = collector(over);
  const code = await runStartName(name, { as, slot: slot == null ? false : slot, yes: true }, { ...c.over, agentLogin: { agent: false } });
  const lines = c.lines().map(slashy);
  return { code, lines, upLine: code === 0 ? (lines.find((l) => / is (up|already running)/.test(l)) || null) : null };
}

/** Owner order 2026-11-17 ("restart Z" for me): the restart question, read before anything is stopped. */
export function restartAskOf(name, over = {}) { return restartPreview(name, over); }
/** After the person's y in the window: the CLI verb, its y/N answered; app.js has refused an agent window. */
export async function restartUpLines(name, over = {}) {
  const c = collector(over);
  const code = await runRestartName(name, { yes: true }, { ...c.over, agentLogin: { agent: false } });
  const lines = c.lines().map(slashy);
  return { code, lines, upLine: code === 0 ? (lines.find((l) => / is up/.test(l)) || null) : null };
}

/** QUOXIDENTITY AS-22: the session types the typed /sessions words ask for (streams, crew, agents, adhoc), or null. */
const TYPE_OF_WORD = { streams: 'stream', crew: 'crew', agents: 'agent', adhoc: 'adhoc' };
export function sessionsTypeWords(flags) {
  const want = new Set([...(flags || [])].map((w) => TYPE_OF_WORD[w]).filter(Boolean));
  return want.size ? ['stream', 'crew', 'agent', 'adhoc'].filter((t) => want.has(t)) : null;
}
