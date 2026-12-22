'use strict';

/**
 * Brand Canon P0 (stream CO): collector client for auth's internal brand resolve.
 * Contract: docs/BRAND_CANON_P0_CONTRACT.md ("Auth routes" internal resolve,
 * "Collector seam (P0c)").
 *
 *   GET {AUTH}/api/internal/orgs/:orgId/brand/resolve?brand=&audience=&channel=
 *   -> { licensed, brand: { id, slug, revision, digest } | null, effective | null }
 *
 * Mounted beside quoxhat at plain `/api` on auth, so the internal route lives
 * under /api/internal like quoxhat's resolve (see hatManifest.js).
 *
 * Failure posture: this sits on the chat path, so it NEVER throws. Unlicensed,
 * no brand, or any failure returns null and the caller keeps today's house
 * voice and scrub. A transient failure serves the last-known-good effective
 * brand for that key if one exists. Failures are counted and logged distinctly
 * from "no brand" / "unlicensed" (house loop-hygiene rule: an empty answer and
 * a broken dependency must never look the same in the log).
 */

const RESOLVE_TTL_MS = 15_000;
const LKG_TTL_MS = 10 * 60_000;
const DEFAULT_TIMEOUT_MS = 3_000;

const _cache = new Map(); // key -> { value, expiry }
const _lkg = new Map(); // key -> { value, expiry } (successful licensed brand only)
const _lastState = new Map(); // key -> 'brand' | 'no_brand' | 'unlicensed' (log on change only)
const _stats = { ok: 0, noBrand: 0, unlicensed: 0, failed: 0, lkgServed: 0 };

/** Auth answers 409 { error: 'brand_archived' } for a named archived brand (soft archive). */
async function _archivedSlug(resp) {
  if (!resp || resp.status !== 409 || typeof resp.json !== 'function') return null;
  try {
    const body = await resp.json();
    return body && body.error === 'brand_archived' ? String(body.brand || '') : null;
  } catch {
    return null;
  }
}

const _key = (orgId, { brand, audience, channel } = {}) =>
  `${orgId}|${brand || ''}|${audience || ''}|${channel || ''}`;

function _noteState(key, orgId, state) {
  if (_lastState.get(key) === state) return;
  _lastState.set(key, state);
  if (state !== 'brand') console.log(`[BRANDCANON] org=${orgId} resolve: ${state} (house voice unchanged)`);
}

/**
 * @param {string} orgId
 * @param {{ brand?: string, audience?: string, channel?: string }} [sel]
 * @param {{ fetchImpl?: Function, authBase?: string, serviceKey?: string, timeoutMs?: number }} [deps]
 * @returns {Promise<object|null>} the effective brand ({ facets, facetSources, rules, disabled, brand }) or null
 */
async function getEffectiveBrand(orgId, sel = {}, deps = {}) {
  if (!orgId || typeof orgId !== 'string') return null;
  const {
    fetchImpl = fetch,
    authBase = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101',
    serviceKey = process.env.INTERNAL_SERVICE_KEY || '',
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = deps;
  const selection = sel || {};
  const key = _key(orgId, selection);
  const cached = _cache.get(key);
  if (cached && cached.expiry > Date.now()) return cached.value;

  const qs = new URLSearchParams();
  if (selection.brand) qs.set('brand', selection.brand);
  if (selection.audience) qs.set('audience', selection.audience);
  if (selection.channel) qs.set('channel', selection.channel);
  const url = `${authBase}/api/internal/orgs/${encodeURIComponent(orgId)}/brand/resolve${qs.size ? `?${qs}` : ''}`;

  let reason;
  try {
    const resp = await fetchImpl(url, { headers: { 'X-Service-Key': serviceKey }, signal: AbortSignal.timeout(timeoutMs) });
    const archived = await _archivedSlug(resp);
    if (archived !== null) {
      // An archived brand is a definite answer ("no brand"), never papered over with last-known-good.
      _stats.noBrand++;
      _noteState(key, orgId, 'archived');
      _lkg.delete(key);
      _cache.set(key, { value: null, expiry: Date.now() + RESOLVE_TTL_MS });
      return null;
    }
    if (!resp || !resp.ok) {
      reason = `HTTP ${resp ? resp.status : '?'}`;
    } else {
      const body = await resp.json();
      if (!body || typeof body !== 'object' || typeof body.licensed !== 'boolean') {
        reason = 'malformed body';
      } else {
        let value = null;
        if (!body.licensed) {
          _stats.unlicensed++;
          _noteState(key, orgId, 'unlicensed');
        } else if (!body.brand || !body.effective || typeof body.effective !== 'object') {
          _stats.noBrand++;
          _noteState(key, orgId, 'no_brand');
        } else {
          value = { ...body.effective, brand: body.brand };
          _stats.ok++;
          _noteState(key, orgId, 'brand');
          _lkg.set(key, { value, expiry: Date.now() + LKG_TTL_MS });
        }
        if (value === null) _lkg.delete(key); // a definite "no brand" is an answer, not something to paper over
        _cache.set(key, { value, expiry: Date.now() + RESOLVE_TTL_MS });
        return value;
      }
    }
  } catch (err) {
    reason = err && err.message ? err.message : String(err);
  }

  _stats.failed++;
  const lkg = _lkg.get(key);
  if (lkg && lkg.expiry > Date.now()) {
    _stats.lkgServed++;
    console.warn(`[BRANDCANON] resolve FAILED org=${orgId} (${reason}); serving last-known-good brand ${lkg.value.brand?.slug || '?'} rev ${lkg.value.brand?.revision ?? '?'} (failed=${_stats.failed} no_brand=${_stats.noBrand} unlicensed=${_stats.unlicensed} ok=${_stats.ok})`);
    return lkg.value;
  }
  console.warn(`[BRANDCANON] resolve FAILED org=${orgId} (${reason}); no last-known-good, house voice unchanged (failed=${_stats.failed} no_brand=${_stats.noBrand} unlicensed=${_stats.unlicensed} ok=${_stats.ok})`);
  return null;
}

/**
 * CO-P3 (ContentQ drafting): the same internal resolve, UNCACHED, with its four answers kept distinct so a caller
 * that must refuse can say why: 'brand' | 'no_brand' | 'unlicensed' | 'archived' | 'failed'. Never throws. No last-known-good:
 * a draft's receipt names the brand revision it was written against, so it must be the live one.
 *
 * @returns {Promise<{ state: string, brand?: object, effective?: object, reason?: string }>}
 */
async function resolveBrandState(orgId, sel = {}, deps = {}) {
  if (!orgId || typeof orgId !== 'string') return { state: 'failed', reason: 'no_org' };
  const {
    fetchImpl = fetch,
    authBase = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101',
    serviceKey = process.env.INTERNAL_SERVICE_KEY || '',
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = deps;
  const selection = sel || {};
  const qs = new URLSearchParams();
  if (selection.brand) qs.set('brand', selection.brand);
  if (selection.audience) qs.set('audience', selection.audience);
  if (selection.channel) qs.set('channel', selection.channel);
  const url = `${authBase}/api/internal/orgs/${encodeURIComponent(orgId)}/brand/resolve${qs.size ? `?${qs}` : ''}`;
  let reason;
  try {
    const resp = await fetchImpl(url, { headers: { 'X-Service-Key': serviceKey }, signal: AbortSignal.timeout(timeoutMs) });
    const archived = await _archivedSlug(resp);
    if (archived !== null) return { state: 'archived', slug: archived || selection.brand || null };
    if (!resp || !resp.ok) {
      reason = `HTTP ${resp ? resp.status : '?'}`;
    } else {
      const body = await resp.json();
      if (!body || typeof body !== 'object' || typeof body.licensed !== 'boolean') reason = 'malformed body';
      else if (!body.licensed) return { state: 'unlicensed' };
      else if (!body.brand || !body.effective || typeof body.effective !== 'object') return { state: 'no_brand' };
      else return { state: 'brand', brand: body.brand, effective: body.effective };
    }
  } catch (err) {
    reason = err && err.message ? err.message : String(err);
  }
  console.warn(`[BRANDCANON] resolveBrandState FAILED org=${orgId} (${reason})`);
  return { state: 'failed', reason };
}

/** True when a rule id is present and not switched off in the effective brand. */
function isRuleActive(effective, id) {
  return !!(effective && Array.isArray(effective.rules)
    && effective.rules.some((r) => r && r.id === id && r.enabled !== false));
}

/**
 * Scrub options for quoxchatVoiceScrub.scrubEmDashes. No brand = undefined
 * (today's behaviour); a brand = { enabled: default.no-em-dash active }.
 */
function emDashScrubOpts(effective) {
  if (!effective) return undefined;
  return { enabled: isRuleActive(effective, 'default.no-em-dash') };
}

/**
 * Call-site helper for prompt builders (attach kit, /chat/stream, POST /chat):
 * the effective brand for an ALREADY-VERIFIED org id, or null. No org = null
 * without a resolve; a resolver that returns nothing or throws = null, so the
 * caller keeps today's fixed house voice byte for byte.
 */
async function resolveBrandForPrompt(orgId, { getEffectiveBrand: get = getEffectiveBrand, log = console } = {}) {
  if (!orgId || typeof orgId !== 'string') return null;
  try {
    return (await get(orgId)) || null;
  } catch (err) {
    if (log && typeof log.warn === 'function') log.warn(`[BRANDCANON] brand resolve threw for org=${orgId}: ${err && err.message}; house voice unchanged`);
    return null;
  }
}

function getBrandCanonStats() {
  return { ..._stats };
}

function _resetBrandCanonClient() {
  _cache.clear();
  _lkg.clear();
  _lastState.clear();
  for (const k of Object.keys(_stats)) _stats[k] = 0;
}

module.exports = {
  getEffectiveBrand,
  resolveBrandState,
  isRuleActive,
  emDashScrubOpts,
  resolveBrandForPrompt,
  getBrandCanonStats,
  _resetBrandCanonClient,
  RESOLVE_TTL_MS,
};
