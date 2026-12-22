/**
 * TUI SESSION LOG (owner quox#2310: "a proper session log / audit trail that it can reload in full"). Every chat line
 * this window shows (owner turns, finalized agent answers, slot messages in and out) is appended to the collector's
 * per-user, per-session-key log (POST /api/v1/tui/session-log/:key). A new window with the same session key reads the
 * whole log back (every page, no cap) and shows it before anything new, so a restart, clean or an unclean kill, keeps
 * the chat.
 *
 * Lines carry a client id (cid). A line restored from the log, or from the restart snapshot, is never appended again,
 * and the reader skips any line whose cid is already on screen (the snapshot's copy) or was appended by this window.
 *
 * Appends are batched; a failed batch stays queued and is retried with capped backoff (failures counted apart from
 * successes, never a tight loop). A 404 means the server has no such route: logging switches off for this window.
 * Another 4xx refuses the batch for good: it is dropped (counted) rather than retried forever.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export const SESSION_LOG_DIVIDER = '── earlier in this session ──';
export const SESSION_LOG_RETRY_DELAYS = [1000, 2000, 5000, 10000, 30000, 60000];
const BATCH_MAX = 200;
const QUEUE_MAX = 5000;
const DEBOUNCE_MS = 30;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A session name as a server-safe key (one path segment): unsafe characters become '-'. null when nothing is left. */
export function sessionLogKeyOf(name) {
  if (name == null) return null;
  const k = String(name).trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);
  return KEY_RE.test(k) ? k : null;
}

export const defaultSessionLogKeyPath = (profile, home = homedir()) => join(home, '.quox', `tui-session-key-${String(profile || 'default').replace(/[^A-Za-z0-9_-]/g, '') || 'default'}`);

/** The stable per-profile key for a window with no session name: read it, or create and persist one. null on failure. */
export function stableSessionLogKey(path) {
  if (!path) return null;
  try { const k = readFileSync(path, 'utf8').trim(); if (KEY_RE.test(k)) return k; } catch { /* none yet */ }
  const k = `w-${randomBytes(8).toString('hex')}`;
  try { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, `${k}\n`, { mode: 0o600 }); return k; } catch { return null; }
}

/** A history item -> a log line (without cid), or null when the item is not a chat line. */
export function lineOfItem(it, { orgId = null, slot = null } = {}) {
  if (!it || it.restored) return null;
  if (it.kind === 'user' && !it.echo && typeof it.text === 'string' && it.text.trim()) return { kind: 'user', text: it.text, org_id: orgId };
  if (it.kind === 'text' && typeof it.text === 'string' && it.text.trim()) return { kind: 'agent', text: it.text, org_id: orgId };
  if (it.kind === 'slotmsg' && it.line && typeof it.line.text === 'string') {
    return { kind: 'slot', text: it.line.text, org_id: orgId, ...(slot ? { slot } : {}), ...(it.line.who ? { from: String(it.line.who) } : {}), ...(it.line.out ? { out: true } : {}) };
  }
  return null;
}

const hhmm = (ts) => { const d = new Date(ts); return Number.isFinite(d.getTime()) ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : ''; };

/** A log line -> a history item marked restored (so it is never appended again), or null for an unknown kind. */
export function itemOfLine(l) {
  if (!l || typeof l.text !== 'string') return null;
  const base = { restored: true, ...(l.cid ? { logCid: l.cid } : {}) };
  if (l.kind === 'user') return { ...base, kind: 'user', text: l.text, queued: false };
  if (l.kind === 'agent') return { ...base, kind: 'text', text: l.text };
  if (l.kind === 'slot') return { ...base, kind: 'slotmsg', line: { glyph: l.out ? '→' : '◆', who: l.from || l.slot || 'slot', time: hhmm(l.ts), text: l.text, ...(l.out ? { out: true } : {}) } };
  return null;
}

/**
 * createSessionLogger({ api, key }) -> { add(line) -> cid, readAll() -> lines, mine: Set<cid>, stop(), stats() }.
 * api: { sessionLogAppend(key, lines) -> { ok, status? }, sessionLogRead(key, after) -> { ok, lines, next } }.
 */
export function createSessionLogger({ api, key, retryDelays = SESSION_LOG_RETRY_DELAYS, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const queue = []; const mine = new Set();
  let inflight = false; let timer = null; let failures = 0; let dropped = 0; let off = false; let stopped = false; let n = 0;
  const prefix = randomBytes(4).toString('hex');
  const arm = (ms) => { if (timer || stopped || off) return; timer = setTimer(() => { timer = null; flush(); }, ms); timer?.unref?.(); };
  async function flush() {
    if (inflight || stopped || off || !queue.length) return;
    inflight = true;
    const batch = queue.slice(0, BATCH_MAX);
    let r;
    try { r = await api.sessionLogAppend(key, batch); } catch (e) { r = { ok: false, message: e?.message, status: e?.status || null }; }
    inflight = false;
    if (r?.ok) { queue.splice(0, batch.length); failures = 0; if (queue.length) arm(0); return; }
    const st = Number(r?.status) || 0;
    if (st === 404) { off = true; queue.length = 0; return; } // an older server without the route: stop for this window
    if (st >= 400 && st < 500 && st !== 408 && st !== 429) { queue.splice(0, batch.length); dropped += batch.length; if (queue.length) arm(0); return; } // refused for good: retire it
    failures++;
    arm(retryDelays[Math.min(failures - 1, retryDelays.length - 1)]);
  }
  return {
    key,
    mine,
    add(line) {
      if (off || stopped || !line) return null;
      const cid = `${prefix}-${++n}`;
      mine.add(cid);
      queue.push({ ...line, cid });
      if (queue.length > QUEUE_MAX) { queue.shift(); dropped++; }
      if (!failures) arm(DEBOUNCE_MS);
      return cid;
    },
    /** Every line of the log, every page to the end. null when the read failed (the caller shows nothing from it). */
    async readAll() {
      const all = []; let after = 0;
      for (;;) {
        let r;
        try { r = await api.sessionLogRead(key, after); } catch { return null; }
        if (!r?.ok) return null;
        const lines = Array.isArray(r.lines) ? r.lines : [];
        all.push(...lines);
        const next = r.next == null ? null : Number(r.next);
        if (next == null || !lines.length || !(next > after)) return all; // the cursor ends, or stops moving: done, never a spin
        after = next;
      }
    },
    /** Stop the timer. flush: one last best-effort send of what is still queued (window closing), never retried. */
    stop({ flush: last = false } = {}) {
      stopped = true; if (timer) { clearTimer(timer); timer = null; }
      if (last && !off && !inflight && queue.length) { const batch = queue.splice(0, BATCH_MAX); Promise.resolve().then(() => api.sessionLogAppend(key, batch)).catch(() => {}); }
    },
    stats: () => ({ queued: queue.length, failures, dropped, off }),
  };
}
