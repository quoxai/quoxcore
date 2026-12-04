/**
 * WAZ-2 SECURITY: who may fall back to the instance Wazuh env.
 *
 * WAZUH_HOST / WAZUH_API_* / WAZUH_INDEXER_* describe the INSTANCE's own Wazuh
 * (the owner's). resolveWazuhConnection() and resolveWazuhIndexerConnection()
 * fill missing fields from whatever env they are handed, and used to be handed
 * process.env for every org, so a builder in an unrelated org with no vault
 * credential read the instance fleet. The decision now lives here, in the
 * callers: env is passed ONLY for the instance owner's org, otherwise `{}`.
 *
 * The owner org comes from auth (GET /api/internal/instance-owner/org, service
 * key). Anything other than a definite answer (auth down, ambiguous, no owner)
 * means nobody gets env. Definite answers are cached; failures only briefly.
 */

const WAZUH_ENV_KEYS = [
  'WAZUH_HOST', 'WAZUH_API_PORT', 'WAZUH_API_USER', 'WAZUH_API_PASSWORD',
  'WAZUH_INDEXER_USER', 'WAZUH_INDEXER_PASSWORD',
];

const OK_TTL_MS = 5 * 60 * 1000;
const FAIL_TTL_MS = 30 * 1000;

function authBase() {
  return `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}/api`;
}

/** Fetch the instance owner org id from auth. Resolves null when not exactly determinable. */
async function fetchInstanceOwnerOrgId(fetchImpl = fetch) {
  const { buildInternalServiceHeaders } = require('./internalServiceHeaders');
  const r = await fetchImpl(`${authBase()}/internal/instance-owner/org`, {
    headers: buildInternalServiceHeaders(), signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`instance owner lookup returned ${r.status}`);
  const body = await r.json();
  return (body && typeof body.org_id === 'string' && body.org_id) || null;
}

let _cache = null; // { orgId, expiry }

/** @returns {Promise<string|null>} owner org id, or null when undeterminable (never throws) */
async function getInstanceOwnerOrgId(deps = {}) {
  if (typeof deps.getInstanceOwnerOrgId === 'function') {
    try { return (await deps.getInstanceOwnerOrgId()) || null; } catch { return null; }
  }
  const now = Date.now();
  if (_cache && now < _cache.expiry) return _cache.orgId;
  try {
    const orgId = await fetchInstanceOwnerOrgId(deps.fetchImpl);
    _cache = { orgId, expiry: now + (orgId ? OK_TTL_MS : FAIL_TTL_MS) };
    return orgId;
  } catch (err) {
    console.warn('[WazuhEnvScope] instance owner org undeterminable; no org gets the Wazuh env fallback:', err.message);
    _cache = { orgId: null, expiry: now + FAIL_TTL_MS };
    return null;
  }
}

/**
 * The env an org's Wazuh resolver may fall back to: the instance Wazuh env for the
 * owner org, `{}` for everyone else (and for everyone when the owner is undeterminable).
 */
async function wazuhEnvForOrg(orgId, deps = {}) {
  if (!orgId) return {};
  const owner = await getInstanceOwnerOrgId(deps);
  if (!owner || owner !== orgId) return {};
  const src = deps.env || process.env;
  const out = {};
  for (const k of WAZUH_ENV_KEYS) if (src[k]) out[k] = src[k];
  return out;
}

/** The manager address for a deploy: an explicit value, else the instance WAZUH_HOST for the owner org only, else ''. */
async function wazuhServerForOrg(orgId, explicit, deps = {}) {
  if (explicit) return explicit;
  const env = await wazuhEnvForOrg(orgId, deps);
  return env.WAZUH_HOST || '';
}

function _clearOwnerCache() { _cache = null; }

module.exports = { wazuhEnvForOrg, wazuhServerForOrg, getInstanceOwnerOrgId, WAZUH_ENV_KEYS, _clearOwnerCache };
