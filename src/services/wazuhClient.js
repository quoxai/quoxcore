/**
 * Wazuh Client Service
 *
 * Communicates with the Wazuh REST API (v4.x) via the collector proxy.
 * All requests go through the collector to avoid CORS and to keep
 * credentials server-side.
 *
 * The collector proxies to https://<wazuh-host>:55000 with JWT auth.
 */

import { getPluginConfig } from './pluginConfigStorage'
import { csrfFetch } from '../utils/csrfFetch'
import { VAULT_CREATE, VAULT_LIST } from '../config/apiPaths'
import {
  collectorErrorText,
  wazuhUpstreamError,
  managerHealth,
  countAgentStates,
  toolPendingId,
  toolFailed,
  toolErrorText,
  toolResultOf,
  padAgentId,
  govMoveError,
} from './wazuhFormat'

const COLLECTOR_BASE = '/collector/api/v1/wazuh'

/**
 * Read the user-saved plugin config for Wazuh.
 *
 * Authoritative source: PluginConfigModal saves via savePluginConfig('wazuh', ...)
 * which writes to org-scoped 'plugin-configs' storage. Returns whatever the user
 * filled in on Settings → Plugins → Configure (wazuhHost, wazuhApiPort, wazuhUser,
 * wazuhPassword, bastionHost — all per the manifest's configSchema).
 *
 * Falls back to the legacy 'quox-extensions-state.wazuh.config' shape ONLY for
 * users who configured Wazuh under the old (broken) read path before this fix.
 */
function getConfig() {
  try {
    const cfg = getPluginConfig('wazuh') || {}
    if (cfg.wazuhHost || cfg.wazuhPassword || cfg.bastionHost) return cfg
  } catch {
    // fall through to legacy
  }
  try {
    const state = JSON.parse(localStorage.getItem('quox-extensions-state') || '{}')
    return state['wazuh']?.config || {}
  } catch {
    return {}
  }
}

/**
 * Make a request to the Wazuh API via collector proxy.
 * Uses the generic proxy endpoint for arbitrary Wazuh API calls,
 * or convenience endpoints for common operations.
 */
async function wazuhFetch(endpoint, options = {}, orgId) {
  const headers = { 'Content-Type': 'application/json' }
  if (orgId) headers['X-Org-Id'] = orgId
  const res = await fetch(`${COLLECTOR_BASE}/proxy`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({
      endpoint,
      method: options.method || 'GET',
      body: options.body ? JSON.parse(options.body) : undefined,
    }),
  })

  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    // The proxy's own refusal (403 method_not_allowed) carries the reason in `detail`.
    throw new Error(collectorErrorText(`Wazuh API error (${options.method || 'GET'} ${endpoint.split('?')[0]})`, res.status, body))
  }

  const json = await res.json()
  // A Wazuh error (401/404) arrives as a collector 200 with the failure inside: never data.
  const upstream = wazuhUpstreamError(json)
  if (upstream) throw new Error(`Wazuh API request ${endpoint.split('?')[0]} failed: ${upstream}`)
  return json.data || json
}

/** A Wazuh feature with no collector route behind it: refuse plainly instead of calling a proxy that 403s. */
function noCollectorRoute(what, why) {
  return Promise.reject(new Error(`${what} is not available from the dashboard: ${why}`))
}

// ── Manager ──────────────────────────────────────────────

/**
 * Get Wazuh manager daemon statuses
 */
export async function getManagerStatus(orgId) {
  const headers = {}
  if (orgId) headers['X-Org-Id'] = orgId
  const res = await fetch(`${COLLECTOR_BASE}/manager/status`, { headers, credentials: 'include' })
  if (!res.ok) throw new Error(collectorErrorText('Manager status failed', res.status, await res.json().catch(() => ({}))))
  const json = await res.json()
  const upstream = wazuhUpstreamError(json)
  if (upstream) throw new Error(`Manager status failed: ${upstream}`)
  // Unwrap collector envelope: { success, data: { data: { affected_items } } } → { data: { affected_items } }
  return json.data || json
}

/**
 * Get Wazuh manager info (version, install path)
 */
export async function getManagerInfo(orgId) {
  return wazuhFetch('/manager/info', {}, orgId)
}

/**
 * Get manager event processing stats
 */
export async function getManagerStats(orgId) {
  return wazuhFetch('/manager/stats', {}, orgId)
}

/**
 * Get manager log entries
 */
export async function getManagerLogs(params = {}, orgId) {
  const query = new URLSearchParams(params).toString()
  return wazuhFetch(`/manager/logs${query ? `?${query}` : ''}`, {}, orgId)
}

// ── Agents ───────────────────────────────────────────────

/**
 * List all Wazuh agents
 */
export async function getAgents(params = {}, orgId) {
  const query = new URLSearchParams(params).toString()
  const headers = {}
  if (orgId) headers['X-Org-Id'] = orgId
  const res = await fetch(`${COLLECTOR_BASE}/agents${query ? `?${query}` : ''}`, { headers, credentials: 'include' })
  if (!res.ok) throw new Error(collectorErrorText('Agents list failed', res.status, await res.json().catch(() => ({}))))
  const json = await res.json()
  const upstream = wazuhUpstreamError(json)
  if (upstream) throw new Error(`Agents list failed: ${upstream}`)
  // Unwrap collector envelope: { success, data: { data: { affected_items } } } → { data: { affected_items } }
  return json.data || json
}

/**
 * Get a single agent by ID
 */
export async function getAgent(agentId, orgId) {
  return wazuhFetch(`/agents/${agentId}`, {}, orgId)
}

/**
 * Register a new agent (pre-enrollment).
 * WAZ P8: POST /agents is not on the collector's proxy allowlist (lib/wazuhProxyGuard.js)
 * and no `quox wazuh` verb does it; enrolment happens through a governed deploy.
 */
export async function registerAgent(_name, _ip = 'any', _orgId) {
  return noCollectorRoute('Registering a Wazuh agent', 'the collector has no route for it; deploy the agent (held for approval) instead')
}

/**
 * Remove an agent. WAZ P8: the governed wazuh_agent_remove tool, the path
 * `quox wazuh remove` uses. It is held for a human approval; see requestAgentRemove.
 */
export async function removeAgent(agentId, orgId) {
  return requestAgentRemove(agentId, orgId)
}

/**
 * Get agent key for manual enrollment.
 * WAZ P8: /agents/:id/key was removed from the proxy allowlist (FND_01M62W4RTE8T95Y4DNDDGG73RW,
 * it returned a live enrolment key), so the dashboard does not read it.
 */
export async function getAgentKey(_agentId, _orgId) {
  return noCollectorRoute('Reading an agent enrolment key', 'the collector refuses it on purpose (it is a live secret)')
}

/**
 * LEGACY (WAZ P8): the dashboard now deploys through requestAgentDeploy(), the
 * governed wazuh_deploy_agent tool `quox wazuh deploy` uses (no browser-local config).
 *
 * Deploy Wazuh agent to a host via bastion SSH
 * This calls a collector endpoint that handles the two-hop SSH deployment
 */
export async function deployAgentToHost(hostname, hostIp, options = {}, orgId) {
  const config = getConfig()
  const headers = { 'Content-Type': 'application/json' }
  if (orgId) headers['X-Org-Id'] = orgId

  // Frontend pre-flight: if config has no wazuhHost, fail fast with a useful
  // dump so we can tell whether it's a save-side or read-side problem.
  if (!config.wazuhHost) {
    const lsKeys = []
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (k && (k.endsWith('plugin-configs') || k === 'quox-extensions-state')) lsKeys.push(k)
      }
    } catch { /* ignore */ }
    console.error('[Wazuh deploy] config.wazuhHost is empty. config keys:',
      Object.keys(config), 'localStorage keys with plugin config:', lsKeys)
    throw new Error(
      `Wazuh Server IP missing from saved config. localStorage has: ${lsKeys.join(', ') || '(none)'}. ` +
      `Open DevTools → Application → Local Storage and check the keys above for a "wazuh" entry with wazuhHost.`
    )
  }

  return fetch('/collector/api/v1/wazuh/deploy-agent', {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({
      hostname,
      hostIp,
      wazuhServer: config.wazuhHost || '',
      bastionHost: config.bastionHost || '',
      sshUser: options.sshUser || 'control',
      ...options,
    }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `Deploy failed: ${res.status}`)
    }
    return res.json()
  })
}

/**
 * Get persistent deploy history from server-side SQLite
 * @param {string} mode - 'latest' (one per host) or 'all' (full log)
 */
export async function getDeployHistory(mode = 'latest', orgId) {
  const headers = {}
  if (orgId) headers['X-Org-Id'] = orgId
  // WAZ P8: an error body is not data. A failed read throws; it is never "no deploys".
  const res = await fetch(`/collector/api/v1/wazuh/deploy-history?mode=${mode}`, { headers, credentials: 'include' })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || body.success === false || !Array.isArray(body.deploys)) {
    throw new Error(collectorErrorText('Deploy history failed', res.status, body))
  }
  return body
}

/**
 * Check agent deployment status on a host
 */
export async function checkAgentStatus(hostIp, orgId) {
  const headers = { 'Content-Type': 'application/json' }
  if (orgId) headers['X-Org-Id'] = orgId
  return fetch('/collector/api/v1/wazuh/agent-status', {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({ hostIp }),
  }).then(async (res) => {
    if (!res.ok) return { installed: false }
    return res.json()
  })
}

/**
 * Bulk deploy agents to multiple hosts
 */
export async function bulkDeployAgents(hosts, options = {}, orgId) {
  const headers = { 'Content-Type': 'application/json' }
  if (orgId) headers['X-Org-Id'] = orgId
  return fetch('/collector/api/v1/wazuh/deploy-bulk', {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({ hosts, ...options }),
  }).then(async (res) => {
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error(body.error || `Bulk deploy failed: ${res.status}`)
    }
    return res.json()
  })
}

// ── Alerts ───────────────────────────────────────────────

/**
 * Get recent alerts (from indexer via collector)
 */
export async function getAlerts(params = {}, orgId) {
  const query = new URLSearchParams({
    limit: '50',
    ...params,
  }).toString()
  const headers = {}
  if (orgId) headers['X-Org-Id'] = orgId
  const res = await fetch(`${COLLECTOR_BASE}/alerts${query ? `?${query}` : ''}`, { headers, credentials: 'include' })
  if (!res.ok) throw new Error(collectorErrorText('Alerts fetch failed', res.status, await res.json().catch(() => ({}))))
  const json = await res.json()
  // The route answers { success, data: [alert _source...], total }; anything else is an error, never "no alerts".
  if (!json || json.success === false || !Array.isArray(json.data)) {
    throw new Error(collectorErrorText('Alerts fetch failed', null, json && (json.message || json.error) ? json : { error: 'no alerts array' }))
  }
  return json
}

/**
 * Get alert summary (counts by severity, agent, rule).
 * WAZ P8: POST /alerts/summary is not on the proxy allowlist. The grouped view the
 * CLI shows is `quox wazuh triage`: use getTriage().
 */
export async function getAlertSummary(_params = {}, _orgId) {
  return noCollectorRoute('The alert summary', 'the collector has no route for it; use the triage view (GET /alerts/triage)')
}

// ── Vulnerability Detection ──────────────────────────────

/**
 * Get vulnerabilities for an agent (from Wazuh Indexer, not API — removed in 4.8+)
 */
export async function getVulnerabilities(agentId, params = {}, orgId) {
  const query = new URLSearchParams({
    agent_id: agentId,
    limit: '200',
    ...params,
  }).toString()
  const headers = {}
  if (orgId) headers['X-Org-Id'] = orgId
  const res = await fetch(`${COLLECTOR_BASE}/vulnerabilities?${query}`, { headers, credentials: 'include' })
  if (!res.ok) throw new Error(collectorErrorText('Vulnerabilities fetch failed', res.status, await res.json().catch(() => ({}))))
  const json = await res.json()
  if (!json || json.success === false || !Array.isArray(json.data)) {
    throw new Error(collectorErrorText('Vulnerabilities fetch failed', null, json && (json.message || json.error) ? json : { error: 'no vulnerabilities array' }))
  }
  return json
}

/**
 * Get last vulnerability scan info (deprecated in Wazuh 4.8+, returns stub)
 */
export async function getLastVulnScan(agentId, orgId) {
  // Vulnerability API removed in 4.8+; last_scan info is no longer available via REST
  return { data: { affected_items: [{ status: 'unknown' }] } }
}

// ── File Integrity (Syscheck) ────────────────────────────

/**
 * Get syscheck (FIM) results for an agent
 */
export async function getSyscheck(agentId, params = {}, orgId) {
  const query = new URLSearchParams(params).toString()
  return wazuhFetch(`/syscheck/${agentId}${query ? `?${query}` : ''}`, {}, orgId)
}

/**
 * Trigger a FIM scan on an agent.
 * WAZ P8: PUT /syscheck/:id is not on the proxy allowlist and no governed tool runs it.
 */
export async function triggerSyscheck(_agentId, _orgId) {
  return noCollectorRoute('Starting a FIM scan', 'the collector has no route for it; Wazuh runs syscheck on its own schedule')
}

// ── SCA (Compliance) ─────────────────────────────────────

/**
 * Get SCA policy results for an agent
 */
export async function getScaResults(agentId, orgId) {
  return wazuhFetch(`/sca/${agentId}`, {}, orgId)
}

/**
 * Get detailed checks for a specific SCA policy
 */
export async function getScaChecks(agentId, policyId, orgId) {
  return wazuhFetch(`/sca/${agentId}/checks/${policyId}`, {}, orgId)
}

// ── Active Response ──────────────────────────────────────

/**
 * LEGACY (WAZ P8): the dashboard now uses requestActiveResponse(), the governed
 * wazuh_active_response tool path `quox wazuh active-response` takes. This
 * dedicated route still files an inbox approval and is kept for its callers/tests.
 *
 * Trigger an active response on agent(s) via the HITL-gated collector route.
 * Returns 202 awaiting_approval with an inbox_item_id — the caller does NOT
 * see immediate execution. The HITL Inbox approval card runs the command on
 * approval and emits AEE evidence at every step.
 *
 * @param {string[]} agentList - Wazuh agent IDs (alphanumeric, ≤8 chars each)
 * @param {string} command - One of: firewall-block, host-isolate, restart-wazuh-agent
 * @param {string} reason - Justification (≥10 chars, shown on approval card)
 * @param {string[]} args - Optional command arguments (e.g. [srcip])
 * @param {string} orgId - Org context for the approval card
 * @returns {Promise<{success, status, inbox_item_id, message}>}
 */
export async function triggerActiveResponse(agentList, command, reason, args = [], orgId) {
  const agents = Array.isArray(agentList) ? agentList : [agentList]
  const headers = { 'Content-Type': 'application/json' }
  if (orgId) headers['X-Org-Id'] = orgId
  const res = await fetch('/collector/api/v1/wazuh/active-response', {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify({ agentList: agents, command, args, reason }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body.error || `Active response failed: ${res.status}`)
  }
  return res.json()
}

/** Allowlisted active-response commands matching the collector's enforcement list. */
export const ACTIVE_RESPONSE_COMMANDS = [
  { id: 'firewall-block',       label: 'Firewall Block (drop traffic from src IP)', requiresIp: true },
  { id: 'host-isolate',         label: 'Host Isolate (network-quarantine the agent host)', requiresIp: false },
  { id: 'restart-wazuh-agent',  label: 'Restart Wazuh Agent (force agent service restart)', requiresIp: false },
]

// ── Convenience ──────────────────────────────────────────

/**
 * Full status overview (manager + agents), judged exactly like `quox wazuh status`:
 * the same two routes (GET /manager/status, GET /agents?limit=500), the same
 * required/optional daemon sets, the same agent state counts.
 *
 * WAZ P8: a failed read THROWS. It used to resolve to an empty manager and zero
 * agents, which rendered an outage as "0 agents" (an error body is not data).
 */
export async function getOverview(orgId) {
  const [manager, agents] = await Promise.all([
    getManagerStatus(orgId),
    getAgents({ limit: '500' }, orgId),
  ])

  const daemonItems = manager?.data?.affected_items
  if (!Array.isArray(daemonItems)) throw new Error('Manager status returned an unexpected body (no affected_items)')
  const agentList = agents?.data?.affected_items
  if (!Array.isArray(agentList)) throw new Error('Agents list returned an unexpected body (no affected_items)')

  const daemons = daemonItems[0] && typeof daemonItems[0] === 'object' ? daemonItems[0] : {}
  const health = managerHealth(daemons)
  if (!health.names.length) throw new Error('Manager status returned no daemons')
  const counts = countAgentStates(agentList)
  const reportedTotal = agents?.data?.total_affected_items
  const totalAgents = Number.isFinite(reportedTotal) && reportedTotal > agentList.length ? reportedTotal : agentList.length

  return {
    manager: {
      daemons,
      healthy: health.healthy,
      stoppedCore: health.stoppedCore,
      stopped: health.stopped,
      running: health.running,
    },
    agents: {
      total: totalAgents,
      counted: agentList.length,
      active: counts.active,
      disconnected: counts.disconnected,
      neverConnected: counts.never_connected,
      pending: counts.pending,
      list: agentList,
    },
  }
}

// ── Stream WAZ P2.5 — Vault migration helper ─────────────────────────────────

/**
 * One-shot: read Wazuh credentials from localStorage (legacy config) and POST
 * them to the integrations API as a vault-stored credential.
 * Safe to call on repeated boots — returns { migrated: false, reason: 'already-migrated' }
 * after the first successful run.
 *
 * NOTE: This helper is exported but NOT auto-called from any view yet.
 *       Wiring into WazuhView is deferred to Stream WAZ P5.
 *
 * @param {string} orgId - The org to create the integration under.
 * @returns {Promise<{ migrated: boolean, reason?: string }>}
 */
/**
 * Check whether the minimum required Wazuh config is present.
 * Minimum = wazuhHost + wazuhPassword (port and user have safe defaults).
 * @returns {boolean}
 */
export function isWazuhConfigured() {
  const cfg = getConfig()
  return Boolean(cfg.wazuhHost && cfg.wazuhPassword)
}

export async function migrateLocalCredsToVault(orgId) {
  if (typeof localStorage === 'undefined' || !orgId) {
    return { migrated: false, reason: 'no-localstorage-or-org' };
  }
  // Prefer the canonical plugin-config store; fall back to the legacy state key.
  let cfg = {};
  try { cfg = getPluginConfig('wazuh') || {}; } catch { /* ignore */ }
  if (!cfg.wazuhPassword || !cfg.wazuhHost) {
    try {
      const state = JSON.parse(localStorage.getItem('quox-extensions-state') || '{}');
      cfg = state.wazuh?.config || cfg;
    } catch {
      return { migrated: false, reason: 'parse-error' };
    }
  }
  if (!cfg?.wazuhPassword || !cfg?.wazuhHost) {
    return { migrated: false, reason: 'no-creds-in-localstorage' };
  }
  if (cfg._migrated_to_vault) {
    return { migrated: false, reason: 'already-migrated' };
  }

  // Build base_url from host + port
  const port = cfg.wazuhPort || '55000';
  const base_url = `https://${cfg.wazuhHost}:${port}`;
  const username = cfg.wazuhUser || 'wazuh-wui';

  // POST to integrations API
  const res = await fetch(`/auth/api/orgs/${encodeURIComponent(orgId)}/integrations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      type: 'wazuh',
      name: 'Wazuh (migrated)',
      credentials: { base_url, username, password: cfg.wazuhPassword },
    }),
  });
  if (!res.ok) return { migrated: false, reason: `api-${res.status}` };

  // Mark migrated and clear the secret from the legacy localStorage shape so
  // we never read it again. The canonical 'plugin-configs' password field is
  // left in place for one release for users who haven't reloaded yet — Settings
  // UI will treat the vault entry as authoritative going forward.
  try {
    const state = JSON.parse(localStorage.getItem('quox-extensions-state') || '{}');
    if (state.wazuh?.config) {
      state.wazuh.config._migrated_to_vault = true;
      delete state.wazuh.config.wazuhPassword;
      localStorage.setItem('quox-extensions-state', JSON.stringify(state));
    }
  } catch { /* non-fatal */ }

  return { migrated: true };
}

// ── AGENT-OVERHAUL — server-side is the source of truth ─────────────────────
//
// WazuhSetupGate used to persist host/port/user/password with
// savePluginConfig('wazuh', ...) (localStorage 'plugin-configs' only — the
// secret never reached the server), while the runtime (collector's
// getWazuhToken) only ever read WAZUH_HOST/WAZUH_API_PASSWORD env vars. The
// two halves were disconnected. saveWazuhConfig() below is the one write
// path: it POSTs directly to the org's vault (services/auth
// integrationTypeRegistry's `wazuh` type — { base_url, username, password }),
// which is exactly what collector's getWazuhToken now resolves via
// resolveCredentialForAgent(orgId, 'argus', 'wazuh').

/**
 * Persist Wazuh credentials to the server-side vault (org integrations API).
 * The password is never written to localStorage — the vault is the sole
 * source of truth, consulted by both this saver and (server-side) by ARGUS.
 *
 * @param {string} orgId
 * @param {{ wazuhHost: string, wazuhApiPort?: string, wazuhUser?: string, wazuhPassword: string }} values
 * @returns {Promise<object>} the created credential record (no secret fields)
 * @throws {Error} when orgId is missing or the API call fails
 */
export async function saveWazuhConfig(orgId, values) {
  if (!orgId) throw new Error('saveWazuhConfig requires an orgId');
  const { wazuhHost, wazuhApiPort, wazuhUser, wazuhPassword } = values || {};
  const port = wazuhApiPort || '55000';
  const base_url = `https://${wazuhHost}:${port}`;

  const res = await csrfFetch(VAULT_CREATE(orgId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      integration_type: 'wazuh',
      label: 'Wazuh',
      is_default: true,
      credentials: {
        base_url,
        username: wazuhUser || 'wazuh-wui',
        password: wazuhPassword,
      },
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || `Failed to save Wazuh configuration (HTTP ${res.status})`);
  }

  return res.json();
}

/**
 * Server-side "is Wazuh configured?" check — queries the org's vault for an
 * existing `wazuh` credential rather than trusting a browser-local flag.
 * A fresh browser with empty localStorage must see the same answer as one
 * that configured Wazuh yesterday.
 *
 * @param {string} orgId
 * @param {(url: string, options?: object) => Promise<Response>} [authFetch] -
 *   AuthContext's authFetch (retries through token refresh on 401 — see
 *   #233). Falls back to plain fetch when not supplied (e.g. from a context
 *   without AuthProvider); callers that have authFetch available MUST pass
 *   it so an expired-token 401 isn't misread as "not configured".
 * @returns {Promise<boolean>}
 */
export async function checkWazuhConfiguredServer(orgId, authFetch) {
  if (!orgId) return false;
  const doFetch = authFetch || fetch;
  try {
    const res = await doFetch(`${VAULT_LIST(orgId)}?type=wazuh`, { credentials: 'include' });
    if (!res.ok) return false;
    const data = await res.json();
    return Array.isArray(data.credentials) && data.credentials.length > 0;
  } catch {
    return false;
  }
}

// ── WAZ P8: the CLI's routes, one client function per `quox wazuh` verb ─────
//
// Every function below calls the SAME collector route the matching CLI verb calls
// (cli/lib/api/endpoints/mon.js, cli/lib/commands/wazuh*.js). A non-2xx, a
// success:false body, or a body without the expected shape THROWS with the
// collector's own words: it is never rendered as an empty list.

const TOOLS_EXECUTE = '/collector/api/v1/tools/execute'
/** The CLI's SLOW_READS budget for a full-fleet CVE ranking and a report build (two indexer passes + feeds). */
export const WAZUH_SLOW_READ_MS = 180000

/**
 * One collector JSON call. Throws Error(message) with .status and .body on a
 * non-2xx or a success:false body; returns the parsed body otherwise.
 */
async function collectorJson(path, { method = 'GET', body, orgId, timeoutMs, label } = {}) {
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (orgId) headers['X-Org-Id'] = orgId
  const ctl = timeoutMs && typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null
  let res
  try {
    res = await fetch(`/collector${path}`, {
      method,
      headers,
      credentials: 'include',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(ctl ? { signal: ctl.signal } : {}),
    })
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(`${label || `${method} ${path}`} timed out after ${Math.round(timeoutMs / 1000)} s`)
    throw new Error(`${label || `${method} ${path}`} failed: ${err && err.message ? err.message : 'network error'}`)
  } finally {
    if (timer) clearTimeout(timer)
  }
  const json = await res.json().catch(() => null)
  if (!res.ok || !json || json.success === false) {
    const e = new Error(collectorErrorText(label || `${method} ${path}`, res.status, json || { error: 'the collector returned no JSON body' }))
    e.status = res.status
    e.body = json
    throw e
  }
  return json
}

/** Reject a body that lacks the field the CLI requires, with the collector's words if it has any. */
function requireShape(label, json, ok, what) {
  if (!ok) throw new Error(collectorErrorText(label, null, { error: (json && (json.message || json.error)) || what }))
  return json
}

/**
 * Run one governed Wazuh tool through POST /api/v1/tools/execute, the path every
 * `quox wazuh` write (and fim/sca) takes. A write is held for a human: the result
 * is { pending: true, approvalId } and NOTHING has run yet. The policy layer may
 * answer a held write with HTTP 403 + { pending, approvalId }; that is pending too.
 *
 * @returns {Promise<{ pending: boolean, approvalId: string|null, result: object, raw: object }>}
 */
export async function executeWazuhTool(tool, input, orgId) {
  const headers = { 'Content-Type': 'application/json' }
  if (orgId) headers['X-Org-Id'] = orgId
  const res = await fetch(TOOLS_EXECUTE, {
    method: 'POST',
    headers,
    credentials: 'include',
    // agent_id argus: every wazuh_* tool is in ARGUS's hat, so the call is never auto-delegated into prose.
    body: JSON.stringify({ tool_name: tool, input: input || {}, agent_id: 'argus', ...(orgId ? { org_id: orgId } : {}) }),
  })
  const data = await res.json().catch(() => null)
  const approvalId = toolPendingId(data)
  if (approvalId) return { pending: true, approvalId, result: toolResultOf(data), raw: data }
  if (!res.ok) {
    const e = new Error(collectorErrorText(`${tool} (POST /api/v1/tools/execute)`, res.status, data || {}))
    e.status = res.status
    e.body = data
    throw e
  }
  if (toolFailed(data)) throw new Error(toolErrorText(tool, data))
  return { pending: false, approvalId: null, result: toolResultOf(data), raw: data }
}

/**
 * Active response through the governed wazuh_active_response tool, exactly the
 * input `quox wazuh active-response` sends. Held for a human approval: the caller
 * must say "sent for approval", never "done".
 */
export async function requestActiveResponse(agentIds, command, reason, args = [], orgId) {
  const ids = (Array.isArray(agentIds) ? agentIds : [agentIds]).map(padAgentId).filter(Boolean)
  if (!ACTIVE_RESPONSE_COMMANDS.some((c) => c.id === command)) {
    throw new Error(`command must be one of: ${ACTIVE_RESPONSE_COMMANDS.map((c) => c.id).join(', ')}`)
  }
  if (!ids.length) throw new Error('at least one agent id is required')
  const why = String(reason || '').trim()
  if (why.length < 10) throw new Error('reason is required, at least 10 characters (the approver sees it)')
  const input = { command, agent_ids: ids, reason: why }
  const a = (Array.isArray(args) ? args : []).map((x) => String(x).trim()).filter(Boolean)
  if (a.length) input.args = a
  return executeWazuhTool('wazuh_active_response', input, orgId)
}

/** Remove an agent through the governed wazuh_agent_remove tool (`quox wazuh remove`). Held for approval. */
export async function requestAgentRemove(agentId, orgId) {
  const id = padAgentId(agentId)
  if (!id) throw new Error('agent id is required')
  return executeWazuhTool('wazuh_agent_remove', { agent_id: id }, orgId)
}

/**
 * Install the agent on one host through the governed wazuh_deploy_agent tool
 * (`quox wazuh deploy <host> --ip`). hostname and host_ip are both required. Held for approval.
 */
export async function requestAgentDeploy({ hostname, hostIp, sshUser, sshPort } = {}, orgId) {
  if (!hostname || !hostIp) throw new Error('hostname and host address are both required')
  const input = { hostname: String(hostname), host_ip: String(hostIp) }
  if (sshUser) input.ssh_user = String(sshUser)
  if (sshPort) input.ssh_port = Number(sshPort)
  return executeWazuhTool('wazuh_deploy_agent', input, orgId)
}

/** FIM (syscheck) for one agent through the wazuh_fim read tool (`quox wazuh fim --agent`). */
export async function getFim(agentId, { limit = 20, file, search } = {}, orgId) {
  const input = { agent_id: padAgentId(agentId), limit: Number(limit) || 20 }
  if (file) input.file = file
  if (search) input.search = search
  const { result } = await executeWazuhTool('wazuh_fim', input, orgId)
  const list = ['events', 'files', 'items', 'affected_items'].map((k) => result[k]).find(Array.isArray)
  if (!list) throw new Error('wazuh_fim returned an unexpected body (no events)')
  return { events: list, total: Number.isFinite(Number(result.total)) ? Number(result.total) : list.length }
}

/** SCA policies (and with policyId, that policy's failed checks) through the wazuh_sca read tool (`quox wazuh sca`). */
export async function getSca(agentId, { policyId, limit } = {}, orgId) {
  const input = { agent_id: padAgentId(agentId) }
  if (policyId) input.policy_id = policyId
  if (limit) input.limit = Number(limit)
  const { result } = await executeWazuhTool('wazuh_sca', input, orgId)
  if (!Array.isArray(result.policies)) throw new Error('wazuh_sca returned an unexpected body (no policies)')
  return { policies: result.policies, failedChecks: Array.isArray(result.failed_checks) ? result.failed_checks : null, failedTotal: result.failed_total ?? null }
}

/** `quox wazuh triage`: GET /api/v1/wazuh/alerts/triage { since, level, limit } -> { window, min_level, groups, total_alerts }. */
export async function getTriage({ since, level, limit } = {}, orgId) {
  const q = new URLSearchParams()
  if (since) q.set('since', String(since))
  if (level !== undefined && level !== null && level !== '') q.set('level', String(level))
  if (limit) q.set('limit', String(limit))
  const qs = q.toString()
  const label = 'Triage (GET /api/v1/wazuh/alerts/triage)'
  const json = await collectorJson(`/api/v1/wazuh/alerts/triage${qs ? `?${qs}` : ''}`, { orgId, label })
  return requireShape(label, json, Array.isArray(json.groups), 'no groups array')
}

/** `quox wazuh coverage`: GET /api/v1/wazuh/coverage -> { summary, missing_agent, disconnected, no_vuln_inventory, unknown_to_fleet, fleet_error?, vuln_error? }. */
export async function getCoverage(orgId) {
  const label = 'Coverage (GET /api/v1/wazuh/coverage)'
  const json = await collectorJson('/api/v1/wazuh/coverage', { orgId, label })
  return requireShape(label, json, json.summary && typeof json.summary === 'object', 'no summary')
}

/**
 * `quox wazuh vulns --priority`: GET /api/v1/wazuh/vulnerabilities/priority
 * { limit, kev_only, agent_id | agent_name } -> { summary, coverage, items }. Up to 180 s.
 */
export async function getVulnPriority({ limit, kevOnly, agent } = {}, orgId) {
  const q = new URLSearchParams()
  if (limit) q.set('limit', String(limit))
  if (kevOnly) q.set('kev_only', 'true')
  if (agent) {
    if (/^\d+$/.test(String(agent))) q.set('agent_id', padAgentId(agent))
    else q.set('agent_name', String(agent))
  }
  const qs = q.toString()
  const label = 'Exploit priority (GET /api/v1/wazuh/vulnerabilities/priority)'
  const json = await collectorJson(`/api/v1/wazuh/vulnerabilities/priority${qs ? `?${qs}` : ''}`, { orgId, label, timeoutMs: WAZUH_SLOW_READ_MS })
  return requireShape(label, json, Array.isArray(json.items) && json.summary, 'no items array')
}

/** `quox wazuh incidents [--open --since --limit]`: GET /api/v1/wazuh/incidents -> { incidents }. */
export async function listIncidents({ open, since, limit } = {}, orgId) {
  const q = []
  if (open) q.push('open=1')
  if (since) q.push(`since=${encodeURIComponent(since)}`)
  if (limit) q.push(`limit=${encodeURIComponent(limit)}`)
  const label = 'Incidents (GET /api/v1/wazuh/incidents)'
  const json = await collectorJson(`/api/v1/wazuh/incidents${q.length ? `?${q.join('&')}` : ''}`, { orgId, label })
  return requireShape(label, json, Array.isArray(json.incidents), 'no incidents array')
}

/** `quox wazuh incidents show <id>`: GET /api/v1/wazuh/incidents/:id -> { incident }. */
export async function getIncident(id, orgId) {
  const label = `Incident ${id} (GET /api/v1/wazuh/incidents/:id)`
  const json = await collectorJson(`/api/v1/wazuh/incidents/${encodeURIComponent(id)}`, { orgId, label })
  return requireShape(label, json, json.incident && typeof json.incident === 'object', 'no incident')
}

/** `quox wazuh incidents close <id> --reason`: POST /api/v1/wazuh/incidents/:id/close { reason } -> { incident }. */
export async function closeIncident(id, reason, orgId) {
  const why = String(reason || '').trim()
  if (!why) throw new Error('a reason is required (what you found, for the record)')
  const label = `Close incident ${id} (POST /api/v1/wazuh/incidents/:id/close)`
  const json = await collectorJson(`/api/v1/wazuh/incidents/${encodeURIComponent(id)}/close`, { method: 'POST', body: { reason: why }, orgId, label })
  return requireShape(label, json, json.incident && typeof json.incident === 'object', 'no incident')
}

/**
 * `quox wazuh incidents diagnose <id>`: POST /api/v1/wazuh/incidents/:id/diagnose -> { incident } with
 * incident.diagnosis { status, host, checks[{name,status,ok,detail,lines?,approval_id?}], summary }.
 * Off-allowlist reads come back as needs_approval with their approval ids; they have NOT run.
 */
export async function diagnoseIncident(id, orgId) {
  const label = `Diagnose incident ${id} (POST /api/v1/wazuh/incidents/:id/diagnose)`
  const json = await collectorJson(`/api/v1/wazuh/incidents/${encodeURIComponent(id)}/diagnose`, { method: 'POST', body: {}, orgId, label })
  return requireShape(label, json, json.incident && json.incident.diagnosis, 'no diagnosis')
}

/**
 * `quox wazuh incidents escalate <id> [--engagement]`: POST /api/v1/wazuh/incidents/:id/escalate
 * { engagement? } -> { engagement, created_engagement, finding, incident }.
 */
export async function escalateIncident(id, engagement, orgId) {
  const body = engagement && String(engagement).trim() ? { engagement: String(engagement).trim() } : {}
  const label = `Escalate incident ${id} (POST /api/v1/wazuh/incidents/:id/escalate)`
  const json = await collectorJson(`/api/v1/wazuh/incidents/${encodeURIComponent(id)}/escalate`, { method: 'POST', body, orgId, label })
  return requireShape(label, json, json.finding && json.engagement, 'no finding')
}

/**
 * WAZ P11: the linked governance incident's lifecycle, through the SAME witnessed route the CLI uses
 * (`quox monitoring incidents claim|status` -> POST /governance/incidents/:id/transition). Org comes from the signed-in
 * person on the collector, never the body; claim is self only. -> { incident, transition, witnessed }.
 */
async function transitionGovernanceIncident(govId, body, verb) {
  const label = `${verb} governance incident ${govId} (POST /governance/incidents/:id/transition)`
  const json = await collectorJson(`/governance/incidents/${encodeURIComponent(govId)}/transition`, { method: 'POST', body, label })
  return requireShape(label, json, json.incident && typeof json.incident === 'object', 'no incident')
}

/** `quox monitoring incidents claim <id>`: assigns it to you; open moves to investigating. */
export async function claimGovernanceIncident(govId) {
  return transitionGovernanceIncident(govId, { assigned_to: 'me' }, 'Claim')
}

/** `quox monitoring incidents status <id> <status> [--resolution]`: checked the same way the CLI checks it first. */
export async function moveGovernanceIncident(govId, status, resolution) {
  const bad = govMoveError(status, resolution)
  if (bad) throw new Error(bad)
  const r = typeof resolution === 'string' ? resolution.trim() : ''
  return transitionGovernanceIncident(govId, r ? { status, resolution: r } : { status }, 'Move')
}

/** `quox wazuh report list`: GET /api/v1/wazuh/reports -> { reports }. */
export async function listReports(orgId) {
  const label = 'Reports (GET /api/v1/wazuh/reports)'
  const json = await collectorJson('/api/v1/wazuh/reports', { orgId, label })
  return requireShape(label, json, Array.isArray(json.reports), 'no reports array')
}

/** `quox wazuh report generate [--agent]`: POST /api/v1/wazuh/reports { agent? } (up to 180 s) -> signed report. */
export async function generateReport({ agent } = {}, orgId) {
  const body = agent ? { agent: String(agent) } : {}
  const label = 'Generate report (POST /api/v1/wazuh/reports)'
  const json = await collectorJson('/api/v1/wazuh/reports', { method: 'POST', body, orgId, label, timeoutMs: WAZUH_SLOW_READ_MS })
  return requireShape(label, json, json.report && json.signature, 'no report')
}

/** `quox wazuh report show <id>`: GET /api/v1/wazuh/reports/:id -> the stored signed report. */
export async function getReport(id, orgId) {
  const label = `Report ${id} (GET /api/v1/wazuh/reports/:id)`
  const json = await collectorJson(`/api/v1/wazuh/reports/${encodeURIComponent(id)}`, { orgId, label })
  return requireShape(label, json, json.report && json.signature, 'no report')
}

/** `quox wazuh report verify <id>`: GET /api/v1/wazuh/reports/:id/verify -> { valid, hash_ok, binding_ok, signature_ok, key_source, trust_anchored, reason? }. */
export async function verifyReport(id, orgId) {
  const label = `Verify report ${id} (GET /api/v1/wazuh/reports/:id/verify)`
  const json = await collectorJson(`/api/v1/wazuh/reports/${encodeURIComponent(id)}/verify`, { orgId, label })
  return requireShape(label, json, typeof json.valid === 'boolean', 'no verdict')
}

/** `quox wazuh hooks list`: GET /api/v1/wazuh/hooks -> { hooks }. Never carries a secret (hashes only, server-side). */
export async function listHooks(orgId) {
  const label = 'Alert hooks (GET /api/v1/wazuh/hooks)'
  const json = await collectorJson('/api/v1/wazuh/hooks', { orgId, label })
  return requireShape(label, json, Array.isArray(json.hooks), 'no hooks array')
}

export default {
  getManagerStatus,
  getManagerInfo,
  getManagerStats,
  getManagerLogs,
  getAgents,
  getAgent,
  registerAgent,
  removeAgent,
  getAgentKey,
  deployAgentToHost,
  checkAgentStatus,
  bulkDeployAgents,
  getDeployHistory,
  getAlerts,
  getAlertSummary,
  getVulnerabilities,
  getLastVulnScan,
  getSyscheck,
  triggerSyscheck,
  getScaResults,
  getScaChecks,
  triggerActiveResponse,
  getOverview,
  migrateLocalCredsToVault,
  saveWazuhConfig,
  checkWazuhConfiguredServer,
  executeWazuhTool,
  requestActiveResponse,
  requestAgentRemove,
  requestAgentDeploy,
  getFim,
  getSca,
  getTriage,
  getCoverage,
  getVulnPriority,
  listIncidents,
  getIncident,
  closeIncident,
  diagnoseIncident,
  escalateIncident,
  listReports,
  generateReport,
  getReport,
  verifyReport,
  listHooks,
}
