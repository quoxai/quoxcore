// Main-thread side of the push-ingest worker (quox#1331). ONE long-lived
// worker thread; falls back to in-process (time-sliced) ingest when the
// worker is disabled, down, or failing. Failure accounting + capped backoff +
// give-up after N consecutive failures (no crash-loop).
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { getDatabase } from './db.js'
import { ingestDocuments } from './ingest.js'
import { invalidateDenseCache } from './vaultStore.js'

const WORKER_PATH = fileURLToPath(new URL('./ingestWorker.js', import.meta.url))
const MAX_CONSECUTIVE_FAILURES = 5
const BACKOFF_BASE_MS = 1000
const BACKOFF_CAP_MS = 60_000
// A worker request that has not answered by then is treated as a hung worker: terminate it, count a failure, fall back.
function requestTimeoutMs() {
  const n = Number(process.env.QUOXBRAIN_INGEST_WORKER_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : 300_000
}

let worker = null
let workerDbPath = null
let nextId = 1
const pending = new Map() // id -> { resolve, reject }
let consecutiveFailures = 0
let retryAt = 0
let disabledForProcess = false

const stats = { workerRequests: 0, fallbacks: 0, failures: 0, restarts: 0, starts: 0, requeued: 0 }

function enabled() {
  return String(process.env.QUOXBRAIN_INGEST_WORKER ?? 'true').toLowerCase() !== 'false'
}

export function ingestWorkerStats() {
  return { enabled: enabled(), active: Boolean(worker), disabledForProcess, consecutiveFailures, ...stats }
}

function failAll(err) {
  for (const [, p] of pending) p.reject(err)
  pending.clear()
}

function noteFailure() {
  stats.failures += 1
  consecutiveFailures += 1
  if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    disabledForProcess = true
    console.error(`[Brain ingest worker] ${consecutiveFailures} consecutive failures, disabled until restart (in-process fallback)`)
  } else {
    retryAt = Date.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1))
  }
}

function startWorker() {
  workerDbPath = getDatabase().name
  const w = new Worker(WORKER_PATH, { workerData: { dbPath: workerDbPath } })
  stats.starts += 1
  if (stats.starts > 1) stats.restarts += 1
  w.on('message', (m) => {
    const p = pending.get(m.id)
    if (!p) return
    pending.delete(m.id)
    if (m.ok) { consecutiveFailures = 0; p.resolve(m.result) } else p.reject(Object.assign(new Error(m.error), { ingestError: true }))
  })
  const onDead = (err) => {
    if (worker !== w) return
    worker = null
    noteFailure()
    failAll(err)
  }
  w.on('error', (err) => onDead(err instanceof Error ? err : new Error(String(err))))
  w.on('exit', (code) => onDead(new Error(`ingest worker exited (code ${code})`)))
  // Unref AFTER the listeners: attaching a 'message' listener re-refs the port, and an idle worker that still holds
  // a ref keeps the process from ever exiting (the server test files hung on it). Ref only while a request is open.
  w.unref()
  return w
}

function getWorker() {
  if (!enabled() || disabledForProcess) return null
  const db = getDatabase()
  // In-memory / anonymous DBs cannot be shared with a worker connection.
  if (db.memory || !db.name || db.name === ':memory:') return null
  // The main connection was re-pointed at a different file: drop the stale worker.
  if (worker && workerDbPath !== db.name) shutdownIngestWorker()
  if (worker) return worker
  if (Date.now() < retryAt) return null
  try { worker = startWorker() } catch (err) { worker = null; noteFailure(); console.error(`[Brain ingest worker] start failed: ${err.message}`); return null }
  return worker
}

function idleUnref(w) { if (w && pending.size === 0) { try { w.unref() } catch { /* already gone */ } } }

export function shutdownIngestWorker() {
  const w = worker
  worker = null
  if (w) { failAll(new Error('ingest worker shut down')); w.terminate().catch(() => {}) }
}

/** Reset failure state (tests). */
export function resetIngestPool() {
  shutdownIngestWorker()
  consecutiveFailures = 0; retryAt = 0; disabledForProcess = false
  for (const k of Object.keys(stats)) stats[k] = 0
}

/** Test hook: the live worker (or null). */
export function _ingestWorkerForTest() { return worker }

export async function runIngest(vault, documents, opts = {}) {
  const w = getWorker()
  if (!w) return ingestDocuments(vault, documents, opts)
  stats.workerRequests += 1
  const id = nextId++
  try {
    let timer = null
    const result = await new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      w.ref()
      timer = setTimeout(() => {
        if (!pending.has(id)) return
        pending.delete(id)
        console.error(`[Brain ingest worker] request ${id} did not answer in ${requestTimeoutMs()}ms: terminating the worker`)
        // The others were only queued on the hung worker: mark them so they retry on a fresh worker instead of all
        // falling back in-process at once (2026-12-07 22:15Z: 12 batches did, and the event loop blocked 68 s).
        if (worker === w) { worker = null; noteFailure(); failAll(Object.assign(new Error('ingest worker hung'), { collateral: true })); w.terminate().catch(() => {}) }
        reject(new Error('ingest worker timed out'))
      }, opts._timeoutMs || requestTimeoutMs())
      if (typeof timer.unref === 'function') timer.unref()
      w.postMessage({ id, vault, documents, deleteAbsent: Boolean(opts.deleteAbsent), deletions: opts.deletions || null, trustSpeakers: opts.trustSpeakers === true, testThrow: Boolean(opts._testThrow), testHangMs: Number(opts._testHangMs) || 0 })
    })
    clearTimeout(timer)
    idleUnref(w)
    if ((result.added || 0) + (result.updated || 0) + (result.deleted || 0) > 0) invalidateDenseCache(vault.org_id)
    return result
  } catch (err) {
    if (err && err.ingestError) throw err // real ingest error (validation etc): same as in-process, do not retry
    if (err && err.collateral && !opts._requeued) {
      // Retry once on a fresh worker after the backoff; runIngest goes in-process only if no worker can start.
      stats.requeued += 1
      const wait = Math.min(BACKOFF_CAP_MS, Math.max(0, retryAt - Date.now()))
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      return runIngest(vault, documents, { ...opts, _requeued: true })
    }
    stats.fallbacks += 1
    console.error(`[Brain ingest worker] failed (${err.message}), falling back in-process`)
    return ingestDocuments(vault, documents, opts)
  }
}
