'use strict';

/**
 * The per-call receipts of POST /api/v1/tools/execute (every `quox tool exec`, the CLI-tools chat path), in one place.
 *
 * Receipts honesty (SITE-CLI 2026-10-17): the route wrote success:true into aocl.run.complete, ops.tool.executed and
 * aocl.tool.execute whenever the tool did not THROW, so a tool that refused by RETURNING { success:false } was
 * witnessed as a success (live: a gripe refused at the connector choke, repo_not_allowed, carried three success:true
 * receipts). A returned failure now gets the same .failed receipts as a thrown one. A call held for a human is not a
 * failure (same rule as claudeMessagesDispatcher / openaiInvokeDispatcher). The failure payloads are the route's own,
 * unchanged; the success receipts stay inline in server.js.
 */

// HELD = waiting on a human approval: it carries an approval marker. A bare pending:true with no approval is a call
// still RUNNING (a delegation past its wait deadline, live 2026-10-17 08:00:03), which is not "held for approval".
function isHeld(r) {
  return !!r && typeof r === 'object' && ((r._approval && r._approval.status === 'pending')
    || r.status === 'pending_approval' || r.status === 'held'
    || (r.pending === true && !!(r.approvalId || r.approval_id)));
}
const isPending = (r) => !!r && typeof r === 'object' && r.pending === true && !isHeld(r);

/**
 * What a chat dispatcher tells the MODEL about a call that has not finished, or null when it has. The one held rule
 * for the receipts AND the model (HYPERION review): an approval hold says pending_approval with the approval id; a
 * call still running says in_progress with its handle, never "awaiting approval".
 */
function modelPendingContent(toolName, r) {
  if (isHeld(r)) {
    return JSON.stringify({
      status: 'pending_approval',
      approval_id: (r._approval && r._approval.id) || r.approvalId || r.approval_id || null,
      message: r.message || r.error || 'Waiting for a human to approve this action.',
      tool: toolName,
    });
  }
  if (isPending(r)) {
    return JSON.stringify({
      status: 'in_progress',
      ...(r.handle ? { handle: r.handle } : {}),
      message: r.message || r.error || r.response || 'Still running; the result will arrive later.',
      tool: toolName,
    });
  }
  return null;
}

/** 'ok' | 'failed' | 'held' | 'pending' for one call: { result } after a return, { error } after a throw. */
function classifyRouteResult({ result, error } = {}) {
  if (error) return 'failed';
  if (isHeld(result)) return 'held';
  if (isPending(result)) return 'pending';
  if (result && typeof result === 'object' && result.success === false) return 'failed';
  return 'ok';
}

const errorText = ({ result, error }) => String((error && error.message) || (result && (result.error || result.message)) || 'failed');

function emitToolRouteReceipts({
  outcome, result, error, tool_name, ctx = {}, input, durationMs, runStartCorr, corrId, aeeIntent = null,
  aoclClassification = null, toolActionCommit = null, voltRunId,
  storeAuditEnvelope, voltEmitter, recordNocOutcome, settle, browser = null,
}) {
  const from = `agent.${ctx.agentId || 'quox'}`;
  const ids = { tool_name, agent_id: ctx.agentId, user_id: ctx.userId, org_id: ctx.orgId, duration_ms: durationMs };
  const camel = { orgId: ctx.orgId, userId: ctx.userId, agentId: ctx.agentId };
  // QUOXIDENTITY F2b: attach-lease callers only, names the human who holds the lease alongside the agent that acted
  // QUOXIDENTITY AS-12: plus the verified human of an oculus chat-turn run (toolEvidence.holderAttribution)
  const lease = require('./toolEvidence.js').holderAttribution(ctx);
  const aocl = aoclClassification ? { aocl: aoclClassification } : {};
  // QUOXTRUST T1/D1: bind the effective (or attempted) action, content-free, into the receipt
  const action = toolActionCommit ? { canonical_action: toolActionCommit } : {};
  // BROWSERQ-P2 S7: a browser_* call's receipt binds its trace, write and input (browserReceiptBlock)
  const browserBlock = browser && typeof browser === 'object' ? { browser } : {};

  // MCP-AUDIT-1b: the tool RETURNED (ok or a returned failure): VOLT records what it returned
  if (!error && outcome === 'failed') {
    voltEmitter.emit(voltRunId, 'tool.call.executed', {
      actor: {
        actor_type: 'agent',
        actor_id: ctx.agentId || 'quox',
        ...require('./toolEvidence.js').holderAttribution(ctx),
      },
      tool: tool_name,
      input: input || {},
      output: result,
      duration_ms: durationMs,
    });
  }

  // the route writes the success receipts itself (unchanged); the failure and held receipts live here
  if (outcome !== 'failed' && outcome !== 'held' && outcome !== 'pending') throw new Error(`emitToolRouteReceipts: outcome must be 'failed' or 'held' or 'pending' (got ${outcome})`);

  // quox#1235: HELD for a human. Nothing ran, so no executed event, no failRun, no NOC outcome; the request's run
  // completes with the hold recorded; status 'held' + the approval id (the trace links to the inbox item), success
  // never set. The held receipt settles the evidence obligation: a receipt was delivered, and the resumed call after
  // approval writes its own.
  // A call still RUNNING (pending, no approval: a delegation past its wait deadline) is witnessed the same way under
  // its own word: status 'pending' + the handle to follow it, no success, not failed; the late answer is its own record.
  if (outcome === 'held' || outcome === 'pending') {
    const approvalId = outcome === 'held' ? ((result && (result.approvalId || result.approval_id || (result._approval && result._approval.id))) || null) : null;
    const handle = outcome === 'pending' ? ((result && result.handle) || null) : null;
    const st = { status: outcome, ...(approvalId ? { approval_id: approvalId } : {}), ...(handle ? { handle } : {}) };
    voltEmitter.emit(voltRunId, `tool.call.${outcome}`, { tool: tool_name, ...(outcome === 'held' ? { approval_id: approvalId } : { handle }), duration_ms: durationMs });
    voltEmitter.completeRun(voltRunId);
    storeAuditEnvelope({ type: 'event', from, to: 'system.aocl', intent: `aocl.run.${outcome}`, corr: runStartCorr,
      payload: { ...ids, ...st, source: 'mcp', ...camel } });
    const receipt = storeAuditEnvelope({ type: 'event', from, to: 'system.tools', intent: aeeIntent ? `${aeeIntent}.${outcome}` : `ops.tool.${outcome}`, corr: corrId,
      payload: { ...ids, ...st, ...aocl, ...lease, ...action, ...browserBlock } });
    if (receipt && receipt.stored && ctx._executionIntentId) { try { settle(ctx._executionIntentId, receipt.id); } catch { /* stays owed */ } }
    storeAuditEnvelope({ type: 'event', from, to: 'system.aocl', intent: `aocl.tool.execute.${outcome}`, corr: corrId,
      payload: { ...ids, ...st, source: 'mcp', ...camel, ...aocl } });
    return { outcome, receipt_id: receiptId(receipt) };
  }
  const err = errorText({ result, error });
  voltEmitter.failRun(voltRunId, error || new Error(err));
  // MCPB-HARDEN-1c: aocl.run.failed so the trace viewer sees failed tool calls
  storeAuditEnvelope({ type: 'error', from, to: 'system.aocl', intent: 'aocl.run.failed', corr: runStartCorr,
    payload: { ...ids, error: err.slice(0, 200), source: 'mcp', ...camel } });
  // AEE-CORE-1: the failure receipt shares the success path's corr, so it stays chained to its chat/session
  const receipt = storeAuditEnvelope({ type: 'error', from, to: 'system.tools', intent: aeeIntent ? `${aeeIntent}.failed` : 'ops.tool.failed', corr: corrId,
    payload: { ...ids, error: err.slice(0, 200), ...aocl, ...lease, ...action, ...browserBlock } });
  if (receipt && receipt.stored && ctx._executionIntentId) { try { settle(ctx._executionIntentId, receipt.id); } catch { /* stays owed */ } }
  // MCP-AUDIT-1c: AOCL failure trace
  storeAuditEnvelope({ type: 'error', from, to: 'system.aocl', intent: 'aocl.tool.execute.failed', corr: corrId,
    payload: { ...ids, error: err.slice(0, 200), source: 'mcp', ...camel, ...aocl } });
  recordNocOutcome(tool_name, false, durationMs, { orgId: ctx.orgId, agentId: ctx.agentId, userId: ctx.userId, error: err });
  return { outcome: 'failed', receipt_id: receiptId(receipt) };
}

const receiptId = (r) => (r && r.stored && r.id ? r.id : null);

// ---------------------------------------------------------------------------
// BROWSERQ-P2 S7 (PHASE2_DESIGN section 4, D2-4, D2-6): the browser receipt block.
// ---------------------------------------------------------------------------

const crypto = require('node:crypto');
const { digestPageString } = require('./browserBoundary.js');

const REF_RE = /^e[1-9][0-9]{0,6}$/;
const TRACE_REF_RE = /^btr_[0-9a-f]{8,64}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const ID_RE = /^[A-Za-z0-9_.:%-]{1,256}$/;
const ROLE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const MATCH_LEVELS = new Set(['exact', 'changed', 'semantic', 'unique']);

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const pick = (re, ...vals) => { for (const v of vals) if (typeof v === 'string' && re.test(v)) return v; return null; };
const httpUrl = (v) => {
  if (typeof v !== 'string' || v.length > 2048) return null;
  // origin + path only: a query string or fragment can carry page data or tokens (S7 follow-up)
  try { const u = new URL(v); return u.protocol === 'http:' || u.protocol === 'https:' ? `${u.origin}${u.pathname}` : null; } catch { return null; }
};

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (isObj(value)) { const o = {}; for (const k of Object.keys(value).sort()) o[k] = canonicalJson(value[k]); return o; }
  return value;
}

/**
 * definition_hash: sha256 of the canonical tool input (underscore control fields such as _approvalId and
 * _resumeToken dropped, keys sorted). The same bytes approvalGate.computeInputFingerprint hashes, so a
 * receipt and the approval it ran under name the same action.
 */
function definitionHash(input) {
  const stripped = {};
  if (isObj(input)) for (const k of Object.keys(input)) if (!k.startsWith('_')) stripped[k] = input[k];
  return crypto.createHash('sha256').update(JSON.stringify(canonicalJson(stripped))).digest('hex');
}

/** A page-derived string as {len, sha256, trace_ref?}; an existing digest is re-validated, anything else dropped. */
function safeDigest(v, traceRef) {
  if (typeof v === 'string') return digestPageString(v, traceRef || undefined);
  if (isObj(v) && Number.isInteger(v.len) && v.len >= 0 && typeof v.sha256 === 'string' && HEX64_RE.test(v.sha256)) {
    const tr = pick(TRACE_REF_RE, v.trace_ref, traceRef);
    return { len: v.len, sha256: v.sha256, ...(tr ? { trace_ref: tr } : {}) };
  }
  return undefined;
}

/**
 * The `browser` block of a browser_* call's receipt, or null for a tool not flagged _returnsReceiptId.
 * Allowlist only: every field is re-validated from the (boundary-wrapped) result's trusted keys and its
 * `_receipt`; `untrusted` is never read; target name/value/role that are page text are digests.
 */
function browserReceiptBlock({ tool_name, toolDef, input, result, ctx } = {}) {
  if (!toolDef || toolDef._returnsReceiptId !== true) return null;
  const r = isObj(result) ? result : {};
  const rc = isObj(r._receipt) ? r._receipt : {};
  const inp = isObj(input) ? input : {};
  const trace_ref = pick(TRACE_REF_RE, rc.trace_ref, r.trace_ref);
  const block = {
    plane: rc.plane === 'act' || rc.plane === 'inspect' ? rc.plane : 'act',
    engine: pick(CODE_RE, rc.engine) || 'screencap',
    tool: String(tool_name || ''),
    effect: pick(CODE_RE, rc.effect) || String(tool_name || '').replace(/^browser_/, ''),
    session_id: pick(ID_RE, rc.session_id, inp.session_id),
    tab_id: pick(ID_RE, rc.tab_id),
    requested_url: httpUrl(rc.requested_url) || httpUrl(inp.url),
    final_url: httpUrl(rc.final_url) || httpUrl(r.final_url),
    outcome: pick(CODE_RE, rc.outcome, r.outcome),
    dispatched: typeof rc.dispatched === 'boolean' ? rc.dispatched : (typeof r.dispatched === 'boolean' ? r.dispatched : null),
    code: pick(CODE_RE, r.code, r.error_code),
    write_id: pick(ID_RE, rc.write_id, r.write_id),
    trace_ref,
    trace_head_hash: pick(HEX64_RE, rc.trace_head_hash, r.trace_head_hash),
    before_state_hash: pick(HEX64_RE, rc.before_state_hash),
    after_state_hash: pick(HEX64_RE, rc.after_state_hash),
    // sha256 of the org's act-site policy + origin allowlist as ScreenCap's org gate loaded it (orgSiteGate.policyVersion)
    policy_version: pick(HEX64_RE, rc.policy_version),
    definition_hash: definitionHash(inp),
  };
  const t = isObj(rc.target) ? rc.target : null;
  const target = {};
  if (t) {
    const ref = pick(REF_RE, t.ref);
    if (ref) target.ref = ref;
    if (Number.isInteger(t.rev) && t.rev >= 0) target.rev = t.rev;
    const doc = pick(ID_RE, t.doc_id);
    if (doc) target.doc_id = doc;
    if (typeof t.role === 'string' && t.role) target.role = ROLE_RE.test(t.role) ? t.role : safeDigest(t.role, trace_ref);
    for (const k of ['name', 'value']) { const d = safeDigest(t[k], trace_ref); if (d) target[k] = d; }
    if (MATCH_LEVELS.has(t.match_level)) target.match_level = t.match_level;
  }
  const snap = pick(ID_RE, inp.snapshot_id);
  if (snap) target.snapshot_id = snap;
  block.target = Object.keys(target).length ? target : null;
  const ca = ctx && isObj(ctx._claimedApproval) ? ctx._claimedApproval : null;
  if (ca && typeof ca.approval_id === 'string' && ca.approval_id) {
    block.approval = { id: ca.approval_id, approver_id: typeof ca.approver === 'string' && ca.approver ? ca.approver : null };
  }
  return block;
}

/** D2-4: the response gains receipt_id only for a tool flagged _returnsReceiptId, and only for a stored receipt. */
function withReceiptId(toolDef, body, receipt) {
  if (!toolDef || toolDef._returnsReceiptId !== true || !isObj(body)) return body;
  const id = receiptId(receipt) || (isObj(receipt) && receipt.receipt_id ? receipt.receipt_id : null);
  return id ? { ...body, receipt_id: id } : body;
}

// HTTP status for a governance early-return (_governanceDenied). A call HELD for a human by a require_approval policy
// (pending + an approval id: the card is filed, nothing ran) is a 200 with the pending body, like the in-tool gate path;
// answering 403 made `quox tool exec` exit 4 and hid the hold from the chat turn. A deny keeps its own status or 403.
function governanceResponseStatus(result) {
  if (result && result.pending === true && (result.approvalId || result._approval?.id)) return 200;
  return (result && result.status) || 403;
}

module.exports = { emitToolRouteReceipts, classifyRouteResult, isHeld, isPending, modelPendingContent, governanceResponseStatus, browserReceiptBlock, withReceiptId, definitionHash };
