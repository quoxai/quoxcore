'use strict';
/**
 * VULCAN 2026-11-13 (WARD group commit): the AEE retention prunes delete envelopes that are NOT
 * in ward_entries. WARD now queues fire-and-forget witnesses and commits them once per tick (or
 * later while a failed flush backs off), so a witnessed envelope may not be in ward_entries yet.
 * Before a prune reads ward_entries: force a flush, and refuse the prune while anything is still
 * queued (fail-safe, over-retain rather than delete evidence).
 *
 * @param {() => Promise<object>} getWardService  the in-process WARD module (api-cjs getWardService)
 * @returns {Promise<{ ok: boolean, reason?: string, pending?: number }>}
 */
async function settleWardQueueForPrune(getWardService) {
  if (typeof getWardService !== 'function') return { ok: true, reason: 'no_ward_service' };
  let ward = null;
  try { ward = await getWardService(); } catch (err) {
    return { ok: false, reason: 'ward_unavailable', detail: String((err && err.message) || err).slice(0, 200) };
  }
  if (!ward || typeof ward.getAppendQueueStats !== 'function') return { ok: true, reason: 'no_append_queue' };
  try { if (typeof ward.flushPendingEntries === 'function') ward.flushPendingEntries({ force: true }); } catch { /* counted by the store */ }
  const pending = ward.getAppendQueueStats().pending;
  if (pending > 0) return { ok: false, reason: 'ward_queue_pending', pending };
  return { ok: true };
}

module.exports = { settleWardQueueForPrune };
