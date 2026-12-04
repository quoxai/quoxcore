/**
 * READ-COLD (owner 2026-11-18: "form fields should indicate the details without any additional context").
 * The auth side of the one shared checker (services/shared/readCold.cjs; the auth image copies services/shared to
 * /app/services/shared, the same relative path, like wardAdapter's authAuditCanonical.cjs).
 *
 *   - Session / agent written cards (quox ask decisions, create_inbox_item questions and approvals) are REFUSED
 *     422 { error: 'read_cold', gaps } before any write. A refused card is simply not created.
 *   - Platform-templated cards (tool approvals, security step-ups, anything with a payload.type) are NEVER refused:
 *     this gate must never block or bypass a security approval. When one carries session-written text (a supplied
 *     approval_context.reason), that field is checked and its gaps ride on the card as read_cold_flags, shown on
 *     the card as "reason unclear: ...". The card is still created; nothing is approved or answered for anyone.
 */
import { createRequire } from 'node:module';

const { readColdGaps, readColdFieldGaps } = createRequire(import.meta.url)('../../shared/readCold.cjs');

export { readColdGaps };

export const READ_COLD_REFUSAL = 'Not filed: a person reading this cold could not act on it.';

/** Sends the 422 and returns true when there are gaps; returns false (nothing sent) when the card reads cold. */
export function refuseIfUnclear(res, gaps) {
  if (!gaps || !gaps.length) return false;
  res.status(422).json({ error: 'read_cold', gaps, message: `${READ_COLD_REFUSAL} ${gaps.join('; ')}. Rewrite and file again.` });
  return true;
}

const GATED_KINDS = new Set(['question', 'approval']);

/**
 * Gaps for a card on the internal route, or [] when it is not gated. Gated: an agent-filed question or approval
 * (create_inbox_item: payload.source 'agent' and no platform payload.type). Every platform card passes.
 */
export function agentCardGaps({ kind, title, body_md, payload }) {
  if (!GATED_KINDS.has(kind)) return [];
  const p = payload && typeof payload === 'object' ? payload : {};
  if (p.source !== 'agent' || p.type) return [];
  return readColdGaps({ title, why: body_md });
}

/** Flags for the session-written text a platform card carries, or [] (never a refusal). */
export function systemCardFlags(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const reason = p.approval_context && typeof p.approval_context === 'object' ? p.approval_context.reason : null;
  if (!reason || reason.source !== 'supplied' || typeof reason.text !== 'string' || !reason.text.trim()) return [];
  return readColdFieldGaps('reason', reason.text).map((g) => `reason unclear: ${g}`);
}

/** The card body with the flags shown at its end (the payload carries them too). */
export function bodyWithFlags(bodyMd, flags) {
  if (!flags || !flags.length) return bodyMd;
  return `${bodyMd ? `${bodyMd}\n\n` : ''}${flags.map((f) => `- ${f}`).join('\n')}`;
}
