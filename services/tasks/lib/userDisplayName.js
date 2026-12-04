/**
 * Resolve a user id to a display name through the auth service (service key, org-scoped, best effort).
 * A halt record carries the name so the loop's reason can read "Stopped by Demo User ..." instead of an id.
 * Any failure returns null: the halt must never wait on, or fail because of, a name lookup.
 */
export async function resolveUserDisplayName(orgId, userId, {
  fetchImpl = globalThis.fetch,
  authUrl = process.env.AUTH_SERVICE_URL || 'http://auth:3101',
  serviceKey = process.env.INTERNAL_SERVICE_KEY || '',
} = {}) {
  if (!orgId || !userId || !serviceKey || typeof fetchImpl !== 'function') return null
  try {
    const url = `${authUrl}/api/internal/identity/display-name?org_id=${encodeURIComponent(orgId)}&user_id=${encodeURIComponent(userId)}`
    const resp = await fetchImpl(url, { headers: { 'x-service-key': serviceKey }, signal: AbortSignal.timeout(2000) })
    if (!resp.ok) return null
    const body = await resp.json()
    const name = body && typeof body.display_name === 'string' ? body.display_name.trim() : ''
    return name ? name.slice(0, 80) : null
  } catch {
    return null
  }
}
