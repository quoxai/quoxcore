
/**
 * QUOXON-STEPUP (local ESM copy of services/shared/stepUpToken.cjs; the tasks image cannot reach shared/): verify a human step-up token (minted by auth POST /api/me/step-up) inside any
 * service that shares JWT_SECRET (tasks, collector). Pure JWT check: signature, type, expiry,
 * and binding to the CURRENT request's user, session, org and scope. The PIN itself is only ever
 * verified by the auth service.
 */
import jwt from 'jsonwebtoken'

export const STEP_UP_HEADER = 'x-step-up-token';

/**
 * @param {{headers:object}} req
 * @param {{userId:string, sessionId?:string|null, orgId?:string|null, scope?:string, secret:string}} want
 * @returns {{ok:true, jti:string}|{ok:false, reason:string}}
 */
export function verifyStepUpHeader(req, { userId, sessionId = null, orgId = null, scope = 'approve', secret }) {
  const raw = req && req.headers && req.headers[STEP_UP_HEADER];
  if (!raw || typeof raw !== 'string') return { ok: false, reason: 'missing' };
  let p;
  try { p = jwt.verify(raw, secret, { algorithms: ['HS256'] }); } catch (_e) { return { ok: false, reason: 'invalid_or_expired' }; }
  if (!p || p.type !== 'step_up') return { ok: false, reason: 'invalid_or_expired' };
  if (!userId || p.sub !== userId) return { ok: false, reason: 'wrong_user' };
  if ((p.session_id || null) !== (sessionId || null)) return { ok: false, reason: 'wrong_session' };
  if (orgId && p.org_id !== orgId) return { ok: false, reason: 'wrong_org' };
  if (!Array.isArray(p.scopes) || !p.scopes.includes(scope)) return { ok: false, reason: 'wrong_scope' };
  return { ok: true, jti: p.jti };
}



/** Rollout switch: default ON; '0' | 'false' | 'off' ships the approval gate dark (log only). */
export function stepUpEnforced(env = process.env) {
  return !/^(0|false|off)$/i.test(String(env.QUOX_STEP_UP_ENFORCE || '').trim())
}

/**
 * DS-010: org-aware enforcement, same order as auth's stepUpEnforcedFor: a resolved org STEP_UP_ENFORCE
 * ('true' | 'false') wins; if unreadable fall back to env QUOX_STEP_UP_ENFORCE; unset means ON.
 */
// Last value read per org: a slow or down collector must not drop an org that resolved ON back to env=0.
const lastKnownEnforce = new Map()
export function _resetStepUpEnforceForTest() { lastKnownEnforce.clear() }
export async function stepUpEnforcedFor(orgId, { env = process.env, deps = {} } = {}) {
  let r = null
  try {
    const { getSetting } = await import('./configResolver.js')
    r = orgId ? await getSetting(orgId, 'STEP_UP_ENFORCE', deps) : null
  } catch { r = null }
  if (r && (r.value === 'true' || r.value === 'false')) {
    const on = r.value === 'true'
    lastKnownEnforce.set(orgId, on)
    return on
  }
  if (orgId && lastKnownEnforce.has(orgId)) return lastKnownEnforce.get(orgId)
  return stepUpEnforced(env)
}
