/**
 * CO-P0 Brand Canon: run checkText in a killable worker (CONTENT-OPS decision).
 *
 * User regexes execute against caller text. The shape guard (validate.js) stops
 * catastrophic patterns, but an allowed unbounded pattern with a failing tail
 * (a+b against 'aaaa...') is still quadratic in V8, and an in-process regex
 * cannot be interrupted. So every check runs in its own worker thread with a
 * hard timeout; on timeout the parent terminates the thread and the caller
 * FAILS CLOSED (never pass:true). One worker per call: no pool state to leak,
 * and terminate() runs on every exit path (result, error, exit, timeout).
 *
 * @returns {Promise<{ ok: true, result } | { ok: false, error: 'check_timeout' | 'check_failed' | 'check_aborted' }>}
 */
import { Worker } from 'node:worker_threads';

export const CHECK_TIMEOUT_MS = 1500;
// VULCAN CHANGES: bound what one caller (or one org) can spawn at once, and
// what one worker can consume. Heap exhaustion surfaces as an 'error' event
// (ERR_WORKER_OUT_OF_MEMORY) and is reported as check_failed.
export const MAX_CHECKS_PER_ORG = 2;
export const MAX_CHECKS_PER_PROCESS = 8;
export const CHECK_RESOURCE_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 });
const WORKER_URL = new URL('./checkWorker.js', import.meta.url);
const live = new Set();
const inFlightByOrg = new Map();
let inFlightTotal = 0;

/** In-flight admitted checks: for one org, or for the whole process when no org is given. */
export function inFlightChecks(orgId) {
    return orgId === undefined ? inFlightTotal : (inFlightByOrg.get(orgId) || 0);
}

/** Take a slot or return null when the org (2) or the process (8) is full. Release is idempotent. */
function acquireSlot(orgId) {
    const key = String(orgId);
    if (inFlightTotal >= MAX_CHECKS_PER_PROCESS || (inFlightByOrg.get(key) || 0) >= MAX_CHECKS_PER_ORG) return null;
    inFlightTotal += 1;
    inFlightByOrg.set(key, (inFlightByOrg.get(key) || 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        inFlightTotal -= 1;
        const n = (inFlightByOrg.get(key) || 1) - 1;
        if (n <= 0) inFlightByOrg.delete(key); else inFlightByOrg.set(key, n);
    };
}

/**
 * Admission-capped check: { ok: false, error: 'check_busy' } when full, else
 * runCheckInWorker. The slot is released only after the worker has been
 * terminated, on every exit path (result, timeout, error, OOM, abort).
 */
export async function runBrandCheck(orgId, effective, text, opts = {}) {
    const release = acquireSlot(orgId);
    if (!release) return { ok: false, error: 'check_busy' };
    try {
        return await runCheckInWorker(effective, text, opts);
    } finally {
        release();
    }
}

/** Worker threads currently alive (tests assert this returns to 0). */
export function activeCheckWorkers() {
    return live.size;
}

export function runCheckInWorker(effective, text, { timeoutMs = CHECK_TIMEOUT_MS, signal = null, workerUrl = WORKER_URL } = {}) {
    return new Promise((resolve) => {
        let settled = false;
        let worker;
        let timer = null;
        const onAbort = () => finish({ ok: false, error: 'check_aborted' });
        const finish = (outcome) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
            if (!worker) { resolve(outcome); return; }
            // resolve only once the thread is really gone, so no caller sees a lingering worker
            worker.terminate().catch(() => {}).finally(() => { live.delete(worker); resolve(outcome); });
        };
        try {
            if (signal?.aborted) { finish({ ok: false, error: 'check_aborted' }); return; }
            worker = new Worker(workerUrl, { workerData: { effective, text }, resourceLimits: { ...CHECK_RESOURCE_LIMITS } });
        } catch (err) {
            console.error('[brandCanon] check worker failed to start:', err.message);
            finish({ ok: false, error: 'check_failed' });
            return;
        }
        live.add(worker);
        timer = setTimeout(() => finish({ ok: false, error: 'check_timeout' }), timeoutMs);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        worker.once('message', (msg) => {
            if (msg && msg.ok === true) finish({ ok: true, result: msg.result });
            else finish({ ok: false, error: 'check_failed' });
        });
        worker.once('error', (err) => {
            // includes ERR_WORKER_OUT_OF_MEMORY from resourceLimits
            console.error('[brandCanon] check worker error:', err?.code || '', err?.message || err);
            finish({ ok: false, error: 'check_failed' });
        });
        worker.once('exit', () => {
            live.delete(worker);
            finish({ ok: false, error: 'check_failed' });
        });
    });
}
