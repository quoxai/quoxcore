'use strict';
/**
 * DEVFLEET EV-1: spawn one evidenceStatus worker per request, race it against the wall budget plus a grace period,
 * and always terminate it (on completion, error, or timeout). Never rejects.
 */
const { Worker } = require('worker_threads');
const nodePath = require('path');
const { fetchBackupStatus } = require('./evidenceBackupFetch.js');

const GRACE_MS = 500;

let spawned = 0;
function runOnce({ stores, budgetMs = 2000, graceMs = GRACE_MS, testHang = false }) {
  return new Promise((resolve) => {
    let done = false;
    let worker = null;
    let timer = null;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (worker) worker.terminate().catch(() => {});
      resolve(val);
    };
    const wait = budgetMs + graceMs;
    timer = setTimeout(() => finish({ status: 200, body: { partial: true, error: `evidence status did not finish within ${budgetMs} ms`, stores: [] } }), wait);
    try {
      spawned++;
      worker = new Worker(nodePath.join(__dirname, 'evidenceStatusWorker.js'), { workerData: { stores, budgetMs, testHang } });
    } catch (e) {
      return finish({ status: 500, body: { error: String((e && e.message) || e) } });
    }
    worker.once('message', (m) => finish(m && m.ok ? { status: 200, body: m.body } : { status: 500, body: { error: (m && m.error) || 'worker failed' } }));
    worker.once('error', (e) => finish({ status: 500, body: { error: String((e && e.message) || e) } }));
    worker.once('exit', (code) => finish({ status: 500, body: { error: `evidence status worker exited (${code}) without a result` } }));
  });
}

// Single-flight (HYPERION review 2026-10-20): never more than one walk of the evidence stores at a time. Concurrent
// callers share the in-flight run's result; the next call after it settles starts a fresh one.
let inflight = null;
// The backup line comes from the auth service over HTTP (async), so it runs here in PARALLEL with the worker, inside the
// same wall budget, and fails soft: a backup problem only sets backup.error, it never costs the store figures.
function runEvidenceStatus(opts) {
  if (inflight) return inflight;
  const { backupFetch, orgId, fetchImpl, authBaseUrl, serviceKey } = opts;
  // No backup source supplied (no backupFetch, no fetchImpl) means no backup key at all, so the worker-only path stays hermetic.
  const getBackup = backupFetch || (!fetchImpl ? async () => undefined : () => fetchBackupStatus({ orgId, fetchImpl, authBaseUrl, serviceKey, timeoutMs: opts.budgetMs || 2000 }));
  inflight = Promise.all([runOnce(opts), getBackup()])
    .then(([r, backup]) => (backup !== undefined && r.body && typeof r.body === 'object' ? { ...r, body: { ...r.body, backup } } : r))
    .finally(() => { inflight = null; });
  return inflight;
}
const workerSpawnCount = () => spawned;

module.exports = { runEvidenceStatus, workerSpawnCount };
