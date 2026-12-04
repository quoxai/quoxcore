'use strict';

/**
 * devboxFeeds.js: DEVSUITE-TERMINAL P12 items 6 and 7. The dashboard MIRRORS three dev-box terminal tools, it never
 * replaces them:
 *   - the RepoBrain query feed (the repobrain-feed session-mail inbox the quox-repobrain-feed timer appends to);
 *   - Metron (subagent cooldown, 5h block usage) and Precompacticus (per-session context pressure);
 *   - the session-mail inboxes (~/.claude/session-mail/*.jsonl), unread counts and the latest headers.
 *
 * Every reader takes the ~/.claude root and reads ONLY the fixed files named here, never a caller-supplied path.
 * Each returns an ALLOWLISTED projection: a field reaches the caller only if it is named below, so an unexpected
 * field in a source file (an account id, a transcript path, a body) can never leak. Files are read tail-bounded
 * (a fixed byte window from the end), never whole, and symlinks are not followed. An absent file is an honest
 * empty state (present: false), never an error and never invented data.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { redactSecrets } = require('./secretRedaction.js');

const FEED_WINDOW_BYTES = 256 * 1024;
const FEED_MAX_LIMIT = 200;
const FEED_DEFAULT_LIMIT = 50;
const MAIL_WINDOW_BYTES = 512 * 1024;
const MAIL_MAX_INBOXES = 200;
const MAIL_LATEST_DEFAULT = 5;
const MAIL_LATEST_MAX = 20;
const METRON_MAX_BYTES = 8 * 1024 * 1024;
const PC_STATE_MAX_BYTES = 4096;
const PC_CONF_MAX_BYTES = 8192;
const PC_MAX_SESSIONS = 20;
const TEXT_MAX = 140;
// Mirrors metron.py: BLOCK_SECS and COOLDOWN_FRACTION.
const METRON_BLOCK_SECS = 5 * 3600;
const METRON_COOLDOWN_FRACTION = 0.85;
// Mirrors precompacticus.conf.example defaults.
const PC_DEFAULT_WARN = 75;
const PC_DEFAULT_SNAP = 88;

const INBOX_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.jsonl$/;
const PC_STATE_FILE_RE = /^[A-Za-z0-9-]{8,64}\.json$/;

function claudeRoot() {
  return process.env.QUOX_CLAUDE_ROOT || path.join(os.homedir(), '.claude');
}

/** A regular file's stat, or null when absent, a symlink, or not a file. */
function regularFile(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null; throw e; }
  return st.isFile() ? st : null;
}

/**
 * The last maxBytes of a file split into whole lines. A first line cut by the window is dropped.
 * -> null when the file is absent; { lines, truncated, size } otherwise. Never reads more than maxBytes.
 */
function readTailLines(file, maxBytes) {
  const st = regularFile(file);
  if (!st) return null;
  const size = st.size;
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  const buf = Buffer.alloc(len);
  if (len > 0) {
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
  }
  const lines = buf.toString('utf8').split('\n');
  if (start > 0) lines.shift();
  return { lines: lines.filter((l) => l.trim()), truncated: start > 0, size };
}

/** A whole small file, refused above maxBytes. -> null absent; { tooLarge: true } over the cap; { text } otherwise. */
function readSmallFile(file, maxBytes) {
  const st = regularFile(file);
  if (!st) return null;
  if (st.size > maxBytes) return { tooLarge: true };
  return { text: fs.readFileSync(file, 'utf8') };
}

function clip(v, max = TEXT_MAX) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function isoOrNull(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function secsToIso(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? new Date(v * 1000).toISOString() : null;
}

function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function parseJsonLine(line) {
  try { const v = JSON.parse(line); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}

// ---------------------------------------------------------------------------------------------------------------
// 1. RepoBrain query feed
// ---------------------------------------------------------------------------------------------------------------

const FEED_TARGET_RE = /^[A-Za-z0-9._-]{1,80}$/;

/** key=value tokens from the feed body ("target=quox-dashboard status=200"); query may be quoted. Allowlisted keys only. */
function parseFeedBody(body) {
  const out = {};
  if (typeof body !== 'string') return out;
  const re = /([a-z_]+)=("([^"]*)"|(\S+))/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const key = m[1];
    const val = m[3] !== undefined ? m[3] : m[4];
    if (key === 'target' && FEED_TARGET_RE.test(val)) out.target = val;
    else if (key === 'status' && /^\d{3}$/.test(val)) out.status = Number(val);
    else if (key === 'hits' && /^\d{1,6}$/.test(val)) out.hits = Number(val);
    else if ((key === 'ms' || key === 'duration_ms') && /^\d{1,7}(\.\d+)?$/.test(val)) out.ms = Math.round(Number(val));
    else if ((key === 'cache' || key === 'cache_hit') && /^(hit|miss|true|false|1|0)$/.test(val)) out.cache_hit = val === 'hit' || val === 'true' || val === '1';
    else if (key === 'query') out.query = clip(val);
  }
  return out;
}

/** One feed record -> the allowlisted entry. Never copies the record. */
function feedEntry(ev) {
  const b = parseFeedBody(ev.body);
  let target = b.target || null;
  if (!target && typeof ev.subject === 'string') {
    const m = ev.subject.match(/^query \(([A-Za-z0-9._-]{1,80})\)$/);
    if (m) target = m[1];
  }
  const status = b.status != null ? b.status : null;
  return {
    id: typeof ev.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(ev.id) ? ev.id : null,
    ts: isoOrNull(ev.ts),
    target,
    query: b.query || null,
    hits: b.hits != null ? b.hits : null,
    cache_hit: b.cache_hit != null ? b.cache_hit : null,
    ms: b.ms != null ? b.ms : null,
    status,
    error: status != null && status >= 400 ? `HTTP ${status}` : null,
  };
}

/**
 * GET /api/v1/devbox/repobrain-feed. since: ISO time, only newer entries. limit: 1..200 (default 50).
 * Entries newest first. present: false when the inbox file does not exist.
 */
function readRepobrainFeed({ root = claudeRoot(), since = null, limit = FEED_DEFAULT_LIMIT } = {}) {
  const n = Math.max(1, Math.min(FEED_MAX_LIMIT, Number.isInteger(limit) ? limit : FEED_DEFAULT_LIMIT));
  const sinceMs = since ? new Date(since).getTime() : null;
  const tail = readTailLines(path.join(root, 'session-mail', 'repobrain-feed.jsonl'), FEED_WINDOW_BYTES);
  const base = {
    source: 'repobrain-feed',
    note: 'The feed records queries served by the local RepoBrain container only; it carries target and HTTP status, not query text, hits, cache or timing, which show as empty until the feed records them.',
  };
  if (!tail) return { ...base, present: false, entries: [], skipped: 0, window_truncated: false };
  let skipped = 0;
  const entries = [];
  for (const line of tail.lines) {
    const ev = parseJsonLine(line);
    if (!ev || ev.type !== 'post') { skipped++; continue; }
    const e = feedEntry(ev);
    if (sinceMs != null && !(e.ts && new Date(e.ts).getTime() > sinceMs)) continue;
    entries.push(e);
  }
  return { ...base, present: true, entries: entries.slice(-n).reverse(), skipped, window_truncated: tail.truncated };
}

// ---------------------------------------------------------------------------------------------------------------
// 2. Metron + Precompacticus
// ---------------------------------------------------------------------------------------------------------------

/** metron.py cooldown(), read-only (metron supersedes stale learned limits in place; this computes the same answer). */
function metronProjection(s, nowMs) {
  const nowS = nowMs / 1000;
  const weighted = finiteOrNull(s.weighted);
  const blockStart = finiteOrNull(s.block_start);
  const inHitUntil = finiteOrNull(s.in_hit_until) || 0;
  let totals = Array.isArray(s.limit_totals) ? s.limit_totals.filter((x) => typeof x === 'number' && Number.isFinite(x)) : [];
  let lowerBound = s.limit_is_lower_bound === true;
  if (weighted != null && totals.length && weighted > Math.min(...totals)) {
    totals = totals.filter((w) => w > weighted);
    if (!totals.length) totals = [weighted];
    lowerBound = true;
  }
  const manual = finiteOrNull(s.manual_limit);
  const limit = manual || (totals.length ? Math.min(...totals) : null);
  const pct = limit && weighted != null ? Math.min(999, Math.floor((100 * weighted) / limit)) : null;
  const blockEnd = blockStart ? blockStart + METRON_BLOCK_SECS : null;

  let on = false;
  let reason = null;
  let until = null;
  if (nowS < inHitUntil) {
    on = true; reason = 'limit_hit'; until = secsToIso(inHitUntil);
  } else if (!lowerBound && limit && weighted != null && weighted >= METRON_COOLDOWN_FRACTION * limit) {
    on = true; reason = 'cooldown'; until = secsToIso(blockEnd);
  }
  return {
    present: true,
    updated_at: secsToIso(finiteOrNull(s.last_scan)),
    block: {
      started_at: secsToIso(blockStart),
      resets_at: secsToIso(blockEnd),
      ended: blockEnd != null ? nowS >= blockEnd : null,
      weighted: weighted != null ? Math.round(weighted) : null,
      limit: limit != null ? Math.round(limit) : null,
      pct,
      calibrated: limit != null,
      limit_is_lower_bound: lowerBound,
    },
    subagent_block: { on, reason, until },
  };
}

function readMetron(root, nowMs) {
  const f = readSmallFile(path.join(root, 'metron', 'state.json'), METRON_MAX_BYTES);
  if (!f) return { present: false };
  if (f.tooLarge) return { present: true, error: 'too_large' };
  const s = parseJsonLine(f.text);
  if (!s) return { present: true, error: 'unreadable' };
  return metronProjection(s, nowMs);
}

function readPrecompacticusConf(root) {
  const out = { warn_pct: PC_DEFAULT_WARN, snap_pct: PC_DEFAULT_SNAP };
  const f = readSmallFile(path.join(root, 'precompacticus', 'precompacticus.conf'), PC_CONF_MAX_BYTES);
  if (!f || f.tooLarge) return out;
  for (const line of f.text.split('\n')) {
    const m = line.match(/^\s*(WARN_PCT|SNAP_PCT)\s*=\s*(\d{1,3})\s*$/);
    if (!m) continue;
    const v = Number(m[2]);
    if (v < 1 || v > 100) continue;
    if (m[1] === 'WARN_PCT') out.warn_pct = v; else out.snap_pct = v;
  }
  return out;
}

function readPrecompacticus(root) {
  const dir = path.join(root, 'precompacticus', 'state');
  let dirents;
  try { dirents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { present: false, sessions: [], ...readPrecompacticusConf(root) };
    throw e;
  }
  const files = [];
  for (const d of dirents) {
    if (!d.isFile() || !PC_STATE_FILE_RE.test(d.name)) continue;
    const full = path.join(dir, d.name);
    const st = regularFile(full);
    if (st) files.push({ name: d.name, full, mtime: st.mtimeMs });
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const sessions = [];
  for (const f of files.slice(0, PC_MAX_SESSIONS)) {
    const r = readSmallFile(f.full, PC_STATE_MAX_BYTES);
    const s = r && r.text ? parseJsonLine(r.text) : null;
    if (!s) continue;
    const pct = finiteOrNull(s.pct);
    sessions.push({
      session: f.name.slice(0, 8),
      pct: pct != null ? Math.max(0, Math.min(100, Math.round(pct))) : null,
      band: Number.isInteger(s.band) ? s.band : null,
      snapshotted: s.snapshotted === true,
      updated_at: new Date(f.mtime).toISOString(),
    });
  }
  return { present: true, ...readPrecompacticusConf(root), sessions, total_sessions: files.length };
}

/** GET /api/v1/devbox/usage: the 5h block, the subagent block, per-session context pressure. Allowlisted. */
function readUsage({ root = claudeRoot(), now = Date.now() } = {}) {
  return { metron: readMetron(root, now), precompacticus: readPrecompacticus(root) };
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Session mail
// ---------------------------------------------------------------------------------------------------------------

function firstLine(v) {
  if (typeof v !== 'string') return null;
  const l = v.split('\n').find((x) => x.trim());
  return l ? clip(redactSecrets(l)) : null;
}

/** Session-mail text is written by other sessions: redact secret shapes BEFORE clipping, so a cut never hides one. */
function mailText(v, max) {
  return typeof v === 'string' ? clip(redactSecrets(v), max) : null;
}

function mailHeader(ev, inbox) {
  return {
    id: typeof ev.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(ev.id) ? ev.id : null,
    type: ev.type === 'reply' ? 'reply' : 'post',
    from: mailText(ev.from, 80),
    to: inbox,
    ts: isoOrNull(ev.ts),
    subject: mailText(ev.subject) || firstLine(ev.body),
  };
}

function summariseInbox(file, inbox, latest) {
  const tail = readTailLines(file, MAIL_WINDOW_BYTES);
  if (!tail) return null;
  const events = [];
  for (const line of tail.lines) {
    const ev = parseJsonLine(line);
    if (ev && (ev.type === 'post' || ev.type === 'reply')) events.push(ev);
  }
  const answered = new Set(events.filter((e) => e.type === 'reply' && typeof e.in_reply_to === 'string').map((e) => e.in_reply_to));
  const posts = events.filter((e) => e.type === 'post');
  const unread = posts.filter((e) => !answered.has(e.id)).length;
  const headers = events.map((e) => mailHeader(e, inbox));
  headers.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
  return {
    inbox,
    unread,
    posts: posts.length,
    replies: events.length - posts.length,
    last_ts: headers.length ? headers[0].ts : null,
    latest: headers.slice(0, latest),
    window_truncated: tail.truncated,
  };
}

/** GET /api/v1/devbox/session-mail: per inbox, unread (open threads: a post with no reply) and the latest headers. */
function readSessionMail({ root = claudeRoot(), latest = MAIL_LATEST_DEFAULT } = {}) {
  const n = Math.max(1, Math.min(MAIL_LATEST_MAX, Number.isInteger(latest) ? latest : MAIL_LATEST_DEFAULT));
  const dir = path.join(root, 'session-mail');
  const note = 'Session mail has no read receipts: unread counts open threads (a post with no reply yet) within the last 512 KB of each inbox.';
  let dirents;
  try { dirents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { present: false, note, inboxes: [], total_unread: 0, inbox_count: 0 };
    throw e;
  }
  const names = dirents.filter((d) => d.isFile() && INBOX_FILE_RE.test(d.name)).map((d) => d.name).sort();
  const inboxes = [];
  for (const name of names.slice(0, MAIL_MAX_INBOXES)) {
    const s = summariseInbox(path.join(dir, name), name.slice(0, -'.jsonl'.length), n);
    if (s) inboxes.push(s);
  }
  inboxes.sort((a, b) => String(b.last_ts || '').localeCompare(String(a.last_ts || '')));
  return {
    present: true,
    note,
    inboxes,
    total_unread: inboxes.reduce((t, i) => t + i.unread, 0),
    inbox_count: names.length,
    inboxes_truncated: names.length > MAIL_MAX_INBOXES,
  };
}

module.exports = {
  claudeRoot,
  readTailLines,
  readRepobrainFeed,
  readUsage,
  readSessionMail,
  metronProjection,
  FEED_WINDOW_BYTES,
  FEED_MAX_LIMIT,
  MAIL_WINDOW_BYTES,
  MAIL_MAX_INBOXES,
};
