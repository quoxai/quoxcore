/**
 * QUOXIDENTITY AS-13 (owner: "how can i get last active time/date per session?"): when a session last did real work.
 *
 * last_active_at = the timestamp of the last REAL tool call in the session's Claude transcript
 * (~/.claude/projects/<dir>/<sessionId>.jsonl): an assistant line's content block of type tool_use, except waits that
 * are not work (the QUOXON keep-busy rule): a Bash call whose input mentions `slot wait` or `slot-cursor`, and the
 * Monitor tool. A tmux screen that changes (a spinner, a slot listener) is not work, which is why tmux activity is not
 * used here.
 *
 * Fast and bounded: only the last TAIL_BYTES of a transcript are read, then (when that tail holds no real call) at
 * most MAX_TAIL_BYTES once. A reader caches per file by mtime and size. A missing or unreadable transcript is null,
 * never an error. Every fs call goes through d.fs so tests inject a fake.
 */
import os from 'node:os';
import nodeFs from 'node:fs';
import path from 'node:path';
import { transcriptPaths, SESSION_ID } from './savedConversations.js';

/**
 * The same age steps as claudeLs.js formatAge (45s, 3m, 11h, 2d). Not imported: claudeLs imports governedSession, which
 * imports this module for `quox sessions ls`, and that cycle is not worth the risk for four lines.
 */
function formatAge(sec) {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export const TAIL_BYTES = 256 * 1024;
export const MAX_TAIL_BYTES = 2 * 1024 * 1024;

/** A content block that is real work: a tool call that is not a slot wait, a slot-cursor read or the Monitor tool. */
export function isRealToolUse(block) {
  if (!block || typeof block !== 'object' || block.type !== 'tool_use') return false;
  if (block.name === 'Monitor') return false;
  let s = '';
  try { s = JSON.stringify(block.input ?? {}); } catch { s = ''; }
  return !(s.includes('slot wait') || s.includes('slot-cursor'));
}

/** Pure. The ISO timestamp of the last real tool call in a block of transcript text, or null. Cut lines are skipped. */
export function lastToolCallAt(text) {
  let last = null;
  for (const line of String(text || '').split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || o.type !== 'assistant' || typeof o.timestamp !== 'string') continue;
    const content = o.message && Array.isArray(o.message.content) ? o.message.content : [];
    if (!content.some(isRealToolUse)) continue;
    const t = Date.parse(o.timestamp);
    if (Number.isFinite(t)) last = new Date(t).toISOString();
  }
  return last;
}

function readTail(fs, file, size, len) {
  const start = Math.max(0, size - len);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(len, size));
    const n = fs.readSync(fd, buf, 0, buf.length, start);
    let s = buf.subarray(0, n).toString('utf8');
    if (start > 0) s = s.slice(s.indexOf('\n') + 1); // the first line is cut
    return s;
  } finally {
    fs.closeSync(fd);
  }
}

/** The last real tool call in one transcript, reading only its tail. -> ISO | null. Never throws. */
export function readLastActive(file, over = {}) {
  const fs = over.fs || nodeFs;
  if (!file) return null;
  try {
    const size = fs.statSync(file).size;
    const first = lastToolCallAt(readTail(fs, file, size, TAIL_BYTES));
    if (first || size <= TAIL_BYTES) return first;
    return lastToolCallAt(readTail(fs, file, size, MAX_TAIL_BYTES));
  } catch {
    return null;
  }
}

/** A reader that caches per file by mtime and size (one call, or one watch). -> (file) => ISO | null. */
export function createLastActiveReader(over = {}) {
  const fs = over.fs || nodeFs;
  const cache = new Map();
  return (file) => {
    if (!file) return null;
    let st;
    try { st = fs.statSync(file); } catch { return null; }
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.at;
    const at = readLastActive(file, { fs });
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, at });
    return at;
  };
}

/** '02:45Z · 3m ago' (UTC), or '-' when unknown. */
export function lastActiveText(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!iso || !Number.isFinite(t)) return '-';
  return `${new Date(t).toISOString().slice(11, 16)}Z · ${formatAge(Math.max(0, now - t) / 1000)} ago`;
}

/** Sort comparator over ISO strings: longest idle (oldest) first, unknown last. */
export function compareIdle(a, b) {
  const ta = Date.parse(a || ''); const tb = Date.parse(b || '');
  const ka = Number.isFinite(ta); const kb = Number.isFinite(tb);
  if (ka !== kb) return ka ? -1 : 1;
  return ka ? ta - tb : 0;
}

/** <projectsDir>/<any dir>/<sessionId>.jsonl, or null. Only a UUID session id is looked up. */
function transcriptForId(d, id) {
  if (!id || !SESSION_ID.test(String(id))) return null;
  let dirs = [];
  try { dirs = d.fs.readdirSync(d.projectsDir); } catch { return null; }
  for (const dir of dirs) {
    const p = path.join(d.projectsDir, dir, `${id}.jsonl`);
    try { if (d.fs.existsSync(p)) return p; } catch { /* next */ }
  }
  return null;
}

/**
 * sessions: [{ name, sessionId? }] -> Map(lower-case name -> ISO | null). A session id (from `claude agents --json`)
 * wins; else the newest saved conversation with that name (savedConversations.js). Never throws.
 */
export function lastActiveFor(sessions, over = {}) {
  const home = over.home || os.homedir();
  const d = {
    fs: nodeFs,
    projectsDir: path.join(home, '.claude', 'projects'),
    ...over,
  };
  if (!d.transcripts) d.transcripts = () => transcriptPaths({}, d.savedOver);
  const read = d.reader || createLastActiveReader({ fs: d.fs });
  const out = new Map();
  const list = Array.isArray(sessions) ? sessions.filter((s) => s && s.name) : [];
  if (!list.length) return out;
  let byName = null;
  const names = () => {
    if (byName) return byName;
    try { byName = d.transcripts() || new Map(); } catch { byName = new Map(); }
    return byName;
  };
  for (const s of list) {
    const key = String(s.name).toLowerCase();
    let at = null;
    try {
      const byId = transcriptForId(d, s.sessionId);
      const file = byId || names().get(key) || null;
      at = file ? read(file) : null;
    } catch { at = null; }
    if (!out.has(key) || (at && compareIdle(out.get(key), at) < 0)) out.set(key, at);
  }
  return out;
}
