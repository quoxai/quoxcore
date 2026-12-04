'use strict';
/**
 * OBJECTIVES-CHAT (objeng journey round 2, 2026-10-25): "approve the plan" typed into chat.
 *
 * A chat agent never approves on a human's behalf (approvalGate: approve_request / deny_request by an
 * agent file a proposal). But when the thing being approved is an objective checkpoint that is ALREADY
 * waiting for the human, a second proposal card is just noise: the journey stacked two duplicate cards
 * and never pointed at the real checkpoint. Before the gate runs, look at the org's pending objective
 * checkpoints; if the id the model named is one of them (checkpoint, objective or its inbox item), or is
 * not a real QuoxFlow approval at all while checkpoints are pending, return the existing checkpoint and
 * hand the terminal /approvals (the TUI asks y/N and the human answers there). Nothing is filed, nothing
 * is resolved. Org comes from the turn, never the model. A failed read falls through to the normal gated
 * path (it is logged, never reported as "nothing pending").
 */

const tasksUrl = () => `http://${process.env.TASKS_HOST || 'tasks'}:${process.env.TASKS_PORT || '3104'}`;
const hdrs = (ctx) => ({ 'X-Org-Id': ctx.orgId, 'X-User-Id': ctx.userId || '', 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' });

async function fetchPending(ctx) {
  try {
    const res = await fetch(`${tasksUrl()}/api/checkpoints/pending?limit=100`, { headers: hdrs(ctx), signal: AbortSignal.timeout(8000) });
    if (!res.ok) { console.warn(`[ObjectivePendingGate] pending checkpoints unreadable (HTTP ${res.status}); using the normal approval path`); return null; }
    const body = await res.json();
    return Array.isArray(body && body.checkpoints) ? body.checkpoints : [];
  } catch (e) {
    console.warn(`[ObjectivePendingGate] pending checkpoints unreadable (${(e && e.code) || (e && e.message)}); using the normal approval path`);
    return null;
  }
}

async function isRealApproval(id, ctx, quoxflowUrl) {
  try {
    const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
    const res = await fetch(`${quoxflowUrl}/api/approvals/${encodeURIComponent(id)}`, {
      headers: { ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}), 'X-Org-ID': ctx.orgId },
      signal: AbortSignal.timeout(8000),
    });
    return res.ok;
  } catch { return true; } // cannot tell: assume real, so the normal path decides
}

const verb0 = (toolName) => (toolName === 'deny_request' ? 'deny' : 'approve');
const brief = (c) => ({ checkpoint_id: c.id, objective_id: c.objectiveId || null, objective: c.objectiveTitle || null, type: c.checkpointType || null, title: c.title || null });

// The named id matched nothing and several checkpoints wait: never guess which one the person meant.
function surfaceMany(verb, list) {
  return {
    success: true, already_pending: true, new_card_filed: false, checkpoint_id: null, objective_id: null,
    candidates: list.slice(0, 10).map(brief), other_pending: Math.max(list.length - 10, 0),
    suggested_command: '/approvals', reason: 'answer the pending objective checkpoint',
    message: `Not filed: ${list.length} objective checkpoints are ALREADY waiting for a person and the id given matched none of them, so no new approval card was created and nothing was resolved. A chat agent cannot ${verb} on a human's behalf. Name the one(s) the user's words refer to from candidates (by objective title), tell them it is waiting on them, and that the terminal is being offered /approvals so they can answer it there. Do not call this tool again.`,
  };
}

/** -> null (carry on with the normal path) | the result to return to the model. */
async function surfaceExistingPending(toolName, input, ctx, { quoxflowUrl } = {}) {
  if (!ctx || !ctx.orgId || !ctx.agentId) return null;
  if (input && input._approvalId) return null; // a human-confirmed resume, not a fresh chat ask
  const id = String((input && input.approval_id) || '').trim();
  const list = await fetchPending(ctx);
  if (!list || list.length === 0) return null;
  let match = list.find((c) => id && (c.id === id || c.objectiveId === id || c.inboxItemId === id || c.inbox_item_id === id));
  if (!match) {
    if (id && await isRealApproval(id, ctx, quoxflowUrl)) return null;
    if (list.length > 1) return surfaceMany(verb0(toolName), list);
    match = list[0];
  }
  const verb = toolName === 'deny_request' ? 'deny' : 'approve';
  return {
    success: true,
    already_pending: true,
    new_card_filed: false,
    checkpoint_id: match.id,
    objective_id: match.objectiveId || null,
    objective: match.objectiveTitle || null,
    type: match.checkpointType || null,
    title: match.title || null,
    other_pending: Math.max(list.length - 1, 0),
    suggested_command: '/approvals',
    reason: `answer the pending ${match.checkpointType || 'objective'} checkpoint`,
    message: `Not filed: objective checkpoint ${match.id}${match.objectiveTitle ? ` ("${match.objectiveTitle}")` : ''} is ALREADY waiting for a person, so no new approval card was created and nothing was resolved. A chat agent cannot ${verb} on a human's behalf. The terminal is being offered /approvals so the person can answer it there (or: quox objective ${verb === 'deny' ? 'deny' : 'approve'}-checkpoint ${match.objectiveId || '<objective>'} ${match.id}). Tell the user it is waiting on them and where; do not call this tool again.`,
  };
}

module.exports = { surfaceExistingPending };
