/**
 * QUOXON-RESTART (owner 2026-11-17: "restart loses slot chat.... i was still reading that"): a restart keeps what this
 * window showed. The server conversation is resumed anyway, but lines that exist only in this window (slot and room
 * messages, local notes, command output) used to vanish. The old window writes its last RESTART_HISTORY_MAX history
 * items here (plain data, every string scrubbed like the dev transcript, mode 0600, tmp + rename) and hands the path
 * to its successor through the restart carry; the successor takes it once (read + delete) and replays it first.
 * A snapshot for another profile is left alone; one older than RESTART_HISTORY_TTL_MS is ignored and deleted.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { scrub } from './transcript.js';

export const RESTART_HISTORY_MAX = 400;
export const RESTART_HISTORY_TTL_MS = 10 * 60 * 1000;
export const RESTARTED_DIVIDER = '── restarted into the new version ──';
const MAX_STRING = 20000;

/** History kinds that are plain, settled data and worth seeing again. Live cards and per-window greetings are not kept. */
const KEEP = new Set(['note', 'user', 'text', 'slotmsg', 'tool', 'error', 'summary', 'bang', 'tip', 'bcard', 'help', 'object', 'aocl', 'trace']);

export const defaultRestartHistoryPath = (profile, home = homedir()) => join(home, '.quox', `restart-history-${String(profile || 'default').replace(/[^A-Za-z0-9_-]/g, '') || 'default'}.json`);

/** Every string scrubbed and capped; functions and other non-JSON values dropped (JSON round trip). */
function clean(v, depth = 0) {
  if (typeof v === 'string') { const s = scrub(v); return s.length > MAX_STRING ? `${s.slice(0, MAX_STRING)}…` : s; }
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (depth > 8 || typeof v !== 'object') return undefined;
  if (Array.isArray(v)) return v.map(x => clean(x, depth + 1)).filter(x => x !== undefined);
  const o = {};
  for (const [k, x] of Object.entries(v)) { const c = clean(x, depth + 1); if (c !== undefined) o[k] = c; }
  return o;
}

/** One kept item, or null. A run request shown before the restart is replayed settled: the live card comes back from the server feed, never from here. */
function keepItem(it) {
  if (!it || typeof it !== 'object' || !KEEP.has(it.kind)) return null;
  const { id: _id, ...rest } = it;
  let c;
  try { c = clean(JSON.parse(JSON.stringify(rest))); } catch { return null; }
  if (c?.kind === 'slotmsg' && c.line?.run && !c.line.run.settled) c.line = { ...c.line, run: { ...c.line.run, settled: 'shown before the restart', settledTone: 'dim' } };
  return c;
}

/** Write the window's history for the next window. -> true when written. */
export function saveRestartHistory(path, { profile, conversationId = null, history = [], now = Date.now() }) {
  if (!path) return false;
  const items = [];
  for (const it of (Array.isArray(history) ? history : []).slice(-RESTART_HISTORY_MAX * 2)) { const k = keepItem(it); if (k) items.push(k); }
  const d = { v: 1, profile: profile || 'default', conversationId: conversationId || null, at: now, items: items.slice(-RESTART_HISTORY_MAX) };
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
    renameSync(tmp, path);
    return true;
  } catch { return false; }
}

/** Take the snapshot once (read + delete): { conversationId, items } | null (none, corrupt, stale, or another profile's). */
export function takeRestartHistory(path, { profile, now = Date.now() }) {
  if (!path) return null;
  let d;
  try { d = JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
  if (!d || typeof d !== 'object' || d.profile !== (profile || 'default')) return null; // another profile's: leave it for its owner
  try { unlinkSync(path); } catch { /* already gone */ }
  if (!(now - Number(d.at || 0) < RESTART_HISTORY_TTL_MS) || !Array.isArray(d.items)) return null;
  const items = d.items.map(keepItem).filter(Boolean);
  return { conversationId: typeof d.conversationId === 'string' ? d.conversationId : null, items };
}

/** VULCAN: the carried path is trusted only when it is this profile's own default snapshot path; anything else is null. */
export function acceptRestartHistoryPath(path, profile, home = homedir()) {
  if (!path) return null;
  const own = defaultRestartHistoryPath(profile, home);
  return String(path) === own ? own : null;
}

/** VULCAN: a snapshot past its time is deleted on the next start even when nothing replays it. Never throws. */
export function dropStaleRestartHistory(path, { now = Date.now() } = {}) {
  if (!path) return;
  let d;
  try { d = JSON.parse(readFileSync(path, 'utf8')); } catch { return; }
  if (!(now - Number(d && d.at || 0) < RESTART_HISTORY_TTL_MS)) { try { unlinkSync(path); } catch { /* already gone */ } }
}
