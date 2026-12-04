// noteLayoutJob.js: QORTEX-VNEXT P2 step 3, the semantic layout job's
// main-thread side. Spawns lib/noteLayoutWorker.js (the layout never runs on
// the main thread) and keeps the scheduler triad in note_layout_state, the
// same shape as the similar-edge job (lib/noteEdgesJob.js):
//   - failure accounting: a worker error, timeout or SQLITE_BUSY give-up is a
//     FAILURE (counted, last_error kept, busy hits summed), distinct from an
//     empty run (no kNN yet, no notes, nothing new), recorded as its own
//     status and never counted as a failure;
//   - backoff: failures and zero-progress runs push next_attempt_at out,
//     doubling up to a cap. A zero-progress backoff is lifted early when the
//     edge job has made progress since (new neighbours to place);
//   - retirement: LAYOUT_MAX_CONSECUTIVE_FAILURES failures in a row retire
//     the org's layout job until an admin runs `quox brain layout rebuild`.

import { Worker } from 'node:worker_threads'
import { getDatabase } from './db.js'
import { orgScopeKey } from './noteEdges.js'
import { trackActivity } from './eventLoopWatchdog.js'

export const LAYOUT_MAX_CONSECUTIVE_FAILURES = 5
export const LAYOUT_BACKOFF_BASE_MS = 10 * 60 * 1000
export const LAYOUT_BACKOFF_MAX_MS = 2 * 60 * 60 * 1000
export const DEFAULT_LAYOUT_WORKER_TIMEOUT_MS = 15 * 60 * 1000
export const DEFAULT_LAYOUT_WARMUP_MS = 8 * 60 * 1000
export const DEFAULT_LAYOUT_INTERVAL_MS = 10 * 60 * 1000
export const DEFAULT_LAYOUT_MAX_ORGS_PER_TICK = 5
export const LAYOUT_WORKER_HEAP_MB = 1024

const running = new Set()

function layoutWorkerTimeout() {
  const n = Number(process.env.QUOXBRAIN_LAYOUT_WORKER_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LAYOUT_WORKER_TIMEOUT_MS
}

/** Runs one org's layout in a worker thread with its own DB connection.
 * Always terminates the worker; rejects on error, early exit or timeout,
 * never resolves an empty result for a failed run. */
export function runLayoutJobInWorker(orgId, { full = false, fresh = false, timeoutMs = layoutWorkerTimeout() } = {}) {
  const dbPath = getDatabase().name
  if (!dbPath || dbPath === ':memory:') return Promise.reject(new Error('database is not file-backed; the layout worker cannot open it'))
  return new Promise((resolve, reject) => {
    let settled = false
    const worker = new Worker(new URL('./noteLayoutWorker.js', import.meta.url), {
      workerData: { dbPath, orgId, full, fresh, testFail: process.env.QUOXBRAIN_LAYOUT_WORKER_TEST_FAIL === '1' },
      resourceLimits: { maxOldGenerationSizeMb: LAYOUT_WORKER_HEAP_MB }
    })
    const finish = (fn, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.terminate().catch(() => {})
      fn(val)
    }
    const timer = setTimeout(() => finish(reject, new Error(`layout worker timed out after ${timeoutMs}ms`)), timeoutMs)
    worker.once('message', (m) => {
      if (m && m.error) {
        const e = new Error(m.error)
        e.busy = m.busy || 0
        return finish(reject, e)
      }
      finish(resolve, m.stats)
    })
    worker.once('error', (err) => finish(reject, err))
    worker.once('exit', (code) => finish(reject, new Error(`layout worker exited (code ${code}) without a result`)))
  })
}

function ensureState(db, orgId) {
  const key = orgScopeKey(orgId)
  db.prepare('INSERT INTO note_layout_state (scope_key, org_id) VALUES (?, ?) ON CONFLICT(scope_key) DO NOTHING').run(key, orgId)
  return db.prepare('SELECT * FROM note_layout_state WHERE scope_key = ?').get(key)
}

/** The org's layout job state (null when it never ran), last_stats parsed into `stats`. */
export function getLayoutJobState(orgId) {
  const row = getDatabase().prepare('SELECT * FROM note_layout_state WHERE scope_key = ?').get(orgScopeKey(orgId))
  if (!row) return null
  let stats = null
  try { stats = row.last_stats ? JSON.parse(row.last_stats) : null } catch { stats = null }
  return { ...row, stats }
}

/** Admin: ask for a full re-layout. Clears retirement and backoff. */
export function requestLayoutRebuild(orgId) {
  const db = getDatabase()
  ensureState(db, orgId)
  db.prepare(`UPDATE note_layout_state SET rebuild_requested_at = ?, retired_at = NULL, consecutive_failures = 0,
    zero_progress_runs = 0, next_attempt_at = NULL WHERE scope_key = ?`).run(new Date().toISOString(), orgScopeKey(orgId))
  return getLayoutJobState(orgId)
}

export function layoutBackoffMs(n) {
  return Math.min(LAYOUT_BACKOFF_BASE_MS * 2 ** Math.max(0, n - 1), LAYOUT_BACKOFF_MAX_MS)
}

/**
 * One guarded run for one org. Outcome: 'ok' (progress), 'empty' (ran, no
 * progress: no kNN yet / no notes / nothing new), 'failed', or 'skipped'
 * (already running, retired, or backing off).
 */
export async function runLayoutJobForOrg(orgId, {
  full = false, force = false, ignoreBackoff = false, runner = runLayoutJobInWorker, nowMs = Date.now
} = {}) {
  if (running.has(orgId)) return { outcome: 'skipped', reason: 'running' }
  const db = getDatabase()
  const key = orgScopeKey(orgId)
  const state = ensureState(db, orgId)
  if (state.retired_at && !force) return { outcome: 'skipped', reason: 'retired' }
  if (!force && !ignoreBackoff && state.next_attempt_at && Date.parse(state.next_attempt_at) > nowMs()) {
    return { outcome: 'skipped', reason: 'backoff' }
  }
  running.add(orgId)
  const at = () => new Date(nowMs()).toISOString()
  try {
    // An admin rebuild asks for a fresh layout; a rebuild the job decides on
    // itself refines the previous one (see noteLayout.js).
    const asked = Boolean(state.rebuild_requested_at)
    const stats = await runner(orgId, { full: full || asked, fresh: asked })
    const progress = stats && stats.status === 'ok' && (stats.mode === 'full' || stats.knnPlaced > 0)
    if (progress) {
      db.prepare(`UPDATE note_layout_state SET last_run_at = ?, last_status = 'ok', last_error = NULL, last_stats = ?,
        consecutive_failures = 0, zero_progress_runs = 0, next_attempt_at = NULL, busy_total = busy_total + ? WHERE scope_key = ?`)
        .run(at(), JSON.stringify(stats), stats.busy || 0, key)
      return { outcome: 'ok', stats }
    }
    const zp = (state.zero_progress_runs || 0) + 1
    db.prepare(`UPDATE note_layout_state SET last_run_at = ?, last_status = ?, last_error = NULL, last_stats = ?,
      consecutive_failures = 0, zero_progress_runs = ?, next_attempt_at = ?, busy_total = busy_total + ? WHERE scope_key = ?`)
      .run(at(), stats?.status || 'unknown', JSON.stringify(stats || null), zp, new Date(nowMs() + layoutBackoffMs(zp)).toISOString(), stats?.busy || 0, key)
    return { outcome: 'empty', stats }
  } catch (err) {
    const cf = (state.consecutive_failures || 0) + 1
    const retire = cf >= LAYOUT_MAX_CONSECUTIVE_FAILURES
    console.error(`[NoteLayout] org=${orgId} layout job FAILED (${cf} in a row${retire ? ', retiring until `quox brain layout rebuild`' : ''}): ${err.message}`)
    db.prepare(`UPDATE note_layout_state SET last_run_at = ?, last_status = 'failed', last_error = ?, consecutive_failures = ?,
      failures_total = failures_total + 1, busy_total = busy_total + ?, next_attempt_at = ?, retired_at = ? WHERE scope_key = ?`)
      .run(at(), String(err.message || err).slice(0, 500), cf, Number(err.busy) || 0,
        new Date(nowMs() + layoutBackoffMs(cf)).toISOString(), retire ? at() : null, key)
    return { outcome: 'failed', error: err.message }
  } finally {
    running.delete(orgId)
  }
}

/** Orgs due a layout run: the edge job has finished a full build for them
 * (there is kNN to lay out), not retired, and either not backing off, or
 * backing off only for zero progress while the edge job has run with
 * progress since. Least recently run first. */
export function listLayoutJobOrgs(limit = DEFAULT_LAYOUT_MAX_ORGS_PER_TICK, nowIso = new Date().toISOString()) {
  return getDatabase().prepare(`
    SELECT e.org_id AS orgId FROM note_edge_state e
    LEFT JOIN note_layout_state l ON l.scope_key = e.scope_key
    WHERE e.last_full_at IS NOT NULL AND l.retired_at IS NULL
      AND (l.next_attempt_at IS NULL OR l.next_attempt_at <= ?
        OR (COALESCE(l.consecutive_failures, 0) = 0 AND e.last_status = 'ok' AND e.last_run_at > COALESCE(l.last_run_at, '')))
    ORDER BY COALESCE(l.last_run_at, '') ASC, e.org_id ASC
    LIMIT ?`).all(nowIso, limit).map((r) => r.orgId)
}

/** One scheduler tick: due orgs one after another (one worker at a time). */
export async function layoutSchedulerTick({ maxOrgs = DEFAULT_LAYOUT_MAX_ORGS_PER_TICK, ...opts } = {}) {
  const results = []
  for (const orgId of listLayoutJobOrgs(maxOrgs)) {
    results.push({ orgId, ...(await runLayoutJobForOrg(orgId, { ignoreBackoff: true, ...opts })) })
  }
  const counts = results.reduce((m, r) => ({ ...m, [r.outcome]: (m[r.outcome] || 0) + 1 }), {})
  if (results.length) console.log(`[NoteLayout] tick: ${results.length} org(s) ${JSON.stringify(counts)}`)
  return results
}

/** Background scheduler (server entrypoint only). Timers are unref'd. */
export function startNoteLayoutScheduler({ warmupMs = DEFAULT_LAYOUT_WARMUP_MS, intervalMs = DEFAULT_LAYOUT_INTERVAL_MS } = {}) {
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    const endActivity = trackActivity('note-layout')
    try { await layoutSchedulerTick() } catch (err) { console.error(`[NoteLayout] tick failed: ${err.message}`) } finally { endActivity(); busy = false }
  }
  const warm = setTimeout(() => {
    tick()
    const iv = setInterval(tick, intervalMs)
    iv.unref?.()
  }, warmupMs)
  warm.unref?.()
  console.log(`[NoteLayout] scheduler armed: first tick in ${warmupMs}ms, then every ${intervalMs}ms`)
}
