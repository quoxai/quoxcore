/**
 * jobs/connect-ticket-prune.js: VAULT-OAUTH P2 (VULCAN carry-over)
 *
 * pruneConnectTickets (lib/connectTicket.js) was exported but never called, so dead connect
 * tickets (hashes only, no secrets) piled up. This is its housekeeping tick, with the loop triad:
 *   - a failure is counted apart from "pruned 0" and logged with the running counts;
 *   - repeated failures back off (doubling, capped); one success resets the delay;
 *   - pruning itself is the retirement (rows dead for a day are deleted).
 * setTimeout chain + unref(), same lifecycle shape as jobs/session-state-prune.js.
 */
import { getDb as defaultGetDb } from '../db/index.js';
import { pruneConnectTickets } from '../lib/connectTicket.js';

const HOUR = 60 * 60 * 1000;

export function createConnectTicketPruneJob({
    getDb = defaultGetDb,
    prune = pruneConnectTickets,
    log = console,
    intervalMs = 6 * HOUR,
    maxDelayMs = 24 * HOUR,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
} = {}) {
    let timer = null;
    let running = false;
    const state = { lastRun: null, lastPruned: null, lastError: null, consecutiveFailures: 0, totalFailures: 0, nextDelayMs: intervalMs };

    function delay() {
        if (state.consecutiveFailures === 0) return intervalMs;
        return Math.min(intervalMs * 2 ** state.consecutiveFailures, maxDelayMs);
    }

    async function runOnce() {
        state.lastRun = new Date().toISOString();
        try {
            const n = prune(getDb());
            state.lastPruned = Number(n) || 0;
            state.consecutiveFailures = 0;
            state.lastError = null;
            if (state.lastPruned > 0) log.log(`[ConnectTicketPrune] pruned ${state.lastPruned} dead connect ticket(s)`);
        } catch (err) {
            state.consecutiveFailures += 1;
            state.totalFailures += 1;
            state.lastError = String(err?.message || err);
            log.error(`[ConnectTicketPrune] prune FAILED (${state.consecutiveFailures} in a row, ${state.totalFailures} total): ${state.lastError}`);
        }
    }

    function schedule() {
        if (!running) return;
        state.nextDelayMs = delay();
        timer = setTimer(async () => {
            timer = null;
            await runOnce();
            schedule();
        }, state.nextDelayMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
    }

    return {
        start() {
            if (running) return;
            running = true;
            schedule();
        },
        stop() {
            running = false;
            if (timer) clearTimer(timer);
            timer = null;
        },
        runOnce,
        health() { return { running, ...state }; },
    };
}

const defaultJob = createConnectTicketPruneJob();
export const startConnectTicketPruneJob = () => defaultJob.start();
export const stopConnectTicketPruneJob = () => defaultJob.stop();
export const getConnectTicketPruneJobHealth = () => defaultJob.health();

export default { createConnectTicketPruneJob, startConnectTicketPruneJob, stopConnectTicketPruneJob, getConnectTicketPruneJobHealth };
