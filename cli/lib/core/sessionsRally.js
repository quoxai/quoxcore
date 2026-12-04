/**
 * QUOXIDENTITY AS-19 (owner OK 2026-11-18, "wake everyone"): `quox sessions rally [--idle [MIN]] [message]` and
 * Quoxon's `/rally`. ONE nudge to every running governed session on this host that holds a slot (or, with --idle, only
 * those whose last real tool call is older than MIN minutes, default 30, read by sessionLastActive.js). A running
 * session holding no slot is skipped and named.
 *
 * The nudge is the same governed call `quox sessions watch --nudge` and `/orchestrator on --nudge` use
 * (sessionsWatch.js createWatchExecutor, action kind 'page' = Quoxon /page through runBroadcast). Never keystrokes:
 * this module runs no process; tmux is only read, by gatherLocal. Posts are staggered (default 2 s apart).
 *
 * A person's act, failing closed like `sessions start`: an agent login, or one whose kind is unknown, is refused before
 * anything is read or posted. One y/N lists who will be nudged (--yes answers it). At most one rally per 10 minutes per
 * host: ~/.quox/sessions-rally.json (written tmp then rename, mode 0600); a second rally inside the window is refused
 * with the time left. Custom text is made inert (control, escape, bidi and zero-width characters stripped) and bounded
 * to 1..300 characters.
 */
import os from 'node:os';
import { join, dirname } from 'node:path';
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from 'node:fs';
import readline from 'node:readline';
import { gatherLocal, withTimeout, LOOKUP_TIMEOUT_MS } from './sessionResolve.js';
import { boundSlotFor, createWatchExecutor } from './sessionsWatch.js';
import { lastActiveFor } from './sessionLastActive.js';

export const RALLY_TEXT_DEFAULT = 'pick up your next unblocked step';
export const RALLY_TEXT_MAX = 300;
export const RALLY_IDLE_DEFAULT = 30;
export const RALLY_IDLE_MAX = 1440;
export const RALLY_STAGGER_MS = 2000;
export const RALLY_WINDOW_MS = 10 * 60 * 1000;
export const RALLY_STATE_PATH = join(os.homedir(), '.quox', 'sessions-rally.json');

export const AGENT_RALLY_REFUSAL = 'Not done: this login is an agent (or could not be told apart from one), and only a person can rally the sessions. Nothing was posted. Use your own login.';

const glyph = (result) => `Ⓠ QUOX │ sessions rally │ ${result}`;
const lc = (s) => String(s || '').toLowerCase();

// C0 and C1 controls (ESC included), DEL; bidi embeddings, overrides, isolates and marks; zero-width characters.
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/g;
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const ZERO_WIDTH = /[\u180E\u200B-\u200D\u2060-\u2064\uFEFF]/g;

/**
 * Pure. The nudge text made inert: line breaks and tabs become spaces; control, escape, bidi and zero-width characters
 * are removed; runs of spaces collapse. undefined/null/'' -> the default. -> { ok: true, text } | { ok: false, message }.
 */
export function rallyTextOf(raw) {
  if (raw === undefined || raw === null || (Array.isArray(raw) && !raw.length)) return { ok: true, text: RALLY_TEXT_DEFAULT };
  const given = Array.isArray(raw) ? raw.map(String).join(' ') : String(raw);
  if (!given.trim()) return { ok: true, text: RALLY_TEXT_DEFAULT };
  const text = given.replace(/[\r\n\t]/g, ' ').replace(CONTROL, '').replace(BIDI, '').replace(ZERO_WIDTH, '').replace(/\s+/g, ' ').trim();
  const n = [...text].length;
  if (!n) return { ok: false, message: 'The message has no printable characters left. Nothing was posted.' };
  if (n > RALLY_TEXT_MAX) return { ok: false, message: `The message is ${n} characters; at most ${RALLY_TEXT_MAX}. Nothing was posted.` };
  return { ok: true, text };
}

/** --idle: absent -> null (everyone); true/'' -> 30; whole minutes 1..1440. -> number | null | undefined (refused). */
export function rallyIdleOf(v) {
  if (v === undefined || v === null || v === false) return null;
  if (v === true || v === '') return RALLY_IDLE_DEFAULT;
  const s = String(v).trim();
  if (!/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return n >= 1 && n <= RALLY_IDLE_MAX ? n : undefined;
}

/**
 * Pure. Quoxon's words after /rally: `[--idle [MIN]] [message]`. A number right after --idle is MIN; anything else is
 * the message. -> { ok: true, idleMin, text } | { ok: false, message }.
 */
export function parseRallyArgs(restArg) {
  const w = String(restArg || '').trim().split(/\s+/).filter(Boolean);
  let idle = null;
  if (w.length && lc(w[0]) === '--idle') {
    w.shift();
    if (w.length && /^\d+$/.test(w[0])) idle = w.shift(); else idle = true;
  }
  const idleMin = rallyIdleOf(idle);
  if (idleMin === undefined) return { ok: false, message: `--idle takes whole minutes, 1 to ${RALLY_IDLE_MAX}. Nothing was posted.` };
  const t = rallyTextOf(w.length ? w.join(' ') : null);
  if (!t.ok) return t;
  return { ok: true, idleMin, text: t.text };
}

/** The page text: a fixed lead no slot name can match (so a message word is never read as another target). */
export const rallyPageText = (me, text) => `(rally from ${me}) ${text}`;

/**
 * Pure. Who a rally nudges.
 * sessions: gatherLocal sessions (running quox-* tmux); bound: name -> slot | null; lastActive: Map(lower name -> ISO|null);
 * idleMin: null (everyone) | minutes; now: ms.
 * -> { targets: [{ name, slot }], skipped: [{ name, why }] }
 */
export function rallyPlan({ sessions = [], bound = {}, lastActive = new Map(), idleMin = null, now = Date.now() } = {}) {
  const targets = [];
  const skipped = [];
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s || !s.name) continue;
    const slot = bound[s.name] ?? null;
    if (!slot) { skipped.push({ name: s.name, why: 'holds no slot' }); continue; }
    if (idleMin != null) {
      const t = Date.parse((lastActive && lastActive.get && lastActive.get(lc(s.name))) || '');
      if (!Number.isFinite(t)) { skipped.push({ name: s.name, why: 'last active not known' }); continue; }
      if (now - t < idleMin * 60000) { skipped.push({ name: s.name, why: `active in the last ${idleMin}m` }); continue; }
    }
    targets.push({ name: s.name, slot });
  }
  return { targets, skipped };
}

/** Pure. The y/N question listing who is nudged and who is skipped. */
export function rallyQuestion(plan, text) {
  const who = plan.targets.map((t) => `${t.name} (${t.slot})`).join(', ');
  const skip = plan.skipped.length ? ` Skipped: ${plan.skipped.map((s) => `${s.name} (${s.why})`).join(', ')}.` : '';
  return `Nudge ${plan.targets.length} session${plan.targets.length === 1 ? '' : 's'} through their slots with "${text}": ${who}?${skip}`;
}

/** The rally record, or an empty one for a missing, corrupt or foreign file. Never throws. */
export function readRallyState(path = RALLY_STATE_PATH) {
  try {
    const j = JSON.parse(readFileSync(path, 'utf8'));
    if (j && j.hosts && typeof j.hosts === 'object' && !Array.isArray(j.hosts)) return { v: 1, hosts: j.hosts };
  } catch { /* missing or unreadable */ }
  return { v: 1, hosts: {} };
}

/** Atomic: a sibling tmp file (mode 0600), then rename over the real one. Throws on failure. */
export function writeRallyState(path = RALLY_STATE_PATH, state = { v: 1, hosts: {} }) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* nothing left */ }
    throw e;
  }
}

/** Pure. ms left before this host may rally again (0 = it may). */
export function rallyWindowLeft(state, host, now) {
  const at = Number(state && state.hosts && state.hosts[host]);
  if (!Number.isFinite(at) || at <= 0) return 0;
  const left = at + RALLY_WINDOW_MS - now;
  return left > 0 ? left : 0;
}

const leftText = (ms) => { const s = Math.ceil(ms / 1000); return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`; };
export const rallyTooSoonLine = (ms) => `Not done: a rally already went out from this host in the last 10 minutes. The next one can go in ${leftText(ms)}. Nothing was posted.`;

/**
 * Gather the plan from this host. d: gatherLocal deps (spawnSync, native, held, attachAgents, roster) + { rows, lastActive, now }.
 * rows: async () => org slot rows | null; lastActive: (list) => Map. -> { targets, skipped, checked }.
 */
export async function gatherRally({ idleMin = null } = {}, d = {}) {
  const L = gatherLocal(d);
  let rows = null;
  try { rows = d.rows ? await d.rows() : (d.api && d.api.slots ? await withTimeout(d.api.slots(), LOOKUP_TIMEOUT_MS) : []); } catch { rows = null; }
  const bound = {};
  for (const s of L.sessions) bound[s.name] = boundSlotFor(s.name, { held: L.held, rows });
  let lastActive = new Map();
  if (idleMin != null) {
    const native = Array.isArray(L.native) ? L.native : [];
    const list = L.sessions.map((s) => ({ name: s.name, sessionId: ((native.find((n) => n.pid != null && n.pid === s.pid) || {}).sessionId) || null }));
    try { lastActive = (d.lastActive || ((x) => lastActiveFor(x)))(list) || new Map(); } catch { lastActive = new Map(); }
  }
  const now = d.now ? d.now().getTime() : Date.now();
  return { ...rallyPlan({ sessions: L.sessions, bound, lastActive, idleMin, now }), checked: L.sessions.length };
}

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Record the rally (fail closed: no record, no post), then post one page per target, staggered.
 * d: { api, exec, statePath, host, now, sleep, staggerMs, me, label }.
 * -> { refused } | { results: [{ ok, message? }] }
 */
export async function sendRally(plan, text, d = {}) {
  const statePath = d.statePath || RALLY_STATE_PATH;
  const host = d.host || os.hostname();
  const now = d.now ? d.now().getTime() : Date.now();
  const state = readRallyState(statePath);
  const left = rallyWindowLeft(state, host, now);
  if (left > 0) return { refused: rallyTooSoonLine(left) };
  try { writeRallyState(statePath, { v: 1, hosts: { ...state.hosts, [host]: now } }); } catch (e) {
    return { refused: `Not done: the rally record could not be written (${(e && e.code) || (e && e.message) || 'write failed'}), so the 10 minute limit could not be kept. Nothing was posted.` };
  }
  const exec = d.exec || createWatchExecutor({ api: d.api, session: d.me, label: d.label || d.me, say: () => {} });
  const sleep = d.sleep || sleepReal;
  const gap = d.staggerMs ?? RALLY_STAGGER_MS;
  const page = rallyPageText(d.label || d.me || 'a person', text);
  const results = [];
  for (let i = 0; i < plan.targets.length; i += 1) {
    if (i && gap > 0) await sleep(gap);
    const t = plan.targets[i];
    results.push(await exec({ kind: 'page', slot: t.slot, name: t.name, reason: 'rally', text: page }));
  }
  return { results };
}

/** Pure. The report: one glyph line, then what was not sent and what was skipped. */
export function rallyReport(plan, results = []) {
  const sent = plan.targets.filter((t, i) => results[i] && results[i].ok).map((t) => t.name);
  const failed = plan.targets.map((t, i) => [t, results[i]]).filter(([, r]) => !(r && r.ok)).map(([t, r]) => `${t.name} (${(r && r.message) || 'not delivered'})`);
  const lines = [glyph(`nudged ${sent.length} of ${plan.targets.length}${failed.length ? ' ⚠' : ' ✔'}`)];
  if (sent.length) lines.push(`Nudged: ${sent.join(', ')}.`);
  if (failed.length) lines.push(`Not sent: ${failed.join('; ')}.`);
  if (plan.skipped.length) lines.push(`Skipped: ${plan.skipped.map((s) => `${s.name} (${s.why})`).join(', ')}.`);
  return lines;
}

async function askTTY(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = await new Promise((resolve) => { rl.question(`${question} `, resolve); rl.once('close', () => resolve('')); });
    return /^y(es)?$/i.test(String(a).trim());
  } finally { rl.close(); }
}

/**
 * `quox sessions rally [--idle [MIN]] [message...] [--yes]`. Returns the exit code: 0 posted (or nobody to nudge),
 * 1 refused or declined or a post failed, 2 bad input or no terminal for the y/N.
 * over: gatherLocal deps + { write, agentLogin (object), api, exec, rows, lastActive, statePath, hostname, now, sleep,
 * staggerMs, isTTY, ask, env, session }.
 */
export async function runRally({ idle, message, yes = false, session = null } = {}, over = {}) {
  const write = over.write || ((s) => process.stdout.write(s));
  const login = typeof over.agentLogin === 'function' ? await Promise.resolve().then(over.agentLogin).catch(() => null) : over.agentLogin;
  if (!login || typeof login !== 'object' || login.agent !== false) { // fails closed: unknown is an agent
    write(`${AGENT_RALLY_REFUSAL}${login && typeof login === 'object' && login.human ? ` (quox -p ${login.human} sessions rally)` : ''}\n`);
    return 1;
  }
  const idleMin = rallyIdleOf(idle);
  if (idleMin === undefined) { write(`--idle takes whole minutes, 1 to ${RALLY_IDLE_MAX} (got ${JSON.stringify(String(idle))}). Nothing was posted.\n`); return 2; }
  const t = rallyTextOf(message);
  if (!t.ok) { write(`${t.message}\n`); return 2; }
  const host = over.hostname ? over.hostname() : os.hostname();
  const statePath = over.statePath || RALLY_STATE_PATH;
  const now = over.now ? over.now().getTime() : Date.now();
  const left = rallyWindowLeft(readRallyState(statePath), host, now);
  if (left > 0) { write(`${rallyTooSoonLine(left)}\n`); return 1; }
  const plan = await gatherRally({ idleMin }, over);
  if (!plan.targets.length) {
    const skip = plan.skipped.length ? ` Skipped: ${plan.skipped.map((s) => `${s.name} (${s.why})`).join(', ')}.` : '';
    write(`${glyph('nobody to nudge')}\nNo running session here ${idleMin != null ? `idle over ${idleMin}m ` : ''}holds a slot, so nothing was posted.${skip}\n`);
    return 0;
  }
  const q = rallyQuestion(plan, t.text);
  if (!yes) {
    const isTTY = over.isTTY ?? !!(process.stdin.isTTY && process.stdout.isTTY);
    if (!isTTY) { write(`${q}\nNo terminal to answer y/N here. Re-run with --yes to nudge them.\n`); return 2; }
    const ok = await (over.ask || askTTY)(`${q} [y/N]`);
    if (!ok) { write('Nobody was nudged.\n'); return 1; }
  }
  const env = over.env || process.env;
  const me = String(session || env.QUOX_STREAM || `rally-${host}`).replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 64);
  // VULCAN: sessions act on slot text, so the label is the signed-in PERSON (login.human), never the caller-chosen
  // --session or $QUOX_STREAM; `me` stays the holder session the page call reports as.
  const who = typeof login.human === 'string' && /^[A-Za-z0-9_.@-]{1,64}$/.test(login.human) ? login.human : 'a person';
  const r = await sendRally(plan, t.text, { ...over, statePath, host, me, label: who });
  if (r.refused) { write(`${r.refused}\n`); return 1; }
  write(rallyReport(plan, r.results).join('\n') + '\n');
  return r.results.every((x) => x && x.ok) ? 0 : 1;
}
