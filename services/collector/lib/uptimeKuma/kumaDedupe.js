/**
 * NQ-KUMA: one pending approval per (org, tool, canonical input).
 *
 * Two identical `kuma_monitor_pause {id:4}` proposals (one from `quox agent exec`, one from chat) used to file two
 * approvals, and approving both ran the write twice. The house gate already merges a repeat inside one conversation;
 * these writes have no shared conversation, so before the gate files a new approval we look the pending one up in
 * the approval store (the same store and input fingerprint the gate writes) and hand that back instead.
 */

'use strict';

/** The pending-approval result for an identical proposal already waiting, or null. Never throws (a failed lookup files a fresh approval). */
function existingPending(toolName, gateInput, ctx) {
  try {
    if (!ctx || !ctx.orgId || !gateInput) return null;
    const stripped = { ...gateInput };
    delete stripped._approvalId; delete stripped._resumeToken;
    const dup = require('../toolApprovalStore').findPendingDuplicateOrgWide({ org_id: ctx.orgId, tool_name: toolName, input_json: JSON.stringify(stripped) });
    if (!dup) return null;
    return {
      success: false,
      pending: true,
      deduplicated: true,
      approvalId: dup.approval_id,
      message: `Already awaiting approval. ID: ${dup.approval_id}. An identical request is waiting for a person; no second approval was filed.`,
      _approval: { id: dup.approval_id, status: 'pending' },
    };
  } catch (e) {
    console.warn('[kumaDedupe] lookup failed (filing a fresh approval):', e && e.message);
    return null;
  }
}

module.exports = { existingPending };
