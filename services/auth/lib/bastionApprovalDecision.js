/**
 * BASTION-HARDEN: keep a Bastion command request consistent with its inbox card when the card is decided
 * in the INBOX (/respond, /bulk, voice, or a token-proven relayed human decision).
 *
 * POST /orgs/:orgId/bastion/request-approval writes two rows: the inbox card (payload.type
 * 'bastion_approval', payload.approval_id) and the pending_command_approvals request the Bastion panel
 * polls. The Bastion approve/deny routes update both; the inbox sinks updated only the card, so an approval
 * given in the inbox left the request 'pending' and the panel waited forever.
 *
 * This only records the decision on the request row. It mints nothing: the one grant path is still
 * approval-grants/mint, bound to the card's grant_scope.
 *
 * Never throws: a failure here is logged and never changes the recorded inbox decision.
 */
import { getDb } from '../db/index.js';
import { isApproveAction, isDenyAction } from './inboxResponseClassifier.js';
import { appendApprovalEvent } from './approvalEvents.js';
import { witnessApprovalEvent } from './wardAdapter.js';

function bastionApprovalIdOf(item) {
    if (!item || !item.payload_json) return null;
    try {
        const p = JSON.parse(item.payload_json);
        return p && p.type === 'bastion_approval' && typeof p.approval_id === 'string' ? p.approval_id : null;
    } catch {
        return null;
    }
}

/**
 * @param {object} item - the inbox item row (needs id, org_id, kind, payload_json)
 * @param {object} decision
 * @param {string} decision.action - the recorded response action
 * @param {string|null} decision.deciderUserId - a real users.id that decided, or null when not human proven
 * @param {string} [decision.comment]
 * @param {object} [db]
 * @returns {{ updated: boolean, status?: string }}
 */
export function syncBastionRequestFromInboxDecision(item, { action, deciderUserId, comment } = {}, db = getDb()) {
    try {
        const approvalId = bastionApprovalIdOf(item);
        if (!approvalId || item.kind !== 'approval') return { updated: false };
        const approve = isApproveAction(action);
        const deny = !approve && isDenyAction(action);
        if (!approve && !deny) return { updated: false };
        // An approval only counts when a proven person made it (the same bar the grant mint applies);
        // a denial from any recorded source closes the request.
        if (approve && !deciderUserId) return { updated: false };

        const reviewer = deciderUserId && db.prepare('SELECT 1 FROM users WHERE id = ?').get(deciderUserId) ? deciderUserId : null;
        const info = approve
            ? db.prepare(`
                UPDATE pending_command_approvals
                SET status = 'approved', reviewed_by = ?, reviewed_at = datetime('now'), review_comment = ?, updated_at = datetime('now')
                WHERE id = ? AND org_id = ? AND inbox_item_id = ? AND status = 'pending'
            `).run(reviewer, comment || null, approvalId, item.org_id, item.id)
            : db.prepare(`
                UPDATE pending_command_approvals
                SET status = 'denied', reviewed_by = ?, reviewed_at = datetime('now'), denial_reason = ?, updated_at = datetime('now')
                WHERE id = ? AND org_id = ? AND inbox_item_id = ? AND status = 'pending'
            `).run(reviewer, comment || null, approvalId, item.org_id, item.id);
        if (info.changes !== 1) return { updated: false };

        const status = approve ? 'approved' : 'denied';
        try {
            const event = appendApprovalEvent({
                orgId: item.org_id,
                approvalId,
                action: approve ? 'approved' : 'rejected',
                actorType: 'user',
                actorId: reviewer,
                payload: { via: 'inbox', inbox_item_id: item.id, comment: comment || null },
            });
            witnessApprovalEvent(event).catch((err) => console.warn('[BastionApprovalSync] WARD witness failed (non-fatal):', err.message));
        } catch (err) {
            console.error('[BastionApprovalSync] approval_event append failed (non-fatal):', err.message);
        }
        return { updated: true, status };
    } catch (err) {
        console.error('[BastionApprovalSync] request sync failed (non-fatal):', err.message);
        return { updated: false };
    }
}
