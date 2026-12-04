/**
 * QUOXIDENTITY AS-5: saved Claude conversations, found by name, so `quox sessions attach VULCAN` on a session
 * that is off RESUMES its conversation instead of starting an empty one.
 *
 * Claude keeps a transcript per conversation at ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl. A name set
 * with `claude -n NAME` (or /rename) is stored in it as JSON lines {"type":"custom-title","customTitle":"NAME",
 * "sessionId":"..."}, repeated through the file; other lines carry "cwd". That directory is huge (a full grep
 * took over two minutes), so this module:
 *   - only considers top-level transcripts modified in the last SCAN_DAYS days, newest first;
 *   - reads only the last CHUNK bytes of each (and the first CHUNK only when the tail has no title or no cwd);
 *   - caches what it learned in ~/.quox/saved-conversations.json keyed by path, mtime and size;
 *   - a lookup by name stops at the first (newest) match.
 * Paths are fixed under $HOME (the collector runs chat's CLI calls with HOME set to a fresh empty temp dir).
 * Every fs call goes through d.fs so tests inject a fake.
 */
import os from 'node:os';
import nodeFs from 'node:fs';
import path from 'node:path';

export const SCAN_DAYS = 30;
export const LIST_DAYS = 14;
export const CHUNK = 64 * 1024;
// 2: cwd is the top-level JSON field (VULCAN AS-5); a v1 cache held regex-read cwds, so it is read again.
const CACHE_VERSION = 2;
const DAY_MS = 86400000;
/** A name that can become a tmux target `=quox-NAME`: letters, digits, - and _ (same rule as Quoxon's SAFE_NAME). */
export const RESUMABLE_NAME = /^[A-Za-z0-9_-]{1,48}$/;
/** VULCAN (AS-5): a Claude session id is a UUID. Nothing else (a file named `--x.jsonl`) reaches `claude --resume`. */
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function defaults(over = {}) {
  const home = over.home || os.homedir();
  return {
    fs: nodeFs,
    now: () => Date.now(),
    projectsDir: path.join(home, '.claude', 'projects'),
    cachePath: path.join(home, '.quox', 'saved-conversations.json'),
    ...over,
  };
}

/** The newest custom title and the last cwd in a block of transcript text. Partial lines are skipped. */
export function parseChunk(text) {
  let title = null; let titleSession = null; let cwd = null;
  for (const line of String(text || '').split('\n')) {
    if (line.includes('"custom-title"')) {
      try {
        const o = JSON.parse(line);
        if (o && o.type === 'custom-title' && typeof o.customTitle === 'string' && o.customTitle.trim()) {
          title = o.customTitle.trim();
          titleSession = typeof o.sessionId === 'string' ? o.sessionId : null;
        }
      } catch { /* a cut line at a chunk edge */ }
    }
    // VULCAN (AS-5): only the line's own top-level "cwd", never one nested in a message or tool result.
    if (line.includes('"cwd"')) {
      try {
        const o = JSON.parse(line);
        if (o && typeof o === 'object' && !Array.isArray(o) && typeof o.cwd === 'string' && o.cwd) cwd = o.cwd;
      } catch { /* a cut line at a chunk edge */ }
    }
  }
  return { title, titleSession, cwd };
}

function readRange(d, file, start, len) {
  const fd = d.fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const n = d.fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    d.fs.closeSync(fd);
  }
}

/** Title, cwd and session id of one transcript, from its tail and (only if needed) its head. */
function inspect(d, file, size) {
  const tailStart = Math.max(0, size - CHUNK);
  let tail = readRange(d, file, tailStart, Math.min(CHUNK, size));
  if (tailStart > 0) tail = tail.slice(tail.indexOf('\n') + 1); // the first line is cut
  const t = parseChunk(tail);
  let { title, cwd } = t;
  if ((!title || !cwd) && tailStart > 0) {
    let head = readRange(d, file, 0, Math.min(CHUNK, size));
    head = head.slice(0, head.lastIndexOf('\n') + 1); // the last line is cut
    const h = parseChunk(head);
    title = title || h.title;
    cwd = cwd || h.cwd;
  }
  return { title: title || null, cwd: cwd || null };
}

function loadCache(d) {
  try {
    const c = JSON.parse(d.fs.readFileSync(d.cachePath, 'utf8'));
    if (c && c.version === CACHE_VERSION && c.files && typeof c.files === 'object') return c;
  } catch { /* none yet, or unreadable: start fresh */ }
  return { version: CACHE_VERSION, files: {} };
}

function saveCache(d, cache) {
  try {
    d.fs.mkdirSync(path.dirname(d.cachePath), { recursive: true, mode: 0o700 });
    d.fs.writeFileSync(d.cachePath, JSON.stringify(cache), { mode: 0o600 });
  } catch { /* the cache is best effort */ }
}

/** Top-level *.jsonl transcripts modified within `days`, newest first: [{ file, mtimeMs, size }]. */
function candidates(d, days) {
  const since = d.now() - days * DAY_MS;
  const out = [];
  let dirs = [];
  try { dirs = d.fs.readdirSync(d.projectsDir); } catch { return []; }
  for (const dir of dirs) {
    const full = path.join(d.projectsDir, dir);
    let names = [];
    try { names = d.fs.readdirSync(full); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const file = path.join(full, n);
      try {
        const st = d.fs.statSync(file);
        if (!st.isFile() || st.mtimeMs < since) continue;
        out.push({ file, mtimeMs: st.mtimeMs, size: st.size });
      } catch { /* gone between list and stat */ }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

const toRecord = (c, info) => {
  const id = path.basename(c.file, '.jsonl');
  if (!info.title || !info.cwd || !SESSION_ID.test(id)) return null;
  return { name: info.title, sessionId: id, cwd: info.cwd, lastActive: Math.round(c.mtimeMs), path: c.file, bytes: c.size };
};

/**
 * Walk the transcripts newest first, calling visit(record) for each named one; visit returning true stops.
 * Uses and refreshes the cache. budgetMs bounds the uncached reads (the rest are skipped, partial=true).
 * -> { partial }
 */
function walk(d, { days, budgetMs = Infinity }, visit) {
  const cache = loadCache(d);
  const files = {};
  let dirty = false; let partial = false; let stopped = false;
  const t0 = d.now();
  for (const c of candidates(d, days)) {
    const key = c.file;
    let info = cache.files[key];
    if (stopped) { if (info) files[key] = info; continue; }
    if (!info || info.mtimeMs !== c.mtimeMs || info.size !== c.size) {
      if (d.now() - t0 > budgetMs) { partial = true; continue; }
      try { info = { mtimeMs: c.mtimeMs, size: c.size, ...inspect(d, c.file, c.size) }; } catch { continue; }
      dirty = true;
    }
    files[key] = info;
    const rec = toRecord(c, info);
    if (rec && visit(rec)) stopped = true;
  }
  // Keep cached entries we did not reach this time (a lookup that stopped early), drop the ones that are gone.
  for (const [k, v] of Object.entries(cache.files)) if (!(k in files) && stopped) files[k] = v;
  if (dirty || Object.keys(files).length !== Object.keys(cache.files).length) saveCache(d, { version: CACHE_VERSION, files });
  return { partial };
}

/** The newest saved conversation called `name` (case-insensitive), or null. -> { name, sessionId, cwd, lastActive }. */
export function findSavedConversation(name, over) {
  const d = defaults(over);
  const want = String(name || '').trim().toLowerCase();
  if (!want) return null;
  let hit = null;
  try {
    walk(d, { days: SCAN_DAYS }, (rec) => {
      if (rec.name.toLowerCase() !== want) return false;
      hit = rec;
      return true;
    });
  } catch { return null; }
  if (!hit) return null;
  const { path: _p, bytes: _b, ...out } = hit;
  return out;
}

/**
 * Named conversations active within `days`, one per name (the newest), newest first, only names that can be
 * attached by name. -> { rows: [{ name, sessionId, cwd, lastActive }], partial }. withSize (restore): each row also
 * carries bytes (its transcript size) and path, for the resume-cost estimate.
 */
export function listSavedConversations({ days = LIST_DAYS, budgetMs = 5000, withSize = false } = {}, over) {
  const d = defaults(over);
  const seen = new Map();
  let partial = false;
  try {
    ({ partial } = walk(d, { days, budgetMs }, (rec) => {
      const k = rec.name.toLowerCase();
      if (RESUMABLE_NAME.test(rec.name) && !seen.has(k)) { const { path: file, bytes, ...out } = rec; seen.set(k, withSize ? { ...out, bytes, path: file } : out); }
      return false;
    }));
  } catch { return { rows: [], partial: true }; }
  return { rows: [...seen.values()], partial };
}

/**
 * QUOXIDENTITY AS-13: lower-case conversation name -> the path of its newest transcript (within `days`), for
 * last-active reads (sessionLastActive.js). Same cached walk as the listing; never throws. -> Map.
 */
export function transcriptPaths({ days = LIST_DAYS, budgetMs = 3000 } = {}, over) {
  const d = defaults(over);
  const out = new Map();
  try {
    walk(d, { days, budgetMs }, (rec) => {
      const k = rec.name.toLowerCase();
      if (!out.has(k)) out.set(k, rec.path);
      return false;
    });
  } catch { /* what was found so far */ }
  return out;
}
