'use strict';
/**
 * Q-ORCH GW-P0 item 8 (AssistantQ plan v6.2 Phase 0): the typed delegation result (codex C1 shape).
 *
 * delegate_to_agent keeps every field it returned before (success, response, error, agent, tools_used, the approval
 * fields ...) and adds `delegation_result`, one object a caller can branch on without reading prose:
 *
 *   { schema, status, child_agent, parent_agent, invocation_id, reason, error_class, observed_at,
 *     approvals, artifacts, proposed_actions, confirmed_operation_ids, unresolved_items, evidence_refs, coverage,
 *     spend, text, text_truncated? }
 *
 * status: completed | partial | awaiting_approval | outcome_unknown | denied | failed | budget_exhausted.
 * C1 (calendarq codex run, section C1): "free text cannot turn these into success", so status is derived only from
 * the structured outcome (the refusal codes, the latency contract's action, the specialist's success flag, its held
 * approvals), never from the words of the answer.
 *
 * Approvals and artifacts the child produced are carried as data from every child reply of this hop (the first ask,
 * a #1105 re-ask, a reroute target), not flattened into the text. Fields C1 names that this collector does not record
 * yet stay present and empty (confirmed_operation_ids, evidence_refs), never invented.
 */

const SCHEMA = 'quox.delegation_result.v1';
const TEXT_CAP = 2000; // the full answer stays in `response`; this copy is bounded so a long answer is not sent twice
const lc = (s) => String(s || '').toLowerCase();

/** Approvals a child reply carried: an `approvals` array when present, else its single needs_approval. */
function approvalsOf(r) {
  if (!r || typeof r !== 'object') return [];
  const list = Array.isArray(r.approvals) ? r.approvals : (r.needs_approval ? [r.needs_approval] : []);
  return list.filter((a) => a && typeof a === 'object' && (a.approval_id || a.approvalId)).map((a) => ({
    approval_id: String(a.approval_id || a.approvalId),
    inbox_item_id: a.inbox_item_id ? String(a.inbox_item_id) : null,
    tool: a.tool || null,
    summary: a.summary || null,
    risk: a.risk || null,
    ...(r._agent ? { agent: r._agent } : {}),
  }));
}

/** Structured artifacts a child reply carried (normalizeDelegateResponse keeps them as `artifacts`). */
function artifactsOf(r) {
  if (!r || typeof r !== 'object' || !Array.isArray(r.artifacts)) return [];
  return r.artifacts.filter((a) => a && typeof a === 'object').map((a) => (r._agent && !a.agent ? { ...a, agent: r._agent } : a));
}

function dedupeApprovals(list) {
  const seen = new Set();
  return list.filter((a) => (seen.has(a.approval_id) ? false : (seen.add(a.approval_id), true)));
}

/** { status, reason, error_class } from the raw tool result and what the hop recorded. */
function classify(raw, meta, approvals) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const outcome = meta.outcome || null;
  // A refusal of the delegation itself (this hop or a reroute target's hop): roster, cycle, budget, identity, ...
  const refusal = r.error_code === 'delegation_denied' ? r
    : (outcome && outcome.result && outcome.result.error_code === 'delegation_denied' && r.success !== true ? outcome.result : null);
  if (refusal) {
    if (refusal.reason === 'budget') return { status: 'budget_exhausted', reason: 'budget', error_class: 'budget' };
    return { status: 'denied', reason: refusal.reason || 'denied', error_class: 'denied' };
  }
  if (!outcome) {
    // Nothing was handed on: every return before the nested turn is a refusal.
    if (r.success === true) return { status: 'completed', reason: null, error_class: null };
    const reason = meta.denied || (r.hatDenied ? 'hat' : null) || r.error_code || 'refused';
    return { status: 'denied', reason, error_class: 'denied' };
  }
  const action = outcome.action_taken;
  if (action === 'pending' || r.pending === true) return { status: 'outcome_unknown', reason: 'still_running', error_class: 'deadline' };
  if (approvals.length || r.status === 'awaiting_approval') return { status: 'awaiting_approval', reason: 'approval_pending', error_class: null };
  if (r.success === true) {
    if (r.primary_still_running) return { status: 'partial', reason: 'primary_still_running', error_class: null };
    return { status: 'completed', reason: null, error_class: null };
  }
  if (action === 'execute_error') return { status: 'failed', reason: 'execute_error', error_class: 'execute_error' };
  if (r.verification && r.verification.verified === false) return { status: 'failed', reason: r.verification.unverified || 'tool_unverified', error_class: 'tool_unverified' };
  if (r.degraded || (action && action !== 'completed' && action !== 'completed_over_budget' && !String(action).startsWith('rerouted'))) {
    return { status: 'failed', reason: action || 'degraded', error_class: 'deadline' };
  }
  return { status: 'failed', reason: r.error_code || 'specialist_failed', error_class: r.error_code || 'specialist_failed' };
}

/**
 * The typed object for one delegate_to_agent call.
 * @param {object} raw   the tool result delegate_to_agent built (unchanged)
 * @param {object} a
 * @param {object} a.input  the (canonicalised) delegate input
 * @param {object} a.ctx    the parent's tool ctx
 * @param {object} a.meta   what the hop recorded: { started_at, denied?, hopInvocations?, outcome?, childResults? }
 */
function buildDelegationResult(raw, { input = {}, ctx = {}, meta = {} } = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const outcome = meta.outcome || null;
  const child = lc((outcome && outcome.rerouted_to) || input.agent_id || r.agent);
  const children = Array.isArray(meta.childResults) ? meta.childResults : [];
  let approvals = dedupeApprovals(children.flatMap(approvalsOf));
  // The approval fields on the tool result itself (the D2 re-surface) when no child reply was recorded.
  if (!approvals.length && r.approvalId) {
    approvals = [{ approval_id: String(r.approvalId), inbox_item_id: r.inbox_item_id || null, tool: r.held_tool || null, summary: r.summary || null, risk: r.risk || null }];
  }
  const artifacts = children.flatMap(artifactsOf);
  const { status, reason, error_class } = classify(r, meta, approvals);
  const inv = meta.hopInvocations instanceof Map ? (meta.hopInvocations.get(child) || null) : null;
  const budget = (inv && inv.shared_budget) || null;
  const unresolved = [];
  if (status === 'outcome_unknown') unresolved.push({ kind: 'late_result', agent: lc(input.agent_id), handle: r.handle || null });
  if (r.primary_still_running) unresolved.push({ kind: 'late_result', agent: lc(r.primary_still_running.agent), handle: r.primary_still_running.handle || null });
  for (const a of approvals) unresolved.push({ kind: 'approval', approval_id: a.approval_id });
  const textFull = typeof r.response === 'string' ? r.response : (typeof r.error === 'string' ? r.error : '');
  const ran = r.tools_ran === 'unknown' ? 'unknown' : (Array.isArray(r.tools_used) ? r.tools_used : []);
  return {
    schema: SCHEMA,
    status,
    child_agent: child || null,
    parent_agent: lc(ctx.agentId) || 'quox',
    invocation_id: (inv && inv.invocation_id) || null,
    reason,
    error_class,
    observed_at: new Date().toISOString(),
    approvals,
    artifacts,
    proposed_actions: approvals.map((a) => ({ kind: 'approval', approval_id: a.approval_id, tool: a.tool, summary: a.summary })),
    confirmed_operation_ids: [],
    unresolved_items: unresolved,
    evidence_refs: [],
    coverage: { tools_ran: ran, ...(Array.isArray(r.tool_outcomes) ? { tool_outcomes: r.tool_outcomes.length } : {}) },
    spend: {
      elapsed_ms: outcome && Number.isFinite(outcome.elapsed_ms) ? outcome.elapsed_ms : Math.max(0, Date.now() - (Number(meta.started_at) || Date.now())),
      ...(budget ? { delegations_used: budget.used, delegations_cap: budget.cap } : {}),
      ...(r.reason === 'budget' && Number.isFinite(r.used) ? { delegations_used: r.used, delegations_cap: r.cap } : {}),
    },
    text: textFull.length > TEXT_CAP ? textFull.slice(0, TEXT_CAP) : textFull,
    ...(textFull.length > TEXT_CAP ? { text_truncated: true } : {}),
  };
}

/** The raw result with delegation_result added (additive: every existing field is unchanged). */
function withDelegationResult(raw, args) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  try {
    return { ...raw, delegation_result: buildDelegationResult(raw, args) };
  } catch (e) {
    console.warn(`[Delegation] typed result not built (${e.message}): the plain result is returned`);
    return raw;
  }
}

module.exports = { SCHEMA, TEXT_CAP, buildDelegationResult, withDelegationResult };
