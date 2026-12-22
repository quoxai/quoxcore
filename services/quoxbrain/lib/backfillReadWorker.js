// Backfill read worker (QORTEX-VNEXT 2026-12-06): runs the ANN and embedding backfill reads (lib/backfillReads.js)
// off the main event loop on its OWN read-only connection to the same WAL file. Never writes, never migrates. One
// worker serves one backfill run (lib/backfillReader.js) and answers its reads one at a time.
import { parentPort, workerData } from 'node:worker_threads'
import { attachReadonlyDatabase } from './db.js'
import { runBackfillRead } from './backfillReads.js'

const db = attachReadonlyDatabase(workerData.dbPath)

// Test hook: block this thread synchronously, the way a slow disk read does.
const sleeper = new Int32Array(new SharedArrayBuffer(4))

parentPort.on('message', (msg) => {
  const { id } = msg
  try {
    if (workerData.testFail) throw new Error('test-injected backfill read worker failure')
    if (workerData.testDelayMs > 0) Atomics.wait(sleeper, 0, 0, workerData.testDelayMs)
    const result = runBackfillRead(db, msg.op, msg.args)
    parentPort.postMessage({ id, ok: true, result })
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) })
  }
})
