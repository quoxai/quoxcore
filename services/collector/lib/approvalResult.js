/**
 * quox#791: read the stored outcome of a gated tool call.
 *
 * The HITL resume executor (toolResume.js) runs an approved tool and stores the
 * outcome in tool_approvals.result_json. This module is the ONE governed read of
 * that row, shared by:
 *   - withApprovalGate's `_approvalId` re-invocation (return the stored result,
 *     never "still pending", never a second execution), and
 *   - GET /api/v1/approvals/:id/result.
 * Org-scoped: a row belonging to another org is indistinguishable from absent.
 */
const toolApprovalStore = require('./toolApprovalStore.js');
const { redactSensitive } = require('./contentRedactor.js');

// Redact string LEAVES (never the serialised JSON: the redactor's patterns can
// swallow a closing quote and corrupt the document).
function redactResult(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return redactSensitive(value);
  if (depth > 12 || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactResult(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = redactResult(v, depth + 1);
  return out;
}

function parseStored(json) {
  if (!json) return null;
  try { return JSON.parse(json); } catch { return json; }
}

// MCP-14: an 'error' row whose action may still have run (resume wait timed out, or the row was
// swept after a crash mid-resume). Reported as outcome unknown, never as a plain failure.
const OUTCOME_UNKNOWN_REASONS = new Set(['timeout_outcome_unknown', 'stuck_resuming']);
function isOutcomeUnknown(row) {
  if (!row || row.status !== 'error' || !row.result_json) return false;
  const r = parseStored(row.result_json);
  return !!(r && typeof r === 'object' && OUTCOME_UNKNOWN_REASONS.has(r.reason));
}

// The gate's own stored fingerprint (approvalGate.getStoredInputFingerprint: the kept column, else the hash of input_json).
// Lazy: approvalGate requires this module. Null when there is no stored input (never an invented hash).
function storedFingerprint(row) {
  try {
    const r = require('./approvalGate.js').getStoredInputFingerprint(row.approval_id);
    return r && r.ok && typeof r.fingerprint === 'string' ? r.fingerprint : null;
  } catch { return null; }
}

/** The row, only if it belongs to orgId (and, when given, the same tool/agent). */
function scopedRow(approvalId, orgId, { toolName, agentId } = {}) {
  if (!approvalId || !orgId) return null;
  const row = toolApprovalStore.getByApprovalId(approvalId);
  if (!row || !row.org_id || row.org_id !== orgId) return null;
  if (toolName && row.tool_name !== toolName) return null;
  if (agentId && row.agent_id && row.agent_id !== agentId) return null;
  return row;
}

/**
 * The requester's three-state answer. "yes" ONLY when a HUMAN approved it with a verified step-up PIN;
 * an approval by a non-human, without a verified PIN, or with no recorded decision is "no" (never "yes").
 */
/**
 * FND_01M8HKGYY288WJTZEFR1D4N9XY: a caller-session approval (lane J, toolApprovalStore.CALLER_SESSION_RESUME_TOOLS)
 * records the person's yes in caller_approved_* and stays pending for the caller's own turn, so decided_* is never
 * written. Read the same auth-verified facts from there when no inbox-resume decision exists. The 'approver'
 * placeholder (no id came from the inbox) names nobody. Facts not recorded read as not human and no PIN.
 */
function callerDecision(row) {
  if (!row || row.decided_by) return null;
  const by = row.caller_approved_by;
  if (!row.caller_approved_at || !by || by === 'approver') return null;
  return { by: String(by), at: new Date(Number(row.caller_approved_at)).toISOString(), human: row.caller_approved_is_human === 1, pin: row.caller_approved_step_up === 1 };
}

function humanDecision(row) {
  if (row.status === 'pending') return 'pending';
  const cd = callerDecision(row);
  const human = row.decided_is_human === 1 || !!(cd && cd.human);
  const pin = row.decided_step_up === 1 || !!(cd && cd.pin);
  if ((row.status === 'approved' || row.status === 'error' || row.status === 'resuming') && human && pin) return 'yes';
  if (row.status === 'resuming' && !row.decided_at) return 'pending';
  return 'no';
}

/**
 * scope.viewer ({ userId, isAdmin }, user-JWT callers): the pre-existing fields stay org-scoped (an approver polls the
 * result of what it just approved: the TUI and approvalGate rely on it), but the person-proof fields
 * (human_decision, decided_by_human, step_up_verified) are only given to the requester of the approval
 * (tool_approvals.user_id) or an org admin; anyone else gets them as null. No viewer = service caller, all fields.
 *
 * human_decision 'no' means "NOT human-verified": a denial, withdrawal or expiry, an approval by an agent or without a
 * verified step-up PIN, or an approval with no recorded decision. Only 'yes' is evidence a person approved.
 */
function readApprovalResult(approvalId, orgId, scope) {
  const row = scopedRow(approvalId, orgId, scope);
  if (!row) return null;
  const viewer = scope && scope.viewer;
  const canSeeProof = !viewer || viewer.isAdmin || (row.user_id && row.user_id === viewer.userId);
  const done = row.status === 'approved' || row.status === 'error';
  const cd = callerDecision(row);
  // DS-009: the approver, present once a human decided through the inbox. Same org scoping as the row.
  const decided = row.decided_by ? {
    decided_by: { id: row.decided_by, name: row.decided_by_name || null, actor_type: row.decided_actor_type || 'user' },
    decided_at: row.decided_at || null,
    decided_via: { method: row.decided_method || null, channel: row.decided_channel || null },
  } : (cd ? {
    decided_by: { id: cd.by, name: null, actor_type: cd.human ? 'user' : 'unknown' },
    decided_at: cd.at,
    decided_via: { method: 'inbox_respond', channel: 'caller_session' },
  } : { decided_by: null, decided_at: null, decided_via: null });
  return {
    approval_id: row.approval_id,
    tool: row.tool_name,
    status: row.status,
    ...decided,
    // Booleans only, so the requester can learn WHO KIND decided without reading the approver's inbox item.
    decided_by_human: canSeeProof ? (row.decided_is_human === 1 || !!(cd && cd.human)) : null,
    step_up_verified: canSeeProof ? (row.decided_step_up === 1 || !!(cd && cd.pin)) : null,
    human_decision: canSeeProof ? humanDecision(row) : null,
    // QINTEL (VULCAN, FND_01M86TJWJ433KW2FJQWSJSWK3E): the held input's fingerprint, HASH ONLY (never input_json), behind the
    // same gate as the person-proof fields, so a proof binds this execution record to the exact input that was held.
    input_fingerprint: canSeeProof ? storedFingerprint(row) : null,
    executed_at: done && row.result_json ? new Date(Number(row.updated_at)).toISOString() : null,
    result: done || row.status === 'denied' ? redactResult(parseStored(row.result_json)) : null,
    ...(isOutcomeUnknown(row) ? { outcome_unknown: true } : {}),
    // Lane J: the person said yes and the row waits for the caller's own turn to run it once.
    ...(cd && row.status === 'pending' ? { awaiting_caller: true } : {}),
  };
}

/**
 * Gate-side outcome for a re-invocation carrying `_approvalId`. Returns null when
 * the caller should fall through to the existing (pending) handling.
 */
function storedApprovalOutcome(approvalId, toolName, ctx = {}) {
  // No org context: there is no scope to read a stored result under, so do not
  // claim "not found" either. Fall through to the legacy `_approvalId` poll path,
  // which keeps its own fingerprint, #670 org binding and single-use claim checks
  // (fd446d441 turned this case into a 404 and broke approved re-invocation).
  if (!ctx || !ctx.orgId) return null;
  const row = scopedRow(approvalId, ctx.orgId, { toolName, agentId: ctx.agentId });
  if (!row) {
    // Only claim "not found" when the local store knows the tool-approval table;
    // legacy QuoxFlow-only approvals (no local row) keep the old path.
    if (toolApprovalStore.getByApprovalId(approvalId)) {
      return { success: false, _inputInvalid: true, status: 404, error: 'Approval not found' };
    }
    return null;
  }
  const meta = (status, extra = {}) => ({ id: approvalId, status, ...extra });
  switch (row.status) {
    case 'approved':
    case 'error': {
      if (!row.result_json) {
        // Approved by the legacy poll path but nothing stored: let it continue.
        return row.status === 'approved' ? null : { success: false, error: 'Approved action failed; no output stored', _approval: meta('error') };
      }
      // A caller-session tool (lane J) only ever runs in the caller's own turn, and since ff539c4cf that run stores
      // its output too. Re-presenting the spent id is a second use, not a result poll: refuse it as used (the output
      // stays readable through `quox approvals result`), never replay the stored run as a fresh success.
      if (row.status === 'approved' && toolApprovalStore.CALLER_SESSION_RESUME_TOOLS && toolApprovalStore.CALLER_SESSION_RESUME_TOOLS.has(row.tool_name)) {
        return {
          success: false,
          error: 'This approval has already been used and cannot authorise another execution.',
          _approval: meta('already_processed', { executed: true, executed_at: new Date(Number(row.updated_at)).toISOString() }),
        };
      }
      const stored = redactResult(parseStored(row.result_json));
      const base = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : { output: stored };
      const unknown = isOutcomeUnknown(row);
      return {
        ...base,
        success: row.status === 'approved' ? base.success !== false : false,
        ...(unknown ? { outcome_unknown: true } : {}),
        _approval: meta(row.status, { executed: true, executed_at: new Date(Number(row.updated_at)).toISOString(), ...(unknown ? { outcome_unknown: true } : {}) }),
      };
    }
    case 'resuming':
      return {
        success: false,
        executing: true,
        message: `Approval ${approvalId} approved, executing. Re-check shortly (quox approvals result ${approvalId}).`,
        _approval: meta('executing'),
      };
    case 'denied':
      return { success: false, error: 'Action denied', _approval: meta('denied') };
    case 'withdrawn':
      return { success: false, error: 'Action withdrawn by the requester', _approval: meta('withdrawn') };
    case 'expired':
    case 'expire_close_failed':
      return { success: false, error: 'Approval request has expired', _approval: meta('expired') };
    default:
      return null; // pending: existing behaviour
  }
}

module.exports = { readApprovalResult, storedApprovalOutcome };
