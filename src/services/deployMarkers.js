/**
 * Planned-maintenance (deploy) markers (QUOXON 2026-11-08).
 *
 * The build daemon writes a marker before it recreates a service container
 * (`~/.quox/deploy-markers/<service>.json`: service, started_at,
 * expected_max_s, by, and ended_at once the deploy step finishes). The auth
 * service, which stays up while the collector restarts, serves the live ones
 * at GET /api/auth/deploy-markers. The alerter uses them so a routine
 * `quox-build collector` is recorded as a planned restart, not a critical page.
 *
 * A marker only ever SHIELDS a window: it never extends past expected_max_s
 * (capped at DEPLOY_MARKER_MAX_WINDOW_S), and once the deploy has ended only
 * DEPLOY_MARKER_END_GRACE_MS more is allowed for the service to settle. A
 * service still down after that pages exactly as it would without a marker.
 */

// After the daemon records ended_at, the service gets this long to answer.
export const DEPLOY_MARKER_END_GRACE_MS = 2 * 60 * 1000
// No marker may shield a service for longer than this, whatever it claims.
export const DEPLOY_MARKER_MAX_WINDOW_S = 30 * 60

function ms(iso) {
  if (typeof iso !== 'string') return NaN
  return Date.parse(iso)
}

/**
 * The window [start, end] (epoch ms) a marker covers, or null if malformed.
 */
export function deployMarkerWindow(marker) {
  if (!marker || typeof marker !== 'object') return null
  const start = ms(marker.started_at)
  const max = Number(marker.expected_max_s)
  if (!Number.isFinite(start) || typeof marker.expected_max_s !== 'number' || !Number.isFinite(max) || max <= 0) return null
  let end = start + Math.min(max, DEPLOY_MARKER_MAX_WINDOW_S) * 1000
  const ended = ms(marker.ended_at)
  if (Number.isFinite(ended)) end = Math.min(end, ended + DEPLOY_MARKER_END_GRACE_MS)
  return { start, end }
}

/**
 * The marker covering `serviceKey` at `now`, or null.
 */
export function activeDeployMarker(markers, serviceKey, now = Date.now()) {
  if (!Array.isArray(markers)) return null
  for (const m of markers) {
    if (!m || m.service !== serviceKey) continue
    const w = deployMarkerWindow(m)
    if (w && now >= w.start && now <= w.end) return m
  }
  return null
}

/**
 * Fetch the live markers from auth. Throws on a non-2xx (an error body is not
 * data); callers treat a failure as "no markers", i.e. normal alerting.
 */
export async function fetchDeployMarkers(authFetch) {
  const res = await authFetch('/api/auth/deploy-markers')
  if (!res || !res.ok) throw new Error(`deploy-markers HTTP ${res ? res.status : 'no response'}`)
  const body = await res.json()
  return Array.isArray(body?.markers) ? body.markers : []
}
