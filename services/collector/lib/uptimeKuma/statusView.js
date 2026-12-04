/**
 * NQ-KUMA P3: agent-facing view of a cached Kuma status snapshot (the same data the
 * /api/v1/monitoring/uptime-kuma/status/:slug route serves). Pure: no I/O, so VIGIL's
 * kuma_status / kuma_down tools and their tests share one shaping rule.
 */

'use strict';

const STALE_AFTER_MS = 10 * 60 * 1000;
const STATE_NAMES = { 0: 'down', 1: 'up', 2: 'pending', 3: 'maintenance' };

function stateOf(status) {
  return Object.prototype.hasOwnProperty.call(STATE_NAMES, status) ? STATE_NAMES[status] : 'unknown';
}

/**
 * @param {{data:object, scannedAt:string, cached?:boolean, error?:string}} snap
 * @param {{now?:number, onlyDown?:boolean}} [opts]
 */
function shapeKumaStatus(snap, opts = {}) {
  const now = opts.now != null ? opts.now : Date.now();
  const data = (snap && snap.data) || {};
  const scannedAt = (snap && snap.scannedAt) || null;
  const scannedMs = scannedAt ? Date.parse(scannedAt) : NaN;
  const ageMs = Number.isNaN(scannedMs) ? null : Math.max(0, now - scannedMs);
  // Unknown age is treated as stale: never present data of unknown age as fresh.
  const stale = ageMs == null || ageMs > STALE_AFTER_MS;
  let monitors = (data.monitors || []).map((m) => ({
    id: m.id,
    name: m.name || `monitor ${m.id}`,
    state: stateOf(m.status),
    ping: m.ping == null ? null : m.ping,
    uptime24h: m.uptime24h == null ? null : m.uptime24h,
    message: m.message || null,
    group: m.group || null,
  }));
  const total = monitors.length;
  if (opts.onlyDown) monitors = monitors.filter((m) => m.state !== 'up');
  const out = {
    success: true,
    slug: data.slug || null,
    scannedAt,
    ageSeconds: ageMs == null ? null : Math.round(ageMs / 1000),
    stale,
    summary: data.summary || null,
    total,
    count: monitors.length,
    monitors,
  };
  if (stale) out.warning = `STALE: this snapshot is ${ageMs == null ? 'of unknown age' : `${Math.round(ageMs / 60000)} minutes old`} (older than 10 minutes). Report it as stale, not as current state.`;
  if (snap && snap.error) out.refreshError = snap.error;
  if (opts.onlyDown) {
    out.allUp = monitors.length === 0 && total > 0;
  }
  return out;
}

module.exports = { shapeKumaStatus, stateOf, STALE_AFTER_MS };
