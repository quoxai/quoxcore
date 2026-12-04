/**
 * QuoxBastion Client
 *
 * Service client for interacting with QuoxBastion API.
 * Used by QuoxCORE dashboard and agents (CIPHER, DAEDALUS).
 */

import {
  logHostAdded, logHostUpdated, logHostRemoved,
  logCommandExecuted, logRegistryImported,
  logKeyGenerated, logKeyDeployed, logKeyRevoked,
  logSudoSetup, logToolRun,
} from './infraAudit'

// SECURITY FIX C3: this client used to fetch a raw BASTION_API_TOKEN from
// the collector, cache it in localStorage, and send it as a Bearer header
// directly to the bastion host — giving every authenticated dashboard
// session a fleet-admin bastion credential. The token now never leaves the
// server. All calls go through the collector's bastion proxy
// (`/collector/api/v1/bastion/proxy/*`), which injects the token
// server-side and authorizes the call by the caller's dashboard role.
// Auth to the collector itself is via session cookie (`credentials: 'include'`).

// Default configuration — hits the collector's bastion proxy, not the
// bastion host directly.
const DEFAULT_CONFIG = {
  baseUrl: '/collector/api/v1/bastion/proxy',
  timeout: 30000
}

let config = { ...DEFAULT_CONFIG }

/**
 * Configure the client (e.g. override baseUrl). Token configuration is
 * intentionally no longer supported — the browser never holds a bastion
 * token; the collector proxy injects it server-side.
 * @param {Object} options - Configuration options (e.g. { baseUrl })
 */
export function configure(options) {
  const { token, ...rest } = options || {}
  config = { ...config, ...rest }
}

/**
 * @deprecated No-op. The bastion token is never held by the frontend —
 * the collector proxy injects it server-side. Kept as a no-op so older
 * call sites don't throw while they're cleaned up.
 */
export function configureBastionToken() {
  return false
}

/**
 * Make an API request
 * @param {string} path - API path
 * @param {Object} options - Fetch options
 * @returns {Promise<Object>} - Response data
 */
async function request(path, options = {}) {
  // baseUrl already points at the collector's bastion proxy, which forwards
  // to `${BASTION_URL}/api/v1${subpath}` — so the subpath here must be the
  // bare bastion path (e.g. '/hosts'), NOT prefixed with '/api/v1' again.
  const url = `${config.baseUrl}${path}`

  const headers = {
    'Content-Type': 'application/json',
    ...options.headers
  }

  const { timeoutMs, ...fetchOptions } = options
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs || config.timeout)

  try {
    const response = await fetch(url, {
      ...fetchOptions,
      headers,
      credentials: 'include',
      signal: controller.signal
    })

    clearTimeout(timeoutId)

    // Get response text first to handle empty responses
    const text = await response.text()

    if (!response.ok) {
      // Rate-limited — service is up but throttling, don't throw
      if (response.status === 429) {
        return { _rate_limited: true }
      }
      // Try to parse error JSON, fallback to status text
      let errorMessage = `HTTP ${response.status}`
      if (text) {
        try {
          const error = JSON.parse(text)
          errorMessage = error.error || error.message || errorMessage
        } catch {
          // Strip HTML tags (e.g. nginx error pages) for clean display
          const cleaned = text.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
          errorMessage = cleaned ? cleaned.slice(0, 100) : errorMessage
        }
      }
      throw new Error(errorMessage)
    }

    // Handle empty success responses
    if (!text) {
      return {}
    }

    // Parse JSON response
    try {
      return JSON.parse(text)
    } catch {
      throw new Error(`Invalid JSON response: ${text.slice(0, 100)}`)
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('Request timed out')
    }
    // Improve connection error messages
    if (err.message === 'Failed to fetch' || err.code === 'ECONNREFUSED') {
      throw new Error('QuoxBastion server is not reachable. Make sure it is running on your bastion host.')
    }
    throw err
  }
}

// ============ Host Operations ============

/**
 * List all hosts
 * @returns {Promise<Array>} - List of hosts
 */
export async function listHosts() {
  const data = await request('/hosts')
  return data.hosts || []
}

/**
 * Get a specific host
 * @param {string} id - Host ID or alias
 * @returns {Promise<Object>} - Host details
 */
export async function getHost(id) {
  return await request(`/hosts/${encodeURIComponent(id)}`)
}

/**
 * Add a new host
 * @param {Object} host - Host data
 * @returns {Promise<Object>} - Created host
 */
export async function addHost(host) {
  const result = await request('/hosts', {
    method: 'POST',
    body: JSON.stringify(host)
  })
  logHostAdded(host)
  return result
}

/**
 * Update a host
 * @param {string} id - Host ID
 * @param {Object} updates - Fields to update
 * @returns {Promise<Object>} - Updated host
 */
export async function updateHost(id, updates) {
  const result = await request(`/hosts/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(updates)
  })
  logHostUpdated(id, updates)
  return result
}

/**
 * Remove a host
 * @param {string} id - Host ID
 * @returns {Promise<void>}
 */
export async function removeHost(id) {
  await request(`/hosts/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  })
  logHostRemoved(id)
}

// ============ Group Operations ============

/**
 * List all groups
 * @returns {Promise<Array>} - List of group names
 */
export async function listGroups() {
  const data = await request('/groups')
  return data.groups || []
}

/**
 * List hosts in a group
 * @param {string} group - Group name
 * @returns {Promise<Array>} - List of hosts
 */
export async function listGroupHosts(group) {
  const data = await request(`/groups/${encodeURIComponent(group)}/hosts`)
  return data.hosts || []
}

// ============ Execution ============

// BASTION-HARDEN P3 (quoxbastion#40): the browser waits for an exec as long as the exec itself may run
// (Bastion's `timeout`, seconds) plus a margin, never less than the default request timeout and never more
// than the collector proxy's hard cap. A fixed 30s wait reported long approved commands as failed.
const EXEC_WAIT_MARGIN_MS = 20000
const EXEC_WAIT_MAX_MS = 15 * 60 * 1000

function execWaitMs(timeoutSecs) {
  const secs = Number(timeoutSecs)
  if (!Number.isFinite(secs) || secs <= 0) return config.timeout
  return Math.min(EXEC_WAIT_MAX_MS, Math.max(config.timeout, Math.round(secs * 1000) + EXEC_WAIT_MARGIN_MS))
}

/**
 * Execute a command on one or more hosts
 * @param {Object} options - Execution options
 * @param {string[]} options.targets - Target host IDs
 * @param {string} options.group - Target group (alternative to targets)
 * @param {string} options.command - Command to execute
 * @param {number} options.timeout - Execution timeout in seconds
 * @param {string} [options.approvalItemId] - Inbox item id of an APPROVED bastion request. Sent to the
 *   collector proxy, which checks it is a fresh approval in the caller's org for this exact command and
 *   host and mints the X-Bastion-Approval-Grant itself. The browser never sends or holds a grant.
 * @returns {Promise<Array>} - Execution results
 */
export async function execCommand({ targets, group, command, timeout = 60, approvalItemId = null }) {
  const requestBody = {
    targets,
    group,
    command,
    timeout,
    parallel: true
  }
  if (approvalItemId) {
    requestBody.approval_item_id = approvalItemId
  }

  const data = await request('/exec', {
    method: 'POST',
    body: JSON.stringify(requestBody),
    timeoutMs: execWaitMs(timeout)
  })
  logCommandExecuted(targets || group, command)
  return data.results || []
}

/**
 * Execute a command on a single host
 * @param {string} hostId - Host ID
 * @param {string} command - Command to execute
 * @returns {Promise<Object>} - Execution result
 */
export async function execOnHost(hostId, command) {
  const results = await execCommand({ targets: [hostId], command })
  return results[0]
}

/**
 * Execute a command on all hosts in a group
 * @param {string} group - Group name
 * @param {string} command - Command to execute
 * @returns {Promise<Array>} - Execution results
 */
export async function execOnGroup(group, command) {
  return await execCommand({ group, command })
}

// ============ Approvals (auth service, org-scoped) ============

// Reached through the same /api/orgs proxy every org-scoped auth call uses (cookie auth + CSRF).
async function defaultAuthFetch(path, options = {}) {
  const csrfMatch = typeof document !== 'undefined' ? document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/) : null
  const headers = { ...options.headers }
  if (csrfMatch) headers['X-CSRF-Token'] = csrfMatch[1]
  if (!headers['Content-Type'] && options.body) headers['Content-Type'] = 'application/json'
  return fetch(path, { ...options, credentials: 'include', headers })
}

function requireOrg(orgId) {
  if (!orgId || typeof orgId !== 'string' || orgId === 'default') {
    throw new Error('A signed-in organization is required to request or check a Bastion approval')
  }
  return encodeURIComponent(orgId)
}

async function approvalsCall(path, options, authFetch) {
  const doFetch = authFetch || defaultAuthFetch
  const response = await doFetch(path, options)
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error((data && (data.error || data.message)) || `HTTP ${response.status}`)
  }
  return data
}

/**
 * Execute an APPROVED command on a single host. Only the approval's inbox item id is sent; the collector
 * mints the Bastion grant for exactly this command and host, once.
 * @param {string} hostId - Host ID (must be the host the approval names)
 * @param {string} command - Command (must be the exact command the approval names)
 * @param {string} approvalItemId - inbox_item_id returned by requestCommandApproval
 * @param {Object} [options] - { timeout } in seconds
 * @returns {Promise<Object>} - Execution result
 */
export async function execApprovedOnHost(hostId, command, approvalItemId, { timeout = 60 } = {}) {
  if (!approvalItemId) {
    throw new Error('An approval id is required to run an approved command')
  }
  const results = await execCommand({ targets: [hostId], command, timeout, approvalItemId })
  return results[0] || null
}

/**
 * Check the status of a command approval request
 * @param {string} orgId - Organization ID (the signed-in org)
 * @param {string} approvalId - Approval request ID
 * @param {Object} [options] - { authFetch }
 * @returns {Promise<Object>} - Approval object; status is 'pending', 'approved', 'denied', 'expired' or 'cancelled'
 */
export async function checkApprovalStatus(orgId, approvalId, { authFetch } = {}) {
  const org = requireOrg(orgId)
  if (!approvalId) {
    throw new Error('Approval ID is required')
  }
  return approvalsCall(`/api/orgs/${org}/bastion/approvals/${encodeURIComponent(approvalId)}`, { method: 'GET' }, authFetch)
}

/**
 * Request approval for a command execution
 * @param {string} orgId - Organization ID (the signed-in org)
 * @param {string} hostId - Host ID where command will be executed
 * @param {string} hostName - Human-readable host name
 * @param {string} command - Command to be executed
 * @param {Object} [options] - { authFetch }
 * @returns {Promise<Object>} - { approval_id, inbox_item_id, status, expires_at, ... }
 */
export async function requestCommandApproval(orgId, hostId, hostName, command, { authFetch } = {}) {
  const org = requireOrg(orgId)
  if (!hostId || !command) {
    throw new Error('Host ID and command are required')
  }
  return approvalsCall(`/api/orgs/${org}/bastion/request-approval`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command, host_id: hostId, host_name: hostName || hostId })
  }, authFetch)
}

const FINAL_APPROVAL_STATES = new Set(['approved', 'denied', 'rejected', 'expired', 'cancelled'])

/**
 * Poll for approval status until it reaches a final state, or give up
 * @param {string} orgId - Organization ID
 * @param {string} approvalId - Approval request ID
 * @param {Object} [options] - { interval=2000, maxAttempts=30, onStatus, authFetch, isCancelled }
 * @returns {Promise<Object>} - Final approval status
 */
export async function pollApprovalStatus(orgId, approvalId, options = {}) {
  const {
    interval = 2000,
    maxAttempts = 30,
    onStatus = null,
    authFetch,
    isCancelled = null
  } = options

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (isCancelled && isCancelled()) throw new Error('Approval polling cancelled')
    const status = await checkApprovalStatus(orgId, approvalId, { authFetch })
    if (onStatus) onStatus(status, attempt, maxAttempts)
    if (FINAL_APPROVAL_STATES.has(status.status)) return status
    if (attempt < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, interval))
    }
  }

  throw new Error('Approval polling timed out')
}

// ============ Health & Status ============

/**
 * Check API health
 * @returns {Promise<Object>} - Health status
 */
export async function checkHealth() {
  return await request('/health?diag=true')
}

/**
 * Get fleet summary
 * @returns {Promise<Object>} - Fleet statistics
 */
export async function getFleetSummary() {
  const hosts = await listHosts()
  const groups = await listGroups()

  const healthCounts = hosts.reduce((acc, h) => {
    const health = h.status?.health || 'unknown'
    acc[health] = (acc[health] || 0) + 1
    return acc
  }, {})

  return {
    totalHosts: hosts.length,
    groups,
    groupCount: groups.length,
    health: healthCounts,
    hosts
  }
}

// ============ Import/Export ============

/**
 * Export the full registry
 * @returns {Promise<Object>} - Full registry data
 */
export async function exportRegistry() {
  return await request('/registry')
}

/**
 * Import hosts into the registry
 * @param {Object} registry - Registry data
 * @param {string} mode - 'merge' or 'replace'
 * @returns {Promise<void>}
 */
export async function importRegistry(registry, mode = 'merge') {
  await request('/registry/import', {
    method: 'POST',
    body: JSON.stringify({ registry, mode })
  })
  logRegistryImported(mode)
}

// ============ Convenience Functions ============

/**
 * Resolve a hostname or alias to a host object
 * @param {string} nameOrAlias - Host ID or alias
 * @returns {Promise<Object|null>} - Host or null if not found
 */
export async function resolveHost(nameOrAlias) {
  try {
    return await getHost(nameOrAlias)
  } catch {
    return null
  }
}

/**
 * Ping all hosts to check connectivity
 * @returns {Promise<Array>} - Ping results with latency
 */
export async function pingHosts() {
  const data = await request('/ping')
  return data.results || []
}

/**
 * Check if a host is reachable (via exec)
 * @param {string} hostId - Host ID
 * @returns {Promise<boolean>} - True if reachable
 */
export async function pingHost(hostId) {
  try {
    const result = await execOnHost(hostId, 'echo pong')
    return result.exit_code === 0 && result.stdout.trim() === 'pong'
  } catch {
    return false
  }
}

// ============================================================
// Tools Registry
// ============================================================

/**
 * List all registered tools
 * @param {string} [category] - Optional category filter
 * @returns {Promise<Array>} - Array of tool definitions
 */
export async function listTools(category) {
  const path = category ? `/tools?category=${encodeURIComponent(category)}` : '/tools'
  const data = await request(path)
  return data.tools || data || []
}

/**
 * Get a specific tool by ID
 * @param {string} id - Tool ID
 * @returns {Promise<Object>} - Tool definition
 */
export async function getTool(id) {
  return request(`/tools/${encodeURIComponent(id)}`)
}

/**
 * Run a tool on target hosts
 * @param {Object} params - Run params
 * @param {string} params.tool_id - Tool ID
 * @param {Array<string>} [params.hosts] - Target host IDs
 * @param {string} [params.group] - Target group name
 * @param {boolean} [params.all] - Target all hosts
 * @param {Object} [params.params] - Tool parameters
 * @param {boolean} [params.dry_run] - Dry run mode
 * @returns {Promise<Object>} - Tool run result
 */
export async function runTool(params) {
  const result = await request('/tools/run', {
    method: 'POST',
    body: JSON.stringify(params)
  })
  logToolRun(params)
  return result
}

// ============================================================
// SSH Key Management
// ============================================================

/**
 * List all managed SSH keys
 * @returns {Promise<Array>} - Array of key info objects
 */
export async function listKeys() {
  const data = await request('/keys')
  return data.keys || data || []
}

/**
 * Get a specific key by ID
 * @param {string} id - Key ID
 * @returns {Promise<Object>} - Key info
 */
export async function getKey(id) {
  return request(`/keys/${encodeURIComponent(id)}`)
}

/**
 * Generate a new SSH keypair
 * @param {Object} params - Generation params
 * @param {string} params.name - Key name
 * @param {string} [params.comment] - Key comment
 * @returns {Promise<Object>} - Generated key info
 */
export async function generateKey(params) {
  const result = await request('/keys/generate', {
    method: 'POST',
    body: JSON.stringify(params)
  })
  logKeyGenerated(params)
  return result
}

/**
 * Deploy a key to hosts
 * @param {Object} params - Deploy params
 * @param {string} params.key_id - Key ID
 * @param {Array<string>} [params.hosts] - Target host IDs
 * @param {string} [params.group] - Target group name
 * @returns {Promise<Object>} - Deploy result
 */
export async function deployKey(params) {
  const result = await request('/keys/deploy', {
    method: 'POST',
    body: JSON.stringify(params)
  })
  logKeyDeployed(params)
  return result
}

/**
 * Revoke (delete) a managed key
 * @param {string} id - Key ID
 * @returns {Promise<Object>} - Revoke result
 */
export async function revokeKey(id) {
  const result = await request(`/keys/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  })
  logKeyRevoked(id)
  return result
}

/**
 * Setup passwordless sudo on hosts
 * @param {Object} params - Setup params
 * @param {Array<string>} [params.hosts] - Target host IDs
 * @param {string} [params.group] - Target group name
 * @param {string} [params.user] - User for sudo setup
 * @returns {Promise<Object>} - Setup result
 */
export async function setupSudo(params) {
  const result = await request('/sudo/setup', {
    method: 'POST',
    body: JSON.stringify(params)
  })
  logSudoSetup(params)
  return result
}

// ============================================================
// Audit Log
// ============================================================

/**
 * Query the audit log
 * @param {Object} [filters] - Query filters
 * @param {string} [filters.type] - Event type filter
 * @param {string} [filters.since] - ISO date string
 * @param {string} [filters.until] - ISO date string
 * @param {string} [filters.search] - Free text search
 * @param {string} [filters.token] - Token name filter
 * @param {number} [filters.offset] - Pagination offset
 * @param {number} [filters.limit] - Max results (default 100)
 * @returns {Promise<Object>} - { events, total, offset, limit }
 */
export async function queryAuditLog(filters = {}) {
  const params = new URLSearchParams()
  if (filters.type) params.set('type', filters.type)
  if (filters.since) params.set('since', filters.since)
  if (filters.until) params.set('until', filters.until)
  if (filters.search) params.set('search', filters.search)
  if (filters.token) params.set('token', filters.token)
  if (filters.offset) params.set('offset', String(filters.offset))
  if (filters.limit) params.set('limit', String(filters.limit))

  const query = params.toString()
  return request(`/audit${query ? '?' + query : ''}`)
}

// ============================================================
// Fleet Metrics
// ============================================================

/**
 * Get fleet metrics summary
 * @returns {Promise<Object>} - { total, healthy, unhealthy, unknown, groups }
 */
export async function getFleetMetrics() {
  return request('/metrics')
}

// Default export
export default {
  configure,
  listHosts,
  getHost,
  addHost,
  updateHost,
  removeHost,
  listGroups,
  listGroupHosts,
  execCommand,
  execOnHost,
  execOnGroup,
  execApprovedOnHost,
  checkApprovalStatus,
  requestCommandApproval,
  pollApprovalStatus,
  checkHealth,
  getFleetSummary,
  exportRegistry,
  importRegistry,
  resolveHost,
  pingHosts,
  pingHost,
  listTools,
  getTool,
  runTool,
  listKeys,
  getKey,
  generateKey,
  deployKey,
  revokeKey,
  setupSudo,
  queryAuditLog,
  getFleetMetrics,
  configureBastionToken
}
