// objectiveArchive.js (QINTEL 2026-11-18): soft archive for ended objectives.
//
// `quox objective archive <id> --why` hides an ended objective from the default
// list, show and every live summary, without deleting anything: the row, its
// tasks and its envelopes stay, readable with ?include_archived=true.
//
// Who: a PERSON only. The shared service key and agent identities (agent_id,
// agent_ops) are refused with human_required. The person's membership is read
// LIVE from auth (a token carries a role for up to an hour, so a removed or
// demoted member must not archive on a stale claim); any lookup failure fails
// closed. Allowed: the objective's owner, or an org owner/admin.

/** Statuses an objective cannot leave by itself; only these may be archived. */
export const ARCHIVABLE_STATUSES = new Set(['cancelled', 'completed', 'completed_with_errors', 'failed'])

export const MAX_REASON = 500

const authBase = () => process.env.AUTH_SERVICE_URL || 'http://auth:3101'

/** True when the caller is not a person session (service key, agent, agent-operated login). */
export function isNonHumanCaller(req) {
  return !!(req.viaServiceKey || req.user?.agent_id || req.user?.agent_ops)
}

/**
 * -> { role, active } | null (not a member). THROWS when auth cannot answer, so
 * the caller turns that into 503 and never decides unverified.
 */
export async function liveMemberRole(orgId, userId, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${authBase()}/api/internal/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`, {
    headers: { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' },
    signal: AbortSignal.timeout(5000),
  })
  if (!res) throw new Error('auth member lookup: no response')
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`auth member lookup ${res.status}`)
  const body = await res.json()
  if (!body || body.user_id !== userId || body.org_id !== orgId) throw new Error('auth member lookup returned another member')
  return { role: body.role, active: body.active === true }
}

/** The archive reason, trimmed, or null when missing/empty/too long. */
export function cleanReason(why) {
  if (typeof why !== 'string') return null
  const t = why.trim()
  if (!t || t.length > MAX_REASON) return null
  return t
}

/** May this live member archive this objective? */
export function mayArchive({ member, objective, userId }) {
  if (!member || !member.active) return false
  if (objective.user_id === userId) return true
  return member.role === 'owner' || member.role === 'admin'
}
