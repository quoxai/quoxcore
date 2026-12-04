'use strict';
/**
 * The one per-org Mirror in this collector process. server.js configures it with the live readers
 * (lib/mirrorReaders.js); GET /api/v1/mind/mirror, the [SELF-KNOWLEDGE] injection and the
 * execution_intelligence mirror_index action all read it, so CommanderQ, /mirror and the dashboard
 * Mirror tab see the same org-scoped object.
 */
const { buildMirror, createMirrorCache, mirrorSummary, STALE_AFTER_MS } = require('./mirrorBuilder.js');

const TTL_MS = 30000;
let _cache = null;
let _now = () => Date.now();

function configure(deps, { ttlMs = TTL_MS, now } = {}) {
  _now = now || (() => Date.now());
  _cache = createMirrorCache({ build: (orgId) => buildMirror({ orgId, deps, now: _now() }), ttlMs, ...(now ? { now } : {}) });
  return _cache;
}

function isConfigured() { return !!_cache; }

/** -> { mirror, age_ms, fresh, refreshed_at, refresh_ms }. Throws when not configured or no org. */
async function get(orgId) {
  if (!_cache) throw Object.assign(new Error('the Mirror builder is not configured in this process'), { code: 'MIRROR_NOT_CONFIGURED' });
  return _cache.get(orgId);
}

/**
 * The compact block for a turn. A cached build younger than STALE_AFTER_MS is used as is. An older one
 * (peek serves a build of ANY age: on 2026-11-07 a 06:00 read reached a 10:53 turn as current) or none
 * waits up to waitMs for a fresh build; if that does not land, the old read is served labelled STALE.
 * The block always carries its age, so a turn is never held long and never handed an unlabelled old read.
 */
async function summaryFor(orgId, { waitMs = 2500 } = {}) {
  if (!_cache || !orgId) return '';
  const hit = _cache.peek(orgId);
  if (hit && hit.age_ms <= STALE_AFTER_MS) return mirrorSummary(hit.mirror, { now: _now() });
  let t;
  const timeout = new Promise((resolve) => { t = setTimeout(() => resolve(null), waitMs); if (t.unref) t.unref(); });
  try {
    const r = await Promise.race([_cache.get(orgId).catch(() => null), timeout]);
    const use = r || hit;
    return use ? mirrorSummary(use.mirror, { now: _now() }) : '';
  } finally { clearTimeout(t); }
}

module.exports = { configure, isConfigured, get, summaryFor, mirrorSummary, TTL_MS };
