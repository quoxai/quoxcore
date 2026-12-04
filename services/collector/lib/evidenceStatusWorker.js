'use strict';
/**
 * DEVFLEET EV-1: worker_threads entry. Runs evidenceStatus off the collector main thread so a slow sqlite read can
 * never block the event loop. Posts { ok, body } or { ok: false, error }.
 */
const { parentPort, workerData } = require('worker_threads');

if (workerData && workerData.testHang) {
  // Test hook: never post a result, so the parent's timeout and terminate path can be exercised.
  setInterval(() => {}, 1000);
} else {
  try {
    const Database = require('better-sqlite3');
    const { evidenceStatus } = require('./evidenceStatus.js');
    const openReadonly = (p) => { const d = new Database(p, { readonly: true, fileMustExist: true }); d.pragma('busy_timeout = 2000'); return d; };
    const body = evidenceStatus({ stores: workerData.stores, budgetMs: workerData.budgetMs, openReadonly });
    parentPort.postMessage({ ok: true, body });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
  }
}
