/**
 * Off-main-thread SQLite reads for heavy dashboard status probes.
 *
 * CORTEX-BENCH 2026-10-08: a live CPU profile of the collector showed the
 * dashboard's status probes (VOLT stats over a 91GB volt db, AEE stats) running
 * synchronous better-sqlite3 aggregates on the MAIN thread, each miss blocking
 * the event loop for 1.5-3s and stalling every other request (agent tool
 * calls, LLM reranks, slot waits). These reads now run in a worker thread on
 * its own READ-ONLY connection, so a slow aggregate costs only its caller.
 *
 * runProbe(dbPath, sql, params, { lane }) -> Promise<row>   (one long-lived worker per lane)
 * runProbeBatch(dbPath, [{ sql, params, mode }], { lane }) -> Promise<results[]>   (one round trip)
 * createAsyncProbeCache({ ttlMs }) -> { get(key, loader) }: fresh value from
 *   cache; stale value returned immediately while ONE background refresh runs;
 *   no value -> await the loader. Errors are never cached.
 */
'use strict';

const { Worker } = require('node:worker_threads');

const WORKER_SRC = `
const { parentPort } = require('node:worker_threads');
const Database = require(${JSON.stringify(require.resolve('better-sqlite3'))});
const dbs = new Map();
const stmts = new Map();
function run(db, dbPath, sql, params, mode) {
  const k = dbPath + '\u0000' + sql;
  let st = stmts.get(k);
  if (!st) { st = db.prepare(sql); stmts.set(k, st); }
  const fn = mode === 'all' ? st.all.bind(st) : st.get.bind(st);
  return Array.isArray(params) ? fn(...params) : fn(params);
}
parentPort.on('message', ({ id, dbPath, sql, params, mode, batch, snapshot }) => {
  try {
    let db = dbs.get(dbPath);
    if (!db) { db = new Database(dbPath, { readonly: true, fileMustExist: true }); dbs.set(dbPath, db); }
    const runBatch = () => batch.map((q) => run(db, dbPath, q.sql, q.params, q.mode));
    const row = Array.isArray(batch)
      ? (snapshot ? db.transaction(runBatch)() : runBatch())
      : run(db, dbPath, sql, params, mode);
    parentPort.postMessage({ id, row });
  } catch (err) {
    parentPort.postMessage({ id, error: String(err && err.message || err) });
  }
});
`;

// QUOXON 2026-11-04: one worker per LANE. With a single shared worker a slow
// aggregate (AEE/VOLT stats: COUNT DISTINCT over millions of rows) queued every
// cheap indexed read behind it; the read hit its 10s timeout (503), and the
// timeout's worker kill then rejected the aggregate too (500). That is how
// journey-legal-prove-an-action lost aee_query_envelopes and /aee/stats at once.
// Callers pick a lane; a timeout kills only its own lane's worker.
const lanes = new Map(); // lane -> { worker, pending }
let seq = 0;

function getLane(name) {
  let lane = lanes.get(name);
  if (!lane) { lane = { worker: null, pending: new Map() }; lanes.set(name, lane); }
  return lane;
}

function getWorker(lane) {
  if (lane.worker) return lane.worker;
  const self = new Worker(WORKER_SRC, { eval: true });
  lane.worker = self;
  self.unref();
  self.on('message', ({ id, row, error }) => {
    const p = lane.pending.get(id);
    if (!p) return;
    lane.pending.delete(id);
    if (error) p.reject(new Error(error)); else p.resolve(row);
  });
  const fail = (err) => {
    if (lane.worker !== self) return; // superseded (terminated after a timeout)
    for (const p of lane.pending.values()) p.reject(err instanceof Error ? err : new Error(String(err)));
    lane.pending.clear();
    lane.worker = null; // the next probe starts a fresh worker
  };
  self.on('error', fail);
  self.on('exit', (code) => { if (code !== 0) fail(new Error(`probe worker exited ${code}`)); else if (lane.worker === self) lane.worker = null; });
  return self;
}

function runProbe(dbPath, sql, params, { timeoutMs = 60000, mode = 'get', lane: laneName = 'default' } = {}) {
  return post(dbPath, { sql, params, mode }, { timeoutMs, laneName });
}

// COLLECTOR-RES P0a: several statements in ONE worker round trip, run in order on the lane's read-only
// connection. queries: [{ sql, params, mode: 'get'|'all' }] -> Promise<results[]> (same order).
// COLLECTOR-RES P3b: { snapshot: true } runs the whole batch inside one read transaction, so every statement sees
// the same WAL snapshot (parity compares old and new SQL on one state). A long snapshot holds back the WAL
// checkpoint: use it off-peak, on its own lane.
function runProbeBatch(dbPath, queries, { timeoutMs = 60000, lane: laneName = 'default', snapshot = false } = {}) {
  return post(dbPath, {
    batch: queries.map((q) => ({ sql: q.sql, params: q.params, mode: q.mode || 'get' })),
    ...(snapshot ? { snapshot: true } : {}),
  }, { timeoutMs, laneName });
}

function post(dbPath, msg, { timeoutMs, laneName }) {
  const lane = getLane(laneName);
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      lane.pending.delete(id);
      reject(new Error('probe timeout'));
      // A worker stuck inside a synchronous SQLite call cannot be interrupted
      // cooperatively and would queue every later probe behind it: kill it so
      // the next probe starts a fresh worker. Other in-flight probes on the
      // dead worker (this lane only) are rejected (retried by their callers).
      const w = lane.worker;
      if (w) {
        lane.worker = null;
        for (const [pid, p] of lane.pending) { p.reject(new Error('probe worker restarted after timeout')); lane.pending.delete(pid); }
        w.terminate().catch(() => {});
      }
    }, timeoutMs);
    timer.unref?.();
    lane.pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    try {
      getWorker(lane).postMessage({ id, dbPath, ...msg });
    } catch (err) {
      lane.pending.delete(id); clearTimeout(timer); reject(err);
    }
  });
}

// quox#1546: maxStaleMs bounds stale-while-revalidate. Unbounded (the default, unchanged), the
// first read after a quiet spell returned an entry of ANY age: the auditus delegate answered "3
// most recent envelopes" with the set cached 14 minutes earlier. Past ttlMs + maxStaleMs the
// caller awaits a fresh load.
function createAsyncProbeCache({ ttlMs = 60000, maxStaleMs = Infinity, max = 500, now = () => Date.now() } = {}) {
  const entries = new Map(); // key -> { value, at }
  const refreshing = new Map(); // key -> Promise
  function refresh(key, loader) {
    if (refreshing.has(key)) return refreshing.get(key);
    const p = Promise.resolve().then(loader).then((value) => {
      entries.set(key, { value, at: now() });
      while (entries.size > max) entries.delete(entries.keys().next().value);
      return value;
    }).finally(() => refreshing.delete(key));
    refreshing.set(key, p);
    return p;
  }
  return {
    async get(key, loader) {
      const hit = entries.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.value;
      if (hit && now() - hit.at < ttlMs + maxStaleMs) { refresh(key, loader).catch(() => {}); return hit.value; } // stale-while-revalidate
      return refresh(key, loader);
    },
    _size: () => entries.size,
  };
}

module.exports = { runProbe, runProbeBatch, createAsyncProbeCache };
