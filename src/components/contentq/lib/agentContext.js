/**
 * The page context both ContentQ agent sidebars send (CO-P8): which tab the
 * person is on and the one record in focus, ids and receipts only. The body of a
 * draft is included when one is open, because "explain this draft's receipt" is
 * the job; nothing else from the org is sent.
 */
import { checkVerdict, findingsOf, brandLabel } from './receipt.js';

export function buildContentContext({ agent, tab, draft, brief, slot }) {
  const evidence = { tab };
  if (draft) {
    const v = checkVerdict(draft.receipt);
    const f = findingsOf(draft.receipt);
    evidence.draft = {
      id: draft.id, format: draft.format, status: draft.status, revision: draft.revision, brand: brandLabel(draft),
      title: draft.title || null, body: draft.body,
      brand_check: { verdict: v.key, reason: v.reason, hard_fails: f.hardFails, soft_fails: f.softFails,
        failed_rules: [...f.hard, ...f.soft].map((r) => ({ rule: r.ruleId, severity: r.severity, message: r.message })) },
      ingredient_present: Boolean(draft.receipt && draft.receipt.ingredient_present),
    };
  }
  if (brief) evidence.brief = brief;
  if (slot) {
    evidence.slot = { id: slot.id, status: slot.status, channel: slot.channel, pillar: slot.pillar, draft_id: slot.draft_id,
      draft_revision: slot.draft_revision, due_at: slot.due_at, payload_sha256: slot.payload_sha256,
      approval_basis: slot.approval_basis, last_error: slot.last_error };
  }
  const focus = draft ? `draft ${draft.id}` : slot ? `slot ${slot.id}` : brief ? `brief ${brief.id}` : `the ${tab} tab`;
  return {
    surface: `contentq-${tab}`,
    page: `/content?tab=${tab}`,
    panel: `ContentQ: ${tab}`,
    focus,
    evidence,
    instructions: agent === 'herald'
      ? 'You are on the ContentQ page. You may queue a draft (content_queue files an approval card); a person approves, schedules and cancels slots. A brand check of not_checked is NOT a pass. Ground every claim in the evidence above.'
      : 'You are on the ContentQ page. Explain drafts and their brand receipts in plain words; a brand check of not_checked means the text was not judged and must never be called a pass. You never queue, approve or publish. Ground every claim in the evidence above.',
  };
}
