/**
 * QLLAMA P10: dashboard client for the /api/v1/llama/* collector routes.
 *
 *   hosts()        GET /api/v1/llama/hosts            the org's local inference hosts
 *   status(id)     GET /api/v1/llama/status?host=<id>  version + loaded + installed
 *   hw(id)         GET /api/v1/llama/hw?host=<id>      qllama.telemetry/v0 snapshot + per-minute history
 *
 * Every call goes through the caller's authFetch (AuthContext: cookie session,
 * CSRF header, 401 refresh). There is no bare fetch here and no client cache:
 * the collector is the source of truth, the page only keeps a display ring.
 *
 * The hardware route ships on a parallel branch. Until it is deployed, and for a
 * host that has never pushed, hw() answers an honest "no feed yet" shape with the
 * one thing to do about it, instead of throwing or returning an empty object.
 */

export const QLLAMA_API_BASE = '/collector/api/v1/llama'

export const NO_HW_FEED_GUIDANCE = 'No hardware feed yet: run qllama --push on this host'

/** Carries the HTTP status and the collector's error code so a view can branch. */
export class QllamaApiError extends Error {
  constructor(status, body, path) {
    super((body && (body.message || body.error)) || `QLLAMA ${path} answered HTTP ${status}`)
    this.name = 'QllamaApiError'
    this.status = status
    this.code = (body && body.error) || null
    this.path = path
  }
}

async function readJson(res) {
  try { return await res.json() } catch { return null }
}

/**
 * @param {(url: string, opts?: object) => Promise<Response>} authFetch  from useAuth()
 */
export function createQllamaClient(authFetch) {
  if (typeof authFetch !== 'function') throw new TypeError('createQllamaClient needs the authFetch helper from useAuth()')

  async function get(path) {
    const res = await authFetch(`${QLLAMA_API_BASE}${path}`, { method: 'GET' })
    const body = await readJson(res)
    if (!res.ok) throw new QllamaApiError(res.status, body, path)
    if (body === null) throw new QllamaApiError(res.status, { error: 'not_json', message: `QLLAMA ${path} did not return JSON` }, path)
    return body
  }

  const q = (hostId) => (hostId ? `?host=${encodeURIComponent(hostId)}` : '')

  return {
    hosts: () => get('/hosts'),
    status: (hostId) => get(`/status${q(hostId)}`),
    models: (hostId) => get(`/models${q(hostId)}`),
    ps: (hostId) => get(`/ps${q(hostId)}`),

    /**
     * Hardware telemetry for one host. Never throws for "no feed": a 404 that is
     * not the collector's own host_not_found (the route is not deployed) and a
     * 2xx with latest: null (the host never pushed) both come back as
     * { available: false, reason, guidance, history: [] }.
     */
    async hw(hostId) {
      const path = `/hw${q(hostId)}`
      const res = await authFetch(`${QLLAMA_API_BASE}${path}`, { method: 'GET' })
      const body = await readJson(res)
      if (res.status === 404 && !(body && body.error === 'host_not_found')) {
        return { available: false, reason: 'route_absent', guidance: NO_HW_FEED_GUIDANCE, host_id: hostId || null, age_s: null, latest: null, history: [] }
      }
      if (!res.ok) throw new QllamaApiError(res.status, body, path)
      if (!body || typeof body !== 'object') throw new QllamaApiError(res.status, { error: 'not_json', message: `QLLAMA ${path} did not return JSON` }, path)
      const history = Array.isArray(body.history) ? body.history : []
      if (!body.latest) {
        return { available: false, reason: 'never_pushed', guidance: NO_HW_FEED_GUIDANCE, host_id: body.host_id ?? hostId ?? null, age_s: body.age_s ?? null, latest: null, history }
      }
      return { available: true, reason: null, guidance: null, host_id: body.host_id ?? hostId ?? null, age_s: typeof body.age_s === 'number' ? body.age_s : null, latest: body.latest, history }
    },
  }
}

export default createQllamaClient
