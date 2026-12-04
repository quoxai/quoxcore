// Worker thread for the semantic layout job (QORTEX-VNEXT P2 step 3). Opens
// its OWN read-write connection to the same database file (WAL: the main
// thread keeps serving reads, and its writes interleave between this
// worker's <=500-row transactions). The main thread never runs the layout.
import { parentPort, workerData } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { computeLayout } from './noteLayout.js'

let db = null
try {
  if (workerData.testFail) throw new Error('test-injected layout worker failure')
  db = new Database(workerData.dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  const stats = await computeLayout(db, { orgId: workerData.orgId, full: Boolean(workerData.full), fresh: Boolean(workerData.fresh) })
  parentPort.postMessage({ stats })
} catch (err) {
  parentPort.postMessage({ error: err && err.message ? err.message : String(err), busy: err && Number.isFinite(err.busy) ? err.busy : 0 })
} finally {
  if (db) db.close()
}
