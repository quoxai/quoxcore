/**
 * Alert Service
 *
 * Evaluates alert rules against service health data and generates
 * inbox items when conditions are met.
 *
 * Usage:
 *   import { evaluateAlerts } from './alertService'
 *
 *   // After each health check
 *   const alerts = evaluateAlerts(healthData)
 *   // alerts are automatically sent to inbox
 */

import { getAlertRules, isInCooldown, recordAlert, getAlertState, saveAlertState } from './alertRules'
import { getServiceUptimeDetail } from './serviceHistory'
import { getService } from '../config/serviceRegistry'
import { sendNotification, isCoreCommsActive } from './coreCommsService'
import { getMemoryClient } from './memoryClient'
import { activeDeployMarker } from './deployMarkers'

// TRUST-GATE-1.16: identity-blob write-through so alert history (incl.
// resolution state) survives a fresh browser/device, not just localStorage.
const memoryClient = getMemoryClient()
const ALERTS_NAMESPACE = 'alerts'

/**
 * Write-through cache: localStorage stays the fast synchronous read path;
 * the memory service becomes the authoritative durable copy. Fire-and-forget
 * — failures are logged, never thrown, so callers' existing sync contracts
 * are unaffected (mirrors memoryManager._identityWriteThrough, TRUST-GATE-1.15).
 */
function alertsWriteThrough(alerts) {
  try {
    memoryClient.setIdentity(ALERTS_NAMESPACE, alerts).catch(err => {
      console.warn('[AlertService] Alert write-through failed:', err.message)
    })
  } catch (err) {
    console.warn('[AlertService] Alert write-through error:', err.message)
  }
}

let _alertsHydrated = false

/**
 * Hydrate quox_pending_alerts from the memory service on a fresh browser
 * (empty localStorage). Best-effort: failures are logged and swallowed so a
 * down/unreachable memory service never blocks alert evaluation.
 * TRUST-GATE-1.16.
 */
export async function hydrateAlertsFromServer() {
  if (_alertsHydrated) return
  _alertsHydrated = true
  try {
    if (localStorage.getItem('quox_pending_alerts')) return
    const result = await memoryClient.getIdentity(ALERTS_NAMESPACE)
    if (result && Array.isArray(result.data)) {
      localStorage.setItem('quox_pending_alerts', JSON.stringify(result.data))
    }
  } catch (err) {
    console.warn('[AlertService] Alert hydration failed:', err.message)
  }
}

// CLARITY-4: no module-load fire-and-forget call here. Calling this at
// import time runs regardless of auth state (including on the
// unauthenticated /login page) and produces expected-but-noisy 401s from
// the identity API. hydrateAlertsFromServer() is now triggered explicitly,
// once, from <AuthGatedBackgroundServices> (src/App.jsx) when a session
// becomes authenticated — same gating pattern CLARITY-1 applied to AEE sync
// and the ReflectionLoop. The function remains exported/callable for that
// caller (and for tests).

// Track condition durations
const DURATION_STATE_KEY = 'quox_alert_duration_state'

/**
 * Get duration tracking state
 */
function getDurationState() {
  try {
    const stored = localStorage.getItem(DURATION_STATE_KEY)
    return stored ? JSON.parse(stored) : {}
  } catch {
    return {}
  }
}

/**
 * Save duration tracking state
 */
function saveDurationState(state) {
  try {
    localStorage.setItem(DURATION_STATE_KEY, JSON.stringify(state))
  } catch (err) {
    console.error('Failed to save duration state:', err)
  }
}

/**
 * Get service status from health data
 */
function getServiceStatus(service) {
  if (service.healthy) return 'healthy'
  if (service.responding) return 'degraded'
  return 'down'
}

// ── Evidence discipline (2026-11-06 false-alert storm) ──────────────────────
// checkService() returns a `stale` reading (healthy:false, responding:false)
// for every poll inside a cooldown window, up to 30 minutes after ONE failed
// probe. Scoring that as `down` turned each collector redeploy into "Stack
// Outage", "Critical Service Down", "Consecutive Failures" and "Low Uptime"
// alerts, delivered up to 10 minutes after the restart had finished.
// The rules below: a stale reading carries the last PROBED verdict forward
// (so a real outage keeps its clock running) but is never fresh evidence, and
// every candidate alert is re-probed at send time before anyone is told.

// Gap after which a tracked condition is treated as a new episode. Polling
// pauses while the tab is hidden, and these states persist in localStorage,
// so without this a start time from days ago satisfied any duration at once.
export const MAX_TRACKING_GAP_MS = 5 * 60 * 1000
// A stale reading may carry a probed verdict forward for at most this long
// (the long cooldown in healthCheck.js is 30 minutes).
const CARRY_FORWARD_MS = 35 * 60 * 1000
// While the collector reports uptime below this, it has just (re)started
// (quox-build collector). Failures of other services in that window are the
// restart settling and are not counted against them.
export const PROBER_BOOT_GRACE_S = 180
// A Stack Outage needs the outage to persist across sweeps for this long.
export const MASS_OUTAGE_MIN_DURATION_MS = 60 * 1000
// Uptime is a claim about a window. One failed probe is "0% uptime" over a
// sample of one; require a real sample before a Low Uptime alert can fire.
export const UPTIME_MIN_PROBES = 60
export const UPTIME_MIN_SPAN_MS = 60 * 60 * 1000

function uptimeBelow(serviceKey, conditions) {
  const detail = getServiceUptimeDetail(serviceKey, conditions.hours || 24)
  if (!detail || detail.probes < UPTIME_MIN_PROBES) return false
  if (Date.now() - detail.since < UPTIME_MIN_SPAN_MS) return false
  return detail.uptime < conditions.threshold
}

/**
 * Status this evaluation may use for a service: the probed verdict, or for a
 * stale reading the last probed verdict (if recent), else 'unknown'.
 */
function effectiveStatus(serviceKey, service, state, now) {
  if (!service.stale) {
    const status = getServiceStatus(service)
    state[`fresh:${serviceKey}`] = { status, at: now }
    return status
  }
  const last = state[`fresh:${serviceKey}`]
  if (last && typeof last === 'object' && now - last.at <= CARRY_FORWARD_MS) return last.status
  return 'unknown'
}

function noteFresh(serviceKey, status) {
  const state = getDurationState()
  state[`fresh:${serviceKey}`] = { status, at: Date.now() }
  saveDurationState(state)
}

/**
 * The collector has just booted: its own /health reports uptime below the
 * boot grace. Reads the probe as returned by checkService (uptime_seconds).
 */
function proberBooting(healthData) {
  const c = healthData.services?.collector
  if (!c || c.stale || !c.healthy) return false
  return typeof c.uptime === 'number' && Number.isFinite(c.uptime) && c.uptime < PROBER_BOOT_GRACE_S
}

/**
 * Check if a condition matches for a service, given its effective status.
 */
function checkCondition(rule, serviceKey, service, status, state, now) {
  const { conditions } = rule

  // Check criticalOnly filter
  if (conditions.criticalOnly && !service.critical) {
    return false
  }

  switch (conditions.type) {
    case 'status':
      return status === conditions.status

    case 'response_time':
      return !service.stale && service.responseTime !== null && service.responseTime > conditions.threshold

    case 'uptime':
      return uptimeBelow(serviceKey, conditions)

    case 'consecutive_failures': {
      const key = `failures:${serviceKey}`
      const prev = state[key]
      // Legacy shape was a bare number with no timestamp: start over.
      const current = (prev && typeof prev === 'object' && now - prev.last <= MAX_TRACKING_GAP_MS) ? prev.count : 0

      if (status === 'down') {
        state[key] = { count: current + 1, last: now }
        return state[key].count >= conditions.count
      }
      delete state[key]
      return false
    }

    default:
      return false
  }
}

/**
 * Check if duration requirement is met. Tracking restarts when the condition
 * was not observed for MAX_TRACKING_GAP_MS (or the stored start is legacy).
 */
function checkDuration(rule, serviceKey, state, now) {
  if (!rule.duration || rule.duration === 0) {
    return true // No duration requirement
  }

  const key = `duration:${rule.id}:${serviceKey}`
  const prev = state[key]
  const live = prev && typeof prev === 'object' && now - prev.last <= MAX_TRACKING_GAP_MS
  const start = live ? prev.start : now
  state[key] = { start, last: now }
  return now - start >= rule.duration * 1000
}

/**
 * Clear duration tracking for a rule/service
 */
function clearDuration(ruleId, serviceKey) {
  const state = getDurationState()
  delete state[`duration:${ruleId}:${serviceKey}`]
  if (ruleId === 'mass-outage') delete state['duration:mass-outage']
  saveDurationState(state)
}

/**
 * Create an inbox item for an alert
 */
function createInboxItem(rule, serviceKey, service) {
  const registry = getService(serviceKey) || {}
  const status = getServiceStatus(service)

  const item = {
    id: `alert-${rule.id}-${serviceKey}-${Date.now()}`,
    kind: status === 'down' ? 'incident' : 'info',
    priority: rule.priority || 'normal',
    status: 'open',
    title: `${rule.name}: ${service.name || serviceKey}`,
    body_md: generateAlertBody(rule, serviceKey, service, registry),
    payload: {
      rule_id: rule.id,
      rule_name: rule.name,
      service_key: serviceKey,
      service_name: service.name,
      service_port: service.port,
      service_status: status,
      response_time: service.responseTime,
      triggered_at: new Date().toISOString(),
      conditions: rule.conditions
    },
    source: 'service_monitor',
    created_at: new Date().toISOString(),
    scope_type: 'org',
    requires_action: status === 'down'
  }

  return item
}

/**
 * Generate markdown body for alert
 */
function generateAlertBody(rule, serviceKey, service, registry) {
  const status = getServiceStatus(service)
  const statusEmoji = status === 'down' ? '🔴' : status === 'degraded' ? '🟡' : '🟢'

  let body = `## ${statusEmoji} ${service.name || serviceKey}\n\n`
  body += `**Status:** ${status.toUpperCase()}\n`
  body += `**Port:** ${service.port}\n`

  if (service.responseTime !== null) {
    body += `**Response Time:** ${service.responseTime}ms\n`
  }

  if (service.critical) {
    body += `**Critical Service:** Yes\n`
  }

  if (rule.conditions?.type === 'uptime') {
    const hours = rule.conditions.hours || 24
    const detail = getServiceUptimeDetail(serviceKey, hours)
    if (detail) {
      body += `**Uptime over the last ${hours}h:** ${detail.uptime}% (${detail.probes} probes since ${new Date(detail.since).toISOString()}`
      body += detail.excludedRestartProbes > 0 ? `; ${detail.excludedRestartProbes} probes during restarts excluded)\n` : `)\n`
    }
  }

  body += `\n### Alert Rule\n`
  body += `**Rule:** ${rule.name}\n`
  body += `**Description:** ${rule.description || 'No description'}\n`

  // Add troubleshooting tips if available
  if (registry.troubleshooting?.length > 0) {
    body += `\n### Troubleshooting\n`
    const tip = registry.troubleshooting[0]
    body += `**${tip.symptom}**\n\n`
    body += `Checks:\n`
    tip.checks.forEach(check => {
      body += `- \`${check}\`\n`
    })
    body += `\n**Solution:** \`${tip.solution}\`\n`
  }

  // Add documentation links
  if (registry.docs) {
    body += `\n### Documentation\n`
    if (registry.docs.configPath) body += `- Config: \`${registry.docs.configPath}\`\n`
    if (registry.docs.logsPath) body += `- Logs: \`${registry.docs.logsPath}\`\n`
    if (registry.docs.systemdService) body += `- Service: \`${registry.docs.systemdService}\`\n`
  }

  return body
}

/**
 * Get pending alerts from localStorage (for inbox display)
 */
export function getPendingAlerts() {
  try {
    const stored = localStorage.getItem('quox_pending_alerts')
    return stored ? JSON.parse(stored) : []
  } catch {
    return []
  }
}

/**
 * Save pending alert to localStorage
 */
function savePendingAlert(alert) {
  try {
    const alerts = getPendingAlerts()
    alerts.unshift(alert)
    // Keep last 100 alerts
    const trimmed = alerts.slice(0, 100)
    localStorage.setItem('quox_pending_alerts', JSON.stringify(trimmed))
    alertsWriteThrough(trimmed)
  } catch (err) {
    console.error('Failed to save pending alert:', err)
  }
}

/**
 * Resolve an alert
 */
export function resolveAlert(alertId) {
  try {
    const alerts = getPendingAlerts()
    const updated = alerts.map(a =>
      a.id === alertId ? { ...a, status: 'resolved', resolved_at: new Date().toISOString() } : a
    )
    localStorage.setItem('quox_pending_alerts', JSON.stringify(updated))
    alertsWriteThrough(updated)
    return true
  } catch {
    return false
  }
}

/**
 * Clear resolved alerts
 */
export function clearResolvedAlerts() {
  try {
    const alerts = getPendingAlerts()
    const active = alerts.filter(a => a.status !== 'resolved')
    localStorage.setItem('quox_pending_alerts', JSON.stringify(active))
    alertsWriteThrough(active)
    return true
  } catch {
    return false
  }
}

/**
 * Get alert statistics
 */
export function getAlertStats() {
  const alerts = getPendingAlerts()
  const now = Date.now()
  const oneHour = 60 * 60 * 1000
  const oneDay = 24 * oneHour

  return {
    total: alerts.length,
    open: alerts.filter(a => a.status === 'open').length,
    resolved: alerts.filter(a => a.status === 'resolved').length,
    lastHour: alerts.filter(a => now - new Date(a.created_at).getTime() < oneHour).length,
    lastDay: alerts.filter(a => now - new Date(a.created_at).getTime() < oneDay).length,
    byPriority: {
      urgent: alerts.filter(a => a.priority === 'urgent' && a.status === 'open').length,
      high: alerts.filter(a => a.priority === 'high' && a.status === 'open').length,
      normal: alerts.filter(a => a.priority === 'normal' && a.status === 'open').length,
      low: alerts.filter(a => a.priority === 'low' && a.status === 'open').length
    }
  }
}

// Mass outage suppression threshold — if this many services are down,
// emit one "Stack Outage" alert instead of per-service alerts
const MASS_OUTAGE_THRESHOLD = 3
const MASS_OUTAGE_COOLDOWN_KEY = 'quox_mass_outage_last'

/**
 * Auto-resolve open alerts for services that are now healthy.
 * Updates localStorage pending alerts and returns count resolved.
 */
function autoResolveHealthy(healthData) {
  const alerts = getPendingAlerts()
  let resolvedCount = 0
  const now = new Date().toISOString()

  const updated = alerts.map(a => {
    if (a.status !== 'open') return a
    const svcKey = a.payload?.service_key
    if (!svcKey) return a

    const service = healthData.services[svcKey]
    if (service && getServiceStatus(service) === 'healthy') {
      resolvedCount++
      return { ...a, status: 'resolved', resolved_at: now, auto_resolved: true }
    }
    return a
  })

  if (resolvedCount > 0) {
    try {
      localStorage.setItem('quox_pending_alerts', JSON.stringify(updated))
      alertsWriteThrough(updated)
    } catch (err) {
      console.error('Failed to auto-resolve alerts:', err)
    }
    console.log(`[Alert] Auto-resolved ${resolvedCount} alerts for recovered services`)
  }

  return resolvedCount
}

/**
 * Check if we're in a mass outage (many services down at once).
 * Returns list of down service keys, or empty if not a mass outage.
 */
function detectMassOutage(statuses) {
  const downServices = []
  for (const [key, status] of Object.entries(statuses)) {
    if (status === 'down') {
      downServices.push(key)
    }
  }
  return downServices.length >= MASS_OUTAGE_THRESHOLD ? downServices : []
}

/**
 * Create a single mass-outage alert instead of per-service alerts
 */
function createMassOutageAlert(downServices, healthData) {
  const serviceNames = downServices.map(k => {
    const svc = healthData.services[k]
    return svc?.name || k
  })

  return {
    id: `alert-mass-outage-${Date.now()}`,
    kind: 'incident',
    priority: 'urgent',
    status: 'open',
    title: `Stack Outage: ${downServices.length} services down`,
    body_md: `## Stack Outage\n\n**${downServices.length} services are down simultaneously.** This is likely a single root cause (Docker restart, host reboot, network issue).\n\n### Affected Services\n${serviceNames.map(n => `- ${n}`).join('\n')}\n\n### Suggested Actions\n1. Check if Docker is running: \`docker ps\`\n2. Check host resources: \`free -h && df -h\`\n3. Restart the stack: \`docker compose up -d\``,
    payload: {
      rule_id: 'mass-outage',
      rule_name: 'Stack Outage',
      service_key: 'stack',
      service_status: 'down',
      affected_services: downServices,
      triggered_at: new Date().toISOString()
    },
    source: 'service_monitor',
    created_at: new Date().toISOString(),
    scope_type: 'org',
    requires_action: true
  }
}

/**
 * Evaluate all alert rules against current health data.
 *
 * Returns CANDIDATE alerts only: nothing is stored, recorded or sent here.
 * Pass them to confirmAndDeliverAlerts(), which re-probes each one and
 * delivers only those whose condition still holds.
 */
export function evaluateAlerts(healthData) {
  if (!healthData?.services) return []

  // Auto-resolve alerts for services that have recovered
  autoResolveHealthy(healthData)

  const now = Date.now()
  const state = getDurationState()
  const booting = proberBooting(healthData)

  const statuses = {}
  for (const [serviceKey, service] of Object.entries(healthData.services)) {
    statuses[serviceKey] = effectiveStatus(serviceKey, service, state, now)
  }

  // While the collector settles after a restart, other services' failures
  // are not attributable to them: no clocks start, no counters advance.
  if (booting) {
    for (const k of Object.keys(state)) {
      if (k === 'duration:mass-outage') delete state[k]
      else if ((k.startsWith('duration:') || k.startsWith('failures:')) && !k.endsWith(':collector')) delete state[k]
    }
  }

  // Detect mass outage — suppress per-service alerts if stack is down
  const massOutageServices = booting ? [] : detectMassOutage(statuses)
  if (massOutageServices.length > 0) {
    const prev = state['duration:mass-outage']
    const live = prev && typeof prev === 'object' && now - prev.last <= MAX_TRACKING_GAP_MS
    const start = live ? prev.start : now
    state['duration:mass-outage'] = { start, last: now }
    saveDurationState(state)

    if (now - start < MASS_OUTAGE_MIN_DURATION_MS) return []

    // Check mass-outage cooldown (30 min)
    try {
      const lastMassAlert = localStorage.getItem(MASS_OUTAGE_COOLDOWN_KEY)
      if (lastMassAlert && now - Number(lastMassAlert) < 1800000) {
        return [] // Still in mass-outage cooldown
      }
    } catch { /* proceed */ }

    const alert = createMassOutageAlert(massOutageServices, healthData)
    alert._candidate = { kind: 'mass', services: massOutageServices }
    return [alert]
  }
  delete state['duration:mass-outage']

  const rules = getAlertRules().filter(r => r.enabled)
  const candidates = []

  for (const [serviceKey, service] of Object.entries(healthData.services)) {
    const status = statuses[serviceKey]
    // Nothing known about this service this sweep: neither advance nor reset.
    if (status === 'unknown') continue
    if (booting && serviceKey !== 'collector') continue

    for (const rule of rules) {
      const conditionMet = checkCondition(rule, serviceKey, service, status, state, now)

      if (conditionMet) {
        if (checkDuration(rule, serviceKey, state, now) && !isInCooldown(rule.id, serviceKey)) {
          const alert = createInboxItem(rule, serviceKey, { ...service, ...(service.stale ? { healthy: status === 'healthy', responding: status !== 'down' } : {}) })
          alert._candidate = { kind: 'rule', ruleId: rule.id, serviceKey }
          candidates.push(alert)
        }
      } else {
        delete state[`duration:${rule.id}:${serviceKey}`]
      }
    }
  }

  saveDurationState(state)
  return candidates
}

function stillMatches(rule, fresh) {
  const status = getServiceStatus(fresh)
  switch (rule.conditions?.type) {
    case 'status': return status === rule.conditions.status
    case 'consecutive_failures': return status === 'down'
    case 'response_time': return fresh.responseTime !== null && fresh.responseTime > rule.conditions.threshold
    default: return true
  }
}

function deliver(alert, { notify = true } = {}) {
  savePendingAlert(alert)
  if (notify && isCoreCommsActive()) {
    sendNotification(alert).catch(err => {
      console.warn('[Alert] CoreComms notification failed:', err)
    })
  }
}

// ── Planned maintenance (QUOXON 2026-11-08) ─────────────────────────────────
// Every routine `quox-build collector` paged "Critical Service Down" and then
// "Consecutive Failures". The build daemon now writes a deploy marker (see
// deployMarkers.js). Inside an active window a confirmed-down service is
// recorded ONCE as a low-priority "Planned Restart" (deploy in progress; no
// CoreComms push), and every other rule for that service is held back. Rule
// cooldowns are NOT armed, so a service still down when the window closes
// pages critical at once, exactly as it would have without the marker.
const PLANNED_RECORDED_KEY = 'quox_planned_restart_recorded'

function plannedKey(marker, serviceKey) {
  return `${serviceKey}:${marker.started_at}`
}

function plannedAlreadyRecorded(marker, serviceKey) {
  try {
    const seen = JSON.parse(localStorage.getItem(PLANNED_RECORDED_KEY) || '{}')
    return Boolean(seen[plannedKey(marker, serviceKey)])
  } catch {
    return false
  }
}

function notePlannedRecorded(marker, serviceKey) {
  try {
    const seen = JSON.parse(localStorage.getItem(PLANNED_RECORDED_KEY) || '{}')
    const now = Date.now()
    for (const [k, at] of Object.entries(seen)) if (now - at > 24 * 3600 * 1000) delete seen[k]
    seen[plannedKey(marker, serviceKey)] = now
    localStorage.setItem(PLANNED_RECORDED_KEY, JSON.stringify(seen))
  } catch { /* best effort */ }
}

function isDownRule(rule) {
  return rule.conditions?.type === 'status' && rule.conditions.status === 'down'
}

function toPlannedRestart(alert, marker) {
  // auth serves no deployer name cross-org; keep one only if a caller supplies it.
  const by = marker.by ? String(marker.by) : null
  const how = by ? `deploy by ${by}` : 'deploy in progress'
  const name = alert.payload?.service_name || alert.payload?.service_key
  return {
    ...alert,
    id: `alert-planned-restart-${alert.payload?.service_key}-${Date.now()}`,
    kind: 'info',
    priority: 'low',
    title: `Planned Restart: ${name}`,
    body_md: `## Planned restart (${how})\n\n` +
      `${name} went down inside a planned deploy window (started ${marker.started_at}, ` +
      `expected to finish within ${marker.expected_max_s}s). This is recorded, not paged. ` +
      `If it is still down when the window closes, a critical alert follows.\n\n` + (alert.body_md || ''),
    payload: {
      ...alert.payload,
      rule_id: 'planned-restart',
      rule_name: 'Planned Restart',
      original_rule_id: alert.payload?.rule_id,
      planned: true,
      deploy: { ...(by ? { by } : {}), started_at: marker.started_at, expected_max_s: marker.expected_max_s, ended_at: marker.ended_at || null },
    },
    requires_action: false,
  }
}

async function resolveDeployMarkers(deployMarkers) {
  if (!deployMarkers) return []
  try {
    const m = typeof deployMarkers === 'function' ? await deployMarkers() : deployMarkers
    return Array.isArray(m) ? m : []
  } catch (err) {
    console.warn('[Alert] deploy markers unavailable, alerting normally:', err?.message || err)
    return []
  }
}

/**
 * Re-check each candidate at send time and deliver only what still holds.
 * `recheck(serviceKey)` must PROBE the service now (bypassing any cooldown)
 * and resolve to a checkService()-shaped result. A cleared condition is
 * dropped and its tracking reset, so nobody is told about an outage that
 * has already ended (2026-11-06: alerts arrived ~10 min after recovery).
 *
 * Without a recheck function, candidates are delivered as evaluated.
 */
export async function confirmAndDeliverAlerts(candidates, { recheck, deployMarkers } = {}) {
  if (!candidates || candidates.length === 0) return []
  let markers = null
  const getMarkers = async () => {
    if (markers === null) markers = await resolveDeployMarkers(deployMarkers)
    return markers
  }
  const probes = new Map()
  const probe = (key) => {
    if (!recheck) return Promise.resolve(null)
    if (!probes.has(key)) {
      probes.set(key, Promise.resolve().then(() => recheck(key)).catch(err => ({ healthy: false, responding: false, responseTime: null, error: err?.message || String(err) })))
    }
    return probes.get(key)
  }

  const delivered = []
  for (const candidate of candidates) {
    const meta = candidate._candidate || {}
    const alert = { ...candidate }
    delete alert._candidate

    if (meta.kind === 'mass') {
      const results = await Promise.all(meta.services.map(async k => [k, await probe(k)]))
      const stillDown = recheck ? results.filter(([, r]) => r && !r.stale && getServiceStatus(r) === 'down').map(([k]) => k) : meta.services
      for (const [k, r] of results) if (r && !r.stale) noteFresh(k, getServiceStatus(r))
      if (stillDown.length < MASS_OUTAGE_THRESHOLD) {
        clearDuration('mass-outage', 'stack')
        console.log(`[Alert] Stack Outage cleared before send (${stillDown.length} still down after re-check), not delivered`)
        continue
      }
      try {
        const last = localStorage.getItem(MASS_OUTAGE_COOLDOWN_KEY)
        if (last && Date.now() - Number(last) < 1800000) continue
      } catch { /* proceed */ }
      const services = Object.fromEntries(results.map(([k, r]) => [k, { name: r?.name || k }]))
      const confirmed = createMassOutageAlert(stillDown, { services })
      deliver(confirmed)
      try { localStorage.setItem(MASS_OUTAGE_COOLDOWN_KEY, String(Date.now())) } catch { /* best effort */ }
      console.log(`[Alert] Stack Outage: ${stillDown.length} services down (${stillDown.join(', ')})`)
      delivered.push(confirmed)
      continue
    }

    const rule = getAlertRules().find(r => r.id === meta.ruleId)
    const serviceKey = meta.serviceKey
    if (!rule || !serviceKey) continue
    if (isInCooldown(rule.id, serviceKey)) continue

    // Planned maintenance window: hold back everything except the one
    // planned-restart record (uptime is already restart-aware).
    const marker = rule.conditions?.type === 'uptime' ? null : activeDeployMarker(await getMarkers(), serviceKey, Date.now())
    if (marker && (!isDownRule(rule) || plannedAlreadyRecorded(marker, serviceKey))) {
      console.log(`[Alert] ${rule.name} for ${serviceKey} held: planned deploy in progress`)
      continue
    }

    if (rule.conditions?.type === 'uptime') {
      if (!uptimeBelow(serviceKey, rule.conditions)) continue
    } else {
      const fresh = await probe(serviceKey)
      if (fresh && !fresh.stale) noteFresh(serviceKey, getServiceStatus(fresh))
      if (fresh && (fresh.stale || !stillMatches(rule, fresh))) {
        clearDuration(rule.id, serviceKey)
        const st = getDurationState()
        delete st[`failures:${serviceKey}`]
        saveDurationState(st)
        console.log(`[Alert] ${rule.name} for ${serviceKey} cleared before send, not delivered`)
        continue
      }
    }

    if (marker) {
      const planned = toPlannedRestart(alert, marker)
      deliver(planned, { notify: false })
      notePlannedRecorded(marker, serviceKey)
      console.log(`[Alert] ${serviceKey} down inside planned deploy window, recorded as planned restart`)
      delivered.push(planned)
      continue
    }

    deliver(alert)
    recordAlert(rule.id, serviceKey)
    console.log(`[Alert] ${rule.name} triggered for ${serviceKey}`)
    delivered.push(alert)
  }
  return delivered
}

/**
 * Check if any alerts are currently active for a service
 */
export function hasActiveAlerts(serviceKey) {
  const alerts = getPendingAlerts()
  return alerts.some(a =>
    a.payload?.service_key === serviceKey &&
    a.status === 'open'
  )
}

/**
 * Get active alerts for a specific service
 */
export function getServiceAlerts(serviceKey) {
  const alerts = getPendingAlerts()
  return alerts.filter(a =>
    a.payload?.service_key === serviceKey &&
    a.status === 'open'
  )
}

export default {
  evaluateAlerts,
  confirmAndDeliverAlerts,
  getPendingAlerts,
  resolveAlert,
  clearResolvedAlerts,
  getAlertStats,
  hasActiveAlerts,
  getServiceAlerts
}
