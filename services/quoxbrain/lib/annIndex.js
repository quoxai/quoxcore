// annIndex.js: qdrant ANN index for the dense leg (BRAIN2-V3 B1).
//
// Replaces the brute-force packed scan (denseLoader.js) when
// QUOXBRAIN_ANN=qdrant. One qdrant collection per embedding model (vectors of
// different models are mutually incomparable). SQLite stays the source of
// truth: every point can be rebuilt from chunk_embeddings, and visibility is
// enforced twice (qdrant filter here, scope-checked hydration downstream).
//
// Failure model: any qdrant failure makes callers fall back to the packed
// scan. A failed search opens a short cooldown so a dead qdrant costs one
// timeout, not one per query. State is visible via denseBackendStatus()
// (/brain/status `dense_backend`).

import { createHash } from 'node:crypto'
import { openBackfillReader } from './backfillReader.js'

const DEFAULT_TIMEOUT_MS = 2500
const DEFAULT_WRITE_TIMEOUT_MS = 15000
const COOLDOWN_MS = 30_000
// QORTEX-VNEXT 2026-12-06: points per upsert request. Converting a vector to a plain array and serialising it is main
// thread CPU (~0.35 to 0.6 ms per 768-dim point); one 500-point request was ~300 ms with the loop held. Requests are
// sent in slices of this size with a yield between them.
const UPSERT_SLICE = 50
const yieldToLoop = () => new Promise((r) => setImmediate(r))
const PAYLOAD_KEYS = ['org_id', 'scope', 'owner_user_id', 'vault_id', 'kind', 'source_type']

export function annEnabled() {
  return process.env.QUOXBRAIN_ANN === 'qdrant'
}

export class AnnError extends Error {
  constructor(message, { status = null, network = false } = {}) {
    super(message)
    this.name = 'AnnError'
    this.status = status
    this.network = network
  }
}

/** Minimal qdrant REST client. fetchFn is injectable for tests. */
export function createQdrantClient({ url, apiKey, fetchFn = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, writeTimeoutMs = DEFAULT_WRITE_TIMEOUT_MS } = {}) {
  const base = String(url || '').replace(/\/+$/, '')
  async function request(method, path, body) {
    if (!base) throw new AnnError('QDRANT_URL not configured', { network: true })
    // QORTEX-VNEXT P1: writes wait for qdrant to apply them (?wait=true) and
    // run in the background sync, so they get a longer budget than a search.
    const isWrite = method === 'PUT' || method === 'PATCH' || method === 'DELETE' || /\/points\/delete\b/.test(path)
    const budget = isWrite ? writeTimeoutMs : timeoutMs
    let res
    try {
      res = await fetchFn(`${base}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(apiKey ? { 'api-key': apiKey } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(budget)
      })
    } catch (err) {
      if (err?.name === 'TimeoutError') throw new AnnError(`qdrant timed out after ${budget}ms (${method} ${path.split('?')[0]})`, { network: true })
      throw new AnnError(`qdrant unreachable: ${err.message}`, { network: true })
    }
    if (!res.ok) {
      let detail = ''
      try { detail = JSON.stringify((await res.json())?.status?.error ?? '') } catch { /* body unreadable */ }
      throw new AnnError(`qdrant ${method} ${path} -> ${res.status} ${detail}`, { status: res.status, network: res.status >= 500 || [401, 403, 408, 429].includes(res.status) })
    }
    return res.json()
  }
  return { request }
}

let client = null
const state = { lastError: null, lastErrorAt: null, lastOkAt: null, fallbacks: 0, cooldownUntil: 0 }
const knownCollections = new Set()
let collectionsListedAt = 0

function getClient() {
  if (!client) client = createQdrantClient({ url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY })
  return client
}

/** Test hook: inject a client (or null to reset) and clear all module state. */
export function _setAnnClient(c) {
  client = c
  knownCollections.clear()
  occurredIndexEnsured.clear()
  collectionsListedAt = 0
  Object.assign(state, { lastError: null, lastErrorAt: null, lastOkAt: null, fallbacks: 0, cooldownUntil: 0 })
}

export function collectionName(model) {
  return `quoxbrain_${String(model).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80)}`
}

/** Deterministic qdrant point id (UUID-shaped) for a chunk id. */
export function pointId(chunkId) {
  const h = createHash('sha1').update(String(chunkId)).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

export function inCooldown() {
  return Date.now() < state.cooldownUntil
}

export function noteFailure(err, where = 'search') {
  state.lastError = `${where}: ${err.message}`
  state.lastErrorAt = new Date().toISOString()
  if (where === 'search') {
    state.fallbacks += 1
    state.cooldownUntil = Date.now() + COOLDOWN_MS
  }
  // Only a failed search moves the dense leg to the packed scan; a failed write
  // is retried by the sync and leaves searches on Qdrant (quox#1108 follow-up).
  if (where === 'search') console.error(`[Brain][ANN] qdrant ${where} FAILED, dense leg falling back to packed scan (cooldown ${COOLDOWN_MS / 1000}s): ${err.message}`)
  else console.error(`[Brain][ANN] qdrant ${where} FAILED, will retry on the next sync; searches stay on qdrant: ${err.message}`)
}

function noteOk() {
  state.lastOkAt = new Date().toISOString()
}

/** Value for /brain/status `dense_backend`. */
export function denseBackendStatus() {
  if (!annEnabled()) return { dense_backend: 'packed_scan' }
  const degraded = inCooldown()
  return {
    dense_backend: degraded ? 'packed_scan' : 'qdrant',
    dense_backend_detail: {
      configured: 'qdrant',
      degraded,
      fallbacks: state.fallbacks,
      last_error: state.lastError,
      last_error_at: state.lastErrorAt,
      last_ok_at: state.lastOkAt
    }
  }
}

async function listCollections(force = false) {
  if (!force && collectionsListedAt && Date.now() - collectionsListedAt < 60_000) return knownCollections
  const out = await getClient().request('GET', '/collections')
  knownCollections.clear()
  for (const c of out?.result?.collections || []) knownCollections.add(c.name)
  collectionsListedAt = Date.now()
  return knownCollections
}

// HNSW indexing threads per collection. Qdrant's 0 (auto) rebuilt the 217k-point
// dev index on ~9 of 24 cores each time a re-embed batch deleted points, taking
// the shared box to load 65 (2026-10-16). 2 keeps a rebuild in the background;
// QUOXBRAIN_QDRANT_INDEXING_THREADS=0 hands it back to Qdrant.
function indexingThreads() {
  const n = Number(process.env.QUOXBRAIN_QDRANT_INDEXING_THREADS)
  return process.env.QUOXBRAIN_QDRANT_INDEXING_THREADS !== undefined && process.env.QUOXBRAIN_QDRANT_INDEXING_THREADS !== '' && Number.isInteger(n) && n >= 0 ? n : 2
}

// Collections created before occurred_ts existed get its index once per process
// (Qdrant index PUT is idempotent), and existing collections get the indexing
// thread cap (changing it needs no rebuild). Best effort: a failure only means
// the date range runs unindexed or the cap waits for the next process, never a
// failed write.
const occurredIndexEnsured = new Set()
async function ensureOccurredIndex(name) {
  if (occurredIndexEnsured.has(name)) return
  occurredIndexEnsured.add(name)
  try {
    await getClient().request('PUT', `/collections/${name}/index`, { field_name: 'occurred_ts', field_schema: 'integer' })
  } catch (err) {
    console.warn(`[ann] occurred_ts index on ${name} not created: ${err.message}`)
  }
  const threads = indexingThreads()
  if (threads > 0) {
    try {
      await getClient().request('PATCH', `/collections/${name}`, { hnsw_config: { max_indexing_threads: threads } })
    } catch (err) {
      console.warn(`[ann] indexing thread cap on ${name} not applied: ${err.message}`)
    }
  }
}

async function ensureCollection(model, dim) {
  const name = collectionName(model)
  if (knownCollections.has(name)) { await ensureOccurredIndex(name); return name }
  await listCollections(true)
  if (knownCollections.has(name)) await ensureOccurredIndex(name)
  if (!knownCollections.has(name)) {
    const threads = indexingThreads()
    await getClient().request('PUT', `/collections/${name}`, { vectors: { size: dim, distance: 'Cosine' }, ...(threads > 0 ? { hnsw_config: { max_indexing_threads: threads } } : {}) })
    for (const key of ['chunk_id', ...PAYLOAD_KEYS]) {
      await getClient().request('PUT', `/collections/${name}/index`, { field_name: key, field_schema: 'keyword' })
    }
    await getClient().request('PUT', `/collections/${name}/index`, { field_name: 'occurred_ts', field_schema: 'integer' })
    occurredIndexEnsured.add(name)
    knownCollections.add(name)
  }
  return name
}

/**
 * Upserts rows { chunkId, model, vector:number[]|Float32Array, payload }
 * grouped by model. Throws AnnError on failure (callers decide retry policy).
 */
export async function upsertPoints(rows) {
  const byModel = new Map()
  for (const r of rows) {
    if (!byModel.has(r.model)) byModel.set(r.model, [])
    byModel.get(r.model).push(r)
  }
  for (const [model, group] of byModel) {
    const name = await ensureCollection(model, group[0].vector.length)
    for (let i = 0; i < group.length; i += UPSERT_SLICE) {
      if (i > 0) await yieldToLoop()
      const slice = group.slice(i, i + UPSERT_SLICE)
      await getClient().request('PUT', `/collections/${name}/points?wait=true`, {
        points: slice.map((r) => ({ id: pointId(r.chunkId), vector: Array.from(r.vector), payload: { chunk_id: r.chunkId, ...r.payload } }))
      })
    }
    // A chunk re-embedded under another model leaves a stale point in the
    // old model's collection; ids are deterministic so drop it everywhere else.
    const others = [...knownCollections].filter((c) => c.startsWith('quoxbrain_') && c !== name)
    for (const other of others) {
      await getClient().request('POST', `/collections/${other}/points/delete?wait=true`, { points: group.map((r) => pointId(r.chunkId)) })
    }
  }
  noteOk()
}

/** Deletes chunk points from every quoxbrain collection. Throws on failure. */
export async function deleteChunks(chunkIds) {
  if (!chunkIds || chunkIds.length === 0) return
  const cols = [...(await listCollections())].filter((c) => c.startsWith('quoxbrain_'))
  for (const name of cols) {
    await getClient().request('POST', `/collections/${name}/points/delete?wait=true`, { points: chunkIds.map(pointId) })
  }
  noteOk()
}

const OUTBOX_DRAIN_BATCH = 200

/**
 * Durable delete (astra2 087). With a db handle the ids are written to
 * ann_delete_outbox BEFORE the qdrant call and removed only once it succeeds,
 * so an outage leaves a retry record instead of an orphaned vector. Without a
 * db handle it is the old fire-and-forget. Failures are loud, never fatal.
 * Returns the in-flight promise (callers may ignore it).
 */
export function deleteChunksBestEffort(chunkIds, db = null) {
  if (!annEnabled() || !chunkIds || chunkIds.length === 0) return Promise.resolve()
  let queued = false
  if (db) {
    try {
      const ts = new Date().toISOString()
      const ins = db.prepare('INSERT OR IGNORE INTO ann_delete_outbox (chunk_id, queued_at) VALUES (?, ?)')
      db.transaction((ids) => { for (const id of ids) ins.run(id, ts) })(chunkIds)
      queued = true
    } catch (err) {
      console.error(`[Brain][ANN] could not queue durable delete for ${chunkIds.length} chunk(s): ${err.message}`)
    }
  }
  return deleteChunks(chunkIds).then(() => {
    if (queued) clearOutbox(db, chunkIds)
  }).catch((err) => {
    noteFailure(err, 'delete')
    if (queued) markOutboxAttempt(db, chunkIds, err.message)
  })
}

function clearOutbox(db, ids) {
  try {
    const del = db.prepare('DELETE FROM ann_delete_outbox WHERE chunk_id = ?')
    db.transaction((xs) => { for (const id of xs) del.run(id) })(ids)
  } catch (err) { console.error(`[Brain][ANN] outbox clear failed: ${err.message}`) }
}

function markOutboxAttempt(db, ids, message) {
  try {
    const upd = db.prepare('UPDATE ann_delete_outbox SET attempts = attempts + 1, last_error = ? WHERE chunk_id = ?')
    db.transaction((xs) => { for (const id of xs) upd.run(String(message).slice(0, 300), id) })(ids)
  } catch (err) { console.error(`[Brain][ANN] outbox attempt mark failed: ${err.message}`) }
}

/**
 * Retries queued deletes. Returns { drained, pending, error }. With a backfill
 * reader (lib/backfillReader.js) the outbox reads run off the main thread (the
 * outbox has no queued_at index and a mass delete can queue many rows); a
 * failed read rejects and the caller counts it.
 */
export async function drainDeleteOutbox(db, { batch = OUTBOX_DRAIN_BATCH, reader = null } = {}) {
  const out = { drained: 0, pending: 0, error: null }
  if (!annEnabled()) return out
  let queuedIds, liveIds
  if (reader) {
    ({ queuedIds, live: liveIds } = await reader.read('outboxBatch', { batch }))
  } else {
    queuedIds = db.prepare('SELECT chunk_id FROM ann_delete_outbox ORDER BY queued_at LIMIT ?').all(batch).map((r) => r.chunk_id)
    liveIds = []
    for (let i = 0; i < queuedIds.length; i += 500) {
      const part = queuedIds.slice(i, i + 500)
      for (const r of db.prepare(`SELECT id FROM note_chunks WHERE id IN (${part.map(() => '?').join(',')})`).all(...part)) liveIds.push(r.id)
    }
  }
  if (queuedIds.length === 0) return out
  const pendingCount = async () => (reader ? reader.read('outboxPending', {}) : db.prepare('SELECT COUNT(*) AS c FROM ann_delete_outbox').get().c)
  // Chunk ids are deterministic (note + heading + ordinal): an edit deletes and
  // re-creates the same id. If the chunk exists again, its point is wanted and
  // the re-embed upsert overwrites the stale vector, so just drop the queue row.
  const live = new Set(liveIds)
  if (live.size > 0) clearOutbox(db, [...live])
  const ids = queuedIds.filter((id) => !live.has(id))
  if (ids.length === 0) { out.pending = await pendingCount(); return out }
  try {
    await deleteChunks(ids)
    clearOutbox(db, ids)
    out.drained = ids.length
  } catch (err) {
    noteFailure(err, 'delete')
    markOutboxAttempt(db, ids, err.message)
    out.error = err.message
  }
  out.pending = await pendingCount()
  return out
}

/** Whether qdrant has a collection for this model (throws AnnError if qdrant fails). */
export async function hasCollection(model) {
  return (await listCollections()).has(collectionName(model))
}

function matchAny(key, values) {
  return { key, match: { any: values } }
}

/** Builds the qdrant filter: the scopeClause visibility union plus facets. */
export function buildFilter({ orgId, userId = null, scope = null, vaultIds, kinds, sourceTypes, scopes, excludeKinds, excludeVaultIds, since, until } = {}) {
  const visibility = [
    { must: [{ key: 'scope', match: { value: 'org' } }, { key: 'org_id', match: { value: orgId } }] },
    { key: 'scope', match: { value: 'shared' } }
  ]
  if (userId) visibility.push({ must: [{ key: 'scope', match: { value: 'user' } }, { key: 'owner_user_id', match: { value: userId } }] })
  const must = [{ should: visibility }]
  if (scope) must.push({ key: 'scope', match: { value: scope } })
  if (Array.isArray(vaultIds) && vaultIds.length) must.push(matchAny('vault_id', vaultIds))
  if (Array.isArray(kinds) && kinds.length) must.push(matchAny('kind', kinds))
  if (Array.isArray(sourceTypes) && sourceTypes.length) must.push(matchAny('source_type', sourceTypes))
  if (Array.isArray(scopes) && scopes.length) must.push(matchAny('scope', scopes))
  // Date facet: range on occurred_ts (epoch seconds of COALESCE(occurred_at, updated_at)).
  // Points written before this payload existed have no occurred_ts, so they
  // are admitted by is_empty and judged by the SQL post-filter in the caller
  // (which is why search() also widens its limit when a date facet is set).
  const sinceTs = since ? Date.parse(since) / 1000 : NaN
  const untilTs = until ? Date.parse(until) / 1000 : NaN
  if (Number.isFinite(sinceTs) || Number.isFinite(untilTs)) {
    const range = {}
    if (Number.isFinite(sinceTs)) range.gte = sinceTs
    if (Number.isFinite(untilTs)) range.lte = untilTs
    must.push({ should: [{ key: 'occurred_ts', range }, { is_empty: { key: 'occurred_ts' } }] })
  }
  const filter = { must }
  const mustNot = []
  if (Array.isArray(excludeVaultIds) && excludeVaultIds.length) mustNot.push(matchAny('vault_id', excludeVaultIds))
  if (Array.isArray(excludeKinds) && excludeKinds.length) mustNot.push(matchAny('kind', excludeKinds))
  if (mustNot.length) filter.must_not = mustNot
  return filter
}

/**
 * ANN search. Returns [{chunkId, score}] ranked desc (cosine). A model with no
 * collection yields []. Throws AnnError when qdrant fails.
 */
export async function search({ model, vector, limit = 30, ...filterOpts }) {
  // Widen for date facets: legacy points without occurred_ts pass the filter and
  // may be dropped by the caller's post-filter, so ask for more candidates.
  if (filterOpts.since || filterOpts.until) limit = Math.min(limit * 2, 400)
  const name = collectionName(model)
  const cols = await listCollections()
  if (!cols.has(name)) { noteOk(); return [] }
  const out = await getClient().request('POST', `/collections/${name}/points/search`, {
    vector: Array.from(vector),
    limit,
    filter: buildFilter(filterOpts),
    with_payload: ['chunk_id'],
    params: { hnsw_ef: Math.max(128, limit * 2) }
  })
  noteOk()
  return (out?.result || []).map((p) => ({ chunkId: p.payload?.chunk_id, score: p.score })).filter((p) => p.chunkId)
}

export const ROW_SQL = `
  SELECT ce.rowid AS rid, ce.chunk_id AS chunkId, ce.model AS model, ce.vector AS vector,
         nc.org_id AS org_id, nc.scope AS scope, nc.owner_user_id AS owner_user_id, nc.vault_id AS vault_id,
         n.kind AS kind, n.source_type AS source_type,
         CAST(strftime('%s', COALESCE(n.occurred_at, n.updated_at)) AS INTEGER) AS occurred_ts
  FROM chunk_embeddings ce
  JOIN note_chunks nc ON nc.id = ce.chunk_id
  JOIN notes n ON n.id = nc.note_id`

function toPoint(r) {
  const buf = r.vector
  const vector = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
  const payload = {}
  for (const k of PAYLOAD_KEYS) payload[k] = r[k] ?? ''
  if (Number.isFinite(r.occurred_ts)) payload.occurred_ts = r.occurred_ts
  return { chunkId: r.chunkId, model: r.model, vector, payload }
}

/**
 * Live write hook: syncs just-written chunk_embeddings rows. Never throws; a
 * failure rewinds the backfill cursor so the job re-syncs these rows.
 */
export async function syncChunks(db, chunkIds, { reader = null } = {}) {
  if (!annEnabled() || !chunkIds || chunkIds.length === 0) return { synced: 0, failed: 0 }
  try {
    // QORTEX-VNEXT 2026-12-06: the embedding backfill passes its reader, so the
    // vector and note reads of a 200-row batch run off the main thread.
    const ph = chunkIds.map(() => '?').join(',')
    const rows = reader
      ? await reader.read('annRows', { chunkIds })
      : db.prepare(`${ROW_SQL} WHERE ce.chunk_id IN (${ph}) AND ce.vector IS NOT NULL`).all(...chunkIds)
    if (rows.length > 0) await upsertPoints(rows.map(toPoint))
    return { synced: rows.length, failed: 0 }
  } catch (err) {
    noteFailure(err, 'upsert')
    try {
      const ph = chunkIds.map(() => '?').join(',')
      const min = db.prepare(`SELECT MIN(rowid) AS m FROM chunk_embeddings WHERE chunk_id IN (${ph})`).get(...chunkIds)?.m
      if (min) db.prepare('UPDATE ann_sync_state SET last_rowid = MIN(last_rowid, ?) WHERE id = 1').run(min - 1)
    } catch (e2) {
      console.error(`[Brain][ANN] could not rewind backfill cursor after failed upsert: ${e2.message}`)
    }
    return { synced: 0, failed: chunkIds.length }
  }
}

/**
 * One backfill tick: syncs chunk_embeddings past the durable cursor in
 * batches, yielding between batches. Resumable (cursor persisted per batch).
 * Failure accounting is distinct from emptiness:
 *   - synced: rows written to qdrant
 *   - failed: rows in batches that failed this tick (cursor NOT advanced for
 *     network/server errors, so they are retried next tick)
 *   - retired: rows qdrant permanently rejected (4xx, e.g. dim mismatch),
 *     recorded in ann_sync_retired and skipped forever
 *   - done: no rows left past the cursor
 */
//
// QORTEX-VNEXT 2026-12-06 (live: 'event loop blocked ~208990ms; jobs:
// ann-backfill'): the outbox and batch reads run on a backfill read worker
// (lib/backfillReader.js, own read-only connection), the main thread keeps only
// the small cursor/retire writes. A failed or timed-out read is a failure
// (error set, cursor not advanced, done=false), never an empty result, so the
// scheduler backs off.
export async function backfillTick(db, { batchSize = 500, maxBatches = 20, yieldFn = () => new Promise((r) => setImmediate(r)), reader: givenReader = null } = {}) {
  const reader = givenReader || openBackfillReader({ db, label: 'ann-backfill' })
  try {
    return await backfillTickWith(db, reader, { batchSize, maxBatches, yieldFn })
  } catch (err) {
    noteFailure(err, 'backfill')
    return { synced: 0, failed: 0, retired: 0, done: false, error: `backfill read failed: ${err.message}` }
  } finally {
    if (!givenReader) reader.close()
  }
}

async function backfillTickWith(db, reader, { batchSize, maxBatches, yieldFn }) {
  const out = { synced: 0, failed: 0, retired: 0, done: false, error: null }
  // Apply queued vector deletes first (087); a failure here is reported but
  // does not block syncing new rows.
  const drained = await drainDeleteOutbox(db, { reader })
  if (drained.error) out.error = drained.error
  const upd = db.prepare('UPDATE ann_sync_state SET last_rowid = ?, synced = synced + ?, failed = failed + ?, updated_at = ? WHERE id = 1')
  const retire = db.prepare('INSERT OR REPLACE INTO ann_sync_retired (chunk_id, error, retired_at) VALUES (?, ?, ?)')
  for (let b = 0; b < maxBatches; b++) {
    const cursor = db.prepare('SELECT last_rowid FROM ann_sync_state WHERE id = 1').get().last_rowid
    let rows
    try {
      rows = await reader.read('annBatch', { cursor, batchSize })
    } catch (err) {
      out.error = `backfill read failed: ${err.message}`
      noteFailure(err, 'backfill')
      return out
    }
    if (rows.length === 0) {
      // Rows with NULL vectors (retired sentinels) sit past the cursor forever
      // otherwise; nothing to sync means done.
      out.done = true
      return out
    }
    const maxRid = rows[rows.length - 1].rid
    try {
      await upsertPoints(rows.map(toPoint))
      upd.run(maxRid, rows.length, 0, new Date().toISOString())
      out.synced += rows.length
    } catch (err) {
      if (err.network) {
        out.failed += rows.length
        out.error = err.message
        noteFailure(err, 'backfill')
        return out
      }
      // Permanent rejection of the batch: isolate per row, retire bad rows.
      let okRows = 0
      for (const r of rows) {
        try {
          await upsertPoints([toPoint(r)])
          okRows++
        } catch (e2) {
          if (e2.network) { out.failed += rows.length - okRows; out.error = e2.message; noteFailure(e2, 'backfill'); return out }
          retire.run(r.chunkId, e2.message.slice(0, 300), new Date().toISOString())
          out.retired++
        }
      }
      upd.run(maxRid, okRows, out.retired, new Date().toISOString())
      out.synced += okRows
    }
    await yieldFn()
  }
  return out
}

export function backfillProgress(db) {
  const s = db.prepare('SELECT last_rowid, synced, failed, updated_at FROM ann_sync_state WHERE id = 1').get()
  const total = db.prepare('SELECT COUNT(*) AS c FROM chunk_embeddings WHERE vector IS NOT NULL').get().c
  const retired = db.prepare('SELECT COUNT(*) AS c FROM ann_sync_retired').get().c
  return { ...s, total_embeddings: total, retired }
}

/**
 * BRAIN2-W7 C 088: how many SQLite embeddings the ANN backfill cursor has not
 * yet pushed to the vector index. 0 when ANN is off (nothing to be incomplete).
 */
// Rows past the sync cursor, for /brain/status. Counted through the small
// covering (org_id, model) index: through the table it read every ~3KB vector
// row, 1.2-1.6s of synchronous SQLite per status call with 123k pending on the
// dev brain (2026-10-16), stalling every /brain/context call behind it. A row
// with no vector is counted until the cursor passes it (6 of 287k on dev).
// Cached 30s; status polls every ~40s and the figure moves per backfill tick.
const PENDING_TTL_MS = 30_000
let pendingCache = { db: null, at: 0, value: 0 }
export function _resetAnnSyncPendingCache() { pendingCache = { db: null, at: 0, value: 0 } }
export function annSyncPending(db, { now = Date.now() } = {}) {
  if (!annEnabled()) return 0
  if (pendingCache.db === db && now - pendingCache.at < PENDING_TTL_MS) return pendingCache.value
  const s = db.prepare('SELECT last_rowid FROM ann_sync_state WHERE id = 1').get()
  const cursor = s?.last_rowid ?? 0
  let value
  try {
    value = db.prepare('SELECT COUNT(*) AS c FROM chunk_embeddings INDEXED BY idx_chunk_embeddings_org_model WHERE rowid > ?').get(cursor).c
  } catch {
    value = db.prepare('SELECT COUNT(*) AS c FROM chunk_embeddings WHERE vector IS NOT NULL AND rowid > ?').get(cursor).c
  }
  pendingCache = { db, at: now, value }
  return value
}
