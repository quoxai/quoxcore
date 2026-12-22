/**
 * NQ-KUMA-11: the data behind `quox kuma board` and VIGIL's kuma_board tool. Org scoped, read-only.
 *
 * Asks the org's vault `uptime_kuma` credential (same resolveClient as every other Kuma read) for one
 * session of: monitor list, the last `limit` heartbeats per monitor (status + ping), 24h uptime and
 * Kuma's own 30d figure. With NO credential it falls back to the live-status fallback (the public
 * status page), labelled source 'status_page' and beatsAvailable:false; that path has no beat
 * history. Errors are errors, never an empty board.
 *
 * Short per-org cache (30s, like kumaLiveStatus) so a burst of chat or CLI reads does not hammer Kuma.
 */

'use strict';

const { resolveClient } = require('./kumaMonitors');
const { getOrgKumaStatus } = require('./kumaLiveStatus');

const CACHE_MS = 30 * 1000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const _cache = new Map(); // `${orgId}:${limit}` -> { at, value }
function clearCache() { _cache.clear(); }

function clampLimit(v) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, n);
}

function summarise(list) {
  const s = { total: list.length, up: 0, down: 0, pending: 0, maintenance: 0, paused: 0, unknown: 0 };
  for (const m of list) s[Object.prototype.hasOwnProperty.call(s, m.state) ? m.state : 'unknown'] += 1;
  return s;
}

function shape(monitors) {
  return monitors.map((m) => ({
    id: m.id,
    name: m.name || `monitor ${m.id}`,
    type: m.type || null,
    target: m.target || null,
    active: m.active,
    state: m.status,
    ping: m.ping == null ? null : m.ping,
    avgPing: m.avgPing == null ? null : m.avgPing,
    uptime24h: m.uptime24h == null ? null : m.uptime24h,
    uptime30d: m.uptime30d == null ? null : m.uptime30d,
    message: m.message || null,
    time: m.time || null,
    beats: Array.isArray(m.beats) ? m.beats : [],
  }));
}

async function compute(ctx, limit, deps) {
  const now = deps.now ? deps.now() : Date.now();
  const r = await resolveClient(ctx, deps);
  if (r.error) {
    if (r.error.error_code !== 'vault_unavailable') return r.error;
    // No credential: the same labelled status-page fallback `quox kuma status` uses; no beat history there.
    const st = await getOrgKumaStatus(ctx, { deps });
    if (!st || st.success === false) return st;
    const monitors = (st.monitors || []).map((m) => ({ ...m, avgPing: null, uptime30d: m.uptime30d == null ? null : m.uptime30d, beats: [] }));
    return { ...st, monitors, beatsAvailable: false, limit };
  }
  if (typeof r.client.boardWithMeta !== 'function') return { success: false, error_code: 'kuma_error', error: 'This collector cannot read Kuma heartbeats' };
  const { monitors, kumaVersion } = await r.client.boardWithMeta({ hours: 24, limit });
  const list = shape(monitors);
  return {
    success: true, source: 'vault', kumaVersion: kumaVersion || null, scannedAt: new Date(now).toISOString(), stale: false,
    beatsAvailable: true, limit, summary: summarise(list), total: list.length, monitors: list,
  };
}

/**
 * @param {{orgId:string, agentId?:string}} ctx
 * @param {{limit?:number, fresh?:boolean, deps?:object}} [opts]
 */
async function getOrgKumaBoard(ctx, opts = {}) {
  const deps = opts.deps || {};
  const orgId = ctx && ctx.orgId;
  if (!orgId) return { success: false, error_code: 'org_required', error: 'No organisation on this request' };
  const limit = clampLimit(opts.limit);
  const nowMs = deps.now ? deps.now() : Date.now();
  const key = `${orgId}:${limit}`;
  const hit = opts.fresh ? null : _cache.get(key);
  if (hit && nowMs - hit.at < CACHE_MS) return hit.value;
  let value;
  try {
    value = await compute(ctx, limit, deps);
  } catch (err) {
    const code = (err && err.code) || 'kuma_error';
    return { success: false, error_code: code, error: code === 'kuma_error' ? 'Uptime Kuma operation failed' : String((err && err.message) || err).slice(0, 200) };
  }
  if (value && value.success !== false && value.source === 'vault') _cache.set(key, { at: nowMs, value });
  return value;
}

module.exports = { getOrgKumaBoard, clearCache, clampLimit, CACHE_MS, DEFAULT_LIMIT, MAX_LIMIT };
