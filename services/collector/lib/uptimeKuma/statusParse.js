'use strict';

/**
 * Uptime percentage for one monitor and window from a Kuma status-page heartbeat payload.
 * Kuma sends uptimeList as flat "<monitorId>_<hours>" keys holding a 0..1 ratio (the public page only carries
 * the 24h window). Returns a "99.31"-style string, or null when Kuma did not report that window: an absent
 * number is unknown, not 0%.
 */
function kumaUptimePct(uptimeList, monitorId, hours) {
  if (!uptimeList || typeof uptimeList !== 'object') return null;
  let v = uptimeList[`${monitorId}_${hours}`];
  if (v === undefined) v = uptimeList[monitorId]?.[hours] ?? uptimeList[monitorId]?.[String(hours)];
  return typeof v === 'number' && Number.isFinite(v) ? (v * 100).toFixed(2) : null;
}

module.exports = { kumaUptimePct };
