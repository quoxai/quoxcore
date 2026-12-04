'use strict';

/**
 * WARD verify runner (VULCAN FND_01M7391KT61BM0RDQDD6SAAZZ5, 2026-11-10, HIGH availability).
 *
 * Live: one `quox governance ward verify --chain ward:meta/quox-global` froze the collector for ~186 s
 * ('[LoopWatchdog] event loop blocked ~185791ms'), because POST /ward/verify walked the chain on the
 * main thread. This runner keeps that work off the main thread and bounded:
 *   - each verify runs lib/verifyWorker.js (the same verifyChain code) in a worker thread;
 *   - a hard time budget terminates the worker and answers PARTIAL/VERIFY_TIMEOUT in plain words;
 *   - single flight: one verify per key at a time, concurrent callers share the in-flight answer;
 *   - a short result cache per key (the route keys it by chain + window + latest tip);
 *   - a per-org rate limit on full verifies, and a cap on verify workers running at once.
 * Not env-only: limits are constants here, overridable only by the code that mounts the route.
 */

const path = require('path');
const { Worker } = require('worker_threads');

const VERIFY_DEFAULTS = Object.freeze({
  timeoutMs: 120 * 1000,
  cacheTtlMs: 5 * 60 * 1000,
  rateLimit: Object.freeze({ max: 3, windowMs: 10 * 60 * 1000 }),
  maxConcurrent: 2,
  maxOldGenerationSizeMb: 1024,
});

const TERMINATE_GRACE_MS = 5000;

function timeoutResult(chainId, timeoutMs) {
  const secs = Math.round(timeoutMs / 1000);
  return {
    status: 'PARTIAL',
    chain_id: chainId,
    reason: 'VERIFY_TIMEOUT',
    details: {
      timeout_ms: timeoutMs,
      message: `Verification timed out after ${secs} s and was stopped, so this is a partial result: this call did not confirm the chain. `
        + 'Verify a large chain in bounded windows with from_seq/up_to_seq (CLI: --from-seq/--up-to-seq).',
    },
  };
}

function createVerifyRunner(cfg = {}) {
  const workerFile = cfg.workerFile || path.join(__dirname, 'verifyWorker.js');
  const timeoutMs = Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : VERIFY_DEFAULTS.timeoutMs;
  const cacheTtlMs = Number.isFinite(cfg.cacheTtlMs) && cfg.cacheTtlMs >= 0 ? cfg.cacheTtlMs : VERIFY_DEFAULTS.cacheTtlMs;
  const rateLimit = cfg.rateLimit || VERIFY_DEFAULTS.rateLimit;
  const maxConcurrent = Number.isFinite(cfg.maxConcurrent) && cfg.maxConcurrent > 0 ? cfg.maxConcurrent : VERIFY_DEFAULTS.maxConcurrent;
  const extraWorkerData = cfg.workerData || null; // test fixtures only (e.g. a deliberately slow verifier)
  const onSpawn = typeof cfg.onSpawn === 'function' ? cfg.onSpawn : null;
  const onTerminate = typeof cfg.onTerminate === 'function' ? cfg.onTerminate : null;

  const inflight = new Map(); // key -> Promise<result>
  const cache = new Map(); // key -> { result, at, exp }
  const rate = new Map(); // org -> [timestamps of full verifies started]
  let running = 0;

  function getCached(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (hit.exp <= Date.now()) { cache.delete(key); return null; }
    return hit;
  }

  function putCached(key, result) {
    if (cacheTtlMs <= 0) return;
    const now = Date.now();
    cache.set(key, { result, at: now, exp: now + cacheTtlMs });
    if (cache.size > 200) cache.delete(cache.keys().next().value);
  }

  function getInflight(key) {
    return inflight.get(key) || null;
  }

  /** Count one full verify against an org. -> { ok: true } | { ok: false, retryAfterSec, message } */
  function takeRateSlot(org) {
    const now = Date.now();
    const recent = (rate.get(org) || []).filter((t) => now - t < rateLimit.windowMs);
    if (recent.length >= rateLimit.max) {
      rate.set(org, recent);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + rateLimit.windowMs - now) / 1000));
      const mins = Math.round(rateLimit.windowMs / 60000);
      return {
        ok: false,
        retryAfterSec,
        message: `Too many WARD verifies: your organisation can run ${rateLimit.max} full chain verifies per ${mins} minutes. `
          + `Try again in about ${Math.ceil(retryAfterSec / 60)} minute(s). A repeat verify of an unchanged chain is answered from cache.`,
      };
    }
    recent.push(now);
    rate.set(org, recent);
    if (rate.size > 1000) rate.delete(rate.keys().next().value);
    return { ok: true };
  }

  function busy() {
    return running >= maxConcurrent;
  }

  function spawn({ chainId, dbPath, opts, publicKeyPem }) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let worker;
      try {
        worker = new Worker(workerFile, {
          workerData: { dbPath, chainId, opts, publicKeyPem: publicKeyPem || null, extra: extraWorkerData },
          resourceLimits: { maxOldGenerationSizeMb: VERIFY_DEFAULTS.maxOldGenerationSizeMb },
        });
      } catch (err) {
        reject(err);
        return;
      }
      running++;
      if (onSpawn) onSpawn();
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        running--;
        fn(val);
      };
      const timer = setTimeout(() => {
        // Hard budget: stop the worker (asynchronous, never blocks the main loop), then answer plainly.
        // If the thread is inside a long native call, terminate() resolves when it returns to JS; the
        // caller is answered after at most TERMINATE_GRACE_MS either way.
        timedOut = true;
        const answer = () => finish(resolve, timeoutResult(chainId, timeoutMs));
        const grace = setTimeout(answer, TERMINATE_GRACE_MS);
        if (typeof grace.unref === 'function') grace.unref();
        worker.terminate().catch(() => {}).finally(() => {
          clearTimeout(grace);
          if (onTerminate) onTerminate();
          answer();
        });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      worker.once('message', (msg) => {
        if (msg && msg.ok) finish(resolve, msg.result);
        else finish(reject, new Error((msg && msg.error) || 'WARD verify worker failed'));
        worker.terminate().catch(() => {});
      });
      worker.once('error', (err) => { if (!timedOut) finish(reject, err); });
      worker.once('exit', (code) => { if (!timedOut) finish(reject, new Error(`WARD verify worker exited (code ${code}) without a result`)); });
    });
  }

  /**
   * Run (or join) the verify for `key`. The caller has already checked the cache, the rate limit and busy().
   * -> Promise<{ result, shared }>
   */
  function run(key, job) {
    const existing = inflight.get(key);
    if (existing) return existing.then((result) => ({ result, shared: true }));
    const p = spawn(job).then((result) => {
      if (!(result && result.reason === 'VERIFY_TIMEOUT')) putCached(key, result);
      return result;
    }).finally(() => { inflight.delete(key); });
    inflight.set(key, p);
    return p.then((result) => ({ result, shared: false }));
  }

  return { getCached, getInflight, takeRateSlot, busy, run, config: { timeoutMs, cacheTtlMs, rateLimit, maxConcurrent } };
}

module.exports = { createVerifyRunner, VERIFY_DEFAULTS, timeoutResult };
