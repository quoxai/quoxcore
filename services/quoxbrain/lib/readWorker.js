// Read-pool worker thread (QORTEX-VNEXT): runs GET /brain/graph and
// /brain/sources reads off the main event loop on its OWN read-only
// connection to the same WAL file. Never writes, never migrates.
import { parentPort, workerData } from 'node:worker_threads'
import { attachReadonlyDatabase } from './db.js'
import { runBrainRead } from './brainReads.js'

attachReadonlyDatabase(workerData.dbPath)

// Test hook: block this thread synchronously, the way a slow disk read does.
const sleeper = new Int32Array(new SharedArrayBuffer(4))

parentPort.on('message', (msg) => {
  const { id } = msg
  try {
    if (msg.testCrash) process.exit(1)
    if (msg.testBlockMs > 0) Atomics.wait(sleeper, 0, 0, msg.testBlockMs)
    const result = runBrainRead(msg.op, msg.args, { withVersion: Boolean(msg.withVersion), ifVersion: msg.ifVersion || null })
    parentPort.postMessage({ id, ok: true, result })
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) })
  }
})
