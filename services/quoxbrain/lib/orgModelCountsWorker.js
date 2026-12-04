// Worker thread: exact per-model embedding counts for one org, off the main event loop. Only used when two or more
// models pass listOrgEmbeddingModels' bounded count, so the majority cannot be told apart by the bounded counts.
// Opens its OWN read-only connection (WAL permits concurrent readers).
import { parentPort, workerData } from 'node:worker_threads'
import Database from 'better-sqlite3'

let db = null
try {
  if (workerData.testFail) throw new Error('test-injected worker failure')
  db = new Database(workerData.dbPath, { readonly: true })
  db.pragma('busy_timeout = 5000')
  const rows = db.prepare(workerData.sql).all(workerData.org_id)
  parentPort.postMessage({ rows })
} catch (err) {
  parentPort.postMessage({ error: err && err.message ? err.message : String(err) })
} finally {
  if (db) db.close()
}
