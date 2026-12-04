/**
 * VULCAN (FND_01M7HBSQ9R0TVTCZ92R0MXT52Z): fail-closed review gating for agent-origin skill writes,
 * shared by the quox-skills routes and the agentic skill_manage handler.
 */
import type { SkillReviewQueueStore } from '../store/skill-review-queue-store.js';
import type { QuoxSkillsStore, QuoxSkillRecord } from '../store/quox-skills-store.js';
import { queueHumanReview, type QueueHumanReviewInput } from './skill-human-review.js';
import { SYSTEM_SCOPE } from '../api/middleware/org-scope.js';

/**
 * VULCAN (FND_01M7HBSQ9R0TVTCZ92R0MXT52Z): queue an agent-origin skill write for human review and CONFIRM
 * it is gated. skill_view runs anything with no active (pending/rejected) review row, so the write only
 * counts as queued when such a row exists for this skill afterwards. Returns the review summary, or null
 * when the row could not be written (the caller must undo the write and fail closed).
 */
export async function queueAndConfirmHumanReview(
  store: SkillReviewQueueStore | undefined,
  input: QueueHumanReviewInput,
): Promise<{ status: 'pending_human_review'; queue_row_id: string } | null> {
  if (!store) return null;
  try {
    const queued = await queueHumanReview(store, input);
    if (!queued.queued) return null;
    const active = queued.row ?? await store.findActiveBySkill(input.skillId);
    if (!active || active.skill_id !== input.skillId || (active.status !== 'pending' && active.status !== 'rejected')) return null;
    return { status: 'pending_human_review', queue_row_id: active.id };
  } catch (err) {
    console.warn('[skill-human-review] review queue write failed for an agent-origin skill write:', err);
    return null;
  }
}

/**
 * VULCAN: undo an agent-origin edit that could not be gated. A new immutable version row is removed and
 * the previous row un-superseded; an in-place edit has the changed fields restored from the snapshot.
 * Best effort: a failure is logged, the caller refuses the write either way.
 */
export async function rollbackSkillWrite(
  skillsStore: QuoxSkillsStore,
  opts: { priorId: string; written: QuoxSkillRecord; before: QuoxSkillRecord | null; changed: Record<string, unknown> },
): Promise<void> {
  try {
    if (opts.written.id !== opts.priorId) {
      await skillsStore.delete(opts.written.id);
      await skillsStore.update(opts.priorId, { supersededBy: null as unknown as string });
    } else if (opts.before) {
      const restore: Record<string, unknown> = {};
      for (const k of Object.keys(opts.changed)) restore[k] = (opts.before as unknown as Record<string, unknown>)[k] ?? null;
      await skillsStore.update(opts.priorId, restore as Parameters<QuoxSkillsStore['update']>[1]);
    }
  } catch (err) {
    console.error('[skill-human-review] could not roll back an ungated agent-origin skill write', opts.written.id, err);
  }
}

/**
 * VULCAN (FND_01M7HBSQ9R0TVTCZ92R0MXT52Z): an agent-origin experimental -> stable promotion is not applied
 * at once. It is recorded on the review row with this finding, and a person's approval applies it.
 */
export const STABLE_PROMOTION_FINDING = { kind: 'promotion_requested', to_edition: 'stable' } as const;

export function requestsStablePromotion(findings: unknown): boolean {
  return Array.isArray(findings) && findings.some(f =>
    (f as { kind?: unknown } | null)?.kind === STABLE_PROMOTION_FINDING.kind
    && (f as { to_edition?: unknown }).to_edition === 'stable');
}

/**
 * VULCAN: has a person approved a review of exactly this skill version? A promotion of a version whose
 * review already passed needs no second review (the content is the approved content; agent in-place edits
 * of an approved version are refused by the gate above). Anything else is deferred to review.
 */
export async function hasApprovedReviewOf(
  store: SkillReviewQueueStore,
  skillId: string,
  version: string | number,
): Promise<boolean> {
  const approved = await store.listByStatus('approved', SYSTEM_SCOPE);
  return approved.some(r => r.skill_id === skillId && r.version === String(version));
}
