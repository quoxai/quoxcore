// backfillReads.js: the heavy READS of the ANN backfill and the embedding backfill, as one executor shared by the
// backfill read worker (lib/backfillReadWorker.js, its own read-only connection) and the in-process fallback used
// only for a database that is not file-backed. Read-only: nothing here may write.
//
// QORTEX-VNEXT 2026-12-06: these statements ran on quoxbrain's main thread and held the event loop for minutes on a
// 3.3 GB brain.db over a ~1 MB/s disk ('blocked ~208990ms; jobs: ann-backfill', '~114538ms; jobs: embed-backfill').
// The ANN rows carry each vector BLOB (~3 KB) and the note's kind/source_type/occurred_at, which sit after the note
// body in the row, so a long body's overflow pages are read too. See test/backfillLoopBudget.test.js.
import { ROW_SQL } from './annIndex.js'
import { missingEmbeddingsSql, HAS_HEALABLE_EMBEDDINGS_SQL, MISMATCHED_EMBEDDINGS_SQL, RETIRED_OVERSIZE_MODEL, RETIRED_POISON_MODEL } from './embeddingBackfill.js'
import { orgIdsNeedingEmbeddingWorkUnordered, orderOrgsByLastEmbedAttempt, embedWorkSignal, getEmbedIdle } from './vaultStore.js'

const ops = {
  // ANN backfill batch: rows past the durable cursor (annIndex.backfillTick).
  annBatch: (db, { cursor, batchSize }) =>
    db.prepare(`${ROW_SQL} WHERE ce.rowid > ? AND ce.vector IS NOT NULL ORDER BY ce.rowid LIMIT ?`).all(cursor, batchSize),
  // ANN live sync of just-written rows (annIndex.syncChunks).
  annRows: (db, { chunkIds }) => {
    if (!chunkIds || chunkIds.length === 0) return []
    return db.prepare(`${ROW_SQL} WHERE ce.chunk_id IN (${chunkIds.map(() => '?').join(',')}) AND ce.vector IS NOT NULL`).all(...chunkIds)
  },
  // ANN delete outbox: the next batch, and which of those chunk ids exist again (annIndex.drainDeleteOutbox).
  outboxBatch: (db, { batch }) => {
    const queuedIds = db.prepare('SELECT chunk_id FROM ann_delete_outbox ORDER BY queued_at LIMIT ?').all(batch).map((r) => r.chunk_id)
    const live = []
    for (let i = 0; i < queuedIds.length; i += 500) {
      const part = queuedIds.slice(i, i + 500)
      for (const r of db.prepare(`SELECT id FROM note_chunks WHERE id IN (${part.map(() => '?').join(',')})`).all(...part)) live.push(r.id)
    }
    return { queuedIds, live }
  },
  outboxPending: (db) => db.prepare('SELECT COUNT(*) AS c FROM ann_delete_outbox').get().c,
  // Embedding scheduler discovery (vaultStore.getOrgIdsNeedingEmbeddingWork reads the module connection, which in
  // the worker is the read-only one).
  // QORTEX-VNEXT 2026-12-06 (live: 'discoverOrgs read timed out after 120000ms'): the full discovery is two scans of
  // every index entry of note_chunks and chunk_embeddings. With the work signal unchanged since the last recorded full
  // discovery (vaultStore.recordEmbedDiscovery, written by the caller) the recorded org list is reused; only the
  // least-recently-attempted ordering is re-read. Returns { orgIds, all, signal, cached }.
  discoverOrgs: (db, { limit, currentModel }) => {
    const signal = `${embedWorkSignal(db)}|${currentModel ?? ''}`
    const rec = getEmbedIdle('discovery', db)
    let all = null
    if (rec && rec.signal === signal) { try { all = JSON.parse(rec.value || '[]') } catch { all = null } }
    const cached = Array.isArray(all)
    if (!cached) all = orgIdsNeedingEmbeddingWorkUnordered(currentModel ?? null)
    return { orgIds: orderOrgsByLastEmbedAttempt(all, limit), all, signal, cached }
  },
  workSignal: (db, { orgId } = {}) => embedWorkSignal(db, orgId),
  // 085 poison requeue candidates (was a main-thread DELETE subquery walking every sentinel of the org).
  poisonRequeueIds: (db, { orgId, model, cutoff, limit }) => db.prepare(`
    SELECT chunk_id FROM chunk_embeddings
    WHERE org_id = ? AND model = ? AND vector IS NULL AND updated_at < ?
    ORDER BY updated_at LIMIT ?`).all(orgId, model, cutoff, limit).map((r) => r.chunk_id),
  vaultsForOrg: (db, { orgId }) => db.prepare('SELECT id, name FROM vaults WHERE org_id = ?').all(orgId),
  missingChunks: (db, { orgId, excluded = [], limit }) => db.prepare(missingEmbeddingsSql(excluded.length)).all(orgId, ...excluded, limit),
  hasHealable: (db, { orgId }) => Boolean(db.prepare(HAS_HEALABLE_EMBEDDINGS_SQL).get(orgId, RETIRED_OVERSIZE_MODEL, RETIRED_POISON_MODEL)),
  mismatchedChunks: (db, { orgId, currentModel, excluded = [], limit }) =>
    db.prepare(MISMATCHED_EMBEDDINGS_SQL).all(orgId, currentModel, RETIRED_OVERSIZE_MODEL, RETIRED_POISON_MODEL, JSON.stringify(excluded), limit)
}

export function runBackfillRead(db, op, args = {}) {
  const fn = ops[op]
  if (!fn) throw new Error(`unknown backfill read op: ${op}`)
  return fn(db, args)
}
