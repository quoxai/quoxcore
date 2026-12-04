// Worker thread for the edge job (QORTEX-VNEXT P2): similar edges, then co_cited edges. Opens its OWN
// read-write connection to the same database file (WAL: the main thread keeps
// serving reads, and its writes interleave between this worker's <=500-row
// transactions). The main thread never runs the computation.
import { parentPort, workerData } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { computeSimilarEdges } from './noteEdges.js'
import { computeCoCitedEdges } from './noteCoCited.js'
import { computeEntityMentions } from './noteMentions.js'

let db = null
try {
  if (workerData.testFail) throw new Error('test-injected edge worker failure')
  db = new Database(workerData.dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  if (workerData.testDelayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.testDelayMs) // test hook: a slow build
  const stats = await computeSimilarEdges(db, { orgId: workerData.orgId, floor: workerData.floor, full: Boolean(workerData.full) })
  // QORTEX-VNEXT P2: co_cited edges ride the same job (same worker, same failure accounting); they read citation
  // events, not embeddings, so they run even when the org has no vectors yet.
  stats.coCited = await computeCoCitedEdges(db, { orgId: workerData.orgId })
  // QORTEX-VNEXT P2: the mention index and entity edges, only when the job could read the org's entities (null = the
  // memory service was unreachable this run; the previous mentions stay rather than being wiped).
  if (Array.isArray(workerData.entities)) stats.mentions = await computeEntityMentions(db, { orgId: workerData.orgId, entities: workerData.entities })
  parentPort.postMessage({ stats })
} catch (err) {
  parentPort.postMessage({ error: err && err.message ? err.message : String(err), busy: err && Number.isFinite(err.busy) ? err.busy : 0 })
} finally {
  if (db) db.close()
}
