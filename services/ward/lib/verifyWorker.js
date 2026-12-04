/**
 * WARD verify worker (VULCAN FND_01M7391KT61BM0RDQDD6SAAZZ5, 2026-11-10).
 *
 * POST /ward/verify used to call verifyChain() on the collector main thread; on the
 * multi-million-entry meta chain that froze every collector request for ~186 s. This
 * worker runs the SAME verifyChain() (lib/verify.js, not a reimplementation) on its
 * own read-only connection to the WARD database, so the main event loop stays free.
 * lib/verifyRunner.cjs spawns it, enforces the time budget and terminates it.
 *
 * workerData: { dbPath, chainId, opts: { fromSeq, upToSeq, maxEntries, requireSignatures }, publicKeyPem }
 * Answers one message: { ok: true, result } | { ok: false, error }.
 */
import { parentPort, workerData } from 'worker_threads';
import { createPublicKey } from 'crypto';
import { openWardStoreReadOnly, closeWardStore } from './store.js';
import { verifyChain } from './verify.js';

try {
  const { dbPath, chainId, opts = {}, publicKeyPem } = workerData || {};
  openWardStoreReadOnly(dbPath);
  const publicKey = publicKeyPem ? createPublicKey(publicKeyPem) : undefined;
  const result = verifyChain(chainId, { ...opts, publicKey });
  parentPort.postMessage({ ok: true, result });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
} finally {
  try { closeWardStore(); } catch { /* the thread is exiting either way */ }
}
