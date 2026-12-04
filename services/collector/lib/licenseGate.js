/**
 * lib/licenseGate.js — LICENSE-ENFORCE LE-3f (collector data-plane gate).
 *
 * Collector-side client for the auth service's entitlement resolver, mirrors
 * services/tasks/lib/licenseGate.js's cache/stale-grace shape (see that file
 * for the fuller rollout/mode doc — this collector client is intentionally
 * simpler: every check goes through auth, fail-closed past the stale grace).
 *
 * Auth source of truth:
 *   GET ${AUTH_INTERNAL_URL}/api/setup/internal/has-plugin?org=<orgId>&plugin=<pluginId>
 *   Response: { licensed: boolean, tier: 'tier_a' | 'tier_b' | 'tier_c' | null }
 *   Auth header: x-service-key: INTERNAL_SERVICE_KEY (required — the
 *   internal-service-only endpoint 403s without it, see
 *   services/auth/utils/internalServiceAuth.js).
 *
 * Cache: 30s fresh TTL + 10min stale grace, keyed by `${orgId}:${pluginId}`.
 * Per-process, not Redis. A quox.ai/auth blip is absorbed by the grace
 * window; beyond it (or with no prior successful check), fail CLOSED — this
 * gates real revenue-bearing data-plane traffic (proxyToPlugin, QuoxChat),
 * so silence must never be interpreted as "licensed".
 */

const CACHE_TTL_MS = 30_000;
const STALE_GRACE_MS = 10 * 60_000; // 10 minutes past the fresh TTL

// QUOXON 2026-10-30: a POSITIVE quoxslots entitlement is kept 15 min after the
// last good check (not 10.5), so `quox slot say` survives a short auth outage
// (observed 01:41-02:17 UTC). Only quoxslots, only positives, per org.
const SLOTS_POSITIVE_WINDOW_MS = 15 * 60_000;
const SLOTS_PLUGIN_ID = 'quoxslots';

// QUOXON 2026-11-12: cold start under host load. Right after a collector
// restart the gate failed CLOSED ~97 times in 2 minutes for every org: auth
// answered in ~2ms internally, but with load ~21 the round trip was 1-5s, past
// the old 2000ms timeout, and a fresh process has no stale cache to fall back
// on. Three changes, all still FAIL-CLOSED:
//   - single-flight: concurrent misses for one org+plugin share ONE fetch, so a
//     burst of 97 requests is one auth call, not a herd that adds to the load;
//   - LICENSE_FETCH_TIMEOUT_MS = 4000 per attempt (2x the old 2000ms). Covers
//     most of the observed 1-5s loaded round trip on the first try;
//   - LICENSE_FETCH_RETRIES = 1, only on a timeout or network error (no HTTP
//     status), after a 100-250ms jittered backoff. An HTTP answer (4xx deny,
//     bare 401/403, 5xx) is never retried.
// Worst case before failing closed: 4000 + 250 + 4000 = 8250ms (old: 2000ms).
// Bounded: never more than two fetches per flight, and one flight per key.
const LICENSE_FETCH_TIMEOUT_MS = 4000;
const LICENSE_FETCH_RETRIES = 1;
const LICENSE_RETRY_BACKOFF_MIN_MS = 100;
const LICENSE_RETRY_BACKOFF_MAX_MS = 250;

// Test seam only (never set in production): shrink the timings so a test can
// drive real timeouts quickly. Same pattern as __setLicenseGateOverrideForTesting.
let _tuning = null;
function tuning() {
  return {
    timeoutMs: (_tuning && _tuning.timeoutMs) || LICENSE_FETCH_TIMEOUT_MS,
    backoffMinMs: (_tuning && _tuning.backoffMinMs != null) ? _tuning.backoffMinMs : LICENSE_RETRY_BACKOFF_MIN_MS,
    backoffMaxMs: (_tuning && _tuning.backoffMaxMs != null) ? _tuning.backoffMaxMs : LICENSE_RETRY_BACKOFF_MAX_MS,
  };
}
function __setLicenseGateTuningForTesting(t) { _tuning = t || null; }

// The retry backoff waits on the REAL clock (node:timers, which fake-timer
// libraries do not patch), so a test that freezes the clock to age a cache
// entry still sees the retry finish. The per-attempt abort timer uses the
// global setTimeout so a test can fast-forward a hung auth.
const { setTimeout: realSetTimeout } = require('node:timers');

const cache = new Map(); // key -> { licensed, tier, expiresAt, staleUntil, staleLogged? }
const inflight = new Map(); // key -> Promise<result>, one auth flight per org+plugin

function getAuthUrl() {
  // Prefer AUTH_SERVICE_URL — the var the rest of quoxchat.js already uses to
  // reach auth. Accept AUTH_INTERNAL_URL as a fallback so a compose that sets
  // only one of them can't leave this gate pointing at the wrong host and
  // failing closed while domainGuard succeeds. (Compose silently substitutes
  // empty ${VAR}; one canonical var removes the footgun.)
  return process.env.AUTH_SERVICE_URL || process.env.AUTH_INTERNAL_URL || 'http://auth:3101';
}

function cacheKey(orgId, pluginId) {
  return `${orgId}:${pluginId}`;
}

/** Fresh (within TTL) cache read. */
function readCache(orgId, pluginId) {
  const entry = cache.get(cacheKey(orgId, pluginId));
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) return null;
  return entry;
}

/**
 * Stale-but-in-grace cache read — only consulted when a live auth fetch just
 * failed. Garbage-collects the entry once it's past the grace window too.
 */
function readStaleCache(orgId, pluginId) {
  const key = cacheKey(orgId, pluginId);
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.staleUntil) {
    cache.delete(key);
    return null;
  }
  return entry;
}

function writeCache(orgId, pluginId, value) {
  const now = Date.now();
  cache.set(cacheKey(orgId, pluginId), {
    ...value,
    expiresAt: now + CACHE_TTL_MS,
    staleUntil: now + (pluginId === SLOTS_PLUGIN_ID && value.licensed
      ? SLOTS_POSITIVE_WINDOW_MS
      : CACHE_TTL_MS + STALE_GRACE_MS),
  });
}

async function fetchOnce(orgId, pluginId) {
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;
  const url = `${getAuthUrl()}/api/setup/internal/has-plugin?org=${encodeURIComponent(orgId)}&plugin=${encodeURIComponent(pluginId)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    const e = new Error('The operation was aborted due to timeout');
    e.name = 'TimeoutError';
    ctrl.abort(e);
  }, tuning().timeoutMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(url, {
      headers: {
        ...(serviceKey ? { 'x-service-key': serviceKey } : {}),
        'x-internal-call': '1',
      },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const err = new Error(`auth ${res.status}`);
      err.status = res.status;
      try { err.body = await res.json(); } catch { /* bare status */ }
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Retry only a transport failure (timeout, refused, reset): no HTTP status. */
function isRetryable(err) {
  return !!err && err.status === undefined;
}

async function fetchFromAuth(orgId, pluginId) {
  let lastErr;
  for (let attempt = 0; attempt <= LICENSE_FETCH_RETRIES; attempt++) {
    if (attempt > 0) {
      const { backoffMinMs, backoffMaxMs } = tuning();
      const wait = backoffMinMs + Math.floor(Math.random() * (backoffMaxMs - backoffMinMs + 1));
      await new Promise((r) => realSetTimeout(r, wait));
    }
    try {
      return await fetchOnce(orgId, pluginId);
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err)) throw err;
    }
  }
  throw lastErr;
}

/**
 * Returns { licensed: boolean, tier: string|null, ... }.
 * Never throws on transport errors — serves stale cache within grace, else
 * fails closed.
 */
async function checkPluginLicense(orgId, pluginId) {
  if (!orgId || !pluginId) {
    throw new Error('checkPluginLicense: orgId and pluginId required');
  }

  const cached = readCache(orgId, pluginId);
  if (cached) return { licensed: cached.licensed, tier: cached.tier, ...(cached.readOnlyUntil ? { readOnlyUntil: cached.readOnlyUntil } : {}), cached: true };

  // Single-flight: every concurrent miss for this key awaits the same
  // resolution. Each caller gets its own copy of the verdict.
  const key = cacheKey(orgId, pluginId);
  let flight = inflight.get(key);
  if (!flight) {
    const mine = resolveFromAuth(orgId, pluginId).finally(() => { if (inflight.get(key) === mine) inflight.delete(key); });
    flight = mine;
    inflight.set(key, flight);
  }
  const result = await flight;
  return { ...result };
}

/** One auth resolution for a cache miss (single-flighted by checkPluginLicense). */
async function resolveFromAuth(orgId, pluginId) {
  try {
    const result = await fetchFromAuth(orgId, pluginId);
    const value = { licensed: !!result.licensed, tier: result.tier || null };
    // PLUGIN-IMG #1012: lapsed-lease read-only grace. Carried only as data;
    // requirePluginEntitlement decides (and fails closed on a bad date).
    if (!value.licensed && result.lapsed === true && typeof result.read_only_until === 'string') {
      value.readOnlyUntil = result.read_only_until;
    }
    writeCache(orgId, pluginId, value);
    return value;
  } catch (err) {
    // quoxslots only: a non-OK auth response whose body explicitly says
    // licensed:false is an org-level deny, never served from a cached positive.
    // A bare 401/403 can mean OUR credential failed, so it counts as unavailable.
    if (pluginId === SLOTS_PLUGIN_ID && err && err.body && err.body.licensed === false) {
      cache.delete(cacheKey(orgId, pluginId));
      return { licensed: false, tier: null, error: err.message };
    }
    const stale = readStaleCache(orgId, pluginId);
    if (stale) {
      if (!stale.staleLogged) {
        stale.staleLogged = true; // once per window; writeCache makes a fresh entry
        console.warn(`[collector licenseGate] auth unreachable, serving STALE cache (grace) for ${orgId}:${pluginId}: ${err.message}`);
      }
      return { licensed: stale.licensed, tier: stale.tier, ...(stale.readOnlyUntil ? { readOnlyUntil: stale.readOnlyUntil } : {}), error: err.message, stale: true };
    }
    console.warn(`[collector licenseGate] auth unreachable, no stale cache in grace — failing CLOSED for ${orgId}:${pluginId}: ${err.message}`);
    return { licensed: false, tier: null, error: err.message, failClosed: true };
  }
}

// LICENSE-LAUNCH LL-6d C5 — shared test override seam. Both the agent-level
// gate (lib/agentTools.js) and the capability choke (lib/connectors/bridge.js)
// route their entitlement checks through isPluginLicensed here, so a single
// override drives every path a test exercises. Never consulted in production
// (stays null); set only via __setLicenseGateOverrideForTesting from tests.
let _testOverride = null;
function __setLicenseGateOverrideForTesting(fn) { _testOverride = fn; }

/**
 * Returns true/false. Convenience wrapper around checkPluginLicense.
 */
async function isPluginLicensed(orgId, pluginId) {
  if (_testOverride) return _testOverride(orgId, pluginId);
  const result = await checkPluginLicense(orgId, pluginId);
  return result.licensed;
}

/**
 * Test/admin: clear the cache. Not exposed via HTTP.
 */
function clearLicenseCache() {
  cache.clear();
  inflight.clear();
}

/**
 * QUOXON 2026-11-12: boot pre-warm. Resolve licence state for a bounded list
 * of { orgId, pluginId } pairs so the first real request after a restart finds
 * a fresh cache instead of racing auth on a loaded host. Goes through the same
 * checkPluginLicense path (single-flight, bounded retry, fail-closed), so a
 * failed warm caches NOTHING and the gate keeps failing closed for that key.
 * Failures are counted distinctly from real answers (licensed or unlicensed).
 * No retry loop of its own: each pair gets one bounded check, then it is done.
 */
async function prewarmLicenseCache(pairs, { maxPairs = 200, concurrency = 4 } = {}) {
  const list = (Array.isArray(pairs) ? pairs : [])
    .filter((p) => p && typeof p.orgId === 'string' && p.orgId && typeof p.pluginId === 'string' && p.pluginId)
    .slice(0, Math.max(0, maxPairs));
  const stats = { attempted: list.length, warmed: 0, failed: 0, licensed: 0, unlicensed: 0 };
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const { orgId, pluginId } = list[next++];
      try {
        const r = await checkPluginLicense(orgId, pluginId);
        if (r.failClosed || r.stale) { stats.failed++; continue; }
        stats.warmed++;
        if (r.licensed) stats.licensed++; else stats.unlicensed++;
      } catch {
        stats.failed++;
      }
    }
  }
  const n = Math.max(1, Math.min(concurrency, list.length || 1));
  await Promise.all(Array.from({ length: n }, worker));
  return stats;
}

/**
 * Run prewarmLicenseCache ONCE, `delayMs` after boot, on an unref'd timer (it
 * never holds the process open and never re-arms). `getPairs` may throw (DB
 * not ready); that is logged as a distinct source failure, not a crash.
 */
function scheduleLicensePrewarm(getPairs, { delayMs = 2000, maxPairs, concurrency } = {}) {
  const t = setTimeout(async () => {
    let pairs;
    try {
      pairs = await getPairs();
    } catch (err) {
      console.warn(`[collector licenseGate] boot pre-warm source failed, skipping warm: ${err && err.message}`);
      return;
    }
    const startedAt = Date.now();
    try {
      const s = await prewarmLicenseCache(pairs, { maxPairs, concurrency });
      console.log(`[collector licenseGate] boot pre-warm attempted=${s.attempted} warmed=${s.warmed} failed=${s.failed} licensed=${s.licensed} unlicensed=${s.unlicensed} in ${Date.now() - startedAt}ms`);
    } catch (err) {
      console.warn(`[collector licenseGate] boot pre-warm failed: ${err && err.message}`);
    }
  }, delayMs);
  if (t && typeof t.unref === 'function') t.unref();
  return t;
}

/**
 * QUOXCHAT-BRUTALOOP ITER6: like isPluginLicensed, but keeps the difference
 * between "no licence" and "the check could not run" (auth unreachable, no
 * stale cache). Callers still fail CLOSED on both; they just must not tell
 * an operator "licence required" when the truth is "try again".
 */
async function licenseVerdict(orgId, pluginId) {
  if (_testOverride) return { licensed: !!(await _testOverride(orgId, pluginId)), unavailable: false };
  const r = await checkPluginLicense(orgId, pluginId);
  return {
    licensed: !!r.licensed,
    unavailable: !r.licensed && r.failClosed === true,
    ...(r.readOnlyUntil ? { readOnlyUntil: r.readOnlyUntil } : {}),
  };
}

module.exports = {
  licenseVerdict,
  checkPluginLicense,
  isPluginLicensed,
  clearLicenseCache,
  prewarmLicenseCache,
  scheduleLicensePrewarm,
  LICENSE_FETCH_TIMEOUT_MS,
  LICENSE_FETCH_RETRIES,
  LICENSE_RETRY_BACKOFF_MAX_MS,
  __setLicenseGateOverrideForTesting,
  __setLicenseGateTuningForTesting,
};
