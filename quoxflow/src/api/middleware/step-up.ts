/**
 * VULCAN (engagement ENG_01M72R5765F2YC6W13D9CS6PW4, FND_01M72S7W8Z0TKVTBNV9HQRMPXJ): verify a human
 * step-up token inside QuoxFlow.
 *
 * A step-up token is minted ONLY by the QuoxCORE auth service (POST /api/auth/me/step-up) after the
 * person enters their PIN. QuoxFlow never sees the PIN; it shares JWT_SECRET with auth (as tasks and the
 * collector do), so it checks the token the same way QuoxCORE's services/shared/stepUpToken.cjs does:
 * signature, type, expiry, and binding to the CURRENT caller's user, session, org and scope. Keep the two
 * in step; this file is a port, not a second policy.
 */
import jwt from 'jsonwebtoken';
import type { AuthUser } from '../types.js';

export const STEP_UP_HEADER = 'x-step-up-token';
export const STEP_UP_APPROVE_SCOPE = 'approve';

export type StepUpCheck = { ok: true; jti?: string } | { ok: false; reason: string };

/**
 * Rollout switch, same semantics as QuoxCORE auth (stepUpEnforced): default ON; only
 * '0' | 'false' | 'off' turns the gate dark. QuoxFlow cannot read the org STEP_UP_ENFORCE platform
 * setting, so an org that switched enforcement off in QuoxCORE is still held to step-up here (stricter,
 * never looser). The auth inbox decide path honours the org setting.
 */
export function stepUpEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|false|off)$/i.test(String(env.QUOX_STEP_UP_ENFORCE || '').trim());
}

/** Check the X-Step-Up-Token header against the verified JWT caller. */
export function verifyStepUpToken(
  raw: string | undefined | null,
  user: Pick<AuthUser, 'user_id' | 'session_id' | 'org_id'> | undefined,
  scope: string = STEP_UP_APPROVE_SCOPE,
  secret: string = process.env.JWT_SECRET || '',
  /** VULCAN (FND_01M7H1F25H0279KZ74D74PPS44): when set, the token must have been minted for THIS item
   * (claim `subject`, e.g. 'skill_review:<qid>'); a token for another item, or an unbound one, is refused. */
  subject?: string,
): StepUpCheck {
  if (!raw || typeof raw !== 'string') return { ok: false, reason: 'missing' };
  if (!secret) return { ok: false, reason: 'invalid_or_expired' };
  let p: Record<string, unknown>;
  try {
    p = jwt.verify(raw, secret, { algorithms: ['HS256'] }) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'invalid_or_expired' };
  }
  if (!p || typeof p !== 'object' || p.type !== 'step_up') return { ok: false, reason: 'invalid_or_expired' };
  if (!user?.user_id || p.sub !== user.user_id) return { ok: false, reason: 'wrong_user' };
  if ((p.session_id || null) !== (user.session_id || null)) return { ok: false, reason: 'wrong_session' };
  if (user.org_id && p.org_id !== user.org_id) return { ok: false, reason: 'wrong_org' };
  if (!Array.isArray(p.scopes) || !p.scopes.includes(scope)) return { ok: false, reason: 'wrong_scope' };
  if (subject !== undefined && p.subject !== subject) return { ok: false, reason: 'wrong_subject' };
  return { ok: true, jti: typeof p.jti === 'string' ? p.jti : undefined };
}
