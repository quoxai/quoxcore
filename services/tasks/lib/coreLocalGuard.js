/**
 * coreLocalGuard.js — SECURITY containment (2026-10-26, reversible).
 *
 * Core-local loops execute inside the collector container (which mounts operator paths). Until a QuoxSecurity
 * engagement closes that, a loop that would FALL BACK to core-local is allowed only for orgs on the instance
 * allowlist (auth instance_config 'qloop.core_local_orgs', edited by `quox loop core-local add|remove`).
 * Loops that land on a governed fleet dev server are unaffected.
 *
 * Fail closed: if the allowlist cannot be read, a core-local loop is refused. If the dev-server lookup itself
 * errors at create/start, that is not a refusal here (the spawner re-checks and fails visibly on its own).
 */
import { getLoopProvider } from './loopProviders.js'
import { resolveDevServer } from './fleetLoopSpawner.js'

export const CORE_LOCAL_UNAVAILABLE = 'The in-server loop allowlist could not be checked just now, so the loop was not started. Nothing ran. Try again shortly; if it keeps happening, ask your admin to check the auth service.'
export const CORE_LOCAL_REFUSAL = 'Loops for this workspace need a dev server; in-server loops are limited while a security review is open. Ask your admin.'

const AUTH_URL = () => process.env.AUTH_SERVICE_URL || 'http://auth:3101'

/** The allowlisted org ids, or null if they could not be read (caller must fail closed). */
export async function fetchCoreLocalOrgs(fetchFn) {
  try {
    const resp = await fetchFn(`${AUTH_URL()}/api/internal/instance/core-local-orgs`, {
      headers: { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' },
      signal: AbortSignal.timeout(5000),
    })
    if (!resp.ok) return null
    const data = await resp.json()
    return Array.isArray(data.orgs) ? data.orgs : null
  } catch {
    return null
  }
}

export async function isCoreLocalOrgAllowed(orgId, fetchFn) {
  const orgs = await fetchCoreLocalOrgs(fetchFn)
  return Array.isArray(orgs) && orgs.includes(orgId)
}

/** The 403 body for a refusal: the reason, a machine code, and what to ask the admin to run. */
export function refusalBody(result, orgId) {
  if (result.unavailable) return { error: result.message, code: 'core_local_unavailable' }
  return { error: result.message, code: 'core_local_refused', hint: `Ask your admin to run: quox loop core-local add ${orgId}` }
}

/**
 * Would this org's loop run core-local, and if so may it? -> { allowed: true } | { allowed: false, message }.
 * Pass `hostId` when the caller already resolved the dev server (the spawner), to avoid a second lookup.
 */
export async function checkCoreLocalAllowed({ orgId, backend, fetchFn, hostId }) {
  const doFetch = fetchFn || globalThis.fetch
  let host = hostId
  if (host === undefined) {
    if (getLoopProvider(backend)?.kind === 'api') host = null
    else {
      try { host = await resolveDevServer(doFetch, orgId) } catch { return { allowed: true } }
    }
  }
  if (host) return { allowed: true }
  const orgs = await fetchCoreLocalOrgs(doFetch)
  if (!Array.isArray(orgs)) return { allowed: false, unavailable: true, message: CORE_LOCAL_UNAVAILABLE }
  if (orgs.includes(orgId)) return { allowed: true }
  return { allowed: false, message: CORE_LOCAL_REFUSAL }
}
