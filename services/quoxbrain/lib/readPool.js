// Main-thread side of the brain READ pool (QORTEX-VNEXT, owner-reported
// "Failed to load graph" 2026-11-11). better-sqlite3 is synchronous, so a
// GET /brain/graph that took 14.7 s (and /brain/sources 50.6 s) on a
// saturated disk froze EVERY quoxbrain request behind it. These two reads now
// run on a small fixed pool of worker threads, each with its own READ-ONLY
// connection to the same WAL file; the main thread only awaits the answer.
// Writes never move here (the route's usage event stays on the main thread).
//
// Shape copied from ingestPool.js (quox#1331): lazy start, failure accounting,
// capped backoff, give-up after N consecutive crashes (in-process fallback,
// no crash-loop), a per-call timeout, unref while idle, terminate on shutdown.
// Differences, on purpose:
//   - a TIMEOUT is not retried inline: the read was slow because the disk is,
//     and re-running it on the main thread is exactly the stall this removes.
//     The hung worker is replaced and the caller gets a readTimeout error.
//   - the queue is bounded: past MAX_QUEUE waiting reads a call is refused
//     (readBusy) rather than piling up behind a slow disk.
//   - timeouts do not count toward the give-up: a slow disk must not push the
//     pool back onto the main thread.
// Fixed sizes, no env knobs (owner preference): 2 workers, 32 waiting, 60 s.
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { getDatabase } from './db.js'
import { runBrainRead } from './brainReads.js'
import { clearGraphTotalsCache } from './vaultStore.js'

const WORKER_PATH = fileURLToPath(new URL('./readWorker.js', import.meta.url))
const POOL_SIZE = 2
const MAX_QUEUE = 32
const READ_TIMEOUT_MS = 60_000
const MAX_CONSECUTIVE_FAILURES = 5
const BACKOFF_BASE_MS = 1000
const BACKOFF_CAP_MS = 60_000

// Default-graph cache: the dashboard's opening graph request (no facets,
// limit 800, offset 0) per caller. Keyed on the notes version (the same
// MAX(ingest_seq):COUNT(*) signal graphTotalsCache uses), so a new, edited or
// removed note is a miss at once; the short TTL bounds the lens decorations
// (citedCount, consolidated) and any visibility change that moves neither.
const DEFAULT_GRAPH_LIMIT = 800
const GRAPH_CACHE_TTL_MS = 15_000
const GRAPH_CACHE_MAX_ENTRIES = 200
const graphCache = new Map() // key -> { versionKey, value, at }

let slots = [] // { w, job, terminatedByUs }
let workerDbPath = null
let queue = []
let nextId = 1
let consecutiveFailures = 0
let retryAt = 0
let disabledForProcess = false
let testBlockMs = 0
let testForceInline = false

const stats = { workerRequests: 0, inline: 0, fallbacks: 0, failures: 0, timeouts: 0, busyRejects: 0, starts: 0, restarts: 0, cacheHits: 0, cacheMisses: 0 }

export function readPoolStats() {
  return {
    poolSize: POOL_SIZE, maxQueue: MAX_QUEUE, active: slots.length, busy: slots.filter((s) => s.job).length,
    queued: queue.length, disabledForProcess, consecutiveFailures, cacheEntries: graphCache.size, ...stats
  }
}

const flagged = (message, flag) => Object.assign(new Error(message), { [flag]: true })

function noteFailure() {
  stats.failures += 1
  consecutiveFailures += 1
  if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    disabledForProcess = true
    console.error(`[Brain read pool] ${consecutiveFailures} consecutive failures, disabled until restart (inline reads)`)
  } else {
    retryAt = Date.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1))
  }
}

function fileBacked() {
  const db = getDatabase()
  return !(db.memory || !db.name || db.name === ':memory:')
}

function poolUsable() {
  if (disabledForProcess || !fileBacked()) return false
  // The main connection was re-pointed at a different file: drop stale workers.
  if (slots.length && workerDbPath !== getDatabase().name) shutdownReadPool()
  return slots.length > 0 || Date.now() >= retryAt
}

function removeSlot(slot) { slots = slots.filter((s) => s !== slot) }

function startSlot() {
  if (Date.now() < retryAt) return null
  try {
    workerDbPath = getDatabase().name
    const w = new Worker(WORKER_PATH, { workerData: { dbPath: workerDbPath } })
    stats.starts += 1
    if (stats.starts > 1) stats.restarts += 1
    const slot = { w, job: null, terminatedByUs: false }
    w.on('message', (m) => {
      const job = slot.job
      if (!job || m.id !== job.id) return // broadcast acks (clearCaches)
      slot.job = null
      clearTimeout(job.timer)
      consecutiveFailures = 0
      if (m.ok) job.resolve(m.result)
      else job.reject(flagged(m.error, 'readError'))
      idleUnref(slot)
      dispatch()
    })
    const onDead = (err) => {
      if (!slots.includes(slot)) return
      removeSlot(slot)
      if (!slot.terminatedByUs) noteFailure()
      const job = slot.job
      slot.job = null
      if (job) { clearTimeout(job.timer); job.reject(err) }
      dispatch()
    }
    w.on('error', (err) => onDead(err instanceof Error ? err : new Error(String(err))))
    w.on('exit', (code) => onDead(new Error(`read worker exited (code ${code})`)))
    // Unref AFTER the listeners (a 'message' listener re-refs the port); ref only while a read is open.
    w.unref()
    slots.push(slot)
    return slot
  } catch (err) {
    noteFailure()
    console.error(`[Brain read pool] worker start failed: ${err.message}`)
    return null
  }
}

function idleUnref(slot) { if (!slot.job) { try { slot.w.unref() } catch { /* already gone */ } } }

function dispatch() {
  while (queue.length) {
    let slot = slots.find((s) => !s.job)
    if (!slot && slots.length < POOL_SIZE && !disabledForProcess) slot = startSlot()
    if (!slot) break
    const job = queue.shift()
    slot.job = job
    job.slot = slot
    slot.w.ref()
    slot.w.postMessage({ id: job.id, ...job.msg })
  }
  // No worker at all and none can start: hand the waiting reads back to their callers' inline fallback.
  if (queue.length && slots.length === 0) {
    const waiting = queue
    queue = []
    for (const job of waiting) { clearTimeout(job.timer); job.reject(new Error('read pool unavailable')) }
  }
}

function submit(msg, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (queue.length >= MAX_QUEUE) {
      stats.busyRejects += 1
      reject(flagged(`brain read pool busy (${MAX_QUEUE} reads waiting)`, 'readBusy'))
      return
    }
    stats.workerRequests += 1
    const job = { id: nextId++, msg, resolve, reject, timer: null, slot: null }
    job.timer = setTimeout(() => {
      stats.timeouts += 1
      if (queue.includes(job)) {
        queue = queue.filter((j) => j !== job)
      } else if (job.slot && job.slot.job === job) {
        const slot = job.slot
        console.error(`[Brain read pool] ${msg.op} read ${job.id} did not answer in ${timeoutMs}ms: replacing the worker`)
        slot.terminatedByUs = true
        slot.job = null
        removeSlot(slot)
        slot.w.terminate().catch(() => {})
        dispatch()
      }
      reject(flagged(`brain ${msg.op} read timed out after ${timeoutMs}ms`, 'readTimeout'))
    }, timeoutMs)
    if (typeof job.timer.unref === 'function') job.timer.unref()
    queue.push(job)
    dispatch()
  })
}

function isDefaultGraph(args) {
  return !args.sources && !args.scopes && !args.languages && args.limit === DEFAULT_GRAPH_LIMIT && (args.offset || 0) === 0
}

function readCache(key) {
  const hit = graphCache.get(key)
  if (!hit || Date.now() - hit.at > GRAPH_CACHE_TTL_MS) return null
  return hit
}

function writeCache(key, versionKey, value) {
  graphCache.delete(key)
  if (graphCache.size >= GRAPH_CACHE_MAX_ENTRIES) graphCache.delete(graphCache.keys().next().value)
  graphCache.set(key, { versionKey, value, at: Date.now() })
}

/**
 * Run a heavy brain read off the main thread. Same arguments and same result
 * as the store call (`getBrainGraph(org_id, user_id, {...})` /
 * `getBrainSources(org_id, user_id)`); every scope parameter travels to the
 * worker unchanged. Falls back to the inline read when the pool is
 * unavailable or a worker crashes. Rejects with err.readError (the read
 * itself threw, same message as inline), err.readTimeout or err.readBusy.
 */
export async function readBrain(op, args, opts = {}) {
  const cacheable = op === 'graph' && isDefaultGraph(args)
  // Layers are part of the key: the default graph is cached per layer set (QORTEX-VNEXT P2).
  const key = cacheable ? JSON.stringify([getDatabase().name, args.org_id, args.user_id || null, args.layers ? [...args.layers].sort() : null]) : null
  const hit = key ? readCache(key) : null
  const msg = { op, args, withVersion: cacheable, ifVersion: hit ? hit.versionKey : null, testBlockMs: Number(opts._testBlockMs) || testBlockMs, testCrash: Boolean(opts._testCrash) }
  const inline = () => runBrainRead(op, args, { withVersion: cacheable, ifVersion: msg.ifVersion })

  let out
  if (testForceInline || !poolUsable()) {
    stats.inline += 1
    out = inline()
  } else {
    try {
      out = await submit(msg, Number(opts._timeoutMs) || READ_TIMEOUT_MS)
    } catch (err) {
      // A read error carries the same message the inline read would have thrown.
      if (err && (err.readError || err.readTimeout || err.readBusy || err.readShutdown)) throw err
      stats.fallbacks += 1
      console.error(`[Brain read pool] ${op} read failed on the pool (${err && err.message}), reading inline`)
      out = inline()
    }
  }

  if (cacheable) {
    if (out.unchanged && hit) { stats.cacheHits += 1; return hit.value }
    stats.cacheMisses += 1
    writeCache(key, out.versionKey, out.value)
  }
  return out.value
}

/** Drop every cached graph and graph-totals entry (main thread and workers). For visibility changes no notes version sees (erase-user). */
export function invalidateBrainReadCaches() {
  graphCache.clear()
  clearGraphTotalsCache()
  for (const slot of slots) { try { slot.w.postMessage({ id: 0, op: 'clearCaches', args: {} }) } catch { /* worker gone */ } }
}

export function shutdownReadPool() {
  const live = slots
  slots = []
  const waiting = queue
  queue = []
  for (const job of waiting) { clearTimeout(job.timer); job.reject(flagged('brain read pool shut down', 'readShutdown')) }
  for (const slot of live) {
    slot.terminatedByUs = true
    const job = slot.job
    slot.job = null
    if (job) { clearTimeout(job.timer); job.reject(flagged('brain read pool shut down', 'readShutdown')) }
    slot.w.terminate().catch(() => {})
  }
}

/** Reset failure state, stats and cache (tests). */
export function resetReadPool() {
  shutdownReadPool()
  graphCache.clear()
  consecutiveFailures = 0; retryAt = 0; disabledForProcess = false; testBlockMs = 0; testForceInline = false
  for (const k of Object.keys(stats)) stats[k] = 0
}

/** Test hook: every pooled read blocks its worker this long first (simulates a slow disk). */
export function _setReadPoolTestBlockMs(ms) { testBlockMs = Math.max(0, Number(ms) || 0) }

/** Test hook: run every read inline on the main thread (a parity reference for the pooled path). */
export function _setReadPoolForceInline(on) { testForceInline = Boolean(on) }
