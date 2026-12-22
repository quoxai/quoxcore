import { useAuth } from '../../../contexts/AuthContext.jsx';
import { useStepUp } from '../../../hooks/useStepUp.jsx';

/**
 * QUOXPLAN-TERMINAL P15 (VULCAN): the collector accepts confirm_owner only
 * from an org owner with a live step-up PIN. Owner-confirmed QuoxPlan writes
 * (Complete) go through this fetch: on 403 step_up_required it opens the
 * shared PIN card and retries once with the token. Render `stepUpModal`
 * once in the view. Same hook the Inbox uses (src/hooks/useStepUp.jsx).
 */
export const OWNER_CONFIRM_STEP_UP = { scope: 'override', subject: 'Owner confirmation on QuoxPlan' };

export function useOwnerConfirm() {
  const { authFetch } = useAuth();
  const { stepUpFetch, stepUpModal } = useStepUp(authFetch);
  const ownerFetch = (url, init) => stepUpFetch(url, init, OWNER_CONFIRM_STEP_UP);
  return { ownerFetch, stepUpModal };
}
