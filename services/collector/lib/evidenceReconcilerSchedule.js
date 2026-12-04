'use strict';
/**
 * When the QUOXTRUST evidence reconciler may run its first tick after a boot.
 *
 * 2026-11-09: the first tick was armed 90 s after every boot and froze the collector loop
 * ~10.6 s after the 21:19:50 boot (the boot rush plus a synchronous verifyReceipt pass). Every
 * restart re-armed it. Same rule as the AEE prune, the MON-GOV baseline and the incident prune
 * (lib/persistedSchedule.js): a boot never triggers the work; the first tick waits out a
 * 30 to 60 min jittered settle. Nothing is lost by waiting: the reconciler's watermarks,
 * totals and last tick live in evidence_reconciliation_state, so the first tick resumes where
 * the last process stopped. /health shows 'stale' (honest, does not page) until it runs.
 */

const MIN_MS = 60 * 1000;
const SETTLE_MIN_MS = 30 * MIN_MS;
const SETTLE_JITTER_MS = 30 * MIN_MS;

/** A jittered 30 to 60 min post-boot settle. */
function reconcilerSettleMs(random = Math.random) {
  const r = Number(random());
  const f = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0;
  return SETTLE_MIN_MS + Math.floor(f * SETTLE_JITTER_MS);
}

/**
 * Delay before the first tick of this process: never inside the settle, and never earlier than
 * the persisted last tick plus the base cadence (a recently-ticked reconciler keeps its slot).
 */
function reconcilerFirstTickDelayMs({ now = Date.now(), settleMs, lastTickMs = null, baseMs = 5 * MIN_MS } = {}) {
  const settle = Number.isFinite(settleMs) && settleMs >= SETTLE_MIN_MS ? settleMs : SETTLE_MIN_MS;
  const last = typeof lastTickMs === 'number' && Number.isFinite(lastTickMs) ? lastTickMs : null;
  const base = Number.isFinite(baseMs) && baseMs > 0 ? baseMs : 5 * MIN_MS;
  const dueIn = last == null ? 0 : last + base - now;
  return Math.max(settle, dueIn);
}

module.exports = { reconcilerSettleMs, reconcilerFirstTickDelayMs, SETTLE_MIN_MS, SETTLE_JITTER_MS };
