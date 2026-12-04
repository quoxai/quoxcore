/**
 * DS-009 — durable, attributable record of a human decision made through the inbox.
 *
 * The inbox respond path (single + bulk) resolves the linked approval (tool_approvals
 * via the collector resume, pending cards) but wrote no approval_events row, so a real
 * owner approval was indistinguishable from an automatic one. This mirrors
 * bastion-approvals' recordApprovalEvent: append a hash-chained, signed row, witness it
 * into WARD best-effort, and NEVER let a failure change the decision outcome (logged loudly).
 */
import { appendApprovalEvent } from './approvalEvents.js';
import { witnessApprovalEvent } from './wardAdapter.js';
import { isNonHumanPrincipal } from '../utils/principal.js';

const APPROVE = new Set(['approve', 'approved', 'accept', 'accepted', 'confirm', 'confirmed']);
const DENY = new Set(['deny', 'denied', 'dismissed', 'reject', 'rejected']);

/** approval_events vocabulary: approved | rejected | changes_requested. null = not a decision. */
export function eventActionFor(action) {
    const a = String(action || '').toLowerCase();
    if (APPROVE.has(a)) return 'approved';
    if (DENY.has(a)) return 'rejected';
    if (a === 'request_changes') return 'changes_requested';
    return null;
}

/** 'user' for a human; otherwise the principal type (agent / plugin / system). */
export function actorTypeFor(req) {
    if (!isNonHumanPrincipal(req)) return 'user';
    const u = req?.user || {};
    if (u.actor_type) return String(u.actor_type);
    if (u.agent_id || u.agentId) return 'agent';
    return req?.mcpToken ? 'agent' : 'non_human';
}

/** Where the decision came from: explicit X-Quox-Client hint, else the user-agent family. */
export function channelFor(req) {
    const hdr = req?.headers?.['x-quox-client'];
    const hint = (typeof hdr === 'string' && hdr.trim()) ? hdr.trim().toLowerCase().slice(0, 40) : null;
    if (hint) return hint;
    let ua = '';
    try { ua = String((typeof req?.get === 'function' ? req.get('user-agent') : req?.headers?.['user-agent']) || ''); } catch { ua = ''; }
    const l = ua.toLowerCase();
    if (!l) return 'unknown';
    if (l.startsWith('quox-voice')) return 'voice';
    if (/quox[- ]?cli|quoxcli/.test(l)) return 'cli';
    if (/curl|node|undici|python|axios|go-http/.test(l)) return 'api';
    if (/mozilla|chrome|safari|firefox|edge/.test(l)) return 'dashboard';
    return 'other';
}

/** The decision descriptor handed to the collector so it can serve it on the result read. */
export function buildDecisionDescriptor({ req, decidedAt, method, name, isHuman, stepUpVerified }) {
    return {
        by: req.user.id,
        name: name || req.user.display_name || req.user.primary_email || req.user.id,
        actor_type: actorTypeFor(req),
        decided_at: decidedAt,
        method,
        channel: channelFor(req),
        // Only when the caller computed them (the inbox respond path does), so the descriptor stays minimal elsewhere.
        ...(isHuman === undefined ? {} : { is_human: isHuman === true }),
        ...(stepUpVerified === undefined ? {} : { step_up_verified: stepUpVerified === true }),
    };
}

/**
 * Append the approval_events row for an inbox decision. Returns the event, or null when the
 * item is not approval-linked / the action is not a decision / the append failed (loudly logged).
 */
export function recordInboxDecision({ item, orgId, req, action, method = 'inbox_respond', stepUp = {}, decidedAt }) {
    try {
        const eventAction = eventActionFor(action);
        if (!eventAction) return null;
        let payload = null;
        try { payload = item.payload_json ? JSON.parse(item.payload_json) : null; } catch { payload = null; }
        const isToolApproval = payload?.type === 'native_tool_approval';
        if (item.kind !== 'approval' && !isToolApproval) return null;
        const approvalId = (isToolApproval && item.aee_correlation_id) || item.aee_correlation_id || item.id;
        const when = decidedAt || new Date().toISOString();
        const event = appendApprovalEvent({
            orgId,
            approvalId,
            action: eventAction,
            actorType: actorTypeFor(req),
            actorId: req.user.id,
            payload: {
                decided_at: when,
                method,
                channel: channelFor(req),
                inbox_item_id: item.id,
                requested_action: String(action),
                step_up: {
                    required: !!stepUp.required,
                    satisfied: !!stepUp.satisfied,
                    enforced: !!stepUp.enforced,
                },
            },
        });
        witnessApprovalEvent(event).catch((err) => {
            console.warn('[DS-009] inbox approval WARD witness failed (non-fatal):', err.message);
        });
        return event;
    } catch (err) {
        console.error('[DS-009] Failed to append approval_event for inbox decision (decision outcome unaffected):', err.message);
        return null;
    }
}
