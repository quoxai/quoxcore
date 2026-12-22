// backfillReader.js: main-thread side of the backfill read worker (QORTEX-VNEXT 2026-12-06).
//
// The ANN backfill and embedding backfill ticks held quoxbrain's event loop for minutes ('blocked ~208990ms; jobs:
// ann-backfill') because their reads were synchronous better-sqlite3 statements on the main thread. A backfill run now
// opens one reader, sends each heavy read to a worker thread with its own read-only connection (WAL: committed main
// writes are visible to it), and only awaits the answer. Writes stay on the main thread in small transactions.
//
// Failure model (scheduler triad): a read that errors, times out, or loses its worker REJECTS. It is never retried
// inline (re-running it on the main thread is exactly the stall this removes) and never resolves as an empty result,
// so the calling tick counts it as a failure and backs off. A timed-out worker is terminated; the next read starts a
// fresh one. A database that is not file-backed (tests) is read in-process, after a yield.
import { Worker } from 'node:worker_threads'
import { getDatabase } from './db.js'

const WORKER_URL = new URL('./backfillReadWorker.js', import.meta.url)
export const READ_TIMEOUT_MS = 120_000

let testHooks = { delayMs: 0, fail: false }
/** Test hook: every new worker sleeps delayMs before each read (a slow disk), or fails every read. */
export function _setBackfillReaderTestHooks({ delayMs = 0, fail = false } = {}) { testHooks = { delayMs, fail } }

const flagged = (message, flag) => Object.assign(new Error(message), { [flag]: true })

function fileBacked(db) {
  return !(db.memory || !db.name || db.name === ':memory:')
}

/**
 * Opens a reader for one backfill run. `read(op, args)` resolves with the result of lib/backfillReads.js op `op`, or
 * rejects (err.readError, err.readTimeout, or a worker failure). Always call close() (it is idempotent). Without
 * `db` the module connection is resolved at the first read, so opening a reader never touches the database.
 */
export function openBackfillReader({ db = null, label = 'backfill', timeoutMs = READ_TIMEOUT_MS } = {}) {
  let inner = null
  let closed = false
  return {
    read(op, args) {
      if (closed) return Promise.reject(flagged(`${label} reader is closed`, 'readClosed'))
      try { inner = inner || createReader(db || getDatabase(), label, timeoutMs) } catch (err) { return Promise.reject(err) }
      return inner.read(op, args)
    },
    close() {
      closed = true
      if (inner) inner.close()
    }
  }
}

function createReader(db, label, timeoutMs) {
  if (!fileBacked(db)) {
    let closed = false
    return {
      async read(op, args) {
        if (closed) throw flagged(`${label} reader is closed`, 'readClosed')
        await new Promise((r) => setImmediate(r))
        const { runBackfillRead } = await import('./backfillReads.js')
        return runBackfillRead(db, op, args)
      },
      close() { closed = true }
    }
  }

  const dbPath = db.name
  let worker = null
  let pending = null // { id, resolve, reject, timer }
  let nextId = 1
  let closed = false

  const fail = (err) => {
    const p = pending
    pending = null
    if (p) { clearTimeout(p.timer); p.reject(err) }
  }
  const drop = (w) => {
    if (worker === w) worker = null
    w.terminate().catch(() => {})
  }
  const start = () => {
    const w = new Worker(WORKER_URL, { workerData: { dbPath, testDelayMs: testHooks.delayMs, testFail: testHooks.fail } })
    w.on('message', (m) => {
      if (!pending || m.id !== pending.id) return
      const p = pending
      pending = null
      clearTimeout(p.timer)
      if (m.ok) p.resolve(m.result)
      else p.reject(flagged(m.error, 'readError'))
    })
    w.on('error', (err) => { drop(w); fail(err instanceof Error ? err : new Error(String(err))) })
    w.on('exit', (code) => { if (worker === w) worker = null; fail(new Error(`${label} read worker exited (code ${code}) without a result`)) })
    worker = w
    return w
  }

  return {
    read(op, args) {
      if (closed) return Promise.reject(flagged(`${label} reader is closed`, 'readClosed'))
      if (pending) return Promise.reject(new Error(`${label} reader: one read at a time`))
      return new Promise((resolve, reject) => {
        let w
        try { w = worker || start() } catch (err) { reject(err); return }
        const id = nextId++
        const timer = setTimeout(() => {
          if (!pending || pending.id !== id) return
          drop(w)
          fail(flagged(`${label} ${op} read timed out after ${timeoutMs}ms`, 'readTimeout'))
        }, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
        pending = { id, resolve, reject, timer }
        w.postMessage({ id, op, args })
      })
    },
    close() {
      if (closed) return
      closed = true
      fail(flagged(`${label} reader closed`, 'readClosed'))
      if (worker) drop(worker)
    }
  }
}

/** One read on a one-shot reader (opened and closed around the call). */
export async function readOnce(op, args, opts = {}) {
  const reader = openBackfillReader(opts)
  try {
    return await reader.read(op, args)
  } finally {
    reader.close()
  }
}
