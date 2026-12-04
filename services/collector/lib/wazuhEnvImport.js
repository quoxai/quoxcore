/**
 * WAZ-2: one-time, idempotent, server-side import of the collector's WAZUH_* env
 * into the instance OWNER org's vault, on collector boot.
 *
 * Before WAZ-2 every org without a vault credential silently used the env fleet.
 * Now only the owner org may (see wazuhEnvScope.js), and this moves that env
 * into a real vault credential so it stops being env-only config.
 *
 * Auth decides the owner org and whether a wazuh credential already exists
 * (POST /api/internal/instance-owner/wazuh-import, service key). Re-running is a
 * no-op ('already_present'). Ambiguous or missing owner org -> skipped.
 * Values are only ever sent to auth: never logged, never in the AEE.
 * Bounded retries for auth not being up yet; then give up until the next boot.
 */

const DELAYS_MS = [5000, 15000, 45000, 120000]; // 5 attempts total, then stop

function envBody(env) {
  const port = env.WAZUH_API_PORT || '55000';
  const body = {
    base_url: `https://${env.WAZUH_HOST}:${port}`,
    username: env.WAZUH_API_USER || 'wazuh-wui',
    password: env.WAZUH_API_PASSWORD,
    indexer_transport: 'host',
  };
  if (env.WAZUH_INDEXER_USER) body.indexer_username = env.WAZUH_INDEXER_USER;
  if (env.WAZUH_INDEXER_PASSWORD) body.indexer_password = env.WAZUH_INDEXER_PASSWORD;
  return body;
}

/**
 * @param {object} deps { env, fetchImpl, emit(intent,payload), log:{info,warn}, sleep, authBase, headers }
 * @returns {Promise<{status: string}>} imported | already_present | skipped_no_env | skipped_ambiguous | skipped_error
 */
async function importWazuhEnvOnce(deps = {}) {
  const env = deps.env || process.env;
  const log = deps.log || console;
  const emit = deps.emit || (() => {});
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  if (!env.WAZUH_HOST || !env.WAZUH_API_PASSWORD) return { status: 'skipped_no_env' };

  const base = deps.authBase || `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}/api`;
  const headers = deps.headers || { ...require('./internalServiceHeaders').buildInternalServiceHeaders(), 'Content-Type': 'application/json' };
  const body = JSON.stringify(envBody(env));

  for (let attempt = 0; attempt <= DELAYS_MS.length; attempt++) {
    try {
      const r = await fetchImpl(`${base}/internal/instance-owner/wazuh-import`, {
        method: 'POST', headers, body, signal: AbortSignal.timeout(10000),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 409) {
        log.warn('[WazuhEnvImport] wazuh env import skipped: ambiguous owner org');
        return { status: 'skipped_ambiguous' };
      }
      if (r.ok && j.imported) {
        emit('quox.wazuh.credential.imported', { org_id: j.org_id, credential_id: j.credential_id, source: 'env' });
        log.warn('[WazuhEnvImport] imported WAZUH_* env into the owner org vault; the WAZUH_HOST / WAZUH_API_* / WAZUH_INDEXER_* env vars are now unused and can be removed.');
        return { status: 'imported' };
      }
      if (r.ok) {
        log.info('[WazuhEnvImport] owner org already has a wazuh vault credential; env import not needed. The WAZUH_* env vars are unused and can be removed.');
        return { status: 'already_present' };
      }
      throw new Error(`auth answered ${r.status}`);
    } catch (err) {
      if (attempt === DELAYS_MS.length) {
        log.warn(`[WazuhEnvImport] wazuh env import gave up after ${attempt + 1} attempts (${err.message}); retries on next boot`);
        return { status: 'skipped_error' };
      }
      await sleep(DELAYS_MS[attempt]);
    }
  }
  return { status: 'skipped_error' };
}

module.exports = { importWazuhEnvOnce, envBody };
