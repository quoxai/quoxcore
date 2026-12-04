/**
 * CO-P0 Brand Canon: worker_threads entry for runCheck.js. Runs the pure
 * checkText on (effective, text) from workerData and posts { ok, result } or
 * { ok: false, error }. The parent owns the timeout and terminates this thread.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { checkText } from './check.js';

try {
    parentPort.postMessage({ ok: true, result: checkText(workerData.effective, workerData.text) });
} catch (err) {
    parentPort.postMessage({ ok: false, error: 'check_failed', message: String(err?.message || err) });
}
