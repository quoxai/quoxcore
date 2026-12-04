'use strict';
/**
 * Collector wedge 2026-11-12: /health ran executionLedger.getExecutionLedgerStatus(aeeDb)
 * synchronously on every probe. aee.db is 11.5 GB; when the disk saturated, every
 * probe blocked the event loop behind it and liveness itself stalled.
 *
 * This holds the last ledger status in memory. get() NEVER runs the query;
 * refresh() does, driven by an unref'd timer (start()). The response shape is
 * the ledger's own fields plus `stale_age_ms` (age of the value served) and,
 * when the latest refresh threw, `refresh_error` (the last good value is kept).
 * Before the first refresh it reports `refreshed: false` with zero counts.
 */
function createLedgerStatusSnapshot({ read, now = () => Date.now() } = {}) {
  let value = { configured: false, outcome_unknown: 0, in_flight: 0, receipts_owed: 0 };
  let refreshedAt = null;
  let lastError = null;
  let timer = null;

  function refresh() {
    try {
      value = read();
      refreshedAt = now();
      lastError = null;
    } catch (err) {
      lastError = (err && err.message) || String(err);
    }
  }

  function get() {
    const out = { ...value, refreshed: refreshedAt != null, stale_age_ms: refreshedAt == null ? null : now() - refreshedAt };
    if (lastError) out.refresh_error = lastError;
    return out;
  }

  function start(intervalMs = 30000) {
    if (timer) return;
    refresh();
    timer = setInterval(refresh, intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return { get, refresh, start, stop };
}

/**
 * VULCAN review (2026-11-12): a snapshot that never refreshed, whose latest
 * refresh threw, or that is older than maxAgeMs must NOT read as healthy (the
 * old inline query made /health fail on the same fault; this keeps it loud).
 */
const SNAPSHOT_MAX_AGE_MS = 120000;
function isSnapshotUnhealthy(v, maxAgeMs = SNAPSHOT_MAX_AGE_MS) {
  if (!v) return true;
  if (v.refresh_error) return true;
  if (!v.refreshed) return true;
  return typeof v.stale_age_ms === 'number' && v.stale_age_ms > maxAgeMs;
}

module.exports = { createLedgerStatusSnapshot, isSnapshotUnhealthy, SNAPSHOT_MAX_AGE_MS };
