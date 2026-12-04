/**
 * Uptime Kuma Client Service
 * Uses server-side cached endpoints for instant page loads.
 * The collector fetches from Kuma, caches results, and serves them.
 */

const STATUS_API = '/collector/api/v1/monitoring/uptime-kuma/status'

/**
 * Fetch all configured status pages from the collector's monitoring config.
 * @returns {Promise<Array<{slug: string, label: string}>>} Array of status pages
 */
export async function getConfiguredPages(orgId) {
  try {
    const headers = {}
    if (orgId) headers['X-Org-Id'] = orgId
    const resp = await fetch('/collector/api/v1/monitoring/config', { headers, credentials: 'include' })
    const data = await resp.json()
    const kumaConfig = data.services?.['uptime-kuma']
    if (kumaConfig?.statusPages?.length) return kumaConfig.statusPages
    // Backwards compat: single slug
    if (kumaConfig?.statusPageSlug) return [{ slug: kumaConfig.statusPageSlug, label: kumaConfig.statusPageSlug }]
    return []
  } catch {
    return []
  }
}

/**
 * Remove a status page from the config.
 * @param {string} slug - The slug to remove
 * @returns {Promise<object>} Result with remaining pages
 */
export async function removeStatusPage(slug, orgId) {
  try {
    const headers = {}
    if (orgId) headers['X-Org-Id'] = orgId
    const resp = await fetch(`/collector/api/v1/monitoring/config/uptime-kuma/status-page/${slug}`, { method: 'DELETE', headers, credentials: 'include' })
    return await resp.json()
  } catch (error) {
    return { success: false, error: error.message }
  }
}

/**
 * Get status for a slug — returns cached data first, optionally refreshes.
 * @param {string} slug - Status page slug (required)
 * @param {object} opts
 * @param {boolean} opts.refresh - Force fresh fetch from Kuma
 * @returns {Promise<object>} Status data with cached/scannedAt metadata
 */
export async function getStatus(slug, { refresh = false } = {}, orgId) {
  try {
    // If no slug provided, fetch first configured page
    let targetSlug = slug
    if (!targetSlug) {
      const pages = await getConfiguredPages(orgId)
      if (pages.length === 0) {
        return {
          success: false,
          needsStatusPage: true,
          error: 'No status page configured.'
        }
      }
      targetSlug = pages[0].slug
    }

    const url = `${STATUS_API}/${targetSlug}${refresh ? '?refresh=true' : ''}`
    const headers = {}
    if (orgId) headers['X-Org-Id'] = orgId
    const resp = await fetch(url, { headers, credentials: 'include', signal: AbortSignal.timeout(refresh ? 15000 : 5000) })
    const data = await resp.json()

    if (!data.success) {
      return {
        success: false,
        needsSetup: true,
        error: data.error || 'Uptime Kuma not reachable',
        setupHint: 'Configure your Uptime Kuma URL via the setup wizard on this page.'
      }
    }

    return data
  } catch (error) {
    if (!error.message.includes('Failed to fetch')) {
      console.warn('[UptimeKuma] Unavailable:', error.message)
    }
    return {
      success: false,
      needsSetup: true,
      error: 'Uptime Kuma not reachable',
      setupHint: 'Configure your Uptime Kuma URL via the setup wizard on this page.'
    }
  }
}

/**
 * Trigger background refresh of all configured pages.
 * Returns immediately — the collector refreshes async.
 */
export async function refreshAll(orgId) {
  try {
    const headers = {}
    if (orgId) headers['X-Org-Id'] = orgId
    await fetch('/collector/api/v1/monitoring/uptime-kuma/refresh', { method: 'POST', headers, credentials: 'include' })
  } catch {
    // Best effort
  }
}

/**
 * Get overall health status
 * @param {string} slug - Status page slug
 * @returns {Promise<object>} Health status
 */
export async function getHealth(slug, orgId) {
  try {
    const status = await getStatus(slug, {}, orgId)

    if (!status.success) {
      return {
        success: false,
        healthy: false,
        error: status.error
      }
    }

    const { summary } = status
    const healthy = summary.down === 0 && summary.pending === 0

    return {
      success: true,
      healthy,
      status: healthy ? 'healthy' : (summary.down > 0 ? 'degraded' : 'warning'),
      summary,
      message: healthy
        ? `All ${summary.up} services operational`
        : `${summary.down} service(s) down, ${summary.up} operational`
    }
  } catch (error) {
    console.error('[UptimeKuma] Health check failed:', error)
    return {
      success: false,
      healthy: false,
      error: error.message
    }
  }
}

/**
 * Status code to text mapping
 */
export const STATUS_CODES = {
  0: { text: 'Down', color: '#dc3545', icon: 'error' },
  1: { text: 'Up', color: '#28a745', icon: 'check' },
  2: { text: 'Pending', color: '#ffc107', icon: 'pending' },
  3: { text: 'Maintenance', color: '#6c757d', icon: 'maintenance' }
}

/**
 * Get status text for a status code
 * @param {number} status - Status code
 * @returns {object} Status info
 */
export function getStatusInfo(status) {
  return STATUS_CODES[status] || { text: 'Unknown', color: '#6c757d', icon: 'unknown' }
}

/**
 * Format ping time
 * @param {number} ping - Ping in ms
 * @returns {string} Formatted ping
 */
export function formatPing(ping) {
  if (ping === null || ping === undefined) return '-'
  if (ping < 1) return '<1ms'
  if (ping > 1000) return `${(ping / 1000).toFixed(1)}s`
  return `${Math.round(ping)}ms`
}

/**
 * Get quick overview for dashboard
 * @param {string} slug - Status page slug
 * @returns {Promise<object>} Quick overview
 */
export async function getOverview(slug, orgId) {
  try {
    const health = await getHealth(slug, orgId)

    if (!health.success) {
      return {
        success: false,
        error: health.error
      }
    }

    return {
      success: true,
      status: health.status,
      healthy: health.healthy,
      message: health.message,
      summary: health.summary
    }
  } catch (error) {
    console.error('[UptimeKuma] Failed to get overview:', error)
    return {
      success: false,
      error: error.message
    }
  }
}

// ---------------------------------------------------------------------------
// NQ-KUMA P9: governed Kuma surface (/api/v1/kuma/*). Every call resolves to a
// STATE, never a bare list, so the view can tell "empty" from "refused" from
// "broken". Writes that return 202 are "awaiting_approval": the effect has NOT
// happened, the approval id is surfaced and the view must never claim applied.
// ---------------------------------------------------------------------------

const KUMA_API = '/collector/api/v1/kuma'
const KUMA_GET_TIMEOUT_MS = 20000
const KUMA_WRITE_TIMEOUT_MS = 45000

/**
 * Map an HTTP status + error_code to a view state.
 * ok | awaiting_approval | not_configured | admin_required | forbidden |
 * unauthenticated | not_found | invalid | error | network
 */
export function kumaStateFor(status, errorCode) {
  if (status === 202) return 'awaiting_approval'
  if (status >= 200 && status < 300) return 'ok'
  if (status === 401) return 'unauthenticated'
  if (status === 403) return errorCode === 'admin_required' ? 'admin_required' : 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 400) return 'invalid'
  if (status === 422 && errorCode === 'not_configured') return 'not_configured'
  return 'error'
}

/**
 * One governed call. Resolves to
 * { ok, state, status, data, error, errorCode, approvalId, message }.
 * Never throws; a transport failure is state 'network' with status 0.
 */
export async function kumaCall(path, { method = 'GET', body, orgId, authFetch, timeoutMs } = {}) {
  const doFetch = authFetch || fetch
  const headers = {}
  if (orgId) headers['X-Org-Id'] = orgId
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  // A request that never settles (browser connection pool saturated by long-lived
  // streams, or an auth refresh that never returns) leaves the view on "Loading"
  // forever with nothing in the network failure list. Bound it, and race the
  // timer too in case the supplied fetch ignores the abort signal.
  const limit = timeoutMs || (method === 'GET' ? KUMA_GET_TIMEOUT_MS : KUMA_WRITE_TIMEOUT_MS)
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null
  let timer
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { ctrl && ctrl.abort() } catch { /* ignore */ }
      reject(new Error(`request timed out after ${Math.round(limit / 1000)}s`))
    }, limit)
  })
  timedOut.catch(() => {})
  try {
    const resp = await Promise.race([
      doFetch(`${KUMA_API}${path}`, {
        method,
        headers,
        credentials: 'include',
        ...(ctrl ? { signal: ctrl.signal } : {}),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      timedOut,
    ])
    let data = null
    try { data = await Promise.race([resp.json(), timedOut]) } catch (e) {
      if (e && /timed out/.test(e.message || '')) throw e
      data = null
    }
    const status = resp.status
    const errorCode = data && data.error_code ? data.error_code : null
    const state = kumaStateFor(status, errorCode)
    const ok = state === 'ok' || state === 'awaiting_approval'
    return {
      ok,
      state,
      status,
      data,
      error: ok ? null : ((data && data.error) || `request failed (${status})`),
      errorCode,
      approvalId: state === 'awaiting_approval' ? ((data && data.approval_id) || null) : null,
      message: data && data.message ? data.message : null,
    }
  } catch (err) {
    return { ok: false, state: 'network', status: 0, data: null, error: (err && err.message) || 'network error', errorCode: null, approvalId: null, message: null }
  } finally {
    clearTimeout(timer)
  }
}

const enc = (v) => encodeURIComponent(String(v))

export const kuma = {
  listMonitors: (o) => kumaCall('/monitors', o),
  addMonitor: (monitor, o) => kumaCall('/monitors', { ...o, method: 'POST', body: monitor }),
  pauseMonitor: (id, o) => kumaCall(`/monitors/${enc(id)}/pause`, { ...o, method: 'POST' }),
  resumeMonitor: (id, o) => kumaCall(`/monitors/${enc(id)}/resume`, { ...o, method: 'POST' }),
  removeMonitor: (id, o) => kumaCall(`/monitors/${enc(id)}`, { ...o, method: 'DELETE' }),
  listIncidents: (o) => kumaCall('/incidents?limit=50', o),
  diagnose: (incidentId, o) => kumaCall('/diagnose', { ...o, method: 'POST', body: { incident_id: incidentId } }),
  coverage: (o) => kumaCall('/coverage', o),
  proposeCoverage: (items, o) => kumaCall('/coverage/propose', { ...o, method: 'POST', body: { items, dry_run: false } }),
  listReports: (o) => kumaCall('/sla', o),
  generateReport: (month, o) => kumaCall('/sla', { ...o, method: 'POST', body: { month } }),
  verifyReport: (id, o) => kumaCall(`/sla/${enc(id)}/verify`, o),
  listMaintenance: (o) => kumaCall('/maintenance', o),
  openMaintenance: (win, o) => kumaCall('/maintenance', { ...o, method: 'POST', body: win }),
  endMaintenance: (id, o) => kumaCall(`/maintenance/${enc(id)}/end`, { ...o, method: 'POST' }),
  liveStatus: (o) => kumaCall('/status', o),
}

/** Roll the live monitors up to { up, down, other, total } (active monitors only; paused count as other). */
export function summariseLive(monitors) {
  const out = { up: 0, down: 0, other: 0, total: 0 }
  for (const m of monitors || []) {
    out.total += 1
    if (m.active === false) out.other += 1
    else if (m.status === 1) out.up += 1
    else if (m.status === 0) out.down += 1
    else out.other += 1
  }
  return out
}

/** True when a status snapshot is older than 10 minutes (or of unknown age). */
export function isStatusStale(scannedAt, now = Date.now()) {
  const t = scannedAt ? Date.parse(scannedAt) : NaN
  return Number.isNaN(t) || now - t > 10 * 60 * 1000
}

/** 24h uptime as "99.9%" (the collector already sends a percent), or "n/a" when Kuma has no figure. */
export function formatUptime(pct) {
  if (pct === null || pct === undefined || pct === '' || Number.isNaN(Number(pct))) return 'n/a'
  return `${Number(Number(pct).toFixed(2))}%`
}

export default {
  getConfiguredPages,
  removeStatusPage,
  getStatus,
  refreshAll,
  getHealth,
  getOverview,
  getStatusInfo,
  formatPing,
  STATUS_CODES,
  kuma,
  kumaCall,
  kumaStateFor,
  isStatusStale,
  formatUptime,
  summariseLive
}
