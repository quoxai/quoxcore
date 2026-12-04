/**
 * AQ-9H LADON (owner product rule, ruled by VULCAN and SEER 2026-11-30): a commitment (promise) transition card
 * may be decided ONLY by the promise's principal.
 *
 * Live 2026-11-30 (approval 01M8HYE76QP39EMDB7VNCH91KN): the org owner approved a commitments_request_transition
 * card, it executed as the approver and every row failed 'not_principal' in the collector, after the approval was
 * already consumed. The collector stamps payload.principal_user_id on the card when it is minted (the scope the
 * ids were vetted in; payloadExtra is spread before type/toolName, and members cannot file a
 * native_tool_approval card), so this check runs at every decide door in auth, BEFORE anything is written.
 *
 * It only ever NARROWS who may decide: role and assignee checks still apply first, and there is no override.
 * A card with no principal on it (minted before this rule) is left to the collector's own check.
 */
import { getDb } from '../db/index.js';

export const PRINCIPAL_ONLY_TOOLS = Object.freeze(new Set(['commitments_request_transition']));

function parsePayload(item) {
    if (!item || !item.payload_json) return null;
    try { return JSON.parse(item.payload_json); } catch { return null; }
}

/** The principal a card is bound to, or null when the card is not principal-only (or names none). */
export function principalOnlyUserId(item) {
    const p = parsePayload(item);
    if (!p || p.type !== 'native_tool_approval' || !PRINCIPAL_ONLY_TOOLS.has(p.toolName)) return null;
    return typeof p.principal_user_id === 'string' && p.principal_user_id ? p.principal_user_id : null;
}

/**
 * null when userId may decide this card as far as this rule goes; otherwise the refusal body
 * { error: 'not_principal', can_decide: false, message }.
 */
export function principalDecideRefusal(item, userId, db = getDb()) {
    const principal = principalOnlyUserId(item);
    if (!principal || principal === userId) return null;
    let name = null;
    try { name = db.prepare('SELECT display_name FROM users WHERE id = ?').get(principal)?.display_name || null; } catch { name = null; }
    const who = name ? String(name).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 120) : 'the person who made this promise';
    return {
        error: 'not_principal',
        can_decide: false,
        message: `Only ${who} can close their own promise. This card is theirs to approve or deny.`,
    };
}

/** For a card read: { can_decide, cannot_decide_reason? } on a principal-only card, {} on any other. */
export function principalDecideView(item, userId, db = getDb()) {
    if (!principalOnlyUserId(item)) return {};
    const refusal = principalDecideRefusal(item, userId, db);
    return refusal ? { can_decide: false, cannot_decide_reason: refusal.message } : { can_decide: true };
}

/**
 * VULCAN ruling 2026-11-30 16:39Z: where a principal-only card is FILED. It goes to the principal INSTEAD of the
 * org owners and admins. The recipient comes only from payload.principal_user_id on a trusted collector mint, and
 * must be an active, unexpired member of the card's org; anything else fails closed (nothing filed, never a
 * fallback to admins).
 *
 * -> null (not a principal-only card: normal routing) | { userId } | { refusal: { status, body } }
 */
export function principalCardRecipient(payload, { orgId, trustedService, assigneeUserId } = {}, db = getDb()) {
    if (!payload || typeof payload !== 'object' || payload.type !== 'native_tool_approval' || !PRINCIPAL_ONLY_TOOLS.has(payload.toolName)) return null;
    const refuse = (code, error) => ({ refusal: { status: 409, body: { code, error } } });
    if (!trustedService) {
        return refuse('principal_untrusted', 'A promise card is filed only by the collector, which knows whose promise it is; it was not filed.');
    }
    const principal = typeof payload.principal_user_id === 'string' ? payload.principal_user_id : '';
    if (!principal) {
        return refuse('principal_required', 'This promise card does not say whose promise it is, so nobody could decide it; it was not filed.');
    }
    if (assigneeUserId && assigneeUserId !== principal) {
        return refuse('principal_assignee_mismatch', 'A promise card can only go to the person who made the promise, not to anyone else; it was not filed.');
    }
    const m = db.prepare('SELECT status, expires_at FROM org_memberships WHERE org_id = ? AND user_id = ?').get(orgId, principal);
    const expired = m?.expires_at && !Number.isNaN(Date.parse(m.expires_at)) && Date.parse(m.expires_at) <= Date.now();
    if (!m || m.status !== 'active' || expired) {
        return refuse('principal_not_member', 'A promise card can only go to the person who made the promise, and they are not a current member of this organisation; it was not filed.');
    }
    return { userId: principal };
}
