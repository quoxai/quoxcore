// noteEdges.js: QORTEX-VNEXT P2 step 2, inferred `similar` edges.
//
// Pure computation over a better-sqlite3 handle, so it runs the same in the
// worker thread (lib/noteEdgesWorker.js, the production path, never the main
// thread) and in tests. Nothing here talks to qdrant or a provider: vectors
// come from the chunk_embeddings blobs already in SQLite (zero spend, works
// with ANN off).
//
// For one layout key (`org:<orgId>`: the org's own notes with scope 'org'
// plus every scope 'shared' note, knowledge layer only, personal notes never
// selected) the job:
//   1. picks ONE embedding space (the model+dim with the most vectors among
//      those notes); vectors from other spaces are never mixed in, and notes
//      without a vector in that space are reported as pendingEmbedding;
//   2. builds a centroid per note (mean of its unit chunk vectors, then
//      normalised);
//   3. brute-force cosine kNN, k = 15, and stores each note's top 8 at or
//      above the org floor as `similar`, symmetric pairs once (src < dst).
//      The full k = 15 list (floor not applied) is kept per note in
//      note_edge_knn.neighbors (migration 037) for the layout job, which
//      reuses it and never recomputes kNN; an incremental run also enters a
//      new note into an existing note's list when it beats that list's worst;
//   4. full build when asked, when the space or floor changed, or when more
//      than a quarter of the notes changed since the last full build;
//      otherwise incremental on ingest_seq: only new or changed notes are
//      queried, and an existing note gains an edge to a new note when that
//      note beats its stored 8th-neighbour score.
// Writes go in transactions of at most 500 rows with a yield between them;
// SQLITE_BUSY is retried a few times, counted, and surfaced (never silent).

import { decodeVectorBlob } from './denseLoader.js'

export const SIMILAR_K = 15
export const SIMILAR_KEEP = 8
export const EDGE_WRITE_BATCH = 500
export const FULL_REBUILD_DIRTY_SHARE = 0.25
export const SIMILAR_METHOD = 'centroid-cosine-knn'

export function orgScopeKey(orgId) {
  return `org:${orgId}`
}

// The org layout key's notes: org notes of THIS org + shared notes, knowledge
// layer. Personal (scope 'user') notes are never selected (design 7.1).
const CANDIDATES = `notes n JOIN vaults v ON v.id = n.vault_id
  WHERE ((n.scope = 'org' AND n.org_id = ?) OR n.scope = 'shared') AND COALESCE(v.layer, 'knowledge') = 'knowledge'`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const yieldTurn = () => new Promise((r) => setImmediate(r))

function isBusy(err) {
  return Boolean(err) && (String(err.code || '').startsWith('SQLITE_BUSY') || /database is locked/i.test(String(err.message || '')))
}

/** Runs fn in one transaction, retrying SQLITE_BUSY up to ctx.busyRetries
 * times. Every busy hit is counted on ctx.busy; the final failure carries
 * the count on err.busy so the caller's failure accounting sees it. */
async function writeTx(db, fn, ctx) {
  for (let attempt = 0; ; attempt++) {
    try {
      db.transaction(fn)()
      return
    } catch (err) {
      if (!isBusy(err)) { err.busy = ctx.busy; throw err }
      ctx.busy++
      if (attempt >= ctx.busyRetries) {
        const e = new Error(`SQLITE_BUSY: database stayed locked after ${attempt + 1} attempts`)
        e.code = 'SQLITE_BUSY'
        e.busy = ctx.busy
        throw e
      }
      await sleep(ctx.busyWaitMs * (attempt + 1))
    }
  }
}

async function writeBatched(db, rows, writeOne, ctx) {
  for (let i = 0; i < rows.length; i += ctx.batchSize) {
    const slice = rows.slice(i, i + ctx.batchSize)
    await writeTx(db, () => { for (const r of slice) writeOne(r) }, ctx)
    await yieldTurn()
  }
}

/** Deletes rows matched by `selectRowids` (a SELECT rowid ... LIMIT ?) in
 * batches, so a big delete never holds the write lock for long. */
async function deleteBatched(db, table, whereSql, params, ctx) {
  let total = 0
  const sel = db.prepare(`SELECT rowid AS r FROM ${table} WHERE ${whereSql} LIMIT ?`)
  const del = db.prepare(`DELETE FROM ${table} WHERE rowid = ?`)
  for (;;) {
    const ids = sel.all(...params, ctx.batchSize).map((x) => x.r)
    if (ids.length === 0) return total
    await writeTx(db, () => { for (const id of ids) del.run(id) }, ctx)
    total += ids.length
    await yieldTurn()
  }
}

/** Keeps the best `k` (score, index) pairs for a row, sorted descending. */
function makeTopK(n, k) {
  const scores = new Float32Array(n * k).fill(-Infinity)
  const idx = new Int32Array(n * k).fill(-1)
  const insert = (row, j, s) => {
    const base = row * k
    if (!(s > scores[base + k - 1])) return
    let p = k - 1
    while (p > 0 && scores[base + p - 1] < s) {
      scores[base + p] = scores[base + p - 1]
      idx[base + p] = idx[base + p - 1]
      p--
    }
    scores[base + p] = s
    idx[base + p] = j
  }
  return { scores, idx, insert }
}

function dot(mat, a, b, dim) {
  let s = 0
  const oa = a * dim
  const ob = b * dim
  for (let d = 0; d < dim; d++) s += mat[oa + d] * mat[ob + d]
  return s
}

/** Centroids for the notes in `wanted` (or every note when null), from the
 * chosen embedding space. Returns { ids, seqs, mat, bad } where `bad` maps a
 * note id to the reason its vectors could not be used. */
function loadCentroids(db, orgId, model, dim, seqById) {
  const rows = db.prepare(`SELECT nc.note_id AS noteId, ce.vector AS vector
    FROM ${CANDIDATES.replace('WHERE', 'JOIN note_chunks nc ON nc.note_id = n.id JOIN chunk_embeddings ce ON ce.chunk_id = nc.id WHERE')}
      AND ce.model = ? AND ce.dim = ? AND ce.vector IS NOT NULL
    ORDER BY nc.note_id`).iterate(orgId, model, dim)
  const ids = []
  const sums = []
  const bad = new Map()
  let cur = null
  let sum = null
  let count = 0
  const flush = () => {
    if (cur === null || bad.has(cur)) return
    let norm = 0
    for (let d = 0; d < dim; d++) norm += sum[d] * sum[d]
    if (!(norm > 0) || count === 0) { bad.set(cur, 'zero centroid'); return }
    const inv = 1 / Math.sqrt(norm)
    const c = new Float32Array(dim)
    for (let d = 0; d < dim; d++) c[d] = sum[d] * inv
    ids.push(cur)
    sums.push(c)
  }
  for (const r of rows) {
    if (r.noteId !== cur) {
      flush()
      cur = r.noteId
      sum = new Float64Array(dim)
      count = 0
    }
    if (bad.has(cur)) continue
    const buf = r.vector
    if (!buf || buf.byteLength !== dim * 4) { bad.set(cur, `vector is ${buf ? buf.byteLength : 0} bytes, expected ${dim * 4}`); continue }
    const v = decodeVectorBlob(buf)
    let norm = 0
    for (let d = 0; d < dim; d++) {
      const x = v[d]
      if (!Number.isFinite(x)) { norm = NaN; break }
      norm += x * x
    }
    if (!(norm > 0)) { bad.set(cur, Number.isNaN(norm) ? 'non-finite vector' : 'zero vector'); continue }
    const inv = 1 / Math.sqrt(norm)
    for (let d = 0; d < dim; d++) sum[d] += v[d] * inv
    count++
  }
  flush()
  const mat = new Float32Array(ids.length * dim)
  sums.forEach((c, i) => mat.set(c, i * dim))
  const seqs = ids.map((id) => seqById.get(id) ?? null)
  return { ids, seqs, mat, bad }
}

/**
 * Computes (or incrementally updates) the `similar` edges of one org layout
 * key. Async only for yields between write batches.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {object} o
 * @param {string} o.orgId
 * @param {number} o.floor - minimum cosine for a stored edge
 * @param {boolean} [o.full] - force a full rebuild
 * @returns {Promise<object>} stats; status is 'ok' | 'idle' | 'no_embeddings' | 'no_notes'
 */
export async function computeSimilarEdges(db, {
  orgId, floor, full = false, k = SIMILAR_K, keep = SIMILAR_KEEP,
  batchSize = EDGE_WRITE_BATCH, busyRetries = 3, busyWaitMs = 200, now = () => new Date().toISOString()
} = {}) {
  if (!orgId) throw new Error('computeSimilarEdges: orgId required')
  if (!Number.isFinite(floor)) throw new Error('computeSimilarEdges: floor must be a number')
  const t0 = Date.now()
  const scopeKey = orgScopeKey(orgId)
  const ctx = { busy: 0, busyRetries, busyWaitMs, batchSize: Math.max(1, Math.min(batchSize, EDGE_WRITE_BATCH)) }
  const stats = {
    status: 'ok', mode: 'incremental', scopeKey, model: null, dim: null, floor, k, keep,
    candidates: 0, embedded: 0, pendingEmbedding: 0, dirty: 0, processed: 0, retiredNotes: 0,
    edgesWritten: 0, edgesDeleted: 0, busy: 0, ms: 0
  }
  const done = () => { stats.busy = ctx.busy; stats.ms = Date.now() - t0; return stats }

  const cand = db.prepare(`SELECT n.id, n.ingest_seq AS seq FROM ${CANDIDATES}`).all(orgId)
  stats.candidates = cand.length
  if (cand.length === 0) { stats.status = 'no_notes'; return done() }
  const seqById = new Map(cand.map((r) => [r.id, r.seq]))

  const space = db.prepare(`SELECT ce.model AS model, ce.dim AS dim, COUNT(*) AS c
    FROM ${CANDIDATES.replace('WHERE', 'JOIN note_chunks nc ON nc.note_id = n.id JOIN chunk_embeddings ce ON ce.chunk_id = nc.id WHERE')}
      AND ce.vector IS NOT NULL
    GROUP BY ce.model, ce.dim ORDER BY c DESC, ce.model ASC LIMIT 1`).get(orgId)
  if (!space) { stats.status = 'no_embeddings'; stats.pendingEmbedding = cand.length; return done() }
  stats.model = space.model
  stats.dim = space.dim

  const embeddedIds = new Set(db.prepare(`SELECT DISTINCT nc.note_id AS id
    FROM ${CANDIDATES.replace('WHERE', 'JOIN note_chunks nc ON nc.note_id = n.id JOIN chunk_embeddings ce ON ce.chunk_id = nc.id WHERE')}
      AND ce.model = ? AND ce.dim = ? AND ce.vector IS NOT NULL`).all(orgId, space.model, space.dim).map((r) => r.id))
  stats.pendingEmbedding = cand.length - embeddedIds.size
  // Known before any early return, so an idle run (nothing dirty) still reports it (`brain edges status` showed 0).
  stats.embedded = embeddedIds.size

  const knnRows = db.prepare('SELECT note_id, ingest_seq, kth_score, status, neighbors FROM note_edge_knn WHERE scope_key = ?').all(scopeKey)
  const knn = new Map(knnRows.map((r) => [r.note_id, r]))
  const isDirty = (id) => { const r = knn.get(id); return !r || r.ingest_seq !== seqById.get(id) }
  const dirtyEmbedded = [...embeddedIds].filter(isDirty)
  stats.dirty = dirtyEmbedded.length

  const state = db.prepare('SELECT * FROM note_edge_state WHERE scope_key = ?').get(scopeKey)
  // A usable row without a stored neighbour list predates migration 037: the
  // layout needs every list, so rebuild once in full.
  const missingNeighbors = knnRows.some((r) => r.status === 'ok' && r.neighbors === null)
  const needFull = full || missingNeighbors || !state || !state.last_full_at || state.model !== space.model || state.dim !== space.dim ||
    state.floor === null || Math.abs(state.floor - floor) > 1e-9 || Boolean(state.rebuild_requested_at) ||
    (state.dirty_since_full + dirtyEmbedded.length) > FULL_REBUILD_DIRTY_SHARE * embeddedIds.size
  stats.mode = needFull ? 'full' : 'incremental'
  if (!needFull && dirtyEmbedded.length === 0) { stats.status = 'idle'; return done() }

  const { ids, seqs, mat, bad } = loadCentroids(db, orgId, space.model, space.dim, seqById)
  const dim = space.dim
  const n = ids.length
  stats.embedded = n
  const stamp = now()
  const pairs = new Map() // "a|b" (a < b) -> score
  const addPair = (a, b, s) => {
    const [x, y] = a < b ? [a, b] : [b, a]
    const key = `${x}|${y}`
    const prev = pairs.get(key)
    if (prev === undefined || s > prev) pairs.set(key, s)
  }
  const knnOut = [] // { id, seq, kth, status, reason, neighbors }
  const listOf = (top, r) => {
    const out = []
    for (let q = 0; q < k; q++) {
      const j = top.idx[r * k + q]
      if (j < 0) break
      out.push([ids[j], Math.round(top.scores[r * k + q] * 1e6) / 1e6])
    }
    return JSON.stringify(out)
  }
  const neighborUpdates = [] // [noteId, neighbors JSON] for unchanged notes whose list changed

  if (needFull) {
    const top = makeTopK(n, k)
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const s = dot(mat, i, j, dim)
        top.insert(i, j, s)
        top.insert(j, i, s)
      }
    }
    for (let i = 0; i < n; i++) {
      for (let r = 0; r < Math.min(keep, k); r++) {
        const j = top.idx[i * k + r]
        const s = top.scores[i * k + r]
        if (j < 0 || !(s >= floor)) continue
        addPair(ids[i], ids[j], s)
      }
      const kth = keep <= k && top.idx[i * k + keep - 1] >= 0 ? top.scores[i * k + keep - 1] : -1
      knnOut.push({ id: ids[i], seq: seqs[i], kth, status: 'ok', reason: null, neighbors: listOf(top, i) })
    }
    stats.processed = n
  } else {
    const pos = new Map(ids.map((id, i) => [id, i]))
    const dirtyIdx = dirtyEmbedded.map((id) => pos.get(id)).filter((i) => i !== undefined)
    const dirtySet = new Set(dirtyIdx)
    const top = makeTopK(dirtyIdx.length, k)
    // Neighbour lists of unchanged notes: a changed note's old entry is
    // stale (dropped), and a changed note enters the list when it beats the
    // list's worst entry (or the list is short).
    const touchedIds = new Set(dirtyEmbedded.concat([...bad.keys()].filter(isDirty)))
    const lists = new Map() // index j -> { list, worst, changed }
    const listFor = (j) => {
      let e = lists.get(j)
      if (e) return e
      const row = knn.get(ids[j])
      let list = []
      try { list = row && row.neighbors ? JSON.parse(row.neighbors) : [] } catch { list = [] }
      const kept = list.filter(([id]) => !touchedIds.has(id))
      e = { list: kept, changed: kept.length !== list.length }
      e.worst = e.list.length >= k ? e.list[e.list.length - 1][1] : -Infinity
      lists.set(j, e)
      return e
    }
    dirtyIdx.forEach((i, r) => {
      for (let j = 0; j < n; j++) {
        if (j === i) continue
        const s = dot(mat, i, j, dim)
        top.insert(r, j, s)
        if (!dirtySet.has(j)) {
          if (s >= floor) {
            const row = knn.get(ids[j])
            if (row && row.status === 'ok' && s > row.kth_score) addPair(ids[i], ids[j], s)
          }
          const e = listFor(j)
          if (s > e.worst) {
            e.list.push([ids[i], Math.round(s * 1e6) / 1e6])
            e.list.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
            if (e.list.length > k) e.list.length = k
            e.worst = e.list.length >= k ? e.list[e.list.length - 1][1] : -Infinity
            e.changed = true
          }
        }
      }
      for (let q = 0; q < Math.min(keep, k); q++) {
        const j = top.idx[r * k + q]
        const s = top.scores[r * k + q]
        if (j < 0 || !(s >= floor)) continue
        addPair(ids[i], ids[j], s)
      }
      const kth = keep <= k && top.idx[r * k + keep - 1] >= 0 ? top.scores[r * k + keep - 1] : -1
      knnOut.push({ id: ids[i], seq: seqs[i], kth, status: 'ok', reason: null, neighbors: listOf(top, r) })
    })
    // Lists that held a changed note but were never visited above (that
    // note no longer has a usable vector) still drop its stale entry.
    if (touchedIds.size > 0) {
      for (let j = 0; j < n; j++) {
        if (dirtySet.has(j) || lists.has(j)) continue
        const row = knn.get(ids[j])
        if (row && row.neighbors && [...touchedIds].some((id) => row.neighbors.includes(`"${id}"`))) listFor(j)
      }
    }
    for (const [j, e] of lists) if (e.changed) neighborUpdates.push([ids[j], JSON.stringify(e.list)])
    stats.processed = dirtyIdx.length
  }

  // Notes whose vectors cannot be used are retired at their current
  // ingest_seq: not retried until the note changes.
  for (const [id, reason] of bad) {
    if (!needFull && !isDirty(id)) continue
    knnOut.push({ id, seq: seqById.get(id) ?? null, kth: null, status: 'retired', reason, neighbors: null })
  }
  stats.retiredNotes = [...bad.keys()].length

  // --- writes ---------------------------------------------------------------
  if (!needFull) {
    // A changed note's old edges are stale; its new ones are written below.
    const touched = dirtyEmbedded.concat([...bad.keys()].filter(isDirty))
    for (let i = 0; i < touched.length; i += ctx.batchSize) {
      const slice = touched.slice(i, i + ctx.batchSize)
      const ph = slice.map(() => '?').join(',')
      let removed = 0
      await writeTx(db, () => {
        removed = db.prepare(`DELETE FROM note_edges WHERE scope_key = ? AND type = 'similar' AND (src_note_id IN (${ph}) OR dst_note_id IN (${ph}))`)
          .run(scopeKey, ...slice, ...slice).changes
      }, ctx)
      stats.edgesDeleted += removed
      await yieldTurn()
    }
  }

  const upsertEdge = db.prepare(`INSERT INTO note_edges (scope_key, org_id, src_note_id, dst_note_id, type, score, method, computed_at)
    VALUES (?, ?, ?, ?, 'similar', ?, ?, ?)
    ON CONFLICT(scope_key, src_note_id, dst_note_id, type) DO UPDATE SET score = excluded.score, method = excluded.method, computed_at = excluded.computed_at`)
  const method = `${SIMILAR_METHOD}:${space.model}`
  const edgeRows = [...pairs].map(([key, s]) => { const [a, b] = key.split('|'); return [a, b, s] })
  await writeBatched(db, edgeRows, ([a, b, s]) => upsertEdge.run(scopeKey, orgId, a, b, s, method, stamp), ctx)
  stats.edgesWritten = edgeRows.length

  const upsertKnn = db.prepare(`INSERT INTO note_edge_knn (scope_key, note_id, ingest_seq, kth_score, status, reason, computed_at, neighbors)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_key, note_id) DO UPDATE SET ingest_seq = excluded.ingest_seq, kth_score = excluded.kth_score,
      status = excluded.status, reason = excluded.reason, computed_at = excluded.computed_at, neighbors = excluded.neighbors`)
  await writeBatched(db, knnOut, (r) => upsertKnn.run(scopeKey, r.id, r.seq, r.kth, r.status, r.reason, stamp, r.neighbors), ctx)
  const setNeighbors = db.prepare('UPDATE note_edge_knn SET neighbors = ? WHERE scope_key = ? AND note_id = ?')
  await writeBatched(db, neighborUpdates, ([id, json]) => setNeighbors.run(json, scopeKey, id), ctx)
  stats.neighborListsUpdated = neighborUpdates.length

  if (needFull) {
    // Edges and per-note rows the full build did not rewrite are stale
    // (a note left the set, a pair fell out of every top 8).
    stats.edgesDeleted += await deleteBatched(db, 'note_edges', "scope_key = ? AND type = 'similar' AND computed_at <> ?", [scopeKey, stamp], ctx)
    await deleteBatched(db, 'note_edge_knn', 'scope_key = ? AND computed_at <> ?', [scopeKey, stamp], ctx)
  }

  await writeTx(db, () => {
    db.prepare(`INSERT INTO note_edge_state (scope_key, org_id, model, dim, floor, last_full_at, dirty_since_full, rebuild_requested_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(scope_key) DO UPDATE SET model = excluded.model, dim = excluded.dim, floor = excluded.floor,
        last_full_at = COALESCE(excluded.last_full_at, note_edge_state.last_full_at),
        dirty_since_full = CASE WHEN excluded.last_full_at IS NOT NULL THEN 0 ELSE note_edge_state.dirty_since_full + excluded.dirty_since_full END,
        rebuild_requested_at = CASE WHEN excluded.last_full_at IS NOT NULL THEN NULL ELSE note_edge_state.rebuild_requested_at END`)
      .run(scopeKey, orgId, space.model, space.dim, floor, needFull ? stamp : null, needFull ? 0 : stats.processed)
  }, ctx)

  return done()
}
