/**
 * QUOXON restore (owner 2026-11-16, after a reboot killed ~21 tmux Claude sessions): `quox sessions restore`
 * (alias `quox restore`). ONE engine for the CLI, Quoxon's /restore and chat:
 *   1. buildRestorePlan: what WAS running before the last boot (saved conversations active in the --hours before
 *      boot that are not running now, plus stale slots whose holder is not live), grouped as agent-attached
 *      sessions, stream sessions and slots with no live holder, each with a suggested action;
 *   2. chooseRows / the checklist: what the person ticks (--yes takes the suggestions);
 *   3. executeRestore: starts each chosen one DETACHED in its governed tmux session (governedSession.startDetached,
 *      the same path `quox sessions attach --detached` takes), at most `parallel` at a time, each lane waiting until
 *      its session shows live before it starts the next.
 * Only a person restores (sessionVerbs refuses agent logins the same way); reading the plan is open.
 * Everything that touches the box is injected, so tests run on fakes.
 */
import os from 'node:os';
import nodeFs from 'node:fs';
import path from 'node:path';
import { startDetached, PREFIX } from './governedSession.js';
import { RESUMABLE_NAME, SCAN_DAYS, listSavedConversations } from './savedConversations.js';
import { cwdUsable } from './sessionVerbs.js';
import { slotOf, gatherLocal, readNative } from './sessionResolve.js';
import { spawnSync as realSpawnSync } from 'node:child_process';
import readline from 'node:readline';
import { formatAge } from './claudeLs.js';
import { loadCore } from './restoreCore.js';
import { atShutdown, recordRows, MODEL_RE } from './restoreRecord.js';

const H = 3600000;
const D = 24 * H;

/**
 * hours: the window before boot a session must have been active in. freshFromTokens (coordinator 2026-11-16): fresh
 * is the suggestion when a handover exists and the conversation would cost this many tokens or more to resume.
 */
export const RESTORE_DEFAULTS = Object.freeze({
  hours: 24, parallel: 2, maxParallel: 4, freshFromTokens: 60000, openWorkDays: 3, idleSkipDays: 3,
  liveTimeoutMs: 90000, pollMs: 2000, staggerMs: 20000, wakeDelayMs: 3000,
});

/** AS-18: the one prompt typed into a session this verb resumed, once it is up. */
const TMUX_ID_RE = /^\$\d{1,9}$/;
export const WAKE_PROMPT = 'You were restored after a reboot. Read your handover and carry on.';

/** Strip control characters (escape sequences, newlines) from anything a server or a file supplied. */
export const cleanText = (v) => String(v ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, '');

const okName = (v) => typeof v === 'string' && RESUMABLE_NAME.test(v);
const lc = (v) => String(v || '').toLowerCase();
const bare = (v) => String(v || '').replace(/^quox-/, '');

/** /proc/uptime text -> boot time in ms, or null. */
export function bootTimeMs({ uptimeText, nowMs }) {
  const up = Number.parseFloat(String(uptimeText || '').trim().split(/\s+/)[0]);
  return Number.isFinite(up) && up >= 0 ? nowMs - Math.round(up * 1000) : null;
}

/** Resume cost: transcript bytes / 4. */
export const tokensOf = (bytes) => (Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / 4) : 0);

export function tokenLabel(n) {
  if (n >= 1e6) return `~${(n / 1e6).toFixed(1)}M tokens`;
  if (n >= 1000) return `~${Math.round(n / 1000)}k tokens`;
  return `~${n} tokens`;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The newest handover for the first key that has one. Two passes: first handover-<key>-<date>...md (the date right
 * after the key, so `seer` prefers handover-seer-2026-... over handover-seer-proof-reviewer-...), then, only when no
 * key had one, handover-<key>-<more words>-<date>...md (ENQRYPT -> handover-enqrypt-e6-2026-11-16.md; live finding
 * 2026-11-16: four sessions with a handover read as "no open work" on the strict pass alone).
 * files: [{ name, path, mtimeMs }].
 */
export function newestHandover(keys, files) {
  const ks = [...new Set((keys || []).filter(Boolean).map(lc))];
  for (const loose of [false, true]) {
    for (const k of ks) {
      const re = new RegExp(`^handover-${escapeRe(k)}-${loose ? '(?:[a-z0-9]+-)+' : ''}\\d{4}-\\d{2}-\\d{2}[^/]*\\.md$`);
      const hits = (files || []).filter((f) => f && re.test(lc(f.name)));
      if (hits.length) return hits.sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    }
  }
  return null;
}

const GENERIC_WORDS = new Set(['quox', 'agent', 'session', 'stream', 'term', 'terminal']);
/** The names a session's handover may be filed under: its name, without AGENT-, without hyphens, agent, slot, first word. */
export function handoverKeys(name, agent, slot) {
  const n = lc(name);
  const first = n.split('-')[0];
  return [n, n.replace(/^agent-/, ''), n.replace(/-/g, ''), agent, slot, first.length >= 4 && !GENERIC_WORDS.has(first) ? first : null];
}

const KIND_ORDER = { agent: 0, stream: 1, slot: 2 };
export const GROUP_TITLES = { agent: 'Agent-attached sessions', stream: 'Stream sessions', slot: 'Slots with no live holder' };

/**
 * -> { boot_ms, hours, rows, counts }. Each row: { name, kind, agent, slot, last_active, unread, was_busy, handover,
 * tokens, session_id, cwd, suggest: resume|fresh|skip, why, default_action, suggested }.
 * saved: named conversations ({ name, sessionId, cwd, lastActive, bytes }) recent enough to fall in the window;
 * savedAll: a wider list a stale slot's holder is looked up in. live: lower-case names and session ids running now.
 */
export function buildRestorePlan({
  nowMs, bootMs, localHost = null, saved = [], savedAll = [], live = new Set(), index = null, held = {},
  kitAgents = new Map(), handovers = [], core = [], record = [], hours = RESTORE_DEFAULTS.hours, freshFromTokens = RESTORE_DEFAULTS.freshFromTokens,
  openWorkDays = RESTORE_DEFAULTS.openWorkDays, idleSkipDays = RESTORE_DEFAULTS.idleSkipDays,
}) {
  const from = bootMs - hours * H;
  const isLive = (name, id) => live.has(lc(name)) || (id && live.has(lc(id)));
  const indexRows = ((index && index.groups) || []).flatMap((g) => g.rows || []);
  const here = (r) => !r.host || !localHost || r.host === localHost;
  const staleSlots = indexRows.filter((r) => r && r.kind === 'slot' && r.state === 'failing' && here(r));
  const busy = new Set(indexRows.filter((r) => r && r.kind === 'tmux' && here(r) && (['working', 'waiting'].includes(r.state) || ['busy', 'waiting'].includes(r.native))).map((r) => lc(r.name)));
  const slotByHolder = new Map();
  for (const s of staleSlots) { const h = lc(bare(s.holder_session)); if (h && !slotByHolder.has(h)) slotByHolder.set(h, s); }

  const rows = [];
  const seen = new Set();
  const add = (base) => {
    const slotRow = slotByHolder.get(lc(base.name)) || null;
    const slot = base.slot || slotOf(held, base.name) || (slotRow ? cleanText(slotRow.name) || null : null);
    const agent = base.agent || kitAgents.get(lc(base.name)) || (slotRow && slotRow.agent ? cleanText(slotRow.agent) || null : null);
    const handover = newestHandover(handoverKeys(base.name, agent, slot), handovers);
    const unread = Number((slotRow && slotRow.unread) || base.unread || 0) || 0;
    const wasBusy = busy.has(lc(base.name));
    const tokens = tokensOf(base.bytes);
    const recentHandover = !!(handover && nowMs - handover.mtimeMs < openWorkDays * D);
    const idleMs = Number.isFinite(base.lastActive) ? nowMs - base.lastActive : Infinity;
    const defaultAction = base.sessionId ? 'resume' : 'fresh';
    let suggest; let why;
    if (idleMs > idleSkipDays * D) { suggest = 'skip'; why = Number.isFinite(idleMs) ? `idle ${formatAge(idleMs / 1000)}` : 'no activity recorded'; }
    else if (!base.recorded && !recentHandover && !unread && !wasBusy) { suggest = 'skip'; why = 'no open work'; } // AS-18: running at shutdown IS open work
    else if (!base.sessionId && !handover) { suggest = 'skip'; why = 'no conversation or handover to start from'; }
    else if (base.sessionId && !(handover && tokens >= freshFromTokens)) { suggest = 'resume'; why = handover ? 'short conversation' : 'no handover to start from'; }
    else { suggest = 'fresh'; why = base.sessionId ? `${tokenLabel(tokens)} to resume; handover exists` : 'no saved conversation'; }
    rows.push({
      name: base.name, kind: base.kind || (agent ? 'agent' : 'stream'), agent, slot,
      last_active: Number.isFinite(base.lastActive) ? new Date(base.lastActive).toISOString() : null,
      unread, was_busy: wasBusy,
      handover: handover ? { path: handover.path, name: handover.name, age_h: Math.round((nowMs - handover.mtimeMs) / H) } : null,
      tokens, session_id: base.sessionId || null, cwd: base.cwd || null,
      suggest, why, default_action: defaultAction, suggested: suggest !== 'skip', core: false,
      ...(base.recorded ? { recorded: true, model: base.model || null, recorded_slot: base.slot || null } : {}),
    });
    seen.add(lc(base.name));
  };

  // AS-18 (owner 2026-11-18): the durable record first. What was running at shutdown is resumed by its EXACT recorded
  // conversation id (a saved conversation with the same title never stands in for it), in its recorded folder.
  const savedById = new Map([...(savedAll || []), ...(saved || [])].filter((x) => x && x.sessionId).map((x) => [lc(x.sessionId), x]));
  for (const c of record || []) {
    if (!c || !okName(c.name) || seen.has(lc(c.name)) || isLive(c.name, c.sessionId)) continue;
    const sv = c.sessionId ? savedById.get(lc(c.sessionId)) : null;
    add({
      name: c.name, sessionId: c.sessionId || null, cwd: c.cwd || (sv && sv.cwd) || null, bytes: sv ? sv.bytes : 0,
      lastActive: Number.isFinite(c.lastActive) ? c.lastActive : (sv ? sv.lastActive : NaN),
      agent: c.agent || null, slot: c.slot || null, model: c.model || null, recorded: true,
    });
  }
  for (const c of saved || []) {
    if (!c || !okName(c.name) || seen.has(lc(c.name))) continue;
    if (!(c.lastActive >= from && c.lastActive <= bootMs)) continue;
    if (isLive(c.name, c.sessionId)) continue;
    add({ name: c.name, sessionId: c.sessionId, cwd: c.cwd, lastActive: c.lastActive, bytes: c.bytes });
  }
  for (const s of staleSlots) {
    const holder = bare(cleanText(s.holder_session));
    const name = okName(holder) ? holder : (!s.holder_session && okName(cleanText(s.name)) ? cleanText(s.name) : null);
    if (!name || seen.has(lc(name)) || live.has(lc(name))) continue;
    const c = [...(savedAll || []), ...(saved || [])].find((x) => x && lc(x.name) === lc(name)) || null;
    if (c && isLive(c.name, c.sessionId)) continue;
    const t = Date.parse(s.last_active);
    add({
      name, kind: 'slot', slot: cleanText(s.name) || null,
      agent: s.agent ? cleanText(s.agent) || null : null, unread: s.unread,
      sessionId: c ? c.sessionId : null, cwd: c ? c.cwd : null, bytes: c ? c.bytes : 0,
      lastActive: Number.isFinite(t) ? t : (c ? c.lastActive : NaN),
    });
  }
  // Owner 2026-11-16 20:23Z: the core set is always pre-ticked. A core session that is off and not already a row is
  // added (its conversation from savedAll, if any); one that is a row is ticked even when the rules said skip.
  const allSaved = [...(savedAll || []), ...(saved || [])];
  for (const e of core || []) {
    if (!e || !okName(e.name) || live.has(lc(e.name))) continue;
    let r = rows.find((x) => lc(x.name) === lc(e.name));
    if (!r) {
      const c = allSaved.find((x) => x && lc(x.name) === lc(e.name)) || null;
      if (c && isLive(c.name, c.sessionId)) continue;
      add({ name: e.name, kind: e.agent ? 'agent' : 'stream', agent: e.agent || null, slot: e.slot || null, sessionId: c ? c.sessionId : null, cwd: c ? c.cwd : null, bytes: c ? c.bytes : 0, lastActive: c ? c.lastActive : NaN });
      r = rows[rows.length - 1];
    }
    r.core = true;
    if (!r.agent && e.agent) r.agent = e.agent;
    if (!r.slot && e.slot) r.slot = e.slot;
    if (!r.suggested) {
      r.suggest = r.session_id && !(r.handover && r.tokens >= freshFromTokens) ? 'resume' : 'fresh';
      r.suggested = true;
      r.why = 'core session';
    }
  }
  rows.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (Date.parse(b.last_active) || 0) - (Date.parse(a.last_active) || 0));
  return { boot_ms: bootMs, hours, rows, counts: { total: rows.length, suggested: rows.filter((r) => r.suggested).length } };
}

/** The plan as plain lines (CLI and Quoxon). */
export function planLines(plan, { nowMs = Date.now(), host = os.hostname(), chosen = null } = {}) {
  const out = [];
  const h = cleanText(host);
  out.push(Number.isFinite(plan.boot_ms)
    ? `Ⓠ QUOX │ restore │ ${h} restarted ${formatAge((nowMs - plan.boot_ms) / 1000)} ago · ${plan.counts.total} were running · ${plan.counts.suggested} suggested`
    : `Ⓠ QUOX │ restore │ ${plan.counts.total} were running · ${plan.counts.suggested} suggested`);
  const pick = chosen ? new Map(chosen.map((c) => [lc(c.name), c.action])) : null;
  const w = Math.max(12, ...plan.rows.map((r) => r.name.length));
  for (const kind of ['agent', 'stream', 'slot']) {
    const rs = plan.rows.filter((r) => r.kind === kind);
    if (!rs.length) continue;
    out.push(`${GROUP_TITLES[kind]} (${rs.length})`);
    for (const r of rs) {
      const act = pick ? (pick.get(lc(r.name)) || 'skip') : r.suggest;
      const on = pick ? pick.has(lc(r.name)) : r.suggested;
      const t = Date.parse(r.last_active);
      const bits = [
        r.agent ? `agent ${cleanText(r.agent)}` : null,
        r.slot ? `slot ${cleanText(r.slot)}` : null,
        Number.isFinite(t) ? `${formatAge(Math.max(0, nowMs - t) / 1000)} ago` : null,
        r.handover ? `handover ${r.handover.age_h}h old` : null,
        r.unread ? `${r.unread} unread` : null,
        r.was_busy ? 'was busy' : null,
        r.core ? 'core' : null,
        r.session_id ? `${tokenLabel(r.tokens)} to resume` : 'no saved conversation',
        act === 'skip' || act !== r.suggest ? r.why : null,
      ].filter(Boolean);
      out.push(`  ${on ? '✔' : '·'} ${act.padEnd(6)} ${r.name.padEnd(w)}  ${bits.join(' · ')}`);
    }
  }
  return out;
}

/** "a, b,,c" or ['a,b','c'] -> ['a','b','c']. */
export function parseNameList(v) {
  const parts = Array.isArray(v) ? v : v == null ? [] : [v];
  return parts.flatMap((p) => String(p).split(',')).map((s) => s.trim()).filter(Boolean);
}

/**
 * Flags -> { chosen: [{ name, action }], errors }. Start: the suggestions (or --last's choices, or only --only's
 * names); then exclude (--skip) removes, --fresh / --resume set the action and include. Unknown names are errors.
 */
export function chooseRows(plan, flags = {}, last = null) {
  const errors = [];
  const byName = new Map(plan.rows.map((r) => [lc(r.name), r]));
  const known = (n) => { const r = byName.get(lc(n)); if (!r) errors.push(`${n} is not in the restore list`); return r; };
  const picked = new Map();
  const left = [];
  const names = [...parseNameList(flags.names), ...parseNameList(flags.only)];
  if (flags.all) { // AS-18: every row that has something to start from
    for (const r of plan.rows) {
      if (r.session_id || r.handover) picked.set(lc(r.name), r.suggested ? r.suggest : r.default_action);
      else left.push(`${r.name} left out: no conversation or handover to start from.`);
    }
  } else if (flags.last) {
    if (!last || !Array.isArray(last.choices)) errors.push('No previous restore to repeat (--last).');
    else for (const c of last.choices) { const r = byName.get(lc(c.name)); if (r) picked.set(lc(r.name), r.session_id || c.action !== 'resume' ? c.action : 'fresh'); }
  } else if (names.length) {
    for (const n of names) { const r = known(n); if (r) picked.set(lc(r.name), r.suggested ? r.suggest : r.default_action); }
  } else {
    for (const r of plan.rows) if (r.suggested) picked.set(lc(r.name), r.suggest);
  }
  for (const n of parseNameList(flags.exclude)) { const r = known(n); if (r) picked.delete(lc(r.name)); }
  for (const n of parseNameList(flags.fresh)) { const r = known(n); if (r) picked.set(lc(r.name), 'fresh'); }
  for (const n of parseNameList(flags.resume)) {
    const r = known(n);
    if (!r) continue;
    if (!r.session_id) { errors.push(`${r.name} has no saved conversation to resume; use --fresh ${r.name}`); continue; }
    picked.set(lc(r.name), 'resume');
  }
  const chosen = plan.rows.filter((r) => picked.has(lc(r.name))).map((r) => ({ name: r.name, action: picked.get(lc(r.name)) }));
  return { chosen, errors, left };
}

/** The checklist's state: one entry per plan row, on = ticked. */
export function checklistInit(plan, last = null) {
  return {
    cursor: 0, done: false, cancelled: false, last,
    rows: plan.rows.map((r) => ({ name: r.name, on: r.suggested, action: r.suggested ? r.suggest : r.default_action, canResume: !!r.session_id, suggest: r.suggest, suggested: r.suggested, default_action: r.default_action })),
  };
}

/** One key -> the next state. Keys: up down space f r a n l enter q. */
export function checklistReduce(s, key) {
  const rows = s.rows.map((r) => ({ ...r }));
  const cur = rows[s.cursor];
  const n = { ...s, rows };
  switch (key) {
    case 'up': n.cursor = Math.max(0, s.cursor - 1); break;
    case 'down': n.cursor = Math.min(rows.length - 1, s.cursor + 1); break;
    case 'space': if (cur) cur.on = !cur.on; break;
    case 'f': if (cur) { cur.action = 'fresh'; cur.on = true; } break;
    case 'r': if (cur && cur.canResume) { cur.action = 'resume'; cur.on = true; } break;
    case 'a': for (const r of rows) { r.on = r.suggested; r.action = r.suggested ? r.suggest : r.default_action; } break;
    case 'n': for (const r of rows) r.on = false; break;
    case 'l': {
      const m = new Map(((s.last && s.last.choices) || []).map((c) => [lc(c.name), c.action]));
      for (const r of rows) { r.on = m.has(lc(r.name)); if (r.on) r.action = m.get(lc(r.name)) === 'resume' && r.canResume ? 'resume' : 'fresh'; }
      break;
    }
    case 'enter': n.done = true; break;
    case 'q': n.cancelled = true; break;
    default: break;
  }
  return n;
}

export const checklistChosen = (s) => s.rows.filter((r) => r.on).map((r) => ({ name: r.name, action: r.action }));

const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** The first prompt of a fresh session. */
export function freshPrompt({ name, host, bootMs, handover, slot }) {
  const where = `${cleanText(host)} restarted${Number.isFinite(bootMs) ? ` at ${utc(bootMs)}` : ''}.`;
  const read = handover
    ? `Read your newest handover (${handover.path}, also listed under ACTIVE HANDOVER in MEMORY.md) and resume from it.`
    : 'No handover was found for you: check your slot messages and your stream notes, then carry on.';
  const first = slot ? ` First re-attach your agent and re-arm your slot listener (slot ${slot}).` : '';
  return `You are ${name}. ${where} Budget is tight: keep this lean. ${read}${first}`;
}

/**
 * Owner 2026-11-20 01:2xZ ("SEER is running but has no slot"): a session restored under a name other than the one its
 * slot was held under (SEER vs SEER-TERMINAL) came back with no address. Before the start, the slot the restore point
 * recorded for THIS session is re-taken under its CURRENT name (the same checkout the start hook runs, with take, so the
 * hook's own checkout is then a refresh). Never a slot the restore point did not record; never from a different LIVE
 * holder: one running on this box now, a fresh hold on another host, or a hold whose heartbeat came after this boot
 * (a heartbeat from before the boot on this box is the session that went down with it). A live holder keeps it, the
 * session starts without it, and one plain line says so. A slot list that cannot be read changes nothing.
 * d.slotRows: async -> org slot rows; d.takeSlot: async (slot, session) -> { ok, message? }.
 * -> { slot: the slot the start should hold (null: none), line: one plain line, or null }.
 */
export async function reclaimRecordedSlot(row, d) {
  const keep = { slot: (row && row.slot) || null, line: null };
  const want = row && row.recorded === true && typeof row.recorded_slot === 'string' && row.recorded_slot ? row.recorded_slot : null;
  if (!want || lc(want) !== lc(keep.slot || '') || typeof d.slotRows !== 'function' || typeof d.takeSlot !== 'function') return keep;
  let rows;
  try { rows = await d.slotRows(); } catch { return keep; }
  const s = (Array.isArray(rows) ? rows : []).find((x) => x && lc(x.name) === lc(want));
  if (!s || !s.holder_session || s.state === 'free') return keep;
  const holder = bare(cleanText(s.holder_session));
  if (lc(holder) === lc(bare(row.name))) return keep;
  const name = cleanText(row.name);
  if (holderIsLive(s, holder, row, d)) return { slot: null, line: `Slot ${cleanText(want)} is held by ${holder}, which is live, so ${name} was started without it.` };
  let r;
  try { r = await d.takeSlot(want, row.name); } catch (e) { r = { ok: false, message: (e && e.message) || 'failed' }; }
  if (r && r.ok) return { slot: want, line: `Slot ${cleanText(want)} re-taken for ${name} (it was held under ${holder}).` };
  return { slot: null, line: `Slot ${cleanText(want)} could not be re-taken for ${name} (${cleanText((r && r.message) || 'failed')}), so it was started without it.` };
}

function holderIsLive(s, holder, row, d) {
  let local = {};
  try { local = (typeof d.local === 'function' && d.local()) || {}; } catch { local = {}; }
  const here = new Set([...(local.sessions || []), ...(local.native || [])].map((x) => lc(bare(x && x.name))).filter(Boolean));
  if (here.has(lc(holder))) return true;
  if (s.state !== 'held') return false; // stale: its heartbeat lapsed
  const host = (() => { try { return d.host || (d.hostname && d.hostname()) || null; } catch { return null; } })();
  if (s.host_id && host && s.host_id !== host) return true;
  const boot = d.bootMs ?? row.boot_ms;
  const hb = Date.parse(s.last_heartbeat_at);
  if (!Number.isFinite(boot) || !Number.isFinite(hb)) return true; // cannot tell: treat as live, never take
  return hb > boot;
}

/**
 * Start one chosen row DETACHED (governedSession.startDetached: one process per name, tmux refuses a duplicate).
 * -> { status: 'resumed' | 'started fresh' | 'already running' | 'failed', reason? }. Witnessed like attach.
 */
export async function startRow(row, d) {
  const name = row.name;
  if (!okName(name)) return { status: 'failed', reason: 'not a usable session name' };
  const host = (() => { try { return d.hostname(); } catch { return null; } })();
  let st;
  // checked before the slot is touched: a start that cannot happen never moves a slot
  if (row.action === 'resume' && !row.session_id) return { status: 'failed', reason: 'no saved conversation to resume' };
  if (row.action === 'resume' && !cwdUsable(row.cwd, d.isDir)) return { status: 'failed', reason: `its folder ${row.cwd} is gone` };
  const rs = await reclaimRecordedSlot(row, d); // owner 2026-11-20: the recorded slot follows the session's current name
  if (rs.line && typeof d.write === 'function') d.write(`${rs.line}\n`);
  const slot = rs.slot;
  if (row.action === 'resume') {
    // AS-18: by EXACT conversation id, never a title (duplicate titles open claude's picker); the recorded model kept.
    const model = typeof row.model === 'string' && MODEL_RE.test(row.model) ? ['--model', row.model] : [];
    st = startDetached({ name, agent: row.agent || null, slot, args: [...model, '--resume', row.session_id], cwd: row.cwd, holds: [row.session_id] }, d);
  } else {
    const prompt = freshPrompt({ name, host, bootMs: d.bootMs ?? row.boot_ms, handover: row.handover, slot });
    st = startDetached({ name, agent: row.agent || null, slot, args: ['--model', 'opus', '-n', name, prompt], cwd: d.home || os.homedir() }, d);
  }
  if (st.status === 'running') return { status: 'already running' };
  if (st.status !== 'started') return { status: 'failed', reason: st.reason || 'could not start' };
  try {
    await d.witness({
      act: row.action === 'resume' ? 'resume' : 'attach', name, program: 'claude', host,
      targetKind: row.kind === 'slot' ? 'slot' : row.kind === 'agent' ? 'agent' : 'session',
      conversationId: row.action === 'resume' ? row.session_id : null, detached: true,
    });
  } catch { /* a failed witness never stops the start */ }
  // VULCAN: capture the tmux session id ('$N') of the session this run just created, so the wake-up can only reach it
  // (a NAME could in theory be reused before the wake). No id captured: nothing to wake.
  let tmuxId = null;
  try {
    const q = d.spawnSync('tmux', ['display-message', '-p', '-t', '=' + st.tmuxSession, '#{session_id}'], { encoding: 'utf8' });
    const v = q && q.status === 0 ? String(q.stdout || '').trim() : '';
    tmuxId = TMUX_ID_RE.test(v) ? v : null;
  } catch { tmuxId = null; }
  return { status: row.action === 'resume' ? 'resumed' : 'started fresh', tmuxSession: st.tmuxSession, tmuxId }; // ours to wake, by id only (tmuxId null: no wake)
}

/**
 * Run the chosen rows through `parallel` lanes. Each lane starts a row, then polls isLive until it shows (or
 * liveTimeoutMs passes) before its next row. One QuoxGlyph line per row. -> results in the given order.
 */
export async function executeRestore(rows, d) {
  const parallel = Math.max(1, Math.min(RESTORE_DEFAULTS.maxParallel, Number(d.parallel) || RESTORE_DEFAULTS.parallel));
  const pollMs = d.pollMs ?? RESTORE_DEFAULTS.pollMs;
  const timeout = d.liveTimeoutMs ?? RESTORE_DEFAULTS.liveTimeoutMs;
  const results = new Array(rows.length);
  let next = 0;
  // AS-18: starts at least staggerMs apart across all lanes (one claude boot at a time, as the hand script's 30 s).
  const stagger = Math.max(0, Number(d.staggerMs) || 0);
  let lastStart = null;
  let gate = Promise.resolve();
  const turn = () => {
    const p = gate.then(async () => {
      if (stagger && lastStart != null) { const w = lastStart + stagger - d.nowMs(); if (w > 0) await d.sleep(w); }
      lastStart = d.nowMs();
    });
    gate = p.catch(() => {});
    return p;
  };
  const one = async (r) => {
    await turn();
    const t0 = d.nowMs();
    let res;
    try { res = await d.start(r); } catch (e) { res = { status: 'failed', reason: (e && e.message) || 'start threw' }; }
    if (res.status === 'resumed' || res.status === 'started fresh') {
      let live = false;
      for (;;) {
        try { live = !!(await d.isLive(r)); } catch { live = false; }
        if (live || d.nowMs() - t0 >= timeout) break;
        await d.sleep(pollMs);
      }
      res = { ...res, live };
      // AS-18: one wake-up prompt, ONLY into a session this run started itself (startRow's tmuxSession) and resumed.
      if (live && res.status === 'resumed' && res.tmuxSession && typeof d.sendWake === 'function') {
        if (d.wakeDelayMs) await d.sleep(d.wakeDelayMs);
        let woke = false;
        // VULCAN: startRow always says tmuxId (null when it could not be captured: then no wake); a start without the key
        // (an injected start) keeps the name.
        try { woke = !!d.sendWake('tmuxId' in res ? res.tmuxId : res.tmuxSession, WAKE_PROMPT); } catch { woke = false; }
        res = { ...res, woke };
      }
      if (d.onSettled) d.onSettled(r, res);
    }
    const secs = Math.max(0, Math.round((d.nowMs() - t0) / 1000));
    const word = res.status === 'failed' ? `failed ${cleanText(res.reason || '')}`.trim() : res.live === false ? `${res.status}, not live yet` : res.status;
    d.write(`Ⓠ QUOX │ restore ${r.name} │ ${word} · ${secs}s\n`);
    return { name: r.name, action: r.action, ...res };
  };
  const lane = async () => {
    while (next < rows.length) {
      const i = next++;
      results[i] = await one(rows[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, rows.length) }, lane));
  return results;
}

export const LAST_PATH = () => path.join(os.homedir(), '.quox', 'restore', 'last.json');

/** Remember the plan and the choices (0600, dir 0700, written atomically). Best effort. */
export function saveLast({ bootMs, nowMs, choices, plan = null }, { fs = nodeFs, path: p = LAST_PATH() } = {}) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    const body = JSON.stringify({
      version: 1, saved_at: new Date(nowMs).toISOString(), boot: Number.isFinite(bootMs) ? new Date(bootMs).toISOString() : null,
      choices, ...(plan ? { plan: plan.rows.map((r) => ({ name: r.name, kind: r.kind, suggest: r.suggest })) } : {}),
    }, null, 2);
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, p);
    return true;
  } catch { return false; }
}

/** -> { boot, saved_at, choices } or null. Entries that are not a usable name + action are dropped. */
export function loadLast({ fs = nodeFs, path: p = LAST_PATH() } = {}) {
  try {
    const o = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!o || !Array.isArray(o.choices)) return null;
    return { ...o, choices: o.choices.filter((c) => c && okName(c.name) && (c.action === 'resume' || c.action === 'fresh')).map((c) => ({ name: c.name, action: c.action })) };
  } catch { return null; }
}

const AGENT_DIR_RE = /^[a-z0-9_-]{1,40}$/;

/**
 * Which agent each session had attached: the attach kits (~/.quox/attach/sessions/claude-<pid>/<agent>/) record the
 * session in lease-meta.json `session_label`. Only that file is read, never the token. Newest kit wins.
 * -> Map(lower-case session name -> agent id).
 */
export function kitAgentsFrom({ fs = nodeFs, base = path.join(os.homedir(), '.quox', 'attach', 'sessions') } = {}) {
  const best = new Map();
  let dirs = [];
  try { dirs = fs.readdirSync(base); } catch { return new Map(); }
  for (const dir of dirs) {
    if (!/^claude-\d+$/.test(dir)) continue;
    let agents = [];
    try { agents = fs.readdirSync(path.join(base, dir)); } catch { continue; }
    for (const a of agents) {
      if (!AGENT_DIR_RE.test(a)) continue;
      const meta = path.join(base, dir, a, 'lease-meta.json');
      try {
        const label = JSON.parse(fs.readFileSync(meta, 'utf8')).session_label;
        if (!okName(label)) continue;
        const m = fs.statSync(meta).mtimeMs;
        const k = lc(label);
        if (!best.has(k) || best.get(k).m < m) best.set(k, { a, m });
      } catch { /* no meta: unknown */ }
    }
  }
  return new Map([...best].map(([k, v]) => [k, v.a]));
}

export const COMPACT_MARKER = '"subtype":"compact_boundary"';

/**
 * What a resume actually loads: the bytes from the start of the line holding the LAST compaction boundary to the end
 * (the whole file when it was never compacted). Read backwards in chunks, so a compacted 700 MB transcript costs one
 * chunk, not the file. -> bytes, or null when unreadable.
 */
export function bytesAfterLastCompaction({ fs = nodeFs, file, size, chunk = 1 << 20 }) {
  if (!file || !(size > 0)) return 0;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const m = Buffer.from(COMPACT_MARKER);
    let end = size;
    while (end > 0) {
      const start = Math.max(0, end - chunk);
      const len = Math.min(size, end + m.length - 1) - start; // overlap so a marker across the edge is seen
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, start);
      const b = buf.subarray(0, n);
      const at = b.lastIndexOf(m);
      if (at >= 0) {
        const nl = at > 0 ? b.lastIndexOf(0x0a, at - 1) : -1;
        if (nl >= 0) return size - (start + nl + 1);
        // the line began in an earlier chunk: walk back to its newline (or the file start)
        let pos = start;
        while (pos > 0) {
          const s0 = Math.max(0, pos - chunk);
          const pb = Buffer.alloc(pos - s0);
          const k = fs.readSync(fd, pb, 0, pos - s0, s0);
          const j = pb.subarray(0, k).lastIndexOf(0x0a);
          if (j >= 0) return size - (s0 + j + 1);
          pos = s0;
        }
        return size;
      }
      end = start;
    }
    return size;
  } catch { return null; } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* closed */ } }
  }
}

/** Every handover-*.md in ~/.claude/projects/<project>/memory/: [{ name, path, mtimeMs }]. */
export function handoverFiles({ fs = nodeFs, projects = path.join(os.homedir(), '.claude', 'projects') } = {}) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(projects); } catch { return out; }
  for (const p of dirs) {
    const mem = path.join(projects, p, 'memory');
    let names = [];
    try { names = fs.readdirSync(mem); } catch { continue; }
    for (const n of names) {
      if (!/^handover-.*\.md$/.test(n)) continue;
      try { out.push({ name: n, path: path.join(mem, n), mtimeMs: fs.statSync(path.join(mem, n)).mtimeMs }); } catch { /* gone */ }
    }
  }
  return out;
}

/** sessionVerbs' agent refusal, in restore's words: only a person restores. */
export const restoreRefusalLine = ({ human = null, acting = null } = {}) => 'Not done: this login is an agent, and only a person can restore sessions. '
  + `Use your own login (quox -p ${human || '<human>'}${acting ? ' --as self' : ''} sessions restore). Reading the plan is open: --json or --dry-run.`;

/** `quox sessions restore`: the person-facing flow. Returns the exit code. */
export async function runRestore(opts = {}, d) {
  const nowMs = d.nowMs();
  const readOnly = !!opts.json || !!opts.dryRun;
  // AS-18: fails closed, as runStartName: only a login known to be a person acts; unknown is refused before anything.
  const a = d.agentLogin && typeof d.agentLogin === 'object' ? d.agentLogin : d.agentLogin === false ? { agent: false } : { agent: true };
  if (a.agent !== false && !readOnly) {
    d.write(`${restoreRefusalLine(a)}\n`);
    return 1;
  }
  let gathered;
  try { gathered = await d.gather(); } catch (e) { d.write(`quox sessions restore: ${(e && e.message) || 'could not read what was running'}\n`); return 1; }
  const { plan, note } = gathered;
  if (opts.json) { d.write(`${JSON.stringify({ ...plan, boot: Number.isFinite(plan.boot_ms) ? new Date(plan.boot_ms).toISOString() : null, note: note || null }, null, 2)}\n`); return 0; }
  if (!plan.rows.length) { d.write(`${note ? `${note}\n` : ''}Ⓠ QUOX │ restore │ Nothing to restore: no session was running in the ${plan.hours || RESTORE_DEFAULTS.hours} h before the last boot that is off now.\n`); return 0; }
  const last = loadLast({ fs: d.fs, path: d.lastPath });
  const flagged = opts.last || ['only', 'exclude', 'fresh', 'resume'].some((k) => parseNameList(opts[k]).length);
  const named = !!opts.all || parseNameList(opts.names).length > 0;
  const { chosen: fromFlags, errors, left } = chooseRows(plan, opts, last);
  if (errors.length) { d.write(`${errors.join('\n')}\nNothing was started.\n`); return 2; }
  if (left && left.length) d.write(`${left.join('\n')}\n`);
  const host = d.host || os.hostname();
  let chosen = fromFlags;
  if (d.isTTY && !opts.yes && !opts.dryRun && named) { // AS-18: names or --all: one y/N listing them, no checklist
    d.write(`${note ? `${note}\n` : ''}${planLines(plan, { nowMs, host, chosen }).join('\n')}\n`);
    if (!chosen.length) { d.write('Nothing chosen. Nothing was started.\n'); return 0; }
    const ok = await d.ask(`Restore ${chosen.length} session${chosen.length === 1 ? '' : 's'} (${chosen.map((c) => c.name).join(', ')})? Each resumes in the background in its own tmux session. [y/N]`);
    if (!ok) { d.write('Nothing was started.\n'); return 1; }
  } else if (d.isTTY && !opts.yes && !opts.dryRun) {
    if (note) d.write(`${note}\n`);
    chosen = await d.checklist(plan, { last, preset: flagged ? fromFlags : null });
    if (!chosen) { d.write('Nothing was started.\n'); return 1; }
  } else {
    const lines = planLines(plan, { nowMs, host, chosen: fromFlags });
    d.write(`${note ? `${note}\n` : ''}${lines.join('\n')}\n`);
    if (opts.dryRun) {
      d.write(`Would restore ${chosen.length}: ${chosen.map((c) => `${c.name} (${c.action})`).join(', ') || 'none'}\n`);
      return 0;
    }
    if (!opts.yes) {
      d.write('No terminal to tick boxes here: re-run with --yes to take the ✔ rows (shape it with --only, --skip, --fresh, --resume, --last), or --dry-run to see the plan.\n');
      return 2;
    }
  }
  if (!chosen.length) { d.write('Nothing chosen. Nothing was started.\n'); return 0; }
  saveLast({ bootMs: plan.boot_ms, nowMs, choices: chosen, plan }, { fs: d.fs, path: d.lastPath });
  const byName = new Map(plan.rows.map((r) => [lc(r.name), r]));
  const rows = chosen.map((c) => ({ ...byName.get(lc(c.name)), action: c.action, boot_ms: plan.boot_ms }));
  const results = await executeRestore(rows, { ...d, parallel: opts.parallel ?? d.parallel });
  const ok = results.filter((r) => r.status !== 'failed');
  const failed = results.length - ok.length;
  d.write(`Ⓠ QUOX │ restore │ Restored ${ok.length} of ${results.length}${failed ? ` · ${failed} failed ✖` : ' ✔'}\nSee them: quox sessions\n`);
  return failed ? 1 : 0;
}

/**
 * Read this box: boot time, saved conversations (with sizes), what is live now, the org index (best effort: a
 * collector that cannot be reached means no stale-slot rows, said in note), held slots, attach kits, handovers.
 * -> { plan, note }.
 */
export async function gatherRestore({ hours = RESTORE_DEFAULTS.hours } = {}, d) {
  const nowMs = d.nowMs();
  let uptimeText = '';
  try { uptimeText = d.fs.readFileSync('/proc/uptime', 'utf8'); } catch { /* not Linux */ }
  let bootMs = bootTimeMs({ uptimeText, nowMs });
  const notes = [];
  if (bootMs == null) { bootMs = nowMs; notes.push(`Boot time unknown here: showing sessions active in the last ${hours} h that are off.`); }
  const got = d.saved({ days: SCAN_DAYS, withSize: true, budgetMs: 8000 }) || { rows: [] };
  if (got.partial) notes.push('Some conversations were not read in time; run it again to see them all.');
  const near = bootMs - (hours * H) - RESTORE_DEFAULTS.idleSkipDays * D;
  const rows = (got.rows || []).map((c) => {
    if (!(c.lastActive >= near) || !c.path) return c;
    const b = d.resumeBytes({ file: c.path, size: c.bytes });
    return Number.isFinite(b) ? { ...c, bytes: b } : c;
  });
  const local = d.local();
  const live = new Set();
  for (const x of local.sessions || []) live.add(lc(x.name));
  for (const n of local.native || []) { if (n.name) live.add(lc(n.name)); if (n.sessionId) live.add(lc(n.sessionId)); }
  let index = null;
  if (d.fetchIndex) {
    try { index = await d.fetchIndex(); } catch (e) { notes.push(`Slots not checked (${cleanText((e && e.message) || 'collector unreachable')}).`); }
  }
  // AS-18: the durable record for THIS host (collector restore points): what was running when the box went down.
  let record = [];
  if (d.fetchRecord) {
    try { record = recordRows(atShutdown(await d.fetchRecord(d.host), { bootMs })); } catch (e) { notes.push(`Record not read (${cleanText((e && e.message) || 'collector unreachable')}); showing saved conversations only.`); }
  }
  const plan = buildRestorePlan({
    nowMs, bootMs, hours, localHost: d.host, saved: rows, savedAll: rows, live, index, held: local.held || {},
    kitAgents: d.kitAgents(), handovers: d.handovers(), core: d.core ? d.core() : [], record,
  });
  return { plan, note: notes.join(' ') || null };
}

/** The checklist on a terminal: arrows or j/k move, space ticks, f/r flip, a suggestions, l last, enter go, q quits. */
export function ttyChecklist(plan, { last = null, preset = null, nowMs = Date.now(), host = os.hostname(), input = process.stdin, output = process.stdout } = {}) {
  let s = checklistInit(plan, last);
  if (preset) {
    const m = new Map(preset.map((c) => [lc(c.name), c.action]));
    s = { ...s, rows: s.rows.map((r) => ({ ...r, on: m.has(lc(r.name)), action: m.get(lc(r.name)) || r.action })) };
  }
  const draw = () => {
    const chosen = checklistChosen(s);
    const lines = planLines(plan, { nowMs, host, chosen });
    let i = -1;
    const marked = lines.map((l) => (/^ {2}[✔·] /.test(l) ? (++i === s.cursor ? `> ${l.slice(2)}` : l) : l));
    output.write(`\x1b[2J\x1b[H${marked.join('\n')}\n\nspace tick · f fresh · r resume · a suggestions · n none · ${last ? 'l last time · ' : ''}enter go · q quit\n`);
  };
  return new Promise((resolve) => {
    readline.emitKeypressEvents(input);
    const raw = input.isTTY && typeof input.setRawMode === 'function';
    if (raw) input.setRawMode(true);
    const done = (v) => { input.off('keypress', onKey); if (raw) input.setRawMode(false); input.pause(); resolve(v); };
    const KEYS = { up: 'up', k: 'up', down: 'down', j: 'down', space: 'space', return: 'enter', enter: 'enter', escape: 'q', q: 'q', f: 'f', r: 'r', a: 'a', n: 'n', l: 'l' };
    const onKey = (str, key = {}) => {
      if (key.ctrl && key.name === 'c') { done(null); return; }
      const k = KEYS[key.name] || KEYS[str];
      if (!k) return;
      s = checklistReduce(s, k);
      if (s.cancelled) { done(null); return; }
      if (s.done) { done(checklistChosen(s)); return; }
      draw();
    };
    input.on('keypress', onKey);
    input.resume();
    draw();
  });
}

/** y/N on the terminal (default no). */
function askYesNo(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output });
    rl.question(`${question} `, (ans) => { rl.close(); resolve(/^y(es)?$/i.test(String(ans).trim())); });
  });
}

/** Live = its tmux session exists and `claude agents --json` lists it (by name or conversation id). */
export function realIsLive(spawnSync = realSpawnSync) {
  return async (r) => {
    const has = spawnSync('tmux', ['has-session', '-t', `=${PREFIX}${r.name}`], { stdio: 'ignore' });
    if (!has || has.status !== 0) return false;
    return readNative(spawnSync).some((n) => lc(n.name) === lc(r.name) || (r.session_id && lc(n.sessionId) === lc(r.session_id)));
  };
}

/** The real box for runRestore. fetchIndex, witness and agentLogin come from the CLI wiring. */
export function restoreDefaults(over = {}) {
  const host = os.hostname();
  const base = {
    write: (x) => process.stdout.write(x), isTTY: !!(process.stdin.isTTY && process.stdout.isTTY), nowMs: () => Date.now(), host,
    hostname: () => host, fs: nodeFs, lastPath: LAST_PATH(), spawnSync: realSpawnSync, isDir: (p) => { try { return nodeFs.statSync(p).isDirectory(); } catch { return false; } },
    witness: async () => false, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    saved: (o) => listSavedConversations(o), local: () => gatherLocal(), kitAgents: () => kitAgentsFrom(), handovers: () => handoverFiles(), resumeBytes: (o) => bytesAfterLastCompaction(o), core: () => loadCore().sessions,
    fetchIndex: null, fetchRecord: null, agentLogin: null, // AS-18: unknown login fails closed; the CLI and Quoxon say who
    staggerMs: RESTORE_DEFAULTS.staggerMs, wakeDelayMs: RESTORE_DEFAULTS.wakeDelayMs,
  };
  const d = { ...base, ...over };
  if (!d.ask) d.ask = (q) => askYesNo(q);
  // AS-18: the wake-up prompt goes ONLY to an exact quox-NAME session (executeRestore passes only ones it started).
  if (!d.sendWake) {
    d.sendWake = (target, text) => {
      // VULCAN: a captured tmux session id ('$N', or a startRow result carrying tmuxId) is preferred; a bare quox-NAME
      // still works for a caller that has nothing better. Anything else (or an object with no valid id) sends nothing.
      let t;
      if (target && typeof target === 'object') t = TMUX_ID_RE.test(String(target.tmuxId || '')) ? `${target.tmuxId}:` : null;
      else if (typeof target === 'string' && TMUX_ID_RE.test(target)) t = `${target}:`;
      else if (typeof target === 'string' && target.startsWith(PREFIX) && okName(target.slice(PREFIX.length))) t = `=${target}:`;
      else t = null;
      if (!t) return false;
      const a = d.spawnSync('tmux', ['send-keys', '-t', t, '-l', String(text)], { stdio: 'ignore' });
      if (!a || a.status !== 0) return false;
      const b = d.spawnSync('tmux', ['send-keys', '-t', t, 'Enter'], { stdio: 'ignore' });
      return !!b && b.status === 0;
    };
  }
  if (!d.isLive) d.isLive = realIsLive(d.spawnSync);
  if (!d.checklist) d.checklist = (plan, o) => ttyChecklist(plan, { ...o, nowMs: d.nowMs(), host: d.host });
  if (!d.start) d.start = (r) => startRow(r, d);
  if (!d.gather) d.gather = () => gatherRestore({ hours: d.hours }, d);
  return d;
}

export { PREFIX };
