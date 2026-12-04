/**
 * buildQueueLive.js: the LIVE view of the local Quox Build Daemon queue
 * (DEVSUITE-TERMINAL P12, terminal apps mirrored into the dashboard).
 *
 * Finished builds already reach the collector as receipts
 * (buildReceiptsStore.js). What is building NOW and what is queued lives in
 * the daemon's own state files, which the collector cannot see. The daemon
 * (with scripts/quox-build-daemon.status-mirror.patch applied) also writes an
 * atomic JSON snapshot to ~/.quox/build/status.json; the collector mounts the
 * host home read-only, so this module reads ONLY that snapshot. It never
 * reads the daemon's scratch directory and never writes anything.
 *
 * Honest states, never a guess:
 *   - no snapshot file: reporting=false, state "not_reporting" (the daemon has
 *     not got the mirror, or has never run with it);
 *   - a snapshot that will not parse (twice): reporting=false, "unreadable";
 *   - a snapshot whose heartbeat is older than STALE_AFTER_SECONDS: reported,
 *     but stale=true, so a dead daemon's last "building" is not shown as live.
 *
 * Who may read it: the dev box's build queue belongs to the instance operator,
 * so the route is the operator org (or an instance admin) AND an admin or
 * owner dashboard role. A builder, a member and a bare service call are
 * refused. Same operator predicate as every other dev-box-only route
 * (instanceOperatorRouteGate / instanceOperatorVerdict).
 */

'use strict';

const fs = require('fs');
const { hostPath } = require('../utils/runtimePaths.js');
const { isNonHumanPrincipal } = require('../utils/actorType');
const { instanceOperatorRouteGate } = require('./operatorOnlyTools.js');

const STALE_AFTER_SECONDS = 60;
const MAX_QUEUE = 100;
const MAX_RECENT = 20;
const DISPLAY_PATH = '~/.quox/build/status.json';

function defaultStatusPath() {
  return hostPath('.quox', 'build', 'status.json');
}

function str(v, max = 200) {
  if (v === null || v === undefined || v === '') return null;
  return String(v).slice(0, max);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function strList(v, max = 20) {
  return Array.isArray(v) ? v.slice(0, max).map((x) => str(x)).filter(Boolean) : [];
}

function normaliseCurrent(c, nowSec) {
  if (!c || typeof c !== 'object' || !c.target) return null;
  const startedEpoch = num(c.started_epoch);
  return {
    target: str(c.target, 80),
    started_at: str(c.started_at, 40),
    started_epoch: startedEpoch,
    elapsed_seconds: startedEpoch !== null ? Math.max(0, nowSec - startedEpoch) : null,
    terminals: strList(c.terminals),
    stream: str(c.stream, 80),
    phase: str(c.phase, 80),
    msg: str(c.msg, 300),
  };
}

function normaliseQueued(q) {
  if (!q || typeof q !== 'object' || !q.target) return null;
  return {
    target: str(q.target, 80),
    terminal: str(q.terminal, 80),
    stream: str(q.stream, 80),
    phase: str(q.phase, 80),
    msg: str(q.msg, 300),
    queued_at: str(q.queued_at, 40),
    not_before: str(q.not_before, 40),
  };
}

function normaliseRecent(r) {
  if (!r || typeof r !== 'object') return null;
  if (!r.target) return r.line ? { line: str(r.line, 400) } : null;
  return {
    time: str(r.time, 20),
    result: str(r.result, 20),
    target: str(r.target, 80),
    terminals: strList(r.terminals),
    stream: str(r.stream, 80),
    phase: str(r.phase, 80),
    duration_seconds: num(r.duration_seconds),
    msg: str(r.msg, 300),
  };
}

/** One whole-file read: the daemon replaces the file by rename, so a read sees one complete version. */
function readOnce(filePath, fsImpl) {
  return fsImpl.readFileSync(filePath, 'utf8');
}

/**
 * Read the daemon's status mirror. Pure apart from the one file read.
 * @param {{ filePath?: string, now?: () => number, fs?: object }} [opts] now returns epoch ms
 */
function readBuildQueueLive(opts = {}) {
  const filePath = opts.filePath || defaultStatusPath();
  const fsImpl = opts.fs || fs;
  const nowSec = Math.floor((opts.now ? opts.now() : Date.now()) / 1000);
  const base = { source: DISPLAY_PATH, stale_after_seconds: STALE_AFTER_SECONDS, checked_at: new Date(nowSec * 1000).toISOString() };

  let snap = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 2 && snap === null; attempt += 1) {
    let raw;
    try {
      raw = readOnce(filePath, fsImpl);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return {
          ...base,
          reporting: false,
          state: 'not_reporting',
          message: `The build daemon is not reporting: there is no status mirror at ${DISPLAY_PATH}. The daemon needs the status-mirror change and a restart before the live queue can show here. Finished builds still appear as receipts.`,
        };
      }
      return { ...base, reporting: false, state: 'unreadable', message: `The build daemon's status mirror could not be read (${err && err.code ? err.code : 'read error'}).` };
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
      snap = parsed;
    } catch (err) {
      lastErr = err;
    }
  }
  if (snap === null) {
    return { ...base, reporting: false, state: 'unreadable', message: `The build daemon's status mirror is not valid JSON (${lastErr ? lastErr.message : 'parse error'}).` };
  }

  const heartbeatEpoch = num(snap.heartbeat_epoch);
  const ageSeconds = heartbeatEpoch !== null ? Math.max(0, nowSec - heartbeatEpoch) : null;
  const stale = ageSeconds === null || ageSeconds > STALE_AFTER_SECONDS;
  const state = str(snap.state, 40) || 'unknown';
  const queue = (Array.isArray(snap.queue) ? snap.queue : []).slice(0, MAX_QUEUE).map(normaliseQueued).filter(Boolean);
  const recent = (Array.isArray(snap.recent) ? snap.recent : []).slice(0, MAX_RECENT).map(normaliseRecent).filter(Boolean);

  let message = null;
  if (state === 'stopped') message = 'The build daemon reported that it stopped. Nothing builds until it is started again.';
  else if (stale) message = `The build daemon's last heartbeat was ${ageSeconds === null ? 'never recorded' : `${ageSeconds}s ago`}, so this may not be live: the daemon may have stopped or hung.`;

  return {
    ...base,
    reporting: true,
    state,
    stale,
    heartbeat: str(snap.heartbeat, 40),
    heartbeat_age_seconds: ageSeconds,
    host: str(snap.host, 120),
    pid: num(snap.pid),
    daemon_started_at: str(snap.daemon_started_at, 40),
    current: state === 'building' ? normaliseCurrent(snap.current, nowSec) : null,
    in_batch: strList(snap.in_batch, MAX_QUEUE),
    queue,
    last_outcome: str(snap.last_outcome, 20),
    last_finished_at: str(snap.last_finished_at, 40),
    recent,
    message,
  };
}

/** After the operator gate: a signed-in admin or owner only. A builder, a member or a bare service call is refused. */
function requireBuildQueueAdmin(req, res, next) {
  if (!req.user) {
    return res.status(403).json({ success: false, error_code: 'user_required', error: 'The live build queue is read by a signed-in admin or owner, not a service call.' });
  }
  // An agent, agent_ops or attach credential is never a human admin, whatever role it carries (same rule as isHumanAdmin).
  if (isNonHumanPrincipal(req)) {
    return res.status(403).json({ success: false, error_code: 'human_admin_required', error: 'The live build queue is read by a person, not an agent session.' });
  }
  const role = req.user.dashboardRole;
  if (role !== 'admin' && role !== 'owner') {
    return res.status(403).json({ success: false, error_code: 'admin_required', error: 'The live build queue is for an admin or owner of the operator organisation.' });
  }
  return next();
}

function createBuildQueueLiveHandler(deps = {}) {
  return function buildQueueLiveHandler(req, res) {
    try {
      return res.json({ success: true, ...readBuildQueueLive({ filePath: deps.getPath ? deps.getPath() : undefined, now: deps.now, fs: deps.fs }) });
    } catch (err) {
      return res.status(500).json({ success: false, error_code: 'build_queue_read_failed', error: err.message });
    }
  };
}

/** The full chain server.js mounts after requireServiceOrUserAuth(). deps.operator goes to the operator gate (tests inject it). */
function buildQueueLiveMiddleware(deps = {}) {
  return [
    instanceOperatorRouteGate('The local build queue', deps.operator || {}),
    requireBuildQueueAdmin,
    createBuildQueueLiveHandler(deps),
  ];
}

module.exports = {
  STALE_AFTER_SECONDS,
  defaultStatusPath,
  readBuildQueueLive,
  requireBuildQueueAdmin,
  createBuildQueueLiveHandler,
  buildQueueLiveMiddleware,
};
