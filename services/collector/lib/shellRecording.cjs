'use strict';

/**
 * DEVSUITE-TERMINAL P11: session recording for /terminal/shell/ws (local and ssh).
 *
 * Each shell session writes its OUTPUT stream as an asciicast v2 file (a JSON header line, then one
 * [seconds, "o", text] frame per output chunk and [seconds, "r", "COLSxROWS"] per resize) under
 *   <root>/<org segment>/<recording id>.cast   plus a metadata sidecar <recording id>.json
 * The root is the collector's durable data dir (/var/lib/quox, the collector-data volume).
 *
 * Input keystrokes are never recorded: the recorder has no input path at all. But echoed input DOES reach the output
 * stream (a command line like curl -u user:pass or mysql -pX, anything a program echoes back), so the output
 * redaction is what keeps it off disk; only no-echo prompts (ssh and sudo passwords) never appear. Output runs through lib/secretRedaction.js before it is
 * written, and a partial line is held until it completes, so a secret split across two PTY chunks is still matched
 * whole. A private key block is never written at any size: from its BEGIN line to its END line it becomes one
 * [private key redacted] marker, and without an END the rest of the session stays redacted.
 *
 * Each recording is capped (DEFAULT_MAX_BYTES); at the cap recording stops and the file is marked truncated (no frame
 * is ever cut in half). Recordings older than DEFAULT_RETENTION_MS are pruned by a server-side tick that counts
 * removals, keeps and failures apart, backs off while removals fail and retires an id that keeps failing.
 *
 * Read access: a local (host bash) recording, owners of the org only; an ssh recording, the session's own user or an
 * owner/admin of the same org. Ids are 24 lowercase hex characters and are
 * validated before any path is built.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { redactSecrets } = require('./secretRedaction.js');
const { isNonHumanPayload } = require('./quoxCliSession.cjs');

const DEFAULT_ROOT = '/var/lib/quox/shell-recordings';
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const RECORDING_ID_RE = /^[a-f0-9]{24}$/;
const SAFE_ORG_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LINE_HOLD_MAX = 4096;      // a partial line longer than this is written anyway (screen redraws, progress bars)
const LINE_HOLD_HARD = 64 * 1024; // ... cut at its last whitespace; with no whitespace at all, held up to this size
// A private key block: from its BEGIN line nothing is written until the matching END line, then one marker. No size
// limit: a key whose END never arrives keeps the whole remainder of the session redacted.
const KEY_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const KEY_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const KEY_MARKER = '[private key redacted]';
const KEY_TAIL = 128;            // kept (never written) so a header or END line split across chunks is still matched
const ADMIN_ROLES = new Set(['owner', 'admin']);
const LIST_LIMIT = 500;

/** The org's directory name: the org id when it is a safe segment, otherwise a hash of it. Never a raw path. */
function orgSegment(orgId) {
  if (orgId === null || orgId === undefined || orgId === '') return '_no_org';
  const s = String(orgId);
  if (SAFE_ORG_RE.test(s)) return s;
  return 'org_' + crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
}

function newRecordingId() {
  return crypto.randomBytes(12).toString('hex');
}

function writeJsonFile(fsImpl, file, obj) {
  const tmp = `${file}.tmp`;
  fsImpl.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fsImpl.renameSync(tmp, file);
}

/**
 * Start recording one shell session. Never throws: a recorder that cannot open its file is inert and reports
 * failed: true in its summary.
 * -> { id, output(text), resize(cols, rows), finish() -> Promise<summary>, summary() }
 */
function createShellRecorder({
  root = DEFAULT_ROOT, orgId = null, userId = null, mode = 'local', hostId = null, cols = 80, rows = 24,
  maxBytes = DEFAULT_MAX_BYTES, now = Date.now, fsImpl = fs, logger = console,
} = {}) {
  const id = newRecordingId();
  const startedAt = now();
  const dir = path.join(root, orgSegment(orgId));
  const castFile = path.join(dir, `${id}.cast`);
  const metaFile = path.join(dir, `${id}.json`);
  const meta = {
    id, version: 1, orgId: orgId || null, userId: userId || null, mode, hostId: hostId || null,
    startedAt, endedAt: null, bytes: 0, truncated: false, failed: false, redacted: true, inputRecorded: false,
  };

  let fd = null;
  let stream = null;
  let stopped = false;
  let pending = '';
  let pendingAt = null;
  let finishing = null;

  function fail(err) {
    meta.failed = true;
    stopped = true;
    pending = '';
    try { logger.warn(`[ShellRecording] [${id}] recording stopped: ${err && err.message}`); } catch { /* no logger */ }
  }

  try {
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fd = fsImpl.openSync(castFile, 'wx', 0o600);
    stream = fsImpl.createWriteStream(null, { fd, autoClose: true });
    stream.on('error', fail);
    writeJsonFile(fsImpl, metaFile, meta);
  } catch (err) {
    if (fd !== null && !stream) { try { fsImpl.closeSync(fd); } catch { /* already closed */ } }
    stream = null;
    fail(err);
  }

  function writeLine(obj) {
    if (stopped || !stream) return false;
    const line = JSON.stringify(obj) + '\n';
    const n = Buffer.byteLength(line);
    if (meta.bytes + n > maxBytes) {
      meta.truncated = true;
      stopped = true;
      pending = '';
      return false;
    }
    meta.bytes += n;
    stream.write(line);
    return true;
  }

  const elapsed = (at) => Math.max(0, Math.round((at - startedAt) * 1000) / 1e6);

  writeLine({
    version: 2, width: cols, height: rows, timestamp: Math.floor(startedAt / 1000),
    env: { TERM: 'xterm-256color', SHELL: '/bin/bash' },
    title: mode === 'ssh' && hostId ? `ssh ${hostId}` : 'local shell',
  });

  function emit(text, at) {
    if (!text) return;
    writeLine([elapsed(at), 'o', redactSecrets(text)]);
  }

  let inKey = false;

  // Write whatever is complete; hold a partial line so a split secret is matched whole. Inside a private key block,
  // write nothing (only a short unwritten tail is kept to find the END line) until END, then one marker.
  // force: write any partial line (resize, finish). final: the session is over, so an unclosed key ends as a marker.
  function drain(force, final = false) {
    for (;;) {
      if (inKey) {
        const end = KEY_END_RE.exec(pending);
        if (!end) {
          if (final) {
            pending = '';
            pendingAt = null;
            inKey = false;
            emit(KEY_MARKER, now());
            return;
          }
          if (pending.length > KEY_TAIL) pending = pending.slice(-KEY_TAIL);
          return;
        }
        pending = pending.slice(end.index + end[0].length);
        inKey = false;
        emit(KEY_MARKER, now());
        pendingAt = pending ? now() : null;
        continue;
      }
      if (!pending) return;
      const begin = KEY_BEGIN_RE.exec(pending);
      if (begin) {
        const before = pending.slice(0, begin.index);
        const at = pendingAt;
        pending = pending.slice(begin.index + begin[0].length);
        inKey = true;
        emit(before, at);
        pendingAt = now();
        continue;
      }
      let cut;
      if (force) {
        cut = pending.length;
      } else {
        cut = Math.max(pending.lastIndexOf('\n'), pending.lastIndexOf('\r')) + 1;
        // A long run with no line end is written up to its last whitespace before the final KEY_TAIL characters (a
        // header may be arriving), so a token is never split across frames. No whitespace: hold, up to LINE_HOLD_HARD.
        if (pending.length - cut > LINE_HOLD_MAX) {
          const limit = pending.length - KEY_TAIL;
          const head = pending.slice(cut, limit);
          const ws = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\t'));
          if (ws >= 0) cut = cut + ws + 1;
          else if (pending.length > LINE_HOLD_HARD) cut = limit;
        }
      }
      if (cut <= 0) return;
      const chunk = pending.slice(0, cut);
      const at = pendingAt;
      pending = pending.slice(cut);
      pendingAt = pending ? now() : null;
      emit(chunk, at);
      return;
    }
  }

  function output(data) {
    if (stopped || data === null || data === undefined) return;
    const text = String(data);
    if (!text) return;
    if (!pending) pendingAt = now();
    pending += text;
    drain(false);
  }

  function resize(c, r) {
    if (stopped) return;
    const cc = Number(c);
    const rr = Number(r);
    if (!Number.isInteger(cc) || !Number.isInteger(rr) || cc <= 0 || rr <= 0) return;
    drain(true);
    writeLine([elapsed(now()), 'r', `${cc}x${rr}`]);
  }

  function summary() {
    return { recordingId: id, bytes: meta.bytes, truncated: meta.truncated, failed: meta.failed };
  }

  function finish() {
    if (finishing) return finishing;
    if (!stopped) drain(true, true);
    stopped = true;
    meta.endedAt = now();
    if (!stream) {
      finishing = Promise.resolve(summary());
      return finishing;
    }
    finishing = new Promise((resolve) => {
      const done = () => {
        try { writeJsonFile(fsImpl, metaFile, meta); } catch (err) { fail(err); }
        resolve(summary());
      };
      try {
        stream.end(done);
      } catch (err) {
        fail(err);
        done();
      }
    });
    return finishing;
  }

  return { id, output, resize, finish, summary };
}

function roleOf(user) {
  return (user && (user.dashboardRole || user.role)) || null;
}

function orgOf(user) {
  return (user && (user.orgId || user.org_id)) || null;
}

// VULCAN P11: a LOCAL recording is the output of a bash on the Quox host, which is owner-only (shellWsGate ownerOnly),
// so only an owner of the org reads it, never an admin, and not its opener once demoted. Anything not explicitly
// mode 'ssh' is treated as local. An ssh recording: its own user, or an owner/admin of the same org.
// VULCAN P11: recordings are for people. The shell gate's predicate (agent, agent_ops, attach lease, non-person
// actor types) plus holder_user_id (an attach token acting for a person) and service-key callers are refused.
function isNonHumanCaller(req) {
  if (req && req.service === true) return true;
  const u = req && req.user;
  if (!u) return false;
  return isNonHumanPayload(u) || Boolean(u.holder_user_id);
}

function canSee(user, meta) {
  if (!meta || meta.orgId !== orgOf(user)) return false;
  if (meta.mode !== 'ssh') return roleOf(user) === 'owner';
  return meta.userId === user.id || ADMIN_ROLES.has(roleOf(user));
}

function readMeta(fsImpl, file) {
  try {
    return JSON.parse(fsImpl.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The recordings the user may read in their own org, newest first. Throws when there is no user or org. */
function listRecordings({ root = DEFAULT_ROOT, user, fsImpl = fs, limit = LIST_LIMIT } = {}) {
  if (!user || !user.id) throw new Error('authentication required');
  if (isNonHumanCaller({ user })) throw new Error('recordings are for people, not agents');
  const orgId = orgOf(user);
  if (!orgId) throw new Error('an org is required');
  const dir = path.join(root, orgSegment(orgId));
  let names;
  try {
    names = fsImpl.readdirSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!RECORDING_ID_RE.test(id)) continue;
    const meta = readMeta(fsImpl, path.join(dir, name));
    if (!meta || meta.id !== id || !canSee(user, meta)) continue;
    let bytes = meta.bytes;
    // P14: the sidecar is only rewritten at the end, so an in-progress recording reports its cast file's current size
    if (!meta.endedAt) {
      try { bytes = fsImpl.statSync(path.join(dir, `${id}.cast`)).size; } catch { /* no cast yet: keep the sidecar */ }
    }
    out.push({
      id, userId: meta.userId, mode: meta.mode, hostId: meta.hostId, startedAt: meta.startedAt,
      endedAt: meta.endedAt, bytes, truncated: !!meta.truncated, failed: !!meta.failed,
      endReason: meta.endReason || null,
    });
  }
  out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  return out.slice(0, limit);
}

/**
 * One recording for the user. -> { status: 200, meta, file } | { status, error }
 * 400 for an id that is not 24 lowercase hex, 404 for one that is missing OR not visible (no existence oracle).
 */
function readRecording({ root = DEFAULT_ROOT, user, id, fsImpl = fs } = {}) {
  if (!user || !user.id) return { status: 401, error: 'Authentication required' };
  if (isNonHumanCaller({ user })) return { status: 403, error: 'Recordings are for people, not agents' };
  const orgId = orgOf(user);
  if (!orgId) return { status: 403, error: 'An org is required' };
  if (typeof id !== 'string' || !RECORDING_ID_RE.test(id)) return { status: 400, error: 'Invalid recording id' };
  const dir = path.resolve(root, orgSegment(orgId));
  const file = path.resolve(dir, `${id}.cast`);
  if (path.dirname(file) !== dir) return { status: 400, error: 'Invalid recording id' };
  const meta = readMeta(fsImpl, path.join(dir, `${id}.json`));
  if (!meta || meta.id !== id || !canSee(user, meta)) return { status: 404, error: 'Recording not found' };
  if (!fsImpl.existsSync(file)) return { status: 404, error: 'Recording not found' };
  return { status: 200, meta, file };
}

/**
 * P14: a collector restart kills every live PTY without finish(), leaving its sidecar at endedAt null and bytes 0
 * ("still recording" forever). Run once at boot: every recording still in progress (and not in liveIds, the ids live in
 * this process) is finalized as ended, reason 'collector restarted', with the cast file's real size and its last
 * write time as the end (now when the cast cannot be read).
 * -> { scanned, finalized, failed, errors: [{ id, error }] }
 */
function finalizeOrphanedRecordings({ root = DEFAULT_ROOT, now = Date.now, fsImpl = fs, liveIds = null } = {}) {
  const res = { scanned: 0, finalized: 0, failed: 0, errors: [] };
  let orgDirs;
  try {
    orgDirs = fsImpl.readdirSync(root);
  } catch (err) {
    if (err && err.code === 'ENOENT') return res;
    res.failed++;
    res.errors.push({ id: null, error: `read ${root}: ${err && err.message}` });
    return res;
  }
  for (const seg of orgDirs) {
    const dir = path.join(root, seg);
    let names;
    try {
      if (!fsImpl.statSync(dir).isDirectory()) continue;
      names = fsImpl.readdirSync(dir);
    } catch (err) {
      res.failed++;
      res.errors.push({ id: null, error: `read ${seg}: ${err && err.message}` });
      continue;
    }
    for (const name of names) {
      const m = /^([a-f0-9]{24})\.json$/.exec(name);
      if (!m) continue;
      const id = m[1];
      if (liveIds && liveIds.has(id)) continue;
      const metaFile = path.join(dir, name);
      const meta = readMeta(fsImpl, metaFile);
      if (!meta || meta.id !== id || meta.endedAt) continue;
      res.scanned++;
      try {
        let bytes = meta.bytes || 0;
        let endedAt = now();
        try {
          const st = fsImpl.statSync(path.join(dir, `${id}.cast`));
          bytes = st.size;
          if (st.mtimeMs) endedAt = Math.round(st.mtimeMs);
        } catch { /* no cast file: keep the sidecar size, end now */ }
        writeJsonFile(fsImpl, metaFile, { ...meta, bytes, endedAt, endReason: 'collector restarted' });
        res.finalized++;
      } catch (err) {
        res.failed++;
        res.errors.push({ id, error: `${(err && err.code) || ''} ${(err && err.message) || err}`.trim() });
      }
    }
  }
  return res;
}

/**
 * Remove recordings older than maxAgeMs (by end, else start, else file mtime).
 * -> { scanned, removed, kept, failed, retired, errors: [{ id, error }] }   failures are never counted as removals.
 */
function pruneRecordings({ root = DEFAULT_ROOT, maxAgeMs = DEFAULT_RETENTION_MS, now = Date.now, fsImpl = fs, skip = null } = {}) {
  const res = { scanned: 0, removed: 0, kept: 0, failed: 0, retired: 0, errors: [] };
  let orgDirs;
  try {
    orgDirs = fsImpl.readdirSync(root);
  } catch (err) {
    if (err && err.code === 'ENOENT') return res;
    res.failed++;
    res.errors.push({ id: null, error: `read ${root}: ${err && err.message}` });
    return res;
  }
  const cutoff = now() - maxAgeMs;
  for (const seg of orgDirs) {
    const dir = path.join(root, seg);
    let names;
    try {
      if (!fsImpl.statSync(dir).isDirectory()) continue;
      names = fsImpl.readdirSync(dir);
    } catch (err) {
      res.failed++;
      res.errors.push({ id: null, error: `read ${seg}: ${err && err.message}` });
      continue;
    }
    const ids = new Set();
    for (const n of names) {
      const m = /^([a-f0-9]{24})\.(cast|json)$/.exec(n);
      if (m) ids.add(m[1]);
    }
    for (const id of ids) {
      if (skip && skip.has(id)) { res.retired++; continue; }
      res.scanned++;
      const castFile = path.join(dir, `${id}.cast`);
      const metaFile = path.join(dir, `${id}.json`);
      const meta = readMeta(fsImpl, metaFile);
      let at = meta && (meta.endedAt || meta.startedAt);
      if (!at) {
        try { at = fsImpl.statSync(fsImpl.existsSync(castFile) ? castFile : metaFile).mtimeMs; } catch { at = null; }
      }
      if (at && at >= cutoff) { res.kept++; continue; }
      try {
        for (const f of [castFile, metaFile]) {
          try {
            fsImpl.unlinkSync(f);
          } catch (err) {
            if (!err || err.code !== 'ENOENT') throw err;
          }
        }
        res.removed++;
      } catch (err) {
        res.failed++;
        res.errors.push({ id, error: `${(err && err.code) || ''} ${(err && err.message) || err}`.trim() });
      }
    }
  }
  return res;
}

/**
 * The retention tick: prune on an interval, log removed/kept/failed apart, back off (doubling, capped) while ticks fail
 * or find nothing to prune (counted apart: failedTicks vs emptyTicks), and retire an id whose removal failed retireAfter times in a row so it is not retried forever.
 * -> { start(), stop(), tick() }
 */
function createRetentionScheduler({
  root = DEFAULT_ROOT, maxAgeMs = DEFAULT_RETENTION_MS, intervalMs = 60 * 60 * 1000, maxDelayMs = 24 * 60 * 60 * 1000,
  retireAfter = 5, now = Date.now, fsImpl = fs, logger = console, setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  const failures = new Map();
  const retired = new Set();
  // Loop hygiene: failing ticks and empty ticks (nothing to prune) are counted apart; both back off, capped.
  const counts = { failedTicks: 0, emptyTicks: 0, failStreak: 0, emptyStreak: 0 };
  let timer = null;
  let stopped = false;

  function schedule(ms) {
    if (stopped) return;
    timer = setTimer(tick, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function tick() {
    let res;
    try {
      res = pruneRecordings({ root, maxAgeMs, now, fsImpl, skip: retired });
    } catch (err) {
      res = { scanned: 0, removed: 0, kept: 0, failed: 1, retired: retired.size, errors: [{ id: null, error: err && err.message }] };
    }
    for (const e of res.errors) {
      if (!e.id) continue;
      const n = (failures.get(e.id) || 0) + 1;
      failures.set(e.id, n);
      if (n >= retireAfter) {
        retired.add(e.id);
        failures.delete(e.id);
        try { logger.warn(`[ShellRecording] retention: retiring ${e.id} after ${n} failed removals (${e.error})`); } catch { /* no logger */ }
      }
    }
    if (res.failed) {
      counts.failedTicks++; counts.failStreak++; counts.emptyStreak = 0;
    } else if (!res.removed) {
      counts.emptyTicks++; counts.emptyStreak++; counts.failStreak = 0;
    } else {
      counts.failStreak = 0; counts.emptyStreak = 0;
    }
    const line = `[ShellRecording] retention tick: scanned ${res.scanned}, removed ${res.removed}, kept ${res.kept}, failed ${res.failed}, retired ${res.retired}, empty streak ${counts.emptyStreak}, fail streak ${counts.failStreak}`;
    try { (res.failed ? logger.warn : logger.log).call(logger, line); } catch { /* no logger */ }
    // the first empty tick keeps the base interval; each further one doubles it, as does each failing tick
    const exp = counts.failStreak > 0 ? counts.failStreak : Math.max(0, counts.emptyStreak - 1);
    schedule(Math.min(intervalMs * Math.pow(2, exp), maxDelayMs));
    return res;
  }

  return {
    start(firstDelayMs = Math.min(5 * 60 * 1000, intervalMs)) { stopped = false; schedule(firstDelayMs); },
    stop() { stopped = true; if (timer) { try { clearTimer(timer); } catch { /* gone */ } } timer = null; },
    tick,
    stats() { return { ...counts, retired: retired.size }; },
  };
}

/** GET /terminal/shell/recordings (list) and GET /terminal/shell/recordings/:id (the cast). */
function registerShellRecordingRoutes(app, { requireAuth, root = DEFAULT_ROOT, fsImpl = fs } = {}) {
  app.get('/terminal/shell/recordings', requireAuth(), (req, res) => {
    if (isNonHumanCaller(req)) return res.status(403).json({ error: 'Recordings are for people, not agents' });
    const user = req.user;
    if (!user || !user.id) return res.status(401).json({ error: 'Authentication required' });
    if (!orgOf(user)) return res.status(403).json({ error: 'An org is required' });
    try {
      const recordings = listRecordings({ root, user, fsImpl });
      return res.json({ recordings, count: recordings.length });
    } catch (err) {
      return res.status(500).json({ error: 'Could not list recordings' });
    }
  });

  app.get('/terminal/shell/recordings/:id', requireAuth(), (req, res) => {
    if (isNonHumanCaller(req)) return res.status(403).json({ error: 'Recordings are for people, not agents' });
    const r = readRecording({ root, user: req.user, id: req.params && req.params.id, fsImpl });
    if (r.status !== 200) return res.status(r.status).json({ error: r.error });
    let body;
    try {
      body = fsImpl.readFileSync(r.file, 'utf8');
    } catch {
      return res.status(404).json({ error: 'Recording not found' });
    }
    res.set('Content-Type', 'application/x-asciicast; charset=utf-8');
    res.set('X-Recording-Truncated', r.meta.truncated ? '1' : '0');
    res.set('Cache-Control', 'no-store');
    return res.status(200).send(body);
  });
}

module.exports = {
  DEFAULT_ROOT, DEFAULT_MAX_BYTES, DEFAULT_RETENTION_MS, RECORDING_ID_RE,
  orgSegment, createShellRecorder, listRecordings, readRecording, pruneRecordings, finalizeOrphanedRecordings, createRetentionScheduler,
  registerShellRecordingRoutes,
};
