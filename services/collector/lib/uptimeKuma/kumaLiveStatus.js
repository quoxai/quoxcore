/**
 * NQ-KUMA-3: org-scoped live Kuma state, ONE source of truth.
 *
 * The org's vault `uptime_kuma` credential (the same one monitor management uses) is asked first:
 * one admin session, every monitor with its latest beat and 24h uptime. Only when the org has NO
 * credential does this fall back to the instance public status-page snapshot, labelled
 * source 'status_page'. The two sets are never merged. Errors are errors, never an empty list.
 *
 * Short per-org cache (30s) so a burst of chat tool calls does not hammer Kuma. Only vault successes are cached (the legacy snapshot has its own cache).
 */

'use strict';

const { resolveClient } = require('./kumaMonitors');
const { shapeKumaStatus } = require('./statusView');

const CACHE_MS = 30 * 1000;
const _cache = new Map(); // orgId -> { at, value }
const _inflight = new Map(); // orgId -> Promise

let _legacyProvider = null;
/** server.js injects the legacy public status-page snapshot provider (same one kuma_status used before). */
function setLegacyProvider(fn) { _legacyProvider = typeof fn === 'function' ? fn : null; }
function clearCache() { _cache.clear(); _inflight.clear(); }

function shapeLive(monitors, nowMs) {
  const list = monitors.map((m) => ({
    id: m.id,
    name: m.name || `monitor ${m.id}`,
    type: m.type || null,
    target: m.target || null,
    active: m.active,
    state: m.status,
    ping: m.ping == null ? null : m.ping,
    uptime24h: m.uptime24h == null ? null : m.uptime24h,
    message: m.message || null,
    time: m.time || null,
  }));
  return { list, scannedAt: new Date(nowMs).toISOString() };
}

function summarise(list) {
  const s = { total: list.length, up: 0, down: 0, pending: 0, maintenance: 0, paused: 0, unknown: 0 };
  for (const m of list) s[Object.prototype.hasOwnProperty.call(s, m.state) ? m.state : 'unknown'] += 1;
  return s;
}

async function compute(ctx, deps) {
  const now = deps.now ? deps.now() : Date.now();
  const r = await resolveClient(ctx, deps);
  if (r.error) {
    // resolveClient reports an absent credential as vault_unavailable (the vault answers 404 -> null).
    if (r.error.error_code === 'vault_unavailable') return fallback(ctx, deps, now);
    return r.error;
  }
  let monitors; let kumaVersion = null;
  if (typeof r.client.liveStatusWithMeta === 'function') {
    ({ monitors, kumaVersion } = await r.client.liveStatusWithMeta({ hours: 24 }));
  } else monitors = await r.client.liveStatus({ hours: 24 });
  const { list, scannedAt } = shapeLive(monitors, now);
  return { success: true, source: 'vault', kumaVersion: kumaVersion || null, scannedAt, ageSeconds: 0, stale: false, summary: summarise(list), total: list.length, count: list.length, monitors: list };
}

async function fallback(ctx, deps, now) {
  const provider = deps.legacyProvider || _legacyProvider;
  if (!provider) {
    return { success: false, error_code: 'not_configured', error: 'This organisation has no Uptime Kuma credential in the vault and no status page is configured' };
  }
  let snap;
  try { snap = await provider(ctx || {}); } catch (err) {
    return { success: false, error_code: 'status_unavailable', error: String((err && err.message) || err).slice(0, 200) };
  }
  if (!snap || snap.success === false) {
    return { success: false, error_code: (snap && snap.code) || 'status_unavailable', error: (snap && snap.error) || 'Could not read the Uptime Kuma status page' };
  }
  return { ...shapeKumaStatus(snap, { now }), source: 'status_page', fallbackReason: 'no_vault_credential' };
}

/**
 * @param {{orgId:string, agentId?:string}} ctx
 * @param {{onlyDown?:boolean, fresh?:boolean, deps?:object}} [opts]  fresh: bypass the 30s cache and re-ask Kuma (the result still refreshes the cache)
 */
async function getOrgKumaStatus(ctx, opts = {}) {
  const deps = opts.deps || {};
  const orgId = ctx && ctx.orgId;
  if (!orgId) return { success: false, error_code: 'org_required', error: 'No organisation on this request' };
  const nowMs = deps.now ? deps.now() : Date.now();
  let value;
  const hit = opts.fresh ? null : _cache.get(orgId);
  if (hit && nowMs - hit.at < CACHE_MS) value = hit.value;
  else {
    let p = opts.fresh ? null : _inflight.get(orgId);
    if (!p) {
      p = compute(ctx, deps).finally(() => { if (_inflight.get(orgId) === p) _inflight.delete(orgId); });
      _inflight.set(orgId, p);
    }
    try {
      value = await p;
    } catch (err) {
      const code = (err && err.code) || 'kuma_error';
      return { success: false, error_code: code, error: code === 'kuma_error' ? 'Uptime Kuma operation failed' : String((err && err.message) || err).slice(0, 200) };
    }
    if (value && value.success !== false && value.source === 'vault') _cache.set(orgId, { at: nowMs, value });
  }
  if (!value || value.success === false) return value;
  if (!opts.onlyDown) return value;
  const monitors = value.monitors.filter((m) => m.state !== 'up');
  return { ...value, count: monitors.length, monitors, allUp: monitors.length === 0 && value.total > 0 };
}

module.exports = { getOrgKumaStatus, setLegacyProvider, clearCache, CACHE_MS };
