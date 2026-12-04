// noteEdgesJob.js: QORTEX-VNEXT P2 step 2, the similar-edge job's main-thread
// side. Spawns lib/noteEdgesWorker.js (the computation never runs on the main
// thread) and keeps the scheduler triad in note_edge_state:
//   - failure accounting: a worker error, timeout or SQLITE_BUSY give-up is a
//     FAILURE (counted, last_error kept, busy hits summed), distinct from an
//     empty run (no notes, no embeddings, nothing new), which is recorded as
//     its own status and never counted as a failure;
//   - backoff: both failures and zero-progress runs push next_attempt_at out,
//     doubling from the tick interval up to a cap, so a stuck or empty org is
//     not re-run every tick;
//   - retirement: EDGE_MAX_CONSECUTIVE_FAILURES failures in a row retire the
//     org's job until an admin runs `quox brain edges rebuild` (per-note
//     retirement of unusable vectors lives in note_edge_knn, see noteEdges.js).

import { Worker } from 'node:worker_threads'
import { getDatabase } from './db.js'
import { orgScopeKey } from './noteEdges.js'
import { resolveSimilarEdgeFloor } from './brainConfig.js'
import { trackActivity } from './eventLoopWatchdog.js'

export const EDGE_MAX_CONSECUTIVE_FAILURES = 5
export const EDGE_BACKOFF_BASE_MS = 10 * 60 * 1000
export const EDGE_BACKOFF_MAX_MS = 2 * 60 * 60 * 1000
export const DEFAULT_EDGE_WORKER_TIMEOUT_MS = 15 * 60 * 1000
export const DEFAULT_EDGE_WARMUP_MS = 5 * 60 * 1000
export const DEFAULT_EDGE_INTERVAL_MS = 10 * 60 * 1000
export const DEFAULT_EDGE_MAX_ORGS_PER_TICK = 5
export const EDGE_WORKER_HEAP_MB = 1024

const running = new Set()

function edgeWorkerTimeout() {
  const n = Number(process.env.QUOXBRAIN_EDGE_WORKER_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_EDGE_WORKER_TIMEOUT_MS
}

/** Runs one org's build in a worker thread with its own DB connection.
 * Always terminates the worker; rejects on error, early exit or timeout,
 * never resolves an empty result for a failed run. */
export function runEdgeJobInWorker(orgId, { floor, full = false, entities = null, timeoutMs = edgeWorkerTimeout() } = {}) {
  const dbPath = getDatabase().name
  if (!dbPath || dbPath === ':memory:') return Promise.reject(new Error('database is not file-backed; the edge worker cannot open it'))
  return new Promise((resolve, reject) => {
    let settled = false
    const worker = new Worker(new URL('./noteEdgesWorker.js', import.meta.url), {
      workerData: {
        dbPath, orgId, floor, full, entities,
        testDelayMs: Number(process.env.QUOXBRAIN_EDGE_WORKER_TEST_DELAY_MS) || 0,
        testFail: process.env.QUOXBRAIN_EDGE_WORKER_TEST_FAIL === '1'
      },
      resourceLimits: { maxOldGenerationSizeMb: EDGE_WORKER_HEAP_MB }
    })
    const finish = (fn, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.terminate().catch(() => {})
      fn(val)
    }
    const timer = setTimeout(() => finish(reject, new Error(`edge worker timed out after ${timeoutMs}ms`)), timeoutMs)
    worker.once('message', (m) => {
      if (m && m.error) {
        const e = new Error(m.error)
        e.busy = m.busy || 0
        return finish(reject, e)
      }
      finish(resolve, m.stats)
    })
    worker.once('error', (err) => finish(reject, err))
    worker.once('exit', (code) => finish(reject, new Error(`edge worker exited (code ${code}) without a result`)))
  })
}

// QORTEX-VNEXT P2 (entity mention index): the org's people, organisations and places, read from the memory service's
// service-key-only route (org-wide entities plus every member's own, each row carrying its owner). A failure is
// reported on the job result and never stops the other edges.
const MEMORY_URL_DEFAULT = process.env.MEMORY_URL
  || `http://${process.env.MEMORY_HOST || 'memory'}:${process.env.MEMORY_PORT || '3103'}`
const ENTITY_FETCH_TIMEOUT_MS = 5000
export async function fetchOrgEntities(orgId, { memoryUrl = MEMORY_URL_DEFAULT, serviceKey = process.env.INTERNAL_SERVICE_KEY || '', fetchImpl = fetch } = {}) {
  if (!serviceKey) throw new Error('INTERNAL_SERVICE_KEY not set: cannot read the org entities')
  const res = await fetchImpl(`${memoryUrl}/api/internal/entities?owner=all`, {
    headers: { 'X-Service-Key': serviceKey, 'X-Org-Id': String(orgId), 'X-User-Id': 'quoxbrain' },
    signal: AbortSignal.timeout(ENTITY_FETCH_TIMEOUT_MS)
  })
  if (!res.ok) throw new Error(`memory entities HTTP ${res.status}`)
  const body = await res.json()
  return Array.isArray(body?.entities) ? body.entities : []
}

function ensureState(db, orgId) {
  const key = orgScopeKey(orgId)
  db.prepare('INSERT INTO note_edge_state (scope_key, org_id) VALUES (?, ?) ON CONFLICT(scope_key) DO NOTHING').run(key, orgId)
  return db.prepare('SELECT * FROM note_edge_state WHERE scope_key = ?').get(key)
}

/** The org's job state (null when the job never ran), with last_stats parsed
 * into `stats`. */
export function getEdgeJobState(orgId) {
  const row = getDatabase().prepare('SELECT * FROM note_edge_state WHERE scope_key = ?').get(orgScopeKey(orgId))
  if (!row) return null
  let stats = null
  try { stats = row.last_stats ? JSON.parse(row.last_stats) : null } catch { stats = null }
  return { ...row, stats }
}

/** Admin: ask for a full rebuild. Clears retirement and backoff. */
export function requestEdgeRebuild(orgId) {
  const db = getDatabase()
  ensureState(db, orgId)
  db.prepare(`UPDATE note_edge_state SET rebuild_requested_at = ?, retired_at = NULL, consecutive_failures = 0,
    zero_progress_runs = 0, next_attempt_at = NULL WHERE scope_key = ?`).run(new Date().toISOString(), orgScopeKey(orgId))
  return getEdgeJobState(orgId)
}

export function edgeBackoffMs(n) {
  return Math.min(EDGE_BACKOFF_BASE_MS * 2 ** Math.max(0, n - 1), EDGE_BACKOFF_MAX_MS)
}

/** The triad's failure path, shared by the run guard and the tick's per-org guard: count the failure, back off,
 * and retire after EDGE_MAX_CONSECUTIVE_FAILURES in a row. `state` is the org's note_edge_state row (read fresh
 * when omitted). */
function recordEdgeJobFailure(db, orgId, err, { cause = 'failed', state = null, nowMs = Date.now } = {}) {
  const st = state || ensureState(db, orgId)
  const at = new Date(nowMs()).toISOString()
  const cf = (st.consecutive_failures || 0) + 1
  const retire = cf >= EDGE_MAX_CONSECUTIVE_FAILURES
  console.error(`[NoteEdges] org=${orgId} edge job FAILED, ${cause} (${cf} in a row${retire ? ', retiring until `quox brain edges rebuild`' : ''}): ${err.message}`)
  db.prepare(`UPDATE note_edge_state SET last_run_at = ?, last_status = 'failed', last_error = ?, consecutive_failures = ?,
    failures_total = failures_total + 1, busy_total = busy_total + ?, next_attempt_at = ?, retired_at = ? WHERE scope_key = ?`)
    .run(at, `${cause}: ${String(err.message || err)}`.slice(0, 500), cf, Number(err.busy) || 0,
      new Date(nowMs() + edgeBackoffMs(cf)).toISOString(), retire ? at : null, orgScopeKey(orgId))
}

/**
 * One guarded run for one org. Outcome: 'ok' (progress), 'empty' (ran, no
 * progress: no notes / no embeddings / nothing new), 'failed', or 'skipped'
 * (already running, retired, or backing off).
 */
export async function runEdgeJobForOrg(orgId, {
  full = false, force = false, ignoreBackoff = false,
  runner = runEdgeJobInWorker, resolveFloor = resolveSimilarEdgeFloor, nowMs = Date.now, fetchEntities = fetchOrgEntities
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
  // Which step a throw came from, so the failure is counted as a floor lookup failure or a worker failure, never
  // as an uncounted one (VULCAN follow-up to FND_01M851JT322QSGR4JH6T0KZGK1).
  let phase = 'floor'
  let floorLookupFailed = false
  try {
    const resolved = (await resolveFloor(orgId)) || {}
    // FND_01M851JT322QSGR4JH6T0KZGK1: a failed floor lookup is not "no setting stored". Keep the LAST APPLIED floor
    // (note_edge_state.floor) so a collector blip never reads as a changed floor and forces a full rebuild at the
    // wrong floor; count it on the run. With no applied floor yet there is nothing safe to build at: skip and record.
    floorLookupFailed = resolved.lookupFailed === true
    phase = 'setup'
    let floor = resolved.value
    if (floorLookupFailed) {
      if (state.floor === null || state.floor === undefined) {
        console.error(`[NoteEdges] org=${orgId} similar-edge floor lookup failed and no floor has been applied yet: run skipped`)
        db.prepare("UPDATE note_edge_state SET last_run_at = ?, last_status = 'floor_lookup_failed', last_error = ? WHERE scope_key = ?")
          .run(at(), 'similar-edge floor lookup failed (collector settings unreachable); no floor applied yet', key)
        return { outcome: 'skipped', reason: 'floor_lookup_failed', floorLookupFailed: true }
      }
      floor = state.floor
      console.error(`[NoteEdges] org=${orgId} similar-edge floor lookup failed: keeping the last applied floor ${floor}, no rebuild`)
    }
    // Floor 1 (or more) is the org's off switch: no cosine can pass it, so the
    // worker is never started and status reads 'off' (not empty or failed).
    if (Number(floor) >= 1) {
      db.prepare("UPDATE note_edge_state SET last_run_at = ?, last_status = 'off', last_error = NULL WHERE scope_key = ?").run(at(), key)
      return { outcome: 'skipped', reason: 'off' }
    }
    let entities = null, entitiesError = null
    try { entities = await fetchEntities(orgId) } catch (e) {
      entitiesError = String(e && e.message || e).slice(0, 200)
      console.error(`[NoteEdges] org=${orgId} entity list unavailable, mentions skipped this run: ${entitiesError}`)
    }
    phase = 'worker'
    const stats = await runner(orgId, { floor, full: full || Boolean(state.rebuild_requested_at), entities })
    phase = 'record'
    // co_cited edges (same worker) count as progress when they wrote or removed rows, so a tick that only saw new
    // citations is not booked as an empty run and backed off.
    const cc = stats && stats.coCited
    const ccProgress = Boolean(cc && cc.status === 'ok' && ((cc.edgesWritten || 0) + (cc.edgesDeleted || 0)) > 0)
    const mn = stats && stats.mentions
    const mnProgress = Boolean(mn && mn.status === 'ok' && (mn.mentions > 0 || (mn.edgesWritten || 0) + (mn.edgesDeleted || 0) > 0))
    if (stats && entitiesError) stats.entitiesError = entitiesError
    if (stats && floorLookupFailed) stats.floorLookupFailed = true
    const flf = floorLookupFailed ? { floorLookupFailed: true } : {}
    const progress = stats && ((stats.status === 'ok' && (stats.processed > 0 || stats.mode === 'full')) || ccProgress || mnProgress)
    if (progress) {
      db.prepare(`UPDATE note_edge_state SET last_run_at = ?, last_status = 'ok', last_error = NULL, last_stats = ?,
        consecutive_failures = 0, zero_progress_runs = 0, next_attempt_at = NULL, busy_total = busy_total + ? WHERE scope_key = ?`)
        .run(at(), JSON.stringify(stats), stats.busy || 0, key)
      return { outcome: 'ok', stats, ...(entitiesError ? { entitiesError } : {}), ...flf }
    }
    const zp = (state.zero_progress_runs || 0) + 1
    db.prepare(`UPDATE note_edge_state SET last_run_at = ?, last_status = ?, last_error = NULL, last_stats = ?,
      consecutive_failures = 0, zero_progress_runs = ?, next_attempt_at = ?, busy_total = busy_total + ? WHERE scope_key = ?`)
      .run(at(), stats?.status || 'unknown', JSON.stringify(stats || null), zp, new Date(nowMs() + edgeBackoffMs(zp)).toISOString(), stats?.busy || 0, key)
    return { outcome: 'empty', stats, ...(entitiesError ? { entitiesError } : {}), ...flf }
  } catch (err) {
    const workerFailed = phase === 'worker'
    if (phase === 'floor') floorLookupFailed = true
    const cause = phase === 'floor' ? 'floor lookup threw' : workerFailed ? 'worker failed' : `failed during ${phase}`
    recordEdgeJobFailure(db, orgId, err, { cause, state, nowMs })
    return { outcome: 'failed', error: err.message, ...(workerFailed ? { workerFailed: true } : {}), ...(floorLookupFailed ? { floorLookupFailed: true } : {}) }
  } finally {
    running.delete(orgId)
  }
}

/** Orgs due a run (at least one knowledge-layer org vault, not retired, not
 * backing off), least recently run first. Orgs in backoff are filtered here
 * so they never take a tick slot from a due org. */
export function listEdgeJobOrgs(limit = DEFAULT_EDGE_MAX_ORGS_PER_TICK, nowIso = new Date().toISOString()) {
  return getDatabase().prepare(`
    SELECT v.org_id AS orgId FROM vaults v
    LEFT JOIN note_edge_state s ON s.scope_key = 'org:' || v.org_id
    WHERE v.scope = 'org' AND COALESCE(v.layer, 'knowledge') = 'knowledge' AND s.retired_at IS NULL
      AND (s.next_attempt_at IS NULL OR s.next_attempt_at <= ?)
    GROUP BY v.org_id
    ORDER BY MAX(COALESCE(s.last_run_at, '')) ASC, v.org_id ASC
    LIMIT ?`).all(nowIso, limit).map((r) => r.orgId)
}

/** One scheduler tick: run due orgs one after another (one worker at a time). */
export async function edgeSchedulerTick({ maxOrgs = DEFAULT_EDGE_MAX_ORGS_PER_TICK, runOrg = runEdgeJobForOrg, ...opts } = {}) {
  const results = []
  for (const orgId of listEdgeJobOrgs(maxOrgs)) {
    // A throw outside the per-org guard (state read/write) is still a counted failure for that org, not a lost tick.
    try {
      results.push({ orgId, ...(await runOrg(orgId, opts)) })
    } catch (err) {
      // Same accounting as the run guard (count, back off, retire), so a throwing org is not retried every tick.
      try {
        recordEdgeJobFailure(getDatabase(), orgId, err, { cause: 'failed outside the run guard', nowMs: opts.nowMs })
      } catch (recErr) {
        console.error(`[NoteEdges] org=${orgId} edge job FAILED outside the run guard and the failure could not be recorded: ${err.message}; ${recErr.message}`)
      }
      results.push({ orgId, outcome: 'failed', error: err.message })
    }
  }
  const counts = results.reduce((m, r) => ({ ...m, [r.outcome]: (m[r.outcome] || 0) + 1 }), {})
  const floorLookupFailed = results.filter((r) => r.floorLookupFailed).length
  const workerFailed = results.filter((r) => r.workerFailed).length
  // P6 follow-up: one line every tick, idle ticks too, so a live scheduler with nothing due is told apart from a dead one.
  const nowIso = new Date().toISOString()
  const backlog = getDatabase().prepare(`SELECT
      SUM(CASE WHEN retired_at IS NULL AND next_attempt_at > ? THEN 1 ELSE 0 END) AS backing_off,
      SUM(CASE WHEN retired_at IS NOT NULL THEN 1 ELSE 0 END) AS retired
    FROM note_edge_state`).get(nowIso) || {}
  console.log(`[NoteEdges] tick: due=${results.length} ${JSON.stringify(counts)} backing_off=${backlog.backing_off || 0} retired=${backlog.retired || 0} floor_lookup_failed=${floorLookupFailed} worker_failed=${workerFailed}`)
  return results
}

/** Background scheduler (server entrypoint only). Timers are unref'd. */
export function startNoteEdgesScheduler({ warmupMs = DEFAULT_EDGE_WARMUP_MS, intervalMs = DEFAULT_EDGE_INTERVAL_MS } = {}) {
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    const endActivity = trackActivity('note-edges')
    try { await edgeSchedulerTick() } catch (err) { console.error(`[NoteEdges] tick failed: ${err.message}`) } finally { endActivity(); busy = false }
  }
  const warm = setTimeout(() => {
    tick()
    const iv = setInterval(tick, intervalMs)
    iv.unref?.()
  }, warmupMs)
  warm.unref?.()
  console.log(`[NoteEdges] scheduler armed: first tick in ${warmupMs}ms, then every ${intervalMs}ms`)
}
