'use strict';
/**
 * COLLECTOR-RES 2026-12-11: collector-runtime.db WAL checkpoints off the main thread.
 *
 * HYPERION's 90 s live profile of 2026-12-07 (collector-2212.cpuprofile) put 2.6 s of main-thread time in
 * runtimeStore flush, and splitting that time into episodes showed 9 commits costing 2.69 s between them, the
 * largest 1347 ms in 3 samples (a blocked syscall), while the row inserts inside the same transactions cost
 * 0.09 s. The commit itself is cheap under WAL + synchronous NORMAL (an append, no fsync); what blocks is the
 * automatic checkpoint SQLite runs inside a commit when the WAL passes 1000 pages: it copies the WAL into the
 * database file and fsyncs both, on whichever thread happened to commit, here the event loop on a saturated disk.
 *
 * This runner moves that checkpoint to a worker thread with its OWN connection: PRAGMA wal_checkpoint(PASSIVE)
 * every intervalMs. PASSIVE never blocks the main connection's writers or readers. The store turns the main
 * connection's wal_autocheckpoint off only after the first successful worker checkpoint, and turns it back on
 * (1000 pages) the moment the worker retires, errors, exits, or stops reporting (the store's staleness watchdog, for
 * a worker hung inside the fsync itself), so the WAL can never grow unbounded.
 *
 * Scheduler triad (house rule): failures are counted distinctly from "nothing to checkpoint" (log 0), the tick
 * backs off x2 on failure up to BACKOFF_CAP_MS, and after MAX_FAILURES consecutive failures the worker retires
 * (posts 'retire' and exits), which the store treats as "checkpoint on the main thread again".
 */
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const RUNTIME_STORE_CHECKPOINT_MS = 15000;
const CHECKPOINT_BACKOFF_CAP_MS = 120000;
const CHECKPOINT_MAX_FAILURES = 5;

/** One PASSIVE checkpoint on an open better-sqlite3 connection -> { busy, log, checkpointed } (WAL frames). */
function checkpointOnce(db) {
  const r = db.pragma('wal_checkpoint(PASSIVE)')[0] || {};
  return { busy: Number(r.busy) || 0, log: Number(r.log) || 0, checkpointed: Number(r.checkpointed) || 0 };
}

/**
 * The tick logic, pure so it is unit-testable without a thread: checkpoint() does the work, post(msg) reports.
 * -> { tick(), start(), stop(), state() }
 */
function makeTicker({ checkpoint, post, intervalMs = RUNTIME_STORE_CHECKPOINT_MS, backoffCapMs = CHECKPOINT_BACKOFF_CAP_MS,
  maxFailures = CHECKPOINT_MAX_FAILURES, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, now = Date.now } = {}) {
  let failures = 0;
  let delay = intervalMs;
  let timer = null;
  let retired = null;
  let checkpoints = 0;
  const arm = (ms) => {
    if (retired) return;
    timer = setTimeoutFn(tick, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };
  function tick() {
    timer = null;
    if (retired) return;
    try {
      const r = checkpoint();
      failures = 0;
      delay = intervalMs;
      checkpoints += 1;
      post({ type: 'checkpoint', at: now(), ...r });
    } catch (err) {
      failures += 1;
      delay = Math.min(delay * 2, backoffCapMs);
      const message = String((err && err.message) || err);
      post({ type: 'error', at: now(), failures, message, next_in_ms: delay });
      if (failures >= maxFailures) {
        retired = `${failures} consecutive checkpoint failures, last: ${message}`;
        post({ type: 'retire', at: now(), reason: retired });
        return;
      }
    }
    arm(delay);
  }
  return {
    tick,
    start() { arm(intervalMs); },
    stop() { if (timer) { try { clearTimeoutFn(timer); } catch { /* injected timer */ } timer = null; } },
    state() { return { failures, delay_ms: delay, retired, checkpoints }; },
  };
}

/**
 * Main thread: start the worker. Never throws; a spawn failure calls onRetire and returns a stub whose state says so.
 * -> { now(): Promise<result>, stop(), state() }
 */
function startCheckpointRunner({ dbPath, intervalMs = RUNTIME_STORE_CHECKPOINT_MS, onCheckpoint, onError, onRetire, log = console }) {
  const state = { mode: 'starting', last: null, failures: 0, retired: null, interval_ms: intervalMs };
  let worker = null;
  let stopped = false;
  const waiters = [];
  const settle = (m) => { while (waiters.length) waiters.shift()(m); };
  const retire = (reason) => {
    if (state.retired || stopped) return;
    state.retired = reason;
    state.mode = 'retired';
    try { log.warn(`[RuntimeStore] checkpoint worker retired: ${reason}; wal_autocheckpoint is back on the main connection`); } catch { /* no log */ }
    if (typeof onRetire === 'function') { try { onRetire(reason); } catch { /* listener */ } }
    settle({ type: 'retire', reason });
  };
  try {
    worker = new Worker(__filename, { workerData: { dbPath, intervalMs } });
  } catch (e) {
    retire(`spawn failed: ${String((e && e.message) || e)}`);
    return { now: () => Promise.resolve({ type: 'retire', reason: state.retired }), stop() {}, state: () => ({ ...state }) };
  }
  worker.unref();
  worker.on('message', (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'checkpoint') {
      state.mode = 'worker'; state.last = { at: m.at, busy: m.busy, log: m.log, checkpointed: m.checkpointed }; state.failures = 0;
      if (typeof onCheckpoint === 'function') { try { onCheckpoint(state.last); } catch { /* listener */ } }
      settle(m);
    } else if (m.type === 'error') {
      state.failures = m.failures;
      if (typeof onError === 'function') { try { onError(m); } catch { /* listener */ } }
      settle(m);
    } else if (m.type === 'retire') {
      retire(m.reason);
    }
  });
  worker.on('error', (e) => retire(`worker error: ${String((e && e.message) || e)}`));
  worker.on('exit', (code) => retire(`worker exited (${code})`));
  return {
    // A checkpoint now (tests and operators): resolves with the worker's next report.
    now() {
      if (state.retired || stopped) return Promise.resolve({ type: 'retire', reason: state.retired || 'stopped' });
      return new Promise((resolve) => { waiters.push(resolve); try { worker.postMessage('now'); } catch (e) { resolve({ type: 'error', message: String(e && e.message) }); } });
    },
    stop() {
      stopped = true;
      try { worker.postMessage('stop'); } catch { /* already gone */ }
      worker.terminate().catch(() => {});
    },
    state: () => ({ ...state }),
  };
}

if (!isMainThread && parentPort && workerData && workerData.dbPath) {
  // Worker body: its own connection, PASSIVE checkpoints on the ticker, 'now' and 'stop' from the parent.
  const Database = require('better-sqlite3');
  let db = null;
  try {
    db = new Database(workerData.dbPath, { fileMustExist: true });
    db.pragma('busy_timeout = 2000');
  } catch (e) {
    parentPort.postMessage({ type: 'retire', at: Date.now(), reason: `open failed: ${String((e && e.message) || e)}` });
    process.exit(0);
  }
  const ticker = makeTicker({
    checkpoint: () => checkpointOnce(db),
    post: (m) => { parentPort.postMessage(m); if (m.type === 'retire') { try { db.close(); } catch { /* closing */ } process.exit(0); } },
    intervalMs: Number(workerData.intervalMs) || RUNTIME_STORE_CHECKPOINT_MS,
  });
  parentPort.on('message', (m) => {
    if (m === 'now') { ticker.stop(); ticker.tick(); }
    else if (m === 'stop') { ticker.stop(); try { db.close(); } catch { /* closing */ } process.exit(0); }
  });
  ticker.start();
}

module.exports = { startCheckpointRunner, makeTicker, checkpointOnce, RUNTIME_STORE_CHECKPOINT_MS, CHECKPOINT_BACKOFF_CAP_MS, CHECKPOINT_MAX_FAILURES };
