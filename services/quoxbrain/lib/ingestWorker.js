// Worker thread: runs push ingest (parse/chunk/FTS writes) off the main event
// loop. Opens its OWN connection to the same DB file, no migrations.
import { parentPort, workerData } from 'node:worker_threads'
import { attachDatabase } from './db.js'
import { ingestDocuments } from './ingest.js'

attachDatabase(workerData.dbPath)

parentPort.on('message', async (msg) => {
  const { id } = msg
  try {
    if (msg.testThrow) throw new Error('test-injected ingest failure')
    if (msg.testHangMs > 0) await new Promise((r) => setTimeout(r, msg.testHangMs))
    const result = await ingestDocuments(msg.vault, msg.documents, { deleteAbsent: Boolean(msg.deleteAbsent), deletions: msg.deletions || null, trustSpeakers: msg.trustSpeakers === true })
    parentPort.postMessage({ id, ok: true, result })
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) })
  }
})
