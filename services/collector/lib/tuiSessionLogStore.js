'use strict';
/**
 * TUI SESSION LOG store (owner quox#2310, "a proper session log / audit trail that it can reload in full").
 * Append-only JSONL, one file per authenticated user and session key:
 *   <dataDir>/tui-session-logs/<userId>/<sessionKey>.jsonl     dataDir = dirname(AEE_DB_PATH) or /var/lib/quox
 * Each line: { seq, ts, kind: 'user'|'agent'|'slot', text, org_id, slot?, from?, out?, cid? }.
 * Nothing here rewrites or deletes a line: append() only ever adds to the end, seq increments by one per line.
 * Writes are capped (per request, per user bytes and keys), async, and serialized per user.
 * Text is bounded and passed through the collector's secret redaction (lib/secretRedaction.js redactSecrets).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const readline = require('readline');
const { redactSecrets } = require('./secretRedaction.js');

// Same single-segment shapes as lib/loopWorkspace.js: a leading alphanumeric, so '.', '..' and dotfiles never pass.
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const USER_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const KINDS = new Set(['user', 'agent', 'slot']);
const MAX_TEXT = 16000;
const MAX_FIELD = 128;
const MAX_BATCH = 500;
const MAX_READ = 500;
// Write caps (VULCAN review): bytes of serialized new lines per request, total stored bytes and log count per user.
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_USER_BYTES = 64 * 1024 * 1024;
const MAX_USER_KEYS = 50;

const validKey = (k) => typeof k === 'string' && KEY_RE.test(k);
const validUser = (u) => typeof u === 'string' && USER_RE.test(u);

function rootDir() {
  const dir = process.env.AEE_DB_PATH ? path.dirname(process.env.AEE_DB_PATH) : '/var/lib/quox';
  return path.join(dir, 'tui-session-logs');
}

/** -> absolute file for (user, key), or null when either is not a safe single path segment. */
function logPath(userId, key, root = rootDir()) {
  if (!validUser(userId) || !validKey(key)) return null;
  return path.join(root, userId, `${key}.jsonl`);
}

const short = (v) => (v == null ? undefined : redactSecrets(String(v)).slice(0, MAX_FIELD));

/** One client line -> the stored shape (without seq/ts), or { error }. */
function cleanLine(l) {
  if (!l || typeof l !== 'object') return { error: 'each line must be an object' };
  if (!KINDS.has(l.kind)) return { error: "kind must be 'user', 'agent' or 'slot'" };
  if (typeof l.text !== 'string') return { error: 'text must be a string' };
  let text = redactSecrets(l.text);
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}…`;
  const out = { kind: l.kind, text, org_id: short(l.org_id) ?? null };
  if (l.slot != null) out.slot = short(l.slot);
  if (l.from != null) out.from = short(l.from);
  if (l.out != null) out.out = Boolean(l.out);
  if (l.cid != null) out.cid = String(l.cid).slice(0, 64);
  return { line: out };
}

/** The last complete line's seq, read from the file's tail (never the whole file). 0 for an empty or missing file. */
async function tailSeq(file) {
  let fh;
  try { fh = await fsp.open(file, 'r'); } catch (e) { if (e.code === 'ENOENT') return 0; throw e; }
  try {
    const { size } = await fh.stat();
    if (!size) return 0;
    let chunk = 64 * 1024; let buf = '';
    for (let end = size; ;) {
      const start = Math.max(0, end - chunk);
      const b = Buffer.alloc(end - start);
      await fh.read(b, 0, b.length, start);
      buf = b.toString('utf8') + buf;
      const lines = buf.split('\n').filter((x) => x.trim());
      // the first piece may be a partial line unless the read reached the start of the file
      for (let i = lines.length - 1; i >= (start === 0 ? 0 : 1); i--) {
        try { const seq = Number(JSON.parse(lines[i]).seq); if (Number.isFinite(seq)) return seq; } catch { /* a torn last write: look further back */ }
      }
      if (start === 0) return 0;
      end = start; chunk *= 2;
    }
  } finally { await fh.close(); }
}

// Refusals by cap, process-wide (exported for tests and diagnostics).
const refusals = { request_bytes: 0, user_bytes: 0, user_keys: 0 };
const refusalCounts = () => ({ ...refusals });

/** One user's stored usage, from the directory (async stat per file). */
async function scanUsage(dir) {
  let names;
  try { names = await fsp.readdir(dir); } catch (e) { if (e.code === 'ENOENT') return { bytes: 0, keys: new Set() }; throw e; }
  let bytes = 0; const keys = new Set();
  for (const n of names) {
    if (!n.endsWith('.jsonl')) continue;
    try { const st = await fsp.stat(path.join(dir, n)); if (st.isFile()) { bytes += st.size; keys.add(n.slice(0, -6)); } } catch { /* vanished between readdir and stat */ }
  }
  return { bytes, keys };
}

function createTuiSessionLogStore({
  now = () => new Date().toISOString(),
  maxRequestBytes = MAX_REQUEST_BYTES,
  maxUserBytes = MAX_USER_BYTES,
  maxUserKeys = MAX_USER_KEYS,
} = {}) {
  const lastSeq = new Map(); // file -> last seq written
  const usage = new Map(); // userId -> { bytes, keys:Set } (computed once from disk, updated on each append)
  // One promise chain per USER: appends for a user run one at a time, so seq stays strictly increasing, lines never
  // interleave, and the quota check and the write it guards cannot race. Different users run concurrently.
  const chains = new Map();

  function refuse(userId, cap, status, error) {
    refusals[cap] += 1;
    console.warn(`[TuiSessionLog] append refused: user=${userId} cap=${cap}`);
    return { ok: false, status, error };
  }

  async function doAppend(userId, key, file, clean) {
    let u = usage.get(userId);
    if (!u) { u = await scanUsage(path.dirname(file)); usage.set(userId, u); }
    const isNew = !u.keys.has(key);
    if (isNew && u.keys.size >= maxUserKeys) {
      return refuse(userId, 'user_keys', 429, `session log limit reached: at most ${maxUserKeys} session logs per user`);
    }
    let seq = lastSeq.has(file) ? lastSeq.get(file) : await tailSeq(file);
    const ts = now();
    const text = clean.map((l) => JSON.stringify({ seq: ++seq, ts, ...l })).join('\n') + '\n';
    const bytes = Buffer.byteLength(text);
    if (bytes > maxRequestBytes) {
      return refuse(userId, 'request_bytes', 413, `append too large: at most ${maxRequestBytes} bytes of new lines per request`);
    }
    if (u.bytes + bytes > maxUserBytes) {
      return refuse(userId, 'user_bytes', 429, `session log storage limit reached: at most ${maxUserBytes} bytes stored per user`);
    }
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fsp.appendFile(file, text, { mode: 0o600 });
    lastSeq.set(file, seq);
    u.bytes += bytes; u.keys.add(key);
    return { ok: true, appended: clean.length, last_seq: seq };
  }

  /** Append a batch. -> Promise<{ ok, appended, last_seq } | { ok:false, status, error }>. */
  async function append({ userId, key, lines }) {
    const file = logPath(userId, key);
    if (!file) return { ok: false, status: 400, error: 'bad user or session key' };
    if (!Array.isArray(lines) || !lines.length) return { ok: false, status: 400, error: 'lines must be a non-empty array' };
    if (lines.length > MAX_BATCH) return { ok: false, status: 400, error: `at most ${MAX_BATCH} lines per append` };
    const clean = [];
    for (const l of lines) { const c = cleanLine(l); if (c.error) return { ok: false, status: 400, error: c.error }; clean.push(c.line); }
    const prev = chains.get(userId) || Promise.resolve();
    const run = prev.then(() => doAppend(userId, key, file, clean));
    const tail = run.catch(() => {}); // a failed write must not wedge the chain
    chains.set(userId, tail);
    tail.then(() => { if (chains.get(userId) === tail) chains.delete(userId); });
    return run;
  }

  /** Lines with seq > after, at most limit, streamed. -> { ok, lines, next } (next = the cursor for the next page, null at the end). */
  async function read({ userId, key, after = 0, limit = MAX_READ }) {
    const file = logPath(userId, key);
    if (!file) return { ok: false, status: 400, error: 'bad user or session key' };
    const from = Math.max(0, Number(after) || 0);
    const lim = Math.min(MAX_READ, Math.max(1, Number(limit) || MAX_READ));
    try { await fsp.access(file); } catch { return { ok: true, lines: [], next: null }; }
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    const lines = []; let more = false;
    try {
      for await (const raw of rl) {
        if (!raw.trim()) continue;
        let l; try { l = JSON.parse(raw); } catch { continue; } // a torn write is skipped, never fatal
        if (!(Number(l.seq) > from)) continue;
        if (lines.length >= lim) { more = true; break; }
        lines.push(l);
      }
    } finally { rl.close(); stream.destroy(); }
    return { ok: true, lines, next: more && lines.length ? lines[lines.length - 1].seq : null };
  }

  return { append, read };
}

module.exports = {
  createTuiSessionLogStore, logPath, validKey, validUser, refusalCounts,
  MAX_TEXT, MAX_BATCH, MAX_READ, MAX_REQUEST_BYTES, MAX_USER_BYTES, MAX_USER_KEYS,
};
