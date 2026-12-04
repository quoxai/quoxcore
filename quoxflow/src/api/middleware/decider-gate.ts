/**
 * VULCAN (engagement ENG_01M72R5765F2YC6W13D9CS6PW4, FND_01M72S7W8Z0TKVTBNV9HQRMPXJ): the ONE gate a JWT
 * caller passes before it may decide an approval in QuoxFlow. Both decision routes use it:
 *   POST /api/executions/:id/resume   (via ExecutionService.resume)
 *   POST /api/approvals/:id/approve
 * so they cannot drift. It mirrors the QuoxCORE auth inbox decide path (requireHumanDecider +
 * requireStepUpForApprove): a person, never an agent; never the person who started the run (refused
 * whether or not step-up is enforced); and a live step-up token while step-up is enforced.
 *
 * Service-key callers (the auth inbox callback) never reach this gate: auth already ran its own.
 * Approver AUTHORITY (is this person on the list) stays with ApprovalEngine.isAuthorizedApprover and is
 * checked by each route BEFORE this gate, so an unlisted caller hears "not authorized" first.
 */
import type { Context } from 'hono';
import type { AppEnv, AuthUser } from '../types.js';
import type { ApproverPrincipal } from '../../approval/approval-engine.js';
import type { RunActor } from '../../core/execution.js';
import { verifyStepUpToken, stepUpEnforced, STEP_UP_HEADER, STEP_UP_APPROVE_SCOPE } from './step-up.js';

export interface StepUpVerdict { ok: boolean; reason?: string; enforced: boolean }

export type DeciderRefusalCode = 'APPROVER_NOT_AUTHORIZED' | 'SELF_APPROVAL_REFUSED' | 'STEP_UP_REQUIRED' | 'RUN_STARTER_UNKNOWN';
export interface DeciderRefusal { code: DeciderRefusalCode; message: string; details?: { reason: string; scope: string } }

/** The step-up verdict for a JWT caller; undefined for service-key and no-auth callers. */
export function stepUpVerdictFor(c: Context<AppEnv>, authUser: AuthUser | undefined, subject?: string): StepUpVerdict | undefined {
  if (!authUser || authUser.type !== 'access') return undefined;
  // KNOWN GAP (follow-up: read the org STEP_UP_ENFORCE platform setting, as auth's stepUpEnforcedFor does):
  // QuoxFlow only reads QUOX_STEP_UP_ENFORCE (default ON), so an org that switched step-up off in
  // QuoxCORE is still held to it here. Stricter than auth, never looser; left as is on purpose for now.
  return { ...verifyStepUpToken(c.req.header(STEP_UP_HEADER), authUser, STEP_UP_APPROVE_SCOPE, undefined, subject), enforced: stepUpEnforced() };
}

/**
 * Returns null to proceed, or the refusal. Only meaningful for a JWT caller (principal set); for any
 * other caller it returns null.
 */
export function governedDeciderRefusal(args: {
  principal: ApproverPrincipal | undefined;
  /** who started the run the approval belongs to. undefined (run not found, or no recorded initiator)
   * FAILS CLOSED: without it the self-approval rule cannot be checked, so the decision is refused. */
  starter: RunActor | undefined;
  stepUp: StepUpVerdict | undefined;
  /** for the log line only */
  subject: string;
  /** the SELF_APPROVAL_REFUSED message, for a subject that is not a run (e.g. a skill its author wrote). */
  selfApprovalMessage?: string;
}): DeciderRefusal | null {
  const { principal, starter, subject } = args;
  if (!principal) return null;
  if (principal.isAgent) {
    return { code: 'APPROVER_NOT_AUTHORIZED', message: `An agent principal cannot decide an approval (${subject}); a person must decide it` };
  }
  if (!starter) {
    return { code: 'RUN_STARTER_UNKNOWN', message: `Cannot tell who started the run behind ${subject}, so a person cannot decide it here; decide it in the inbox` };
  }
  if (starter.kind === 'user' && starter.userId === principal.userId) {
    return { code: 'SELF_APPROVAL_REFUSED', message: args.selfApprovalMessage ?? 'You cannot approve a run you started yourself' };
  }
  const stepUp = args.stepUp ?? { ok: false, reason: 'missing', enforced: true };
  if (!stepUp.ok) {
    if (stepUp.enforced) {
      return {
        code: 'STEP_UP_REQUIRED',
        message: 'A person must confirm this approval with their step-up PIN',
        details: { reason: stepUp.reason ?? 'missing', scope: STEP_UP_APPROVE_SCOPE },
      };
    }
    console.warn(`[decider-gate] would require step-up (not enforced): ${subject} reason=${stepUp.reason ?? 'missing'}`);
  }
  return null;
}

/**
 * The HTTP answer for a refusal, identical on both routes. STEP_UP_REQUIRED uses the auth inbox body
 * shape (error 'step_up_required' + reason + scope) so the dashboard step-up client prompts for the PIN
 * and retries with X-Step-Up-Token.
 */
export function deciderRefusalResponse(c: Context<AppEnv>, refusal: { code: string; message: string; details?: unknown }): Response {
  if (refusal.code === 'STEP_UP_REQUIRED') {
    const d = (refusal.details ?? {}) as { reason?: string; scope?: string };
    return c.json({
      success: false,
      error: 'step_up_required',
      code: 'STEP_UP_REQUIRED',
      reason: d.reason ?? 'missing',
      scope: d.scope ?? STEP_UP_APPROVE_SCOPE,
      message: refusal.message,
    }, 403);
  }
  // An unknown run starter is a state conflict (the run is missing or has no recorded initiator), not an identity answer.
  return c.json({ success: false, error: { code: refusal.code, message: refusal.message } }, refusal.code === 'RUN_STARTER_UNKNOWN' ? 409 : 403);
}
