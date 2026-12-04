/**
 * Aggregate Health — Platform-wide health aggregation
 *
 * Provides a single endpoint response combining health from all Quox services,
 * fleet status, agent sessions, vault, memory, and AEE protocol status.
 *
 * Created: CLI-2a (Stream CLI Phase 2)
 */

/**
 * One probe of a service health endpoint. The timeout timer is cleared on every path (no pending timer per
 * probe), and the request is aborted when the timer wins so a hung socket is not left open.
 */
async function probeOnce(baseUrl, path, timeoutMs, doFetch) {
  const start = Date.now();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer;
  try {
    const response = await Promise.race([
      doFetch(`${baseUrl}${path}`, controller ? { signal: controller.signal } : undefined),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          if (controller) controller.abort();
          reject(new Error('timeout'));
        }, timeoutMs);
      }),
    ]);

    const latency = Date.now() - start;

    if (response.ok) {
      return { status: 'ok', latency_ms: latency };
    }
    return { status: 'degraded', latency_ms: latency };
  } catch (err) {
    const code = err?.cause?.code || err?.code;
    return { status: 'down', latency_ms: null, error: err.message, ...(code ? { code } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check health of a single service by fetching its health endpoint.
 * QUOXON 2026-11-07: one failed probe is not "down". A collector event-loop stall can let the timer win a race
 * the service already answered, so a failed probe is re-probed once and the service is down only when both fail
 * (same rule as mirrorReaders.serviceChecks). ok and degraded answers are not retried.
 * @param {string} baseUrl - Service base URL (e.g., http://localhost:3101)
 * @param {string} path - Health endpoint path (e.g., /health)
 * @param {number} timeoutMs - Per-probe timeout in milliseconds
 * @param {Function} [fetchFn] - Optional fetch override for testing
 * @returns {Promise<{status: string, latency_ms: number|null, error?: string, code?: string, attempts?: number}>}
 */
async function checkServiceHealth(baseUrl, path, timeoutMs, fetchFn) {
  const doFetch = fetchFn || globalThis.fetch;
  const first = await probeOnce(baseUrl, path, timeoutMs, doFetch);
  if (first.status !== 'down') return first;
  const second = await probeOnce(baseUrl, path, timeoutMs, doFetch);
  return second.status === 'down' ? { ...second, attempts: 2 } : second;
}

// Z2H run-6: an optional component (RepoBrain) the public install does not ship. The install marks it with an
// explicit empty URL (setup.sh: REPOBRAIN_URL= when ../quox-repobrain is absent). Only that means "not installed";
// anything configured is probed, and a failure (including a stopped container that no longer resolves) is down.
async function checkOptionalServiceHealth(baseUrl, path, timeoutMs, { fetchFn } = {}) {
  if (!baseUrl) return { status: 'not_installed', optional: true, latency_ms: null };
  return checkServiceHealth(baseUrl, path, timeoutMs, fetchFn);
}

/**
 * Compute an aggregate health score (0-100) from individual service statuses.
 * Each service contributes equally. ok=full, degraded=half, down=zero.
 * @param {Object} services - Map of service name → {status, latency_ms}
 * @returns {number} Score 0-100
 */
function computeHealthScore(services) {
  const entries = Object.values(services);
  if (entries.length === 0) return 0;

  let total = 0;
  const counted = entries.filter((svc) => svc.status !== 'not_installed'); // not shipped here: neither up nor down
  if (counted.length === 0) return 0;
  for (const svc of counted) {
    if (svc.status === 'ok') total += 1;
    else if (svc.status === 'degraded') total += 0.5;
    // 'down' contributes 0
  }

  return Math.round((total / counted.length) * 100);
}

const DEFAULTS = {
  fleet: { total: 0, healthy: 0, degraded: 0, down: 0 },
  sessions: { active: 0, providers: {}, cost_today_usd: 0 },
  vault: { total: 0, healthy: 0, expiring_soon: 0 },
  memory: { entries: 0, vector_size_gb: 0, scope: 'default_org' },
  aee: { envelopes_today: 0, chain_ok: true },
  workflows: { running: 0, pending_approval: 0 },
};

/**
 * Build the aggregate health response from pre-fetched data.
 * @param {Object} data - All health data sections
 * @returns {Object} Complete aggregate health response
 */
async function buildAggregateHealth({
  serviceChecks,
  fleetData,
  sessionData,
  vaultData,
  memoryData,
  aeeData,
  workflowData,
}) {
  return {
    score: computeHealthScore(serviceChecks || {}),
    services: serviceChecks || {},
    fleet: fleetData || DEFAULTS.fleet,
    sessions: sessionData || DEFAULTS.sessions,
    vault: vaultData || DEFAULTS.vault,
    memory: memoryData || DEFAULTS.memory,
    aee: aeeData || DEFAULTS.aee,
    workflows: workflowData || DEFAULTS.workflows,
    timestamp: new Date().toISOString(),
  };
}

/**
 * VULCAN FND_01M71D6KXP402M7CE1NGH0GVVZ: the aggregate body is built once for the instance and cached for every
 * caller. Its fleet, sessions (incl. spend), vault, memory and AEE sections are the instance operator's; service
 * health is shared infrastructure. `refusal` is instanceFleetRefusal's answer for the caller: null = operator or
 * instance admin (body unchanged); anything else, including an unconfirmed boundary, hides the operator sections.
 * Never mutates the cached body.
 */
function scopeAggregateForCaller(body, refusal) {
  if (refusal === null) return body;
  return {
    ...body,
    fleet: { ...DEFAULTS.fleet, no_fleet_for_org: true },
    sessions: { ...DEFAULTS.sessions, providers: {} },
    vault: null,
    memory: null,
    aee: { envelopes_today: null, chain_ok: body.aee ? body.aee.chain_ok : true },
    scope: 'operator_sections_hidden',
  };
}

module.exports = {
  checkServiceHealth,
  checkOptionalServiceHealth,
  computeHealthScore,
  buildAggregateHealth,
  scopeAggregateForCaller,
};
