/**
 * quoxai/quox#1819 slice 2: `quox sessions watch [names...] [--every S] [--alert SLOT] [--nudge] [--once]` and Quoxon's
 * `/orchestrator on|off`. A foreground watcher on THIS host: each tick runs the slice-1 stalls classifier
 * (sessionStalls.js gatherStalls, no screen logic of its own) and
 *   - alerts ONCE per stall episode for `limit` and `quiet`, as one room post into the alert slot (`slot say --room`),
 *     plus ONE follow-up when the same episode is still there 30 min after the alert. A session that recovers ends
 *     its episode; a later stall alerts again. `permission` is NOT alerted here: ~/.claude/hooks/stuck-session-alert.sh
 *     already alerts those from Claude Code's own notification hook. `idle` is never alerted.
 *   - with --nudge, pages an `idle` session through its bound slot, once per idle episode, with the same governed call
 *     /poke uses (Quoxon turns /poke into /page, which is runBroadcast kind 'page': an urgent page with an ack, and the
 *     slot keeper's wake). Never keystrokes: this module runs no process at all; tmux is only read, by gatherStalls.
 *     An agent login is refused --nudge up front: a page that wakes a session is a person's act.
 *
 * watchTick is pure (stalls + previous episodes + clock in, actions + next episodes out); the executor is injected.
 * Episodes are kept in memory and in ~/.quox/sessions-watch.json (written tmp then rename) so a restart does not
 * re-alert the same episode.
 */
import os from 'node:os';
import { join, dirname } from 'node:path';
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from 'node:fs';
import { gatherStalls, quietMinOf, QUIET_DEFAULT, REASONS } from './sessionStalls.js';
import { RESUMABLE_NAME } from './savedConversations.js';
import { readHeldSlotsSafe } from './liveSessionsReport.js';
import { slotOf, withTimeout, LOOKUP_TIMEOUT_MS } from './sessionResolve.js';
import { runBroadcast } from '../quoxon/slash/broadcastRun.js';
import { OCULUS_WATCH_PATH, readOculusWatch, watchNamesOf } from './oculusWatch.js';

export const WATCH_EVERY_DEFAULT = 300;
export const WATCH_EVERY_MIN = 30;
export const WATCH_EVERY_MAX = 86400;
export const FOLLOW_UP_MS = 30 * 60 * 1000;
/** Reasons this watcher alerts. permission: the stuck-session-alert hook already does; idle: a person's turn. */
export const ALERT_REASONS = new Set(['limit', 'quiet', 'unsent']); // AS-13: unsent too
export const WATCH_STATE_PATH = join(os.homedir(), '.quox', 'sessions-watch.json');
export const SLOT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const AGENT_NUDGE_REFUSAL = 'Not done: this login is an agent, and a page that wakes a session is a person\'s act, so --nudge is refused. '
  + 'Watch without --nudge (alerts only), or run it as your own login.';

const lc = (s) => String(s || '').toLowerCase();
const emptyState = () => ({ v: 1, episodes: {} });

export const nudgeText = (me) => `are you there? (watch from ${me})`;
const WHAT = { limit: 'on the usage limit', quiet: 'possibly hung', unsent: 'at its prompt with words never sent' };
export function alertText({ name, reason, detail }, { followUp = false } = {}) {
  const what = [WHAT[reason] || reason, detail].filter(Boolean).join(', ');
  return `${name} is ${followUp ? 'still stalled after 30m' : 'stalled'}: ${what}. Go in: quox sessions attach ${name}`;
}

/** An agent login may watch (alerts), never nudge. -> refusal text | null. */
export function watchRefusal({ agent = false, nudge = false } = {}) {
  return agent && nudge ? AGENT_NUDGE_REFUSAL : null;
}

/** --every: whole seconds 30..86400, default 300. -> number | null (refused). */
export function everyOf(v) {
  if (v === undefined || v === null || v === '') return WATCH_EVERY_DEFAULT;
  const s = String(v).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return n >= WATCH_EVERY_MIN && n <= WATCH_EVERY_MAX ? n : null;
}

/**
 * The slot a session is bound to: its hold in this box's held-slots file, else the ONE org slot whose holder is that
 * session. A slot that merely shares the session's name is not a binding (it may be someone else's). -> slot | null.
 */
export function boundSlotFor(name, { held = {}, rows = [] } = {}) {
  const local = slotOf(held || {}, name);
  if (local) return local;
  const mine = (Array.isArray(rows) ? rows : []).filter((r) => r && r.name && r.holder_session && r.state !== 'free'
    && lc(String(r.holder_session).replace(/^quox-/, '')) === lc(name));
  return mine.length === 1 ? mine[0].name : null;
}

/**
 * Pure. One watch tick.
 * stalls: gatherStalls' result; prev: { v, episodes } | null; now: ms; opts: { alert, me, nudge, agent, bound, names }.
 * -> { actions: [{ kind: 'alert'|'page', slot, name, reason, text, followUp? }], skipped: [{ name, why }], next, refused? }
 */
export function watchTick({ stalls, prev, now, opts = {} } = {}) {
  const refused = watchRefusal(opts);
  if (refused) return { refused, actions: [], skipped: [], next: prev };
  const before = prev && prev.episodes && typeof prev.episodes === 'object' && !Array.isArray(prev.episodes) ? prev.episodes : {};
  const alert = opts.alert || 'hitl';
  const bound = opts.bound || {};
  const scope = Array.isArray(opts.names) && opts.names.length ? new Set(opts.names.map(lc)) : null;
  const unreadable = new Set(((stalls && stalls.unreadable) || []).map(lc));
  const episodes = {};
  const actions = [];
  const skipped = [];
  for (const s of (stalls && stalls.stalled) || []) {
    const key = lc(s.name);
    const old = before[key];
    const ep = old && old.reason === s.reason ? { ...old }
      : { name: s.name, reason: s.reason, since: now, alertedAt: null, followedUp: false, nudgedAt: null };
    if (ALERT_REASONS.has(s.reason)) {
      if (!ep.alertedAt) {
        actions.push({ kind: 'alert', slot: alert, name: s.name, reason: s.reason, followUp: false, text: alertText(s) });
        ep.alertedAt = now;
      } else if (!ep.followedUp && now - ep.alertedAt >= FOLLOW_UP_MS) {
        actions.push({ kind: 'alert', slot: alert, name: s.name, reason: s.reason, followUp: true, text: alertText(s, { followUp: true }) });
        ep.followedUp = true;
      }
    }
    if (s.reason === 'idle' && opts.nudge && !ep.nudgedAt) {
      const slot = bound[s.name] ?? bound[key] ?? null;
      if (slot) {
        actions.push({ kind: 'page', slot, name: s.name, reason: 'idle', text: nudgeText(opts.me || 'a person') });
        ep.nudgedAt = now;
      } else {
        skipped.push({ name: s.name, why: 'no slot, so nothing to page' });
      }
    }
    episodes[key] = ep;
  }
  // Not stalled now: recovered, so the episode ends. Except a screen that could not be read (unknown is not
  // recovered) and a session outside the names being watched (its episode belongs to another watch).
  for (const [key, ep] of Object.entries(before)) {
    if (episodes[key]) continue;
    if (unreadable.has(key) || (scope && !scope.has(key))) episodes[key] = ep;
  }
  return { actions, skipped, next: { v: 1, episodes } };
}

/** Pure. An action that was not delivered is undone in the episode, so the next tick tries it again. */
export function settleTick(next, actions = [], results = []) {
  if (!next || !next.episodes) return next;
  const episodes = { ...next.episodes };
  actions.forEach((a, i) => {
    if (results[i] && results[i].ok) return;
    const key = lc(a.name);
    if (!episodes[key]) return;
    const ep = { ...episodes[key] };
    if (a.kind === 'alert' && a.followUp) ep.followedUp = false;
    else if (a.kind === 'alert') ep.alertedAt = null;
    else if (a.kind === 'page') ep.nudgedAt = null;
    episodes[key] = ep;
  });
  return { ...next, episodes };
}

/** One line per tick: checked N, stalled M by reason, alerted A, nudged K, then what was not sent or skipped. */
export function summaryLine({ stalls = {}, tick = {}, results = [], stateError = null } = {}) {
  const stalled = stalls.stalled || [];
  const by = REASONS.map((k) => [k, stalled.filter((s) => s.reason === k).length]).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(' · ');
  const acts = tick.actions || [];
  const done = (kind) => acts.filter((a, i) => a.kind === kind && results[i] && results[i].ok).map((a) => a.name);
  const failed = acts.map((a, i) => [a, results[i]]).filter(([, r]) => !(r && r.ok)).map(([a, r]) => `${a.name} (${(r && r.message) || 'not delivered'})`);
  const named = (n) => (n.length ? ` (${n.join(', ')})` : '');
  const al = done('alert'); const pg = done('page');
  const parts = [`checked ${stalls.checked ?? 0}, stalled ${stalled.length}${by ? ` (${by})` : ''}, alerted ${al.length}${named(al)}, nudged ${pg.length}${named(pg)}`];
  if (failed.length) parts.push(`not sent: ${failed.join('; ')}`);
  if ((tick.skipped || []).length) parts.push(`skipped: ${tick.skipped.map((s) => `${s.name} (${s.why})`).join('; ')}`);
  if ((stalls.missing || []).length) parts.push(`not running here: ${stalls.missing.join(', ')}`);
  if ((stalls.unreadable || []).length) parts.push(`could not read ${stalls.unreadable.join(', ')}`);
  if (stateError) parts.push(`episodes not saved (${stateError})`);
  if (stalls.host) parts.push(stalls.host);
  return `Ⓠ QUOX │ sessions watch │ ${parts.join(' · ')}`;
}

/** The saved episodes, or an empty state for a missing, corrupt or foreign file. Never throws. */
export function readWatchState(path = WATCH_STATE_PATH) {
  try {
    const j = JSON.parse(readFileSync(path, 'utf8'));
    if (j && j.episodes && typeof j.episodes === 'object' && !Array.isArray(j.episodes)) return { v: 1, episodes: j.episodes };
  } catch { /* missing or unreadable: start empty */ }
  return emptyState();
}

/** Atomic: write a sibling tmp file (mode 0600), then rename over the real one. */
export function writeWatchState(path = WATCH_STATE_PATH, state = emptyState()) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* nothing left to clean */ }
    throw e;
  }
}

/**
 * The executor: the governed calls and nothing else. api is Quoxon's api (createApi in the CLI, the window's own in
 * Quoxon). session: the room member name the alert posts as; label: who the page says it is from.
 *   alert -> api.slotSay(slot, text, { roomSession })  (= `quox slot say SLOT --room`); not yet a member: one slotJoin, then once more
 *   page  -> runBroadcast({ kind: 'page' })            (= Quoxon /page, what /poke becomes)
 * -> async (action) => { ok, message? }
 */
export function createWatchExecutor({ api, session, label, say = () => {}, pollMs = 2000 } = {}) {
  const joined = new Set();
  return async function exec(a) {
    try {
      if (a.kind === 'alert') {
        if (!api || !api.slotSay) return { ok: false, message: 'slots are not available here' };
        let r = await api.slotSay(a.slot, a.text, { roomSession: session });
        if (r && !r.ok && r.status === 403 && /room member|has not joined/i.test(String(r.message || '')) && api.slotJoin && !joined.has(a.slot)) {
          joined.add(a.slot);
          const j = await api.slotJoin(a.slot, session, label && label !== session ? label : null); // never "name (name)" in the room (SEER sessions/slot-read)
          if (!j || !j.ok) return { ok: false, message: `could not join ${a.slot} (${(j && j.message) || 'failed'})` };
          r = await api.slotSay(a.slot, a.text, { roomSession: session });
        }
        return r && r.ok ? { ok: true } : { ok: false, message: (r && r.message) || 'failed' };
      }
      if (a.kind === 'page') {
        let failed = null;
        const capture = (line, tone) => {
          const t = String(line || '');
          if (!failed && (/^Page (failed|not delivered|outcome)/.test(t) || /not available in this mode/.test(t) || /^Usage: \/page/.test(t))) failed = t;
          say(t, tone);
        };
        await runBroadcast({ api: api || {}, kind: 'page', arg: `${a.slot} ${a.text}`, from: label || session || null, say: capture, pollMs, maxPolls: 0 });
        return failed ? { ok: false, message: failed } : { ok: true };
      }
      return { ok: false, message: `unknown action ${a.kind}` };
    } catch (e) {
      return { ok: false, message: (e && e.message) || 'failed' };
    }
  };
}

/**
 * One tick, shared by the CLI loop and Quoxon's /orchestrator: gather (slice 1), tick, execute, settle, save.
 * cfg: { names, alert, nudge, agent, me, label, quietMin }
 * d: gatherStalls deps (spawnSync, native, now, hostname) + { prev, statePath, api, exec, held, rows, say }.
 * -> { error } | { stalls, tick, results, next, sent, summary, refused? }
 */
export async function watchOnce(cfg = {}, d = {}) {
  const prev = d.prev || readWatchState(d.statePath || WATCH_STATE_PATH);
  const refused = watchRefusal(cfg);
  if (refused) return { refused, next: prev };
  const stalls = gatherStalls({ quietMin: cfg.quietMin ?? QUIET_DEFAULT, only: cfg.names && cfg.names.length ? cfg.names : null }, d);
  if (stalls.error) return { error: stalls.error, next: prev };
  const now = d.now ? d.now().getTime() : Date.now();
  const bound = {};
  const idle = stalls.stalled.filter((s) => s.reason === 'idle');
  if (cfg.nudge && idle.length) {
    let held = {};
    try { held = d.held ? d.held() : readHeldSlotsSafe(); } catch { held = {}; }
    let rows = null;
    try { rows = d.rows ? await d.rows() : (d.api && d.api.slots ? await withTimeout(d.api.slots(), LOOKUP_TIMEOUT_MS) : []); } catch { rows = null; }
    for (const s of idle) bound[s.name] = boundSlotFor(s.name, { held, rows });
  }
  const tick = watchTick({ stalls, prev, now, opts: { alert: cfg.alert || 'hitl', me: cfg.me, nudge: !!cfg.nudge, agent: !!cfg.agent, bound, names: cfg.names } });
  const exec = d.exec || createWatchExecutor({ api: d.api, session: cfg.me, label: cfg.label || cfg.me, say: d.say });
  const results = [];
  for (const a of tick.actions) results.push(await exec(a)); // one at a time: a room post and a page are never raced
  const next = settleTick(tick.next, tick.actions, results);
  let stateError = null;
  try { writeWatchState(d.statePath || WATCH_STATE_PATH, next); } catch (e) { stateError = (e && e.code) || (e && e.message) || 'write failed'; }
  return { stalls, tick, results, next, sent: tick.actions.filter((a, i) => results[i] && results[i].ok), summary: summaryLine({ stalls, tick, results, stateError }) };
}

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * `quox sessions watch`: a foreground loop. Returns the exit code (0 ran, 1 refused or tmux missing, 2 bad input).
 * over: gatherStalls deps + { write, api, agentLogin, held, statePath, sleep, stopped, env, exec }.
 */
export async function runWatch({ names = [], every, alert = 'hitl', nudge = false, once = false, session = null, quietMin, oculus = false } = {}, over = {}) {
  const write = over.write || ((s) => process.stdout.write(s));
  // QUOXIDENTITY AS-12: --oculus is the OCULUS watcher tick. The names come from the switch `quox oculus on|off`
  // writes; off watches nothing (no tmux read, no post).
  if (oculus) {
    if ((names || []).length) { write('--oculus takes no names: the names come from quox oculus on. Nothing was watched.\n'); return 2; }
    const on = watchNamesOf(readOculusWatch(over.oculusWatchPath || OCULUS_WATCH_PATH));
    if (on === null) { write('OCULUS is not watching this host (turn it on: quox oculus on). Nothing was watched.\n'); return 0; }
    names = on;
  }
  const sec = everyOf(every);
  if (sec == null) { write(`--every takes whole seconds, ${WATCH_EVERY_MIN} to ${WATCH_EVERY_MAX} (got ${JSON.stringify(String(every))}). Nothing was watched.\n`); return 2; }
  const list = (names || []).map(String);
  const bad = list.filter((n) => !RESUMABLE_NAME.test(n));
  if (bad.length) { write(`"${bad[0]}" is not a session name here: use letters, digits, - and _ only. Nothing was watched.\n`); return 2; }
  const room = String(alert || 'hitl');
  if (!SLOT_NAME.test(room)) { write(`--alert takes a slot name (letters, digits, - and _). Nothing was watched.\n`); return 2; }
  const q = quietMinOf(quietMin);
  if (q == null) { write(`--quiet-min takes whole minutes, 1 to 1440 (got ${JSON.stringify(String(quietMin))}). Nothing was watched.\n`); return 2; }
  const env = over.env || process.env;
  const host = over.hostname ? over.hostname() : os.hostname();
  const me = String(session || env.QUOX_STREAM || `watch-${host}`).replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 64);
  // VULCAN (quox#1819 slice 2, LOW): fail CLOSED. A page is a person's act and the server does not refuse an agent's
  // broadcast, so a login we cannot classify counts as an agent: --nudge is refused, alerts still run.
  let agent = true;
  try { agent = over.agentLogin ? ((await over.agentLogin()) || {}).agent !== false : true; } catch { agent = true; }
  const refused = watchRefusal({ agent, nudge });
  if (refused) { write(`${refused}\n`); return 1; }
  const statePath = over.statePath || WATCH_STATE_PATH;
  const sleep = over.sleep || sleepReal;
  const stopped = over.stopped || (() => false);
  let prev = readWatchState(statePath);
  for (;;) {
    const r = await watchOnce({ names: list, alert: room, nudge, agent, me, label: me, quietMin: q }, { ...over, prev, statePath });
    if (r.error) { write(`${r.error}\n`); if (once) return 1; } else { prev = r.next; write(`${r.summary}\n`); }
    if (once || stopped()) return 0;
    await sleep(sec * 1000);
  }
}
