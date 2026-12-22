/**
 * Agent Tool Definitions & Executors
 *
 * Maps agent tools to native executors and bastion API.
 * Used by the /chat/claude endpoint to give Claude real tool execution.
 *
 * TOOLS MUST BE DEFINED HERE to be executable. If a tool name appears
 * in agentRegistry.js but not here, it will silently fail.
 */

const BASTION_URL = process.env.BASTION_URL || '';
const BASTION_TOKEN = process.env.BASTION_API_TOKEN || '';
const { BASTION_UNAVAILABLE_MESSAGE } = require('./bastionUnavailable');
const { screencapExecute, withBrowserCallerOrg } = require('./screencapExecute');
const { decisionBrief } = require('./decisionBrief.js');
const QUOXFLOW_URL = process.env.QUOXFLOW_URL || 'http://quoxflow:3200';
// QUOXON (proof vault/chatgen-vault-lease-list): list_approvals reads QuoxFlow's workflow approval store only. Credential
// lease requests are Approvals inbox items in the auth service (kind approval, payload type credential_lease), so an
// empty list was read as "no agent has asked". Every result says what it covers and where the rest lives.
const LIST_APPROVALS_COVERAGE = Object.freeze({
  covers: 'QuoxFlow workflow approvals only',
  answer_rule: 'Quote each title word for word, as `quox approvals workflows` shows it, then explain it if that helps. Count only these approvals as waiting: paused runs from list_executions are not approvals.',
  not_covered: 'Approvals inbox cards (credential lease requests, agent action cards, quox ask decisions) are not in this list: read them with inbox_pending (kind "approval"); credential leases and their status are `quox vault lease list`. An empty list here does not mean nothing is waiting.',
});

// Native tool executors (Phase 3.2 — replace n8n webhooks with direct execution)
const { buildCanonicalAction, actionEvidenceCommitment } = require('./canonicalAction.js');
// QUOXTRUST F1 (FND_..TQ7): an authenticated ctx.orgId is authoritative and wins
// over any caller-supplied input.org_id; input.org_id is honoured only on the
// trusted internal/agentic path (no ctx.orgId). Single tenant-isolation rule.
const { resolveToolOrgId } = require('./toolExecuteOrgScope.js');
const { dockerStatus, dockerExtended } = require('./toolExecutors/docker');
const { runSafeRead, dockerRead } = require('./bastionSafeRead.js');
const { proxmoxVms, proxmoxTemplatesList, proxmoxContainers, proxmoxCluster, proxmoxStorage, proxmoxVmAction, proxmoxHaStatus, proxmoxNodeResources, proxmoxVmResolve } = require('./toolExecutors/proxmox');
const { networkCheck } = require('./toolExecutors/network');
const { systemAdmin } = require('./toolExecutors/system');
const { securityAudit, sslCertificates } = require('./toolExecutors/security');
const { metricsQuery, alertsManage } = require('./toolExecutors/monitoring');
const { withApprovalGate, checkStorePolicies, createApprovalRequest, isSafeUnderPolicyOutage, destructiveDirectAuthorizes, settingsWriteNeedsCard, browserActWriteNeedsCard } = require('./approvalGate');
// QUOXTRUST FND_01M3SGFV: strict allowlist validator for model-supplied values that get
// interpolated into a shell command sent to callBastion (docker_fleet_logs/stats container_id).
const { isSafeShellArg } = require('./shellSafe.js');

// QUOXTRUST T5/T9 (FND_..SCFP) — the shared read-only fleet-command classifier lives in
// services/shared, which is at ../../shared in the source tree but /app/services-shared in
// the container image (Dockerfile flattens services/collector -> /app). Resolve across both
// layouts, cache once, and FAIL CLOSED (classify everything as an effect → gate) if it
// cannot load — over-gate is safe, under-gate is the vuln.
// QUOXTRUST v1.4 CF1 — redact tool input before logging. The prior
// `JSON.stringify(input).substring(0,200)` dumped every tool call's raw args to
// the collector log, including free-text command/query/body fields that can carry
// a literal credential (e.g. an ssh_exec command with an inline token). Mask
// secret-named keys and reduce free-text fields to a length, so the diagnostic
// (which agent, which tool, which params) survives without ever emitting a secret.
// Allowlist-by-shape, never dump-then-redact.
const _LOG_SECRET_KEY_RE = /secret|token|password|passphrase|credential|private[_-]?key|api[_-]?key|authorization|cookie|session/i;
const _LOG_FREE_TEXT_KEY_RE = /^(command|cmd|query|body|script|input|prompt|content|message|text|sql|args|payload)$/i;
function summarizeToolInputForLog(input) {
  if (input == null || typeof input !== 'object') return typeof input;
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (_LOG_SECRET_KEY_RE.test(k)) { out[k] = '[redacted]'; continue; }
    if (typeof v === 'string') {
      out[k] = _LOG_FREE_TEXT_KEY_RE.test(k) ? `[str:${v.length}]` : (v.length > 64 ? `${v.slice(0, 64)}…[+${v.length - 64}]` : v);
    } else if (v && typeof v === 'object') {
      out[k] = Array.isArray(v) ? `[array:${v.length}]` : '[object]';
    } else {
      out[k] = v;
    }
  }
  return out;
}

let _fleetReadClassifier = null;
function _getFleetReadClassifier() {
  if (_fleetReadClassifier) return _fleetReadClassifier;
  for (const p of ['../../shared/fleetReadAllowlist.cjs', '../services-shared/fleetReadAllowlist.cjs']) {
    try {
      const m = require(p);
      if (m && typeof m.isAllowlistedFleetRead === 'function') {
        // QUOXON 2026-10-28: also accept a strict read-only SCRIPT (qm/pvesm/vgs/lvs reads, ; and && sequences, display-only pipes)
        let script = null;
        try { script = require(p.replace('fleetReadAllowlist', 'fleetReadScript')).isReadOnlyFleetScript; } catch { /* single-command allowlist only */ }
        _fleetReadClassifier = (c) => m.isAllowlistedFleetRead(c) === true || (typeof script === 'function' && script(c) === true);
        return _fleetReadClassifier;
      }
    } catch { /* try next layout */ }
  }
  console.warn('[Tools] fleetReadAllowlist not resolvable — remote_ssh fails CLOSED (all commands gated)');
  _fleetReadClassifier = () => false; // fail closed: nothing is "read-only" → everything gates
  return _fleetReadClassifier;
}
// BASTION-JANUS P3: the SAME classifier ssh_exec's gate uses, for the fleet recipe planner (dispatch shape only).
function isFleetReadCommand(command) { return _getFleetReadClassifier()(command) === true; }
// QUOXTRUST T9/D4 — the reference monitor: the single shared GOV-4 governance +
// approval decision, used by BOTH the native and connector dispatch paths so one
// org policy governs every path (closes finding 5.1). Deps injected to avoid a
// circular require (they live in approvalGate, imported just above).
const referenceMonitor = require('./referenceMonitor');
const { classifyPluginToolEffect } = require('./effectVerbs');
// Proof case actions/action-delete: a native destructive tool the human asked for directly runs with no card, recorded
// as an audit row (intent quox.approval.direct_request, basis "direct human request", the quoted ask). Only the
// native path injects these; the connector path keeps the #1290 card.
const chatWorkflowDrafts = require('./chatWorkflowDrafts.js');
// quox#1540: the real active state and next run of a workflow, taken from QuoxFlow's create/update answer
// (trigger_state, read from the live scheduler after arming). `state` is the sentence chat reports; it never guesses:
// with no trigger_state (an older QuoxFlow) the next run is unknown and chat is told to check list_schedules.
function workflowStateFields(wf, opts = {}) {
  const ts = wf && typeof wf.trigger_state === 'object' && wf.trigger_state ? wf.trigger_state : null;
  const active = ts && typeof ts.active === 'boolean' ? ts.active : (typeof wf?.active === 'boolean' ? wf.active : null);
  if (!ts) {
    return { active, next_run_at: null, state: `QuoxFlow reports active=${active === null ? 'unknown' : active} but did not report its live schedule, so the next run is unknown: check list_schedules with this workflow_id before saying when (or whether) it fires.` };
  }
  const rows = Array.isArray(ts.schedules) ? ts.schedules : [];
  const schedules = rows.map((r) => ({ node_id: r.node_id, expression: r.expression, timezone: r.timezone, state: r.state, next_run_at: r.next_run_at ?? null }));
  const next = ts.next_run_at || null;
  const staleRows = rows.filter((r) => r.saved_expression && r.saved_expression !== r.expression);
  let state;
  const wfNodes = Array.isArray(wf?.definition?.nodes) ? wf.definition.nodes : (Array.isArray(wf?.nodes) ? wf.nodes : null);
  const manualOnly = wfNodes !== null && !wfNodes.some((n) => n && typeof n.type === 'string' && n.type.startsWith('trigger:'));
  if (active === false && opts.created && manualOnly) {
    state = 'Created. It has no trigger, so it runs only when started (execute_workflow or the dashboard).';
  } else if (active === false && opts.created) {
    // Owner decision 2026-11-05: a plain create is not armed. Say so, and offer the one step that arms it.
    state = 'Created, inactive (NOT active): its schedule or trigger is not armed and it will not run on its own. Tell the user it was created but is NOT active, and offer to arm it: if they say "turn it on", call activate_workflow with this workflow_id.';
  } else if (active === false) {
    state = 'Inactive: its triggers are not registered and it will not run on its own. Call activate_workflow only if the user wants it switched on.';
  } else if (ts.armed && next) {
    const sch = rows.find((r) => r.next_run_at === next) || rows[0];
    state = `Active now: QuoxFlow armed it when it was created, schedule ${sch ? `${sch.expression} (${sch.timezone})` : ''}, next run ${next}. Report it as active and armed (no activate_workflow call is due).`;
  } else if (ts.armed) {
    state = 'Active now: its webhook or event trigger is registered. Report it as active and armed (no activate_workflow call is due).';
  } else if (rows.length === 0 && ts.stale) {
    state = 'Active flag set, but its schedule trigger is not registered with the live scheduler, so it will not fire on a schedule. Say so; deactivate_workflow then activate_workflow re-registers it.';
  } else {
    state = 'Active flag set, with no trigger registered: it runs only when started (execute_workflow or the dashboard).';
  }
  if (staleRows.length) {
    state += ` The running schedule still uses ${staleRows.map((r) => r.expression).join(', ')}, not the saved ${staleRows.map((r) => r.saved_expression).join(', ')}: deactivate_workflow then activate_workflow to arm the new schedule, and say so.`;
  }
  return { active, next_run_at: next, schedules, ...(ts.stale ? { stale: true } : {}), state };
}
// QUOXON update_workflow gate: has QuoxFlow ever run this workflow (any path: chat, schedule, dashboard)? true/false
// only on a 2xx with a readable list; anything else throws, and the monitor keeps the card (fail closed).
async function _quoxflowWorkflowHasRun(orgId, workflowId) {
  const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
  const res = await fetch(`${QUOXFLOW_URL}/api/executions?workflowId=${encodeURIComponent(workflowId)}&limit=1`, {
    method: 'GET',
    headers: { 'Content-Type': 'application/json', ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}), 'X-Org-ID': orgId },
  });
  if (!res.ok) throw new Error(`QuoxFlow executions returned ${res.status}`);
  const data = await res.json();
  const rows = data && Array.isArray(data.data) ? data.data : (Array.isArray(data) ? data : null);
  if (!rows) throw new Error('QuoxFlow executions answer had no list');
  const total = Number((data && (data.pagination?.total ?? data.meta?.total)) ?? rows.length);
  return rows.length > 0 || (Number.isFinite(total) && total > 0);
}
const GOV_MONITOR_DEPS = {
  checkStorePolicies, isSafeUnderPolicyOutage, createApprovalRequest,
  // quox#1748: a policy-held caller-session tool (quox_cli_write) approved in the inbox, retried on the caller's own
  // turn. Server-side row lookup only; see approvalGate.callerSessionApprovalCandidate.
  callerSessionApproval: (toolName, input, ctx, holdPolicyId) => require('./approvalGate').callerSessionApprovalCandidate(toolName, input, ctx, holdPolicyId),
  directDestructiveAuthorizes: destructiveDirectAuthorizes,
  unheldOwnDraft: (toolName, input, ctx) => chatWorkflowDrafts.isUnheldOwnDraft(toolName, input, ctx, { hasRun: _quoxflowWorkflowHasRun }),
  recordDirectHumanRequest: (rec) => {
    if (!_auditEmitter) { console.warn(`[Tools] direct-request audit row not written for ${rec.tool}: audit emitter unwired`); return; }
    _auditEmitter({
      type: 'event', from: `agent.${rec.agentId || 'quox'}`, to: 'system.approvals', intent: 'quox.approval.direct_request',
      corr: rec.conversationId || undefined,
      payload: {
        tool_name: rec.tool, basis: rec.basis, ask: String(rec.ask || '').slice(0, 2000),
        user_id: rec.userId, org_id: rec.orgId, agent_id: rec.agentId, conversation_id: rec.conversationId, effect_id: rec.effectId,
      },
    });
  },
};
const configResolver = require('./configResolver.js');
const { createPendingSkill } = require('./skillCreate.js');
// QDIS-NEXT Phase 3 — VULCAN code-writing capability. githubProposeFix does the
// actual GitHub-mutating work (branch + commit + PR, never merges); it is
// wrapped in withApprovalGate below exactly like docker_fleet_container_action
// and proxmox_vm_action, NOT dispatched through the unenforced generic
// connector bridge that github_create_issue/create_release/rerun_workflow use.
const { githubProposeFix } = require('./toolExecutors/githubPullRequest');
const { resolveConnectorCredentials } = require('./connectors/bridge');
const { logForgePrOpened } = require('./forgeFeedLog');
// BLAST-RADIUS-P2: the reach_agent tool consumes the same shared reach
// runtime the GET route and the approval gate use (lib/reach/runtime.js,
// set once at server.js boot) — one evaluation shape, witnessed the same
// way, regardless of which door it came through.
const { getReachRuntime, auditReachEvaluation } = require('./reach/runtime.js');

// QDIS-NEXT Phase 3 addendum (owner: visibility when VULCAN actually does
// something, not just the raw #triage conversation) — best-effort,
// fire-and-forget append to the forge-feed event log, ONLY called after
// github_create_pull_request's gated action really executed (a real PR got
// opened), never on the pending/denied/error responses.
//
// FIX (found while wiring the sibling gripe-feed hook, which uncovered the
// same bug): this originally shelled out to ~/bin/session-mail, a host CLI
// script under ~, which is a read-only bind mount in the
// collector container — that write could never have succeeded in a
// deployed container. logForgePrOpened() writes to the writable
// collector-data volume instead, same fix already applied to gripeFeedLog.js.
function _postForgeFeedMail(toolInput, result) {
  const pr = result.pr || {};
  logForgePrOpened({ repo: toolInput.repo, number: pr.number, title: pr.title || toolInput.title, url: pr.url });
}

// GOV: voltDb ref for governance tools (set by server.js via setGovDatabase)
let _govVoltDb = null;
function setGovDatabase(db) { _govVoltDb = db; }

// QUOXTRUST D6/T9 — the audit envelope sink for the executeTool CHOKE evidence
// emit. server.js injects its own storeAuditEnvelope here at boot (the same fn
// the gold /api/v1/tools/execute path uses), so every native tool that runs to
// completion at the choke leaves a witnessed per-tool receipt regardless of
// which of the 20+ direct executeTool callers dispatched it. Null when unwired
// (pre-init / a unit test that does not exercise the choke) — the choke emit is
// then a no-op, never a crash.
let _auditEmitter = null;
function setAuditEmitter(fn) { _auditEmitter = typeof fn === 'function' ? fn : null; }

// QUOXTRUST D6/T9 — emit the per-tool evidence receipt AT THE CHOKE. Called by
// executeTool for every native tool it runs to completion (success OR failure),
// so a registered agent cannot execute a native tool without leaving a witnessed
// trail — the property is by construction, not by each caller remembering to
// emit. Before this, reach/leastPrivilege.js documented the gap in the code's own
// words: only /api/v1/tools/execute + the 3 emitToolEvidence dispatcher paths
// emitted a tool-execution envelope; 20+ other direct executeTool callers
// (server.js ssh_exec, the fleet pattern handlers, the claudeCli status probes)
// executed real effects and emitted NOTHING.
//
// The 5 caller sites that ALREADY emit their own (richer, run-lifecycle-chained)
// per-tool evidence set ctx._callerEmitsToolEvidence; the choke defers to them so
// there is no double-emit. Any OTHER path gets the choke receipt by default.
//
// Scope (honest): NATIVE tools only. Connector tools return earlier (their
// evidence is the bridge's concern) and DENIED/PENDING never execute. This is a
// post-execution best-effort receipt, not yet durable-intent-before-dispatch (T3);
// a crash between execute and this emit would still lose the record.
function _emitChokeToolEvidence(toolName, toolDef, input, ctx, durationMs, success, error, disposition = 'executed', force = false) {
  // A governance DENY is not the execution receipt the gold callers emit — they
  // only emit executed/failed on the RESULT, and a deny returns before any
  // execution, so without force=true a denied call on the gold/internal routes
  // is either unwitnessed or (worse) mislabeled as a success by the caller's
  // unconditional emit. Denies therefore bypass the _callerEmitsToolEvidence
  // opt-out; the caller is told (via _governanceDenied on the response) to skip
  // its own emit so there is no double-count. (Live 2026-09-28: a deny drive
  // produced ZERO ops.tool.denied and a false success receipt.)
  if (!ctx) return { delivered: false };
  if (ctx._callerEmitsToolEvidence && !force) return { delivered: false }; // a gold caller emits its own execution receipt
  if (!_auditEmitter) return { delivered: false }; // unwired (pre-init / non-choke unit test) — no-op
  try {
    const { emitToolEvidence } = require('./toolEvidence.js');
    return emitToolEvidence({
      toolName,
      toolDef,
      ctx,
      canonicalAction: ctx._canonicalAction, // T1: same action policy/approval saw
      input,
      corrId: ctx.corrId || ctx.sessionId || ctx.session_id || ctx.correlationId || undefined,
      durationMs,
      success,
      error,
      source: ctx.evidenceSource || 'choke',
      disposition,
      storeAuditEnvelope: _auditEmitter,
      // BROWSERQ-P2 S7: a browser_* hold or deny (nothing ran) binds its input in the browser block
      ...((disposition === 'held' || disposition === 'denied') && toolDef && toolDef._returnsReceiptId === true
        ? { browser: require('./toolRouteReceipts.js').browserReceiptBlock({ tool_name: toolName, toolDef, input, result: null, ctx }) } : {}),
    });
  } catch (err) {
    // Counted, never swallowed: a broken evidence sink must not masquerade as
    // "everything witnessed" (honesty rule / silent-fallback-can-assert-a-falsehood).
    console.warn(`[Tools] CHOKE EVIDENCE EMIT FAILED for ${toolName}: ${err && err.message}`);
    return { delivered: false }; // WP4.1b: the outbox keeps the debt owed
  }
}

// LIFECYCLE-P3-D2: module-level voltEmitter ref so POWERS execute closures can
// emit power.invoke.* events without needing ctx threading through every layer.
// Set by server.js after voltEmitter is constructed.
let _powersVoltEmitter = null;
function setPowersVoltEmitter(emitter) { _powersVoltEmitter = emitter; }

// Fire-and-forget VOLT emit for POWERS invoke events.
// Emits to the shared voltEmitter if available; silently skips if not.
function _emitPowersInvokeVolt(runId, eventType, toolDefId, orgId, extra = {}) {
  if (!_powersVoltEmitter || !_powersVoltEmitter.isAvailable()) return;
  if (!runId) return;
  try {
    _powersVoltEmitter.emit(runId, eventType, {
      tool_def_id: toolDefId,
      org_id: orgId,
      ...extra,
    });
  } catch (err) {
    // Non-fatal — never block invocation
  }
}

// VAULT-INTEG P3: single implementation of provider-key vault resolution
// (lib/providerKeys.js — the same module server.js's getProviderKeys()
// delegates to), used by the research tools (lib/researchTools.js).
const providerKeysLib = require('./providerKeys');

// Codebase executor (RepoBrain codebase queries)
const { codebaseQuery } = require('./toolExecutors/codebase');

// QuoxBrain executor (per-org knowledge brain queries) — QUOXBRAIN P2a
const { brainSave } = require('./toolExecutors/brainSave');
const { brainUpdate, brainDelete, brainRelated, brainHistory, brainRestore, brainNeighbours } = require('./toolExecutors/brainNotes');
const { brainView } = require('./toolExecutors/brainView');
const { brainGardenApply, validateGardenInput } = require('./toolExecutors/brainGarden');
const { brainTagsApply, validateTagsInput } = require('./toolExecutors/brainTags');
const { emitNotes: emitGardenNotes } = require('./notesq/evidence');
const { quoxbrainSearch, quoxbrainRead, brainSuggestions, brainBrief, brainContext, brainCheck, brainWhy, brainFirst, UNAVAILABLE_MSG: QUOXBRAIN_UNAVAILABLE_MSG, KEYWORD_DEGRADED_CODES: QUOXBRAIN_KEYWORD_DEGRADED, KEYWORD_PARTIAL_RULE: QUOXBRAIN_KEYWORD_PARTIAL_RULE } = require('./toolExecutors/quoxbrain');

// ONE-BRAIN Phase A2 (QuoxPlan #493): unified recall — runs memory_search,
// quoxbrain_search and execution_intelligence search_wisdom concurrently and
// dedups/ranks into one provenance-tagged answer set. See lib/recallSearch.js
// and lib/recallMerge.js (the dedup/merge core, unit-tested directly).
const { recallSearch } = require('./recallSearch');

// Grafana executor (dashboard queries, alert rules)
const { grafanaDashboards } = require('./toolExecutors/grafana');
// VAULT-INTEG P3: pure vault-vs-env decision for the Grafana API key —
// see grafanaCredentials.js header for why this replaced a module-level const.
const { resolveGrafanaApiKey, resolveGrafanaBaseUrl } = require('./grafanaCredentials');

// Memory tools
const { handleMemoryTool, isMemoryTool } = require('./memoryToolHandlers');
const { getClaudeTools: getMemoryClaudeTools, memorySystemPrompt } = require('./memoryTools');

// Action Tracker tools for task management
const { handleActionTool, isActionTool } = require('./actionToolHandlers');
const { actionSystemPrompt } = require('./actionTools');

// KEEPER tools — auth service wrapper for backup/update endpoints
const AUTH_BASE_URL = `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}/api`;

/** An unreachable update source is a clean finding (ok, update_available null), never a fake answer or a failure. */
function shapeUpdateCheck(r) {
  if (r && r.success && r.source_reachable === false) {
    return { ...r, update_available: null, finding: r.message || 'Cannot reach the update source, so no update check was possible.' };
  }
  return r;
}
async function keeperAuthFetch(path, method = 'GET', body = null) {
  try {
    const options = {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '',
      },
      signal: AbortSignal.timeout(30000),
    };
    if (body && method !== 'GET') {
      options.body = JSON.stringify(body);
    }
    const resp = await fetch(`${AUTH_BASE_URL}${path}`, options);
    const text = await resp.text();
    const data = text ? JSON.parse(text) : null;
    if (!resp.ok) {
      // #1199: carry a machine-readable code (+ since) through so callers can tell a pending state from a failure.
      return {
        success: false,
        error: data?.message || data?.error || `HTTP ${resp.status}`,
        status: resp.status,
        ...(data?.code ? { code: data.code, since: data.since } : {}),
      };
    }
    return { success: true, ...(data || {}) };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// AGENT-OVERHAUL: keeper_backup_status hits the auth service's INTERNAL
// (service-key gated) backup-status endpoint instead of the user-facing
// /orgs/:orgId/backup-status route. The user-facing route requires a
// browser JWT (requireOrgMembership) which KEEPER never has — it always
// 401'd "No authentication token provided". The internal route is
// service-key gated and CSRF-exempt (services/auth/routes/internal-backups.js
// GET /backups/status?org_id=), and requires an explicit org_id — never a
// default/wildcard org. Guards on response.ok before treating the body as
// data (a non-2xx must never be reported as a successful status).
async function keeperInternalBackupStatus(orgId) {
  if (!orgId) {
    return { success: false, error: 'No org context — cannot fetch backup status without an organization' };
  }
  try {
    const resp = await fetch(`${AUTH_BASE_URL}/internal/backups/status?org_id=${encodeURIComponent(orgId)}`, {
      method: 'GET',
      headers: { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' },
      signal: AbortSignal.timeout(30000),
    });
    const text = await resp.text();
    const data = text ? JSON.parse(text) : null;
    if (!resp.ok) {
      return { success: false, error: data?.message || data?.error || `HTTP ${resp.status}`, status: resp.status };
    }
    return { success: true, ...(data || {}) };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// Connector Bridge — Phase 6.4 (dynamic external tool activation)
const { executeConnectorTool, getAvailableTools: getConnectorTools } = require('./connectors/bridge');
const { listConnectors, getConnector } = require('./connectors/registry');

// QDIS-NEXT #439: gripe-feed real completion hook (see gripeFeedLog.js header).
// Test-only override seam — same pattern as __setSshClientForTesting /
// __setDockerForTesting elsewhere in this repo, needed because vitest's
// module runner does not intercept nested CJS require() calls transitively.
const { logGripeIssueFiled: _realLogGripeIssueFiled } = require('./gripeFeedLog');
let _gripeFeedLogOverride = null;
function __setGripeFeedLogForTesting(stub) { _gripeFeedLogOverride = stub; }
function logGripeIssueFiled(evt) { return (_gripeFeedLogOverride || _realLogGripeIssueFiled)(evt); }

// LICENSE-LAUNCH LL-6d: server-side entitlement gate for GOVERNED AGENTS.
// A handful of agents ARE paid entitlements — their id sits in the auth
// service's GOVERNED_PLUGIN_IDS (services/auth/lib/entitlements.js). GRIPE is
// the first: the id 'gripe' is governed there, so filing GitHub issues through
// the chat-native GRIPE agent is a paid capability.
//
// The client-side src/config/agentRegistry.js declares `requiresPlugin` for
// DISPLAY gating, but that is a free-client field with no teeth: an unentitled
// org can still select the agent in ordinary chat, and QUOX/BOB can delegate to
// it, then reach github_create_issue for free. This map is the SERVER-SIDE
// mirror (same pattern as CONNECTOR_FAMILIES / AGENT_TOOLS in this file) that
// executeTool() enforces BEFORE any tool runs — direct selection or delegation
// alike. Keep the entries in sync with the `requiresPlugin` declarations in
// src/config/agentRegistry.js; the agent's entitlement id equals the plugin id.
const AGENT_REQUIRES_PLUGIN = {
  // GITQ Stream A (2026-09-29): the GitQ plugin (registry id 'github') ships three
  // agents, all gated on the 'github' entitlement. Mirrors requiresPlugin:'github'
  // in src/config/agentRegistry.js. Owner decision: gripe ships WITH GitQ at no
  // extra cost (included in the paid price), so it is folded from its old free
  // 'gripe' entitlement into 'github'; the standalone 'gripe' entitlement is now
  // vestigial (gripe.json stays a dev-suite-bundle member that always ships github).
  forge: 'github',
  gitq: 'github',
  gripe: 'github',
  // X-PLUGIN phase 9 (2026-09-16): HERALD is a paid entitlement; 'x' is in
  // the auth service's governed set. Mirrors requiresPlugin: 'x' in
  // src/config/agentRegistry.js.
  xtwitter: 'x',
  // Mirrors requiresPlugin: 'linkedin' in src/config/agentRegistry.js (consistency;
  // the linkedin capabilities are already bridge-gated).
  linkedin: 'linkedin',
  // STRIPE-LAUNCH (owner card 01M98P8ANQYW847SF8AHW6YAPV, 2026-12-07): the
  // facebook, instagram and tiktok plugins are sold; mirrors requiresPlugin in
  // src/config/agentRegistry.js, same posture as linkedin above (their
  // connector capabilities are already bridge-gated).
  facebook: 'facebook',
  instagram: 'instagram',
  tiktok: 'tiktok',
  // INBOXQ-AGENT (P2b, INBOXQ_AGENT_DESIGN.md honest-gap 1): the client-side
  // agentRegistry.js already declares requiresPlugin:'inboxq' for INBOXQ, but
  // that is display-only gating with no server teeth — this is the mirror
  // executeTool() actually enforces, same pattern as gripe/xtwitter above.
  inboxq: 'inboxq',
  // NOTESQ agent: same server-side entitlement mirror as inboxq above.
  notesq: 'notesq',
  // REL424-BROWSER: Browser-Q is paid and governed in the signed catalogue (requiresPlugin:'browser-q' in
  // src/config/agentRegistry.js) but had no server teeth, so an unlicensed org reached the agent and its tools.
  'browser-q': 'browser-q',
  // QLLAMA P2: QLLAMA is the local-inference plugin's agent (requiresPlugin:'local-inference' in
  // src/config/agentRegistry.js); this is the server-side mirror executeTool() enforces.
  qllama: 'local-inference',
  // CO P2: BRANDO is the brandq plugin's agent (requiresPlugin:'brandq' in src/config/agentRegistry.js); this is the
  // server-side mirror executeTool() enforces.
  brando: 'brandq',
  // CO-P3b: SCRIBE is the contentq plugin's writing agent (requiresPlugin:'contentq' in src/config/agentRegistry.js);
  // this is the server-side mirror executeTool() enforces.
  scribe: 'contentq',
};

// X-PLUGIN phase 9: governed NATIVE TOOLS, actor-independent. The agent gate
// above only fires when ctx.agentId IS the governed agent; the orchestrator's
// allowlist carries x_post et al directly, and the service-caller contract
// lets any known agent id ride, so gating the agent alone leaves the
// capability open — the exact class the bridge's CAPABILITY_REQUIRES_PLUGIN
// comment describes. This map gates the TOOL, whoever executes it. Key =
// tool name, value = required plugin entitlement id. Fail CLOSED.
const TOOL_REQUIRES_PLUGIN = {
  x_post: 'x',
  x_thread: 'x',
  x_delete: 'x',
  x_like: 'x',
  x_repost: 'x',
  x_budget_status: 'x',
  // INBOXQ-AGENT (P2b, INBOXQ_AGENT_DESIGN.md honest-gap 1): gates the TOOL
  // itself, actor-independent — so no other agent can borrow inbox_* into an
  // unlicensed org via delegation, same reasoning as the X-PLUGIN comment
  // above this map.
  inbox_accounts: 'inboxq',
  inbox_zones: 'inboxq',
  inbox_sync_status: 'inboxq',
  inbox_waiting: 'inboxq',
  inbox_folders: 'inboxq',
  inbox_folder_tree: 'inboxq',
  inbox_search: 'inboxq',
  inbox_sync: 'inboxq',
  inbox_get: 'inboxq',
  inbox_proposals: 'inboxq',
  inbox_blocked: 'inboxq',
  inbox_report_latest: 'inboxq',
  inbox_propose_move: 'inboxq',
  inbox_propose_rezone: 'inboxq',
  inbox_propose_block: 'inboxq',
  inbox_propose_create_folder: 'inboxq',
  inbox_propose_draft: 'inboxq',
  inbox_move: 'inboxq',
  inbox_rezone: 'inboxq',
  inbox_block: 'inboxq',
  inbox_create_folder: 'inboxq',
  inbox_watch_create: 'inboxq',
  inbox_watch_list: 'inboxq',
  inbox_watch_set_active: 'inboxq',
  inbox_watch_delete: 'inboxq',
  // NOTESQ agent: gates the TOOL itself, actor-independent (see inbox_* above).
  notesq_search: 'notesq',
  notesq_list: 'notesq',
  notesq_read: 'notesq',
  notesq_create: 'notesq',
  // QUOXPROPOSALS P3 rung 2: promoting a QuoxSEO finding reads quox-seo, so the tool carries the route's licence
  // (POST /api/v1/proposals/from-seo is behind requirePluginEntitlement('quoxseo')).
  proposals_from_seo: 'quoxseo',
  // DEV-SERVERS chat (rung 2): the read tools are gated on the dev-servers licence, like the /api/v1/dev-servers routes.
  dev_servers_list: 'dev-servers', dev_server_doctor: 'dev-servers', dev_skills_status: 'dev-servers', dev_sessions_list: 'dev-servers',
  // BLOG-DRAFT: a draft is a NotesQ note, so the tool is gated on the same licence.
  blog_draft_submit: 'notesq',
  notesq_update: 'notesq',
  notesq_tag: 'notesq',
  notesq_history: 'notesq',
  notesq_restore: 'notesq',
  notesq_delete: 'notesq',
  notesq_related: 'notesq',
  notesq_suggest_links: 'notesq',
  notesq_health: 'notesq',
  notesq_research: 'notesq',
  // L2-C1 U4: gates the TOOL itself, actor-independent — same reasoning as
  // inbox_* above, keyed to the same 'calendar-q' licence id api.js's
  // registerCalendarQRoutes enforces on every HTTP route.
  calendar_agenda: 'calendar-q',
  calendar_coverage_status: 'calendar-q',
  calendar_event_get: 'calendar-q',
  calendar_layers_list: 'calendar-q',
  calendar_changes: 'calendar-q',
  // AQ-9H LADON Phase 6: ladon_prep reads Calendar-Q occurrences and prep, so it holds the same licence its
  // route (GET /api/v1/ladon/prep, 402) enforces; the tool is never a way round the route.
  ladon_prep: 'calendar-q',
  // Phase 6 slice 3: ladon_debrief reads a Calendar-Q occurrence the same way and holds the same licence as its route
  // (POST /api/v1/ladon/debrief, 402). The note read goes through notesqCall, which enforces the notesq licence itself.
  ladon_debrief: 'calendar-q',
  // REL424-BROWSER: every Browser-Q-only tool, actor-independent (see inbox_* above). browser_navigate,
  // browser_screenshot and browser_extract are also granted to free agents (sentinel, metrics, beacon), so they are
  // gated only through the browser-q AGENT gate, never here.
  browser_extract_table: 'browser-q', browser_extract_schema: 'browser-q', browser_extract_template: 'browser-q',
  browser_extract_links: 'browser-q', browser_extract_metadata: 'browser-q', browser_click: 'browser-q',
  browser_type: 'browser-q', browser_wait: 'browser-q', browser_scroll: 'browser-q', browser_fill_form: 'browser-q',
  browser_select: 'browser-q', browser_find_element: 'browser-q', browser_analyze_forms: 'browser-q',
  browser_pdf: 'browser-q', browser_download: 'browser-q', browser_lighthouse: 'browser-q',
  browser_new_tab: 'browser-q', browser_switch_tab: 'browser-q', browser_list_tabs: 'browser-q',
  browser_session_list: 'browser-q', browser_session_close: 'browser-q', browser_a11y_snapshot: 'browser-q',
  browser_verify: 'browser-q', browser_trace_get: 'browser-q', browser_target_describe: 'browser-q',
  browser_login: 'browser-q', browser_save_cookies: 'browser-q', browser_restore_cookies: 'browser-q',
  browser_record_start: 'browser-q', browser_record_stop: 'browser-q', browser_replay: 'browser-q',
  browser_sequence_save: 'browser-q', browser_sequence_list: 'browser-q', browser_sequence_load: 'browser-q',
  browser_sequence_delete: 'browser-q', browser_video_start: 'browser-q', browser_video_stop: 'browser-q',
  browser_video_list: 'browser-q', browser_video_delete: 'browser-q', browser_monitor_create: 'browser-q',
  browser_monitor_list: 'browser-q', browser_monitor_check: 'browser-q', browser_monitor_delete: 'browser-q',
  browser_objective_create: 'browser-q', browser_objective_plan: 'browser-q', browser_objective_execute: 'browser-q',
  browser_objective_run: 'browser-q', browser_objective_approve_step: 'browser-q',
  browser_objective_cancel: 'browser-q', browser_objective_list: 'browser-q', browser_objective_get: 'browser-q',
  browser_objective_save_sequence: 'browser-q',
  // QLLAMA P2: the local model server reads hold the licence their routes enforce
  // (GET /api/v1/llama/*, requirePluginEntitlement('local-inference')), whoever runs them.
  llama_hosts: 'local-inference', llama_status: 'local-inference', llama_models: 'local-inference', llama_ps: 'local-inference',
  // QLLAMA P4: pushed hardware telemetry (read) and the two approval-gated push-token writes.
  llama_hw: 'local-inference', llama_token_create: 'local-inference', llama_token_revoke: 'local-inference',
  // QLLAMA P6: the approval-gated model lifecycle writes and the fit read.
  llama_warm: 'local-inference', llama_unload: 'local-inference', llama_pin: 'local-inference', llama_pull: 'local-inference',
  llama_rm: 'local-inference', llama_fit: 'local-inference', llama_bench: 'local-inference', llama_benches: 'local-inference',
  // QLLAMA P5: why a host is slow (read; lib/qllamaReadTools.js).
  llama_why: 'local-inference',
  // QLLAMA P4b: the pushed hardware history over the last N minutes, summarised (read; lib/qllamaReadTools.js).
  llama_watch: 'local-inference',
  // QLLAMA P3: the flight recorder reads (GET /api/v1/llama/history and /top).
  llama_history: 'local-inference', llama_top: 'local-inference',
  // QLLAMA P7: the admission queues per host pool now (GET /api/v1/llama/queue; read).
  llama_queue: 'local-inference',
  // CO P2: the brand profile tools hold the licence their routes enforce (auth brand routes and the collector's
  // POST /api/v1/brand/ingest, all brandq), whoever runs them (lib/brandCanonTools.js).
  brand_list: 'brandq', brand_show: 'brandq', brand_gaps: 'brandq', brand_check: 'brandq', brand_ingest: 'brandq', brand_record: 'brandq', brand_create: 'brandq',
  // co-brand-history (2026-12-01): brand_history reads GET .../brands/:brand/history (brandq), like brand_show.
  brand_history: 'brandq',
  // CO-P3: HERALD's ContentQ tools hold the licence their collector routes enforce (/api/v1/content/drafts, contentq),
  // whoever runs them (lib/contentqTools.js). Drafting also needs a brandq brand; the route answers 409 no_brand.
  content_draft: 'contentq', content_drafts: 'contentq', content_show: 'contentq', content_edit: 'contentq',
  // CO-P4: the queue tools (lib/contentqQueueTools.js) are contentq whoever runs them.
  content_queue: 'contentq', content_slots: 'contentq',
  // CONTENT-OPS: content_discard (lib/contentqDiscardTool.js) is contentq whoever runs it.
  content_discard: 'contentq',
  // CO-P3b: content_brief stores a brief through /api/v1/content/briefs (contentq), whoever runs it (lib/contentqBriefTools.js).
  content_brief: 'contentq',
};

/** The plugin entitlement id a native tool requires, or null (common case). */
function getRequiredPluginForTool(toolName) {
  return TOOL_REQUIRES_PLUGIN[toolName] || null;
}

/**
 * The plugin entitlement id a governed agent requires, or null for an
 * un-governed agent (the common case — no gate fires).
 * @param {string} agentId
 * @returns {string|null}
 */
function getRequiredPluginForAgent(agentId) {
  const agentKey = (agentId || '').toLowerCase();
  return AGENT_REQUIRES_PLUGIN[agentKey] || null;
}

// Test-only override seam for the entitlement gate — same pattern as
// __setGripeFeedLogForTesting above. The real gate hits the auth service via
// lib/licenseGate.js (isPluginLicensed(orgId, pluginId) -> auth has-plugin).
const { isPluginLicensed: _realIsPluginLicensed, __setLicenseGateOverrideForTesting: _setSharedLicenseOverride } = require('./licenseGate');
let _isPluginLicensedOverride = null;
function __setLicenseGateForTesting(fn) {
  _isPluginLicensedOverride = fn;
  // LL-6d C5: also drive the shared licenseGate override so the CAPABILITY gate
  // at the connector choke (lib/connectors/bridge.js, which routes through
  // licenseGate directly) sees the same test entitlement answer as this
  // agent-level gate. Without this, a test holding the agent gate open would
  // still hit the real auth fetch inside the bridge and fail closed.
  _setSharedLicenseOverride(fn);
}
function isPluginLicensedForAgentGate(orgId, pluginId) {
  return (_isPluginLicensedOverride || _realIsPluginLicensed)(orgId, pluginId);
}

/**
 * #890 / #901: the agent-tool licence gates must keep "not licensed" apart from "could not check"
 * (auth stalled, no usable cache): the real isPluginLicensed returns false for both. Returns
 * { licensed, unavailable }. A test override may return a boolean or that object; a lookup that
 * throws stays a fail-closed refusal, as before.
 */
async function agentGateVerdict(orgId, pluginId) {
  if (_isPluginLicensedOverride) {
    const v = await _isPluginLicensedOverride(orgId, pluginId);
    return v && typeof v === 'object' ? { licensed: !!v.licensed, unavailable: !!v.unavailable } : { licensed: !!v, unavailable: false };
  }
  return require('./licenseGate').licenseVerdict(orgId, pluginId);
}

/**
 * VAULT-OAUTH-ROUTING (proof vault/vault-test-brave): the governed agents this org may NOT be offered or delegated to.
 * A delegation hint named gitq (needs 'github') to an org without that licence, so the hop ran and every tool call was
 * refused. -> Set of lowercased agent ids whose required licence is not held OR could not be checked (fail closed: an
 * unavailable or throwing check is not offerable). One verdict per distinct licence; licenseGate caches per org+plugin.
 */
async function unlicensedAgentsFor(orgId) {
  const org = orgId || 'default';
  const byPlugin = new Map();
  for (const [agentId, pluginId] of Object.entries(AGENT_REQUIRES_PLUGIN)) {
    if (!pluginId) continue;
    if (!byPlugin.has(pluginId)) byPlugin.set(pluginId, []);
    byPlugin.get(pluginId).push(String(agentId).toLowerCase());
  }
  const out = new Set();
  await Promise.all([...byPlugin.entries()].map(async ([pluginId, agents]) => {
    let v = { licensed: false, unavailable: false };
    try { v = await agentGateVerdict(org, pluginId); } catch (_) { v = { licensed: false, unavailable: false }; }
    if (!v || v.unavailable || !v.licensed) for (const a of agents) out.add(a);
  }));
  return out;
}

// Plain-words refusal (#890): a licence refusal is 'denied', never read as a broken tool.
function licenceRefusal(what, pluginId) {
  return {
    success: false,
    status: 'denied',
    error: `${what} is not licensed for this organisation: it needs the '${pluginId}' licence. That is the licence gate working, not a fault. An admin can see what is licensed with \`quox licence status\`.`,
    licenseRequired: true,
    plugin: pluginId,
  };
}
function licenceUnavailable(pluginId) {
  return {
    success: false,
    status: 'failed',
    error: `The '${pluginId}' licence could not be checked right now (the auth service did not answer). Try again shortly.`,
    licenseUnavailable: true,
    plugin: pluginId,
  };
}

// VAULT-AUDIT P3.D1 — email_read (IMAP mailbox tool)
const { readMailbox } = require('./toolExecutors/email');
const { buildInternalServiceHeaders, buildScopedServiceHeaders } = require('./internalServiceHeaders.js');

// Testing seam for email_read — see toolExecutors/email.js header comment
// for why this lives here (same module instance as TOOL_DEFS) rather than
// on toolExecutors/email.js itself.
let _emailImapFlowOverride = null;
let _emailSimpleParserOverride = null;
function __setImapFlowForTesting(cls) { _emailImapFlowOverride = cls; }
function __setSimpleParserForTesting(fn) { _emailSimpleParserOverride = fn; }

// quox#813: InboxQ keeps its mailbox accounts (each pointing at an
// email_account vault credential) in its own store, so a vault agent
// assignment / org default may not exist even though a mailbox is connected
// and polling. email_read reads that store only to NAME the credential in its
// error (never to use it unassigned). Returns the org's accounts or [].
let _inboxqAccountsLookupOverride = null;
function __setInboxqAccountsLookupForTesting(fn) { _inboxqAccountsLookupOverride = fn; }
// QUOXON-TOOLS 2026-11-05: email_read honours the TLS pin (quox#1504) of an
// InboxQ mailbox that uses the SAME vault credential, so a pinned self-signed
// mail server the org already trusts for InboxQ is readable here too. Never a
// pin from a mailbox on a different credential. Probe seam for tests.
let _emailTlsProbeOverride = null;
function __setEmailTlsProbeForTesting(fn) { _emailTlsProbeOverride = fn; }
// The pin of the InboxQ mailbox on this credential wins; else the pin stored on the credential itself (tls_pin_sha256,
// the field InboxQ's connect reads), so a self-signed server pinned only in the vault reads too (AQ-9E-15).
async function emailTlsOptionsFor(orgId, credentialId, host, port, credentialPin = null) {
  const acct = lookupInboxqAccounts(orgId).find((x) => x && x.credentialId === credentialId && x.tlsPinSha256);
  const tlsPin = (acct && acct.tlsPinSha256) || credentialPin || null;
  if (!tlsPin) return undefined;
  const { tlsOptionsFor } = require('./inboxq/imap.js');
  return tlsOptionsFor({ host, port: Number(port) || 993, tlsPin, ...(_emailTlsProbeOverride ? { probe: _emailTlsProbeOverride } : {}) });
}

async function _inboxqMailboxForHuman(ctx, human) {
  // VULCAN FND_01M6Q5V0Q5C0DYB6EMK8ZAMPPR: the ONE direct-human floor approvalGate's siblings use (same user,
  // human actor, no delegated hop or aliased specialist, the agent the human is talking to), plus proof the
  // caller holds the human's turn (turn credential or the user's own JWT), so a service-key body never passes.
  if (!require('./approvalGate').directHumanFloor(ctx, human, { requireAuthenticatedTurn: true })) return null;
  try {
    const v = await agentGateVerdict(ctx.orgId, 'inboxq');
    if (!v.licensed) return null;
  } catch { return null; }
  // AQ-1C: only a mailbox this human owns or reads, never another person's or an unclaimed
  // one; the single-mailbox rule then applies to that set.
  const { canRead } = require('./connectionOwnership.js');
  const live = lookupInboxqAccounts(ctx.orgId).filter((a) => a && a.credentialId && a.pollEnabled !== false && canRead(a, String(ctx.userId)));
  return live.length === 1 ? live[0] : null;
}

function lookupInboxqAccounts(orgId) {
  try {
    if (_inboxqAccountsLookupOverride) return _inboxqAccountsLookupOverride(orgId) || [];
    return require('./inboxq/store.js').listAccounts(orgId) || [];
  } catch { return []; }
}

// VAULT-AUDIT P3.D3 — email_send (SMTP mailbox tool)
const { sendMail } = require('./toolExecutors/emailSend');

// Testing seam for email_send — same rationale as the email_read seam above.
let _emailNodemailerOverride = null;
function __setNodemailerForTesting(mod) { _emailNodemailerOverride = mod; }

// QUOXTRUST T3 (D3 durability) — durable execution ledger for agent external
// effects (email_send). Injected via setExecutionLedger(aeeDb) from server.js;
// null = not configured (no-op, effects proceed) exactly like the connector
// bridge. A configured handle whose write THROWS makes the send fail closed
// (no dispatch without durable intent).
const _executionLedger = require('./executionLedger');
let _executionLedgerDb = null;
function setExecutionLedger(db) { _executionLedgerDb = db || null; chatWorkflowDrafts.setDatabase(db || null); }

// VAULT-AUDIT P4.B — tls_cert_info (vault tls_cert credential parser)
const { parseCertificate } = require('./toolExecutors/tls');

// VAULT-AUDIT P4.A-collector — remote_ssh (vault ssh_key credential, TOFU host-key verification)
const { runSshCommand } = require('./toolExecutors/ssh');

// Testing seam for remote_ssh — same rationale as the email_read seam above.
let _sshClientOverride = null;
function __setSshClientForTesting(cls) { _sshClientOverride = cls; }

// VAULT-AUDIT P4.C — db_query (vault database credential, Postgres)
const { runQuery } = require('./toolExecutors/db');

// Testing seam for db_query — same rationale as the email_read seam above.
let _pgClientOverride = null;
function __setPgClientForTesting(cls) { _pgClientOverride = cls; }

// ============================================================================
// VAULT-P5.H — resolveForAgent's collector-side caller (F4)
// ============================================================================
//
// Calls the new auth endpoint POST /api/setup/internal/resolve-for-agent
// (services/auth/routes/setup.js), the toolType/agentId-aware sibling of
// resolveCredentials()/resolveCredentialById() (collector/server.js) — those
// two stay lease-EXEMPT platform plumbing (LLM provider keys, user-picked
// credential IDs); this is the path for tools that declare a
// `credentialedIntegration` (an agent-scoped, toolType-keyed lookup through
// the agent_credential_assignments -> org-default -> instance -> env
// waterfall, gated by the org's vault.lease_enforcement mode).
//
// Returns:
//   - resolveForAgent()'s result shape on success (key/credentials/source/...)
//   - { leaseBlocked: true, leaseReason } when the org is in `enforced` mode
//     and the resolved credential requires a lease this agent doesn't hold
//   - null on any transport/auth failure (never throws — callers must treat
//     null as "could not resolve", not as "no credential configured")
//   - WAZ-11 opt-in: with options.throwOnUnavailable === true, a timeout/abort
//     or a 5xx from the vault endpoint THROWS an Error with
//     code 'credential_store_unavailable' instead of returning null, so a caller
//     can tell "the store did not answer in time" from "no credential". 404/other
//     non-ok answers, the 403 leaseBlocked branch and an immediate connection
//     failure (no auth service at all) are unchanged. Without the option the
//     behaviour is exactly as above.
function _credentialStoreUnavailable(agentId, toolType, detail) {
  const err = new Error(`credential store did not answer for ${agentId}/${toolType}: ${detail}`);
  err.code = 'credential_store_unavailable';
  return err;
}
async function resolveCredentialForAgent(orgId, agentId, toolType, options = {}) {
  if (!orgId || !agentId || !toolType) return null;
  try {
    const resp = await fetch(`${AUTH_BASE_URL}/setup/internal/resolve-for-agent`, {
      method: 'POST',
      headers: buildScopedServiceHeaders('credential', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        org_id: orgId,
        agent_id: agentId,
        tool_type: toolType,
        fallback_to_instance: options.fallbackToInstance !== false,
        fallback_to_env: options.fallbackToEnv !== false,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (resp.status === 403) {
      const data = await resp.json().catch(() => ({}));
      return { leaseBlocked: true, leaseReason: data?.reason || 'lease_required' };
    }
    if (!resp.ok) {
      console.warn(`[Vault] resolve-for-agent returned ${resp.status} for ${agentId}/${toolType}`);
      if (options.throwOnUnavailable === true && resp.status >= 500) throw _credentialStoreUnavailable(agentId, toolType, `HTTP ${resp.status}`);
      return null;
    }
    return await resp.json();
  } catch (err) {
    if (err && err.code === 'credential_store_unavailable') throw err;
    console.warn(`[Vault] resolve-for-agent failed for ${agentId}/${toolType}:`, err.message);
    if (options.throwOnUnavailable === true && err && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw _credentialStoreUnavailable(agentId, toolType, err.message);
    return null;
  }
}

// VAULT-INTEG P3 — resolveCredentials() for lib/providerKeys.js's injection
// seam. Mirrors server.js's own resolveCredentials(orgId, providers) (the
// /api/setup/internal/resolve call it makes for getClaudeKeys()/
// getProviderKeys()), minus the circuit breaker: this file is a much lower
// call-volume path (research tools only) so a bare try/catch is enough,
// and providerKeys.js's own 30s cache already absorbs repeat calls.
async function _resolveVaultProviderCredentials(orgId, providers) {
  try {
    const resp = await fetch(`${AUTH_BASE_URL}/setup/internal/resolve`, {
      method: 'POST',
      headers: buildScopedServiceHeaders('credential', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ org_id: orgId || 'default', providers, channels: [] }),
      signal: AbortSignal.timeout(5000),
    });
    if (resp.ok) return await resp.json();
    console.warn(`[Vault] resolve returned ${resp.status} for providers [${providers.join(',')}]`);
  } catch (err) {
    console.warn(`[Vault] resolve failed for providers [${providers.join(',')}]:`, err.message);
  }
  return null;
}

// ============================================================================
// Tool Executors
// ============================================================================

/**
 * Execute a command on a remote host via bastion API
 */
// Cache of IP→hostname mapping from bastion fleet
let _ipToHostCache = null
let _ipToHostCacheTime = 0
const IP_CACHE_TTL = 300000 // 5 min

async function resolveHostId(hostId, { fresh = false } = {}) {
  // If it doesn't look like an IP, return as-is
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostId)) return hostId

  // Build IP→hostname cache from bastion fleet
  if (fresh) _ipToHostCache = null // fail closed: a failed fresh lookup must not fall back to a stale mapping
  if (!_ipToHostCache || Date.now() - _ipToHostCacheTime > IP_CACHE_TTL) {
    try {
      const resp = await fetch(`${BASTION_URL}/api/v1/hosts`, {
        headers: BASTION_TOKEN ? { 'Authorization': `Bearer ${BASTION_TOKEN}` } : {},
        signal: AbortSignal.timeout(5000)
      })
      if (resp.ok) {
        const data = await resp.json()
        const hosts = data.hosts || data || []
        _ipToHostCache = new Map()
        for (const h of hosts) {
          const ip = h.ip || h.host
          const id = h.id || h.host_id || h.hostname
          if (ip && id) _ipToHostCache.set(ip, id)
        }
        _ipToHostCacheTime = Date.now()
        console.log(`[Tools] Bastion IP cache built: ${_ipToHostCache.size} hosts`)
      }
    } catch { /* cache miss — try raw hostId */ }
  }

  const resolved = _ipToHostCache?.get(hostId)
  if (resolved) {
    console.log(`[Tools] Resolved IP ${hostId} → hostname ${resolved}`)
    return resolved
  }
  return hostId // fall through with the IP, bastion will 404
}

// The Bastion exec budget. 30s by default; an INTERNAL caller (ctx.bastionTimeoutMs, never model input) such as
// the VM pool may ask for up to 58s, under Bastion's own 60s cap: a guest bootstrap outran 30s on every pool
// build under load (2026-10-15).
//
// BASTION-HARDEN-P3 (quoxbastion#40): a caller may instead REQUEST a timeout in seconds (ssh_exec
// timeout_seconds). Bastion now honours a per-request timeout up to its max_command_timeout (15 min) and
// reports timed_out with the partial output, so a requested timeout is sent to Bastion and the client waits
// BASTION_EXEC_CLIENT_MARGIN_MS past it: Bastion's own report arrives first, never a blind client abort.
const BASTION_EXEC_MAX_TIMEOUT_S = 900;
const BASTION_EXEC_CLIENT_MARGIN_MS = 15000;

// A requested timeout in whole seconds, clamped to the 15 min cap; null when none (or no usable one) was asked.
function requestedExecTimeoutSeconds(v) {
  if (v === undefined || v === null || typeof v === 'boolean') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) return null;
  return Math.min(BASTION_EXEC_MAX_TIMEOUT_S, n);
}

function bastionTimeoutFor(ctx, requestedSeconds) {
  const req = requestedExecTimeoutSeconds(requestedSeconds);
  if (req !== null) return req * 1000 + BASTION_EXEC_CLIENT_MARGIN_MS;
  const v = Number(ctx && ctx.bastionTimeoutMs);
  if (!Number.isFinite(v)) return 30000;
  return Math.min(58000, Math.max(5000, Math.round(v)));
}

function clientTimeoutResult(err, hostLabel, timeoutMs) {
  if (!err || !(err.name === 'TimeoutError' || err.name === 'AbortError' || /aborted due to timeout/i.test(err.message || ''))) return null;
  const secs = Math.round(timeoutMs / 1000);
  return { success: false, client_timeout: true, host: hostLabel, error: `Timed out after ${secs}s waiting for the result; the command may still be running on ${hostLabel}. Check before re-running.` };
}

// Approval-gate plumbing (_approvalId, _resumeToken) is for withApprovalGate, never for the effect.
function stripGatePlumbing(input) {
  const out = { ...(input || {}) };
  for (const k of Object.keys(out)) if (k.startsWith('_')) delete out[k];
  return out;
}

// bastionTimeoutSec (optional): the exec timeout to ask Bastion for (quoxbastion#40). Absent means the
// body carries no timeout, exactly as before, and Bastion applies its command_timeout.
async function callBastion(hostId, command, grant, timeoutMs = 30000, bastionTimeoutSec) {
  if (!BASTION_URL || !BASTION_TOKEN) {
    return { success: false, error: BASTION_UNAVAILABLE_MESSAGE };
  }

  // Resolve IP addresses to bastion hostnames
  const resolvedHost = await resolveHostId(hostId)
  const url = `${BASTION_URL}/api/v1/exec`;
  console.log(`[Tools] Bastion exec on ${resolvedHost}${resolvedHost !== hostId ? ` (resolved from ${hostId})` : ''}: ${command.substring(0, 80)}`);

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${BASTION_TOKEN}`,
        // QUOXTRUST T4: attach the HITL approval grant when present so a
        // mode:risky bastion accepts the exact approved command. Absent =>
        // header omitted (byte-identical to before; a risky call with no grant
        // still fails closed bastion-side).
        ...(grant ? { 'X-Bastion-Approval-Grant': grant } : {})
      },
      body: JSON.stringify({ targets: [resolvedHost], command, ...(bastionTimeoutSec ? { timeout: bastionTimeoutSec } : {}) }),
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!resp.ok) {
      const text = await resp.text();
      return require("./bastionRefusal.js").bastionHttpErrorResult(resp.status, text); // #815: a 403 is a refusal, never an approval card
    }

    const data = await resp.json();
    // Bastion returns { count, results: [...] } — extract the single host result
    if (data.results && data.results.length > 0) {
      const r = data.results[0];
      // OCULUS fp 9d7093f0b919: a wrapped `qm guest exec` exits 0 even when the guest command failed; its JSON decides.
      return require('./guestExecOutcome').applyGuestExecOutcome(command, {
        success: r.exit_code === 0,
        exit_code: r.exit_code,
        stdout: r.stdout,
        stderr: r.stderr,
        error: r.error || (r.exit_code !== 0 ? (require('./execFailureText').describeExecFailure(r) || r.stderr) : undefined),
        host: r.host_id,
        duration_ms: r.duration_ms,
        // quoxbastion#40: Bastion says plainly when it cut the command off; stdout/stderr are then the partial output.
        ...(r.timed_out ? { timed_out: true } : {})
      });
    }
    return data;
  } catch (err) {
    console.error(`[Tools] Bastion error:`, err.message);
    const ct = clientTimeoutResult(err, resolvedHost, timeoutMs);
    if (ct) return ct;
    return { success: false, error: err.message };
  }
}

/**
 * QUOXTRUST T4 — wrap callBastion so a gated NATIVE bastion tool
 * (proxmox_vm_action, docker_fleet_container_action) attaches the HITL
 * approval grant on resume, exactly like the entity path (bastionSshExecutor).
 * Before this, those tools called the grant-less callBastion, so on a
 * mode:risky bastion they 403'd AFTER a human approved the card.
 *
 * Resolves the host FIRST (resolveHostId is idempotent for hostnames) so the
 * grant binds to the SAME target string sent to bastion, then mints a grant
 * scoped to {exact command, [resolvedHost]} via mintFn (bastionSshExecutor's
 * mintGrantForCtx — mints ONLY when ctx.hitlApprovedItemId is set, i.e. inside
 * a human-approved resume) and calls callBastion(resolvedHost, command, grant).
 * A mint failure on an approved item is FAIL CLOSED (returns success:false,
 * never executes ungranted). Non-approved calls never reach here —
 * withApprovalGate holds them for approval first.
 */
// ssh_exec `hosts` (multi-host, one approval). 1..SSH_EXEC_MAX_HOSTS safe short hostnames (or IPv4,
// which resolveHostId maps), deduplicated and SORTED so the approval card, the fingerprinted stored
// input and the grant targets all see ONE canonical list.
const SSH_EXEC_MAX_HOSTS = 25;
const SSH_EXEC_HOST_RE = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,62}|\d{1,3}(?:\.\d{1,3}){3})$/;
function normaliseSshExecHosts(list) {
  if (!Array.isArray(list) || list.length === 0) return { error: 'ssh_exec hosts must be a non-empty list of hostnames' };
  if (list.length > SSH_EXEC_MAX_HOSTS) return { error: `ssh_exec hosts accepts at most ${SSH_EXEC_MAX_HOSTS} hosts (got ${list.length})` };
  const seen = new Set();
  for (const h of list) {
    if (typeof h !== 'string' || !SSH_EXEC_HOST_RE.test(h.trim())) {
      return { error: `ssh_exec hosts entry is not a safe short hostname: ${JSON.stringify(typeof h === 'string' ? h.slice(0, 40) : h)}` };
    }
    seen.add(h.trim());
  }
  return { hosts: [...seen].sort() };
}

/**
 * ONE Bastion call, targets = the whole approved list, ONE command. Returns a per-host result array.
 * No retry of any host, ever. A target absent from Bastion's response is reported as failed.
 */
async function callBastionMulti(hostIds, command, grant, timeoutMs = 30000, bastionTimeoutSec) {
  if (!BASTION_URL || !BASTION_TOKEN) return { success: false, error: BASTION_UNAVAILABLE_MESSAGE };
  const resolved = [...hostIds]; // already-resolved host_ids bound at proposal time; never re-resolved here
  console.log(`[Tools] Bastion multi-exec on ${resolved.length} hosts: ${command.substring(0, 80)}`);
  try {
    const resp = await fetch(`${BASTION_URL}/api/v1/exec`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${BASTION_TOKEN}`,
        ...(grant ? { 'X-Bastion-Approval-Grant': grant } : {})
      },
      body: JSON.stringify({ targets: resolved, command, ...(bastionTimeoutSec ? { timeout: bastionTimeoutSec } : {}) }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!resp.ok) {
      const text = await resp.text();
      return require("./bastionRefusal.js").bastionHttpErrorResult(resp.status, text);
    }
    const data = await resp.json();
    // quox#1295: Bastion stamps each result's host_id with the IP it DIALLED, not the fleet id we sent,
    // and returns results in target order (an unknown id 404s the whole call). Match by id first (a
    // Bastion that reports ids), then by the id's IP from the host cache, then by position, but only
    // when the reply has exactly one result per target.
    const list = data && Array.isArray(data.results) ? data.results : [];
    const byHost = new Map();
    for (const r of list) byHost.set(r.host_id || r.host, r);
    const ipOf = new Map();
    if (_ipToHostCache) for (const [ip, id] of _ipToHostCache) if (!ipOf.has(id)) ipOf.set(id, ip);
    const positional = list.length === resolved.length;
    const results = resolved.map((t, i) => {
      const r = byHost.get(t) || (ipOf.has(t) ? byHost.get(ipOf.get(t)) : undefined) || (positional ? list[i] : undefined);
      if (!r) return { host: t, success: false, exit_code: null, stdout: '', stderr: '', error: 'no result returned by bastion for this host' };
      return {
        host: t, success: r.exit_code === 0, exit_code: r.exit_code, stdout: r.stdout, stderr: r.stderr,
        ...(r.error || r.exit_code !== 0 ? { error: r.error || r.stderr } : {}),
        ...(r.duration_ms !== undefined ? { duration_ms: r.duration_ms } : {}),
        ...(r.timed_out ? { timed_out: true } : {})
      };
    });
    const ok = results.filter((x) => x.success).length;
    return { success: ok === results.length, partial: ok > 0 && ok < results.length, hosts: resolved, results };
  } catch (err) {
    console.error(`[Tools] Bastion multi error:`, err.message);
    return { success: false, error: err.message };
  }
}

// Grant-aware multi-host call: ONE grant whose targets are the full resolved list. Fail closed on mint failure.
// opts.timeoutSeconds (optional): a requested exec timeout (quoxbastion#40), already validated.
function makeGrantAwareCallBastionMulti(ctx, baseMulti, mintFn) {
  return async (hostIds, command, opts) => {
    const targets = [...hostIds]; // resolved + sorted at proposal time
    let grant;
    try {
      grant = await mintFn(ctx, { action: 'exec', command, targets });
    } catch (err) {
      if (err && err.code === 'grant_mint_failed') return { success: false, error: err.message };
      throw err;
    }
    const reqS = requestedExecTimeoutSeconds(opts && opts.timeoutSeconds);
    return reqS === null
      ? baseMulti(targets, command, grant, bastionTimeoutFor(ctx))
      : baseMulti(targets, command, grant, bastionTimeoutFor(ctx, reqS), reqS);
  };
}

/**
 * Run a gated ssh_exec under a fleet standing grant (lib/fleetStandingGrants.js).
 * Records the use as a tool_approvals row (status resuming -> approved|error) and an
 * AEE envelope BEFORE dispatch, mints a standing-grant-anchored bastion grant (fail
 * closed), then runs the exact command.
 */
async function _runUnderStandingGrant(grant, input, ctx, bse) {
  const fsg = require('./fleetStandingGrants.js');
  const store = require('./toolApprovalStore.js');
  const approvalId = `SG_${require('crypto').randomBytes(8).toString('hex')}`;
  const inputJson = JSON.stringify({
    command: input.command,
    host: input.host,
    ...(typeof input.reason === 'string' && input.reason ? { reason: input.reason } : {}),
    ...(input.timeout_seconds ? { timeout_seconds: input.timeout_seconds } : {}),
    _standing_grant: grant.grant_id,
  });
  try {
    store.recordStandingGrantUse({
      approval_id: approvalId, org_id: ctx.orgId, agent_id: ctx.agentId, user_id: ctx.userId,
      tool_name: 'ssh_exec', input_json: inputJson, conversation_id: ctx.conversationId,
    });
  } catch (e) {
    // No history row = no visible audit: do not run unaudited, fall back to a human.
    console.warn('[ApprovalGate] standing grant use could not be recorded, refusing:', e && e.message);
    return { success: false, error: `standing grant ${grant.grant_id} covers this call but its use could not be recorded; refusing to run unaudited` };
  }
  fsg.recordUse(ctx.orgId, grant.grant_id, { approvalId, command: input.command, userId: ctx.userId, agentId: ctx.agentId, host: input.host });
  console.log(`[ApprovalGate] fleet standing grant ${grant.grant_id} covers ssh_exec on ${input.host} (org ${ctx.orgId}, use ${approvalId})`);
  if (typeof ctx._markDispatched === 'function') ctx._markDispatched();
  const mintFn = async (_ctx, { command, targets }) => {
    const g = await bse.mintStandingGrant({ orgId: ctx.orgId, grantId: grant.grant_id, host: input.host, command, targets });
    if (!g) {
      const err = new Error(`approval grant mint failed for standing grant ${grant.grant_id} (targets: ${JSON.stringify(targets)}); refusing to execute without an X-Bastion-Approval-Grant`);
      err.code = 'grant_mint_failed';
      throw err;
    }
    return g;
  };
  let result;
  try {
    result = await makeGrantAwareCallBastion(ctx, callBastion, mintFn)(input.host, input.command, { timeoutSeconds: input.timeout_seconds });
  } catch (e) {
    result = { success: false, error: e && e.message ? e.message : String(e) };
  }
  try { store.finalize(approvalId, result && result.success === false ? 'error' : 'approved', JSON.stringify(result)); } catch { /* history best effort after dispatch */ }
  return { ...(result && typeof result === 'object' ? result : { result }), _standingGrant: { grant_id: grant.grant_id, approval_id: approvalId } };
}

function makeGrantAwareCallBastion(ctx, baseCallBastion, mintFn) {
  return async (host, command, opts) => {
    const resolvedHost = await resolveHostId(host);
    let grant;
    try {
      grant = await mintFn(ctx, { action: 'exec', command, targets: [resolvedHost] });
    } catch (err) {
      if (err && err.code === 'grant_mint_failed') {
        return { success: false, error: err.message };
      }
      throw err;
    }
    // opts.timeoutSeconds: a requested exec timeout (quoxbastion#40). Without one the call is unchanged.
    const reqS = requestedExecTimeoutSeconds(opts && opts.timeoutSeconds);
    return reqS === null
      ? baseCallBastion(resolvedHost, command, grant, bastionTimeoutFor(ctx))
      : baseCallBastion(resolvedHost, command, grant, bastionTimeoutFor(ctx, reqS), reqS);
  };
}

// VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: grant_scope providers for the native tools that mint a Bastion
// grant on their approved resume. Each is a pure function of the stored card input and names exactly the
// command + target(s) that resume sends to the mint (lib/grantScope.js).
{
  const { registerGrantScopeProvider, execEntry } = require('./grantScope.js');
  registerGrantScopeProvider('ssh_exec', (input) => {
    const targets = Array.isArray(input.hosts) ? input.hosts : (typeof input.host === 'string' && input.host ? [input.host] : null);
    const e = execEntry(input.command, targets);
    return e ? [e] : null;
  });
  registerGrantScopeProvider('docker_fleet_container_action', (input) => {
    const built = dockerFleetActionCommand(input);
    const e = built.error ? null : execEntry(built.cmd, [input.host]);
    return e ? [e] : null;
  });
  registerGrantScopeProvider('proxmox_vm_action', (input) => {
    const built = require('./toolExecutors/proxmox').proxmoxVmActionCommand(input);
    const e = built.error ? null : execEntry(built.cmd, [built.node]);
    return e ? [e] : null;
  });
}

/**
 * Fetch the collector's OWN API over loopback. The API is default-deny
 * (SEC #52), so every self-fetch must carry the internal service key —
 * a bare fetch gets a 401 whose JSON body would flow to the LLM as data.
 * `assertOk` (default true) throws on non-2xx so callers fail loud.
 */
// QUOXON-ASK J2: the collector's own API, by any of its in-cluster or loopback names.
function isCollectorApiUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  const collectorPort = String(process.env.COLLECTOR_PORT || process.env.PORT || 9848);
  if (['collector', 'quox-collector'].includes(host)) return true;
  return ['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(host) && port === collectorPort;
}

// quox#1047: AEE envelopes live in the COLLECTOR store (the route `quox aee query|get` uses).
// Service-key self-call; the org travels as ?org_id (honoured only for service callers), so
// reads stay scoped to the caller's org. Non-2xx surfaces status + the body's error text.
async function aeeCollectorGet(path, orgId) {
  const port = process.env.COLLECTOR_PORT || process.env.PORT || 9848;
  const sep = path.includes('?') ? '&' : '?';
  const url = `http://127.0.0.1:${port}${path}${orgId ? `${sep}org_id=${encodeURIComponent(orgId)}` : ''}`;
  const res = await fetch(url, { headers: buildInternalServiceHeaders() });
  if (!res.ok) {
    let detail = '';
    try { const t = await res.text(); try { detail = JSON.parse(t).error || t; } catch { detail = t; } } catch { /* empty body */ }
    throw new Error(`AEE ${res.status}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
  }
  return res.json();
}

// Ancestors via reply_to up to the root, then every descendant (reply_to -> id), in time order.
function buildEnvelopeCausalityChain(envelopes, startId) {
  const byId = new Map(envelopes.map(e => [e.id, e]));
  const children = new Map();
  for (const e of envelopes) {
    if (!e.reply_to) continue;
    if (!children.has(e.reply_to)) children.set(e.reply_to, []);
    children.get(e.reply_to).push(e);
  }
  const seen = new Set();
  const ancestors = [];
  let cur = byId.get(startId);
  while (cur && !seen.has(cur.id)) { seen.add(cur.id); ancestors.unshift(cur); cur = cur.reply_to ? byId.get(cur.reply_to) : null; }
  const descendants = [];
  const queue = [...(children.get(startId) || [])];
  while (queue.length) {
    const e = queue.shift();
    if (seen.has(e.id)) continue;
    seen.add(e.id); descendants.push(e);
    queue.push(...(children.get(e.id) || []));
  }
  descendants.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  return [...ancestors, ...descendants];
}

async function localApiFetch(path, options = {}, { assertOk = true } = {}) {
  const port = process.env.COLLECTOR_PORT || process.env.PORT || 9848;
  const headers = {
    ...(process.env.INTERNAL_SERVICE_KEY ? { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY } : {}),
    ...options.headers,
  };
  const resp = await fetch(`http://127.0.0.1:${port}${path}`, { ...options, headers });
  if (assertOk && !resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`local API ${path} → HTTP ${resp.status}: ${body.slice(0, 160)}`);
  }
  return resp;
}

// quox#1065: REGULA's settings_search/settings_explain read
// /api/v1/platform/capabilities. With the service key alone the route has no
// org, resolves only the env layer, and labels it source 'env', which REGULA
// reported to a user as "environment default, no org override" (said 'allow'
// while the org's stored value was 'require-acceptance'). Resolve the caller's
// org: the authenticated ctx.orgId (authoritative on this path, QUOXTRUST F1)
// goes as service key + X-Org-Id, so an expired user token cannot break the
// read; with only a user token it goes as Bearer ONLY (a service key would
// short-circuit the JWT path in requireServiceOrUserAuth). With no
// org context the values are relabelled so the env layer is never presented
// as this org's effective value.
const UNRESOLVED_CAPABILITY_SOURCE = 'unresolved_no_org_context';
const UNRESOLVED_CAPABILITY_NOTE = 'No org context reached this read, so each value is the environment/default layer only and may NOT be this org\'s effective value (an org override can exist). Use settings_get for the org\'s effective value and source before stating it.';

async function fetchOrgCapabilities(qs, ctx) {
  const path = `/api/v1/platform/capabilities${qs || ''}`;
  let resp;
  if (ctx?.orgId) {
    resp = await localApiFetch(path, { headers: { 'X-Org-Id': String(ctx.orgId) } }, { assertOk: false });
  } else if (ctx?.token) {
    const port = process.env.COLLECTOR_PORT || process.env.PORT || 9848;
    resp = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${ctx.token}` } });
  } else {
    resp = await localApiFetch(path, {}, { assertOk: false });
  }
  const data = await resp.json().catch(() => null);
  if (!resp.ok) return { ok: false, resp, data };
  const orgResolved = !!(ctx?.token || ctx?.orgId);
  const capabilities = (data?.capabilities || []).map((c) =>
    orgResolved ? c : { ...c, source: UNRESOLVED_CAPABILITY_SOURCE }
  );
  return { ok: true, orgResolved, capabilities };
}

// quox#1083: the flags read resolves the org the same way as fetchOrgCapabilities. A delegated
// specialist turn carries ctx.orgId but often no holdable user bearer, and the token-only path
// failed every delegated settings_list/settings_get with org_context_required.
// ctx.orgId wins over ctx.token deliberately because the two paths return the SAME flags for
// the same org, not because the service path is stronger: it simply cannot fail on an expired
// user token. ctx.orgId is the authenticated caller's org (set by the tools/execute route via
// resolveCallerOrgId, or the delegating turn); a tool's input never chooses the org.
async function fetchOrgFlags(ctx) {
  const path = '/api/v1/platform/settings/flags';
  if (ctx?.orgId) return localApiFetch(path, { headers: { 'X-Org-Id': String(ctx.orgId) } }, { assertOk: false });
  const port = process.env.COLLECTOR_PORT || process.env.PORT || 9848;
  return fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${ctx.token}` } });
}

// COMMANDERQ P6: latency-budgeted delegation. One shared breaker across all
// delegations this process, keyed by target agent, so a repeatedly slow/failing
// specialist fast-degrades instead of making every delegation wait 90s again.
const { runWithContract, DelegationBreaker } = require('./delegationContract.js');
let _delegationBreaker = new DelegationBreaker();
// Tests only: a fresh breaker, so one file's breached hops do not trip the next describe's.
function _resetDelegationBreakerForTest() { if (process.env.NODE_ENV === 'test') _delegationBreaker = new DelegationBreaker(); }
// COMMANDERQ P7: normalize the caller-supplied task_class so the routing profile
// aggregates consistently (routing_verdict task_class was hardcoded 'delegation').
const { normalizeTaskClass } = require('./artifacts/routingProfile.js');

/**
 * Honest 501 for a REGULA tool that agentRegistry.js declares but has no
 * backend yet — same shape as mikrotikExecutor.js's UNSUPPORTED_TOOLS
 * responses (structured, named gap, no fabricated data).
 */
function regulaNotImplemented(detail) {
  return { success: false, error: 'not_implemented', detail, status: 501 };
}

/**
 * VAULT-INTEG P7 — vault_types / vault_connect_guide helpers.
 *
 * A field counts as sensitive if it's a password-type input OR its key/label
 * reads like a secret (token, credential, private key, passphrase, etc). For
 * a sensitive field we drop `default` even if the registry sets one —
 * defensive, since no field in integrationTypeRegistry.js currently ships a
 * secret-looking default, but a future registry entry could. `placeholder`
 * is always kept: it's UI hint text ('sk-...'), never a real value.
 */
function _isSensitiveVaultField(f) {
  if (!f) return false;
  if (f.type === 'password') return true;
  const probe = `${f.key || ''} ${f.label || ''}`.toLowerCase();
  return /secret|token|password|credential|private[_-]?key|api[_-]?key|passphrase/.test(probe);
}

function _safeVaultField(f) {
  const safe = { key: f.key, label: f.label, type: f.type, required: !!f.required };
  if (f.placeholder) safe.placeholder = f.placeholder;
  if (!_isSensitiveVaultField(f) && f.default !== undefined) safe.default = f.default;
  return safe;
}

/** Fetch the org's integration type catalogue from the auth service — same call vault_list/vault_test make against AUTH_BASE_URL. */
async function _fetchIntegrationTypes(ctx) {
  const resp = await fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(ctx.orgId)}/integrations/types`, {
    headers: { Authorization: `Bearer ${ctx.token}` },
    signal: AbortSignal.timeout(10000),
  });
  const data = await resp.json().catch(() => null);
  return { resp, data };
}

/**
 * Read the Bastion REGISTRY (every registered host, what `quox fleet hosts` lists). Bastion hosts carry
 * {id, ip, group, state, health, last_seen}; older shapes carried `status`.
 * -> { success:true, raw:[...] } | { success:false, error }
 */
async function readBastionRegistry() {
  try {
    const resp = await localApiFetch('/api/v1/fleet/hosts', { signal: AbortSignal.timeout(10000) }, { assertOk: false });
    if (!resp.ok) return { success: false, error: `HTTP ${resp.status}` };
    const data = await resp.json();
    return { success: true, raw: Array.isArray(data) ? data : (data.hosts || data.data || []) };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * FLEET-UNHEALTHY (proof case fleet/unhealthy): not healthy = degraded + unhealthy + unreachable, labelled.
 * A host not active in the Bastion registry is labelled with that state (e.g. unreachable). An active host is
 * not healthy when its reporting agent, or else the registry, says a health other than healthy/unknown.
 * -> [{ host, status, reachability, source, health?, agent_health? }]
 */
function fleetNotHealthy(hosts) {
  const OK = new Set(['healthy', 'unknown', '', 'null', 'undefined']);
  const out = [];
  for (const h of hosts) {
    const state = String(h.state ?? '').toLowerCase();
    const agentH = String(h.agent_health ?? '').toLowerCase();
    const regH = String(h.health ?? '').toLowerCase();
    if (state && state !== 'active') {
      out.push({ host: h.id, status: state, reachability: h.reporting ? 'reachable' : state, source: 'bastion registry', health: h.health ?? null, ...(h.reporting ? { agent_health: h.agent_health } : {}) });
    } else if (h.reporting && !OK.has(agentH)) {
      out.push({ host: h.id, status: agentH, reachability: 'reachable', source: h.agent_id ? `reporting agent (reports as ${h.agent_id})` : 'reporting agent', ...(h.agent_id ? { agent_id: h.agent_id } : {}), agent_health: h.agent_health, health: h.health ?? null });
    } else if (!OK.has(regH)) {
      out.push({ host: h.id, status: regH, reachability: h.reporting ? 'reachable' : 'unknown', source: 'bastion registry', health: h.health });
    }
  }
  const rank = (s) => (s === 'unhealthy' ? 0 : s === 'degraded' ? 1 : 2);
  return out.sort((a, b) => rank(a.status) - rank(b.status) || String(a.host).localeCompare(String(b.host)));
}

/**
 * fleet_status: the Bastion REGISTRY is the inventory (registered total, state counts, every non-active host);
 * the QuoxAgent sidecars that report (/api/v1/agents) only contribute resources onto the hosts they cover.
 * A registry read that fails is an error, never an agents-only number presented as the fleet.
 */
async function getFleetStatusLocal(input = {}) {
  try {
    // 10s not 5s: under normal collector load these self-referential calls intermittently exceeded 5s
    // (QUOX-SECURITY quoxagent_install verification, 2026-08-10). ?registry=1 asks the summary route to
    // also read the Bastion registry (other summary callers do not pay for that).
    const [summaryResp, agentsResp] = await Promise.all([
      localApiFetch('/api/v1/fleet/summary?registry=1', { signal: AbortSignal.timeout(10000) }),
      localApiFetch('/api/v1/agents', { signal: AbortSignal.timeout(10000) })
    ]);
    const summary = await summaryResp.json();
    const agentsData = await agentsResp.json();
    let reg = summary && summary.registry;
    if (!reg || reg.error || !Array.isArray(reg.hosts)) {
      return { success: false, error: `Bastion registry could not be read (${(reg && reg.error) || 'not returned'}); the registered host count is unknown.` };
    }
    const askedHost = input && typeof input.host === 'string' ? input.host.trim() : '';
    if (askedHost) {
      // single-host ask: only that host's row. A host that is not registered gets a not_found block (count + close NAMES),
      // never a roster and never another host's state.
      const { matchHosts, suggestHostNames } = require('./fleetAsk.js');
      if (!matchHosts(reg.hosts, askedHost).length) {
        const total = reg.total ?? reg.hosts.length;
        const suggestions = suggestHostNames(reg.hosts.map((h) => h && h.id), askedHost);
        return {
          success: true,
          registry_total: total,
          hosts: [],
          not_found: {
            requested: askedHost,
            registered_total: total,
            suggestions,
            message: `${askedHost} is not registered (${total} host${total === 1 ? '' : 's'} are).${suggestions.length ? ` Close names: ${suggestions.join(', ')}.` : ''} Say so; give no state, health or last-seen for any other host.`,
          },
        };
      }
      reg = { ...reg, hosts: matchHosts(reg.hosts, askedHost) };
    }
    const agentList = agentsData.agents || [];
    const byAgent = new Map(agentList.map((a) => [String(a.host_id || '').toLowerCase(), a]));
    const byAgentIp = new Map(agentList.filter((a) => a.remote_addr || a.ip).map((a) => [String(a.remote_addr || a.ip), a]));
    const hosts = reg.hosts.map((h) => {
      const id = String(h.id || 'unnamed');
      const a = byAgent.get(id.toLowerCase()) || (h.ip ? byAgentIp.get(String(h.ip)) : undefined);
      const row = { id, host: id, ip: h.ip, group: h.group, state: h.state, health: h.health, last_seen: h.last_seen, reporting: !!a };
      if (a) {
        Object.assign(row, {
          connection: a.status?.connection || 'unknown',
          agent_health: a.status?.health || 'unknown',
          // FLEET-UNHEALTHY: an agent joined by IP may report under another name (agent prtg01 on registry host kuma02).
          ...(String(a.host_id || '').toLowerCase() !== id.toLowerCase() && a.host_id ? { agent_id: a.host_id } : {}),
          cpu: a.resources?.cpu?.usage_percent?.toFixed(1) + '%',
          memory: a.resources?.memory?.usage_percent?.toFixed(1) + '%',
          disk: a.resources?.disk?.usage_percent ? a.resources.disk.usage_percent.toFixed(1) + '%' : 'n/a',
          uptime: a.system?.uptime_hours ? Math.floor(a.system.uptime_hours) + 'h' : 'n/a',
          containers: a.docker?.container_count ?? 'n/a',
          // the agent's own version is agent.version; a.version is the report schema ("1.0"), only a fallback
          version: a.agent?.version || a.version || 'n/a',
          os: a.system?.os_version || a.system?.os || 'n/a',
          agent_last_seen: a.last_seen || null,
        });
      }
      return row;
    });
    const notHealthy = fleetNotHealthy(hosts);
    const notHealthyCounts = {};
    notHealthy.forEach((h) => { notHealthyCounts[h.status] = (notHealthyCounts[h.status] || 0) + 1; });
    // proof case fleet/fleet-health-buckets: "how many healthy, degraded, critical?" is the QuoxAgent health summary
    // (`quox fleet summary`), which the registry inventory above does not carry. Only when the summary returned it.
    const sh = summary && summary.health;
    const bucket = (k, alt) => (Number.isFinite(summary[k]) ? summary[k] : (sh && Number.isFinite(sh[alt || k]) ? sh[alt || k] : null));
    const agentHealth = [bucket('healthy'), bucket('degraded', 'warning'), bucket('critical')].some((v) => v !== null) ? {
      source: 'QuoxAgent health summary (quox fleet summary): agents that report, not the whole registry',
      reporting: Number.isFinite(summary.total_agents) ? summary.total_agents : agentList.length,
      healthy: bucket('healthy'), degraded: bucket('degraded', 'warning'), critical: bucket('critical'),
    } : null;
    return {
      success: true,
      registry_total: reg.total ?? hosts.length,
      reporting_agents: agentList.length,
      ...(agentHealth ? { agent_health: agentHealth } : {}),
      by_state: reg.by_state,
      // FLEET-UNHEALTHY: the answer to "which servers are not healthy?": every host that is degraded or unhealthy
      // (agent-reported, or registry health) or not active in the registry (unreachable), each labelled with its source.
      not_healthy: notHealthy,
      not_healthy_counts: notHealthyCounts,
      not_active: hosts.filter((h) => String(h.state).toLowerCase() !== 'active').map(({ id, ip, group, state, health, last_seen }) => ({ id, ip, group, state, health, last_seen })),
      hosts,
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Z2H-7B4 (quox#1243): the Bastion REGISTRY roster. Bastion hosts carry `state` and `health`, not `status`, so
 * status is read from state (a legacy `status` is kept when no state is present).
 * -> { success:true, hosts:[{id,ip,group,status,state,health,last_seen}] } | { success:false, error }
 */
async function getFleetRegistryLocal() {
  const reg = await readBastionRegistry();
  if (!reg.success) return reg;
  const { bastionHostFields } = require('./fleetAsk.js'); // Bastion nests status {state,health,last_seen}; state is always a string
  return { success: true, hosts: reg.raw.map((h) => {
    const f = bastionHostFields(h);
    return {
      id: String((h && (h.id || h.host_id || h.name)) || 'unnamed'),
      ip: (h && h.ip) || null,
      group: (h && h.group) || null,
      status: f.state,
      state: f.state,
      health: f.health,
      last_seen: f.last_seen,
    };
  }) };
}

/**
 * VULCAN FND_01M6M9G55AAPS5DNBMVFRT906Z: the org-scoped doors to the instance fleet. The Bastion inventory behind
 * getFleetStatusLocal/getFleetRegistryLocal is the instance OPERATOR's, so every caller-facing read goes through
 * instanceFleetRefusal (operatorOnlyTools.js, the proof_status predicate): the operator org or an instance admin
 * reads it; any other org gets an honest empty fleet and the fleet is never fetched; no org or an unconfirmable
 * check fails closed. ctx.orgId is the authenticated org; a model-supplied input.org_id is never consulted.
 */
async function getFleetStatusForCaller(input = {}, ctx = {}) {
  // HYPERION-NEXT P13 S3: a bound org reads its OWN Bastion (fleetBastion/orgFleet.js); the operator keeps the
  // instance fleet; anyone else gets the plain no-fleet answer or a failure. Never an instance fallback.
  const OF = require('./fleetBastion/orgFleet.js');
  const route = await OF.orgFleetRoute(ctx || {}, { host: input && input.host });
  if (route.kind === 'bound') return OF.boundFleetStatus(route, input || {});
  if (route.kind !== 'operator') return route.result;
  return getFleetStatusLocal(input);
}

/**
 * VULCAN (PR #1571 review): the other tool doors to the same instance fleet (docker_fleet_*, spatial_search,
 * health_scan, guided_tour) go through the same instanceFleetRefusal. null = read the fleet; otherwise the result to
 * return instead: a failure as-is, or for another org an honest empty (empty() supplies the tool's own empty shape).
 */
async function fleetToolRefusal(ctx = {}, empty = () => ({})) {
  const refusal = await require('./operatorOnlyTools').instanceFleetRefusal(ctx || {});
  if (!refusal) return null;
  if (refusal.success === false) return refusal;
  return { success: true, ...empty(), no_fleet_for_org: true, message: refusal.message };
}

async function getFleetRegistryForCaller(ctx = {}) {
  const OF = require('./fleetBastion/orgFleet.js');
  const route = await OF.orgFleetRoute(ctx || {});
  if (route.kind === 'bound') return OF.boundFleetRegistry(route); // P13 S3: the org's own Bastion roster
  if (route.kind !== 'operator') {
    const refusal = route.result;
    return refusal.success === false ? refusal : { success: true, hosts: [], no_fleet_for_org: true, message: refusal.message };
  }
  return getFleetRegistryLocal();
}

/**
 * HYPERION-NEXT P13 S3: the docker_fleet_* READ tools. A bound org reads its own Bastion through Bastion's docker-read
 * builtin with server-built params only (fleetBastion/orgFleet.js boundDockerRead); the operator runs the instance
 * read (operatorRead); anyone else gets fleetToolRefusal's answer (empty() is the tool's own empty shape).
 */
async function dockerFleetReadForCaller(toolName, input, ctx, empty, operatorRead) {
  const OF = require('./fleetBastion/orgFleet.js');
  const route = await OF.orgFleetRoute(ctx || {});
  if (route.kind === 'bound') return OF.boundDockerRead(route, toolName, input || {});
  if (route.kind !== 'operator') {
    const refusal = route.result;
    if (refusal.success === false) return refusal;
    return { success: true, ...empty(), no_fleet_for_org: true, message: refusal.message };
  }
  return operatorRead();
}

// ============================================================================
// Docker Fleet Executors
// ============================================================================


// DEVFLEET-DOCKER: an error body is not data. A refused / failed Bastion read must never be
// folded into an empty list with success:true (2026-10-14: `quox mon docker containers` printed
// [] while every host was refused by Bastion's "risky" approval mode).
function dockerReadFailed(result) {
  if (!result) return true;
  if (result.refused) return true;
  if (result.success !== false) return false;
  // A non-zero exit WITH an exit_code is the remote command failing (e.g. no docker on that
  // host), not the transport/gateway failing. Callers decide what that means.
  return result.exit_code === undefined || result.exit_code === null;
}

function dockerHostFailure(host, result) {
  const refused = !!(result && result.refused);
  return {
    host,
    ok: false,
    refused,
    ...(refused ? { error_code: result.error_code || 'approval_required' } : {}),
    error: refused
      ? `Docker read on ${host} was refused by the SSH gateway's approval mode; nothing was read.`
      : ((result && result.error) || `Docker read on ${host} failed`),
  };
}

function dockerFailureResult(host, result) {
  const f = dockerHostFailure(host, result);
  return {
    success: false,
    ...(f.refused ? { refused: true, error_code: f.error_code } : {}),
    host,
    error: f.error,
  };
}

/**
 * Roll per-host outcomes into the fleet-wide envelope. Every host failed -> success:false
 * (refused:true when they were all refusals). Some failed -> success:true, partial:true.
 */
function dockerFleetEnvelope(hostStatus, extra) {
  const failed = hostStatus.filter(h => !h.ok);
  if (hostStatus.length > 0 && failed.length === hostStatus.length) {
    const allRefused = failed.every(h => h.refused);
    return {
      success: false,
      ...(allRefused ? { refused: true, error_code: 'approval_required' } : {}),
      error: allRefused
        ? `Docker reads were refused by the SSH gateway's approval mode on all ${failed.length} host(s); nothing was read.`
        : `Docker reads failed on all ${failed.length} host(s).`,
      hosts: hostStatus,
      partial: false,
    };
  }
  return { success: true, ...extra, partial: failed.length > 0, ...(failed.length > 0 ? { hosts_failed: failed } : {}), host_status: hostStatus };
}

/**
 * Discover Docker hosts across the fleet via bastion.
 * Queries all known hosts for Docker version and container counts.
 */
async function dockerFleetScan(callBastion, deps = {}) {
  // Get ALL known hosts from bastion (not just QuoxAgent-registered ones)
  const bastionUrl = BASTION_URL;
  if (!bastionUrl) {
    return { success: false, error: BASTION_UNAVAILABLE_MESSAGE };
  }
  let hostIds = [];

  try {
    // Primary: query bastion's full host list (49 hosts)
    const bastionResp = await fetch(`${bastionUrl}/api/v1/hosts`, {
      headers: BASTION_TOKEN ? { 'Authorization': `Bearer ${BASTION_TOKEN}` } : {},
      signal: AbortSignal.timeout(5000)
    });
    if (bastionResp.ok) {
      const bastionData = await bastionResp.json();
      const hosts = bastionData.hosts || bastionData || [];
      hostIds = hosts.map(h => h.id || h.host_id || h.hostname).filter(Boolean);
      console.log(`[DockerFleet] Bastion returned ${hostIds.length} hosts`);
    }
  } catch (err) {
    console.warn(`[DockerFleet] Bastion host list unavailable: ${err.message}`);
  }

  // Fallback: collector's agent registry if bastion failed
  if (hostIds.length === 0) {
    try {
      const resp = await localApiFetch('/api/v1/agents', { signal: AbortSignal.timeout(5000) });
      const data = await resp.json();
      hostIds = (data.agents || []).map(a => a.host_id).filter(Boolean);
      console.log(`[DockerFleet] Fallback to agent registry: ${hostIds.length} hosts`);
    } catch (err) {
      return { success: false, error: `Cannot discover hosts: ${err.message}` };
    }
  }

  // Deduplicate
  hostIds = [...new Set(hostIds)];

  // Query each host — batch in groups of 5 to avoid overwhelming bastion
  const dockerHosts = [];
  const hostStatus = [];
  // #1044: a sliding pool (never more than DOCKER_READ_CONCURRENCY in flight) instead of lockstep
  // batches, so one slow or unreachable host no longer holds up the next four.
  {
    await mapPool(hostIds, DOCKER_READ_CONCURRENCY, async (hostId) => {
      try {
        // DEVFLEET-BUILTINS: docker-read builtin first; raw only when Bastion does not know it.
        const bi = dockerRead.info('|');
        const result = await runSafeRead('docker-read', hostId, bi.params,
          () => callBastion(hostId, 'docker info --format "{{.ServerVersion}}|{{.ContainersRunning}}|{{.ContainersStopped}}|{{.Containers}}|{{.Images}}" 2>/dev/null'),
          { ...deps, convert: bi.convert });
        if (dockerReadFailed(result)) {
          hostStatus.push(dockerHostFailure(hostId, result));
          return;
        }
        // quox#977 / quoxbastion#21: a docker failure carrying an exit code is the remote command failing.
        // 127 / "command not found" means no Docker on that host (quiet, as before); any other code is a
        // host with Docker we could not read, named with docker's own reason. An empty builtin answer
        // stays "no Docker": a pre-#21 Bastion swallows the exit code, so empty cannot tell the two apart
        // (treating it as a failure flagged every Docker-less host, 2026-10-15).
        if (result.success === false) {
          const why = `${result.error || ''} ${result.stderr || ''}`;
          if (result.exit_code === 127 || /command not found|docker: not found/i.test(why)) {
            hostStatus.push({ host: hostId, ok: true });
            return;
          }
          hostStatus.push(dockerHostFailure(hostId, { error: result.error || `Docker read on ${hostId} failed (exit ${result.exit_code})` }));
          return;
        }
        const out = (result.stdout || '').trim();
        hostStatus.push({ host: hostId, ok: true });
        if (out && out.includes('|') && !out.includes('Cannot connect')) {
          const [version, running, stopped, total, images] = out.split('|');
          dockerHosts.push({
            id: hostId,
            docker_version: version,
            containers_running: parseInt(running) || 0,
            containers_stopped: parseInt(stopped) || 0,
            containers_total: parseInt(total) || 0,
            images: parseInt(images) || 0
          });
        }
      } catch (err) {
        hostStatus.push(dockerHostFailure(hostId, { error: err.message || 'unreachable' }));
        console.log(`[DockerFleet] Scan skip ${hostId}: ${err.message || 'no docker'}`);
      }
    });
  }

  const sorted = dockerHosts.sort((a, b) => a.id.localeCompare(b.id));
  const scanned = dockerFleetEnvelope(hostStatus, {
    hosts: sorted,
    total_hosts: sorted.length,
    scanned_hosts: hostIds.length,
    total_containers: sorted.reduce((sum, h) => sum + h.containers_total, 0),
    total_running: sorted.reduce((sum, h) => sum + h.containers_running, 0)
  });
  // #1044: remember which hosts run Docker (only a successful scan that found some).
  if (scanned.success && sorted.length) dockerHostCache = { at: (deps.now || Date.now)(), fleet: scanned };
  return scanned;
}

/**
 * quox#1044: discovering Docker hosts costs one Bastion read per FLEET host (68 on dev), and
 * Bastion allows 60 req/min (burst 100) per caller, so re-discovering on every fleet-wide read
 * made each call slow and the next one inside a minute fail with 429. Fleet-wide reads use the
 * remembered host list for DOCKER_HOSTS_TTL_MS; docker_fleet_scan always scans live.
 * Up to DOCKER_HOSTS_STALE_MS an older list still answers at once (marked stale) while one
 * background scan refreshes it, so a delegated read never pays the ~25 s cold scan.
 */
const DOCKER_HOSTS_TTL_MS = 5 * 60 * 1000;
const DOCKER_HOSTS_STALE_MS = 60 * 60 * 1000;
const DOCKER_READ_CONCURRENCY = 5;
let dockerHostCache = null; // { at, fleet }
let dockerHostRefresh = null; // the one background scan in flight
const DOCKER_HOSTS_REFRESH_BACKOFF_MS = 60 * 1000;
let dockerHostRefreshFailedAt = 0; // a failed refresh is not retried for a minute
function _resetDockerHostCacheForTest() { dockerHostCache = null; dockerHostRefresh = null; dockerHostRefreshFailedAt = 0; }
function _dockerHostRefreshForTest() { return dockerHostRefresh || Promise.resolve(); }

/** Run fn over items with at most `limit` in flight. */
async function mapPool(items, limit, fn) {
  let next = 0;
  const worker = async () => { while (next < items.length) { const it = items[next++]; await fn(it); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function dockerHostsForRead(callBastion, deps = {}) {
  const now = (deps.now || Date.now)();
  if (dockerHostCache && now - dockerHostCache.at < DOCKER_HOSTS_TTL_MS) {
    return { ...dockerHostCache.fleet, discovery: { cached: true, age_s: Math.round((now - dockerHostCache.at) / 1000) } };
  }
  if (dockerHostCache && now - dockerHostCache.at < DOCKER_HOSTS_STALE_MS) {
    const age_s = Math.round((now - dockerHostCache.at) / 1000);
    if (!dockerHostRefresh && now - dockerHostRefreshFailedAt >= DOCKER_HOSTS_REFRESH_BACKOFF_MS) {
      // dockerFleetScan replaces the memory only on success; a failed refresh keeps the old list.
      const failed = (why) => { dockerHostRefreshFailedAt = now; console.log(`[DockerFleet] background host refresh failed: ${why}`); };
      dockerHostRefresh = dockerFleetScan(callBastion, deps)
        .then((r) => { if (!r.success) failed(r.error || 'scan failed'); })
        .catch((err) => failed(err.message))
        .finally(() => { dockerHostRefresh = null; });
    }
    return { ...dockerHostCache.fleet, discovery: { cached: true, stale: true, age_s } };
  }
  const fleet = await dockerFleetScan(callBastion, deps);
  return { ...fleet, discovery: { cached: false, age_s: 0 } };
}

/**
 * fleet/docker-hosts-plain ev_mvf3kmne_99baa7: a model that calls docker_fleet_scan again in the same hop spent another
 * read per fleet host and hit Bastion's 429. A scan that succeeded under DOCKER_SCAN_REUSE_MS ago answers a repeat
 * (marked cached); otherwise it scans live. dockerFleetScan itself always scans live.
 */
const DOCKER_SCAN_REUSE_MS = 60 * 1000;
async function dockerFleetScanTool(callBastion, deps = {}) {
  const now = (deps.now || Date.now)();
  if (dockerHostCache && now - dockerHostCache.at < DOCKER_SCAN_REUSE_MS) {
    return { ...dockerHostCache.fleet, discovery: { cached: true, age_s: Math.round((now - dockerHostCache.at) / 1000) } };
  }
  const fleet = await dockerFleetScan(callBastion, deps);
  return { ...fleet, discovery: { cached: false, age_s: 0 } };
}

/**
 * List containers across the fleet or a specific host.
 */
async function dockerFleetContainers(callBastion, input, deps = {}) {
  const showAll = input.all !== false ? '-a ' : '';
  const cmd = `docker ps ${showAll}--format "{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.Ports}}|{{.CreatedAt}}"`;
  const bp = dockerRead.ps(input.all !== false, '|');
  const readPs = (h) => runSafeRead('docker-read', h, bp.params, () => callBastion(h, cmd), { ...deps, convert: bp.convert });

  if (input.host) {
    // Single host
    const result = await readPs(input.host);
    if (dockerReadFailed(result) || result.success === false) return dockerFailureResult(input.host, result);
    const containers = parseContainerList(result.stdout || '', input.host);
    return { success: true, containers, host: input.host, total: containers.length };
  }

  // All hosts: the remembered Docker host list (#1044), else a scan.
  const fleet = await dockerHostsForRead(callBastion, deps);
  if (!fleet.success) return fleet;

  const allContainers = [];
  // Hosts the scan itself could not read count against completeness too.
  const hostStatus = (fleet.host_status || []).filter(h => !h.ok);
  await mapPool(fleet.hosts, DOCKER_READ_CONCURRENCY, async (host) => {
    const result = await readPs(host.id);
    if (dockerReadFailed(result) || result.success === false) {
      hostStatus.push(dockerHostFailure(host.id, result));
      return;
    }
    hostStatus.push({ host: host.id, ok: true });
    allContainers.push(...parseContainerList(result.stdout || '', host.id));
  });

  // #1044 follow-up: a stable order (hosts answer in any order) and the counts most asks need, so
  // one call answers instead of several re-queries of a shifting list.
  allContainers.sort((a, b) => a.host.localeCompare(b.host) || String(a.name).localeCompare(String(b.name)));
  return dockerFleetEnvelope(hostStatus, {
    containers: allContainers,
    total: allContainers.length,
    hosts_queried: fleet.hosts.length,
    ...summarizeContainers(allContainers),
    discovery: fleet.discovery
  });
}

/** `docker ps` Status text -> a state word. "Up 2 hours (unhealthy)" is running AND unhealthy. */
function containerState(status) {
  const s = String(status || '');
  if (/^up\b/i.test(s)) return 'running';
  const m = /^(exited|restarting|paused|created|dead|removing)\b/i.exec(s);
  return m ? m[1].toLowerCase() : 'other';
}

/** Per-state and per-host counts, plus every container that is not running healthily. */
function summarizeContainers(containers) {
  const by_state = {};
  const by_host = {};
  const needs_attention = [];
  for (const c of containers) {
    const state = containerState(c.status);
    const unhealthy = /\(unhealthy\)/i.test(String(c.status || ''));
    by_state[state] = (by_state[state] || 0) + 1;
    const h = by_host[c.host] || (by_host[c.host] = { total: 0, running: 0, exited: 0, restarting: 0, unhealthy: 0 });
    h.total++;
    h[state] = (h[state] || 0) + 1;
    if (unhealthy) h.unhealthy++;
    if (state !== 'running' || unhealthy) {
      needs_attention.push({ host: c.host, name: c.name, image: c.image, status: c.status, state: unhealthy ? 'unhealthy' : state });
    }
  }
  return { by_state, by_host, needs_attention };
}

function parseContainerList(raw, host) {
  return raw.split('\n').filter(Boolean).map(line => {
    const [id, name, image, status, ports, created] = line.split('|');
    return { id, name, image, status, ports: ports || '', created, host };
  });
}

/**
 * Perform a container lifecycle action.
 */
// The exact command dockerFleetAction runs, or { error, detail }. Pure: shared with the approval
// card's grant_scope (VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4) so the card binds what the resume runs.
function dockerFleetActionCommand(input) {
  const { container_id, action } = input || {};
  if (!['start', 'stop', 'restart'].includes(action)) {
    return { error: `Invalid action: ${action}` };
  }
  // QUOXTRUST FND_..SHGH (shell-injection): action is enum-validated above, but container_id was
  // interpolated raw into the shell command. Validate it too — even though this tool is gated
  // (the human sees the value in the approval card), an approver should never be able to green a
  // value that would break out of the container-id position and run something else.
  if (!isSafeShellArg('container', container_id)) {
    return { error: 'invalid_container_id', detail: 'container_id must be a valid docker name/id (injection guard)' };
  }
  return { cmd: `docker ${action} ${container_id}` };
}

async function dockerFleetAction(callBastion, input) {
  const { host, container_id, action } = input;
  const built = dockerFleetActionCommand(input);
  if (built.error) return { success: false, error: built.error, ...(built.detail ? { detail: built.detail } : {}) };
  const result = await callBastion(host, built.cmd);
  return {
    success: result.success !== false,
    host,
    container: container_id,
    action,
    output: (result.stdout || result.stderr || '').trim()
  };
}

/**
 * List Docker Compose stacks across fleet.
 */
async function dockerFleetStacks(callBastion, input, deps = {}) {
  const cmd = `docker compose ls --format json 2>/dev/null || docker-compose ls --format json 2>/dev/null || echo "[]"`;
  const bc = dockerRead.composeLs();
  const readStacks = (h) => runSafeRead('docker-read', h, bc.params, () => callBastion(h, cmd), deps);

  if (input.host) {
    const result = await readStacks(input.host);
    if (dockerReadFailed(result) || result.success === false) return dockerFailureResult(input.host, result);
    const stacks = parseComposeStacks(result.stdout || '', input.host);
    return { success: true, stacks, host: input.host };
  }

  const fleet = await dockerHostsForRead(callBastion, deps); // #1044
  if (!fleet.success) return fleet;

  const allStacks = [];
  const hostStatus = (fleet.host_status || []).filter(h => !h.ok);
  await mapPool(fleet.hosts, DOCKER_READ_CONCURRENCY, async (host) => {
    const result = await readStacks(host.id);
    if (dockerReadFailed(result) || result.success === false) {
      hostStatus.push(dockerHostFailure(host.id, result));
      return;
    }
    hostStatus.push({ host: host.id, ok: true });
    allStacks.push(...parseComposeStacks(result.stdout || '', host.id));
  });

  return dockerFleetEnvelope(hostStatus, { stacks: allStacks, total: allStacks.length, discovery: fleet.discovery });
}

function parseComposeStacks(raw, host) {
  try {
    const parsed = JSON.parse(raw.trim() || '[]');
    return (Array.isArray(parsed) ? parsed : []).map(s => ({ ...s, host }));
  } catch {
    return [];
  }
}

// ============================================================================
// Tool Definitions (Anthropic tool_use format)
// ============================================================================

/**
 * Z2H-R5 A: does `agentId` name a registered specialist or one of the org's own agents?
 * Returns { exists, ids } or null when it cannot be told (org list unreadable and not in the
 * registry): then reach_agent does not block, it only blocks on a positive "no such agent".
 */
async function checkReachAgentExists(agentId, orgId) {
  const id = agentId.trim().toLowerCase();
  const { listAssistants, getAssistant } = require('./entityAssistantLoader');
  const registry = (listAssistants() || []).map(String);
  if (registry.some((r) => r.toLowerCase() === id) || getAssistant(id)) return { exists: true, ids: registry };
  const parity = require('./parityReadTools.js').__depsForTesting();
  if (typeof parity.listOrgAgents !== 'function') return null;
  let rows;
  try { rows = (await parity.listOrgAgents(orgId)) || []; } catch { return null; }
  const orgIds = rows.map((r) => r && r.agentId).filter(Boolean).map(String);
  if (orgIds.some((o) => o.toLowerCase() === id)) return { exists: true, ids: registry };
  // The org's own agents lead the list: the unknown_agent message caps it at 40 names, and a growing registry
  // (oculus et al.) sorted alphabetically pushed the org's agents (org-helper) off the end.
  const orgSorted = [...new Set(orgIds)].sort();
  return { exists: false, ids: [...orgSorted, ...[...new Set(registry)].filter((r) => !orgSorted.includes(r)).sort()] };
}

// DEVFLEET-READ: view -> existing read tool + required params + how to shape its input.
const PROXMOX_READ_VIEWS = {
  cluster:       { tool: 'proxmox_cluster_status', pick: () => ({}) },
  ha:            { tool: 'proxmox_ha_status', pick: () => ({}) },
  vms:           { tool: 'proxmox_vms', pick: (i) => (i.node ? { node: i.node } : {}) },
  containers:    { tool: 'proxmox_containers', pick: (i) => (i.node ? { node: i.node } : {}) },
  storage:       { tool: (i) => (i.warn_percent !== undefined ? 'proxmox_storage_usage' : 'proxmox_storage'),
                   pick: (i) => ({ ...(i.node ? { node: i.node } : {}), ...(i.warn_percent !== undefined ? { warn_percent: Number(i.warn_percent) } : {}) }) },
  templates:     { tool: 'proxmox_templates_list', pick: (i) => (i.node ? { node: i.node } : {}) },
  node:          { tool: 'proxmox_node_resources', required: ['node'], pick: (i) => ({ node: i.node }) },
  vm:            { tool: 'proxmox_vm_resources', pick: (i) => ({ ...(i.vmid !== undefined ? { vmid: Number(i.vmid) } : {}), ...(i.node ? { node: i.node } : {}), ...(i.type ? { type: i.type } : {}) }) },
  snapshots:     { tool: 'proxmox_snapshots_list', pick: (i) => (i.vmid !== undefined ? { vmid: Number(i.vmid) } : {}) },
  backups:       { tool: 'proxmox_backup_status', pick: (i) => {
                     const out = i.vmid !== undefined ? { vmid: Number(i.vmid) } : {};
                     if (i.timeframe !== undefined && i.timeframe !== null && i.timeframe !== '') {
                       const m = /^(\d+(?:\.\d+)?)\s*([dhw]?)$/i.exec(String(i.timeframe).trim());
                       if (m) { const n = Number(m[1]); const u = m[2].toLowerCase(); out.days = Math.max(1, Math.ceil(u === 'h' ? n / 24 : u === 'w' ? n * 7 : n)); }
                     }
                     return out;
                   } },
  resolve:       { tool: 'proxmox_vm_resolve', anyOf: ['name', 'vmid'], pick: (i) => ({ ...(i.name ? { name: i.name } : {}), ...(i.vmid !== undefined ? { vmid: Number(i.vmid) } : {}) }) },
  pool:          { tool: 'proxmox_pool_status', pick: () => ({}) },
  rehearsal:     { tool: 'proxmox_rehearsal_status', required: ['rehearsal_id'], pick: (i) => ({ rehearsal_id: i.rehearsal_id }) },
  doctor_report: { tool: 'proxmox_doctor_report', required: ['report_id'], pick: (i) => ({ report_id: i.report_id }) }
};
const PROXMOX_READ_VIEW_NAMES = Object.keys(PROXMOX_READ_VIEWS);
// The read tools proxmox_read replaces. They stay DEFINED (CLI, other agents, tests) but are NOT
// granted to atlas.
const PROXMOX_READ_MERGED_TOOLS = ['proxmox_vms', 'proxmox_containers', 'proxmox_cluster_status', 'proxmox_storage', 'proxmox_storage_usage', 'proxmox_templates_list', 'proxmox_node_resources', 'proxmox_vm_resources', 'proxmox_snapshots_list', 'proxmox_backup_status', 'proxmox_vm_resolve', 'proxmox_ha_status', 'proxmox_pool_status', 'proxmox_rehearsal_status', 'proxmox_doctor_report'];

async function proxmoxReadRoute(input, ctx) {
  const view = String(input.view || '').trim().toLowerCase();
  const spec = PROXMOX_READ_VIEWS[view];
  if (!spec) {
    return { success: false, error: 'invalid_view', detail: `view must be one of: ${PROXMOX_READ_VIEW_NAMES.join(', ')}` };
  }
  // DEVFLEET-P19d: view=vm + guest:true + vmid is answered from the QEMU guest agent (no new view or tool).
  if (view === 'vm' && (input.guest === true || input.guest === 'true')) return proxmoxGuestView(input, ctx);
  // DEVFLEET-P16: view=vms + guest:true is guest-agent coverage across the cluster (an option, not a new view).
  if (view === 'vms' && (input.guest === true || input.guest === 'true')) return proxmoxGuestCoverage(input, ctx);
  // DEVFLEET-P15: view=pool + activity:true is the activity book (who holds each pool and lane VM and why).
  if (view === 'pool' && (input.activity === true || input.activity === 'true')) return proxmoxActivityView(input, ctx);
  // HYPERION-NEXT P9: view=backups + per_vm:true answers "is each VM backed up?" (proxmoxBackups.js).
  if (view === 'backups' && (input.per_vm === true || input.per_vm === 'true')) return proxmoxBackupsPerVm(input, ctx);
  if (view === 'storage' && (input.backups === true || input.backups === 'true')) return proxmoxBackupStorageView(input, ctx);
  const has = (k) => input[k] !== undefined && input[k] !== null && input[k] !== '';
  const missing = (spec.required || []).filter((k) => !has(k));
  if (missing.length) {
    return { success: false, error: 'missing_param', view, detail: `view=${view} requires ${missing.join(', ')}` };
  }
  if (spec.anyOf && !spec.anyOf.some(has)) {
    return { success: false, error: 'missing_param', view, detail: `view=${view} requires ${spec.anyOf.join(' or ')}` };
  }
  const toolName = typeof spec.tool === 'function' ? spec.tool(input) : spec.tool;
  const def = TOOL_DEFS[toolName];
  if (!def || typeof def.execute !== 'function') {
    return { success: false, error: 'view_unavailable', view, detail: `${toolName} is not available on this instance` };
  }
  // view=snapshots names each VM from the cluster resources: start that read alongside the per-VM walk, so the
  // view takes the slower of the two, not their sum (live: 28 s + 8 s passed the CLI's 30 s request timeout).
  const resourcesRead = view === 'snapshots' && TOOL_DEFS.proxmox_vm_resources
    ? Promise.resolve().then(() => TOOL_DEFS.proxmox_vm_resources.execute({}, ctx)).catch(() => null)
    : null;
  const result = await def.execute(spec.pick(input), ctx);
  if (view === 'vm') return shapeProxmoxVmResult(result, input, ctx);
  if (view === 'snapshots') return shapeProxmoxSnapshotsResult(result, input, ctx, resourcesRead);
  if (view === 'backups') return shapeProxmoxBackupsResult(result, input);
  if (view === 'vms') return shapeProxmoxVmsResult(result, input);
  return result;
}

// DEVFLEET-P19d: "what is running inside VM X" from the QEMU guest agent, one call, no new tool.
// READ-ONLY guest-agent GETs through the same REST-first / pvesh-read-builtin path as the other
// proxmox reads (readJson). vmid and node are validated before any path is built. The answer is
// shaped only after the reads succeeded: a failure passes through, and an agent that is not running
// or not enabled says exactly that, with no invented fields.
const PVE_NODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const PVE_AGENT_ERR_TEXT = (r) => String((r && (r.error || r.stderr || r.stdout || r.output)) || '');
function pveAgentState(text) {
  if (/no qemu guest agent configured|guest agent (is )?not (enabled|configured)/i.test(text)) return 'not_enabled';
  if (/guest agent is not running|agent is not running|not running|timed? ?out waiting for.*agent|qmp command.*(failed|timeout)/i.test(text)) return 'not_running';
  return null;
}
async function proxmoxGuestView(input, ctx) {
  const vmidNum = Number(input.vmid);
  if (typeof input.vmid === 'boolean' || input.vmid === '' || !Number.isInteger(vmidNum) || vmidNum < 100 || vmidNum > 999999999) {
    return { success: false, error: 'invalid_vmid', view: 'vm', guest: true, detail: 'vmid must be an integer VM id' };
  }
  let node = pveHas(input.node) ? String(input.node) : null;
  if (node !== null && !PVE_NODE_RE.test(node)) {
    return { success: false, error: 'invalid_node', view: 'vm', guest: true, detail: 'node must be a Proxmox node name' };
  }
  if (!node) {
    const def = TOOL_DEFS.proxmox_vm_resources;
    if (!def || typeof def.execute !== 'function') return { success: false, error: 'view_unavailable', view: 'vm', guest: true, detail: 'proxmox_vm_resources is not available on this instance' };
    const r = await def.execute({}, ctx);
    if (!r || r.success !== true) return r || { success: false, error: 'resources_read_failed', view: 'vm', guest: true };
    let rows = r.output;
    if (typeof rows === 'string') { try { rows = JSON.parse(rows); } catch { return { success: false, error: 'resources_unreadable', view: 'vm', guest: true }; } }
    const hit = Array.isArray(rows) ? rows.find((v) => v && Number(v.vmid) === vmidNum && (v.type === undefined || v.type === 'qemu')) : null;
    if (!hit || !hit.node || !PVE_NODE_RE.test(String(hit.node))) return { success: false, error: `VM ${vmidNum} not found` };
    node = String(hit.node);
  }
  const { readJson } = require('./toolExecutors/proxmox.js');
  const opts = { orgId: ctx.orgId };
  const get = (leaf) => {
    const p = `/nodes/${node}/qemu/${vmidNum}/agent/${leaf}`;
    return readJson(callBastion, { host: node, opts, label: `guest agent ${leaf}`, restPath: p, bastionRead: { path: p },
      pvesh: `pvesh get ${p} --output-format json` });
  };
  const leaves = ['get-osinfo', 'get-host-name', 'network-get-interfaces', 'get-fsinfo', 'info'];
  const reads = await Promise.all(leaves.map((l) => get(l).catch((e) => ({ error: { success: false, error: String((e && e.message) || e) } }))));
  const [osR, hostR, netR, fsR, infoR] = reads;
  for (const x of reads) {
    const state = x.error ? pveAgentState(PVE_AGENT_ERR_TEXT(x.error)) : null;
    if (state) return { success: true, view: 'vm', guest: true, vmid: vmidNum, node, agent: state, error: PVE_AGENT_ERR_TEXT(x.error).slice(0, 200) };
  }
  if (reads.every((x) => x.error)) return osR.error;
  const unwrap = (x) => (x && !x.error && x.data && typeof x.data === 'object' && 'result' in x.data ? x.data.result : (x && !x.error ? x.data : undefined));
  const unavailable = [];
  const pick = (x, name) => { const v = unwrap(x); if (v === undefined || v === null) { unavailable.push(name); } return v; };
  const os = pick(osR, 'os'); const host = pick(hostR, 'hostname'); const net = pick(netR, 'ips'); const fs = pick(fsR, 'filesystems'); const info = pick(infoR, 'agent_version');
  const str = (v) => (v === undefined || v === null ? null : String(v).slice(0, 80));
  const out = { success: true, view: 'vm', guest: true, vmid: vmidNum, node, agent: 'running' };
  if (os && typeof os === 'object') out.os = { name: str(os['pretty-name'] || os.name), version: str(os['version-id'] || os.version), kernel: str(os['kernel-release']) };
  if (host && typeof host === 'object') out.hostname = str(host['host-name']);
  if (Array.isArray(net)) {
    out.ips = net.filter((n) => n && typeof n === 'object' && n.name !== 'lo').slice(0, 12).map((n) => {
      const addrs = Array.isArray(n['ip-addresses']) ? n['ip-addresses'] : [];
      const of = (t) => addrs.filter((a) => a && a['ip-address-type'] === t && a['ip-address']).map((a) => String(a['ip-address'])).slice(0, 4);
      return { iface: str(n.name), ipv4: of('ipv4'), ipv6: of('ipv6') };
    });
  }
  if (Array.isArray(fs)) {
    const GB = 1024 ** 3;
    out.filesystems = fs.filter((f) => f && typeof f === 'object' && Number(f['total-bytes']) > 0)
      .map((f) => { const used = Number(f['used-bytes']) || 0; const total = Number(f['total-bytes']);
        return { mount: str(f.mountpoint || f.name), type: str(f.type), used_gb: pveR1(used / GB), total_gb: pveR1(total / GB), used_pct: pveR1((used / total) * 100) }; })
      .sort((a, b) => b.used_pct - a.used_pct).slice(0, 10);
  }
  if (info && typeof info === 'object') out.agent_version = str(info.version);
  if (unavailable.length) out.unavailable = unavailable;
  return out;
}

// DEVFLEET-P16: which running VMs answer on the QEMU guest agent. One read-only GET (agent/info) per
// running, non-template qemu VM, REST-first with the pvesh-read builtin fallback, 8 at a time. Stopped VMs
// are counted, never probed. An error that is not a recognised agent state is 'unknown', never counted as
// covered or missing; if no probe produced an agent state at all, the first error passes through.
const PVE_COVERAGE_ORDER = { not_enabled: 0, not_running: 1, unknown: 2 };
async function proxmoxGuestCoverage(input, ctx) {
  const node = pveHas(input.node) ? String(input.node) : null;
  if (node !== null && !PVE_NODE_RE.test(node)) {
    return { success: false, error: 'invalid_node', view: 'vms', guest: true, detail: 'node must be a Proxmox node name' };
  }
  const def = TOOL_DEFS.proxmox_vm_resources;
  if (!def || typeof def.execute !== 'function') return { success: false, error: 'view_unavailable', view: 'vms', guest: true, detail: 'proxmox_vm_resources is not available on this instance' };
  const r = await def.execute({}, ctx);
  if (!r || r.success !== true) return r || { success: false, error: 'resources_read_failed', view: 'vms', guest: true };
  let rows = r.output;
  if (typeof rows === 'string') { try { rows = JSON.parse(rows); } catch { return { success: false, error: 'resources_unreadable', view: 'vms', guest: true }; } }
  if (!Array.isArray(rows)) return { success: false, error: 'resources_unreadable', view: 'vms', guest: true };
  const vms = rows.filter((v) => v && v.type === 'qemu' && Number(v.template) !== 1 && Number.isInteger(Number(v.vmid))
    && v.node && PVE_NODE_RE.test(String(v.node)) && (node === null || String(v.node) === node));
  const running = vms.filter((v) => v.status === 'running');
  const { readJson } = require('./toolExecutors/proxmox.js');
  const opts = { orgId: ctx.orgId };
  const probe = async (v) => {
    const p = `/nodes/${v.node}/qemu/${Number(v.vmid)}/agent/info`;
    try {
      const x = await readJson(callBastion, { host: String(v.node), opts, label: 'guest agent info', restPath: p, bastionRead: { path: p }, pvesh: `pvesh get ${p} --output-format json` });
      if (!x || x.error) return { state: (x && pveAgentState(PVE_AGENT_ERR_TEXT(x.error))) || 'unknown', err: x && x.error };
      return { state: 'running' };
    } catch (e) {
      const err = { success: false, error: String((e && e.message) || e) };
      return { state: pveAgentState(err.error) || 'unknown', err };
    }
  };
  const results = new Array(running.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, running.length) }, async () => {
    while (next < running.length) { const i = next++; results[i] = await probe(running[i]); }
  }));
  if (results.length && results.every((x) => x.state === 'unknown')) return results[0].err || { success: false, error: 'guest_agent_unreadable', view: 'vms', guest: true };
  const count = (st) => results.filter((x) => x.state === st).length;
  const gapsAll = running.map((v, i) => ({ vmid: Number(v.vmid), name: v.name ? String(v.name).slice(0, 64) : null, node: String(v.node), agent: results[i].state }))
    .filter((g) => g.agent !== 'running')
    .sort((a, b) => PVE_COVERAGE_ORDER[a.agent] - PVE_COVERAGE_ORDER[b.agent] || a.vmid - b.vmid);
  const limit = Math.min(50, Math.max(1, Math.floor(Number(input.limit)) || 25));
  const out = { success: true, view: 'vms', guest: true, ...(node ? { node } : {}), vms: vms.length, stopped: vms.length - running.length, probed: running.length,
    agent_running: count('running'), not_running: count('not_running'), not_enabled: count('not_enabled'), unknown: count('unknown'), gaps: gapsAll.slice(0, limit) };
  if (gapsAll.length > limit) out.gaps_truncated = gapsAll.length - limit;
  return out;
}

// DEVFLEET-P15: the same book as `quox hyperion` (pool store + Proxmox lane tags/description), so the agent
// answers "who holds VM X and why" from data, not from memory. A VM absent from the book is said to be
// absent, never given an invented owner; partial-failure notes from the book pass through.
async function proxmoxActivityView(input, ctx) {
  if (!ctx.orgId) return { success: false, error: 'org_required', view: 'pool', activity: true };
  let book;
  try { book = await require('./proxmoxActivity.js').buildActivity(ctx.orgId, { callBastion }); } catch (e) {
    return { success: false, error: 'activity_unavailable', view: 'pool', activity: true, detail: String((e && e.message) || e).slice(0, 200) };
  }
  const rows = (Array.isArray(book && book.vms) ? book.vms : []).map((v) => {
    const h = v.held_by || {};
    return { vmid: v.vmid, name: v.name || null, node: v.node || null, status: v.status || null, held_by: h.lessee || null, source: h.source || null,
      purpose: h.purpose || null, since: h.since || null, expires: h.expires || null };
  });
  const out = { success: true, view: 'pool', activity: true, vms: rows.length, held: rows.filter((r) => r.held_by).length, generated_at: book.generated_at || null };
  for (const k of ['nodes_source', 'nodes_error', 'pool_error', 'vm_config_errors', 'vms_truncated']) if (book[k] !== undefined) out[k] = book[k];
  if (pveHas(input.vmid)) {
    const id = Number(input.vmid);
    out.rows = rows.filter((r) => r.vmid === id);
    if (!out.rows.length) { out.not_in_book = id; out.note = `VM ${id} is not a pool or HYPERION lane VM, so nobody holds it through HYPERION; look at it with view=vm`; }
  } else out.rows = rows;
  return out;
}

// DEVFLEET-P19b: snapshots, backups and vms return a computed answer instead of the raw dump
// (16.7 KB, 7.2 KB, 28.8 KB measured live 2026-10-17). Same rule as the vm view: shape only after
// the underlying tool succeeded; a failed or unparseable result passes through untouched, and a
// failure is never shaped into empty data.
const pveLimit = (input) => Math.min(25, Math.max(1, Math.floor(Number(input.limit)) || 10));
const pveHas = (v) => v !== undefined && v !== null && v !== '';
const pveR1 = (n) => Math.round(n * 10) / 10;
const pveIso = (sec) => new Date(sec * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

// proxmox_snapshots_list output is, per qemu VM: `=== VM <vmid> ===` then that VM's snapshot JSON
// array ([{name, snaptime, description, parent}, ..., {name:'current'}]) from either the REST path
// or the Bastion pvesh command. The output carries no VM name or node, so they are looked up from
// the cluster resources (best effort: null when that read fails).
async function shapeProxmoxSnapshotsResult(result, input, ctx, resourcesRead = null) {
  if (!result || result.success !== true || typeof result.output !== 'string') return result;
  const parts = result.output.split(/^=== VM (\d+) ===\s*$/m);
  if (parts.length < 3) return result;
  const perVm = new Map();
  let unread = 0;
  for (let i = 1; i < parts.length; i += 2) {
    const vmid = Number(parts[i]);
    const body = (parts[i + 1] || '').trim();
    let arr;
    try { arr = JSON.parse(body); } catch { arr = null; }
    if (!Array.isArray(arr)) { unread += 1; continue; }
    const snaps = arr.filter((x) => x && typeof x === 'object' && x.name !== 'current').map((x) => ({ name: String(x.name), snaptime: Number(x.snaptime) || 0 }));
    perVm.set(vmid, (perVm.get(vmid) || []).concat(snaps));
  }
  if (perVm.size === 0 && unread > 0) return result;
  const meta = new Map();
  try {
    const def = TOOL_DEFS.proxmox_vm_resources;
    const r = resourcesRead ? await resourcesRead : (def && await def.execute({}, ctx));
    let rows = r && r.success === true ? r.output : null;
    if (typeof rows === 'string') rows = JSON.parse(rows);
    if (Array.isArray(rows)) for (const v of rows) if (v && v.vmid !== undefined) meta.set(Number(v.vmid), { name: v.name || null, node: v.node || null });
  } catch { /* names are an extra; the counts do not depend on them */ }
  const now = Date.now() / 1000;
  const age = (t) => (t ? pveR1(Math.max(0, now - t) / 86400) : null);
  const info = (vmid) => meta.get(vmid) || { name: null, node: null };
  const limit = pveLimit(input);
  const out = { success: true, view: 'snapshots' };
  if (pveHas(input.vmid)) {
    const vmid = Number(input.vmid);
    const list = (perVm.get(vmid) || []).slice().sort((a, b) => b.snaptime - a.snaptime);
    Object.assign(out, { vmid, name: info(vmid).name, node: info(vmid).node, count: list.length,
      snapshots: list.map((x) => ({ snapshot: x.name, age_days: age(x.snaptime) })) });
  } else {
    const withSnaps = [...perVm.entries()].filter(([, l]) => l.length > 0);
    const all = [];
    for (const [vmid, l] of withSnaps) for (const x of l) all.push({ vmid, ...info(vmid), snapshot: x.name, age_days: age(x.snaptime) });
    all.sort((a, b) => (b.age_days || 0) - (a.age_days || 0));
    const byVm = withSnaps.map(([vmid, l]) => ({ vmid, name: info(vmid).name, count: l.length, newest_age_days: age(Math.max(...l.map((x) => x.snaptime))) }))
      .sort((a, b) => b.count - a.count || a.vmid - b.vmid);
    Object.assign(out, { vms_with_snapshots: withSnaps.length, total_snapshots: all.length,
      oldest: all.slice(0, limit), by_vm: byVm.slice(0, 25) });
    if (byVm.length > 25) out.by_vm_more = byVm.length - 25;
  }
  if (unread) out.vms_unread = unread;
  return out;
}

// proxmox_backup_status output: vzdump tasks JSON ([{upid,node,starttime,endtime,id,status,...}])
// on REST; on Bastion the cluster backup jobs JSON, a `---TASKS---` line, then that tasks JSON.
// The tool ignores vmid and days, so they are applied here: vmid matches the task id, timeframe
// bounds failed and recent (default 7d). last_24h is always the trailing 24 hours.
async function shapeProxmoxBackupsResult(result, input) {
  if (!result || result.success !== true || typeof result.output !== 'string') return result;
  const marker = result.output.indexOf('---TASKS---');
  const raw = marker >= 0 ? result.output.slice(marker + '---TASKS---'.length) : result.output;
  let tasks;
  try { tasks = JSON.parse(raw.trim()); } catch { return result; }
  if (!Array.isArray(tasks)) return result;
  let days = 7;
  if (pveHas(input.timeframe)) {
    const m = /^(\d+(?:\.\d+)?)\s*([dhw]?)$/i.exec(String(input.timeframe).trim());
    if (m) { const n = Number(m[1]); const u = m[2].toLowerCase(); days = u === 'h' ? n / 24 : u === 'w' ? n * 7 : n; }
  }
  const now = Date.now() / 1000;
  let rows = tasks.filter((t) => t && typeof t === 'object' && Number(t.starttime) > 0);
  if (pveHas(input.vmid)) rows = rows.filter((t) => String(t.id) === String(Number(input.vmid)));
  const state = (t) => {
    if (!t.endtime && !t.status) return 'running';
    const st = String(t.status || '');
    return st === 'OK' || /^WARNINGS/i.test(st) ? 'ok' : 'failed';
  };
  const last = rows.filter((t) => now - Number(t.starttime) <= 86400);
  const inWindow = rows.filter((t) => now - Number(t.starttime) <= days * 86400).sort((a, b) => Number(b.starttime) - Number(a.starttime));
  const count = (s) => last.filter((t) => state(t) === s).length;
  const limit = pveLimit(input);
  const failedAll = inWindow.filter((t) => state(t) === 'failed');
  const short = (u) => String(u || '').split(':').slice(2, 5).join(':');
  const out = {
    success: true, view: 'backups', timeframe_days: days,
    last_24h: { ok: count('ok'), failed: count('failed'), running: count('running') },
    failed: failedAll.slice(0, 25).map((t) => ({ ...(pveHas(t.id) ? { vmid: Number(t.id) } : {}), node: t.node, starttime: pveIso(Number(t.starttime)), status: String(t.status || '').slice(0, 80), upid: short(t.upid) })),
    recent: inWindow.slice(0, limit).map((t) => ({ node: t.node, ...(pveHas(t.id) ? { vmid: Number(t.id) } : {}), status: state(t) === 'running' ? 'running' : String(t.status || ''), start: pveIso(Number(t.starttime)), end: t.endtime ? pveIso(Number(t.endtime)) : null, duration_s: t.endtime ? Number(t.endtime) - Number(t.starttime) : null }))
  };
  if (failedAll.length > 25) out.failed_more = failedAll.length - 25;
  return out;
}

// HYPERION-NEXT P9: "is each VM backed up?" One inventory read, then the existing proxmox_backup_status
// read once per node that hosts a guest (vzdump tasks run on the guest's node), asking for more history
// than the default 20. The aggregation is pure (proxmoxBackups.js). A node whose read fails or does not
// parse is passed as a gap, never as an empty history; if no node answers, the failure is returned.
// 200 is the REST guard's ceiling (proxmoxApi.js tasks limit 1..200); 500 was refused on every node live 2026-11-18.
const PVE_BACKUP_TASK_LIMIT = 200;
async function proxmoxBackupsPerVm(input, ctx) {
  const { parseBackupTasks, aggregateBackups, DEFAULT_STALE_DAYS } = require('./proxmoxBackups.js');
  let staleDays = DEFAULT_STALE_DAYS;
  if (pveHas(input.stale_days)) {
    staleDays = Number(input.stale_days);
    if (!Number.isFinite(staleDays) || staleDays <= 0 || staleDays > 365) {
      return { success: false, error: 'invalid_stale_days', view: 'backups', per_vm: true, detail: 'stale_days must be a number of days, 1 to 365' };
    }
  }
  const inv = TOOL_DEFS.proxmox_vm_resources;
  const bs = TOOL_DEFS.proxmox_backup_status;
  if (!inv || typeof inv.execute !== 'function' || !bs || typeof bs.execute !== 'function') {
    return { success: false, error: 'view_unavailable', view: 'backups', per_vm: true, detail: 'proxmox_vm_resources or proxmox_backup_status is not available on this instance' };
  }
  const r = await inv.execute({}, ctx);
  if (!r || r.success !== true) return r || { success: false, error: 'resources_read_failed', view: 'backups', per_vm: true };
  let rows = r.output;
  if (typeof rows === 'string') { try { rows = JSON.parse(rows); } catch { return { success: false, error: 'resources_unreadable', view: 'backups', per_vm: true }; } }
  if (!Array.isArray(rows)) return { success: false, error: 'resources_unreadable', view: 'backups', per_vm: true };
  const guests = rows.filter((v) => v && (v.type === 'qemu' || v.type === 'lxc') && Number(v.template) !== 1);
  const nodes = [...new Set(guests.map((v) => String(v.node || '')).filter((n) => PVE_NODE_RE.test(n)))].sort();
  const nodeReads = await Promise.all(nodes.map(async (node) => {
    let res;
    try { res = await bs.execute({ node, limit: PVE_BACKUP_TASK_LIMIT }, ctx); } catch (e) { return { node, ok: false, error: String((e && e.message) || e) }; }
    if (!res || res.success !== true) return { node, ok: false, error: String((res && (res.error || res.stderr)) || 'no answer'), raw: res };
    const parsed = parseBackupTasks(res.output);
    if (!parsed) return { node, ok: false, error: 'the task list did not parse (not a vzdump task array)' };
    return { node, ok: true, tasks: parsed.tasks, limit: PVE_BACKUP_TASK_LIMIT };
  }));
  // The per-VM truth is the backup volumes on storage (scheduled jobs log one task that names no VM);
  // task history then only drives the "last run failed" flag. No storage list: task history alone, said so.
  const storageRead = await readBackupStorages(ctx);
  const storageReads = storageRead.ok ? storageRead.storages : null;
  if (!storageReads && nodeReads.length && nodeReads.every((n) => !n.ok)) {
    const first = nodeReads[0];
    return { success: false, error: first.error, view: 'backups', per_vm: true, detail: `could not read any node: ${nodeReads.map((n) => n.node).join(', ')}` };
  }
  const report = aggregateBackups({ vms: guests, nodeReads: nodeReads.map(({ raw, ...n }) => n), storageReads, staleDays }); // eslint-disable-line no-unused-vars
  if (!storageReads) report.gaps.unshift(`could not read the storage list (${storageRead.error}); last good backups come from task history only`);
  return report;
}

// proxmox_storage (the governed storage read) -> proxmoxBackupVolumes over the storages that hold backups.
async function readBackupStorages(ctx) {
  const def = TOOL_DEFS.proxmox_storage;
  if (!def || typeof def.execute !== 'function') return { ok: false, error: 'proxmox_storage is not available on this instance' };
  let r;
  try { r = await def.execute({}, ctx); } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 200) }; }
  if (!r || r.success !== true || !Array.isArray(r.storages)) return { ok: false, error: String((r && r.error) || 'no storage list').slice(0, 200) };
  const vols = await require('./toolExecutors/proxmox.js').proxmoxBackupVolumes(callBastion, { storages: r.storages }, { orgId: ctx.orgId });
  return { ok: true, storages: vols.storages };
}

// HYPERION-NEXT P9: view=storage + backups:true, the storages that hold backups: usage, near-full (85%),
// how many backup volumes and VMs each holds, and the ones that could not be read.
async function proxmoxBackupStorageView(input, ctx) {
  const sr = await readBackupStorages(ctx);
  if (!sr.ok) return { success: false, error: sr.error, view: 'storage', backups: true };
  const { aggregateBackups } = require('./proxmoxBackups.js');
  const agg = aggregateBackups({ vms: [], nodeReads: [], storageReads: sr.storages });
  return { success: true, view: 'storage', backups: true, storages: agg.storages, gaps: agg.gaps.filter((g) => /storage/.test(g)) };
}

// proxmox_vms returns every VM with ten fields each (28.8 KB for 104). Still the full list, as
// row objects under `vms` (the CLI's listVms reads that key), but compacted to the fields asked for.
async function shapeProxmoxVmsResult(result, input) {
  if (!result || result.success !== true || !Array.isArray(result.vms)) return result;
  const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);
  const GB = 1024 ** 3;
  let vms = result.vms.filter((v) => v && typeof v === 'object');
  if (input.node) vms = vms.filter((v) => v.node === input.node);
  return {
    success: true, view: 'vms',
    total: vms.length,
    running: vms.filter((v) => v.status === 'running').length,
    stopped: vms.filter((v) => v.status === 'stopped').length,
    vms: vms.map((v) => ({ vmid: v.vmid, name: v.name, node: v.node, status: v.status, type: v.type || 'qemu', vcpus: v.maxcpu === undefined ? null : v.maxcpu, mem_max_gb: pveR1(num(v.maxmem) / GB), disk_max_gb: pveR1(num(v.maxdisk) / GB), uptime_h: pveR1(num(v.uptime) / 3600), ...(Array.isArray(v.tags) && v.tags.length ? { tags: v.tags } : {}) }))
  };
}

// DEVFLEET-P15: proxmox_vm_resources returns the raw /cluster/resources vm dump (all VMs, vmid
// ignored). Shape it here, after success only: a failed or unparseable result passes through as is.
// QUOXON 2026-10-17 (owner live turn, proven on the guest itself): Proxmox has NO in-use memory
// figure for a Linux guest. Without a balloon, /cluster/resources `mem` is the QEMU process size;
// with a balloon it is total minus the guest's MemFree. Both count the guest's page cache: a dev VM
// read 188.5 of 195.3 GB (96.5%) while its own /proc/meminfo said MemAvailable 154 GiB. So a row
// never carries a "used" figure: the field name says what it is (mem_incl_cache_gb / _pct), and
// top_mem is a footprint ranking, never a pressure ranking.
const PVE_VM_NOTE = "cpu is the share of the VM's own vCPUs (0-100%). Memory: Proxmox has no in-use figure for a guest. "
  + 'mem_incl_cache is the host-side / balloon figure and includes the guest page cache, so a VM near 100% is normally just caching. '
  + 'top_mem ranks footprint, NOT memory pressure: never call a VM memory-hot, full or at risk from it; say pressure is unknown and check inside the guest (free -g, MemAvailable).';

function shapeProxmoxVmResult(result, input) {
  if (!result || result.success !== true) return result;
  let rows = result.output;
  if (typeof rows === 'string') {
    try { rows = JSON.parse(rows); } catch { return result; }
  }
  if (!Array.isArray(rows)) return result;
  const r1 = (n) => Math.round(n * 10) / 10;
  const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);
  const GB = 1024 ** 3;
  const shape = (v) => {
    const mem = num(v.mem);
    const max = num(v.maxmem);
    return {
      vmid: v.vmid, name: v.name, node: v.node, type: v.type,
      cpu_pct: r1(num(v.cpu) * 100), vcpus: v.maxcpu,
      mem_incl_cache_gb: r1(mem / GB), mem_max_gb: r1(max / GB),
      mem_incl_cache_pct: max > 0 ? r1((mem / max) * 100) : 0,
      uptime_h: r1(num(v.uptime) / 3600)
    };
  };
  const guests = rows.filter((v) => v && typeof v === 'object' && (v.type === undefined || v.type === 'qemu' || v.type === 'lxc'));
  if (input.vmid !== undefined && input.vmid !== null && input.vmid !== '') {
    const hit = guests.find((v) => Number(v.vmid) === Number(input.vmid));
    return hit ? { success: true, view: 'vm', vm: shape(hit), note: PVE_VM_NOTE } : { success: false, error: `VM ${input.vmid} not found` };
  }
  let running = guests.filter((v) => v.status === 'running' && !Number(v.template));
  if (input.node) running = running.filter((v) => v.node === input.node);
  const limit = Math.min(25, Math.max(1, Math.floor(Number(input.limit)) || 10));
  const top = (key) => [...running].sort((a, b) => num(key(b)) - num(key(a))).slice(0, limit).map(shape);
  return {
    success: true, view: 'vm', running: running.length, total: guests.length,
    top_cpu: top((v) => v.cpu),
    top_mem: top((v) => v.mem),
    top_mem_is: 'memory incl. guest page cache, not pressure',
    memory_pressure: 'unknown from Proxmox; check inside the guest',
    note: PVE_VM_NOTE
  };
}

// #970: the kinds of row in the QuoxSEO change log (quoxseo_changes type filter).
const QUOXSEO_CHANGE_TYPES = ['url_added', 'url_removed', 'field_changed'];

// deploy_template's built-in templates (a fresh copy per call: x-scheduled-post mutates its trigger).
// Module-level so tests can check every node type is one the engine runs (quox#1190).
function deployTemplates() {
  return {
    'health-check-report': {
      name: 'Health Check Report',
      description: 'Periodic health checks across fleet with consolidated report',
      nodes: [
        { id: 'trigger', type: 'trigger:schedule', config: { expression: '0 */6 * * *', label: 'Every 6 hours' } },
        { id: 'check', type: 'call', config: { url: 'http://127.0.0.1:9848/fleet/status', method: 'GET' } },
        { id: 'transform', type: 'data:transform', config: { expression: '({ hosts: input.hosts, summary: `${input.hosts?.length || 0} hosts checked`, timestamp: new Date().toISOString() })' } },
        { id: 'log', type: 'util:log', config: { level: 'info', message: 'Health check completed' } },
      ],
      edges: [
        { source: 'trigger', target: 'check' },
        { source: 'check', target: 'transform' },
        { source: 'transform', target: 'log' },
      ]
    },
    'approval-pipeline': {
      name: 'Approval Pipeline',
      description: 'Human-in-the-loop approval gate for sensitive operations',
      nodes: [
        { id: 'trigger', type: 'trigger:webhook', config: { path: '/approval-request', method: 'POST' } },
        { id: 'validate', type: 'data:transform', config: { expression: '({ ...input, validated: true, requestedAt: new Date().toISOString() })' } },
        { id: 'gate', type: 'approval:gate', config: { approvers: ['admin'], timeoutMs: 86400000, title: 'Operation Approval Required' } },
        { id: 'execute', type: 'util:log', config: { level: 'info', message: 'Approved operation executing' } },
      ],
      edges: [
        { source: 'trigger', target: 'validate' },
        { source: 'validate', target: 'gate' },
        { source: 'gate', target: 'execute' },
      ]
    },
    'notification-chain': {
      name: 'Notification Chain',
      description: 'Classifies ops.alert.* events by severity into the run log (logging only: it sends no notification)',
      nodes: [
        { id: 'trigger', type: 'trigger:event', config: { pattern: 'ops.alert.*' } },
        { id: 'classify', type: 'flow:switch', config: { expression: 'input.severity || "info"', cases: { critical: 'escalate', warning: 'notify', info: 'log-only' } } },
        { id: 'escalate', type: 'util:log', config: { level: 'error', message: 'CRITICAL alert logged (logging only: nobody was paged)' } },
        { id: 'notify', type: 'util:log', config: { level: 'warn', message: 'Warning alert logged (logging only: no notification was sent)' } },
        { id: 'log-only', type: 'util:log', config: { level: 'info', message: 'Info alert logged' } },
      ],
      edges: [
        { source: 'trigger', target: 'classify' },
        { source: 'classify', target: 'escalate', sourceHandle: 'critical' },
        { source: 'classify', target: 'notify', sourceHandle: 'warning' },
        { source: 'classify', target: 'log-only', sourceHandle: 'info' },
      ]
    },
    'data-sync': {
      name: 'Data Sync',
      description: 'Scheduled data synchronization between services',
      nodes: [
        { id: 'trigger', type: 'trigger:schedule', config: { expression: '0 2 * * *', label: 'Daily at 2 AM' } },
        { id: 'fetch', type: 'call', config: { url: 'http://localhost:3103/api/memory', method: 'GET' } },
        { id: 'transform', type: 'data:transform', config: { expression: '({ records: Array.isArray(input) ? input.length : 0, syncedAt: new Date().toISOString() })' } },
        { id: 'log', type: 'util:log', config: { level: 'info', message: 'Data sync completed' } },
      ],
      edges: [
        { source: 'trigger', target: 'fetch' },
        { source: 'fetch', target: 'transform' },
        { source: 'transform', target: 'log' },
      ]
    },
    // X-PLUGIN P5 — "scheduled" here means scheduled-DRAFTING, not
    // scheduled-publishing. The trigger fires x_post on a cron, but
    // x_post ALWAYS files a fresh HITL Inbox owner-approval card (see
    // lib/xTools.js's withApprovalGate) — the human still taps Approve
    // before anything reaches X. There is no unattended-publish mode;
    // that gate cannot be bypassed by this or any other template.
    'x-scheduled-post': {
      name: 'X Scheduled Post (Drafting)',
      description: 'Cron-triggered drafting of an X (Twitter) post. "Scheduled" means scheduled-DRAFTING ONLY: the trigger files a fresh owner approval card (HITL Inbox) on each run via x_post, and the post is only published once a human taps Approve — there is no unattended-publish mode.',
      nodes: [
        { id: 'trigger', type: 'trigger:schedule', config: { expression: '0 9 * * 1', label: 'Weekly scheduled draft' } },
        {
          id: 'draft',
          type: 'assistant:invoke',
          config: {
            assistant_id: 'xtwitter',
            prompt: 'Draft an X (Twitter) post via the x_post tool with exactly this text: "${vars.postText}". Do not attempt to bypass the approval gate — x_post always files an owner approval card, and that is by design; your job here is only to file the draft.',
            timeout_ms: 60000,
          },
        },
      ],
      edges: [
        { source: 'trigger', target: 'draft' },
      ]
    }
  };
}

// Evidence fields the CLI (`quox run get`) shows for a run. An absent field is
// returned as the explicit string 'unknown' (never omitted) so the model cannot
// infer zero evidence / no trigger from silence.
// QUOXON (SEER automation journey, wf-1793854076021-p8cz2q): a run "completed" while its notification said
// "HTTP status {{c1.output.status}}", and chat reported success because the tool only returned the final output.
// Read what each delivering step actually sent (its own envelopes) and flag any marker left unresolved.
const DELIVERY_INTENTS = { 'ops.notification.delivered': 'notification', 'ops.human_task.requested': 'human_task' };
const UNRESOLVED_MARKER_RE = /\{\{[^{}]*\}\}|\$\{[^}]*\}/g;
/** [{nodeId,nodeName,kind,title,message}] (engine shape) -> { delivered, delivery_ok, warning? } */
function summariseDelivered(list) {
  const delivered = (Array.isArray(list) ? list : []).map((d) => ({ node_id: d.nodeId, node_name: d.nodeName, kind: d.kind, title: d.title, message: d.message }));
  const markers = [];
  for (const d of delivered) for (const t of [d.title, d.message]) if (typeof t === 'string') markers.push(...(t.match(UNRESOLVED_MARKER_RE) || []));
  const out = { delivered, delivery_ok: markers.length === 0 };
  if (markers.length) {
    out.warning = `The run delivered text with a placeholder that did not resolve: ${[...new Set(markers)].join(', ')}. ` +
      'Do not tell the user it worked. Fix the reference (an earlier step is ${nodes.<nodeId>.output.<field>}, the previous step is ${input.<field>}) with update_workflow and run it again.';
  }
  return out;
}
/** Read a run's delivering steps from its own envelopes (get_execution). */
async function runDeliveredFields(executionId, headers) {
  if (!executionId) return {};
  try {
    const res = await fetch(`${QUOXFLOW_URL}/api/executions/${encodeURIComponent(executionId)}/envelopes`, { method: 'GET', headers });
    if (!res.ok) return { delivered: 'unknown', delivered_unknown_reason: `QuoxFlow returned ${res.status} for the run's envelopes; what was delivered is not known (unknown is not "nothing")` };
    const body = await res.json();
    const envs = (body && body.data && body.data.envelopes) || body.envelopes || [];
    const list = [];
    for (const e of Array.isArray(envs) ? envs : []) {
      const kind = e && DELIVERY_INTENTS[e.intent];
      if (kind) list.push({ ...(e.payload || {}), kind });
    }
    return summariseDelivered(list);
  } catch (err) {
    return { delivered: 'unknown', delivered_unknown_reason: `Could not read the run's envelopes: ${err.message}` };
  }
}
function executionEvidenceFields(exec) {
  const src = { envelope_count: exec.envelopeCount, node_count: exec.nodeCount, triggered_by: exec.triggeredBy };
  const out = {};
  const unknown = [];
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined || v === null) { out[k] = 'unknown'; unknown.push(k); } else out[k] = v;
  }
  if (unknown.length) {
    out.unknown_fields = unknown;
    out.unknown_reason = 'not returned by the QuoxFlow execution record for this run (not recorded); unknown is not zero';
  }
  return out;
}

// quoxseo_verify: a per-org memo (a repeat within one turn reuses the verify) and a one-call summary.
const QUOXSEO_VERIFY_TTL_MS = 60000;
const _quoxseoVerifyCache = new Map(); // orgId -> { at, result }; successful verifies only
function _resetQuoxseoVerifyCache() { _quoxseoVerifyCache.clear(); }
function summariseQuoxseoVerify(data) {
  const crawls = Array.isArray(data && data.crawls) ? data.crawls : [];
  const failed = { statement_hash: [], content_hash: [], root_hash: [] };
  let failedCount = 0;
  let latest = null;
  for (const c of crawls) {
    if (!c || typeof c !== 'object') continue;
    let bad = false;
    for (const k of ['statement_hash', 'content_hash', 'root_hash']) {
      if (c[`${k}_ok`] === false) { failed[k].push(c.crawl_id); bad = true; }
    }
    if (bad) failedCount += 1;
    if (!latest || Number(c.ward_seq) > Number(latest.ward_seq)) latest = c;
  }
  const ok = (c) => c.statement_hash_ok !== false && c.content_hash_ok !== false && c.root_hash_ok !== false;
  return {
    verdict: (data && data.chain_status) || (failedCount ? 'BROKEN' : 'UNKNOWN'),
    crawls_checked: crawls.length,
    failed_count: failedCount,
    failed_crawl_ids: failed,
    latest_crawl: latest ? { crawl_id: latest.crawl_id, ward_seq: latest.ward_seq, ok: ok(latest) } : null,
  };
}

/**
 * VULCAN FND_01M7EBKGGYABCE0T6SWBGS5XJN: is this bearer the collector's per-turn tools token
 * (lib/turnToken.js, aud quox:tools-execute)? Decodes the payload only, never verifies: the answer
 * only picks a route, it authenticates nothing (same read as lib/turnBearerStore.js isHoldableBearer).
 */
function isTurnToolsToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return false;
  let claims;
  try { claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return false; }
  if (!claims || typeof claims !== 'object') return false;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  return aud.includes(require('./turnToken.js').TURN_TOKEN_AUDIENCE);
}

const TOOL_DEFS = {
  // BLAST-RADIUS-P2: read-only, no dots in the tool id (storage rule — see
  // llm-tool-name-vs-storage-id). Lets an agent self-check its own governed
  // blast radius (or another agent's) before acting, via the exact same
  // resolver + witnessed envelope the GET route and the approval gate use.
  reach_agent: {
    name: 'reach_agent',
    description: 'Compute the governed blast radius (reach) of an agent before acting: tools, vault credentials, fleet hosts, egress origins, and delegation it may reach. Defaults to the calling agent itself. Not for whether you may attach as (take on) an agent or whether someone already holds it: that is quox_cli `agent attach-status <agent>`.',
    input_schema: {
      type: 'object',
      properties: {
        agent_id: {
          type: 'string',
          description: 'Agent to check reach for. Omit to check the calling agent itself.',
        },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      const orgId = ctx?.orgId;
      if (!orgId) {
        return { success: false, error: 'org_context_required', message: 'reach_agent needs an org context (org-scoped session) to resolve reach.' };
      }
      const targetAgentId = (input && input.agent_id) || ctx?.agentId;
      if (!targetAgentId) {
        return { success: false, error: 'agent_id_required', message: 'No agent_id given and no calling-agent context available to default to.' };
      }
      try {
        // Z2H-R5 A: an agent_id the model made up ("HostStatusChecker") used to resolve to an
        // empty reach and render as success. An explicit id must name a real agent.
        if (input && input.agent_id) {
          const known = await checkReachAgentExists(String(input.agent_id), orgId);
          if (known && known.exists === false) {
            return { success: false, error: `unknown_agent: No agent named "${input.agent_id}" exists in this org. Real agents: ${known.ids.slice(0, 40).join(', ')}${known.ids.length > 40 ? ', ...' : ''}. reach_agent only checks an agent's own blast radius; to see which hosts are online use fleet_status.` };
          }
        }
        const { resolveStaticReach } = getReachRuntime();
        const result = await resolveStaticReach(targetAgentId, orgId);
        auditReachEvaluation({
          trigger: 'agent_tool',
          orgId,
          agentId: targetAgentId,
          corr: ctx?.corr || ctx?.correlationId || ctx?.conversationId,
          result,
        });
        return { success: true, result };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  ssh_exec: {
    name: 'ssh_exec',
    // QUOXTRUST C2/WP2: reaches outside the box — durable intent gated at the choke.
    externalEffect: true,
    // QUOXTRUST T5/T9 (FND_01M3SF9C, 2026-09-30): ssh_exec is a SECOND, older doorway to the
    // identical bastion arbitrary-shell capability as remote_ssh, and shipped ungated (the
    // external-mutation class sweep found it after remote_ssh/db_query were gated). Now gated
    // exactly like remote_ssh: a provably read-only command (the shared injection-proof fleet-read
    // allowlist) runs direct; anything else is held for human approval binding the exact host +
    // command. gatedInExecute defers the dispatch stamp to the real effect boundary.
    gatedInExecute: true,
    description: 'Execute a shell command on a remote host via SSH bastion. Use for any command not covered by specialized tools. Commands run as the control user. Read-only probes run without approval only as ONE allowlisted command per call (e.g. `uname -r`, `cat /etc/os-release`, `quoxagent --version`). Never chain them with ; && || or pipes: chained commands need human approval. Make separate parallel calls instead.',
    input_schema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'Target hostname (e.g. docker01, hyp-01, gw-01, kuma01). Use the short hostname, not FQDN. Give EITHER host OR hosts, never both.'
        },
        hosts: {
          type: 'array',
          items: { type: 'string' },
          description: 'Run the SAME command on a list of hosts (1-25 short hostnames) under ONE approval. Give EITHER host OR hosts, never both. The list is sorted and deduplicated; the approval binds exactly that list.'
        },
        command: {
          type: 'string',
          description: 'Shell command to execute. Keep commands read-only unless explicitly asked to make changes.'
        },
        rehearsal_id: {
          type: 'string',
          description: 'Optional: the rehearsal_id from proxmox_rehearse for this exact change; the approval card then shows the rehearsal verdict.'
        },
        timeout_seconds: {
          type: 'integer',
          minimum: 1,
          maximum: 900,
          description: 'Optional: how long the command may run, in seconds (default 60, at most 900; more is cut to 900). Set it for a long or chained change (several qm set steps, a package upgrade) so it is not cut off part way. If it is still cut off, the result has timed_out true and the output so far shows which steps ran.'
        }
      },
      required: ['command']
    },
    execute: async (input, ctx = {}) => {
      // quox#789: the approval's grant target is derived from input.host. A
      // hostless call (e.g. `quox fleet exec --host` sent as body.host_id) used
      // to be held for a human, approved, then refused at resume with
      // targets [null] and a High incident. Refuse BEFORE any approval exists.
      // quoxbastion#40: an optional requested timeout, validated BEFORE any approval exists and clamped to
      // the 15 min cap so the approval binds the value that will really be sent to Bastion.
      let _timeoutS = null;
      if (input && input.timeout_seconds !== undefined && input.timeout_seconds !== null) {
        _timeoutS = requestedExecTimeoutSeconds(input.timeout_seconds);
        if (_timeoutS === null) {
          return { success: false, status: 400, _inputInvalid: true, error: `ssh_exec timeout_seconds must be a whole number of seconds, at least 1 (more than ${BASTION_EXEC_MAX_TIMEOUT_S} is cut to ${BASTION_EXEC_MAX_TIMEOUT_S})` };
        }
      }
      const _hasHosts = input && input.hosts !== undefined && input.hosts !== null;
      if (_hasHosts && input.host !== undefined && input.host !== null && input.host !== '') {
        return { success: false, status: 400, _inputInvalid: true, error: 'ssh_exec takes EITHER host OR hosts, not both' };
      }
      let _multi = null;
      let _hostNames = null;
      if (_hasHosts) {
        const n = normaliseSshExecHosts(input.hosts);
        if (n.error) return { success: false, status: 400, _inputInvalid: true, error: n.error };
        if (input._approvalId) {
          // RESUME: hosts are the approved resolved host_ids, host_names the approved name -> id map.
          // Re-resolve every name fresh; any drift or inconsistency runs nothing.
          const hn = input.host_names;
          if (!hn || typeof hn !== 'object' || Array.isArray(hn) || Object.keys(hn).length === 0) {
            return { success: false, error: 'ssh_exec resume refused: approved host_names mapping is missing' };
          }
          for (const [name, id] of Object.entries(hn)) {
            if (!SSH_EXEC_HOST_RE.test(name) || typeof id !== 'string') return { success: false, error: `ssh_exec resume refused: bad host_names entry ${JSON.stringify(name.slice(0, 40))}` };
            const now = await resolveHostId(name, { fresh: true });
            if (now !== id) return { success: false, error: `ssh_exec resume refused: host ${name} now resolves to ${now}, but ${id} was approved; nothing was run` };
          }
          const ids = [...new Set(Object.values(hn))].sort();
          if (JSON.stringify(ids) !== JSON.stringify(n.hosts)) return { success: false, error: 'ssh_exec resume refused: hosts do not match the approved host_names mapping; nothing was run' };
          _multi = n.hosts;
          _hostNames = hn;
        } else {
          // PROPOSAL: resolve names to bastion host_ids NOW so the card, fingerprint, grant and Bastion all see the ids.
          const map = {};
          for (const name of n.hosts) map[name] = await resolveHostId(name, { fresh: true });
          _multi = [...new Set(Object.values(map))].sort();
          _hostNames = map;
        }
      } else if (typeof input?.host !== 'string' || !input.host.trim()) {
        return {
          success: false,
          status: 400,
          _inputInvalid: true,
          error: 'ssh_exec needs input.host; pass --host or put host in --input',
        };
      }
      if (!(BASTION_URL && BASTION_TOKEN)) {
        return { success: false, error: BASTION_UNAVAILABLE_MESSAGE };
      }
      // QUOXHAT MISSION D2 (2026-10-02): ssh_exec must mint the HITL approval grant
      // on resume, exactly like proxmox_vm_action / docker_fleet_container_action.
      // It was the ONE gated bastion tool still calling the grant-less callBastion
      // directly, so after a human approved (incl. via voice), the resumed ssh_exec
      // hit a mode:risky bastion with no X-Bastion-Approval-Grant and 403'd — the
      // approver heard "approved, underway" while nothing ran. The grant-aware wrapper
      // mints ONLY when ctx.hitlApprovedItemId is set (the approved-resume path) and
      // fails closed on a mint failure; read-only direct calls mint nothing (grant=null),
      // unchanged. Surfaced by a live owner phone-approval of a delegated restart.
      const { _internal: _bse } = require('./bastionSshExecutor.js');
      const _grantAwareCall = makeGrantAwareCallBastion(ctx, callBastion, _bse.mintGrantForCtx);
      // Multi-host: the closure runs the CANONICAL list computed above (never raw input), one grant, one call.
      const _grantAwareMulti = makeGrantAwareCallBastionMulti(ctx, callBastionMulti, _bse.mintGrantForCtx);
      const _execOpts = _timeoutS === null ? undefined : { timeoutSeconds: _timeoutS };
      const _runExec = _multi
        ? async () => await _grantAwareMulti(_multi, input.command, _execOpts)
        : async () => await _grantAwareCall(input.host, input.command, _execOpts);
      // Provably read-only command (injection-proof allowlist) runs direct; a read IS a
      // dispatch so we stamp it ourselves. Anything else is held for approval; on the gated
      // path withApprovalGate stamps dispatch. ssh_exec is in AGENT_ALWAYS_PROPOSE_TOOLS so the
      // gate holds unconditionally, no GOV-4 store policy required (approvalGate.js:344).
      const _isReadCmd = _getFleetReadClassifier();
      if (_isReadCmd(input.command)) {
        if (typeof ctx._markDispatched === 'function') ctx._markDispatched();
        return await _runExec();
      }
      // Fleet standing grant (owner decision 2026-10-13): an org admin pre-approved this
      // exact host + anchored command shape + VMID range until an expiry. Org comes from the
      // trusted ctx only, never input. A resume (_approvalId) never takes this path. The
      // bastion grant is minted against the standing grant (auth re-validates it by keyed
      // callback) and fails CLOSED. Every use is an `approved` tool_approvals row + an AEE
      // envelope, so it is visible in approvals history. No grant -> the HITL gate below.
      // A multi-host call is covered ONLY if EVERY host is covered by the SAME standing grant. A standing grant
      // is bound to exactly one host (auth refuses a multi-target mint), so only a one-host list can qualify.
      if (!input._approvalId && ctx.orgId && (!_multi || _multi.length === 1)) {
        const _sgHost = _multi ? _multi[0] : input.host;
        let _sg = null;
        try {
          _sg = require('./fleetStandingGrants.js').coversCall({ orgId: ctx.orgId, tool: 'ssh_exec', host: _sgHost, command: input.command });
        } catch (e) { console.warn('[ApprovalGate] fleet standing grant lookup failed (falling back to HITL):', e && e.message); }
        // An org store policy (deny / require_approval) always wins over a standing grant:
        // if one matches, or the policy store errors, fall through to the normal gate.
        if (_sg) {
          let _policyClear = false;
          try {
            const _sp = await checkStorePolicies('ssh_exec', { command: input.command, host: _sgHost }, ctx);
            _policyClear = !(_sp && _sp.effect);
          } catch (e) { _policyClear = false; }
          if (_policyClear) {
            const _sgInput = _multi
              ? { command: input.command, host: _sgHost, ...(typeof input.reason === 'string' && input.reason ? { reason: input.reason } : {}) }
              : { ...input };
            if (_timeoutS === null) delete _sgInput.timeout_seconds; else _sgInput.timeout_seconds = _timeoutS;
            return await _runUnderStandingGrant(_sg, _sgInput, ctx, _bse);
          }
        }
      }
      // VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: a single host is resolved (IP -> fleet id) when the card
      // is FILED, so the card shows, the grant_scope binds, and the resume mints the same target. The
      // resume carries the resolved id back in input.host (resolveHostId is the identity on an id).
      const _gateHost = (!_multi && !input._approvalId) ? await resolveHostId(input.host, { fresh: true }) : input.host;
      const _gateInput = {
        command: input.command,
        // Multi-host: the canonical sorted list is a fingerprinted input field; a single host stays `host`.
        ...(_multi ? { hosts: _multi, host_names: _hostNames } : { host: _gateHost }),
        // quoxbastion#40: the requested timeout is part of the fingerprinted input, so the approval binds it.
        // Absent when not asked, so existing cards and fingerprints are unchanged.
        ...(_timeoutS !== null ? { timeout_seconds: _timeoutS } : {}),
        // LUCID: the plain-words why rides on the card (appendRequestContext) and is part of the
        // fingerprinted input, so it must be carried through here or the approved resume mismatches.
        ...(typeof input.reason === 'string' && input.reason ? { reason: input.reason } : {}),
        // DEVFLEET-P15: the rehearsal record the card cites; part of the fingerprinted input like reason.
        ...(typeof input.rehearsal_id === 'string' && input.rehearsal_id ? { rehearsal_id: input.rehearsal_id } : {}),
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      return await withApprovalGate('ssh_exec', _gateInput, _runExec, ctx);
    }
  },

  fleet_status: {
    name: 'fleet_status',
    description: 'Bastion host inventory and reachability: the registered host total, counts by state (active, unreachable), every non-active host, and for hosts with a reporting QuoxAgent their IPs, versions, and Docker container counts. For "which servers are not healthy" answer from not_healthy: every degraded, unhealthy or unreachable host, each with its status and source (reporting agent or Bastion registry); name every row and its status. For a QuoxAgent sidecar\'s own detail use quoxagent_status. For a question about a single host pass host=<name>: you get only that host. If the result has not_found, that host is not registered: say so, give the registered_total, offer at most the few suggestions as names, and do not list state, health or last-seen for any other host.',
    input_schema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Optional. A single host name to look up (e.g. web01). Omit for the whole inventory.' }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      // VULCAN FND_01M6M9G55AAPS5DNBMVFRT906Z: the instance fleet is the operator org's; other orgs get an honest empty.
      return await getFleetStatusForCaller(input || {}, ctx);
    }
  },

  // HYPERION-NEXT P10: bare-metal hardware health from the stored fleet hardware reports. READ ONLY (never touches a host).
  fleet_hw_read: {
    name: 'fleet_hw_read',
    description: 'Bare-metal server HARDWARE health: is any hardware failing? Reads the stored fleet hardware reports (IPMI sensors and event log, fans, power supplies, temperatures, memory modules and ECC errors, CPU machine checks, RAID controller and its cache battery, disks) for every bare-metal host, or one host. One host also returns its live sensor readings (temperatures in C, fan RPMs, fan and PSU redundancy), so \'how hot is it / are its fans ok\' needs no host command. Each problem has a severity (fault = broken now, warn = degrading or a past critical event), a plain meaning, an action and first_seen. Read only: it never touches a host. Say when the report was checked (checked_at); for a fresh check tell the user to run quox fleet hw refresh. For VM slowness use proxmox_vm_doctor instead. WEEKLY VIEW: for \'how is the hardware this week\', \'what got worse on the servers this week / since last week\' pass days (7 for a week): it returns a one-line verdict, a coverage note (when full_week is false say the history only reaches back to coverage.since, never call it a full week), only the hosts with something to say (open, new this week, resolved, got worse) and the deduped open parts list.',
    input_schema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Optional. One host (short name) for its full findings. Omit for every bare-metal host.' },
        days: { type: 'integer', minimum: 1, maximum: 90, description: 'Optional. The weekly view: what changed over the last N days (7 = this week). Covers every host; do not combine with host.' },
        period: { type: 'string', enum: ['week'], description: "Optional. 'week' is the same as days 7." }
      },
      required: []
    },
    execute: async (input, ctx = {}) => require('./fleetHw/tool.js').fleetHwRead(input || {}, ctx)
  },

  // HYPERION-NEXT P10: the hardware parts ("shopping") list. READ ONLY: people add and mark items (the REST refuses agents).
  fleet_hw_parts: {
    name: 'fleet_hw_parts',
    description: 'The bare-metal HARDWARE PARTS (shopping) list: what hardware do I need to buy or replace? Each item has the host, the part, a part number when known, why it is needed, priority (now = a failed part found by a hardware check, soon, later) and status (needed, ordered; include_closed adds fitted and dropped). Failed fans, power supplies, RAID batteries, disks and memory add themselves; fault_cleared means that fault no longer shows but the item stays open until a person marks it. Read only: a person adds or marks items with quox fleet hw parts add / quox fleet hw parts set. For whether hardware is failing now use fleet_hw_read.',
    input_schema: {
      type: 'object',
      properties: {
        include_closed: { type: 'boolean', description: 'Optional. Also list fitted and dropped items (default: open items only).' }
      },
      required: []
    },
    execute: async (input, ctx = {}) => require('./fleetHw/tool.js').fleetHwParts(input || {}, ctx)
  },

  docker_status: {
    name: 'docker_status',
    description: 'List Docker containers on a host. Shows container names, images, status, and ports.',
    input_schema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'Target host (e.g. docker01, docker02). Defaults to docker01.',
          default: 'docker01'
        },
        all: {
          type: 'boolean',
          description: 'Include stopped containers. Default false (running only).',
          default: false
        }
      },
      required: []
    },
    execute: async (input) => {
      return await dockerStatus(callBastion, { host: input.host || 'docker01', show_all: input.all || false });
    }
  },

  docker_extended: {
    name: 'docker_extended',
    description: 'Read-only Docker reads on one host: inspect, or network (lists the Docker networks on a host: name, driver, scope, id); also logs and stats (CPU/memory) as a fallback. For a container\'s logs use docker_logs, for CPU/memory use docker_stats. Use this before any raw shell for inspect and network.',
    input_schema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'Target host (e.g. docker01)',
          default: 'docker01'
        },
        operation: {
          type: 'string',
          enum: ['logs', 'stats', 'inspect', 'network'],
          description: 'What to retrieve: logs (container logs), stats (CPU/memory), inspect (state plus health: status, failing streak, healthcheck command, last 3 probe results; use it for any unhealthy container), network (docker networks)'
        },
        container: {
          type: 'string',
          description: 'Container name or ID (required for logs, stats, inspect)'
        },
        lines: {
          type: 'integer',
          description: 'Number of log lines to retrieve (default 50)',
          default: 50
        }
      },
      required: ['operation']
    },
    execute: async (input) => {
      return await dockerExtended(callBastion, {
        host: input.host || 'docker01',
        operation: input.operation,
        container: input.container,
        tail: input.lines || 50
      });
    }
  },

  // ===== Docker Fleet Tools (docker-fleet plugin) =====

  docker_fleet_scan: {
    name: 'docker_fleet_scan',
    description: 'Discover Docker hosts across the fleet. Scans known hosts via bastion SSH to find which have Docker installed, their version, and container counts per host. Call it once per question: one scan reads every fleet host, and a repeat within a minute returns the same result.',
    input_schema: {
      type: 'object',
      properties: {},
      required: []
    },
    execute: async (input, ctx = {}) => {
      // VULCAN: operator fleet only; P13 S3: a bound org scans its own Bastion.
      return await dockerFleetReadForCaller('docker_fleet_scan', input, ctx, () => ({ docker_hosts: [], hosts: [] }), () => dockerFleetScanTool(callBastion));
    }
  },

  docker_fleet_containers: {
    name: 'docker_fleet_containers',
    description: 'List containers across all Docker hosts or a specific host. Shows name, image, status, host, ports, and uptime. Fleet-wide results are sorted by host then name and include by_state and by_host counts plus needs_attention (every container not running healthily): answer "what state is each in / which are unhealthy" from those in one call.',
    input_schema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Filter to a specific host (e.g. docker01). Omit for all hosts.' },
        all: { type: 'boolean', description: 'Include stopped containers. Default true.', default: true }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      // VULCAN: operator fleet only; P13 S3: a bound org reads its own Bastion.
      return await dockerFleetReadForCaller('docker_fleet_containers', input, ctx, () => ({ containers: [], count: 0 }), () => dockerFleetContainers(callBastion, input));
    }
  },

  docker_fleet_container_action: {
    name: 'docker_fleet_container_action',
    // QUOXTRUST C2/WP2: reaches outside the box — durable intent gated at the choke.
    externalEffect: true,
    // Approval gate runs INSIDE execute — the dispatch stamp lands at the real
    // effect boundary via ctx._markDispatched (approvalGate), not pre-execute.
    gatedInExecute: true,
    description: 'Perform a lifecycle action on a container: start, stop, restart.',
    input_schema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Host where the container runs (e.g. docker01)' },
        container_id: { type: 'string', description: 'Container name or ID' },
        action: { type: 'string', enum: ['start', 'stop', 'restart'], description: 'Action to perform' },
        _approvalId: { type: 'string', description: 'Approval ID for re-invocation after approval' }
      },
      required: ['host', 'container_id', 'action']
    },
    execute: async (input, ctx) => {
      // VULCAN: an action on the instance operator's fleet is refused outright for any other org, before an approval
      // card is minted or Bastion is reached.
      const fleetRefusal = await require('./operatorOnlyTools').instanceFleetActionRefusal(ctx || {});
      if (fleetRefusal) return fleetRefusal;
      const toolInput = {
        // VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: host resolved when the card is filed (see ssh_exec).
        host: input._approvalId ? input.host : await resolveHostId(input.host, { fresh: true }),
        container_id: input.container_id,
        action: input.action,
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      // QUOXTRUST T4: on resume, mint+attach the approval grant (bastionSshExecutor
      // seam) so a mode:risky bastion accepts the exact approved command.
      const { _internal: bseD } = require('./bastionSshExecutor.js');
      const gcD = makeGrantAwareCallBastion(ctx, callBastion, bseD.mintGrantForCtx);
      return await withApprovalGate('docker_fleet_container_action', toolInput, () =>
        dockerFleetAction(gcD, toolInput), ctx);
    }
  },

  docker_fleet_logs: {
    name: 'docker_fleet_logs',
    description: 'Get logs from a container on a specific host.',
    input_schema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Host where the container runs' },
        container_id: { type: 'string', description: 'Container name or ID' },
        tail: { type: 'integer', description: 'Number of log lines (default 100, max 500)', default: 100 }
      },
      required: ['host', 'container_id']
    },
    execute: async (input, ctx = {}) => {
      // QUOXTRUST FND_01M3SGFV: container_id is interpolated into a shell command sent to the
      // bastion; validate it (docker name/id charset, no shell metachars) and refuse rather
      // than inject. Required field, so empty is also rejected.
      if (!input.container_id || !isSafeShellArg('container', input.container_id)) {
        return { success: false, error: 'invalid_container_id', detail: 'container_id must be a valid docker container name/id (injection guard)' };
      }
      // VULCAN: operator fleet only; P13 S3: a bound org reads its own Bastion (docker-read builtin, params only).
      return await dockerFleetReadForCaller('docker_fleet_logs', input, ctx, () => ({ host: input.host, container: input.container_id, logs: [], lineCount: 0 }), async () => {
      const tail = Math.min(parseInt(input.tail) || 100, 500);
      const bl = dockerRead.logs(input.container_id, tail);
      const result = await runSafeRead('docker-read', input.host, bl.params,
        () => callBastion(input.host, `docker logs ${input.container_id} --tail ${tail} 2>&1`), { convert: bl.convert });
      if (result.success === false && (dockerReadFailed(result) || !result.stdout)) return dockerFailureResult(input.host, result);
      return {
        success: result.success !== false,
        host: input.host,
        container: input.container_id,
        logs: (result.stdout || '').split('\n').filter(Boolean),
        lineCount: (result.stdout || '').split('\n').filter(Boolean).length
      };
      });
    }
  },

  docker_fleet_stats: {
    name: 'docker_fleet_stats',
    description: 'Get CPU and memory stats for containers on a host.',
    input_schema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Host to query' },
        container_id: { type: 'string', description: 'Specific container (optional, omit for all)' }
      },
      required: ['host']
    },
    execute: async (input, ctx = {}) => {
      // QUOXTRUST FND_01M3SGFV: container_id (optional here — empty means "all containers")
      // is interpolated into a shell command; validate before use, refuse on violation.
      if (!isSafeShellArg('container', input.container_id)) {
        return { success: false, error: 'invalid_container_id', detail: 'container_id must be a valid docker container name/id (injection guard)' };
      }
      // VULCAN: operator fleet only; P13 S3: a bound org reads its own Bastion (docker-read builtin, params only).
      return await dockerFleetReadForCaller('docker_fleet_stats', input, ctx, () => ({ host: input.host, stats: [] }), async () => {
      const target = input.container_id || '';
      const cmd = `docker stats ${target} --no-stream --format "{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.MemPerc}}|{{.NetIO}}|{{.BlockIO}}"`;
      const bs = dockerRead.stats(input.container_id, '|');
      const result = await runSafeRead('docker-read', input.host, bs.params, () => callBastion(input.host, cmd), { convert: bs.convert, fallbackWhen: bs.fallbackWhen });
      if (result.success === false) {
        return dockerFailureResult(input.host, result);
      }
      const raw = result.stdout || '';
      return {
        success: true,
        host: input.host,
        stats: raw.split('\n').filter(Boolean).map(line => {
          const [name, cpu, memUsage, memPerc, netIO, blockIO] = line.split('|');
          return { name, cpu, memUsage, memPerc, netIO, blockIO };
        })
      };
      });
    }
  },

  docker_fleet_stacks: {
    name: 'docker_fleet_stacks',
    description: 'List Docker Compose stacks across fleet hosts.',
    input_schema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Filter to a specific host (optional)' }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      // VULCAN: operator fleet only; P13 S3: a bound org reads its own Bastion.
      return await dockerFleetReadForCaller('docker_fleet_stacks', input, ctx, () => ({ stacks: [], count: 0 }), () => dockerFleetStacks(callBastion, input));
    }
  },

  docker_fleet_system_df: {
    name: 'docker_fleet_system_df',
    description: 'Get Docker disk usage for a host (images, containers, volumes, build cache).',
    input_schema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Host to query (e.g. docker01)' }
      },
      required: ['host']
    },
    execute: async (input, ctx = {}) => {
      // VULCAN: operator fleet only; P13 S3: a bound org reads its own Bastion (docker-read builtin, params only).
      return await dockerFleetReadForCaller('docker_fleet_system_df', input, ctx, () => ({ host: input.host, usage: [] }), async () => {
      const cmd = `docker system df --format "{{.Type}}|{{.TotalCount}}|{{.Active}}|{{.Size}}|{{.Reclaimable}}"`;
      const bd = dockerRead.df('|');
      const result = await runSafeRead('docker-read', input.host, bd.params, () => callBastion(input.host, cmd), { convert: bd.convert });
      if (result.success === false) return dockerFailureResult(input.host, result);
      const raw = result.stdout || '';
      return {
        success: true,
        host: input.host,
        usage: raw.split('\n').filter(Boolean).map(line => {
          const [type, totalCount, active, size, reclaimable] = line.split('|');
          return { type, totalCount, active, size, reclaimable };
        })
      };
      });
    }
  },

  system_admin: {
    name: 'system_admin',
    description: 'System administration tasks: check uptime, list services, view processes, disk usage, memory, system logs, and cron jobs.',
    input_schema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'Target host (e.g. docker01, hyp-01)',
          default: 'localhost'
        },
        operation: {
          type: 'string',
          enum: ['uptime', 'services', 'processes', 'disk', 'memory', 'logs', 'cron'],
          description: 'What to check'
        },
        filter: {
          type: 'string',
          description: 'For services: all|running|failed. For logs: unit name.'
        },
        sort_by: {
          type: 'string',
          enum: ['cpu', 'memory'],
          description: 'For processes: sort by cpu or memory'
        },
        limit: {
          type: 'integer',
          description: 'For processes/logs: max items to return',
          default: 20
        },
        since: {
          type: 'string',
          description: 'For logs: time range (e.g. 1h, 6h, 1d)',
          default: '1h'
        }
      },
      required: ['operation']
    },
    // QUOXON 2026-11-05: system_admin is always-propose (approvalGate AGENT_ALWAYS_PROPOSE_TOOLS, QUOXHAT
    // #657 P-E) but this execute never consulted the gate, so agents ran it with no card (run
    // ev_mw3zp7q1_5fe6de). Gated here through the shared withApprovalGate, same shape as proxmox_vm_action.
    execute: async (input, ctx = {}) => {
      const gateInput = { ...(input || {}) };
      return await withApprovalGate('system_admin', gateInput, () => systemAdmin(callBastion, {
        host: input.host || 'localhost',
        operation: input.operation,
        filter: input.filter,
        sort_by: input.sort_by,
        limit: input.limit || 20,
        since: input.since || '1h',
        unit: input.filter,
        user: input.user,
        path: input.path,
        priority: input.priority
      }), ctx);
    }
  },

  network_check: {
    name: 'network_check',
    description: 'Network connectivity checks: ping, traceroute, DNS lookup, or port scan.',
    input_schema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'Fleet host id to run the check FROM (as listed by fleet_status); there is no default probe host'
        },
        target: {
          type: 'string',
          description: 'Target IP or hostname to check (e.g. kuma01, google.com, 10.0.0.1)'
        },
        type: {
          type: 'string',
          enum: ['ping', 'traceroute', 'dns', 'ports'],
          description: 'Check type',
          default: 'ping'
        },
        count: {
          type: 'integer',
          description: 'Ping count (default 4, max 10)',
          default: 4
        },
        ports: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Ports to check (for port scan type)',
          default: [22, 80, 443]
        },
        dnsType: {
          type: 'string',
          description: 'DNS record type (A, AAAA, MX, CNAME, TXT)',
          default: 'A'
        }
      },
      required: ['host', 'target']
    },
    execute: async (input) => {
      // SITE-CLI 2026-10-17 (story-a): no borrowed 'gw-01' (one fleet's edge box). No host -> host_required with this
      // fleet's own host ids; the executor's library default is never reached from the tool.
      if (!input || !String(input.host || '').trim()) return await require('./bastionSshExecutor.js')._internal.hostRequiredResult();
      return await networkCheck(callBastion, {
        host: input.host,
        target: input.target,
        type: input.type || 'ping',
        count: input.count || 4,
        ports: input.ports || [22, 80, 443],
        dns_type: input.dnsType || 'A'
      });
    }
  },

  proxmox_vms: {
    name: 'proxmox_vms',
    description: 'List all virtual machines across the Proxmox cluster. Shows VM IDs, names, status, CPU, memory.',
    input_schema: {
      type: 'object',
      properties: {
        node: {
          type: 'string',
          description: 'Specific Proxmox node to query (hyp-01, hyp-02, hyp-03). Leave empty for all nodes.'
        }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      return await proxmoxVms(callBastion, { host: input.node }, { orgId: ctx.orgId });
    }
  },

  // AGENT-OVERHAUL-3 (QuoxPlan notes #2332/#2333): golden-clone catalogue.
  // Read-only, no approval — reuses the exact same callBastion/pvesh egress
  // path as proxmox_vms above. Product model: Quox never creates templates,
  // it only lists VMs the operator has already flagged template:1 in
  // Proxmox, then provisions FROM one via proxmox_vm_clone.
  proxmox_templates_list: {
    name: 'proxmox_templates_list',
    description: 'List the golden-clone template catalogue: Proxmox VMs flagged template:1. Quox never creates templates — an operator marks a VM a template in Proxmox; this tool only reads that flag. Use before proxmox_vm_clone to find a valid template_vmid.',
    input_schema: {
      type: 'object',
      properties: {
        node: {
          type: 'string',
          description: 'Specific Proxmox node to query (hyp-01, hyp-02, hyp-03). Leave empty for all nodes.'
        }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      return await proxmoxTemplatesList(callBastion, { host: input.node }, { orgId: ctx.orgId });
    }
  },

  // DEVFLEET-P10: HYPERION's disposable VM pool, server-side. lease, release and configure are
  // always-propose (approvalGate AGENT_ALWAYS_PROPOSE_TOOLS): an agent call files a card through the
  // shared withApprovalGate. Humans act through the REST routes (requireHumanActor), not these tools.
  // QUOXON 2026-11-05: lease/release were declared always-propose but their execute never consulted
  // the gate; now wrapped like configure.
  proxmox_pool_status: {
    name: 'proxmox_pool_status',
    description: 'Show the disposable test-VM pool for this org: settings, counts by state (building, ready, leased, recycling, failed) and every VM with its lessee and lease expiry. Read only.',
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx = {}) => require('./toolExecutors/proxmoxPool.js').proxmoxPoolStatus(ctx)
  },

  proxmox_pool_lease: {
    name: 'proxmox_pool_lease',
    externalEffect: true,
    description: 'Lease a disposable Ubuntu test VM from the pool (a warm one if it fits, else built to order). You must supply the lessee\'s own SSH PUBLIC key; it is installed for the guest user and only its fingerprint is stored. Returns the VM id, IP, the ssh command and the VM\'s ED25519 host key (host_key_line, host_key_fingerprint; host_key_error says why it could not be read, never a guess), plus the Proxmox tagging outcome (tags). The org\'s admin keys are installed beside the lessee key. The lease expires automatically (default and maximum: the pool lease_ttl_h, 24h unless changed); ask for less with ttl_h. Set require_avx2 for local LLM or other AVX2 workloads (errors if no lane has avx2, never falls back to a non-AVX node); set node to pin a lane. Leasing from an agent still files an approval.',
    input_schema: {
      type: 'object',
      properties: {
        lessee: { type: 'string', description: 'Who the VM is for (a session or person name).' },
        ssh_pubkey: { type: 'string', description: 'One ssh-ed25519, ssh-rsa or ecdsa public key line (the .pub file contents). Never a private key.' },
        cores: { type: 'integer', description: 'CPU cores (default from pool settings).' },
        memory_gb: { type: 'integer', description: 'RAM in GB (default from pool settings).' },
        disk_gb: { type: 'integer', description: 'Disk in GB, at least 20 (default from pool settings).' },
        ttl_h: { type: 'integer', description: 'Hours until the lease expires and the VM is destroyed; 1 up to the pool lease_ttl_h (the default).' },
        purpose: { type: 'string', description: 'What the VM is for (shown in the pool status).' },
        require_avx2: { type: 'boolean', description: 'Place only on a lane marked avx2 (needed for local LLM chat). Errors clearly when no lane can take it.' },
        node: { type: 'string', description: 'Pin the VM to this lane host id; it must be an active, non-denied pool lane.' }
      },
      required: ['lessee', 'ssh_pubkey']
    },
    gatedInExecute: true,
    execute: async (input, ctx = {}) => {
      const gateInput = { ...(input || {}) };
      return await withApprovalGate('proxmox_pool_lease', gateInput, async () =>
        require('./toolExecutors/proxmoxPool.js').proxmoxPoolLease(stripGatePlumbing(input), ctx), ctx);
    }
  },

  proxmox_pool_release: {
    name: 'proxmox_pool_release',
    externalEffect: true,
    description: 'Release a leased pool VM: it is stopped and destroyed, then the pool re-warms. Only VMs inside the org\'s configured pool range are ever touched.',
    input_schema: {
      type: 'object',
      properties: { vmid: { type: 'integer', description: 'The pool VM id to destroy.' } },
      required: ['vmid']
    },
    gatedInExecute: true,
    execute: async (input, ctx = {}) => {
      const gateInput = { ...(input || {}) };
      return await withApprovalGate('proxmox_pool_release', gateInput, async () =>
        require('./toolExecutors/proxmoxPool.js').proxmoxPoolRelease(stripGatePlumbing(input), ctx), ctx);
    }
  },

  proxmox_pool_configure: {
    name: 'proxmox_pool_configure',
    gatedInExecute: true,
    description: 'Change the org\'s VM pool settings (admin settings write, held for approval): enabled, lanes, deny_nodes, admin_keys, prom_url, backup_window, vmid_min, vmid_max, warm_target, max_pool, default_cores, default_mem_gb, default_disk_gb, lease_ttl_h, guest_user, cpu_type. Send only the fields to change.',
    input_schema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        lanes: { type: 'array', description: 'Placement lanes, each covered by its own standing grant: [{ node, template_vmid, max, clone_mode: linked|full, avx2: true|false }].', items: { type: 'object' } },
        deny_nodes: { type: 'array', items: { type: 'string' }, description: 'Hard denylist: nodes the pool never places on or touches.' },
        admin_keys: { type: 'array', items: { type: 'string' }, description: 'Up to 8 ssh public key lines installed into every leased VM beside the lessee key.' },
        prom_url: { type: 'string', description: 'Prometheus base URL for free-RAM-fraction placement (omit to place on the lane with the fewest pool VMs).' },
        backup_window: { type: 'string', description: 'HH:MM-HH:MM UTC during which the scheduler does not warm.' },
        vmid_min: { type: 'integer' }, vmid_max: { type: 'integer' }, warm_target: { type: 'integer' },
        max_pool: { type: 'integer' }, default_cores: { type: 'integer' }, default_mem_gb: { type: 'integer' },
        default_disk_gb: { type: 'integer' }, lease_ttl_h: { type: 'integer' }, guest_user: { type: 'string' },
        cpu_type: { type: 'string' }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      const { proxmoxPoolConfigure } = require('./toolExecutors/proxmoxPool.js');
      const gateInput = { ...(input || {}) };
      return await withApprovalGate('proxmox_pool_configure', gateInput, async () => proxmoxPoolConfigure(input || {}, ctx), ctx);
    }
  },

  // DEVFLEET-P15: "approve with proof". Clone the target from a fresh snapshot into a network-isolated
  // twin, run the command inside it, diff health, destroy the twin. Every host command rides the
  // governed ssh_exec boundary (standing grant lane, else one HITL approval); no card of its own.
  // Attach the returned rehearsal_id to a later proxmox_vm_action / ssh_exec proposal so the card shows it.
  proxmox_rehearse: {
    name: 'proxmox_rehearse',
    externalEffect: true,
    description: 'Rehearse a shell command on a disposable, network-isolated TWIN of a VM before proposing it for real: snapshots the target, full-clones the snapshot with every NIC link_down, boots it, runs health checks, runs your command inside it, re-checks, then destroys the twin and the snapshot. One human approval is required: the card lists every host command, and approving grants exactly those commands for 60 minutes. After approval it takes minutes (a full disk copy), returns AT ONCE with { rehearsal_id, state: running } and the run continues in the background: poll proxmox_rehearsal_status for the verdict (pass/fail/error, or not_representative when the twin never reproduced the checked service, in which case the command was NOT run), exit code, failed units before/after, check results and output tail. Attach the rehearsal_id to the follow-up proposal. The target needs the qemu guest agent. Anything outside the approved command list asks again and stops the run.',
    input_schema: {
      type: 'object',
      properties: {
        vmid: { type: 'integer', description: 'The target VM id (not a template).' },
        node: { type: 'string', description: 'Proxmox node the target is on.' },
        command: { type: 'string', description: 'Shell command to run inside the twin. No single quotes (use double quotes).' },
        checks: {
          type: 'array',
          description: 'Health checks run before and after: { type: "url", url: "http://127.0.0.1:<port>/path" } | { type: "unit", name } | { type: "cmd", run }. Plain characters only, no quotes or shell metacharacters.',
          items: { type: 'object' }
        },
        keep_twin: { type: 'boolean', description: 'Leave the (stopped, isolated) twin in place instead of destroying it.' }
      },
      required: ['vmid', 'node', 'command']
    },
    // The whole rehearsal is one approval: the card lists every host command, and approving mints an
    // ephemeral exact-scope grant (see proxmoxRehearse.js). The gate input is the server-computed one,
    // never the model's, so what is approved is what the stored plan says will run.
    gatedInExecute: true,
    execute: async (input, ctx = {}) => {
      const ex = require('./toolExecutors/proxmoxPool.js');
      let gateInput;
      if (input && input._approvalId) {
        gateInput = { ...input }; // approved-resume replay of the stored gate input; withApprovalGate re-binds it
      } else {
        const prep = await ex.proxmoxRehearsePrepare(input || {}, ctx);
        if (!prep.success) return prep;
        gateInput = prep.gateInput;
      }
      const res = await withApprovalGate('proxmox_rehearse', gateInput, async () => ex.proxmoxRehearseRun(gateInput, ctx), ctx);
      if (res && typeof res === 'object' && gateInput.rehearsal_id && !res.rehearsal_id) res.rehearsal_id = gateInput.rehearsal_id;
      return res;
    }
  },

  proxmox_rehearsal_status: {
    name: 'proxmox_rehearsal_status',
    description: 'Read a rehearsal started by proxmox_rehearse: state running or done, and when done the verdict (pass, fail, error, or not_representative: the twin never passed its baseline checks, so the command was not run and nothing is proven either way), exit code, failed units before/after, check results, output tail and any cleanup problems. Read only; poll every 30 seconds or so.',
    input_schema: {
      type: 'object',
      properties: { rehearsal_id: { type: 'string', description: 'The rehearsal_id returned by proxmox_rehearse (RH_ plus 16 hex characters).' } },
      required: ['rehearsal_id']
    },
    execute: async (input, ctx = {}) => require('./toolExecutors/proxmoxPool.js').proxmoxRehearsalStatus(input || {}, ctx)
  },

  // DEVFLEET-DOCTOR: HYPERION's VM Doctor. READ ONLY (not in always-propose): gathers Proxmox
  // metrics, tasks and guest-agent data, runs fixed rules, returns ranked findings with evidence.
  proxmox_vm_doctor: {
    name: 'proxmox_vm_doctor',
    description: 'Diagnose why a VM is slow or unhealthy. READ ONLY. Gathers status, config, snapshots, hour/day performance history, host node load, storage use, recent tasks and the guest agent, runs fixed rules (no guessing) and returns a verdict (healthy, degraded, critical), ranked findings each with evidence (metric, value, threshold, window, source) and a suggested fix (a gated action only where a tool exists), plus gaps for anything it could not read. Explain the top findings with their evidence; never perform a suggested fix unasked.',
    input_schema: {
      type: 'object',
      properties: { target: { type: 'string', description: 'VM name or numeric vmid' } },
      required: ['target']
    },
    execute: async (input, ctx = {}) => require('./toolExecutors/proxmoxDoctor.js').proxmoxVmDoctor(input || {}, ctx, { callBastion })
  },

  proxmox_doctor_report: {
    name: 'proxmox_doctor_report',
    description: 'Read a stored VM Doctor report by report_id (DR_ plus 16 hex characters) from proxmox_vm_doctor. Read only; scoped to this org.',
    input_schema: {
      type: 'object',
      properties: { report_id: { type: 'string', description: 'The report_id returned by proxmox_vm_doctor.' } },
      required: ['report_id']
    },
    execute: async (input, ctx = {}) => require('./toolExecutors/proxmoxDoctor.js').proxmoxDoctorReport(input || {}, ctx)
  },

  proxmox_containers: {
    name: 'proxmox_containers',
    description: 'List LXC containers in the Proxmox cluster.',
    input_schema: {
      type: 'object',
      properties: {
        node: {
          type: 'string',
          description: 'Specific Proxmox node (hyp-01, hyp-02, hyp-03). Leave empty for all.'
        }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      return await proxmoxContainers(callBastion, { host: input.node }, { orgId: ctx.orgId });
    }
  },

  proxmox_cluster_status: {
    name: 'proxmox_cluster_status',
    description: 'Get Proxmox cluster health, quorum status, and node overview.',
    input_schema: {
      type: 'object',
      properties: {},
      required: []
    },
    execute: async (_input, ctx = {}) => {
      return await proxmoxCluster(callBastion, {}, { orgId: ctx.orgId });
    }
  },

  proxmox_storage: {
    name: 'proxmox_storage',
    description: 'Check Proxmox storage pool usage across the cluster.',
    input_schema: {
      type: 'object',
      properties: {
        node: {
          type: 'string',
          description: 'Specific node to check storage on'
        }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      return await proxmoxStorage(callBastion, { host: input.node }, { orgId: ctx.orgId });
    }
  },

  // DEVFLEET-A2: HYPERION read tools backed by the Proxmox REST API (vault
  // token), Bastion pvesh only when the API is not configured.
  proxmox_ha_status: {
    name: 'proxmox_ha_status',
    description: 'Proxmox High Availability manager state: quorum, master node, HA-managed guests and their states.',
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (_input, ctx = {}) => {
      return await proxmoxHaStatus(callBastion, {}, { orgId: ctx.orgId });
    }
  },

  proxmox_node_resources: {
    name: 'proxmox_node_resources',
    description: 'CPU, memory, rootfs and load for one Proxmox node. Use for capacity planning before placing a VM.',
    input_schema: {
      type: 'object',
      properties: { node: { type: 'string', description: 'Proxmox node name' } },
      required: ['node']
    },
    execute: async (input, ctx = {}) => {
      return await proxmoxNodeResources(callBastion, { node: input.node }, { orgId: ctx.orgId });
    }
  },

  proxmox_vm_resolve: {
    name: 'proxmox_vm_resolve',
    description: 'Resolve a VM or container NAME (or a vmid) to its {vmid, node, type, status}. Exact name match; reports ambiguous (with candidates) or not_found honestly.',
    input_schema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Exact VM or container name' }, vmid: { type: 'integer', description: 'VMID instead of a name' } },
    },
    execute: async (input, ctx = {}) => {
      return await proxmoxVmResolve(callBastion, { name: input.name, vmid: input.vmid }, { orgId: ctx.orgId });
    }
  },

  // DEVFLEET-READ: ONE read tool for HYPERION in place of 15 near-identical read tools (too many
  // similar tools hurts tool choice and costs context every turn). Pure router: every view delegates
  // to the EXISTING executor in TOOL_DEFS (resolved lazily, entity tools load after this literal), so
  // payload shapes are unchanged. Writes are NOT here; each keeps its own tool and approval rule.
  proxmox_read: {
    name: 'proxmox_read',
    description: 'Read-only look at Proxmox. Pick one view: cluster (health, quorum, nodes), ha (High Availability manager, HA-managed guests), vms (the full VM list: total, running, stopped and vms [{vmid,name,node,status,type,vcpus,mem_max_gb,disk_max_gb,uptime_h,tags?}] (tags = the Proxmox tags on that VM, the rack categories, present only when set), sorted by vmid, no usage figures; optional node; with guest:true instead: QEMU guest-agent coverage of every running VM in ONE read, agent_running/not_running/not_enabled/unknown counts and the gaps list, never check VMs one by one or ssh for this), containers (LXC), storage (datastore usage; add warn_percent to flag full pools; with backups:true instead: the storages that hold backups (PBS etc.), each with used_pct, near_full at 85%, backup volumes and VMs covered, and any storage that could not be read), templates (golden-clone catalogue for proxmox_vm_clone), node (CPU/memory/load of one node; needs node), vm (resource usage: with vmid returns that one VM; without vmid returns top_cpu and top_mem, the heaviest running VMs by CPU and by memory, optional node and limit; add guest:true with a vmid for what runs inside it: OS, hostname, IPs, filesystems, from the QEMU guest agent), snapshots (computed: vms_with_snapshots, total_snapshots, oldest (top by age, limit), by_vm (25 rows); with vmid, the snapshots of that VM and their ages), backups (computed: last_24h {ok,failed,running}, failed backup tasks, recent tasks (limit); optional vmid, timeframe like 7d default 7d; with per_vm:true instead: is EACH VM backed up, from the backup volumes on storage (task history only for last-run failures): verdict line, counts healthy/failed/never/stale/unknown, gaps (storages or nodes not read), storages [{storage,used_pct,near_full,volumes,vms}] and vms [{vmid,name,node,state,flags,last_ok,age_days,verified,last_attempt}] worst first; optional stale_days default 7; answer from the verdict and never call a VM unbacked when its state is unknown), resolve (VM or container name to vmid/node/type; needs name), pool (disposable test-VM pool; with activity:true the book of who holds every pool and HYPERION lane VM and why, vmid optional: answer ownership questions from this, never from memory), rehearsal (verdict of a proxmox_rehearse run; needs rehearsal_id), doctor_report (stored proxmox_vm_doctor report; needs report_id). To diagnose a slow or unhealthy VM use proxmox_vm_doctor instead.',
    input_schema: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: PROXMOX_READ_VIEW_NAMES, description: 'What to look at.' },
        node: { type: 'string', description: 'Proxmox node name (required for view=node; optional filter for vms, containers, storage, templates).' },
        vmid: { type: 'number', description: 'VM or container id (view=vm, snapshots, backups, resolve).' },
        guest: { type: 'boolean', description: 'view=vm with vmid: true returns what runs inside the VM from the QEMU guest agent (agent state, os, hostname, ips, filesystems, agent_version); needs vmid, node optional. view=vms with guest:true returns guest-agent coverage across running VMs (agent_running, not_running, not_enabled, unknown, gaps [{vmid,name,node,agent}]); node optional filter.' },
        activity: { type: 'boolean', description: 'view=pool: true returns the activity book, who holds each pool and HYPERION lane VM and why (held_by, purpose, since, expires); add vmid for one VM. Use this for any "who has VM X / what is it for" question.' },
        name: { type: 'string', description: 'Exact VM or container name (view=resolve).' },
        timeframe: { type: 'string', description: 'How far back for view=backups, e.g. 7d or 24h (default 7d).' },
        backups: { type: 'boolean', description: 'view=storage: true lists the storages that hold backups with usage, near_full (85%), backup volume and VM counts.' },
        per_vm: { type: 'boolean', description: 'view=backups: true returns the per-VM backup report (is each VM backed up, worst first) instead of the task summary.' },
        stale_days: { type: 'number', description: 'view=backups with per_vm:true: a last good backup older than this many days is stale (default 7, max 365).' },
        type: { type: 'string', enum: ['qemu', 'lxc'], description: 'Guest type, view=vm only.' },
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'List length, 1-25, default 10: view=vm without vmid (top consumers per ranking), view=snapshots (oldest), view=backups (recent tasks).' },
        warn_percent: { type: 'number', description: 'view=storage: flag pools above this percent used.' },
        rehearsal_id: { type: 'string', description: 'view=rehearsal: the id returned by proxmox_rehearse.' },
        report_id: { type: 'string', description: 'view=doctor_report: the id returned by proxmox_vm_doctor.' }
      },
      required: ['view']
    },
    execute: async (input, ctx = {}) => proxmoxReadRoute(input || {}, ctx)
  },

  proxmox_vm_action: {
    name: 'proxmox_vm_action',
    // QUOXTRUST C2/WP2: reaches outside the box — durable intent gated at the choke.
    externalEffect: true,
    // Approval gate runs INSIDE execute — the dispatch stamp lands at the real
    // effect boundary via ctx._markDispatched (approvalGate), not pre-execute.
    gatedInExecute: true,
    description: 'Execute an action on a Proxmox VM: start, stop, reboot, or migrate. Use with caution.',
    input_schema: {
      type: 'object',
      properties: {
        vmid: {
          type: 'integer',
          description: 'VM ID number'
        },
        action: {
          type: 'string',
          enum: ['start', 'stop', 'reboot', 'shutdown', 'status'],
          description: 'Action to perform'
        },
        node: {
          type: 'string',
          description: 'Proxmox node the VM is on (hyp-01, hyp-02, hyp-03)'
        },
        rehearsal_id: {
          type: 'string',
          description: 'Optional: the rehearsal_id from proxmox_rehearse for this change; the approval card then shows the rehearsal verdict.'
        }
      },
      required: ['vmid', 'action', 'node']
    },
    execute: async (input, ctx) => {
      const toolInput = {
        // VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: node resolved when the card is filed (see ssh_exec).
        node: input._approvalId ? input.node : await resolveHostId(input.node, { fresh: true }),
        vmid: input.vmid,
        action: input.action,
        type: input.type || 'qemu',
        ...(typeof input.rehearsal_id === 'string' && input.rehearsal_id ? { rehearsal_id: input.rehearsal_id } : {}),
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      // QUOXTRUST T4: on resume, mint+attach the approval grant (bastionSshExecutor
      // seam) so a mode:risky bastion accepts the exact approved command.
      const { _internal: bseP } = require('./bastionSshExecutor.js');
      const gcP = makeGrantAwareCallBastion(ctx, callBastion, bseP.mintGrantForCtx);
      return await withApprovalGate('proxmox_vm_action', toolInput, () =>
        proxmoxVmAction(gcP, toolInput), ctx);
    }
  },

  // QDIS-NEXT Phase 3 — VULCAN's code-writing capability. This is the ONLY
  // tool in the collector that can commit code to a real repository, so it
  // is hand-registered here (like docker_fleet_container_action and
  // proxmox_vm_action above) rather than dispatched through the generic
  // connector bridge that the other github_* tools use. Since LI-OVERHAUL P4
  // the bridge DOES gate connector tools that declare requiresApproval:true
  // in their definition (linkedin publish_post/create_comment first) — but
  // the github connector tools carry only the "Requires confirmation before
  // execution" description text, which is a hint to the LLM, not a flag, so
  // they remain ungated there. This tool instead wraps its GitHub-mutating work
  // in the same withApprovalGate(...) used by the destructive infra tools,
  // so a human must approve via the real HITL flow before any GitHub API
  // write happens.
  //
  // Scope is deliberately narrow: create a branch off base, commit the given
  // file changes to it, open a pull request. There is no merge parameter and
  // no code path (here or in toolExecutors/githubPullRequest.js) that writes
  // straight to an existing branch without going through a new branch + PR.
  github_create_pull_request: {
    name: 'github_create_pull_request',
    // QUOXTRUST C2/WP2: reaches outside the box — durable intent gated at the choke.
    externalEffect: true,
    // Approval gate runs INSIDE execute — the dispatch stamp lands at the real
    // effect boundary via ctx._markDispatched (approvalGate), not pre-execute.
    gatedInExecute: true,
    description: 'Propose a code fix by opening a pull request. Creates a new branch off the base branch (repo default branch if not given), commits the given file changes to that new branch, and opens a PR for human review. Files are given as full new file content, not diffs — read the current file first (codebase_query / github_get_issue context) before writing the replacement. NEVER merges: opening the PR is the full scope. Requires human approval before any GitHub write happens — investigate fully (read the issue, search the codebase, read the actually-relevant files, check existing tests/conventions) before proposing.',
    input_schema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository (owner/name)' },
        base: { type: 'string', description: 'Base branch to open the PR against (default: the repository\'s actual default branch, fetched at execution time — never assumed to be "main")' },
        branch: { type: 'string', description: 'New branch name to create for the fix (must not equal base)' },
        files: {
          type: 'array',
          description: 'File changes to commit onto the new branch. Full new file content, not a diff.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'File path relative to repo root' },
              content: { type: 'string', description: 'Full new content of the file' },
            },
            required: ['path', 'content'],
          },
        },
        commit_message: { type: 'string', description: 'Commit message applied to each file change' },
        title: { type: 'string', description: 'Pull request title' },
        body: { type: 'string', description: 'Pull request body — should reference the issue being fixed (e.g. "Fixes #123") and summarise the investigation and the change' },
        _approvalId: { type: 'string', description: 'Approval ID for re-invocation after approval' }
      },
      required: ['repo', 'branch', 'files', 'commit_message', 'title', 'body']
    },
    execute: async (input, ctx) => {
      const toolInput = {
        repo: input.repo,
        base: input.base || null,
        branch: input.branch,
        files: input.files,
        commit_message: input.commit_message,
        title: input.title,
        body: input.body,
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };

      // Defense-in-depth: refuse a direct-write-without-PR shape before even
      // reaching the approval gate. githubProposeFix() enforces this same
      // invariant again once base is resolved (branch may still equal a
      // to-be-fetched default base at that point), so this is a fast, cheap
      // duplicate check, not the only one.
      if (toolInput.branch && toolInput.base && toolInput.branch === toolInput.base) {
        return {
          success: false,
          error: `branch ("${toolInput.branch}") must not equal base ("${toolInput.base}") — this tool only proposes changes via a new branch and a pull request.`,
        };
      }

      const result = await withApprovalGate('github_create_pull_request', toolInput, async () => {
        const orgId = ctx.orgId || 'default';
        const resolved = await resolveConnectorCredentials(orgId, 'github');
        if (resolved.error) {
          return { success: false, error: resolved.error };
        }
        return githubProposeFix(toolInput, resolved.credentials);
      }, ctx);

      // OWNER VISIBILITY (QDIS-NEXT p3 addendum): when the gated action
      // actually ran (approved re-invocation that reached the real PR-open
      // path, not a pending/denied response), post one line to the
      // forge-feed session-mail inbox so it's visible outside the raw
      // #triage conversation. Best-effort, fire-and-forget — must never
      // affect the tool's own response.
      if (result && result.success && result.pr) {
        _postForgeFeedMail(toolInput, result);
      }

      return result;
    }
  },

  security_audit: {
    name: 'security_audit',
    description: 'Query the audit event log for security events. Filter by time range, action type, or status.',
    input_schema: {
      type: 'object',
      properties: {
        hours: {
          type: 'integer',
          description: 'How many hours back to search (default 6)',
          default: 6
        },
        action: {
          type: 'string',
          description: 'Filter by action type (e.g. login, config_change, api_key_set)'
        },
        status: {
          type: 'string',
          enum: ['success', 'failure', 'all'],
          description: 'Filter by outcome',
          default: 'all'
        }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      // trust-c1 MED: pass the turn ctx so securityAudit scopes to the caller's org (ctx.orgId);
      // input.org_id is honored only for an instance admin, ignored otherwise. Without this the
      // executor read across ALL orgs.
      return await securityAudit(callBastion, {
        hours: input.hours || 6,
        event_types: input.action ? [input.action] : null,
        limit: input.limit || 100,
        org_id: input.org_id
      }, ctx);
    }
  },

  ssl_certificates: {
    name: 'ssl_certificates',
    description: 'Check SSL certificate expiry dates FROM a named fleet host (host is required). To check a public domain with no fleet host (for example "is the cert on quox.ai valid?"), use security_certificate_check with targets instead: it probes from the collector and needs no fleet.',
    input_schema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description: 'Fleet host id to run the check FROM (as listed by fleet_status); there is no default host'
        },
        domain: {
          type: 'string',
          description: 'Specific domain to check (e.g. quox.ai). Leave empty for all configured domains.'
        }
      },
      required: ['host']
    },
    execute: async (input) => {
      // VULCAN deploy check 2026-10-17: no borrowed 'gw-01' (one fleet's edge box). No host -> host_required with this
      // fleet's own host ids; the executor's library default is never reached from the tool.
      if (!input || !String(input.host || '').trim()) return await require('./bastionSshExecutor.js')._internal.hostRequiredResult();
      // TOOL-FAILS: "which certs expire soonest" names no domain and this instance keeps no list of domains to scan.
      // Say so as an ok-with-finding (a bare failure made the model retry with a new guess each time).
      if (!String(input.domain || '').trim()) {
        return { success: true, certificates: [], finding: 'No domain was given and this instance keeps no list of domains to scan, so there is no certificate list. Ask for a domain (for example quox.ai) and call ssl_certificates with it.' };
      }
      return await sslCertificates(callBastion, { host: input.host, domain: input.domain });
    }
  },

  metrics_query: {
    name: 'metrics_query',
    description: `Execute a PromQL query against Prometheus. Translates natural language metric requests into PromQL. For an ask over a period (over the last hour, in 5 minute steps, a trend) pass range and step: that runs a real Prometheus range query (query_range), not instant values.

METRIC CATALOG (available metrics from node_exporter, cAdvisor, and custom exporters):

CPU:
  node_cpu_seconds_total{mode="idle|user|system|iowait",instance="...",job="..."}
  → CPU usage %: 100 - (avg by(instance)(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)
  → Per-host CPU: 100 - (avg by(instance)(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)

Memory:
  node_memory_MemTotal_bytes, node_memory_MemAvailable_bytes, node_memory_MemFree_bytes
  → Memory usage %: (1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)) * 100
  → Free memory GB: node_memory_MemAvailable_bytes / 1024^3

Disk:
  node_filesystem_size_bytes{mountpoint="/",fstype!~"tmpfs|overlay"}
  node_filesystem_avail_bytes{mountpoint="/",fstype!~"tmpfs|overlay"}
  → Disk usage %: (1 - (node_filesystem_avail_bytes / node_filesystem_size_bytes)) * 100

Network:
  node_network_receive_bytes_total{device!~"lo|veth.*|docker.*|br-.*"}
  node_network_transmit_bytes_total{device!~"lo|veth.*|docker.*|br-.*"}
  → Traffic rate: rate(node_network_receive_bytes_total[5m])

System:
  node_load1, node_load5, node_load15 (load averages)
  node_boot_time_seconds (uptime = time() - node_boot_time_seconds)
  up{job="...",instance="..."} (1=alive, 0=down)

Containers (cAdvisor):
  container_memory_usage_bytes{name!=""}
  container_cpu_usage_seconds_total{name!=""}
  → Container CPU %: rate(container_cpu_usage_seconds_total{name!=""}[5m]) * 100

HTTP (if instrumented):
  http_requests_total{method="...",status="...",handler="..."}
  http_request_duration_seconds_bucket

LABELS:
  instance: host:port (e.g. "10.0.0.101:9100", "docker01:9100")
  job: scrape job name (e.g. "node", "quoxagent", "cadvisor", "prometheus")
  Filter by host: {instance=~"docker01.*"} or {instance=~"10.0.0.101.*"}

PROMQL PATTERNS:
  Instant value: metric_name{labels}
  Rate over time: rate(counter_metric[5m])
  Average across hosts: avg(metric) or avg by(instance)(metric)
  Top N: topk(5, metric)
  Bottom N: bottomk(5, metric)
  Percentage: (part / total) * 100
  Delta: delta(gauge_metric[1h])
  Aggregation: sum, avg, min, max, count, stddev — by(label) or without(label)

COMMON TRANSLATIONS:
  "CPU usage" → 100 - (avg by(instance)(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)
  "CPU on docker01" → 100 - (avg(rate(node_cpu_seconds_total{mode="idle",instance=~"docker01.*"}[5m])) * 100)
  "memory usage" → (1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)) * 100
  "disk space" → (1 - (node_filesystem_avail_bytes{fstype!~"tmpfs|overlay"} / node_filesystem_size_bytes)) * 100
  "which hosts are down" → up == 0
  "all targets" → up
  "load average" → node_load5
  "uptime" → (time() - node_boot_time_seconds) / 3600
  "network traffic" → rate(node_network_receive_bytes_total{device!~"lo|veth.*"}[5m])
  "top 5 CPU" → topk(5, 100 - (avg by(instance)(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100))
  "container memory" → container_memory_usage_bytes{name!=""} / 1024^2 (in MB)`,
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'PromQL query expression. Generate this from the metric catalog above.'
        },
        range: {
          type: 'string',
          description: 'Time range for range queries (e.g. 1h, 6h, 1d). Omit for instant (current value) queries.'
        },
        step: {
          type: 'string',
          description: 'Step interval for range queries (e.g. 15s, 1m, 5m). Only used with range.',
          default: '1m'
        }
      },
      required: ['query']
    },
    execute: async (input, ctx = {}) => {
      // FND_01M6M9GA5AF135ZPF1R5THSX43: the caller org decides whose Prometheus (operator-only).
      return await metricsQuery({
        type: 'summary',
        host: input.host,
        range: input.range || '5m',
        custom_query: input.query,
        range_query: !!input.range,
        step: input.step,
      }, ctx);
    }
  },

  grafana_dashboards: {
    name: 'grafana_dashboards',
    // Evidence classification (consumed by toolEvidence.emitToolEvidence — the
    // per-tool AEE + AOCL envelope). Without these the call fell back to the
    // generic 'ops.tool.executed' intent; grafana is observability read-mostly
    // (a low-risk annotate write is the only mutation), so LOW / layer 6.
    _aeeIntent: 'quox.grafana.query',
    _aoclClassification: { layer: 6, risk: 'LOW', autonomy: 'FULL' },
    description: `Query Grafana for dashboards, alert rules, panels, data sources, and create annotations.

Use this when the user asks about dashboards, Grafana, visualizations, or wants to find a specific dashboard.
Actions:
- search: Find dashboards by name, tag, or folder
- alerts: List Grafana alert rules and their states (firing/pending/normal)
- panels: List panels in a specific dashboard (requires dashboardUID)
- annotate: Create an annotation on a dashboard (requires text, optional dashboardUID/panelId)
- datasources: List configured data sources
- health: Check Grafana availability`,
    input_schema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['search', 'alerts', 'panels', 'annotate', 'datasources', 'health'],
          description: 'What to query from Grafana',
          default: 'search'
        },
        query: {
          type: 'string',
          description: 'Search query for dashboard name (only for search action)'
        },
        tag: {
          type: 'string',
          description: 'Filter dashboards by tag (only for search action)'
        },
        dashboardUID: {
          type: 'string',
          description: 'Dashboard UID (required for panels action, optional for annotate)'
        },
        panelId: {
          type: 'integer',
          description: 'Panel ID within a dashboard (optional for annotate)'
        },
        text: {
          type: 'string',
          description: 'Annotation text (required for annotate action)'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags for the annotation (defaults to ["quoxcore"])'
        },
      },
      required: ['action']
    },
    // VAULT-INTEG P3: resolve the org's `grafana` vault credential per call
    // (mirrors getWazuhToken's use of wazuhCredentials.js) instead of the
    // module-level GRAFANA_API_KEY toolExecutors/grafana.js used to read
    // once at process start. metrics/insight/janus/quox all offer this tool
    // to different agents, so the vault lookup uses ctx.agentId when present
    // (agent-assignment level) and falls back to a fixed 'insight' identity
    // (the Grafana-persona agent) so the org-default level still resolves
    // when the caller has no agent identity of its own.
    execute: async (input, ctx = {}) => {
      let apiKey, baseUrl;
      try {
        const resolved = ctx.orgId
          ? await resolveCredentialForAgent(ctx.orgId, ctx.agentId || 'insight', 'grafana')
          : null;
        apiKey = resolveGrafanaApiKey(resolved);
        // Per-org base URL from the same vault credential — stops this org's
        // token being sent as a Bearer to the global default Grafana instance.
        baseUrl = resolveGrafanaBaseUrl(resolved);
      } catch (err) {
        if (err.leaseBlocked) {
          return { success: false, error: err.leaseReason || 'lease_required' };
        }
        throw err;
      }
      return await grafanaDashboards(input, apiKey, baseUrl);
    }
  },

  alerts_manage: {
    name: 'alerts_manage',
    description: 'Silence a noisy Alertmanager alert (a write: action silence). Not for reading alerts: what is firing now is alerts_active, current silences are alerts_silences, Prometheus firing or pending alerts are prometheus_alerts, past alerts are alerts_history. Its list and history actions remain for older callers.',
    input_schema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'silence', 'history'],
          description: 'What to do with alerts',
          default: 'list'
        },
        alert_name: {
          type: 'string',
          description: 'Specific alert name to manage'
        },
        duration: {
          type: 'string',
          description: 'How long a silence lasts: minutes, hours or days like 10m, 2h or 1d (1 minute to 7 days). Default 2h. Use exactly what the person asked for.'
        },
        comment: {
          type: 'string',
          description: 'The reason for the silence, as the person gave it (stored on the silence).'
        }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      const opMap = { list: 'active', silence: 'silence', history: 'history' };
      // run_mwjut5rl (2026-11-16): only a silence is ever held, and the approved resume replays the held input as stored,
      // which carries no action. A call bearing an approval id is that replay, so it is a silence; the gate below still
      // checks the id, token and fingerprint, so an approval id alone authorizes nothing.
      const operation = opMap[input.action] || (input._approvalId ? 'silence' : 'active');
      const _run = async () => alertsManage({
        operation,
        matchers: input.alert_name ? { alertname: input.alert_name } : undefined,
        hours: input.hours,
        ...(operation === 'silence' && input.duration != null ? { duration: input.duration } : {}),
        ...(operation === 'silence' && typeof input.comment === 'string' && input.comment.trim() ? { comment: input.comment.trim().slice(0, 500) } : {}),
      }, ctx);
      // QUOXTRUST MF-2: 'list'/'history' are reads and run direct; only
      // 'silence' (the un-mediated standout — suppresses alerting) is gated.
      // alerts_manage is in AGENT_ALWAYS_PROPOSE_TOOLS so the gate holds
      // unconditionally, no GOV-4 store policy required (approvalGate.js).
      if (operation !== 'silence') return await _run();
      // duration and comment are part of what a person approves, so they are in the gate's fingerprinted input.
      const _gateInput = {
        alert_name: input.alert_name,
        ...(input.duration != null ? { duration: input.duration } : {}),
        ...(typeof input.comment === 'string' ? { comment: input.comment } : {}),
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      return await withApprovalGate('alerts_manage', _gateInput, _run, ctx);
    }
  },

  // ==========================================================================
  // GOV: Governance Policy Tools — used by AUDITUS
  // voltDb ref set via setGovDatabase() from server.js init
  // ==========================================================================

  governance_list_policies: {
    name: 'governance_list_policies',
    description: 'List governance policies from the unified policy store. Returns active policies with category, effect, conditions, and framework mappings. Use to answer "what policies are enforced?"',
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['safety', 'execution', 'governance', 'compliance'], description: 'Filter by category (optional)' },
        enabled: { type: 'boolean', description: 'Filter by enabled status (optional, default: true)' },
        effect: { type: 'string', enum: ['allow', 'deny', 'require_approval', 'redact', 'log_only'], description: 'Filter by effect (optional)' },
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const { listPolicies } = require('./policyStore.js');
        if (!_govVoltDb) return { success: false, error: 'Policy store not available' };
        const orgId = ctx?.orgId || '__default__';
        const enabled = input.enabled !== undefined ? input.enabled : true;
        const result = listPolicies(_govVoltDb, {
          org_id: orgId,
          category: input.category || undefined,
          enabled,
          effect: input.effect || undefined,
          limit: 100,
        });
        // Proof board 2026-11-05 (receipts-policy-get): the enabled-only default hid a real disabled policy and the
        // answer said the id did not exist. Say how many the filter left out, so absence is never read as "none".
        const hidden = enabled === true
          ? listPolicies(_govVoltDb, { org_id: orgId, category: input.category || undefined, enabled: false, effect: input.effect || undefined, limit: 1 }).total
          : 0;
        return {
          success: true,
          total: result.total,
          ...(hidden ? {
            disabled_not_shown: hidden,
            note: `Only enabled policies are listed. ${hidden} disabled ${hidden === 1 ? 'policy is' : 'policies are'} not shown: call again with enabled:false to see them before saying a policy does not exist.`,
          } : {}),
          policies: result.data.map(p => ({
            id: p.id, name: p.name, category: p.category, effect: p.effect,
            enabled: p.enabled, priority: p.priority, reason: p.reason,
            framework_mapping: p.framework_mapping, is_system: p.is_system,
            version: p.version,
          })),
        };
      } catch (err) {
        return { success: false, error: `Failed to list policies: ${err.message}` };
      }
    }
  },

  governance_get_templates: {
    name: 'governance_get_templates',
    description: 'List available governance policy template packs (SOC2, HIPAA, High-Security, Dev Sandbox). Use to recommend policy packs to the user. Pass template_id to get the individual policies inside one pack (same data as `quox governance template show <id>`).',
    input_schema: { type: 'object', properties: { template_id: { type: 'string', description: 'Optional pack id (e.g. soc2-starter). When given, returns that pack with every policy it contains.' } }, required: [] },
    execute: async (input = {}) => {
      try {
        const { getTemplatePacks } = require('./policyTemplates.js');
        const packs = getTemplatePacks();
        if (input && input.template_id) {
          const pack = packs.find(p => p.id === input.template_id);
          if (!pack) return { success: false, error: `Unknown template_id "${input.template_id}". Known: ${packs.map(p => p.id).join(', ')}` };
          return {
            success: true,
            pack: {
              id: pack.id, name: pack.name, description: pack.description, policyCount: pack.policies.length,
              policies: pack.policies.map(p => ({
                name: p.name, category: p.category, priority: p.priority, effect: p.effect, reason: p.reason,
                framework_mapping: p.framework_mapping, conditions: p.conditions,
              })),
            },
          };
        }
        return {
          success: true,
          packs: packs.map(p => ({ id: p.id, name: p.name, description: p.description, policyCount: p.policies.length })),
        };
      } catch (err) {
        return { success: false, error: `Failed to list templates: ${err.message}` };
      }
    }
  },

  // ==========================================================================
  // Inbox / Workflow / Notification Tools — cross-agent
  // ==========================================================================

  create_inbox_item: {
    name: 'create_inbox_item',
    description: 'Create a new item in the HITL inbox — approvals, reviews, notifications, or escalations. Items appear in the user\'s Inbox page.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short title for the inbox item' },
        description: { type: 'string', description: 'Detailed description or body text (markdown supported)' },
        kind: { type: 'string', enum: ['approval', 'question', 'task', 'incident', 'info', 'override_required'], description: 'The type of inbox item' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'], description: 'Priority level (default: normal)' },
        scope: { type: 'string', enum: ['org', 'division', 'team'], description: 'Scope of the item' },
        scope_id: { type: 'string', description: 'ID of the org/division/team' },
        assignee: { type: 'string', description: 'User ID or email to assign to' },
        action: { type: 'string', description: 'kind=approval only (required): the action or tool that will run if approved, e.g. "send email", "restart nginx"' },
        target: { type: 'string', description: 'kind=approval only: what it acts on (host, recipient, id). Omit only with target_none.' },
        target_none: { type: 'string', description: 'kind=approval only: why there is no target, when there is none' },
        summary: { type: 'string', description: 'kind=approval only (required): one line saying what will happen, e.g. "send the March invoice to sam@example.com"' }
      },
      required: ['title', 'kind']
    },
    execute: async (input, ctx) => {
      try {
        // APPROVAL-WHAT: an approval must say what will happen and to what, or it is not filed.
        let what = null;
        if (input.kind === 'approval') {
          try { what = require('./approvalWhat.js').approvalWhat({ action: input.action, target: input.target, targetNone: input.target_none, summary: input.summary }); }
          catch (e) { return { success: false, error: `${e.message}. Pass action, target (or target_none) and summary so the approver can tell what they are approving.` }; }
        }
        const authToken = ctx?.token;
        const baseUrl = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context — cannot create inbox item' };
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        // Sanity-guard the assignee. Agents pass arbitrary strings here
        // ("operator", an email, a role name) which then FK-fail against
        // users(id) on the auth side. Only forward values that look like a
        // ULID; otherwise drop and let the route fall back to org owners.
        const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
        const safeAssignee = (typeof input.assignee === 'string' && ULID_RE.test(input.assignee))
          ? input.assignee
          : null;
        // Use internal endpoint (no user JWT required — service-to-service,
        // authenticated by the internal service key: the inbox internalRouter
        // is gated router-wide since P0b step 6a)
        const inboxServiceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const res = await fetch(`${baseUrl}/api/internal/orgs/${orgId}/inbox`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(inboxServiceKey ? { 'X-Service-Key': inboxServiceKey } : {}),
          },
          body: JSON.stringify({
            title: input.title,
            body_md: input.description || '',
            kind: input.kind || 'info',
            priority: input.priority || 'normal',
            assignee_user_id: safeAssignee,
            // quox#638 visibility: record the requesting user so a non-admin requester can read back what they filed
            // (on resume ctx.userId is the original requester, not the approver).
            created_by_user_id: ctx?.userId || null,
            aee_correlation_id: ctx?.session_id || null,
            payload: { source: 'agent', source_agent: ctx?.agentId || 'quox', scope: input.scope || null, scope_id: input.scope_id || null, ...(what ? { what } : {}) }
          })
        });
        const responseText = await res.text();
        console.log(`[Tools] create_inbox_item API response: ${res.status} ${responseText.substring(0, 300)}`);
        if (!res.ok) {
          // READ-COLD (owner 2026-11-18): auth refused an unclear question or approval. Hand the agent the gaps in
          // plain words so it can rewrite and file again; nothing was filed.
          if (res.status === 422) {
            let body = null;
            try { body = JSON.parse(responseText); } catch { body = null; }
            if (body && body.error === 'read_cold' && Array.isArray(body.gaps)) {
              return { success: false, read_cold_gaps: body.gaps, error: `Not filed: a person reading this cold could not act on it.\n${body.gaps.map((g) => `- ${g}`).join('\n')}\nRewrite the title and description so they make sense without this conversation, and file again.` };
            }
          }
          return { success: false, error: `Inbox API returned ${res.status}: ${responseText}` };
        }
        let data;
        try { data = JSON.parse(responseText); } catch { data = {}; }
        // PRESENCE (owner 2026-10-16): the asking agent learns now that the human is away, so it can
        // work on something else instead of waiting. The item is filed and queued exactly as before.
        let presenceFields = {};
        try { const ps = require('./userPresence.js'); const st = ps.getDefaultStore(); if (st) presenceFields = ps.approvalFields(st.awayHumans({ orgId })); } catch { presenceFields = {}; }
        return { success: true, item_id: data.id || data.item_id, message: `Created inbox item: ${input.title}${presenceFields.owner_away ? ` (${presenceFields.owner_away_notice})` : ''}`, ...presenceFields };
      } catch (err) {
        return { success: false, error: `Failed to create inbox item: ${err.message}` };
      }
    }
  },

  // PRESENCE (owner 2026-10-16): is the human at their terminal? Read-only, org from the turn.
  presence_get: {
    name: 'presence_get',
    description: 'Is a person (default: the org owner) at their terminal right now? Returns present, away or sleeping, since when, and their note. When they are away, do not wait on approvals or answers: approvals still queue, so file them and work on something else. Read-only.',
    input_schema: { type: 'object', properties: { who: { type: 'string', description: 'user id, email, email name, or "owner" (default: everyone in the org with presence on record)' } }, required: [] },
    execute: async (input, ctx) => {
      const orgId = ctx?.orgId;
      if (!orgId) return { success: false, error: 'No organization context: cannot read presence' };
      const ps = require('./userPresence.js');
      const st = ps.getDefaultStore();
      if (!st) return { success: false, error: 'presence store unavailable' };
      try {
        if (input && input.who) {
          const p = st.find({ orgId, who: input.who });
          if (!p) return { success: true, found: false, message: `No presence on record for ${input.who}: treat them as present.` };
          return { success: true, found: true, presence: p, ...(p.away ? { notice: ps.slotNotice([p]) } : {}) };
        }
        const list = st.list({ orgId });
        const away = list.filter((p) => p.away);
        return { success: true, presence: list, owner_away: away.some((p) => p.who === 'owner'), notice: ps.slotNotice(away) || 'nobody is marked away' };
      } catch (e) { return { success: false, error: `presence read failed: ${e.message}` }; }
    },
  },

  // PRESENCE-CHAT (owner 2026-10-19): "who's online / any humans" is PEOPLE from the presence store `quox presence`
  // reads (same store behind GET /api/v1/presence), not sessions. Org from the turn only; read-only.
  presence_list: {
    name: 'presence_list',
    description: "Who is online? The PEOPLE in this org with presence on record: name, role (owner or member), present or away, since when, and the away note. Use for 'who's online', 'who's here', 'any humans', 'is <name> around', 'is the owner away'. Lead the answer with these people; mention agent or loop sessions only afterwards, and only if asked. This org only. Read-only.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => {
      const orgId = ctx?.orgId;
      if (!orgId) return { success: false, error: 'No organization context: cannot read presence' };
      const ps = require('./userPresence.js');
      const st = ps.getDefaultStore();
      if (!st) return { success: false, error: 'presence store unavailable' };
      try {
        const list = st.list({ orgId });
        const people = list.map((p) => ({
          name: p.who, role: p.who === 'owner' ? 'owner' : 'member', state: p.away ? 'away' : 'present',
          since: p.since || null, away_note: p.away ? (p.note || (p.auto ? 'idle' : p.state)) : null,
        }));
        const away = list.filter((p) => p.away);
        return { success: true, people, count: people.length, present: people.length - away.length, away: away.length,
          notice: ps.slotNotice(away) || 'nobody is marked away',
          note: people.length ? 'People with presence on record in this org. Anyone not listed has not marked themselves away.' : 'No one has presence on record: nobody has marked themselves away.' };
      } catch (e) { return { success: false, error: `presence read failed: ${e.message}` }; }
    },
  },

  // AWAY MODE slice 1 (owner card 01K7JFEGU7THVMC24W0JK06NN9): "what happened while I was away?" is the away window plus
  // the grouped morning digest `quox away digest` prints (same lib, same sources). Org from the turn only; read-only.
  away_digest: {
    name: 'away_digest',
    description: "What happened while I was away / overnight / what is waiting for me this morning? Returns the person's away window (until when, the lanes they signed, who set it) and everything that queued for them since it started (or the last 12 hours), grouped: decide (quox ask forks), approve with PIN (approvals, high-risk and loosening asks), run (run requests waiting for a person), FYI (incidents, sessions that went quiet). Lead with decide and approve, one line each, newest first, and name any blind source. Never approve, run or decide anything for them; point to their own card. This org only. Read-only.",
    input_schema: { type: 'object', properties: { since: { type: 'string', description: 'ISO time to start from (default: the away window start, else 12 hours ago)' } }, required: [] },
    execute: async (input, ctx) => {
      const orgId = ctx?.orgId;
      // VULCAN CHANGES on d621da7f0: read AS the turn's person (ctx.userId; for OCULUS the gate has set it to the attach
      // holder), never a user from the input. Auth decides org vs own scope from that person's role.
      const userId = ctx?.userId;
      if (!orgId) return { success: false, error: 'No organization context: cannot read the away digest' };
      if (!userId) return { success: false, error: 'No person on this turn: the away digest is read as a person, so it cannot be read' };
      const am = require('./awayMode.js');
      const st = am.getDefaultStore();
      if (!st) return { success: false, error: 'away store unavailable' };
      try {
        const t = st.now();
        const window = st.current({ orgId });
        const s = am.digestSince({ since: typeof input?.since === 'string' ? input.since.trim() : '', window, now: t });
        if (!s.ok) return { success: false, error: s.error };
        const d = await am.buildAwayModeDigest({ orgId, userId: String(userId), sinceMs: s.sinceMs, now: t, window, fetchInbox: am.getDefaultInboxReader(), db: am.getDefaultDb() });
        return { success: true, ...d, never: am.NEVER_LIST, lanes_enforced: false };
      } catch (e) { return { success: false, error: `away digest failed: ${e.message}` }; }
    },
  },

  // QUOXON: core read-only clock (server clock + Intl, no network, no org data). Models
  // guess DST badly ("what time is it in Panama?" on Ollama, 2026-10-12); this answers it.
  time_now: {
    ...require('./timeNow.js').TIME_NOW_TOOL,
    execute: async (input) => require('./timeNow.js').timeNow(input || {}),
  },

  // TRIAGE-Q core-job reader (tooling audit 2026-09-21): triage-q had the WRITE
  // side (approve_request/deny_request/create_inbox_item) but no way to READ the
  // HITL queue it exists to triage. This wires the read side to the auth inbox
  // internal list endpoint (GET /api/internal/orgs/:orgId/inbox/items, service-
  // key gated, returns {items}).
  inbox_pending: {
    name: 'inbox_pending',
    description: 'Read the HITL inbox queue — items awaiting a human decision (approvals, questions, incidents), newest first. A pending decision (quox ask) carries a decision block with every option\'s label: when you recommend one, say it in words with the key in brackets and name the question by its title; never a bare letter. Unlabelled options are flagged: do not invent what they mean. With several pending decisions, take them ONE AT A TIME: one plain sentence of what it does, your recommendation in words, and ask for a yes/no. This is the READ side of triage: see what needs attention, its kind, priority, and age, then recommend in words and point the human to their own card (y in the TUI card, /approvals, or the inbox). Never offer to approve or deny it for them. When the person asks to be walked through their approvals, name `quox approvals walkthrough` (it takes each waiting card one at a time in their own terminal, and they make the choice), whether or not anything is waiting at the moment. Filter by kind (e.g. "approval" for the approval queue) and status (default "open").',
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['approval', 'question', 'task', 'incident', 'info', 'override_required'], description: 'Filter by item kind, e.g. "approval" for the approval queue. Omit for all kinds.' },
        status: { type: 'string', description: 'Filter by status: open (default), in_progress, waiting, resolved. Use "all" for every status.' },
        limit: { type: 'number', description: 'Max items to return (default 20, max 200). For ranking or filtering by priority/overdue use hitl_queue.' },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      const orgId = ctx?.orgId;
      // VULCAN FND_01M7KFEZE015GK3K19FJMVDJHT: read AS the verified person of the turn (ctx.userId; for OCULUS the
      // gate has already set it to the attach holder), never a user id from the input. Auth decides the scope from
      // that person's own membership role (owners/admins see the org, members their own items).
      const userId = ctx?.userId;
      if (!orgId) return { success: false, error: 'No organization context — cannot read the inbox queue' };
      if (!userId) return { success: false, error: 'No user identity on this turn: the inbox queue is read as a person, so it cannot be read' };
      const baseUrl = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
      const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
      const rawStatus = typeof input?.status === 'string' ? input.status.trim() : '';
      const status = rawStatus === 'all' ? '' : (rawStatus || 'open');
      const params = new URLSearchParams();
      params.set('user_id', String(userId));
      if (status) params.set('status', status);
      if (input?.kind) params.set('kind', input.kind);
      // TRIAGE-TOOLS: 100 silently capped a 200 ask (TRIAGE-Q saw 11 of 49 urgent); total/truncated still report the rest.
      params.set('limit', String(Math.min(Math.max(1, parseInt(input?.limit) || 20), 200)));
      try {
        const res = await fetch(`${baseUrl}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/items?${params.toString()}`, {
          headers: { ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}) },
          signal: AbortSignal.timeout(8000),
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `Inbox API returned ${res.status}: ${text.slice(0, 200)}` };
        let data;
        try { data = JSON.parse(text); } catch { data = {}; }
        const items = Array.isArray(data.items) ? data.items : [];
        const compact = items.map((it) => ({
          id: it.id,
          title: it.title,
          kind: it.kind,
          priority: it.priority,
          status: it.status,
          created_at: it.created_at,
          assignee_user_id: it.assignee_user_id || null,
          // DECISION-LABELS: a pending decision carries every option's label, not just its key.
          ...(() => { const d = decisionBrief(it.payload_json); return d ? { decision: d } : {}; })(),
        }));
        // #864: the page is not the count. total = every match for this filter (the auth
        // service counts it), so "how many" is never answered from a capped page.
        const total = Number.isInteger(data.total) ? data.total : null;
        return {
          success: true, count: compact.length, ...(total !== null ? { total, truncated: total > compact.length } : {}),
          filter: { status: status || 'all', kind: input?.kind || 'all' }, items: compact,
          ...(total !== null && total > compact.length ? { note: `Showing ${compact.length} of ${total}. For counts by status, priority or kind use inbox_stats.` } : {}),
        };
      } catch (err) {
        return { success: false, error: `Failed to read inbox queue: ${err.message}` };
      }
    }
  },

  // QUOXON-PROOF #864: "how many items are open / urgent" was answered "at least 100" from
  // inbox_pending's capped page. This reads the user's own counts from the auth service
  // (lib/inboxStats.js there: the SAME function `quox inbox stats` and the dashboard read),
  // as the user driving the turn. Read-only; org and user come from the turn, never the input.
  inbox_stats: {
    name: 'inbox_stats',
    description: 'Count the HITL inbox (the Quox work queue of approvals, tasks, questions and incidents; not email): totals by status (open, in_progress, waiting, resolved), urgent, overdue, by priority, by kind, assigned to me, unread and approvals waiting. Use for any "how many" question about the inbox or approvals; inbox_pending lists items, this counts them. Read-only, as the current user (owners and admins see the whole org).',
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (_input, ctx) => {
      const orgId = ctx?.orgId;
      const userId = ctx?.userId;
      if (!orgId) return { success: false, error: 'No organization context: cannot count the inbox' };
      if (!userId) return { success: false, error: 'No user identity on this turn: inbox counts are per user, so they cannot be read' };
      const baseUrl = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
      const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
      try {
        const res = await fetch(`${baseUrl}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/stats?user_id=${encodeURIComponent(userId)}`, {
          headers: { ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}) },
          signal: AbortSignal.timeout(8000),
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `Inbox stats API returned ${res.status}: ${text.slice(0, 200)}` };
        let d;
        try { d = JSON.parse(text); } catch { return { success: false, error: 'Inbox stats API returned a body that is not JSON' }; }
        const n = (v) => (Number.isFinite(v) ? v : 0);
        return {
          success: true,
          scope: d.scope || null,
          open: n(d.open), urgent: n(d.urgent), overdue: n(d.overdue), total_active: n(d.total_active),
          by_status: { open: n(d.open), in_progress: n(d.in_progress), waiting: n(d.waiting), resolved: n(d.resolved) },
          by_priority: d.by_priority && typeof d.by_priority === 'object' ? d.by_priority : {},
          by_kind: d.by_kind && typeof d.by_kind === 'object' ? d.by_kind : {},
          assigned_to_me: n(d.assigned_to_me), unread: n(d.unread), flagged: n(d.flagged), snoozed: n(d.snoozed),
          pending_approvals: n(d.pending_approvals), awaiting_human: n(d.awaiting_human),
          note: 'urgent and overdue count open and in_progress items; by_priority, by_kind and assigned_to_me count active items (open, in_progress, waiting).',
        };
      } catch (err) {
        return { success: false, error: `Failed to read inbox stats: ${err.message}` };
      }
    }
  },

  // ==========================================================================
  // Objective Orchestration — chat-driven objective creation (Stream UX-6)
  // ==========================================================================

  orchestrate_objective: {
    name: 'orchestrate_objective',
    description: 'Create and optionally start an agentic objective. An objective is a high-level goal that gets decomposed into tasks and executed by specialist agents. If team_id is omitted, the best team is selected automatically based on the objective description. For "keep going until X" / "run it as a loop" use execution_mode "loop" (capability_scope is worked out from the goal when omitted). A loop and a planned objective are NOT interchangeable: if a loop cannot be created, tell the user why and offer the alternative; never quietly fall back to a planned (dag) objective.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Concise objective title (max 200 chars)' },
        description: { type: 'string', description: 'Detailed description of what should be accomplished (max 5000 chars)' },
        team_id: { type: 'string', description: 'Team ID to assign this objective to. If omitted, the best team is selected automatically.' },
        constraints: {
          type: 'object',
          description: 'Execution constraints',
          properties: {
            max_tokens: { type: 'number', description: 'Token budget (default: 100000)' },
            max_tool_calls: { type: 'number', description: 'Max tool invocations (default: 50)' },
            max_duration_seconds: { type: 'number', description: 'Timeout in seconds (default: 600)' },
            checkpoint_after_each_task: { type: 'boolean', description: 'Require approval after each task (default: false)' }
          }
        },
        execution_mode: { type: 'string', enum: ['dag', 'loop'], description: "'dag' (default): planned specialist-task graph. 'loop': reactive QLoop turn loop; requires capability_scope and always needs human pre-start approval." },
        observe: { type: 'object', description: "Loop only: what the person watching sees while it runs. { every_turns, every_seconds, on: ['tool_error','file_write','approval','stall'], milestones }. Omit it: a chat-made loop gets { every_turns: 1, milestones: true, on: ['tool_error','approval','stall'] }." },
        goal_condition: { type: 'string', description: 'Success criterion for the objective (max 2000 chars). Without one a dag objective finalises after its first batch of tasks.' },
        capability_scope: { type: 'array', items: { type: 'string' }, description: 'Loop mode only: explicit allowlist of tool names the loop may use (deny-by-default; empty or missing is refused). This is how to limit the tools a loop may use ("only WebFetch" is ["WebFetch"]); never put that in exit_predicate.tool.' },
        max_iterations: { type: 'number', description: 'Max re-observe rounds (dag) or MODEL TURNS (loop; every tool call is a turn, so "3 checks, a minute apart" needs about 10, not 3). Clamped to 1-20 (default 5).' },
        until: { type: 'string', description: "Loop only: the done criterion in plain words (e.g. 'all six files exist'). The loop runs turn after turn, same conversation, until the model ends a turn with 'DONE: <evidence>', max_iterations (TURNS) or the time limit stops it. Hitting max_iterations without DONE ends the loop completed_with_errors. A cadence or done_check with no until takes the goal as the criterion." },
        every_seconds: { type: 'number', description: "Loop only: the RUNNER waits this many seconds (30 to 3600) between turns; the model is never asked to sleep. For 'check X every minute for 5 minutes' pass every_seconds 60 and constraints.max_duration_seconds 300. Use this when the user says 'as a loop'; a bare cadence ask with no loop wording is a schedule." },
        workspace: { type: 'string', description: "Loop only, optional: a short NAME, never a path (letters, digits, dot, dash, underscore; max 64; e.g. 'L5b'). Every loop already gets its own durable workspace shared by its turns and restarts, so you do NOT need this to make files persist or to write files at a path the user named. Leave it out unless the user wants a LATER loop to work in the same files; then give both loops the same name." },
        done_check: { type: 'array', items: { type: 'object' }, description: "Loop only, optional. Leave it out unless the user asked for something the runner can verify in the loop's OWN workspace. A list of 1-5 checks, e.g. [{\"kind\":\"file_exists\",\"path\":\"f6\"}] (path relative to the workspace, never absolute), [{\"kind\":\"command_ok\",\"command\":\"test -f f6\"}] (must exit 0 in the workspace; only a command the loop's own capability_scope lets it run) or [{\"kind\":\"mail_arrived\",\"from\":\"Jacob UpCloud\"}] (the runner reads the synced mailbox itself for a mail from that sender since the loop started; use it for 'wait for an email from X', with scope mail_search + send_notification). The runner checks these itself before accepting DONE; when they all pass the loop is done." },
        exit_predicate: {
          type: 'object',
          description: 'Server-evaluated exit check bound to an EXTERNAL observable (not the model transcript). kind=http {url, expect_status?, body_contains?}; kind=tool {tool, input?, expect:{path, equals|contains|exists}}; kind=assert {tool, input?} (passes on success and exit_code 0); kind=llm {} (fuzzy goal judged by the goal evaluator).',
          properties: {
            kind: { type: 'string', enum: ['http', 'tool', 'assert', 'llm'] },
            url: { type: 'string' },
            expect_status: { type: 'number' },
            body_contains: { type: 'string' },
            tool: { type: 'string', description: 'kind=tool or kind=assert only: the tool whose result is checked. Not the tools the loop may use (that is capability_scope); an http predicate has no tool.' },
            input: { type: 'object' },
            expect: { type: 'object' }
          },
          required: ['kind']
        },
        auto_start: { type: 'boolean', description: 'If true (default), immediately start decomposition, auto-approve the plan, and begin execution. Set false to create in pending state for manual review.' },
        auto_approve: { type: 'boolean', description: 'If true (default when auto_start is true), automatically approve the decomposed plan so execution begins immediately. Set false to pause at the plan review stage.' }
      },
      required: ['title', 'description']
    },
    execute: async (input, ctx) => {
      try {
        const tasksUrl = `http://${process.env.TASKS_HOST || 'tasks'}:${process.env.TASKS_PORT || '3104'}`;
        const orgId = ctx?.orgId;
        const userId = ctx?.userId;
        if (!orgId) return { success: false, error: 'No organization context — cannot create objective' };

        let teamId = input.team_id;

        // Smart team selection: if no team_id, pick the best match
        if (!teamId) {
          try {
            const teamsRes = await fetch(`${tasksUrl}/api/teams`, {
              headers: {
                'Content-Type': 'application/json',
                'X-Org-Id': orgId,
                'X-User-Id': userId || '',
                'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '',
              },
              signal: AbortSignal.timeout(10000),
            });
            if (teamsRes.ok) {
              const teamsBody = await teamsRes.json();
              // /api/teams returns either a bare array (legacy) or { teams: [...] }
              const teams = Array.isArray(teamsBody) ? teamsBody : (teamsBody?.teams || []);
              if (teams.length > 0) {
                // AT-6: Score teams by keyword overlap + performance data
                const query = `${input.title} ${input.description}`.toLowerCase();
                let bestTeam = null;
                let bestScore = 0;

                // Fetch performance data if available
                let perfData = {};
                try {
                  for (const team of teams) {
                    const perfRes = await fetch(`${tasksUrl}/api/teams/${team.id}/performance`, {
                      headers: { 'X-Org-Id': orgId, 'X-User-Id': userId || '', 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' },
                      signal: AbortSignal.timeout(5000),
                    });
                    if (perfRes.ok) {
                      const data = await perfRes.json();
                      const agents = data.agents || [];
                      const avgScore = agents.length > 0 ? agents.reduce((s, a) => s + a.score, 0) / agents.length : 0;
                      const avgSuccess = agents.length > 0 ? agents.reduce((s, a) => s + a.successRate, 0) / agents.length : 0;
                      perfData[team.id] = { avgScore, avgSuccess, taskCount: agents.reduce((s, a) => s + a.taskCount, 0) };
                    }
                  }
                } catch { /* performance data optional */ }

                for (const team of teams) {
                  // Keyword relevance score (0-20)
                  const teamText = `${team.name || ''} ${team.description || ''} ${(team.manifest?.description || '')}`.toLowerCase();
                  const allDomains = (team.manifest?.members || []).flatMap(m => m.domains || []);
                  const words = [...teamText.split(/\s+/).filter(w => w.length > 3), ...allDomains];
                  let keywordScore = 0;
                  for (const word of words) {
                    if (query.includes(word.toLowerCase())) keywordScore++;
                  }
                  keywordScore = Math.min(keywordScore, 20);

                  // Performance score (0-30) — from learning router data
                  const perf = perfData[team.id];
                  let perfScore = 0;
                  if (perf && perf.taskCount > 5) {
                    perfScore = Math.round(perf.avgSuccess * 20 + (perf.avgScore / 100) * 10);
                  }

                  // Size match (0-5) — complexity heuristic
                  const memberCount = (team.manifest?.members || []).length;
                  const queryLen = query.split(/\s+/).length;
                  let sizeScore = 0;
                  if (queryLen < 15 && memberCount <= 8) sizeScore = 5;
                  else if (queryLen >= 15 && queryLen < 30 && memberCount > 5 && memberCount <= 12) sizeScore = 5;
                  else if (queryLen >= 30 && memberCount > 10) sizeScore = 5;

                  const totalScore = keywordScore + perfScore + sizeScore;
                  if (totalScore > bestScore) {
                    bestScore = totalScore;
                    bestTeam = team;
                  }
                }
                if (bestTeam) {
                  teamId = bestTeam.id;
                  const perf = perfData[bestTeam.id];
                  console.log(`[orchestrate_objective] Auto-selected team "${bestTeam.name}" (score: ${bestScore}${perf ? `, perf: ${perf.avgSuccess.toFixed(2)}` : ''}) for objective "${input.title}"`);
                }
              }
            }
          } catch (err) {
            console.warn(`[orchestrate_objective] Team auto-selection failed, proceeding without team: ${err.message}`);
          }
        }

        // Build objective payload
        const constraints = input.constraints || {};
        const payload = {
          title: input.title.slice(0, 200),
          description: (input.description || '').slice(0, 5000),
          max_tokens: constraints.max_tokens || 100000,
          max_tool_calls: constraints.max_tool_calls || 50,
          max_duration_ms: (constraints.max_duration_seconds || 600) * 1000,
          checkpoint_after_each_task: constraints.checkpoint_after_each_task || false,
        };
        if (teamId) payload.team_id = teamId;

        // QLOOP-ENGINE P1: pass the loop/goal fields through to the objectives
        // route (which already validates + clamps them). Omitted => unchanged.
        if (input.execution_mode !== undefined) payload.execution_mode = input.execution_mode;
        if (input.capability_scope !== undefined) payload.capability_scope = input.capability_scope;
        if (input.max_iterations !== undefined) payload.max_iterations = input.max_iterations;
        if (typeof input.goal_condition === 'string' && input.goal_condition.trim()) payload.goal_condition = input.goal_condition;
        if (input.exit_predicate !== undefined) {
          const p = input.exit_predicate;
          const kinds = ['http', 'tool', 'assert', 'llm'];
          let perr = null;
          if (!p || typeof p !== 'object' || Array.isArray(p) || !kinds.includes(p.kind)) perr = `exit_predicate.kind must be one of ${kinds.join(', ')}`;
          else if (p.kind === 'http' && !(typeof p.url === 'string' && /^https?:\/\//i.test(p.url))) perr = 'exit_predicate.url must be an http(s) URL';
          else if ((p.kind === 'tool' || p.kind === 'assert') && !(typeof p.tool === 'string' && p.tool)) perr = `exit_predicate.tool is required for kind ${p.kind}`;
          if (perr) return { success: false, error: perr };
          payload.metadata = { exit_predicate: p };
          if (!payload.goal_condition) payload.goal_condition = `Exit predicate satisfied (${p.kind})`;
        }

        // OBJECTIVES-CHAT: so the creator hears back. notify.slot is the slot the caller's window holds (verified by the
        // server from the turn, never model input) and chat.conversation_id lets the conversation's next turn mention the
        // finish. Merged beside any exit_predicate set above.
        {
          const _slot = (() => { try { return require('./slotTools.js').heldSlotForTurn(ctx); } catch { return null; } })();
          const _conv = typeof (ctx && (ctx.conversationId || ctx.session_id)) === 'string' ? (ctx.conversationId || ctx.session_id) : '';
          if (_slot || _conv) {
            payload.metadata = {
              ...(payload.metadata || {}),
              ...(_slot ? { notify: { slot: _slot } } : {}),
              ...(_conv ? { chat: { conversation_id: _conv } } : {}),
            };
          }
        }

        // QLOOP (2026-10-25): a loop made from chat must be one the engine can run. Work out the capability_scope when chat
        // left it out, then validate the whole spec BEFORE anything is created or any approval is filed. A failure here is
        // returned plainly and is never retried as a different kind of objective.
        const isLoop = input.execution_mode === 'loop';
        let scopeSource = null;
        let scopeWhy = null;
        // Core-local refusal (tasks 403 code core_local_refused / 503 core_local_unavailable): relay the reason and the admin
        // command verbatim instead of a generic "refused it" (live 2026-10-26: chat answered "I haven't checked").
        const coreLocalNote = (text) => {
          try { const b = JSON.parse(text); if (b && /^core_local_/.test(b.code || '')) return `${b.error}${b.hint ? ` ${b.hint}` : ''}`; } catch { /* not json */ }
          return null;
        };
        // LOOPQ-HALT: what approving the start card really needs on THIS instance (was a hardcoded "with their PIN").
        const approvalRequirement = require('./checkpointApprovalRequirement.js').checkpointApprovalRequirement('before_start', process.env, require('../utils/stepUp.js').orgStepUpSetting(ctx && ctx.orgId));
        const loopFail = (error) => ({
          success: false,
          loop_not_created: true,
          error: `Loop not created: ${error}`,
          guidance: 'Tell the user plainly that the loop was not created and why, and offer the alternative (a planned objective, or a schedule if it is fixed-cadence work). Do not quietly create a planned (dag) objective instead.',
        });
        // QLOOP runner semantics (2026-10-26): until / every_seconds / workspace / done_check are loop-only and validated up front.
        const runnerKeys = ['until', 'every_seconds', 'workspace', 'done_check'].filter((k) => input[k] !== undefined && input[k] !== null);
        if (!isLoop && runnerKeys.length) {
          return { success: false, error: `${runnerKeys.join(', ')} only applies to a loop (execution_mode "loop"); it was not created. Ask for a loop, or drop the field.` };
        }
        if (isLoop) {
          const loopPlan = require('./loopPlan.js');
          const runnerErr = loopPlan.validateRunnerFields({ every_seconds: input.every_seconds, workspace: input.workspace, done_check: input.done_check });
          if (runnerErr) return loopFail(runnerErr);
          if (input.until !== undefined && input.until !== null && (typeof input.until !== 'string' || !input.until.trim())) return loopFail('until must be a non-empty string: what "done" means');
          // LOOPQ-HALT determinism: derive from the HUMAN's own words when this conversation has them, so the model
          // rewording its title/description between attempts cannot move the tool list (live: the same ask gave different
          // lists, and Bash vanished). Falls back to the model's own goal text when there is no human ask on record.
          let scopeText = `${input.title || ''} ${input.description || ''} ${input.goal_condition || ''}`;
          try {
            const humanAsk = require('./directRequestRegistry.js').askFor(ctx?.conversationId || ctx?.session_id, ctx?.orgId);
            if (typeof humanAsk === 'string' && humanAsk.trim() && humanAsk.length <= 2000) scopeText = humanAsk;
          } catch { /* no registry entry: the model's text stands */ }
          let rs = loopPlan.resolveLoopScope({ text: scopeText, exit_predicate: input.exit_predicate, allowedTools: Array.isArray(ctx?.allowedTools) ? ctx.allowedTools : null, given: payload.capability_scope });
          scopeWhy = rs.why;
          // QLOOP mail watch: the human asked to wait for an email, so the runner verifies the arrival itself (done_check) on a
          // cadence, whatever the model wrote; a model-written done_check or every_seconds still wins.
          // The human's words first, then whatever the model wrote (a model rewrite, "Watch X for an email from Y", still counts).
          const modelText = `${input.title || ''}. ${input.description || ''}. ${input.goal_condition || ''}. ${typeof input.until === 'string' ? input.until : ''}`;
          const mailText = [scopeText, modelText].find((t) => loopPlan.detectMailWatch(t));
          const mailWatch = mailText ? loopPlan.detectMailWatch(mailText) : null;
          if (mailWatch) {
            if (!input.done_check) input = { ...input, done_check: [{ kind: 'mail_arrived', from: mailWatch.also && mailWatch.also.length ? [mailWatch.from, ...mailWatch.also] : mailWatch.from, ...(mailWatch.account ? { account: mailWatch.account } : {}) }] };
            if (!input.every_seconds) input = { ...input, every_seconds: 60 };
            // a mail watch is a long wait: the human's stated time, else the longest (72 hours). The model's 600s
            // default is not a time box anyone asked for.
            const mailOnlyCheck = Array.isArray(input.done_check) && input.done_check.length > 0 && input.done_check.every((c) => c && c.kind === 'mail_arrived');
            // only a mail-only done_check may carry the long box; a model-written mixed check keeps the 2 hour loop cap
            payload.max_duration_ms = Math.min(mailOnlyCheck ? Infinity : 7200, loopPlan.mailWatchSeconds(mailText)) * 1000;
            if (!rs.scope.includes('mail_search')) { rs = loopPlan.resolveLoopScope({ text: mailText, given: payload.capability_scope }); scopeWhy = rs.why; }
          }
          payload.metadata = { ...(payload.metadata || {}), scope_why: rs.why };
          payload.capability_scope = rs.scope;
          scopeSource = rs.source;
          if (!payload.goal_condition) payload.goal_condition = String(input.description || input.title || '').trim().slice(0, 2000);
          // The engine's cap is MODEL TURNS, and every tool call is one: chat asked for "3 checks" as max_iterations 3, the
          // loop used its 3 turns on the first fetch attempts and was killed with no result (live 2026-10-25). A loop that
          // fetches or waits gets at least 10 turns (server clamps to 20); a value chat gave above that is kept.
          const waits = payload.capability_scope.some((t) => /^Bash\(sleep/.test(t) || t === 'Monitor');
          const minTurns = waits ? 20 : (payload.capability_scope.includes('WebFetch') ? 10 : 0); // a loop that waits burns turns on the wait itself (live: 10 was spent before check 2)
          if (minTurns && !(Number(payload.max_iterations) >= minTurns)) payload.max_iterations = minTurns;
          // Live 2026-10-25: a 3-check loop ended after check 1 (it ran `sleep 60` in the background and ended its turn, which the
          // engine reads as done). Tell every chat-made loop how a loop finishes.
          // A loop with a done criterion, a cadence or a done check is RUN turn by turn by the engine (loopTurns.js): the criterion
          // is the model's own `until`, else the clause after "until / stop when" in the ask, else (cadence / done_check only) the goal.
          const wantsTurns = (typeof input.until === 'string' && input.until.trim()) || input.every_seconds || input.done_check
            || loopPlan.actionsInScope(payload.capability_scope).length > 0 // an ACTION is carried out by the runner, which only drives turned loops
            || loopPlan.deriveUntil(`${input.title || ''} ${input.description || ''} ${input.goal_condition || ''}`);
          if (wantsTurns) {
            payload.until = (typeof input.until === 'string' && input.until.trim())
              || loopPlan.deriveUntil(`${input.title || ''} ${input.description || ''} ${input.goal_condition || ''}`)
              || payload.goal_condition;
            if (input.every_seconds) {
              payload.every_seconds = input.every_seconds;
              // "every N for M": a turn per tick plus one, bounded by the engine's cap of 20; the time box is what ends it
              const ticks = Math.ceil((payload.max_duration_ms / 1000) / input.every_seconds) + 1;
              payload.max_iterations = Math.min(20, Math.max(Number(payload.max_iterations) || 0, ticks));
            }
            if (input.workspace) payload.workspace = input.workspace;
            if (input.done_check) payload.done_check = input.done_check;
          }
          if (mailWatch) {
            // the runner polls until the time box; model turns are only for the start and the notices
            payload.max_iterations = Math.max(Number(input.max_iterations) || 0, loopPlan.mailWatchTurns(mailWatch));
            payload.capability_scope = rs.scope;
          }
          if (!payload.system_prompt) payload.system_prompt = wantsTurns ? loopPlan.turnedLoopRules(payload.capability_scope, input.every_seconds) : loopPlan.loopRunRules(payload.capability_scope);
          const v = loopPlan.validateLoopSpec({ capability_scope: payload.capability_scope, goal_condition: payload.goal_condition, exit_predicate: input.exit_predicate });
          if (!v.ok) return loopFail(v.error);
        }
        // QLOOP-LIVE: a loop made from chat is watchable by default (per-turn status, MILESTONE lines, error/approval/stall flags);
        // a chat-supplied observe wins. The TUI card and `quox loop watch` render exactly what this sets up.
        if (isLoop) payload.observe = (input.observe && typeof input.observe === 'object' && !Array.isArray(input.observe)) ? input.observe : require('./loopsRoutes.js').CHAT_DEFAULT_OBSERVE;

        // Journey story-a (ev_mvc783pe_cdfd57): with auto-approve OFF the human gate must exist when this tool returns,
        // not be raised later and asynchronously. Ask for the pre-start gate: /start files the checkpoint and its approval
        // item synchronously and returns their ids. (A loop objective keeps its own gate rules.)
        const holdForApproval = input.auto_start !== false && input.auto_approve === false && input.execution_mode !== 'loop';
        if (holdForApproval) payload.require_approval_before_start = true;

        // Create the objective
        const createRes = await fetch(`${tasksUrl}/api/objectives`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Org-Id': orgId,
            'X-User-Id': userId || '',
            'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15000),
        });
        const createText = await createRes.text();
        if (!createRes.ok) {
          if (isLoop && coreLocalNote(createText)) return { ...loopFail(coreLocalNote(createText)), guidance: 'Tell the user exactly this reason and the admin command, verbatim. Do not say you have not checked: this is the answer.' };
          if (isLoop) return loopFail(`the objective service refused it (${createRes.status} ${createText.slice(0, 300)})`);
          return { success: false, error: `Failed to create objective: ${createRes.status} ${createText}` };
        }

        let objective;
        try { objective = JSON.parse(createText); } catch { objective = {}; }
        const objectiveId = objective.id || objective.objective_id;

        // Default auto_start to true for chat-initiated objectives
        const autoStart = input.auto_start !== false;
        // A loop objective's pre-start approval is the human gate (goal, budget,
        // capability_scope): never auto-approve it from the agent surface.
        const autoApprove = input.auto_approve !== false && autoStart && input.execution_mode !== 'loop';
        const serviceHeaders = {
          'Content-Type': 'application/json',
          'X-Org-Id': orgId,
          'X-User-Id': userId || '',
          'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '',
        };

        // Auto-start: kick off decomposition
        if (autoStart && objectiveId) {
          try {
            const startRes = await fetch(`${tasksUrl}/api/objectives/${objectiveId}/start`, {
              method: 'POST',
              headers: serviceHeaders,
              body: JSON.stringify(holdForApproval ? {} : { skip_checkpoint: true }),
              signal: AbortSignal.timeout(15000),
            });
            if (startRes.ok && holdForApproval) {
              let started = {};
              try { started = JSON.parse(await startRes.text()); } catch { started = {}; }
              if (started && started.status === 'awaiting_approval') {
                const itemId = started.inbox_item_id || null;
                return {
                  success: true,
                  objective_id: objectiveId,
                  title: input.title,
                  status: 'awaiting_approval',
                  task_count: 0,
                  team_id: teamId || null,
                  auto_approve: false,
                  started: false,
                  checkpoint_id: started.checkpoint_id || null,
                  inbox_item_id: itemId,
                  approval_id: itemId,
                  message: `Objective "${input.title}" created and held for a human. It has NOT started: approval item ${itemId || '(being raised; it will appear in the Approvals inbox)'} must be approved by a person before anything runs. ${approvalRequirement.text} Tell the user it is waiting for their approval, and state that requirement exactly, no more and no less.`,
                  approval_requirement: approvalRequirement,
                  links: { mission_control: '/mission-control?tab=objectives' },
                  advisory: null,
                };
              }
            }
            if (!startRes.ok) {
              const startErr = await startRes.text();
              if (isLoop && coreLocalNote(startErr)) return { ...loopFail(coreLocalNote(startErr)), objective_id: objectiveId, guidance: 'Tell the user exactly this reason and the admin command, verbatim. Do not say you have not checked: this is the answer.' };
              if (isLoop) return { ...loopFail(`it was created as ${objectiveId} but could not be started (${startRes.status} ${startErr.slice(0, 300)}), so no approval was raised`), objective_id: objectiveId };
              return {
                success: true,
                objective_id: objectiveId,
                title: input.title,
                status: 'pending',
                task_count: 0,
                team_id: teamId || null,
                message: `Objective "${input.title}" created but auto-start failed (${startRes.status}): ${startErr}. Start it manually from Mission Control.`,
                links: {
                  mission_control: '/mission-control?tab=objectives',
                },
                advisory: null,
              };
            }

            if (isLoop) {
              let started = {};
              try { started = JSON.parse(await startRes.text()); } catch { started = {}; }
              const itemId = started.inbox_item_id || null;
              return {
                success: true,
                objective_id: objectiveId,
                title: input.title,
                execution_mode: 'loop',
                status: started.status || 'awaiting_approval',
                started: false,
                auto_approve: false,
                capability_scope: payload.capability_scope,
                scope_source: scopeSource,
                scope_why: scopeWhy,
                goal_condition: payload.goal_condition,
                checkpoint_id: started.checkpoint_id || null,
                inbox_item_id: itemId,
                approval_id: itemId,
                message: `Loop "${input.title}" created and validated. It has NOT started: approval item ${itemId || '(being raised; it will appear in the Approvals inbox)'} must be approved by a person first. ${approvalRequirement.text} The loop may use only: ${payload.capability_scope.join(', ')}.${Array.isArray(scopeWhy) && scopeWhy.length ? ` Why each tool is in or out: ${scopeWhy.map((w) => `${w.tool}: ${w.why}${w.in ? '' : ' (not included)'}`).join('; ')}.` : ''} Tell the user it is waiting for their approval, and state that requirement exactly, no more and no less.`,
                approval_requirement: approvalRequirement,
                links: { mission_control: '/mission-control?tab=objectives' },
                advisory: null,
              };
            }

            // Auto-approve: fire-and-forget in background (don't block the chat response).
            // OBJ-2: deadline raised 60s → 600s. Real-world decomposer LLM calls
            // for non-trivial objectives (Dirty Frag sweep took >3min on 2026-05-10)
            // routinely exceed 60s. On 2026-05-10 a stranded objective stayed in
            // 'decomposed' forever because the loop exited 22 polls before the
            // decomposer finished. The OBJ-1 banner now surfaces stranded plans,
            // but the deadline bump is the actual fix — 10 min covers virtually
            // every legitimate decomposer runtime. On timeout we log a warning
            // (previously silent), so an operator can spot stragglers in logs.
            if (autoApprove) {
              (async () => {
                const AUTO_APPROVE_DEADLINE_MS = 600000; // 10 min
                const pollStart = Date.now();
                let approved = false;
                let lastStatus = null;
                try {
                  while (Date.now() - pollStart < AUTO_APPROVE_DEADLINE_MS) {
                    await new Promise(r => setTimeout(r, 2000));
                    const statusRes = await fetch(`${tasksUrl}/api/objectives/${objectiveId}`, {
                      headers: serviceHeaders, signal: AbortSignal.timeout(5000),
                    });
                    if (!statusRes.ok) continue;
                    const d = await statusRes.json();
                    lastStatus = d.status;
                    if (d.status === 'decomposed') {
                      await fetch(`${tasksUrl}/api/objectives/${objectiveId}/approve-plan`, {
                        method: 'POST', headers: serviceHeaders, signal: AbortSignal.timeout(10000),
                      });
                      approved = true;
                      console.log(`[orchestrate_objective] Auto-approved: "${input.title}" (${(d.tasks || []).length} tasks)`);
                      break;
                    }
                    if (['running', 'completed', 'failed'].includes(d.status)) break;
                  }
                  if (!approved && !['running', 'completed', 'failed'].includes(lastStatus)) {
                    const elapsedMin = Math.round((Date.now() - pollStart) / 60000);
                    console.warn(`[orchestrate_objective] Auto-approve TIMED OUT after ${elapsedMin}min for objective ${objectiveId} ("${input.title}") — last status: ${lastStatus || 'unknown'}. Surface in Mission Control "Plans Awaiting Approval" banner for manual approval.`);
                  }
                } catch (e) { console.warn(`[orchestrate_objective] Background auto-approve error for ${objectiveId}: ${e.message}`); }
              })(); // fire and forget — don't await
            }

            // Return immediately: the objective is decomposing in the background. The reply says what was asked
            // (journey story-a 2026-10-17: auto-approve OFF still replied "will auto-approve"; the branch below was
            // unreachable).
            if (autoApprove) {
              return {
                success: true,
                objective_id: objectiveId,
                title: input.title,
                status: 'decomposing',
                task_count: 0,
                team_id: teamId || null,
                auto_approve: true,
                started: true,
                message: `Objective "${input.title}" created and decomposition started. It will auto-approve and run when the plan is ready. IMPORTANT: When the objective completes, use get_objective_results to fetch and present the full report to the user.`,
                links: {
                  mission_control: '/mission-control?tab=objectives',
                  opsdeck: `/opsdeck?objective=${objectiveId}`,
                },
                advisory: null,
              };
            }

            // Auto-start without auto-approve: the plan waits for a human
            return {
              success: true,
              objective_id: objectiveId,
              title: input.title,
              status: 'decomposing',
              task_count: 0,
              team_id: teamId || null,
              auto_approve: false,
              started: false,
              // WORKER2 rerun (ev_mvc6jbvr_c603da): "decomposition started" read as "I started it"; it has not
              message: `Objective "${input.title}" created and is being planned. It has NOT started: auto-approve is off, so nothing runs until a human reviews and approves the plan (Mission Control, Plans Awaiting Approval). Tell the user it is waiting for their plan approval.`,
              links: {
                mission_control: '/mission-control?tab=objectives',
              },
              advisory: null,
            };
          } catch (err) {
            return {
              success: true,
              objective_id: objectiveId,
              title: input.title,
              status: 'pending',
              task_count: 0,
              team_id: teamId || null,
              message: `Objective "${input.title}" created but auto-start timed out: ${err.message}. Start it manually from Mission Control.`,
              links: {
                mission_control: '/mission-control?tab=objectives',
              },
              advisory: null,
            };
          }
        }

        // No auto-start — pending state
        return {
          success: true,
          objective_id: objectiveId,
          title: input.title,
          status: 'pending',
          task_count: 0,
          team_id: teamId || null,
          message: `Objective "${input.title}" created in pending state.${teamId ? ` Assigned to team ${teamId}.` : ''} Review and start it from Mission Control.`,
          links: {
            mission_control: '/mission-control?tab=objectives',
          },
          advisory: null,
        };
      } catch (err) {
        return { success: false, error: `Failed to orchestrate objective: ${err.message}` };
      }
    }
  },

  get_objective_results: {
    name: 'get_objective_results',
    description: 'Fetch the results of a completed objective. Returns task results, agent outputs, tools used, and execution summary. Use this after an objective completes to retrieve and present the actual findings.',
    input_schema: {
      type: 'object',
      properties: {
        objective_id: { type: 'string', description: 'The objective ID to fetch results for' },
      },
      required: ['objective_id']
    },
    execute: async (input, ctx) => {
      try {
        const tasksUrl = `http://${process.env.TASKS_HOST || 'tasks'}:${process.env.TASKS_PORT || '3104'}`;
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context' };

        const headers = {
          'X-Org-Id': orgId,
          'X-User-Id': ctx?.userId || '',
          'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '',
        };

        const res = await fetch(`${tasksUrl}/api/objectives/${input.objective_id}`, {
          headers,
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) return { success: false, error: `Failed to fetch objective: ${res.status}` };

        const obj = await res.json();
        const tasks = obj.tasks || [];
        const completed = tasks.filter(t => t.status === 'completed');
        const failed = tasks.filter(t => t.status === 'failed');

        // Build a readable report from task results
        const taskResults = tasks.map(t => ({
          title: t.title,
          agent: t.agent_id,
          status: t.status,
          result: t.result || null,
          duration_ms: t.duration_ms || 0,
          tokens_used: t.tokens_used || 0,
        }));

        // Combine all results into one summary
        const combinedResults = completed
          .filter(t => t.result)
          .map(t => `### ${t.title} (${t.agent_id})\n${t.result}`)
          .join('\n\n---\n\n');

        return {
          success: true,
          objective_id: input.objective_id,
          title: obj.title,
          status: obj.status,
          task_count: obj.task_count,
          tasks_completed: obj.tasks_completed,
          tasks_failed: obj.tasks_failed,
          execution_id: obj.quoxflow_execution_id,
          combined_report: combinedResults || 'No results available',
          tasks: taskResults,
        };
      } catch (err) {
        return { success: false, error: `Failed to fetch results: ${err.message}` };
      }
    }
  },

  create_workflow: {
    name: 'create_workflow',
    description: 'Create a new workflow via QuoxFlow. For simple workflows, specify name + trigger (+ schedule for cron). For advanced workflows, provide full nodes and edges arrays. Node types: trigger:webhook, trigger:schedule, trigger:event, notification:deliver, human:task, flow:condition, flow:switch, flow:loop, flow:parallel, flow:merge, call (a plain HTTP request, no AI: config { url, method: \'GET\' }; its output is { status, statusText, headers, data }, so the next step reads the HTTP status code as input.status; a 4xx/5xx answer fails the step), data:transform, data:set, data:aggregate, error:try, error:catch, error:throw, util:wait, util:log, util:subworkflow. To reach a person, add a delivering step: notification:deliver { title, message, priority? } files an item in the user inbox and does not pause; human:task { title, message } asks them and waits for a response; a call step posts to a real endpoint they own. A trigger-only or log-only workflow cannot deliver a reminder or notification (util:log only writes the run log), so for "remind me every Monday" use trigger:schedule -> notification:deliver; a reminder with no delivering step is refused. If a workflow you created is wrong (missing trigger, wrong step), repair it in place with update_workflow on the same id, not delete_workflow and create_workflow again: delete is held for approval and is only for removing a workflow. To use an earlier step\'s output in a later step\'s text (a notification:deliver or human:task title or message), write ${nodes.<nodeId>.output.<field>}; the step just before is also ${input.<field>}. Example: call step id c1, then notification:deliver message "quox.ai answered ${nodes.c1.output.status}" delivers "quox.ai answered 200". After a test run, check the delivered text holds the real value before saying it worked. A new workflow is NOT armed (owner decision 2026-11-05): its schedule, webhook or event trigger is armed on create only when activate is true. Set activate true ONLY when the user explicitly asked in this turn to schedule it, turn it on, switch it on or arm it (e.g. "make a weekday 8am workflow and turn it on"); a plain "make a weekday 8am workflow" leaves activate out and the workflow is created NOT active. When the result says active false, tell the user it was created but is NOT active and will not run on its own, and offer to arm it: if they say "turn it on", call activate_workflow. The result carries active, next_run_at and state: report those as they are (active or not, when it next runs), never say it needs activating when active is true.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Workflow name' },
        description: { type: 'string', description: 'What this workflow does' },
        trigger: { type: 'string', enum: ['schedule', 'webhook', 'manual', 'event'], description: 'How the workflow is triggered. Auto-generates a trigger node if nodes array is not provided.' },
        schedule: { type: 'string', description: 'Cron expression for schedule triggers (e.g. "0 8 * * *")' },
        event_pattern: { type: 'string', description: 'Event intent pattern for event triggers (e.g. "ops.approval.*")' },
        nodes: { type: 'array', items: { type: 'object' }, description: 'Full node definitions. Each node: { id, type, name?, config }. If provided with edges, these are sent as given; include the trigger node (e.g. trigger:schedule { expression }). If they hold no trigger node, the trigger param\'s trigger (with its schedule) is added and wired to the first steps, so a scheduled workflow never loses its schedule.' },
        edges: { type: 'array', items: { type: 'object' }, description: 'Edge definitions connecting nodes. Each edge: { source, target, condition? }. Required when providing custom nodes.' },
        activate: { type: 'boolean', description: 'Arm the workflow now: register its schedule, webhook or event trigger so it runs on its own. Default: false. Set true ONLY when the user explicitly asked this turn to schedule it, turn it on, switch it on or arm it. A plain "make a workflow" request leaves this out: the workflow is created NOT active, and when the user later says "turn it on" you call activate_workflow.' },
        deploy: { type: 'boolean', description: 'Older alias of activate (same meaning). Prefer activate.' },
        settings: { type: 'object', description: 'Optional workflow settings: { timezone, errorBehavior, timeout, saveEvidence }' }
      },
      required: ['name', 'trigger']
    },
    execute: async (input, ctx) => {
      try {
        const quoxflowUrl = QUOXFLOW_URL;
        const authToken = ctx?.token;
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';

        // Generate a unique workflow ID
        const workflowId = input.id || `wf-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
        // QUOXON update_workflow gate: QuoxFlow's POST UPSERTS on an existing same-org id, so a caller-chosen id would
        // turn create into an unheld whole-graph replace of a workflow it never made. Create only ever creates.
        if (input.id) {
          const probe = await fetch(`${quoxflowUrl}/api/workflows/${encodeURIComponent(workflowId)}`, {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
              ...(authToken ? { 'Authorization': `Bearer ${authToken}` } : {}),
              ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
              ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
            }
          });
          if (probe.ok) {
            return { success: false, error_code: 'workflow_exists', error: `A workflow with id ${workflowId} already exists. Nothing was created or changed. To change it, use update_workflow on that id (held for approval unless you created it in this conversation); to make a new one, call create_workflow without an id.` };
          }
          if (probe.status !== 404) {
            return { success: false, error_code: 'workflow_id_unverified', error: `Could not check whether workflow id ${workflowId} is free (QuoxFlow returned ${probe.status}). Nothing was created. Call create_workflow without an id.` };
          }
        }

        // Determine nodes and edges
        let nodes = input.nodes || [];
        let edges = input.edges || [];

        // If user provided full nodes+edges, use them directly
        // Otherwise auto-generate trigger node from trigger/schedule params
        const buildTriggerNode = () => {
          const triggerId = `trigger-${input.trigger}`;
          if (input.trigger === 'schedule') {
            return { id: triggerId, type: 'trigger:schedule', name: 'Schedule Trigger', config: { expression: input.schedule || '0 * * * *', timezone: 'UTC' } };
          } else if (input.trigger === 'webhook') {
            const safeName = (input.name || 'workflow').toLowerCase().replace(/[^a-z0-9-]/g, '-').substring(0, 40);
            return { id: triggerId, type: 'trigger:webhook', name: 'Webhook Trigger', config: { path: `/${safeName}`, method: 'POST' } };
          } else if (input.trigger === 'event') {
            return { id: triggerId, type: 'trigger:event', name: 'Event Trigger', config: { pattern: input.event_pattern || '*' } };
          }
          return null;
        };
        let triggerAdded = false;
        if (nodes.length === 0 && input.trigger && input.trigger !== 'manual') {
          const t = buildTriggerNode();
          if (t) nodes = [t];
        } else if (nodes.length > 0 && input.trigger && input.trigger !== 'manual'
          && !nodes.some((n) => n && typeof n.type === 'string' && n.type.startsWith('trigger:'))) {
          // QUOXON 2026-11-16 (journey-onboard-contact-followup-v2): the retry after a workflow_cannot_deliver refusal sent
          // nodes [notification:deliver] with trigger 'schedule' + a cron, and the trigger was silently dropped, so a
          // "every Monday at 9am" reminder was created with no schedule. Keep the asked-for trigger: add it and wire it to
          // every step that has no incoming edge.
          const t = buildTriggerNode();
          if (t) {
            let tid = t.id;
            while (nodes.some((n) => n && n.id === tid)) tid = `${tid}-1`;
            t.id = tid;
            const targeted = new Set(edges.map((e) => e && e.target));
            const roots = nodes.filter((n) => n && n.id && !targeted.has(n.id));
            nodes = [t, ...nodes];
            edges = [...roots.map((n) => ({ source: tid, target: n.id })), ...edges];
            triggerAdded = true;
          }
        }

        // A reminder or notification needs a step that DELIVERS (a call to a real endpoint); a trigger-only or
        // log-only workflow fires and reaches no one, so it is refused rather than presented as a reminder (2026-10-17).
        const asksToDeliver = /\b(remind|reminder|notify me|notify (the|my) |send me|message me|email me|alert me|ping me|tell me|let me know)/i.test(`${input.name || ''} ${input.description || ''}`);
        // Delivering steps: notification:deliver (inbox item, proven live 2026-10-17), human:task (asks and waits), call (a real endpoint).
        const delivers = nodes.some((n) => n && typeof n.type === 'string' && (n.type === 'call' || n.type.startsWith('call:') || n.type === 'notification:deliver' || n.type === 'human:task'));
        const actionSteps = nodes.filter((n) => n && typeof n.type === 'string' && !n.type.startsWith('trigger:'));
        if (asksToDeliver && !delivers) {
          const keep = input.trigger === 'schedule'
            ? ` Keep the schedule: call create_workflow again with the same trigger 'schedule' and schedule '${input.schedule || '0 * * * *'}', and nodes that include the trigger:schedule node { expression: '${input.schedule || '0 * * * *'}' } wired by an edge to the notification:deliver step. Do not drop the trigger.`
            : (input.trigger && input.trigger !== 'manual' ? ` Keep the ${input.trigger} trigger: call create_workflow again with the same trigger, and nodes that include its trigger:${input.trigger} node wired to the delivering step. Do not drop the trigger.` : '');
          return { success: false, error_code: 'workflow_cannot_deliver', error: 'This workflow cannot deliver a reminder or notification: it has no delivering step (util:log only writes the run log). Nothing was created. Add a notification:deliver step { title, message } after the trigger to put an item in the user\'s inbox (or human:task to ask them, or a call step to an endpoint they own), then create it again.' + keep };
        }

        // Owner decision 2026-11-05: create never arms unless the user explicitly asked (activate, or its old alias deploy).
        const activate = input.activate === true || input.deploy === true;
        const payload = {
          id: workflowId,
          name: input.name,
          description: input.description || '',
          nodes,
          edges,
          activate,
          ...(input.settings ? { settings: input.settings } : {}),
          metadata: {
            created_by: ctx?.userId || 'agent',
            org_id: ctx?.orgId || null,
            trigger_type: input.trigger
          }
        };

        const res = await fetch(`${quoxflowUrl}/api/workflows`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(authToken ? { 'Authorization': `Bearer ${authToken}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          },
          body: JSON.stringify(payload)
        });
        if (!res.ok) return { success: false, error: `QuoxFlow API returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        // QUOXON update_workflow gate: this conversation owns this fresh draft (server-side record, see chatWorkflowDrafts).
        chatWorkflowDrafts.recordCreated(ctx?.orgId || null, data.data?.id || data.id || workflowId, ctx);
        return {
          success: true,
          ...(actionSteps.length === 0 ? { warning: 'This workflow has a trigger and no steps: it fires and does nothing until steps are added.' } : {}),
          ...(triggerAdded ? { trigger_added: `The nodes you sent had no trigger node, so the asked-for ${input.trigger} trigger${input.trigger === 'schedule' ? ` (${input.schedule || '0 * * * *'} UTC)` : ''} was added and wired to the first step.` } : {}),
          workflow_id: data.data?.id || data.id || workflowId,
          name: input.name,
          trigger: input.trigger,
          nodes_count: nodes.length,
          ...workflowStateFields(data.data || data, { created: true }),
          message: `Created workflow "${input.name}" (${workflowId})`
        };
      } catch (err) {
        return { success: false, error: `Failed to create workflow: ${err.message}` };
      }
    }
  },

  send_notification: {
    name: 'send_notification',
    // QUOXTRUST C2/WP2: external effect with its OWN in-execute ledger hooks
    // (claim/dispatch/resolve at the adapter boundary) — the choke must not double-claim.
    externalEffect: true,
    selfLedgers: true,
    description: 'Send a notification through a supported channel: slack, telegram, email, or inbox. Routes through CoreComms endpoints.',
    input_schema: {
      type: 'object',
      properties: {
        channel: { type: 'string', enum: ['slack', 'telegram', 'email', 'inbox'], description: 'Delivery channel' },
        recipient: { type: 'string', description: 'Target: email address, Slack channel, Telegram chat ID, or user ID for inbox' },
        title: { type: 'string', description: 'Message subject/title' },
        message: { type: 'string', description: 'Notification body text' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'], description: 'Priority level' }
      },
      required: ['channel', 'recipient', 'message']
    },
    execute: async (input, ctx) => {
      try {
        // Route through inbox for inbox channel (uses same API as create_inbox_item)
        if (input.channel === 'inbox') {
          const authToken = ctx?.token;
          const baseUrl = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
          const orgId = ctx?.orgId;
          if (!orgId) return { success: false, error: 'No organization context' };
          const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
          // A service-driven caller (the core-local loop runner) carries no user JWT: the user route answers 401 to it
          // (live 2026-10-26, the loop's final notice). Use the service-key internal route, as create_inbox_item does.
          // VULCAN FND_01M7EBKGGYABCE0T6SWBGS5XJN: so does a CLI-tools turn, whose ctx.token is the per-turn tools
          // token (aud quox:tools-execute). Auth refuses that token on the user inbox route, which can file
          // approval cards, and it must never be sent there. The aud is only READ here to pick the route (no
          // trust is placed in it); a real user bearer keeps the user route below. On this path the notice is
          // always kind 'info' and only these fields are sent, so no approval kind or field can be set.
          if (!authToken || isTurnToolsToken(authToken)) {
            if (!serviceKey) return { success: false, error: 'Inbox API refused: no user token and no internal service key to send the notice with' };
            const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
            const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
            const ires = await fetch(`${baseUrl}/api/internal/orgs/${orgId}/inbox`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey },
              body: JSON.stringify({
                title: input.title || 'Notification',
                body_md: input.message,
                kind: 'info',
                priority: PRIORITIES.includes(input.priority) ? input.priority : 'normal',
                assignee_user_id: (typeof input.recipient === 'string' && ULID.test(input.recipient)) ? input.recipient : null,
                // quox#638 visibility: the same attribution create_inbox_item records
                created_by_user_id: ctx?.userId || null,
                aee_correlation_id: ctx?.session_id || null,
                payload: { source: 'agent', source_agent: ctx?.agentId || 'quox' }
              })
            });
            if (!ires.ok) return { success: false, error: `Inbox API returned ${ires.status}` };
            return { success: true, channel: 'inbox', message: `Notification sent to inbox for ${input.recipient}` };
          }
          const res = await fetch(`${baseUrl}/api/orgs/${orgId}/inbox`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}), ...(serviceKey ? { 'X-API-Key': serviceKey } : {}) },
            body: JSON.stringify({
              title: input.title || 'Notification',
              body_md: input.message,
              kind: 'info',
              priority: input.priority || 'normal',
              assignee_id: input.recipient,
              source: 'agent',
              source_agent: ctx?.agentId || 'quox'
            })
          });
          if (!res.ok) return { success: false, error: `Inbox API returned ${res.status}` };
          return { success: true, channel: 'inbox', message: `Notification sent to inbox for ${input.recipient}` };
        }

        // QUOXTRUST (FND_01M3CMZZD5YWVSXAF5Y5YWVSXA): external channels (email/slack/
        // telegram) are egress with an agent-supplied recipient — the alternate route
        // around email_send's approval gate. Gate them the same way: propose, a human
        // approves the exact channel/recipient/message, then it sends. The inbox branch
        // above returns first, so internal inbox notifications are NOT gated.
        // send_notification is in AGENT_ALWAYS_PROPOSE_TOOLS.
        return await withApprovalGate('send_notification', input, async () => {
          const { sendNotification } = require('./notificationService');
          // QUOXTRUST T3 — durable execution intent for the external send (only
          // slack/telegram/email reach here; the inbox branch returned above).
          // Same contract as email_send: no dispatch without durable intent,
          // crash → outcome_unknown on reconcile, never a blind resend.
          // C2 rule 4 (WP2): null ledger store REFUSES an external send — the
          // same contract as the choke gate (unavailable is not absent); digest
          // upgraded to the C3 effect identity so intent and evidence join.
          if (!_executionLedgerDb) {
            return { success: false, error: 'execution_ledger_unavailable', detail: 'send_notification is an external effect and cannot run without durable intent (fail-closed, C2 rule 1)' };
          }
          let intentId = null;
          {
            try {
              intentId = _executionLedger.claim(_executionLedgerDb, {
                orgId: resolveToolOrgId(ctx, input),
                tool: `send_notification:${input.channel || 'unknown'}`,
                actionDigest: (ctx._canonicalAction && ctx._canonicalAction.effect_id)
                  || _executionLedger.actionDigest({ channel: input.channel, recipient: input.recipient, title: input.title }),
                corr: ctx.corr || ctx.session_id || null,
              });
              _executionLedger.markDispatched(_executionLedgerDb, intentId);
            } catch (ledgerErr) {
              console.error('[agentTools] send_notification execution ledger write failed; failing closed:', ledgerErr.message);
              return { success: false, error: 'execution_ledger_unavailable', detail: 'the durable record could not be written, so this notification was not sent' };
            }
            // WP4.2: this selfLedgers path runs its own claim/resolve outside
            // the choke, so it never got the choke's WP4.1b obligation write —
            // invisible to the reconciler's completeness join on intent_id.
            // Mirror it here, best-effort (never blocks a send already claimed).
            try {
              let _obCommit = null;
              try { _obCommit = ctx._canonicalAction ? actionEvidenceCommitment(ctx._canonicalAction) : null; } catch { _obCommit = null; }
              _executionLedger.recordObligation(_executionLedgerDb, intentId, {
                orgId: resolveToolOrgId(ctx, input),
                tool: `send_notification:${input.channel || 'unknown'}`,
                corr: ctx.corr || ctx.session_id || null,
                ctx: { agentId: ctx.agentId, userId: ctx.userId, orgId: resolveToolOrgId(ctx, input), evidenceSource: 'send_notification' },
                actionCommit: _obCommit,
              });
            } catch (obErr) {
              console.warn(`[agentTools] WP4.2 obligation record failed for send_notification (${intentId}): ${obErr.message}`);
            }
          }
          const ledgerOn = true;
          try {
            const result = await sendNotification({ ...input, orgId: input.orgId || resolveToolOrgId(ctx, input) });
            const _ok = result?.success !== false;
            if (ledgerOn) {
              try { _executionLedger.resolve(_executionLedgerDb, intentId, _ok, _ok ? null : new Error(String(result?.error || 'send failed'))); } catch (_) { /* reconcile covers it */ }
              // WP4.2: settle the obligation on the SAME confirmed exit; no
              // envelope id captured at this site (the reconciler handles
              // delivered-without-envelope-id).
              if (_ok) { try { _executionLedger.markObligationDelivered(_executionLedgerDb, intentId, null); } catch (_) { /* stays owed; boot re-emit surfaces it */ } }
            }
            return result;
          } catch (err) {
            if (ledgerOn) { try { _executionLedger.resolve(_executionLedgerDb, intentId, false, err); } catch (_) { /* reconcile covers it */ } }
            throw err;
          }
        }, ctx);
      } catch (err) {
        return { success: false, error: `Failed to send notification: ${err.message}` };
      }
    }
  },

  // ==========================================================================
  // Org Directory — read-only org tree enumeration (auth service wrapper)
  // ==========================================================================

  org_directory: {
    name: 'org_directory',
    description: 'Who am I, and my orgs: returns `you` (the calling user: user_id, name, email, active org and their role in it; answer who-am-I from this, never from team rosters) plus the scope tree of the caller\'s ACTIVE org (the org they are signed in to, which is what "our org" means): its divisions, departments, teams, and team member rosters (name + role only, capped per team with a truncated flag; use the accompanying counts to answer numerically without needing the full roster). Other orgs the user belongs to are only counted (other_org_count), never named; pass all_orgs: true when the user asks about all their orgs or which orgs they belong to, or org_id for one they name. Read-only. Never returns an organization the calling user is not an active member of, or another org\'s data via org_id — scoping is enforced server-side by the user\'s own bearer token on every underlying fetch. Name people by name, and give an email address only when the user asks for one.',
    input_schema: {
      type: 'object',
      properties: {
        org_id: {
          type: 'string',
          description: 'Optional. Restrict the result to a single organization by ID. Must be an org the calling user already belongs to — an org_id the user has no membership in returns an error, never another org\'s data.'
        },
        all_orgs: {
          type: 'boolean',
          description: 'Optional. Expand every org the calling user belongs to instead of only the active org. Use only when the user asks about all their orgs.'
        }
      },
      required: []
    },
    execute: async (input, ctx) => {
      const MEMBER_CAP = 10; // per-team member roster cap; member_count still reflects the true total
      const TEAM_DETAIL_FETCH_CAP = 40; // safety valve on per-team roster fan-out for very large orgs
      try {
        const authToken = ctx?.token;
        if (!authToken) {
          return { success: false, error: 'No authenticated user session in context — org_directory requires a user auth token to scope results to the calling user.' };
        }
        const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${authToken}` };

        // Scoped by the auth service to req.user.id from this bearer token —
        // this is the same mechanism every org-facing UI page uses, so there
        // is no separate scoping logic to get wrong here.
        const orgsRes = await fetch(`${AUTH_BASE_URL}/orgs`, { headers, signal: AbortSignal.timeout(8000) });
        if (!orgsRes.ok) {
          return { success: false, error: `Auth service returned ${orgsRes.status} listing organizations` };
        }
        const orgsBody = await orgsRes.json();
        let organizations = Array.isArray(orgsBody?.organizations) ? orgsBody.organizations : [];

        // Fail-closed org_id filter: only ever narrows the list the auth
        // service already scoped to this user — never a fresh fetch keyed
        // by a client-supplied org_id, so a guessed/foreign org_id cannot
        // pull another org's data.
        if (input?.org_id) {
          organizations = organizations.filter(o => o.id === input.org_id);
          if (organizations.length === 0) {
            return { success: false, error: `Organization ${input.org_id} not found or not accessible to the current user` };
          }
        }

        // QUOXON-PROOF (quox#821): say who the CALLER is. Without this the model
        // guessed from team rosters and named the org owner for a resident.
        // The caller's own /auth/me (same bearer); context ids if it fails.
        let me = null;
        try {
          const meRes = await fetch(`${AUTH_BASE_URL}/auth/me`, { headers, signal: AbortSignal.timeout(8000) });
          if (meRes.ok) me = (await meRes.json())?.user || null;
        } catch { /* fall back to context below */ }
        const activeOrgId = me?.org?.id || me?.org_id || ctx?.orgId || null;
        const activeOrg = organizations.find(o => o.id === activeOrgId) || null;

        // "Our org" is the org the caller is signed in to: expand that one and
        // only count the rest, so a second membership is never described by
        // name unless the user asks for all orgs or names one. Active org
        // unknown: every membership, as before.
        let otherOrgCount = 0;
        if (!input?.org_id && input?.all_orgs !== true && activeOrg) {
          otherOrgCount = organizations.length - 1;
          organizations = [activeOrg];
        }

        const buildTeamNode = (t, membersByTeamId) => {
          const rawMembers = membersByTeamId.get(t.id) || [];
          const memberCount = t.member_count != null ? t.member_count : rawMembers.length;
          const cappedMembers = rawMembers.slice(0, MEMBER_CAP).map(m => ({
            user_id: m.user_id || m.id || null,
            name: m.display_name || null,
            role: m.role || null
          }));
          return {
            id: t.id,
            name: t.name,
            slug: t.slug,
            member_count: memberCount,
            members: cappedMembers,
            members_truncated: memberCount > cappedMembers.length
          };
        };

        // Full tree, per org the caller belongs to — every fetch below is
        // still made with the caller's own bearer token, so scoping stays
        // server-side even though we now expand every org, not just one.
        const orgTrees = await Promise.all(organizations.map(async (o) => {
          const summary = {
            id: o.id,
            name: o.name,
            slug: o.slug,
            role: o.role,
            plan: o.plan,
            member_count: o.member_count || 0,
            team_count: o.team_count || 0,
            division_count: o.division_count || 0
          };
          try {
            const orgId = o.id;
            const [divRes, deptRes, teamRes, scopeRes] = await Promise.all([
              fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(orgId)}/divisions`, { headers, signal: AbortSignal.timeout(8000) }),
              fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(orgId)}/departments?includeStats=true`, { headers, signal: AbortSignal.timeout(8000) }),
              fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(orgId)}/teams?includeStats=true`, { headers, signal: AbortSignal.timeout(8000) }),
              fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(orgId)}/scopes?flat=true`, { headers, signal: AbortSignal.timeout(8000) })
            ]);
            const failed = [divRes, deptRes, teamRes, scopeRes].find(r => !r.ok);
            if (failed) {
              return { ...summary, tree_error: `Auth service returned ${failed.status} building the org tree for ${orgId}` };
            }

            const divisions = (await divRes.json()).divisions || [];
            const departments = (await deptRes.json()).departments || [];
            const teams = (await teamRes.json()).teams || [];
            const scopes = (await scopeRes.json()).scopes || [];

            // Member rosters — one call per team, capped so a huge org can't
            // fan out unboundedly. Teams beyond the cap keep their member_count
            // (from includeStats) but ship an empty roster.
            const teamsForDetail = teams.slice(0, TEAM_DETAIL_FETCH_CAP);
            const detailBodies = await Promise.all(teamsForDetail.map(t =>
              fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(orgId)}/teams/${encodeURIComponent(t.id)}`, { headers, signal: AbortSignal.timeout(8000) })
                .then(r => (r.ok ? r.json() : null))
                .catch(() => null)
            ));
            const membersByTeamId = new Map();
            teamsForDetail.forEach((t, i) => {
              const members = Array.isArray(detailBodies[i]?.team?.members) ? detailBodies[i].team.members : [];
              membersByTeamId.set(t.id, members);
            });

            // Group teams by the scope they attach to (org, division, or department).
            const teamsByScopeId = new Map();
            for (const t of teams) {
              const list = teamsByScopeId.get(t.attach_scope_id) || [];
              list.push(t);
              teamsByScopeId.set(t.attach_scope_id, list);
            }

            const deptScopeIdByDeptId = new Map();
            const divScopeIdByDivId = new Map();
            for (const s of scopes) {
              if (s.scope_type === 'department') deptScopeIdByDeptId.set(s.ref_id, s.id);
              if (s.scope_type === 'division') divScopeIdByDivId.set(s.ref_id, s.id);
            }
            const orgScope = scopes.find(s => s.scope_type === 'org' && s.ref_id === orgId);

            const departmentsByDivision = new Map();
            for (const d of departments) {
              const list = departmentsByDivision.get(d.division_id) || [];
              list.push(d);
              departmentsByDivision.set(d.division_id, list);
            }

            const assignedScopeIds = new Set();

            const divisionNodes = divisions.map(div => {
              const deptNodes = (departmentsByDivision.get(div.id) || []).map(dept => {
                const deptScopeId = deptScopeIdByDeptId.get(dept.id);
                if (deptScopeId) assignedScopeIds.add(deptScopeId);
                const deptTeams = (teamsByScopeId.get(deptScopeId) || []).map(t => buildTeamNode(t, membersByTeamId));
                return {
                  id: dept.id,
                  name: dept.name,
                  slug: dept.slug,
                  team_count: dept.team_count != null ? dept.team_count : deptTeams.length,
                  member_count: deptTeams.reduce((sum, t) => sum + (t.member_count || 0), 0),
                  teams: deptTeams
                };
              });
              const divScopeId = divScopeIdByDivId.get(div.id);
              if (divScopeId) assignedScopeIds.add(divScopeId);
              const divDirectTeams = (teamsByScopeId.get(divScopeId) || []).map(t => buildTeamNode(t, membersByTeamId));
              return {
                id: div.id,
                name: div.name,
                slug: div.slug,
                member_count: div.member_count || 0,
                department_count: deptNodes.length,
                departments: deptNodes,
                teams: divDirectTeams
              };
            });

            if (orgScope) assignedScopeIds.add(orgScope.id);
            const orgDirectTeams = (orgScope ? (teamsByScopeId.get(orgScope.id) || []) : [])
              .map(t => buildTeamNode(t, membersByTeamId));

            // Fallback bucket: any team whose scope didn't resolve to org/division/
            // department (deleted scope, unexpected scope_type) still surfaces here
            // rather than silently disappearing from the tree.
            const unplacedTeams = teams
              .filter(t => !assignedScopeIds.has(t.attach_scope_id))
              .map(t => buildTeamNode(t, membersByTeamId));

            return {
              ...summary,
              divisions: divisionNodes,
              teams: [...orgDirectTeams, ...unplacedTeams]
            };
          } catch (err) {
            return { ...summary, tree_error: `Failed building org tree: ${err.message}` };
          }
        }));

        const you = {
          user_id: me?.id || ctx?.userId || null,
          name: me?.display_name || null,
          email: me?.email || null,
          active_org_id: activeOrgId,
          active_org_name: me?.org?.name || activeOrg?.name || null,
          active_org_role: me?.org?.role || activeOrg?.role || null,
        };

        return { success: true, you, organizations: orgTrees, other_org_count: otherOrgCount };
      } catch (err) {
        return { success: false, error: `Failed to fetch org directory: ${err.message}` };
      }
    }
  },

  // ==========================================================================
  // Workflow CRUD Tools — QuoxFlow API wrappers
  // ==========================================================================

  list_workflows: {
    name: 'list_workflows',
    description: 'List workflows in QuoxFlow (a page). Returns workflow IDs, names, active status, plus the TRUE total, active_total and inactive_total across all pages: for "how many workflows / how many active" read those, never count the page.',
    input_schema: {
      type: 'object',
      properties: {
        active: { type: 'boolean', description: 'Filter by active status (true/false). Omit for all.' },
        search: { type: 'string', description: 'Find workflows whose id or name contains this text (case-insensitive), across ALL pages. Use this to look up a workflow by name instead of paging.' },
        limit: { type: 'number', description: 'Max results per page (default 20, max 100)' },
        offset: { type: 'number', description: 'Pagination offset (default: 0)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const headers = {
          'Content-Type': 'application/json',
          ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
          ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
          ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
        };
        const get = async (p) => {
          const qs = p.toString() ? `?${p.toString()}` : '';
          const res = await fetch(`${QUOXFLOW_URL}/api/workflows${qs}`, { method: 'GET', headers });
          if (!res.ok) return { error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
          return { body: await res.json() };
        };
        const params = new URLSearchParams();
        if (input.active !== undefined) params.set('active', String(input.active));
        // The engine rejects limit > 100 with a 400.
        if (input.limit) params.set('limit', String(Math.min(100, Math.max(1, Number(input.limit) || 20))));
        if (input.offset) params.set('offset', String(input.offset));
        if (input.search) {
          // Name/id lookup across every page (engine has no name filter). Capped at 10 pages of 100.
          const needle = String(input.search).toLowerCase();
          const matches = []; let total = null;
          for (let off = 0; off < 1000; off += 100) {
            const sp = new URLSearchParams(params); sp.set('limit', '100'); sp.set('offset', String(off));
            const pg = await get(sp);
            if (pg.error) return { success: false, error: pg.error };
            const rows = pg.body?.data || pg.body?.workflows || [];
            if (Number.isFinite(pg.body?.pagination?.total)) total = pg.body.pagination.total;
            for (const w of rows) {
              const nm = w.name || w.definition?.name || '';
              if (String(w.id).toLowerCase().includes(needle) || String(nm).toLowerCase().includes(needle)) {
                matches.push({ id: w.id, name: nm, active: w.active, description: w.description || w.definition?.description, created_at: w.createdAt, updated_at: w.updatedAt });
              }
            }
            if (rows.length < 100 || (total !== null && off + rows.length >= total)) break;
          }
          return { success: true, count: matches.length, matched: matches.length, total, workflows: matches };
        }
        const first = await get(params);
        if (first.error) return { success: false, error: first.error };
        const data = first.body;
        const workflows = data.data || data.workflows || data;
        const list = Array.isArray(workflows) ? workflows : [];
        const total = Number.isFinite(data?.pagination?.total) ? data.pagination.total : null;
        const out = {
          success: true,
          count: list.length,
          workflows: Array.isArray(workflows) ? workflows.map(w => ({
            id: w.id, name: w.name || w.definition?.name, active: w.active,
            description: String(w.description || w.definition?.description || '').slice(0, 160) || undefined,
            created_at: w.createdAt, updated_at: w.updatedAt
          })) : workflows
        };
        if (total !== null) {
          out.total = total;
          out.truncated = (Number(input.offset) || 0) + list.length < total;
          // Active split across ALL pages (one cheap count request), so "how many are active" never means "on this page".
          if (input.active === undefined) {
            const ap = new URLSearchParams({ active: 'true', limit: '1' });
            const act = await get(ap);
            const at = act.body?.pagination?.total;
            if (Number.isFinite(at)) { out.active_total = at; out.inactive_total = total - at; }
          } else if (input.active === true || input.active === 'true') { out.active_total = total; }
        }
        return out;
      } catch (err) {
        return { success: false, error: `Failed to list workflows: ${err.message}` };
      }
    }
  },

  get_workflow: {
    name: 'get_workflow',
    description: 'Get a specific workflow definition by ID. Returns full node/edge graph, settings, and metadata.',
    input_schema: {
      type: 'object',
      properties: {
        workflow_id: { type: 'string', description: 'Workflow ID to retrieve' }
      },
      required: ['workflow_id']
    },
    execute: async (input, ctx) => {
      try {
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const res = await fetch(`${QUOXFLOW_URL}/api/workflows/${encodeURIComponent(input.workflow_id)}`, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });
        if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        return { success: true, workflow: data.data || data };
      } catch (err) {
        return { success: false, error: `Failed to get workflow: ${err.message}` };
      }
    }
  },

  delete_workflow: {
    name: 'delete_workflow',
    description: 'Delete a workflow by ID, only when the user wants it removed. This is permanent, cannot be undone and is held for the user\'s approval. It is not to edit, fix or repair a workflow: change a workflow (including one you just created) in place with update_workflow.',
    input_schema: {
      type: 'object',
      properties: {
        workflow_id: { type: 'string', description: 'Workflow ID to delete' }
      },
      required: ['workflow_id']
    },
    execute: async (input, ctx) => {
      try {
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const res = await fetch(`${QUOXFLOW_URL}/api/workflows/${encodeURIComponent(input.workflow_id)}`, {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });
        if (!res.ok) {
          const body = await res.text();
          // Idempotent delete: an approved replay can land after the workflow was already removed
          // (cleanup ran between the approval being minted and the human approving). Goal state met.
          if (res.status === 404 && /WORKFLOW_NOT_FOUND/.test(body)) {
            return { success: true, alreadyGone: true, message: `Workflow ${input.workflow_id} was already deleted` };
          }
          return { success: false, error: `QuoxFlow returned ${res.status}: ${body}` };
        }
        return { success: true, message: `Deleted workflow ${input.workflow_id}` };
      } catch (err) {
        return { success: false, error: `Failed to delete workflow: ${err.message}` };
      }
    }
  },

  // QUOXON journey-automate-weekday-site-check (ev_mw2xvgfj_b1bcf2): with no edit tool, chat repaired a wrong draft
  // by delete_workflow + recreate, which is held for approval. PUT /api/workflows/:id edits in place, org-scoped.
  update_workflow: {
    name: 'update_workflow',
    description: 'Change an existing workflow in place by ID: its nodes, edges, name, description or variables. Use this to repair a workflow you just created (add a missing trigger:schedule, swap a wrong step), not delete_workflow and create_workflow again. Send the COMPLETE new nodes and edges arrays (they replace the old ones; read the current graph with get_workflow first). Same node types as create_workflow; the plain HTTP request step is call { url, method: \'GET\' }, whose output { status, statusText, headers, data } gives the next step the HTTP status code as input.status. If the workflow is already active, deactivate_workflow then activate_workflow so its trigger uses the new graph. To use an earlier step\'s output in a later step\'s text (a notification:deliver or human:task title or message), write ${nodes.<nodeId>.output.<field>}; the step just before is also ${input.<field>}. Example: call step id c1, then notification:deliver message "quox.ai answered ${nodes.c1.output.status}" delivers "quox.ai answered 200". After a test run, check the delivered text holds the real value before saying it worked.',
    input_schema: {
      type: 'object',
      properties: {
        workflow_id: { type: 'string', description: 'ID of the workflow to change' },
        name: { type: 'string', description: 'New workflow name' },
        description: { type: 'string', description: 'New description' },
        nodes: { type: 'array', items: { type: 'object' }, description: 'The complete new node list. Each node: { id, type, name?, config }.' },
        edges: { type: 'array', items: { type: 'object' }, description: 'The complete new edge list. Each edge: { source, target, condition? }.' },
        variables: { type: 'object', description: 'Workflow variables (read in expressions as vars.<name>)' }
      },
      required: ['workflow_id']
    },
    execute: async (input, ctx) => {
      try {
        const body = {};
        for (const k of ['name', 'description', 'nodes', 'edges', 'variables']) if (input[k] !== undefined) body[k] = input[k];
        if (!Object.keys(body).length) {
          return { success: false, error_code: 'nothing_to_update', error: 'Nothing to change: pass the new nodes and edges (or a name, description or variables) for this workflow.' };
        }
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const res = await fetch(`${QUOXFLOW_URL}/api/workflows/${encodeURIComponent(input.workflow_id)}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          },
          body: JSON.stringify(body)
        });
        if (!res.ok) return { success: false, error: `Update failed: QuoxFlow API returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        const wf = data.data || data;
        return {
          success: true,
          workflowId: wf.id || input.workflow_id,
          name: wf.name,
          nodeCount: Array.isArray(wf.nodes) ? wf.nodes.length : undefined,
          ...workflowStateFields(wf),
          message: `Updated workflow ${wf.name ? `"${wf.name}" ` : ''}(${wf.id || input.workflow_id}) in place`
        };
      } catch (err) {
        return { success: false, error: `Failed to update workflow: ${err.message}` };
      }
    }
  },

  execute_workflow: {
    name: 'execute_workflow',
    // VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4 (QuoxTrust T3): running a workflow fires its
    // steps' real effects, so the choke claims durable intent first (null store refuses).
    // gatedInExecute: dispatch is stamped by execute immediately before the QuoxFlow
    // fetch, so a refusal before it is never recorded as a dispatch.
    externalEffect: true,
    gatedInExecute: true,
    description: 'Execute a workflow by ID with optional trigger data. Returns execution result or execution ID for async runs. A finished run also returns `delivered`: the title and message each notification:deliver / human:task step actually sent, plus delivery_ok. Before saying a test run worked, read `delivered` and check it holds the real values (for example the status code), not a {{...}} or ${...} placeholder; if delivery_ok is false or a warning is present, it did not work. For an async run, read it with get_execution once the run ends.',
    input_schema: {
      type: 'object',
      properties: {
        workflow_id: { type: 'string', description: 'Workflow ID to execute' },
        trigger_data: { type: 'object', description: 'Optional data to pass as trigger input' },
        async: { type: 'boolean', description: 'Run asynchronously (default: false). Returns execution ID immediately.' }
      },
      required: ['workflow_id']
    },
    execute: async (input, ctx) => {
      let dispatched = false;
      try {
        // QUOXON update_workflow gate: a workflow chat has run is no longer a draft, permanently.
        chatWorkflowDrafts.markArmed(ctx?.orgId || null, input.workflow_id);
        // RunActor slice 3 Part A: a human bearer goes ALONE (quoxflow records user:<id>); its org and user are checked
        // first; a turn token is never forwarded; no bearer = the service-key path (system:api).
        const auth = require('./workflowRunAuth.js').workflowRunAuth({ token: ctx?.token, orgId: ctx?.orgId, userId: ctx?.userId });
        if (auth.refusal) return { success: false, error: auth.refusal };
        // T3/C2: the effect boundary. Stamp dispatch immediately before the request leaves.
        if (typeof ctx?._markDispatched === 'function') ctx._markDispatched();
        dispatched = true;
        const res = await fetch(`${QUOXFLOW_URL}/api/workflows/${encodeURIComponent(input.workflow_id)}/execute`, {
          method: 'POST',
          headers: auth.headers,
          body: JSON.stringify({
            triggerData: { orgId: ctx?.orgId, ...input.trigger_data },
            async: input.async || false
          })
        });
        if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        const result = data.data || data;
        const executionId = result.id || result.executionId;
        const status = result.status || (result.stored?.status) || 'unknown';
        // A finished (sync) run: show what it delivered (the engine reports it in the same answer), so success is
        // checked against the real text. An engine that does not report it: say unknown, never imply nothing.
        const engineDelivered = result.delivered ?? result.stored?.delivered;
        const deliveredFields = input.async ? {} : Array.isArray(engineDelivered) ? summariseDelivered(engineDelivered)
          : { delivered: 'unknown', delivered_unknown_reason: 'this QuoxFlow did not report the delivered text in the run answer; read it with get_execution before saying the run worked' };
        return {
          success: true,
          execution_id: executionId,
          status,
          output: result.output || result.stored?.output,
          duration: result.duration || result.stored?.duration,
          ...deliveredFields,
          message: `Executed workflow ${input.workflow_id}`
        };
      } catch (err) {
        // T3/C2: once the request may have left, the run MAY have started. Under a durable
        // intent, throw so the choke settles outcome_unknown (never failed, no blind retry).
        if (dispatched && ctx && ctx._executionIntentId) throw new Error(`Failed to execute workflow: ${err.message}`);
        return { success: false, error: `Failed to execute workflow: ${err.message}` };
      }
    }
  },

  list_executions: {
    name: 'list_executions',
    description: 'List workflow execution history, newest first. Filter by workflow ID, status, or date range (started_after / started_before), and page back with offset.',
    input_schema: {
      type: 'object',
      properties: {
        workflow_id: { type: 'string', description: 'Filter by workflow ID' },
        status: { type: 'string', enum: ['pending', 'running', 'completed', 'failed', 'paused'], description: 'Filter by status' },
        // QUOXCHAT-BRUTALOOP 2026-12-21: QuoxFlow GET /api/executions takes since / until (started_at bounds) and offset.
        started_after: { type: 'string', description: 'Only runs started at or after this ISO time, e.g. 2026-11-03T12:00:00Z' },
        started_before: { type: 'string', description: 'Only runs started at or before this ISO time, e.g. 2026-11-03T23:59:59Z' },
        limit: { type: 'number', description: 'Max results (default: 20)' },
        offset: { type: 'number', description: 'Skip this many of the newest matching runs (to page back)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const params = new URLSearchParams();
        if (input.workflow_id) params.set('workflowId', input.workflow_id);
        if (input.status) params.set('status', input.status);
        if (input.started_after) params.set('since', String(input.started_after));
        if (input.started_before) params.set('until', String(input.started_before));
        if (input.limit) params.set('limit', String(input.limit));
        if (input.offset) params.set('offset', String(input.offset));
        const qs = params.toString() ? `?${params.toString()}` : '';
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const res = await fetch(`${QUOXFLOW_URL}/api/executions${qs}`, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });
        if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        const executions = data.data || data.executions || data;
        return {
          success: true,
          count: Array.isArray(executions) ? executions.length : 0,
          executions: Array.isArray(executions) ? executions.map(e => ({
            id: e.id, workflow_id: e.workflowId, workflow_name: e.workflowName,
            status: e.status, started_at: e.startedAt, completed_at: e.completedAt,
            duration: e.duration
          })) : executions
        };
      } catch (err) {
        return { success: false, error: `Failed to list executions: ${err.message}` };
      }
    }
  },

  get_execution: {
    name: 'get_execution',
    description: 'Get details of a specific workflow execution by ID. Returns status, output, duration, triggered_by, envelope_count (evidence records), node_count, node-by-node results, and `delivered` (the title and message each notification:deliver / human:task step actually sent, with delivery_ok). Before saying a run worked, check `delivered` holds real values, not a {{...}} or ${...} placeholder. A field shown as "unknown" was not returned by the engine; it does NOT mean zero.',
    input_schema: {
      type: 'object',
      properties: {
        execution_id: { type: 'string', description: 'Execution ID to retrieve' }
      },
      required: ['execution_id']
    },
    execute: async (input, ctx) => {
      try {
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const res = await fetch(`${QUOXFLOW_URL}/api/executions/${encodeURIComponent(input.execution_id)}`, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });
        if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        const exec = data.data || data;
        const deliveredFields = await runDeliveredFields(exec.id || input.execution_id, {
          'Content-Type': 'application/json',
          ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
          ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
          ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
        });
        return {
          success: true,
          execution: {
            id: exec.id, workflow_id: exec.workflowId, workflow_name: exec.workflowName,
            status: exec.status, output: exec.output,
            started_at: exec.startedAt, completed_at: exec.completedAt,
            duration: exec.duration, error: exec.error,
            correlation_id: exec.correlationId,
            ...executionEvidenceFields(exec),
            ...deliveredFields
          }
        };
      } catch (err) {
        return { success: false, error: `Failed to get execution: ${err.message}` };
      }
    }
  },

  // ==========================================================================
  // Workflow Lifecycle Tools — activate/deactivate triggers, list schedules
  // ==========================================================================

  activate_workflow: {
    name: 'activate_workflow',
    description: 'Activate (arm) a workflow, registering its triggers (schedules, webhooks, events). The workflow will start executing automatically based on its trigger configuration. A workflow created without activate is NOT armed (owner decision 2026-11-05): when the user says "turn it on" (or schedule it, switch it on), call this. If create_workflow already armed it (activate was true, so its result says active and next_run_at), do not activate it again. Also for re-arming after deactivate_workflow, or after update_workflow changed a trigger (deactivate_workflow then activate_workflow).',
    input_schema: {
      type: 'object',
      properties: {
        workflow_id: { type: 'string', description: 'Workflow ID to activate' }
      },
      required: ['workflow_id']
    },
    execute: async (input, ctx) => {
      try {
        // QUOXON update_workflow gate: an armed workflow is no longer a draft, permanently (deactivate never clears it).
        chatWorkflowDrafts.markArmed(ctx?.orgId || null, input.workflow_id);
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const res = await fetch(`${QUOXFLOW_URL}/api/workflows/${encodeURIComponent(input.workflow_id)}/activate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });
        if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        const result = data.data || data;
        // QUOXON 2026-11-16 (journey-onboard-contact-followup-v2): "Activated" on a workflow with no trigger was a false
        // success. QuoxFlow sets active=true either way; only a registered trigger means it runs on its own.
        const count = typeof result.triggersRegistered === 'number' ? result.triggersRegistered : null;
        const base = { success: true, workflow_id: input.workflow_id, active: true, triggers_registered: count ?? 0, webhooks: result.webhooks || [] };
        if (count === 0) {
          return {
            ...base,
            armed: false,
            will_run_on_its_own: false,
            warning: 'Nothing was armed: this workflow has no schedule, webhook or event trigger. Add one with update_workflow (e.g. a trigger:schedule node { expression } wired to the first step), then deactivate_workflow and activate_workflow again.',
            message: `Workflow ${input.workflow_id} is marked active, but it has no trigger, so it will never run on its own. Tell the user it is NOT scheduled; it runs only when started by hand.`
          };
        }
        if (count === null) {
          return {
            ...base,
            armed: null,
            will_run_on_its_own: null,
            message: `Workflow ${input.workflow_id} is marked active, but QuoxFlow did not report how many triggers it registered, so whether it runs on its own is unconfirmed: check list_schedules with this workflow_id before saying it is scheduled.`
          };
        }
        return {
          ...base,
          armed: true,
          will_run_on_its_own: true,
          message: `Activated workflow ${input.workflow_id}`
        };
      } catch (err) {
        return { success: false, error: `Failed to activate workflow: ${err.message}` };
      }
    }
  },

  deactivate_workflow: {
    name: 'deactivate_workflow',
    description: 'Deactivate a workflow, stopping all its triggers (schedules, webhooks, events). The workflow will no longer execute automatically.',
    input_schema: {
      type: 'object',
      properties: {
        workflow_id: { type: 'string', description: 'Workflow ID to deactivate' }
      },
      required: ['workflow_id']
    },
    execute: async (input, ctx) => {
      try {
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const res = await fetch(`${QUOXFLOW_URL}/api/workflows/${encodeURIComponent(input.workflow_id)}/deactivate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });
        if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        return {
          success: true,
          workflow_id: input.workflow_id,
          active: false,
          message: `Deactivated workflow ${input.workflow_id}`
        };
      } catch (err) {
        return { success: false, error: `Failed to deactivate workflow: ${err.message}` };
      }
    }
  },

  list_schedules: {
    name: 'list_schedules',
    description: 'List the cron schedules the live scheduler has REGISTERED (not the saved config): each row has workflow_id, expression, timezone, state (active or paused) and next_run. Pass workflow_id to answer "is this workflow\'s schedule really registered and when does it fire next" for one workflow: registered=false means the engine has no live registration for it.',
    input_schema: {
      type: 'object',
      properties: {
        workflow_id: { type: 'string', description: 'Optional: only this workflow; the answer then says registered true/false.' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const res = await fetch(`${QUOXFLOW_URL}/api/schedules`, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });
        if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        const raw = data.data || data;
        if (!Array.isArray(raw)) return { success: true, count: 0, schedules: raw };
        let rows = raw.map(s => ({
          workflow_id: s.workflowId,
          node_id: s.nodeId,
          expression: s.expression,
          timezone: s.timezone,
          state: s.active === false ? 'paused' : 'active',
          next_run: s.nextRun ?? null
        }));
        if (input && input.workflow_id) {
          rows = rows.filter(r => r.workflow_id === input.workflow_id);
          return {
            success: true, workflow_id: input.workflow_id, registered: rows.length > 0, count: rows.length, schedules: rows,
            ...(rows.length ? {} : { note: `Workflow ${input.workflow_id} is not registered with the live scheduler (inactive, no schedule trigger, or not activated), so it will not fire on a schedule.` })
          };
        }
        return { success: true, count: rows.length, schedules: rows };
      } catch (err) {
        return { success: false, error: `Failed to list schedules: ${err.message}` };
      }
    }
  },

  // ==========================================================================
  // Approval Tools — Phase 4
  // ==========================================================================

  list_approvals: {
    name: 'list_approvals',
    description: 'List approval requests from QuoxFlow workflows. Filter by status (pending, approved, denied, expired) or workflow_id; no status means pending only (what is waiting), so pass a status to see history. Returns { total, approvals: [{ id, status, title (what is waiting, in plain words), workflow, approvers, created_at, expires_at, resolution }] }; pass detail: true for the full records. Quote each approval\'s title when you report it. Workflow approvals only: approval cards in the Approvals inbox (credential lease requests, agent action cards, quox ask decisions) are not here; read those with inbox_pending (kind "approval"), and credential leases with `quox vault lease list`. An empty list here never means nothing is waiting.',
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Filter by status: pending, approved, denied, expired, cancelled', enum: ['pending', 'approved', 'denied', 'expired', 'cancelled'] },
        workflow_id: { type: 'string', description: 'Filter by workflow ID' },
        limit: { type: 'number', description: 'Max results (default 20)' },
        detail: { type: 'boolean', description: 'true: the full approval records instead of compact rows' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const params = new URLSearchParams();
        // ev_mwuz7giy_89161e: with no status QuoxFlow returns its 100 newest, mostly expired (~41 KB); default to what is waiting.
        const statusFilter = input.status || 'pending';
        params.set('status', statusFilter);
        if (input.workflow_id) params.set('workflowId', input.workflow_id);
        if (input.limit) params.set('limit', String(input.limit));
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await fetch(`${QUOXFLOW_URL}/api/approvals${qs}`, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });
        if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        const body = data.data || data;
        // Proof run 2026-10-17: QuoxFlow's data is an ARRAY; spreading it gave keys "0","1",...
        // (no list for --select, a 26 KB dump, a thrashing turn). Return a real list instead.
        if (Array.isArray(body)) {
          const approvals = input.detail ? body : body.map((a) => ({
            id: a.id,
            status: a.status,
            title: (a.metadata && a.metadata.what && a.metadata.what.summary) || a.workflowName || a.nodeId || null,
            workflow: a.workflowName || a.workflowId || null,
            approvers: a.approvers || [],
            created_at: a.createdAt || null,
            expires_at: a.expiresAt || null,
            resolution: a.resolution || null,
          }));
          return { success: true, status_filter: input.status ? statusFilter : 'pending (default; pass a status to see others)', total: body.length, approvals, ...LIST_APPROVALS_COVERAGE };
        }
        return { success: true, ...body };
      } catch (err) {
        return { success: false, error: `Failed to list approvals: ${err.message}` };
      }
    }
  },

  continuity: {
    name: 'continuity',
    description: 'P7: the witnessed self. recall loads your narrative-self, open loops and last message-to-next-self (become it before acting); commit writes a self-DELTA (what changed about who you are) onto your hash-chained, witnessed self-log. Your identity comes from the session, never from input.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['recall', 'commit'], description: 'recall on wake; commit at loop-end' },
        delta_md: { type: 'string', description: 'commit only: the self-delta, voiced, not a transcript' },
        open_loops: { type: 'array', items: { type: 'string' }, description: 'commit only: threads the next self must pick up' },
        message_to_next: { type: 'string', description: 'commit only: one message to the next wake' }
      },
      required: ['action']
    },
    execute: async (input, ctx) => {
      try {
        const selfLog = require('./selfLogStore.js');
        const db = selfLog.getDatabase();
        if (!db) return { success: false, error: 'continuity store not initialised' };
        // Identity is the SESSION agent, never input: one agent can never
        // read or write another agent's self (P7 spec).
        const agentId = String(ctx?.agentId ?? '').trim().toLowerCase();
        const orgId = ctx?.orgId;
        if (!agentId || !orgId) return { success: false, error: 'continuity requires an agent session with an org context' };

        if (input.action === 'recall') {
          const bundle = selfLog.recall(db, { orgId, agentId });
          return { success: true, ...bundle };
        }
        if (input.action === 'commit') {
          const entry = selfLog.appendSelfDelta(db, {
            orgId, agentId,
            deltaMd: input.delta_md,
            openLoops: input.open_loops,
            messageToNext: input.message_to_next ?? null,
            objectiveId: ctx?.objectiveId ?? null,
          });
          return { success: true, ...entry };
        }
        return { success: false, error: `unknown continuity action '${input.action}', valid actions: recall, commit` };
      } catch (err) {
        return { success: false, error: `continuity failed: ${err.message}` };
      }
    }
  },

  approve_request: {
    name: 'approve_request',
    description: 'Approve a pending approval request. A human approval resumes the paused workflow execution and allows the gated action to proceed. When called by an agent this will only file a proposal for the human; it never approves anything itself. Never offer, claim or promise to approve or deny on the human\'s behalf: recommend in words and point them to their own card (y in the TUI card, /approvals, or the inbox).',
    input_schema: {
      type: 'object',
      properties: {
        approval_id: { type: 'string', description: 'The approval request ID' },
        approver: { type: 'string', description: 'Identity of the approver (email or username)' },
        comment: { type: 'string', description: 'Optional approval comment' }
      },
      required: ['approval_id', 'approver']
    },
    execute: async (input, ctx) => {
      try {
        // HITL-GATED (owner decision 2026-08-04, QuoxPlan notes #2202/#2203):
        // TRIAGE-Q's calls to this tool route through withApprovalGate, which
        // files a proposal instead of resolving directly (see AGENT_GATED_TOOLS
        // in approvalGate.js). CommanderQ / human-driven callers execute as
        // before, since they are not in the gated-agent map.
        const _existing = await require('./objectivePendingGate.js').surfaceExistingPending('approve_request', input, ctx, { quoxflowUrl: QUOXFLOW_URL });
        if (_existing) return _existing;
        return await withApprovalGate('approve_request', input, async () => {
          const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
          const res = await fetch(`${QUOXFLOW_URL}/api/approvals/${input.approval_id}/approve`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
              ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
              ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
            },
            body: JSON.stringify({
              approver: input.approver,
              comment: input.comment
            })
          });
          if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
          const data = await res.json();
          return { success: true, ...(data.data || data) };
        }, ctx);
      } catch (err) {
        return { success: false, error: `Failed to approve request: ${err.message}` };
      }
    }
  },

  deny_request: {
    name: 'deny_request',
    description: 'Deny a pending approval request. A human denial fails the paused workflow execution and prevents the gated action from running. When called by an agent this will only file a proposal for the human; it never denies anything itself. Never offer, claim or promise to approve or deny on the human\'s behalf: recommend in words and point them to their own card (y in the TUI card, /approvals, or the inbox).',
    input_schema: {
      type: 'object',
      properties: {
        approval_id: { type: 'string', description: 'The approval request ID' },
        approver: { type: 'string', description: 'Identity of the person denying' },
        reason: { type: 'string', description: 'Reason for denial' }
      },
      required: ['approval_id', 'approver']
    },
    execute: async (input, ctx) => {
      try {
        // HITL-GATED, same TRIAGE-Q gate as approve_request above; see
        // AGENT_GATED_TOOLS in approvalGate.js for the per-agent scoping.
        const _existing = await require('./objectivePendingGate.js').surfaceExistingPending('deny_request', input, ctx, { quoxflowUrl: QUOXFLOW_URL });
        if (_existing) return _existing;
        return await withApprovalGate('deny_request', input, async () => {
          const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
          const res = await fetch(`${QUOXFLOW_URL}/api/approvals/${input.approval_id}/deny`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
              ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
              ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
            },
            body: JSON.stringify({
              approver: input.approver,
              comment: input.reason
            })
          });
          if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
          const data = await res.json();
          return { success: true, ...(data.data || data) };
        }, ctx);
      } catch (err) {
        return { success: false, error: `Failed to deny request: ${err.message}` };
      }
    }
  },

  // ==========================================================================
  // Audit & Observability Tools — Phase 5
  // ==========================================================================

  query_envelopes: {
    name: 'query_envelopes',
    description: 'Search the AEE audit trail (envelopes from chat, tools, AOCL and QuoxFlow workflows). Filter by correlation ID, intent prefix, type, or time range. Use this to investigate what a workflow or agent did, trace errors, or audit actions.',
    input_schema: {
      type: 'object',
      properties: {
        corr: { type: 'string', description: 'Correlation ID to filter by (exact match)' },
        intent: { type: 'string', description: 'Intent prefix to filter by (e.g. aocl. or quox.flow.; a trailing % is accepted)' },
        type: { type: 'string', description: 'Envelope type filter', enum: ['task', 'result', 'error', 'event'] },
        since: { type: 'string', description: 'ISO date string — only return envelopes after this time' },
        limit: { type: 'number', description: 'Max envelopes to return (default 50, max 200)' }
      },
      required: []
    },
    // quox#1047: this called QuoxFlow /api/envelopes, which only holds QuoxFlow's own workflow
    // envelopes and 400s on inputs the collector accepts. QuoxFlow forwards its envelopes to the
    // collector (/aee/sync), so the collector AEE store is the superset, and it is what
    // `quox aee query` reads. Read it with the service key + the caller's org (org scoped).
    execute: async (input, ctx) => {
      try {
        const params = new URLSearchParams();
        if (input.corr) params.set('corr', String(input.corr));
        if (input.intent) params.set('intent', String(input.intent).replace(/%+$/, ''));
        if (input.type) params.set('type', String(input.type));
        if (input.since) params.set('after', String(input.since));
        params.set('limit', String(Math.min(Math.max(parseInt(input.limit, 10) || 50, 1), 200)));
        const data = await aeeCollectorGet(`/aee/query?${params}`, ctx?.orgId);
        const envelopes = data.envelopes || [];
        return {
          success: true,
          count: envelopes.length,
          total: data.total,
          envelopes: envelopes.map(e => ({
            id: e.id, type: e.type, intent: e.intent,
            from: e.from, to: e.to, corr: e.corr,
            ts: e.ts, payload_summary: typeof e.payload === 'object' ? Object.keys(e.payload || {}).join(', ') : ''
          }))
        };
      } catch (err) {
        return { success: false, error: `Failed to query envelopes: ${err.message}` };
      }
    }
  },

  get_envelope_chain: {
    name: 'get_envelope_chain',
    description: 'Trace the full causality chain for an envelope. Shows the complete sequence of envelopes that led to and followed from a specific envelope. Useful for debugging workflows and understanding what happened.',
    input_schema: {
      type: 'object',
      properties: {
        envelope_id: { type: 'string', description: 'The envelope ID to trace the chain for' }
      },
      required: ['envelope_id']
    },
    // quox#1047: this called QuoxFlow /api/envelopes/:id/chain, whose :id must be a 26-char ULID,
    // so a collector envelope id (ENV_...) always 400'd while `quox aee get <id>` worked. Read the
    // envelope and its correlation from the collector AEE store (org scoped) and walk reply_to.
    execute: async (input, ctx) => {
      try {
        const id = String(input.envelope_id || '').trim();
        if (!id) return { success: false, error: 'envelope_id is required' };
        const start = await aeeCollectorGet(`/aee/${encodeURIComponent(id)}`, ctx?.orgId);
        let related = [start];
        if (start.corr) {
          const q = new URLSearchParams({ corr: String(start.corr), limit: '500' });
          const data = await aeeCollectorGet(`/aee/query?${q}`, ctx?.orgId);
          related = data.envelopes || [];
          if (!related.some(e => e.id === start.id)) related.push(start);
        }
        const chain = buildEnvelopeCausalityChain(related, start.id);
        const shape = e => ({ id: e.id, type: e.type, intent: e.intent, from: e.from, to: e.to, ts: e.ts, reply_to: e.reply_to });
        const out = {
          success: true,
          envelope_id: start.id,
          corr: start.corr || null,
          chain_length: chain.length,
          chain: chain.map(shape),
        };
        // No reply_to links: say so and show the correlation's timeline instead of a bare 1-item chain.
        if (chain.length === 1 && related.length > 1) {
          out.note = 'No reply_to links from this envelope; showing the envelopes that share its correlation id in time order.';
          out.same_corr = [...related].sort((a, b) => String(a.ts).localeCompare(String(b.ts))).slice(0, 50).map(shape);
        }
        return out;
      } catch (err) {
        return { success: false, error: `Failed to get envelope chain: ${err.message}` };
      }
    }
  },

  list_evidence: {
    name: 'list_evidence',
    description: 'List CAPTURED ARTIFACTS stored by QuoxFlow workflows (data, screenshots, logs, files). This is NOT the AEE envelope count: a run can have 0 artifacts and still have many evidence envelopes. The evidence-record count for a run is get_execution envelope_count; when filtered by execution_id this tool also returns it as envelope_count.',
    input_schema: {
      type: 'object',
      properties: {
        workflow_id: { type: 'string', description: 'Filter by workflow ID' },
        execution_id: { type: 'string', description: 'Filter by execution ID' },
        limit: { type: 'number', description: 'Max records to return (default 20)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const params = new URLSearchParams();
        if (input.workflow_id) params.set('workflowId', input.workflow_id);
        if (input.execution_id) params.set('executionId', input.execution_id);
        params.set('limit', String(input.limit || 20));
        const res = await fetch(`${QUOXFLOW_URL}/api/evidence?${params}`, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });
        if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        const evidence = data.data || [];
        const result = {
          success: true,
          artifact_count: evidence.length,
          evidence: evidence.map(e => ({
            id: e.id, type: e.type, label: e.label,
            workflow_id: e.workflowId, execution_id: e.executionId,
            size_bytes: e.sizeBytes, created_at: e.createdAt
          }))
        };
        if (evidence.length > 0) result.count = evidence.length;
        if (input.execution_id) {
          // Also surface the run's AEE envelope count so 0 artifacts is not read as 0 evidence.
          try {
            const er = await fetch(`${QUOXFLOW_URL}/api/executions/${encodeURIComponent(input.execution_id)}`, {
              method: 'GET',
              headers: {
                'Content-Type': 'application/json',
                ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
                ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
                ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
              }
            });
            if (er.ok) {
              const ed = await er.json();
              const exec = ed.data || ed;
              if (exec.envelopeCount !== undefined && exec.envelopeCount !== null) result.envelope_count = exec.envelopeCount;
            }
          } catch (_) { /* best effort; note below still applies */ }
        }
        if (evidence.length === 0) {
          result.note = 'This is the captured-artifact store only. AEE envelopes for this run are counted in get_execution envelope_count; 0 here does not mean the run left no evidence.';
        }
        return result;
      } catch (err) {
        return { success: false, error: `Failed to list evidence: ${err.message}` };
      }
    }
  },

  validate_workflow: {
    name: 'validate_workflow',
    description: 'Validate a workflow definition before deployment. Checks node types, edge connections, required configs, and expression syntax. Returns validation errors if any.',
    input_schema: {
      type: 'object',
      properties: {
        workflow_id: { type: 'string', description: 'The workflow ID to validate' }
      },
      required: ['workflow_id']
    },
    execute: async (input, ctx) => {
      try {
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const res = await fetch(`${QUOXFLOW_URL}/api/workflows/${input.workflow_id}/validate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });
        if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        const result = data.data || data;
        return {
          success: true,
          valid: result.valid,
          errors: result.errors || [],
          warnings: result.warnings || []
        };
      } catch (err) {
        return { success: false, error: `Failed to validate workflow: ${err.message}` };
      }
    }
  },

  // ==========================================================================
  // Phase 6: n8n Import + Template Deploy
  // ==========================================================================

  import_n8n_workflow: {
    name: 'import_n8n_workflow',
    description: 'Import a legacy workflow JSON into QuoxFlow. Converts external workflow formats to QuoxFlow nodes/edges with full audit trail. Use for migrating workflows from other platforms.',
    input_schema: {
      type: 'object',
      properties: {
        n8n_workflow: {
          type: 'object',
          description: 'The n8n workflow JSON object (with nodes, connections, etc.)'
        },
        name: {
          type: 'string',
          description: 'Optional name override for the imported workflow'
        }
      },
      required: ['n8n_workflow']
    },
    execute: async (input, ctx) => {
      try {
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const body = { workflow: input.n8n_workflow };
        if (input.name) body.name = input.name;

        const res = await fetch(`${QUOXFLOW_URL}/api/workflows/import-n8n`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          },
          body: JSON.stringify(body)
        });
        if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        const data = await res.json();
        return {
          success: true,
          workflow_id: data.data?.id || data.id,
          name: data.data?.name || data.name,
          node_count: data.data?.nodeCount || data.nodeCount,
          message: 'n8n workflow imported successfully'
        };
      } catch (err) {
        return { success: false, error: `Failed to import n8n workflow: ${err.message}` };
      }
    }
  },

  deploy_template: {
    name: 'deploy_template',
    // QUOXTRUST C2/WP2: reaches outside the box — durable intent gated at the choke.
    externalEffect: true,
    // QUOXTRUST MF-2: gated INSIDE execute (withApprovalGate), same shape as
    // ssh_exec — the choke must not stamp dispatched before the gate decides.
    gatedInExecute: true,
    description: 'Deploy a pre-built QuoxFlow workflow template. Available templates: health-check-report (periodic health checks with notification), approval-pipeline (human-in-the-loop approval chain), notification-chain (classifies ops.alert.* events by severity and logs them to the run log; logging only, it sends nothing), data-sync (scheduled data synchronization), x-scheduled-post (cron-triggered X/Twitter post DRAFTING — the schedule only files a fresh HITL approval card each run via x_post; nothing is ever published without a human tap. Pass config.postText for the draft text and optionally config.cron for the schedule).',
    input_schema: {
      type: 'object',
      properties: {
        template: {
          type: 'string',
          enum: ['health-check-report', 'approval-pipeline', 'notification-chain', 'data-sync', 'x-scheduled-post'],
          description: 'Template name to deploy'
        },
        name: {
          type: 'string',
          description: 'Optional custom name for the deployed workflow'
        },
        config: {
          type: 'object',
          description: 'Optional config overrides for template variables. For x-scheduled-post: postText (the draft text, exposed to the workflow as ${vars.postText}) and cron (overrides the trigger schedule, default "0 9 * * 1").'
        },
        activate: {
          type: 'boolean',
          description: 'Arm the deployed workflow now (register its trigger). Default: false, so it is deployed NOT active. Set true ONLY when the user explicitly asked this turn to schedule it or turn it on; otherwise offer activate_workflow afterwards.'
        }
      },
      required: ['template']
    },
    execute: async (input, ctx) => {
      const templates = deployTemplates();

      const template = templates[input.template];
      if (!template) {
        return { success: false, error: `Unknown template: ${input.template}. Available: ${Object.keys(templates).join(', ')}` };
      }

      // x-scheduled-post: config.cron overrides the trigger's cron
      // expression. This is the one template-specific override in this
      // tool — every other template's node config is static by design.
      if (input.template === 'x-scheduled-post' && input.config?.cron) {
        const triggerNode = template.nodes.find((n) => n.id === 'trigger');
        if (triggerNode) triggerNode.config = { ...triggerNode.config, expression: input.config.cron };
      }

      // Build workflow definition
      const workflow = {
        id: `tpl-${input.template}-${Date.now()}`,
        name: input.name || template.name,
        description: template.description,
        nodes: template.nodes,
        edges: template.edges,
        variables: input.config || {},
      };

      // QUOXTRUST MF-2: deploy_template is in AGENT_ALWAYS_PROPOSE_TOOLS, so
      // this gate holds unconditionally — no org GOV-4 policy required. Only
      // the actual QuoxFlow deploy call is gated; template lookup/validation
      // above still fails fast without minting an approval for a bad input.
      // Owner decision 2026-11-05: arming is opt-in. activate rides in the gated input only when true, so the approval
      // binds to it: an approval for an inactive deploy cannot be replayed to arm one.
      const activate = input.activate === true;
      const _gateInput = {
        template: input.template,
        name: input.name,
        config: input.config,
        ...(activate ? { activate: true } : {}),
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      return await withApprovalGate('deploy_template', _gateInput, async () => {
        // Deploy via create_workflow
        try {
          const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
          const res = await fetch(`${QUOXFLOW_URL}/api/workflows`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
              ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
              ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
            },
            // The engine's POST /api/workflows takes the workflow itself (WorkflowSchema: id, name, nodes, edges);
            // the old { workflow } wrapper failed that schema, so every approved deploy 400d.
            body: JSON.stringify({ ...workflow, activate })
          });
          if (!res.ok) return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
          const data = await res.json();
          return {
            success: true,
            workflow_id: data.data?.id || workflow.id,
            name: workflow.name,
            template: input.template,
            node_count: template.nodes.length,
            ...workflowStateFields(data.data || data, { created: true }),
            message: `Template "${template.name}" deployed successfully`
          };
        } catch (err) {
          return { success: false, error: `Failed to deploy template: ${err.message}` };
        }
      }, ctx);
    }
  },

  // ==========================================================================
  // Delegation Tool — QUOX only
  // ==========================================================================

  delegate_to_agent: {
    name: 'delegate_to_agent',
    description: 'Delegate a sub-task to a specialist agent (this is your primary role as orchestrator — prefer it over doing domain work yourself). The specialist executes tools and returns results. Delegate by the real id of the agent that holds the tools for the job (your instructions list who holds which tools, from the agent registry; agent_directory lists every agent), or any custom agent by its id. Set deadline_ms for time-sensitive turns. A slot (a named session address such as quox1, from slot_list) is not an agent: a message to a slot goes through slot_say, never here.',
    input_schema: {
      type: 'object',
      properties: {
        agent_id: {
          type: 'string',
          description: 'Registry id of the agent to delegate to: the one that holds the tools for the task. Custom agents: use their agent_id as configured in the system.'
        },
        task: {
          type: 'string',
          description: 'Clear description of what the specialist should do'
        },
        context: {
          type: 'string',
          description: 'Optional context or background information for the specialist'
        },
        deadline_ms: {
          type: 'number',
          description: 'Optional latency budget in ms for this delegation (default 90000 on cloud models; a local Ollama or LM Studio/vLLM agent gets the Ollama turn timeout plus 30 s). If the specialist does not answer in time, the degrade_path applies. For time-sensitive turns (e.g. voice), set a short budget like 4000.'
        },
        degrade_path: {
          type: 'string',
          enum: ['cancel', 'reroute', 'degrade'],
          description: 'What to do if the deadline is exceeded: "degrade" (default) return a graceful still-working answer; "cancel" abandon; "reroute" hand off to reroute_to.'
        },
        reroute_to: {
          type: 'string',
          description: 'Fallback agent id to hand off to when degrade_path is "reroute".'
        },
        task_class: {
          type: 'string',
          description: 'Short stable snake_case label for the KIND of task (e.g. security_audit, fleet_status, code_review, network_diag, research). Used by the outcome-learned router to build a per-class track record — use delegation_router_advise with the SAME task_class first to pick the best specialist. Defaults to "general".'
        },
        expect_tool: {
          type: 'string',
          description: 'The specialist tool this delegation is for, when a hint named one (e.g. web_search). If the specialist answers without calling it, it is asked once more, and then the result is marked unverified: never credit the agent or tool with findings from an unverified result.'
        }
      },
      required: ['agent_id', 'task']
    },
    // SITE-CLI ruling 2026-10-17: the wrong_holder guard (lib/delegationHolderGuard.js) is UNWIRED pending a redesign
    // against the live receipts (ev_mvcr6xbm_ed32fa, ev_mvcspiao_574d67, ev_mvcsmm3r_592a78, ev_mvclc17j_b87df8).
    // GW-P0 item 8: the hop below records what it did in `meta`; the result gains `delegation_result`, the typed C1
    // object (lib/delegationResult.js), beside every field it returned before. The hop's body keeps its indentation.
    execute: async (input, ctx) => {
      const meta = { started_at: Date.now(), denied: null, hopInvocations: null, outcome: null, childResults: [] };
      const raw = await (async () => {
      const toolCallId = (ctx && ctx._toolCallId) || null; // the model's delegate_to_agent call id, for delegation.late
      // #982: canonicalize a DISPLAY NAME ("HYPERION") to the registry id ("atlas") up front so the
      // hat check, roster edge, JWT mint and tool gateway all agree. An unresolved display name was
      // rejected by the gateway ("invalid agent_id: unknown agent in JWT claim: hyperion").
      {
        const canon = canonicalizeDelegateAgentId(input?.agent_id);
        if (canon && canon !== String(input?.agent_id || '').toLowerCase()) {
          console.log(`[Delegation] #982 resolved display name '${input.agent_id}' -> registry id '${canon}'`);
        }
        if (canon) input = { ...input, agent_id: canon };
      }
      // GW-P0 item 7: on the OAuth Claude CLI path the call arrives via /api/v1/tools/execute, which carries no
      // _delegationDepth; the hop's bound invocation knows how deep it is, so the depth guard reads whichever is deeper.
      const depth = Math.max(Number(ctx._delegationDepth) || 0, Number(ctx.delegationInvocation && ctx.delegationInvocation.depth) || 0) + 1;
      if (depth > 2) {
        meta.denied = 'depth';
        return { success: false, error: 'Maximum delegation depth (2) reached. Provide the answer with available information.' };
      }
      // quox#1545: a target that is definitely not an agent (ev_mw3ouqkm_f52be5: "compliance", the specialist is auditus)
      // is refused here, naming the real ids, instead of running a nested turn the gateway then refuses.
      {
        const unknown = await require('./delegateTargetCheck.js').unknownDelegateTargetRefusal({ targetId: input?.agent_id, orgId: ctx && ctx.orgId });
        if (unknown) {
          console.log(`[Delegation] not delegated (unknown_agent): ${(ctx && ctx.agentId) || 'quox'} -> ${input?.agent_id}${unknown.suggestions.length ? ` (specialist: ${unknown.suggestions.join(', ')})` : ''}`);
          return unknown;
        }
      }
      // QUOXON journey-legal 2026-11-04: a task naming a tool this agent holds and the target lacks is not handed off
      // (auditus was sent compliance_read three times and refused it each time). Narrow: exact tool names only.
      {
        const g = require('./delegationHolderGuard.js');
        const refusal = g.parentHeldToolRefusal({ task: input?.task, targetId: input?.agent_id, parentId: (ctx && ctx.agentId) || 'quox', userText: g.turnUserText(ctx) });
        if (refusal) {
          console.log(`[Delegation] not delegated (parent_holds): ${(ctx && ctx.agentId) || 'quox'} -> ${input?.agent_id} for ${refusal.tools.join(', ')}`);
          return refusal;
        }
      }

      // QUOXHAT P-D — delegation-agent-scope gate. Under enforce, a hat that
      // scopes its agent roster (non-empty specialists) authorises the
      // orchestrator to delegate ONLY to those agents (+ itself). A hat with no
      // specialists (e.g. Default) does not restrict delegation. This stops a
      // scoped mode (e.g. a marketing hat) from reaching a specialist it never
      // put in scope; the child still independently wears the hat and is
      // authorised against its own grant ∩ the mode (P-B), so this is
      // defence-in-depth on top of that. Denies BEFORE any nested turn runs.
      const hm = ctx.hatManifest;
      if (hm?.enforced && hm.delegationScoped) {
        const target = String(input.agent_id || '').toLowerCase();
        if (!hm.authorizedAgents?.has(target)) {
          console.warn(`[QUOXHAT] delegation denied (P-D): hat '${hm.hatKey}' does not authorise delegation to '${input.agent_id}' (agent=${ctx.agentId || '?'}, org=${ctx.orgId || '?'})`);
          return {
            success: false,
            error: `The active hat '${hm.hatKey}' does not authorize delegation to '${input.agent_id}'. Propose a hat that scopes this specialist, or switch hats.`,
            hatDenied: true,
            hatDenyReason: 'agent_out_of_mode',
            hat: hm.hatKey,
          };
        }
      }

      // GW-P0 (Q-ORCH) delegation-edge guards, on top of the hat-scope gate above.
      const parentId = String(ctx.agentId || '').toLowerCase();
      const targetId = String(input.agent_id || '').toLowerCase();
      // (1) Self/cycle: never delegate to yourself — a trivial loop. Hard reject (safe).
      if (targetId && targetId === parentId) {
        meta.denied = 'self';
        return { success: false, error: `Cannot delegate to yourself (${input.agent_id}) — that is a delegation loop.` };
      }
      // (2) Roster edge (GW-P0 item 3, lib/delegationRosterGuard.js). A non-orchestrator entity assistant may delegate
      // only to its canDelegateTo; an empty roster denies. Enforced when the org setting DELEGATION_ROSTER_ENFORCE is
      // on (Settings, default off); otherwise logged as before. Chiefs are judged the same way, their roster derived from
      // the chief team files (lib/chiefRoster.js, GW-P0 item 4). The orchestrator hop and org custom agents are not
      // judged here (A20). A denial is refused before any nested turn runs
      // and witnessed as an AEE envelope.
      {
        const rg = require('./delegationRosterGuard.js');
        const edge = rg.rosterEdgeDecision({ parentId, targetId, orgId: ctx.orgId });
        if (edge && edge.enforced) {
          console.warn(`[Delegation][GW-P0 roster-deny] ${parentId} -> ${targetId} outside [${edge.allowed.join(',')}] (org=${ctx.orgId || '?'})`);
          try {
            if (_auditEmitter) _auditEmitter({
              type: 'event', from: `agent.${parentId}`, to: `agent.${targetId}`, intent: 'quox.agent.delegate',
              corr: ctx.session_id || ctx.conversationId || undefined,
              payload: { kind: 'delegation.denied', outcome: 'denied', reason: 'roster', parent: parentId, target: targetId,
                allowed: edge.allowed, org_id: ctx.orgId || null, user_id: ctx.userId || null, depth },
            });
          } catch (e) { console.warn(`[Delegation] denial witness failed: ${e.message}`); }
          return rg.rosterRefusal(edge);
        }
        if (edge) {
          console.warn(`[Delegation][GW-P0 roster-warn] ${parentId} -> ${targetId} is OUTSIDE its canDelegateTo [${edge.allowed.join(',')}] (allowed: DELEGATION_ROSTER_ENFORCE is off for this org)`);
        }
      }

      // (3) GW-P0 items 1 + 5 (lib/delegationInvocation.js): the cycle check from the ancestor chain, the shared budget
      // of the root turn, then the trusted invocation the child runs under. Refused before any nested turn; witnessed.
      const di = require('./delegationInvocation.js');
      const witnessDenial = (to, payload) => {
        try {
          if (_auditEmitter) _auditEmitter({
            type: 'event', from: `agent.${parentId || 'quox'}`, to: `agent.${to}`, intent: 'quox.agent.delegate',
            corr: ctx.session_id || ctx.conversationId || undefined,
            payload: { kind: 'delegation.denied', outcome: 'denied', parent: parentId || 'quox', target: to,
              org_id: ctx.orgId || null, user_id: ctx.userId || null, depth, ...payload },
          });
        } catch (e) { console.warn(`[Delegation] denial witness failed: ${e.message}`); }
      };
      const hopInvocations = new Map();
      meta.hopInvocations = hopInvocations;
      // null when minted; else the refusal to return. Each target (the primary and any reroute) gets its own record.
      const mintFor = async (agentId) => {
        const to = String(agentId || '').toLowerCase();
        if (hopInvocations.has(to)) return null;
        const cyc = di.cycleDecision(ctx, to, parentId || 'quox');
        if (cyc) {
          console.warn(`[Delegation][GW-P0 cycle-deny] ${parentId || 'quox'} -> ${to}: already in chain ${cyc.chain.join('>')}`);
          witnessDenial(to, { reason: 'cycle', chain: cyc.chain });
          return di.delegationRefusal({ reason: 'cycle', parent: parentId || 'quox', target: to, chain: cyc.chain });
        }
        const budget = di.budgetFor(ctx);
        const bd = di.budgetDecision(budget);
        if (bd) {
          console.warn(`[Delegation][GW-P0 budget-deny] ${parentId || 'quox'} -> ${to}: ${bd.used}/${bd.cap} delegations used this turn`);
          witnessDenial(to, { reason: 'budget', used: bd.used, cap: bd.cap });
          return di.delegationRefusal({ reason: 'budget', parent: parentId || 'quox', target: to, used: bd.used, cap: bd.cap });
        }
        // GW-P0 item 7: reserve the unit now, before the grant lookups below await, so parallel calls (the CLI runs tool
        // calls concurrently) cannot all pass the check and overdraw the shared budget. mintInvocation does not draw again.
        di.reserveBudget(budget);
        let parentIsOrchestrator = false;
        try { parentIsOrchestrator = require('./entityAssistantLoader').getAssistant(parentId || 'quox')?.hierarchy?.role === 'orchestrator'; } catch { parentIsOrchestrator = false; }
        const grantNames = async (id) => {
          try { return (await getToolsWithConnectors(id, ctx.orgId)).map((t) => t.name); }
          catch (e) { console.warn(`[Delegation][GW-P0] grant for ${id} unresolved (${e.message}): the scope keeps the floor only`); return []; }
        };
        const scopeArgs = { parentInvocation: ctx.delegationInvocation, parentIsOrchestrator, hatManifest: ctx.hatManifest };
        const parentGrant = di.needsParentGrant(scopeArgs)
          ? require('./ladon/fixtureStall.js').hopParentGrant({ parentId, childId: to, orgId: ctx.orgId, parentGrant: await grantNames(parentId) })
          : undefined;
        const parentScope = di.parentScopeFor({ ...scopeArgs, parentGrant });
        const childGrant = parentScope === null ? undefined : await grantNames(to);
        // WAZ: the model's expect_tool, else one derived server-side from the person's own words (never the task text).
        const et = require('./delegationExpectTool.js').resolveExpectTool({ input, ctx, childAgent: to });
        hopInvocations.set(to, di.mintInvocation({ ctx, parentAgent: parentId || 'quox', childAgent: to, parentIsOrchestrator, parentGrant, childGrant, depth, budget, reserved: true, expectTool: et.tool, expectToolSource: et.source }));
        return null;
      };
      {
        const refused = await mintFor(targetId);
        if (refused) return refused;
      }

      console.log(`[Delegation] QUOX → ${input.agent_id} (depth ${depth}): ${input.task.substring(0, 80)}`);
      // SITE-CLI redesign step 1 (observe only): record the full brief, the user's words, the live hints and what a
      // holder guard WOULD do. Never changes or delays the delegation (lib/delegationCapture.js).
      try {
        let userText = '';
        try { const t = require('./approvalTurnContext.js').getTurn(ctx.session_id || ctx.conversationId, ctx.orgId); userText = (t && t.text) || ''; } catch { userText = ''; }
        require('./delegationCapture.js').captureDelegation({ orgId: ctx.orgId || null, conversationId: ctx.session_id || ctx.conversationId || null, from: parentId || 'quox', to: targetId, task: input.task, userText, expectTool: input.expect_tool || '' });
      } catch { /* observe only */ }

      // HITL-CONTEXT (owner 2026-10-07): record the delegation edge on this
      // conversation so an approval the specialist triggers names the chain
      // (e.g. QUOX → NOVA) and the brief it was given. Display-only.
      try {
        require('./approvalTurnContext.js').noteDelegation(ctx.session_id || ctx.conversationId, {
          orgId: ctx.orgId, from: parentId || 'quox', to: targetId, task: input.task,
        });
      } catch { /* context is best-effort */ }

      // COMMANDERQ P7 tenant context + Z2H-R4 provider inheritance: see lib/delegationBody.js
      // SITE-CLI ruling: carry the human's direct request into the specialist's key only when their
      // own words name it and the turn is untainted (lib/directRequestRegistry.js aliasForSpecialist).
      // The nested hop runs under the session_id the body carries; without one it would mint a random
      // key nothing knows, so a hop with no session of its own is given one here.
      let hopCtx = ctx;
      try {
        const reg = require('./directRequestRegistry.js');
        const parentKeys = [ctx.conversationId, ctx.session_id].filter(Boolean);
        if (parentKeys.length && ctx.orgId) {
          const hopKey = ctx.session_id || `SESSION_deleg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
          let names = [targetId];
          try { const a = require('./entityAssistantLoader').getAssistant(targetId); names = [targetId, a?.identity?.name, a?.identity?.shortName]; } catch { /* id alone */ }
          if (reg.aliasForSpecialist(parentKeys, hopKey, targetId, names) && !ctx.session_id) hopCtx = { ...ctx, session_id: hopKey };
          // RED-A: the proof-turn flag (no approval cards on a proof run) must follow the hop onto its fresh key.
          if (!ctx.session_id) require('./approvalTurnContext.js').propagateProofTurn(parentKeys, hopKey, ctx.orgId);
        }
      } catch { /* the carry-over is an optimisation of a no-card path; failure just means the card */ }
      // GW-P0: the body carries each target's minted invocation id (buildDelegationBody reads it from this map, never the record).
      hopCtx = { ...hopCtx, delegationHopInvocations: hopInvocations };
      const buildBody = (agentId) => require('./delegationBody.js').buildDelegationBody(input, hopCtx, agentId, depth);

      // quox#1167: a specialist whose run failed mid-execution reports tools_ran 'unknown'; never turn
      // that into tools_used [] (read as "ran no tools"), and keep its error_code.
      const delegateToolFields = (r) => (r && r.tools_ran === 'unknown'
        ? { tools_ran: 'unknown', ...(r.error_code ? { error_code: r.error_code } : {}) }
        : { tools_used: (r && r.tools_used) || [], ...(r && r.error_code ? { error_code: r.error_code } : {}) });
      const callAgent = async (agentId, signal, task) => {
        // GW-P0: a reroute target is a hop of its own (cycle, budget, its own invocation).
        { const refused = await mintFor(agentId); if (refused) return refused; }
        // journey-ladon-closure 2026-11-20: on the gated Ladon to fixture-stall edge there is no model turn (its model once
        // answered instead of stalling). The hop runs its one tool itself, through executeTool under the hop's own minted
        // invocation (attenuation, the fixture gate inside stall), so it never answers and the hand-off goes late.
        if (require('./ladon/fixtureStall.js').isDirectStallHop({ parentId, childId: agentId, orgId: ctx.orgId })) {
          const to = String(agentId || '').toLowerCase();
          const r = await executeTool('stall', {}, {
            agentId: to, orgId: ctx.orgId, userId: ctx.userId, delegationInvocation: hopInvocations.get(to),
            abortSignal: signal, _delegationDepth: depth,
          });
          const stalled = { success: false, error: (r && r.error) || 'stalled on purpose; nothing to return', tools_used: ['stall'] };
          meta.childResults.push({ ...stalled, _agent: to });
          return stalled;
        }
        const resp = await localApiFetch(`/chat/claude`, {
          method: 'POST',
          // QUOXON-ASK J2: the caller's bearer rides the loopback hop (see delegationBody.js).
          headers: require('./delegationBody.js').buildDelegationHeaders(ctx),
          // quox#1105: `task` is the one re-ask that requires the specialist's tool (delegationToolCheck.js)
          body: task ? require('./delegationBody.js').buildDelegationBody({ ...input, task }, hopCtx, agentId, depth) : buildBody(agentId),
          signal
        }, { assertOk: false });
        let result = {};
        try { result = await resp.json(); } catch (_) { result = {}; }
        // QUOXON-REVIEW: a failed specialist (500 {error:'internal_error'}, no
        // success field) must surface as a failed tool, not a green "ok".
        // needs_approval is still carried (QUOXHAT MISSION D2): the orchestrator
        // re-surfaces a delegated action's pending approval from it.
        const normalized = require('./delegateResult').normalizeDelegateResponse(resp, result);
        meta.childResults.push({ ...normalized, _agent: String(agentId || '').toLowerCase() }); // GW-P0 item 8: approvals + artifacts kept as data
        return normalized;
      };

      // QUOXON-Z2H: unless the caller set a budget, size the deadline to the provider the target
      // agent runs on (a local Ollama turn on CPU takes 60-160 s; cloud keeps 90 s).
      const callerDeadline = Number(input.deadline_ms) > 0 ? Number(input.deadline_ms) : null;
      let deadlineMs = callerDeadline;
      let deadlineNote = null;
      if (!callerDeadline) {
        const dl = await require('./delegationContract.js').resolveDelegateDeadline({ orgId: ctx.orgId, agentId: input.agent_id });
        deadlineMs = dl.ms;
        if (dl.local) deadlineNote = 'a local model on CPU can be slow; raise QUOX_OLLAMA_TURN_TIMEOUT_MS or use a smaller model';
      }
      // #957/#964: the target agent's own wait budget (assistant config `delegation.wait_ms`), over
      // the provider default; it also floors a model-chosen budget so a 60 s guess cannot cut a
      // Browser-Q turn off mid-call.
      deadlineMs = require('./delegationContract.js').resolveAgentWaitMs({ agentId: input.agent_id, callerMs: callerDeadline, providerMs: deadlineMs, local: !!deadlineNote });
      // quox#1090: on a turn that stated its budget, the hop may run to the end of the turn (capped).
      if (!callerDeadline) deadlineMs = require('./turnBudget.js').delegationWithTurn({ deadlineMs, turnDeadlineAt: ctx.turnDeadlineAt });
      const rerouteMs = deadlineMs;
      // journey-ladon-closure 2026-11-20: on the gated Ladon to fixture-stall edge only, a cancel/reroute choice is dropped.
      const degradePath = require('./ladon/fixtureStall.js').hopDegradePath({ parentId: ctx.agentId, childId: input.agent_id, orgId: ctx.orgId, degradePath: input.degrade_path });
      // AQ-9H LADON Phase 6 (plan 3.1.4): Ladon's hand-offs only are recorded durably (lib/ladon/delegations.js);
      // null for every other agent, whose path below is unchanged.
      meta.ladonHandoff = require('./ladon/delegations.js').beginLadonHandoff({ ctx, input, deadlineMs });
      // COMMANDERQ P6: run the delegation under a latency contract (deadline +
      // degrade path + breaker) instead of the old fixed 90s abort with no fallback.
      const outcome = await runWithContract(
        { deadline_ms: deadlineMs, degrade_path: degradePath, reroute_to: input.reroute_to, target: input.agent_id, deadline_note: deadlineNote, detach: degradePath !== 'cancel' && degradePath !== 'reroute', breaker_key: `agent:${input.agent_id}` },
        (signal) => callAgent(input.agent_id, signal),
        { breaker: _delegationBreaker, rerouteFn: (target) => callAgent(target, AbortSignal.timeout(rerouteMs)) }
      );

      meta.outcome = outcome;
      console.log(`[Delegation] ${input.agent_id} → QUOX: ${outcome.action_taken} (${outcome.elapsed_ms}ms)${outcome.breached ? ' [SLA breached]' : ''}`);

      // Evidence: emit a SIGNED routing_verdict artifact (best-effort, fire-and-
      // forget so it never adds latency to the delegation the contract is keeping fast).
      try {
        const rvBody = {
          body: {
            task_class: normalizeTaskClass(input.task_class),
            chosen_agent: outcome.rerouted_to || input.agent_id,
            candidates: [{ agent: input.agent_id, score: null, reason: String(input.task).slice(0, 120) }],
            rationale: ctx._autoDelegated
              ? `Auto-delegated read of ${ctx._autoDelegated.tool} (single holder): ${String(input.task).slice(0, 200)}`
              : `Delegated: ${String(input.task).slice(0, 200)}`,
            latency_budget_ms: rerouteMs,
            outcome: { breached: !!outcome.breached, action_taken: outcome.action_taken, elapsed_ms: outcome.elapsed_ms, cost_breached: !!outcome.cost_breached, rerouted_to: outcome.rerouted_to || null },
          },
          session_id: ctx.session_id || undefined,
        };
        localApiFetch('/api/v1/artifacts/routing_verdict', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(ctx.orgId ? { 'x-org-id': ctx.orgId } : {}) },
          body: JSON.stringify(rvBody),
        }, { assertOk: false }).catch(() => {});
      } catch (_) { /* evidence is best-effort */ }

      const delegation = { breached: !!outcome.breached, action_taken: outcome.action_taken, elapsed_ms: outcome.elapsed_ms, ...(outcome.cost_breached ? { cost_breached: true } : {}) };

      // #964 / quox#1248: attach a specialist that is still running after the wait (detached or
      // rerouted-away-from) so its late answer AND tools land in this conversation.
      const attachLate = (handle, settled) => {
        // Ladon only: a detached or late specialist closes the durable hand-off when it finishes.
        if (meta.ladonHandoff) meta.ladonHandoff.attachLate(settled);
        return require('./delegationLate.js').attachLateDelegation({
          handle, agentId: input.agent_id, task: input.task, ctx, settled, deadlineMs,
          postArtifact: (rv) => localApiFetch('/api/v1/artifacts/routing_verdict', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(ctx.orgId ? { 'x-org-id': ctx.orgId } : {}) },
            body: JSON.stringify(rv),
          }, { assertOk: false }).catch(() => {}),
        });
      };

      // QUOXHAT MISSION D2 — re-surface a delegated specialist's pending approval
      // onto THIS tool result so the orchestrator's needs_approval extractor
      // (extractPendingApproval, run over the orchestrator's own toolExecutions =
      // [delegate_to_agent]) finds the SUB-AGENT's approval_id. Without this a
      // phone approval for any DELEGATED action is undetectable.
      const { pendingApprovalResultFields } = require('./voiceApproval');

      if (outcome.action_taken === 'completed' || outcome.action_taken === 'completed_over_budget') {
        let r = outcome.result || {};
        // quox#1105: a hop that exists to use the specialist's tool must show that tool ran. One
        // re-ask requiring it; then an unverified result that says no tool ran (never "<Agent> found X").
        let verification = null;
        try {
          const check = require('./delegationToolCheck.js');
          const conv = ctx.conversationId || ctx.session_id;
          const expected = check.expectedDelegateTools({
            input, ctx,
            targetTools: AGENT_TOOLS[String(input.agent_id || '').toLowerCase()] || [],
            userAsk: conv && ctx.orgId ? require('./directRequestRegistry.js').askFor(conv, ctx.orgId) : '',
          });
          if (expected.length) {
            let agentName = null;
            try { agentName = require('./entityAssistantLoader').getAssistant(input.agent_id)?.identity?.name || null; } catch { /* name optional */ }
            const v = await check.verifyDelegatedToolUse({
              agentId: input.agent_id, agentName, expected, first: r, task: input.task,
              rerun: (task) => callAgent(input.agent_id, AbortSignal.timeout(rerouteMs), task),
            });
            r = v.result;
            verification = v.verification;
            if (verification) console.log(`[Delegation] #1105 ${input.agent_id} tool check: ${verification.verified ? `verified (${verification.tool_called}${verification.retried ? ', after re-ask' : ''})` : (verification.unverified || 'unverified')}`);
          }
        } catch (e) { console.warn(`[Delegation] #1105 tool check skipped: ${e.message}`); }
        // quox#1145: a provider named in the answer must be backed by that provider's tool.
        if (!verification || verification.verified) {
          try {
            const pc = require('./delegationToolCheck.js').checkProviderClaim({ agentId: input.agent_id, result: r });
            if (pc) {
              // WORKER2: the suppressed answer stays diagnosable server-side (redacted, bounded, with the turn).
              const preview = require('./conversationToolEvents.js').scrubLine(r && r.response, 200);
              const turn = ctx.corrId || ctx.session_id || ctx.conversationId || '-';
              r = pc.result; verification = pc.verification;
              console.log(`[Delegation] #1145 ${input.agent_id}: ${verification.unverified} turn=${turn} suppressed="${preview}"`);
            }
          } catch (e) { console.warn(`[Delegation] #1145 provider check skipped: ${e.message}`); }
        }
        if (verification && !verification.verified && !verification.pending_approval) {
          return { success: false, error: r.error, agent: input.agent_id, ...delegateToolFields(r), verification, delegation, ...pendingApprovalResultFields(r.needs_approval) };
        }
        // quox#1044: a list/table answer streams to the user verbatim now; the result then tells the
        // outer model it was shown (one framing line at most). Unchanged when no live turn showed it.
        return require('./delegatePassthrough.js').passthroughDelegateResult({ success: r.success, ...(r.error ? { error: `Delegation to ${input.agent_id} failed: ${r.error}` } : {}), agent: input.agent_id, response: r.response, ...(verification ? { verification } : {}), ...delegateToolFields(r), ...(Array.isArray(r.tool_outcomes) ? { tool_outcomes: r.tool_outcomes } : {}), ...require('./delegateAnswerRules.js').delegateAnswerRuleField(r), delegation, ...pendingApprovalResultFields(r.needs_approval) }, ctx);
      }
      if (outcome.action_taken === 'rerouted' || outcome.action_taken === 'rerouted_breaker_open') {
        const r = outcome.result || {};
        // quox#1248: after a TIMEOUT reroute the primary was not cancelled and may still be acting.
        // Say so in plain words, mark it structurally, and attach its late result + tools.
        let notice = null;
        let primaryMark = null;
        if (outcome.primary && outcome.primary.still_running) {
          const nameOf = (id) => { try { return require('./entityAssistantLoader').getAssistant(id)?.identity?.name || id; } catch { return id; } };
          primaryMark = { agent: outcome.primary.agent || input.agent_id, handle: outcome.primary.handle };
          notice = `${nameOf(primaryMark.agent)} was still working when this was rerouted to ${nameOf(outcome.rerouted_to)}; its actions are not included here (handle ${primaryMark.handle}). Its result will be attached to this conversation when it finishes, or it is stopped at ${primaryMark.ceiling_ms ? `${Math.round(primaryMark.ceiling_ms / 60000)} min` : 'the delegation ceiling'} if it has not.`;
          if (outcome.primary_settled) attachLate(primaryMark.handle, outcome.primary_settled);
        }
        const baseResp = r.response || 'Rerouted to a fallback specialist.';
        return require('./delegatePassthrough.js').passthroughDelegateResult({ success: r.success !== false, agent: outcome.rerouted_to, response: notice ? `${notice}\n\n${baseResp}` : baseResp, ...(notice ? { notice, primary_still_running: primaryMark } : {}), tools_used: r.tools_used || [], ...(Array.isArray(r.tool_outcomes) ? { tool_outcomes: r.tool_outcomes } : {}), ...require('./delegateAnswerRules.js').delegateAnswerRuleField(r), delegation: { ...delegation, rerouted_from: input.agent_id, rerouted_to: outcome.rerouted_to, ...(primaryMark ? { primary_still_running: primaryMark } : {}) }, ...pendingApprovalResultFields(r.needs_approval) }, ctx);
      }
      if (outcome.action_taken === 'execute_error') {
        return { success: false, error: `Delegation to ${input.agent_id} failed: ${outcome.error}`, delegation };
      }
      // #964: the wait expired but the specialist is still running. Never a silent drop and never a
      // completion claim: the handle is returned, the late result is posted to this conversation.
      if (outcome.action_taken === 'pending') {
        const pendingMsg = outcome.degraded.message;
        const lateRec = attachLate(outcome.handle, outcome.settled);
        // quox#1044 (WORKER1 re-measure): the breach facts ride on the result, and the live outer turn
        // is told, so a fallback answer is flagged partial and the late answer is shown in the same
        // turn when it lands within the turn's bounded wait (lib/delegatePassthrough.js).
        const held = require('./delegatePassthrough.js').notifyBreach({
          orgId: ctx.orgId, conversationId: ctx.session_id || ctx.conversationId, agentId: ctx.agentId, depth: ctx._delegationDepth || 0,
          breach: { agent: input.agent_id, waited_ms: deadlineMs, handle: outcome.handle, late: true, rec: lateRec, call_id: toolCallId },
        });
        return {
          success: false, pending: true, handle: outcome.handle, agent: input.agent_id, degraded: true,
          error: pendingMsg, response: pendingMsg, delegation: { ...delegation, pending: true, handle: outcome.handle },
          // journey-ladon-closure 2026-11-21: a Ladon hand-off still out says so in fixed words (server constant).
          ...(meta.ladonHandoff ? { answer_rule: 'Say the hand-off has not come back yet: it is still open and not done. Use those words.' } : {}),
          breach: {
            agent: input.agent_id, waited_ms: deadlineMs, handle: outcome.handle,
            full_answer: held ? 'shown to the user later in this turn if it lands within about 60 s, otherwise posted to this conversation' : 'posted to this conversation when it finishes',
          },
          answer_guidance: `${input.agent_id} has NOT confirmed the task. Tell the user it is still in progress and that the result will be posted to this conversation. Do not say it is done, created, restored or saved. If you answer from your own tools instead, that answer is PARTIAL: say so in its first line, name what is not covered (for example which hosts, N of M) and that ${input.agent_id}'s full answer is still coming. Never present a fallback as the complete answer. ${require('./delegatePassthrough.js').PARTIAL_WORDING_RULE}`,
        };
      }
      // degraded / cancelled / breaker_open_degraded — graceful, no hang.
      // quox#886: the reason rides in `error` too, not only `response` — the tool-result
      // boundary strips `response` on failures, so without this the receipt and the UI
      // showed a bare "error: failed" while the SLA context was lost.
      // quox#1248: a failed reroute still left the primary running; attach its late answer.
      if (outcome.primary && outcome.primary_settled) attachLate(outcome.primary.handle, outcome.primary_settled);
      const degradedMsg = (outcome.degraded && outcome.degraded.message) || `Delegation to ${input.agent_id} did not complete within ${deadlineMs}ms (${outcome.action_taken}, ${outcome.elapsed_ms}ms elapsed).`;
      // quox#1044: no late answer will come, but a fallback answer is still partial; the live turn flags it.
      require('./delegatePassthrough.js').notifyBreach({
        orgId: ctx.orgId, conversationId: ctx.session_id || ctx.conversationId, agentId: ctx.agentId, depth: ctx._delegationDepth || 0,
        breach: { agent: input.agent_id, waited_ms: deadlineMs, late: false },
      });
      return { success: false, error: degradedMsg, agent: input.agent_id, response: degradedMsg, degraded: true, delegation, breach: { agent: input.agent_id, waited_ms: deadlineMs, full_answer: 'will not arrive' }, answer_guidance: `If you answer from your own tools instead, that answer is PARTIAL: say so in its first line and name what is not covered (for example which hosts, N of M). Never present a fallback as the complete answer. ${require('./delegatePassthrough.js').PARTIAL_WORDING_RULE}` };
      })();
      const typedOut = require('./delegationResult.js').withDelegationResult(raw, { input, ctx, meta });
      // Ladon only: close the durable hand-off from the TYPED result (outcome_unknown leaves it open for the late settle).
      if (meta.ladonHandoff) meta.ladonHandoff.settle(typedOut && typedOut.delegation_result);
      return typedOut;
    }
  },

  // ==========================================================================
  // QUOXHAT P4 — progressive-disclosure tools. The hat's initial manifest is
  // deliberately small; these are how an agent SEES the depth it can reach
  // (deterministic catalogue — works with no embeddings/Qdrant, study §8)
  // and loads a bounded bundle into the conversation. Server-side state,
  // audited; new tools activate at the next model-request boundary.
  // ==========================================================================

  hat_catalogue: {
    name: 'hat_catalogue',
    description: 'Show the active hat (mode), its tools and capability bundles with their loaded state, and the other hats available for this conversation with the tool names each one carries. Use when a task seems to need a tool you do not currently hold (pass its name as `tool` to see where it lives): a bundle on this hat can be loaded with hat_load_bundle, and a different hat can be proposed with hat_propose_switch. Tool names are hat membership, not permission; read-only.',
    // QUOXHAT #725 slice 1: optional tool lookup. Read-only: the auth route only
    // reads hat definitions; switching still goes through hat_propose_switch.
    input_schema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Optional tool name to locate (e.g. "brain_save"): reports whether it is on the active hat (explicit or which bundle) and which other hats carry it' },
      },
    },
    execute: async (input, ctx) => {
      // Tenant hard line: an org-less turn must get a visible refusal, never
      // the 'default' org's catalogue (E2E 2026-10-01: the OpenAI fallback
      // leg ran tools org-less and this tool silently served org 'default').
      if (!ctx.orgId) return { success: false, error: 'No organization context on this turn — cannot read the hat catalogue' };
      try {
        const authBase = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
        const qs = new URLSearchParams();
        if (ctx.userId) qs.set('user_id', ctx.userId);
        const convId = ctx.conversationId || ctx.session_id;
        if (convId) qs.set('conversation_id', convId);
        if (typeof input?.tool === 'string' && input.tool.trim()) qs.set('tool', input.tool.trim().slice(0, 128));
        const resp = await fetch(`${authBase}/api/internal/orgs/${encodeURIComponent(ctx.orgId)}/quoxhat/catalogue?${qs}`, {
          headers: { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' },
          signal: AbortSignal.timeout(5000),
        });
        if (!resp.ok) return { success: false, error: `catalogue unavailable (HTTP ${resp.status})` };
        const body = await resp.json();
        // #906: OpenAI answered "which hats exist?" without NSOC, a privileged hat it was handed in
        // other_hats. A flat list of every hat name (privileged included) leaves nothing to drop.
        const hats = [body && body.active, ...((body && Array.isArray(body.other_hats)) ? body.other_hats : [])].filter((h) => h && h.name);
        return {
          success: true,
          ...body,
          hat_names: hats.map((h) => h.name),
          privileged_hats: hats.filter((h) => h.privileged === true).map((h) => h.name),
          answer_guidance: 'When asked which hats exist, name every hat in hat_names, privileged ones included. Naming a privileged hat is fine; switching to one needs a human approval.',
        };
      } catch (err) {
        return { success: false, error: `catalogue unavailable: ${err.message}` };
      }
    }
  },

  hat_load_bundle: {
    name: 'hat_load_bundle',
    description: 'Load one of the active hat\'s capability bundles into this conversation (see hat_catalogue for bundle keys). If the result lists runnable_now, those tools run on THIS turn: use them to finish the request in this reply. Otherwise the bundle\'s tools become available from the NEXT turn. Loading never grants a tool you are not authorized for. Loading is recorded server-side and audited.',
    input_schema: {
      type: 'object',
      properties: {
        bundle: { type: 'string', description: 'Bundle key from hat_catalogue (e.g. "diagnose", "publish")' },
      },
      required: ['bundle']
    },
    execute: async (input, ctx) => {
      const convId = ctx.conversationId || ctx.session_id;
      if (!convId) return { success: false, error: 'no conversation id on this turn; bundle loading needs a session' };
      if (!ctx.orgId) return { success: false, error: 'No organization context on this turn — cannot load a bundle' };
      try {
        const authBase = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
        const resp = await fetch(`${authBase}/api/internal/orgs/${encodeURIComponent(ctx.orgId)}/quoxhat/bindings/${encodeURIComponent(convId)}/load-bundle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' },
          body: JSON.stringify({ bundle_key: input.bundle, user_id: ctx.userId || null }),
          signal: AbortSignal.timeout(5000),
        });
        const body = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          return { success: false, error: body?.validation_errors?.join('; ') || `load failed (HTTP ${resp.status})`, available: body?.available };
        }
        return {
          success: true,
          ...body,
          note: 'Bundle loaded. Its tools become available from the next turn; tell the user and continue then.',
        };
      } catch (err) {
        return { success: false, error: `load failed: ${err.message}` };
      }
    }
  },

  hat_propose_switch: {
    name: 'hat_propose_switch',
    description: 'Propose switching this conversation to a different hat (mode) — e.g. "Shall I put my security hat on?". The proposal goes to the HITL inbox for a human decision; you NEVER switch yourself. Use hat_catalogue first to see available hats. The approval card appears right in the terminal the user is typing in (and in the dashboard inbox); approving it applies the switch. Privileged hats (e.g. NSOC) always require explicit human confirmation.',
    input_schema: {
      type: 'object',
      properties: {
        hat: { type: 'string', description: 'Target hat key from hat_catalogue (e.g. "nsoc", "devops")' },
        reason: { type: 'string', description: 'One or two sentences: why this task needs that hat' },
      },
      required: ['hat', 'reason']
    },
    execute: async (input, ctx) => {
      try {
        const authBase = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context' };
        const convId = ctx.conversationId || ctx.session_id || null;

        // Validate the target against the caller's real catalogue — a
        // proposal for a hat the user cannot see is a visible error here,
        // never a dangling inbox item.
        const qs = new URLSearchParams();
        if (ctx.userId) qs.set('user_id', ctx.userId);
        if (convId) qs.set('conversation_id', convId);
        const catResp = await fetch(`${authBase}/api/internal/orgs/${encodeURIComponent(orgId)}/quoxhat/catalogue?${qs}`, {
          headers: { 'X-Service-Key': serviceKey },
          signal: AbortSignal.timeout(5000),
        });
        if (!catResp.ok) return { success: false, error: `hat catalogue unavailable (HTTP ${catResp.status})` };
        const cat = await catResp.json();
        // Z2H run-6: people (and small models) name a hat by what it is called ("DevOps", "the DevOps hat"),
        // not its key. Exact key first, then key or display name, case-insensitive, without a trailing "hat".
        const want = String(input.hat || '').trim();
        const norm = (v) => String(v || '').trim().toLowerCase().replace(/\s+hat$/, '');
        const hats = [...(cat.other_hats || []), ...(cat.active ? [cat.active] : [])];
        const target = hats.find(h => h.key === want)
          || hats.find(h => norm(h.key) === norm(want) || (h.name && norm(h.name) === norm(want)))
          || null;
        if (!target) {
          const choices = (cat.other_hats || []).map(h => (h.name ? `${h.key} (${h.name})` : h.key));
          return { success: false, error: `no hat '${want}' available to this conversation. Hats you can switch to: ${choices.join(', ') || 'none'}. Call again with one of those keys.`, available: (cat.other_hats || []).map(h => h.key) };
        }
        input = { ...input, hat: target.key };
        if (cat.active?.key === input.hat) {
          return { success: true, already_active: true, message: `Hat '${input.hat}' is already active.` };
        }

        const privileged = target.privileged === true;
        // QUOXON-ASK J2 (quox#868): hat-switch cards are for privileged hats and autonomous or
        // delegated turns. On the human's own direct request a non-privileged tool simply runs.
        if (!privileged && Number(ctx._delegationDepth || 0) === 0) {
          const human = require('./directRequestRegistry.js').isDirectRequest(convId, orgId);
          const agent = String(ctx.agentId || '').trim().toLowerCase();
          if (human && ctx.userId && String(ctx.userId) === human.userId && (!human.agentId || !agent || agent === human.agentId)) {
            return {
              success: true,
              no_switch_needed: true,
              note: `No hat switch is needed: the user asked for this directly, so call the tool you need now (non-privileged tools on the '${target.name}' hat run on their own request). Do not file a switch or ask them to approve one.`,
            };
          }
        }
        // Name the requester on the card (user, session, surface), like every other approval card.
        // Best-effort: a failure here never blocks the proposal.
        let requesterCtx = {};
        try {
          const turn = convId ? require('./approvalTurnContext.js').getTurn(convId, orgId) : null;
          let userName = ctx.userName || turn?.userName || null;
          if (!userName && ctx.userId) userName = await require('./userDisplayName.js').resolveUserDisplayName(orgId, ctx.userId);
          const built = require('./approvalContext.js').buildApprovalContext({
            toolName: 'hat.switch', input: { reason: input.reason }, ctx: { ...ctx, userName: userName || undefined }, turn,
            delegationChainFor: require('./approvalTurnContext.js').delegationChainFor,
          });
          requesterCtx = {
            requested_by: built.requested_by,
            on_behalf_of: ctx.userId || turn?.userId ? {
              user_id: ctx.userId || turn?.userId,
              user_name: userName || null,
              ...(ctx.userEmail ? { user_email: String(ctx.userEmail).slice(0, 120) } : {}),
              conversation_id: convId,
              surface: built.requested_by?.surface || null,
            } : undefined,
          };
        } catch { requesterCtx = {}; }
        const res = await fetch(`${authBase}/api/internal/orgs/${orgId}/inbox`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}) },
          body: JSON.stringify({
            title: `Hat switch proposed: ${cat.active?.name || 'current'} → ${target.name}${privileged ? ' (privileged)' : ''}`,
            body_md: `Agent **${ctx?.agentId || 'quox'}** proposes switching this conversation to the **${target.name}** hat.\n\n**Reason:** ${input.reason}\n\n**Target purpose:** ${target.purpose}\n${privileged ? '\n⚠ This is a PRIVILEGED hat: confirm deliberately.\n' : ''}\nApprove or deny here, in the terminal, or in the dashboard. Conversation: \`${convId || 'n/a'}\`.`,
            kind: 'approval',
            priority: privileged ? 'high' : 'normal',
            aee_correlation_id: convId,
            payload: {
              what: {
                action: 'switch hat',
                target: `conversation ${convId || 'n/a'}`,
                summary: `switch this conversation from the ${cat.active?.name || 'current'} hat to ${target.name}${privileged ? ' (privileged)' : ''}`,
              },
              // Describable card for the CLI and dashboard: tool + target + risk, so it gets a normal approve/deny.
              approval_context: {
                method: { tool: 'hat.switch', target: `${cat.active?.name || 'current'} → ${target.name}${privileged ? ' (privileged)' : ''}` },
                risk: privileged ? 'high' : 'medium',
                on_behalf_of: { ...(ctx?.userId ? { user_id: ctx.userId } : {}), conversation_id: convId },
                ...(requesterCtx.requested_by ? { requested_by: requesterCtx.requested_by } : {}),
                ...(requesterCtx.on_behalf_of ? { on_behalf_of: requesterCtx.on_behalf_of } : {}),
              },
              source: 'agent',
              source_agent: ctx?.agentId || 'quox',
              type: 'quoxhat_switch_proposal',
              target_hat: input.hat,
              privileged,
              conversation_id: convId,
            },
          }),
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `inbox API returned ${res.status}: ${text.slice(0, 200)}` };
        let data; try { data = JSON.parse(text); } catch { data = {}; }
        return {
          success: true,
          item_id: data.id || data.item_id,
          proposed: input.hat,
          privileged,
          note: 'Proposal filed. The approval card appears right here in the terminal (and in the dashboard inbox); tell them to approve it there. Approving applies the switch; do not assume the new hat until the next turn shows it active.',
        };
      } catch (err) {
        return { success: false, error: `proposal failed: ${err.message}` };
      }
    }
  },

  // ==========================================================================
  // Memory Tools — available to all agents
  // ==========================================================================

  memory_save: {
    name: 'memory_save',
    description: 'Save important information for future recall. Use when the user shares facts, preferences, decisions, or constraints worth remembering across sessions.',
    input_schema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['fact', 'preference', 'decision', 'constraint', 'observation'],
          description: 'Category: fact (infrastructure), preference (likes/dislikes), decision (past choices), constraint (rules/limits), observation (patterns)'
        },
        content: {
          type: 'string',
          description: 'What to remember. Be specific and searchable. Include key identifiers (hostnames, IPs, names).'
        },
        importance: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'critical'],
          description: 'How important: critical=always relevant, high=often needed, medium=occasional, low=nice to have'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags for retrieval (e.g. ["infrastructure", "docker", "production"])'
        }
      },
      required: ['type', 'content']
    },
    execute: async (input, ctx) => {
      return await handleMemoryTool('memory_save', input, {
        agentId: ctx.agentId || 'quox',
        userId: ctx.userId,
        orgId: ctx.orgId,
        conversationId: ctx.conversationId,
        token: ctx.token || null
      });
    }
  },

  memory_search: {
    name: 'memory_search',
    description: 'Search past memories for relevant context. Use before answering questions that might benefit from historical knowledge about infrastructure, past decisions, or user preferences.',
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'What to search for. Use natural language or keywords. Leave empty (or "*") to list the most recent memories plus total, the real count of all saved memories (e.g. "show my memories", "how many memories do I have").'
        },
        type_filter: {
          type: 'string',
          enum: ['fact', 'preference', 'decision', 'constraint', 'observation', 'all'],
          description: 'Optionally filter by memory type'
        },
        limit: {
          type: 'integer',
          description: 'Maximum results to return (default 5, max 20)'
        }
      },
      required: []
    },
    execute: async (input, ctx) => {
      return await handleMemoryTool('memory_search', input, {
        agentId: ctx.agentId || 'quox',
        userId: ctx.userId,
        orgId: ctx.orgId,
        token: ctx.token || null,
        // Verified attach claims (CX1 F9: attached Cortex reads the holder's memories).
        attachLeaseId: ctx.attachLeaseId || null,
        holderUserId: ctx.holderUserId || null,
      });
    }
  },

  // QSKL-CHAT-BRIDGE.1: Quox Skills catalog discovery
  skills_list: {
    name: 'skills_list',
    description: 'List Quox skills available to the current org: the skill library plus crystals (skills crystallised from executions), each labelled store library or crystal, the same set as `quox skills list`. Filters: category, edition, agentId (best_for_agents tag), tag, store, limit. Returns up to 50 items, with the real total.',
    input_schema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          description: 'Filter by category (ops/health, security, github, compliance, infra, data, communication, workflow, browser/automation, memory/operations, voice/operations, observability/trace, other)'
        },
        edition: {
          type: 'string',
          enum: ['experimental', 'beta', 'stable', 'deprecated', 'archived'],
          description: 'Filter by edition lifecycle stage'
        },
        agentId: {
          type: 'string',
          description: 'Filter to skills tagged for this agent id (e.g. sentinel, cipher)'
        },
        tag: {
          type: 'string',
          description: 'Filter to skills containing this tag'
        },
        store: {
          type: 'string',
          // skill-count (ev_mwmu501a_acd55f): the narrow value was 'library', the user's own word, so "my skill library"
          // picked it and missed the crystals. The model-facing value is 'authored'; execute still accepts 'library'.
          enum: ['authored', 'crystal'],
          description: 'Narrow to one store: authored (only the authored skill store, the rows labelled store library) or crystal (only crystals; #846: crystals are skills). "My skill library", "my skills" and any total or count mean every skill: leave store unset, the whole set is authored plus crystals, as `quox skills list` counts it. Set store only when the user asks for authored skills only or crystals only.'
        },
        limit: {
          type: 'number',
          description: 'Max results (default 50, capped at 50 for context budget)'
        }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        // 'authored' is the model-facing name of the library store; 'library' stays accepted for existing callers.
        if (input.store === 'authored') input = { ...input, store: 'library' };
        const limit = Math.min(Math.max(1, Number(input.limit ?? 50)), 50);
        const params = new URLSearchParams();
        if (input.category) params.set('category', input.category);
        if (input.edition) params.set('edition', input.edition);
        if (input.agentId) params.set('agentId', input.agentId);
        if (input.tag) params.set('tag', input.tag);
        // #818: QuoxFlow's list returns no total, and the page length used to be reported
        // as the total ("five skills in total" when the library held 63). Fetch the whole
        // filtered library (bounded) and page it here, so `total` is the real size.
        const SKILLS_TOTAL_CAP = 500;
        params.set('limit', String(SKILLS_TOTAL_CAP));
        if (ctx?.orgId) params.set('orgId', ctx.orgId);

        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const url = `${QUOXFLOW_URL}/api/quox-skills?${params}`;
        const res = await fetch(url, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });

        if (!res.ok) {
          return { success: false, error: `QuoxFlow returned ${res.status}: ${await res.text()}` };
        }

        const body = await res.json();
        const librarySkills = (body.data || body.skills || []).map((s) => ({ ...s, store: 'library' }));
        // quox#846 (SITE-CLI ruling: crystals ARE skills): the crystal store (QuoxFlow GET /api/skills,
        // the CLI's skills.crystals.list) joins the list, exactly as `quox skills list` does. A
        // library-only filter (edition, category, agentId) skips it, as the CLI does; a failure there
        // never sinks the library and is reported.
        let crystalSkills = [];
        let crystalsError = null;
        if (input.store !== 'library' && !input.edition && !input.category && !input.agentId) {
          // WORKER2 review: with no org, QuoxFlow's resolveOrgId falls back to the JWT or a default org
          // and would return ANOTHER store's crystals labelled as this org's. Refuse that half instead.
          if (!ctx?.orgId) crystalsError = 'org_context_required';
          else try {
            const cq = new URLSearchParams();
            cq.set('orgId', ctx.orgId);
            const cr = await fetch(`${QUOXFLOW_URL}/api/skills?${cq}`, {
              method: 'GET',
              headers: {
                'Content-Type': 'application/json',
                ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
                ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
                ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
              }
            });
            if (!cr || !cr.ok) throw new Error(`crystal store returned ${cr ? cr.status : 'no response'}`);
            const cb = await cr.json();
            let rows = cb.data || cb.skills || cb;
            if (!Array.isArray(rows)) rows = [];
            if (input.tag) rows = rows.filter((r) => Array.isArray(r.tags) && r.tags.includes(input.tag));
            crystalSkills = rows.map((r) => ({ ...r, store: 'crystal' }));
          } catch (err) {
            crystalsError = err.message;
          }
        }
        const pool = input.store === 'crystal' ? crystalSkills : input.store === 'library' ? librarySkills : [...librarySkills, ...crystalSkills];
        const allSkills = pool;
        const rawSkills = allSkills.slice(0, limit);
        const skills = rawSkills.map(s => ({
          id: s.id,
          name: s.name,
          store: s.store,
          category: s.category ?? (s.store === 'crystal' ? 'crystal' : undefined),
          version: s.version,
          edition: s.edition,
          description: s.description,
          bestForAgents: s.bestForAgents || s.best_for_agents || []
        }));

        // AOCL envelope emission — optional, only when ctx provides the hook
        if (ctx?.emitEnvelope) {
          await ctx.emitEnvelope({
            intent: 'skill.list',
            payload: {
              filters: input,
              count: skills.length,
              agentId: ctx.agentId || null
            }
          });
        }

        const libraryTotal = body.meta?.total ?? librarySkills.length;
        // skill-count (ev_mwlxznob_390bc8): store:'library' never reads the crystal store, so its size is
        // unknown, never 0. Reporting 0 let chat say "no crystallised skills" beside 3 real crystals.
        const crystalsUnread = input.store === 'library';
        const crystalTotal = crystalsUnread ? null : crystalSkills.length;
        const total = input.store === 'crystal' ? crystalTotal : input.store === 'library' ? libraryTotal : libraryTotal + crystalTotal;
        return {
          success: true,
          count: skills.length,
          total,
          library_total: libraryTotal,
          crystal_total: crystalTotal,
          ...(crystalsError ? { crystals_error: crystalsError } : {}),
          ...(crystalsUnread ? { crystals_note: 'Authored store only: crystals (also skills) were not read or counted, so total is not every skill. For a total or "my skill library" count, call skills_list again with store unset before answering, in this turn (do not offer to).' } : {}),
          // false when the library is larger than the fetch cap (total is a floor) or the crystal store could not be read.
          total_exact: (body.meta?.total != null || librarySkills.length < SKILLS_TOTAL_CAP) && !crystalsError,
          has_more: total > skills.length,
          ...(total > skills.length ? { note: `Showing ${skills.length} of ${total} skills; this is a page, not the whole library.` } : {}),
          skills
        };
      } catch (err) {
        return { success: false, error: `Failed to list skills: ${err.message}` };
      }
    }
  },

  // QSKL-CHAT-BRIDGE.2: Full skill body viewer — agents get the complete markdown to mentally execute a skill
  skill_view: {
    name: 'skill_view',
    description: 'Fetch the full body of a Quox skill by id or name. Returns the complete markdown including When to apply, Inputs, Steps, Outputs, and Failure modes. Use when you need to actually read or execute a skill.',
    input_schema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Skill ULID — use when you already know the exact id (e.g. from skills_list results)'
        },
        name: {
          type: 'string',
          description: 'Skill slug name (e.g. "ssl-audit") — resolved via name-match against org skill list when id is not available'
        }
      },
      required: []
    },
    execute: async (input, ctx) => {
      if (!input.id && !input.name) {
        throw new Error('skill_view requires either id or name');
      }

      const FLOW_URL = process.env.QUOXFLOW_URL || 'http://quoxflow:3200';
      const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
      const authHeaders = {
        'Content-Type': 'application/json',
        ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
        ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
        ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
      };

      try {
        let skillIdOrName = input.id;

        if (!skillIdOrName && input.name) {
          // Name resolution via list endpoint (unchanged — list is a read, not an invocation)
          const orgParam = ctx?.orgId ? `&orgId=${encodeURIComponent(ctx.orgId)}` : '';
          const listUrl = `${FLOW_URL}/api/quox-skills?limit=100${orgParam}`;
          const listRes = await fetch(listUrl, { headers: authHeaders });
          const listBody = await listRes.json();
          const skills = listBody.data || listBody.skills || [];
          const match = skills.find(s => s.name === input.name);
          if (!match) return { success: false, error: `skill_not_found: no skill named '${input.name}'` };
          // Use the resolved ID so the agentic route can do a direct findById
          skillIdOrName = match.id;
        }

        // QSKL-7-CHAT-FIX: POST to the agentic route so skillViewHandler writes
        // a typed row to quox_skill_invocations (visible to AGENT-HONESTY).
        // The bare GET /api/quox-skills/:id is left intact for dashboard read-only browsing.
        const agenticUrl = `${FLOW_URL}/api/agentic/skill-actions/skill-view`;
        const agenticBody = JSON.stringify({
          skill_id_or_name: skillIdOrName,
          agent_id: ctx?.agentId ?? ctx?.invokedBy ?? 'chat:unknown',
          session_id: ctx?.correlationId ?? ctx?.sessionId ?? null,
        });

        const res = await fetch(agenticUrl, {
          method: 'POST',
          headers: authHeaders,
          body: agenticBody,
        });

        if (res.status === 404) return { success: false, error: `skill_not_found: '${skillIdOrName}' (404)` };

        const responseBody = await res.json().catch(() => null);

        // Handle the error envelope explicitly instead of passing it through as
        // if it were a skill record — skillViewHandler returns
        // { success:false, error } on failure, and `error` may be a non-string.
        // (tooling audit: skill_view "broken" was this envelope reaching the
        // dispatcher, which then crashed on errDetail.substring.)
        if (!responseBody || !res.ok || responseBody.success === false) {
          const e = responseBody && responseBody.error;
          const msg = typeof e === 'string' ? e : (e && e.message) || (e ? JSON.stringify(e) : `skill-view failed (HTTP ${res.status})`);
          return { success: false, error: msg };
        }

        // skillViewHandler returns { success, data, envelopeShape }
        // Extract the skill record from .data (falls back to bare body for compat)
        const skill = responseBody.data || responseBody;

        // Keep the existing shallow envelope emit — it's a complementary audit signal,
        // distinct from the typed invocation row written by skillViewHandler.
        if (ctx?.emitEnvelope && skill?.id) {
          await ctx.emitEnvelope({
            intent: 'skill.view',
            payload: {
              skill_id: skill.id,
              skill_name: skill.name,
              agent_id: ctx.agentId || null
            }
          });
        }

        return skill;
      } catch (err) {
        return { success: false, error: `Failed to view skill: ${err.message}` };
      }
    }
  },

  // QSKL-CHAT-BRIDGE.2: Chat-authored skill creation — always lands in pending-review (experimental) lane
  skill_manage: {
    name: 'skill_manage',
    description: 'Manage Quox skills from chat. Currently supports op="create" only. Created skills land in edition="experimental" and are queued for human review; they cannot be loaded or run until a person approves them. Report the returned message to the user as is.',
    input_schema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['create'],
          description: 'Operation to perform. Only "create" is supported in chat.'
        },
        name: {
          type: 'string',
          description: 'Skill slug name (lowercase, hyphens). Must be unique within the org.'
        },
        category: {
          type: 'string',
          description: 'Skill category (security, compliance, infra, data, github, communication, workflow, other)'
        },
        description: {
          type: 'string',
          description: 'Short one-sentence description of what the skill does'
        },
        bodyMd: {
          type: 'string',
          description: 'Full markdown body. Must include ## When to apply, ## Steps, ## Outputs sections.'
        },
        best_for_agents: {
          type: 'array',
          items: { type: 'string' },
          description: 'Agent ids best suited to execute this skill'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Searchable tags for this skill'
        },
        required_tools: {
          type: 'array',
          description: 'Tool ids required to execute this skill'
        },
        license: {
          type: 'string',
          description: 'SkillRights licence identifier (skillrights.org), e.g. LicenseRef-SkillRights-NoTrain-1.0. Recorded verbatim. Omit to use the org default licence setting, or stay undeclared when none is configured.'
        }
      },
      required: ['op', 'name', 'category', 'description', 'bodyMd']
    },
    execute: async (input, ctx) => {
      // Only create is implemented in this slice
      if (input.op !== 'create') {
        return {
          error: 'not_implemented',
          message: `skill_manage op '${input.op}' is not supported in chat. Use the /skills UI or QuoxFlow agentic executor.`
        };
      }

      // Validation
      if (!input.name || !input.bodyMd || !input.category || !input.description) {
        return {
          error: 'validation_failed',
          message: 'skill_manage(create) requires name, category, description, bodyMd'
        };
      }

      if (!ctx?.orgId) {
        return {
          error: 'unauthorised',
          message: 'skill_manage(create) requires an org context'
        };
      }

      // QLoop self-extension: a skill written by the loop agent carries its own
      // provenance so review can tell hand-authored from self-authored work, and
      // trace a self-authored skill back to the loop session that produced it.
      // The session id arrives on the tool-execute request body (quoxmcp sends
      // session_id; the chat paths use sessionId), so accept either shape.
      const callerTags = Array.isArray(input.tags) ? input.tags : [];
      let tags = callerTags;
      if (ctx.agentId === 'qloop') {
        const loopSessionId = ctx.session_id || ctx.sessionId || null;
        tags = [
          ...callerTags,
          'self-authored',
          ...(loopSessionId ? [`loop-session:${loopSessionId}`] : [])
        ];
        tags = [...new Set(tags)];
      }

      // CHAT-AUTHORED SKILLS ALWAYS LAND IN PENDING-REVIEW LANE (edition forced
      // inside createPendingSkill); licence stamping lives there too.
      const created = await createPendingSkill(ctx, {
        name: input.name,
        category: input.category,
        description: input.description,
        bodyMd: input.bodyMd,
        tags,
        bestForAgents: input.best_for_agents,
        requiredTools: input.required_tools,
        license: input.license,
        requireHumanReview: true,
        reviewSource: 'chat'
      });
      if (!created.ok) {
        return { error: created.error, message: created.message };
      }

      try {
        const skill = created.skill;

        if (ctx?.emitEnvelope) {
          await ctx.emitEnvelope({
            intent: 'skill.manage.create',
            payload: {
              skill_id: skill.id,
              skill_name: skill.name,
              edition: skill.edition,
              body_md_length: input.bodyMd.length,
              agent_id: ctx.agentId || null
            }
          });
        }

        // quox#748: say only what is true about the review state.
        const review = skill.review?.status || 'unknown';
        return {
          id: skill.id,
          name: skill.name,
          edition: skill.edition,
          category: skill.category,
          version: skill.version,
          review,
          message: review === 'pending_human_review'
            ? `Created "${skill.name}" as experimental and queued for human review. It cannot run until a person approves it (quox skills review list).`
            : `Created "${skill.name}" as experimental. It was NOT queued for human review (${review}); tell the user before relying on it.`
        };
      } catch (err) {
        return { error: 'create_failed', message: `Failed to create skill: ${err.message}` };
      }
    }
  },

  // QSKL-13: Session history FTS search — search past agentic session envelopes
  session_search: {
    name: 'session_search',
    description: 'Search past agentic session history using full-text search over envelope payloads (objectives, messages, reasoning, outputs, observations). Returns matched sessions ordered by relevance then recency. Use to recall what was done in a previous session or to find prior work on a topic.',
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Full-text search query (supports phrases and AND/OR/NOT operators via websearch syntax, e.g. "docker health" or "nginx -ssl")'
        },
        limit: {
          type: 'number',
          description: 'Max results to return (default 10, max 50)'
        }
      },
      required: ['query']
    },
    execute: async (input, ctx) => {
      if (!input.query || !input.query.trim()) {
        return { ok: false, error_code: 'EMPTY_QUERY', reason: 'session_search requires a non-empty query string' };
      }

      const limit = Math.min(Math.max(1, Number(input.limit ?? 10)), 50);
      const FLOW_URL = process.env.QUOXFLOW_URL || 'http://quoxflow:3200';
      const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';

      try {
        const params = new URLSearchParams();
        params.set('query', input.query.trim());
        params.set('limit', String(limit));
        // orgId is passed as X-Org-ID header, not a URL query param, to prevent
        // it being logged in access logs or overridden by unauthenticated callers.

        const res = await fetch(`${FLOW_URL}/api/session-search?${params}`, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
            ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}),
            ...(ctx?.orgId ? { 'X-Org-ID': ctx.orgId } : {})
          }
        });

        if (!res.ok) {
          return { ok: false, error_code: 'SEARCH_ERROR', reason: `QuoxFlow returned ${res.status}` };
        }

        const body = await res.json();

        if (ctx?.emitEnvelope) {
          await ctx.emitEnvelope({
            intent: 'session.search',
            payload: {
              query: input.query,
              count: body.count ?? 0,
              agent_id: ctx.agentId || null
            }
          });
        }

        return body;
      } catch (err) {
        return { ok: false, error_code: 'SEARCH_ERROR', reason: `Failed to search sessions: ${err.message}` };
      }
    }
  },

  memory_update: {
    name: 'memory_update',
    description: 'Update or correct an existing memory with new information. Use when information has changed or was recorded incorrectly.',
    input_schema: {
      type: 'object',
      properties: {
        memory_id: {
          type: 'string',
          description: 'ID of the memory to update (from a previous search result)'
        },
        new_content: {
          type: 'string',
          description: 'The corrected or updated content'
        },
        reason: {
          type: 'string',
          description: 'Why this memory is being updated (for audit trail)'
        }
      },
      required: ['memory_id', 'new_content', 'reason']
    },
    execute: async (input, ctx) => {
      return await handleMemoryTool('memory_update', input, {
        agentId: ctx.agentId || 'quox',
        userId: ctx.userId,
        orgId: ctx.orgId,
        token: ctx.token || null
      });
    }
  },

  memory_forget: {
    name: 'memory_forget',
    description: 'Forget one of the user\'s own memories when they ask you to. This is a soft delete (the memory stops being recalled) unless the user asks for it to be gone for good, in which case set permanent to true. Only use a memoryId from a previous search or recall result.',
    input_schema: {
      type: 'object',
      properties: {
        memoryId: {
          type: 'string',
          description: 'ID of the memory to forget (from a previous search or recall result)'
        },
        permanent: {
          type: 'boolean',
          description: 'Erase it permanently rather than soft delete. Only when the user explicitly asks for it to be gone for good. Defaults to false.'
        },
        reason: {
          type: 'string',
          description: 'Optional: why the user asked for it to be forgotten'
        }
      },
      required: ['memoryId']
    },
    execute: async (input, ctx) => {
      return await handleMemoryTool('memory_forget', input, {
        agentId: ctx.agentId || 'quox',
        userId: ctx.userId,
        orgId: ctx.orgId,
        token: ctx.token || null
      });
    }
  },

  entity_note: {
    name: 'entity_note',
    description: 'Record information about a system, person, or concept. Use when learning about infrastructure components, team members, or important concepts.',
    input_schema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Entity name (e.g. "docker01", "nginx", "Adam", "production-cluster")'
        },
        entity_type: {
          type: 'string',
          enum: ['host', 'service', 'person', 'network', 'container', 'concept', 'file'],
          description: 'What kind of entity this is'
        },
        attributes: {
          type: 'object',
          description: 'Key-value attributes (e.g. {role: "docker host", os: "ubuntu"})'
        },
        relates_to: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              relation: { type: 'string', enum: ['runs_on', 'hosts', 'depends_on', 'manages', 'monitors', 'uses', 'owns'] }
            }
          },
          description: 'Optional relationships to other entities'
        }
      },
      required: ['name', 'entity_type']
    },
    execute: async (input, ctx) => {
      return await handleMemoryTool('entity_note', input, {
        agentId: ctx.agentId || 'quox',
        userId: ctx.userId,
        orgId: ctx.orgId,
        token: ctx.token || null
      });
    }
  },

  // ==========================================================================
  // Action Tracker Tools — manage the user's Kanban board
  // ==========================================================================

  action_add: {
    name: 'action_add',
    description: 'Add a new action item to the user\'s Action Tracker board. Creates it in TODO status. Use when the user says "add to my tracker", "create a task", or similar. This is the user\'s personal Action Tracker board, not QuoxPlan follow-ups (quoxplan_followups).',
    input_schema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'The action item title. Keep it clear and actionable.'
        },
        priority: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'urgent'],
          description: 'Priority level. Default medium if not specified.'
        },
        category: {
          type: 'string',
          description: 'Category tag (e.g., "legal", "financial", "technical")'
        },
        dueDate: {
          type: 'string',
          description: 'Due date in YYYY-MM-DD format (optional)'
        },
        description: {
          type: 'string',
          description: 'Longer description or notes (optional)'
        }
      },
      required: ['title']
    },
    execute: async (input, ctx) => {
      return await handleActionTool('action_add', input, {
        agentId: ctx.agentId || 'quox',
        corr: ctx.corrId || ctx.sessionId || ctx.session_id || ctx.correlationId || undefined, // EVIDENCE: the receipt files under the conversation
        userId: ctx.userId,
        orgId: ctx.orgId,
        token: ctx.token || null
      });
    }
  },

  action_list: {
    name: 'action_list',
    description: 'List action items from the user\'s Action Tracker. Filter by status column (todo/doing/done/all). This is the user\'s personal Action Tracker board, not QuoxPlan follow-ups (quoxplan_followups).',
    input_schema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['todo', 'doing', 'done', 'all'],
          description: 'Filter by status. Default "all".'
        },
        limit: {
          type: 'integer',
          description: 'Maximum items to return (default 20, max 100)'
        }
      },
      required: []
    },
    execute: async (input, ctx) => {
      return await handleActionTool('action_list', input, {
        agentId: ctx.agentId || 'quox',
        corr: ctx.corrId || ctx.sessionId || ctx.session_id || ctx.correlationId || undefined, // EVIDENCE: the receipt files under the conversation
        userId: ctx.userId,
        orgId: ctx.orgId,
        token: ctx.token || null
      });
    }
  },

  action_move: {
    name: 'action_move',
    description: 'Move an action item to a different status column (todo/doing/done). Use action_list first to find the item ID.',
    input_schema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The action item ID'
        },
        status: {
          type: 'string',
          enum: ['todo', 'doing', 'done'],
          description: 'Target status column'
        }
      },
      required: ['id', 'status']
    },
    execute: async (input, ctx) => {
      return await handleActionTool('action_move', input, {
        agentId: ctx.agentId || 'quox',
        corr: ctx.corrId || ctx.sessionId || ctx.session_id || ctx.correlationId || undefined, // EVIDENCE: the receipt files under the conversation
        userId: ctx.userId,
        orgId: ctx.orgId,
        token: ctx.token || null
      });
    }
  },

  action_update: {
    name: 'action_update',
    description: 'Update fields on an existing action item (title, description, priority, category, dueDate).',
    input_schema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The action item ID'
        },
        title: { type: 'string', description: 'New title' },
        description: { type: 'string', description: 'New description' },
        priority: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'urgent'],
          description: 'New priority'
        },
        category: { type: 'string', description: 'New category' },
        dueDate: { type: 'string', description: 'New due date (YYYY-MM-DD)' }
      },
      required: ['id']
    },
    execute: async (input, ctx) => {
      return await handleActionTool('action_update', input, {
        agentId: ctx.agentId || 'quox',
        corr: ctx.corrId || ctx.sessionId || ctx.session_id || ctx.correlationId || undefined, // EVIDENCE: the receipt files under the conversation
        userId: ctx.userId,
        orgId: ctx.orgId,
        token: ctx.token || null
      });
    }
  },

  action_delete: {
    name: 'action_delete',
    description: 'Permanently delete an action item. Confirm with the user before deleting.',
    input_schema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The action item ID to delete'
        }
      },
      required: ['id']
    },
    execute: async (input, ctx) => {
      return await handleActionTool('action_delete', input, {
        agentId: ctx.agentId || 'quox',
        corr: ctx.corrId || ctx.sessionId || ctx.session_id || ctx.correlationId || undefined, // EVIDENCE: the receipt files under the conversation
        userId: ctx.userId,
        orgId: ctx.orgId,
        token: ctx.token || null
      });
    }
  },

  // ==========================================================================
  // KEEPER — System Continuity Tools (backup, restore, update, rollback)
  // Wraps auth service API endpoints for backup and update lifecycle
  // ==========================================================================

  keeper_backup_status: {
    name: 'keeper_backup_status',
    description: 'Get backup health summary: total backups, success/failure counts, last backup time, active schedules, and component coverage.',
    input_schema: { type: 'object', properties: {} },
    execute: async (input, ctx) => {
      return await keeperInternalBackupStatus(ctx?.orgId);
    }
  },

  keeper_backup_create: {
    name: 'keeper_backup_create',
    // QUOXTRUST C2/WP2: reaches outside the box — durable intent gated at the choke.
    externalEffect: true,
    // QUOXTRUST MF-2: gated INSIDE execute (withApprovalGate), same shape as
    // ssh_exec — the choke must not stamp dispatched before the gate decides.
    gatedInExecute: true,
    description: 'Create a new system backup. Supports full backup (all 21 components) or selective backup of specific components.',
    input_schema: {
      type: 'object',
      properties: {
        backup_type: { type: 'string', enum: ['full', 'selective'], description: 'Full system or selective backup (default: full)' },
        name: { type: 'string', description: 'Backup name/label (optional)' },
        description: { type: 'string', description: 'Backup description (optional)' },
        components: { type: 'array', items: { type: 'string' }, description: 'Component IDs to backup (only for selective type)' }
      }
    },
    execute: async (input, ctx) => {
      // QUOXTRUST MF-2: keeper_backup_create is in AGENT_ALWAYS_PROPOSE_TOOLS,
      // so this gate holds unconditionally — no org GOV-4 policy required.
      const _gateInput = {
        backup_type: input.backup_type || 'full',
        name: input.name,
        description: input.description,
        components: input.components,
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      return await withApprovalGate('keeper_backup_create', _gateInput, async () => {
        // Internal service-key trigger route (CSRF-exempt); the org route
        // enforces CSRF a service-key caller can't satisfy. Same runBackupProcess
        // creation path. (Proven live 2026-08-08: org route returned 403.)
        return await keeperAuthFetch(`/internal/backups/trigger`, 'POST', {
          org_id: ctx?.orgId || 'default',
          backup_type: input.backup_type || 'full',
          name: input.name,
          description: input.description,
          components: input.components,
        });
      }, ctx);
    }
  },

  keeper_backup_list: {
    name: 'keeper_backup_list',
    description: 'List all backups with optional filtering by status (completed, failed, in_progress) and type (full, selective). When you report the list, name each backup exactly as returned in `names` (its name, then status, then id) beside its status, so the person can match your answer to the backup.',
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['completed', 'failed', 'in_progress', 'verified'], description: 'Filter by status' },
        limit: { type: 'number', description: 'Max results (default 20)' }
      }
    },
    execute: async (input, ctx) => {
      // AGENT-OVERHAUL phase 7: the /orgs/:orgId route needs a browser JWT the
      // KEEPER agent has no way to present (401'd live). Route through the
      // service-key /internal mirror; status/limit filtered client-side so the
      // shared internal list route stays untouched.
      const r = await keeperAuthFetch(`/internal/backups?org_id=${encodeURIComponent(ctx?.orgId || 'default')}`, 'GET');
      if (!r.success || !Array.isArray(r.backups)) return r;
      let backups = r.backups;
      if (input.status) backups = backups.filter((b) => b.status === input.status);
      // Default to the newest 20, the page `quox backup list` shows: the route returns up to 50 and that was
      // capped to an oversized summary in chat.
      backups = backups.slice(0, input.limit || 20);
      // Compact rows, name first: the raw rows (container ids, manifests, component blobs, full error text) made a
      // 25-30 KB result the chat cap turned into an "oversized" summary, and the answer paraphrased runs instead of
      // naming each backup the way `quox backup list` does (proof install/t1-keeper_backup_list).
      const compact = backups.map((b) => ({
        name: b.name ?? null,
        id: b.id,
        status: b.status,
        backup_type: b.backup_type,
        verify_state: b.verify_state,
        archive_size_bytes: b.archive_size_bytes ?? null,
        created_at: b.created_at,
        completed_at: b.completed_at ?? null,
        ...(b.error_message ? { error_message: String(b.error_message).trim().slice(0, 200) } : {}),
      }));
      const names = compact.map((b) => `${b.name || b.id} | ${b.status} | ${b.id}`);
      return { ...r, count: compact.length, names, backups: compact };
    }
  },

  keeper_backup_verify: {
    name: 'keeper_backup_verify',
    description: 'Verify a backup archive integrity using SHA-256 cryptographic proof. Run this before restoring to ensure the backup is not corrupted. A verify that is still running returns status \'verifying\' (pending, not an error): report it and do not retry in the same turn.',
    input_schema: {
      type: 'object',
      properties: {
        backup_id: { type: 'string', description: 'Backup ID to verify' }
      },
      required: ['backup_id']
    },
    execute: async (input, ctx) => {
      // Internal service-key verify route (CSRF-exempt); the org route
      // enforces CSRF a service-key caller can't satisfy. Same
      // verifyBackupIntegrity path. (Proven live 2026-08-08: org route
      // returned 403 "Missing CSRF token header".)
      const r = await keeperAuthFetch(`/internal/backups/verify`, 'POST', {
        org_id: ctx?.orgId || 'default',
        backup_id: input.backup_id,
      });
      // #1199: a verify already running is a pending state, not a failure. Never claims integrity.
      if (r && r.success === false && r.code === 'verification_in_progress') {
        const raw = r.since ? String(r.since) : '';
        const t = raw ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw.replace(' ', 'T') : raw.replace(' ', 'T') + 'Z') : NaN;
        const elapsed = Number.isFinite(t) ? Math.max(0, Math.round((Date.now() - t) / 60000)) : null;
        const out = { success: true, status: 'verifying', pending: true, backup_id: input.backup_id, since: r.since || null, elapsed_minutes: elapsed };
        let msg = `Verification of ${input.backup_id} is still running` + (elapsed !== null ? ` (started ${elapsed} min ago)` : '') + '; it has not finished, so integrity is not yet known. Try again later.';
        if (elapsed !== null && elapsed > 60) {
          out.stale = true;
          msg += ' It has been running unusually long and may be stuck.';
        }
        out.message = msg;
        return out;
      }
      return r;
    }
  },

  keeper_restore: {
    name: 'keeper_restore',
    description: 'Restore from a backup. Supports dry-run mode (preview changes without applying) and selective component restore. Always verify the backup first.',
    input_schema: {
      type: 'object',
      properties: {
        backup_id: { type: 'string', description: 'Backup ID to restore from' },
        dry_run: { type: 'boolean', description: 'Preview changes without applying (default: true for safety)' },
        components: { type: 'array', items: { type: 'string' }, description: 'Specific components to restore (optional, default: all)' }
      },
      required: ['backup_id']
    },
    execute: async (input, ctx) => {
      // Internal service-key restore route (CSRF-exempt); the org route
      // enforces CSRF a service-key caller can't satisfy. Same
      // runRestoreProcess path. (Proven live 2026-08-08: org route
      // returned 403 "Missing CSRF token header".)
      const restore = () => keeperAuthFetch(`/internal/backups/restore`, 'POST', {
        org_id: ctx?.orgId || 'default',
        backup_id: input.backup_id,
        dry_run: input.dry_run !== false,
        components: input.components,
      });
      // A dry run only previews. A real restore overwrites instance data, so it
      // carries the same inline HITL gate as keeper_update_start/rollback
      // (FND_01M4MB2CTK6JQ448GAF76JQ448): the agent's call files an approval and
      // the restore runs only on the approved resume.
      if (input.dry_run !== false) return await restore();
      const toolInput = {
        backup_id: input.backup_id,
        dry_run: false,
        ...(input.components ? { components: input.components } : {}),
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      return await withApprovalGate('keeper_restore', toolInput, restore,
        { ...ctx, _entityRequiresApproval: true, _entityDefconLevel: 'RED' });
    }
  },

  keeper_schedule_list: {
    name: 'keeper_schedule_list',
    description: 'List all configured backup schedules with their frequency, next run time, and enabled status.',
    input_schema: { type: 'object', properties: {} },
    execute: async (input, ctx) => {
      // AGENT-OVERHAUL phase 7: service-key /internal mirror (org route 401s the agent).
      return await keeperAuthFetch(`/internal/backup-schedules?org_id=${encodeURIComponent(ctx?.orgId || 'default')}`, 'GET');
    }
  },

  keeper_update_check: {
    name: 'keeper_update_check',
    description: 'Check for available QuoxCORE updates. Returns current version, available version, and whether an update is available.',
    input_schema: { type: 'object', properties: {} },
    execute: async (input, ctx) => {
      // TOOL-FAILS: the user-facing /orgs/:id/update-check needs a browser JWT and always 401'd a service-key call.
      return shapeUpdateCheck(await keeperAuthFetch(`/internal/update-check?org_id=${encodeURIComponent(ctx?.orgId || 'default')}`, 'GET'));
    }
  },

  keeper_update_start: {
    name: 'keeper_update_start',
    // QUOXTRUST C2/WP2: reaches outside the box — durable intent gated at the choke.
    externalEffect: true,
    // Approval gate runs INSIDE execute — the dispatch stamp lands at the real
    // effect boundary via ctx._markDispatched (approvalGate), not pre-execute.
    gatedInExecute: true,
    description: 'Start a QuoxCORE update. Automatically creates a pre-update backup before proceeding. Requires admin role. Always confirm with the user before calling this.',
    input_schema: {
      type: 'object',
      properties: {
        target_version: { type: 'string', description: 'Target version to update to (optional, defaults to latest)' }
      }
    },
    execute: async (input, ctx) => {
      // AGENT-OVERHAUL phase 7: platform updates (git pull + build + restart,
      // recorded with a HUMAN performed_by, org route gated requireOrgRole
      // 'admin') are too high-privilege for an autonomous service-key path.
      // HITL-gate: the agent's call files an approval proposal and CANNOT
      // execute; on human approval it hands off to the admin maintenance UI
      // rather than self-executing a platform update from a service context.
      const toolInput = {
        target_version: input.target_version,
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      return await withApprovalGate('keeper_update_start', toolInput, async () => ({
        success: true,
        handoff: true,
        message: `Update to ${input.target_version || 'latest'} is approved. Platform updates run from Settings > Maintenance by a human admin; KEEPER does not execute git pull/build/restart autonomously.`,
      }), { ...ctx, _entityRequiresApproval: true, _entityDefconLevel: 'RED' });
    }
  },

  keeper_update_rollback: {
    name: 'keeper_update_rollback',
    // QUOXTRUST C2/WP2: reaches outside the box — durable intent gated at the choke.
    externalEffect: true,
    // Approval gate runs INSIDE execute — the dispatch stamp lands at the real
    // effect boundary via ctx._markDispatched (approvalGate), not pre-execute.
    gatedInExecute: true,
    description: 'Rollback to a previous QuoxCORE version using the pre-update backup. Requires admin role. Always confirm with the user before calling this.',
    input_schema: {
      type: 'object',
      properties: {
        operation_id: { type: 'string', description: 'Update operation ID to rollback (optional, defaults to most recent)' }
      }
    },
    execute: async (input, ctx) => {
      // AGENT-OVERHAUL phase 7: same posture as keeper_update_start — a
      // rollback is a platform-level git/build/restart operation gated to a
      // human admin. HITL-gate propose-only; hand off to the admin UI on
      // approval rather than executing autonomously via a service key.
      const toolInput = {
        operation_id: input.operation_id,
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      return await withApprovalGate('keeper_update_rollback', toolInput, async () => ({
        success: true,
        handoff: true,
        message: `Rollback${input.operation_id ? ` of operation ${input.operation_id}` : ''} is approved. Platform rollbacks run from Settings > Maintenance by a human admin; KEEPER does not execute them autonomously.`,
      }), { ...ctx, _entityRequiresApproval: true, _entityDefconLevel: 'RED' });
    }
  },

  keeper_audit_log: {
    name: 'keeper_audit_log',
    description: 'View the maintenance audit log. Shows backup operations, restore operations, update events, and rollbacks with DEFCON severity levels.',
    input_schema: {
      type: 'object',
      properties: {
        operation: { type: 'string', description: 'Filter by operation type (backup, restore, update, rollback)' },
        defcon_level: { type: 'string', enum: ['GREEN', 'BLUE', 'AMBER', 'ORANGE', 'RED'], description: 'Filter by DEFCON level' },
        limit: { type: 'number', description: 'Max results (default 20)' }
      }
    },
    execute: async (input, ctx) => {
      const params = new URLSearchParams();
      if (input.operation) params.set('operation', input.operation);
      if (input.defcon_level) params.set('defcon_level', input.defcon_level);
      if (input.limit) params.set('limit', String(input.limit));
      params.set('org_id', ctx?.orgId || 'default');
      // AGENT-OVERHAUL phase 7: service-key /internal mirror (org route 401s the agent).
      return await keeperAuthFetch(`/internal/backup-audit-log?${params.toString()}`, 'GET');
    }
  },

  // ===== QuoxMind Execution Intelligence (QM-5) =====

  execution_intelligence: {
    name: 'execution_intelligence',
    description: 'Query QuoxMind cognitive index — mirror status, objectives, wisdom patterns, agent performance, engine health, and implant details. ALWAYS call this for any question about the count, list, health or activity of QuoxMind implants: the live registry changes, so never answer those from memory, recalled notes or planning documents, even when they seem to contain the number.',
    input_schema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['mirror_index', 'implants', 'implant_detail', 'recent_objectives', 'search_wisdom', 'engine_health'],
          description: 'What to query: implants (list the cognitive implants with status, last activity and a health summary; use for "what are my implants" and "how is QuoxMind doing"), implant_detail (one implant, needs implant_id; with no id use implants), mirror_index (full cognitive index), recent_objectives, search_wisdom, engine_health'
        },
        implant_id: {
          type: 'string',
          description: 'Implant ID for implant_detail action (e.g. quox-memory, quox-guard, or the short name: predict, repobrain, qortex)'
        },
        query: {
          type: 'string',
          description: 'Search term for search_wisdom action'
        },
        limit: {
          type: 'integer',
          description: 'Max results to return (default 5)'
        }
      },
      required: ['action']
    },
    execute: async (input, ctx) => {
      const tasksUrl = `http://${process.env.TASKS_HOST || 'tasks'}:${process.env.TASKS_PORT || '3104'}`;
      const limit = input.limit || 5;
      const headers = {
        'Content-Type': 'application/json',
        'X-Org-Id': ctx?.orgId || 'default',
        'X-User-Id': ctx?.userId || '',
        'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '',
      };

      // Models guess adjacent action names for "how is QuoxMind doing" (seen
      // live: mirror_status, mind_health). Route the plain-English synonyms to
      // the implants action, which carries the per-implant health summary,
      // instead of failing the whole turn on an unknown action.
      const EI_IMPLANT_ALIASES = ['mirror_status', 'mind_health', 'mind_status', 'health', 'status', 'implant_health', 'implant_status', 'list_implants', 'implant_list', 'mind'];
      const EI_DETAIL_ALIASES = ['implant_details', 'implant_info', 'implant', 'get_implant', 'implant_get', 'show_implant'];
      const eiAct = String(input.action || '').toLowerCase();
      // Models also ask for "objectives" (seen live on 4.2.2: browser-objective-list, objective-count-completed):
      // that is the recent_objectives read, not an unknown action.
      const EI_OBJECTIVE_ALIASES = ['objectives', 'objective', 'list_objectives', 'objective_list', 'my_objectives'];
      const eiAction = EI_IMPLANT_ALIASES.includes(eiAct) ? 'implants' : EI_DETAIL_ALIASES.includes(eiAct) ? 'implant_detail' : EI_OBJECTIVE_ALIASES.includes(eiAct) ? 'recent_objectives' : input.action;
      if (EI_DETAIL_ALIASES.includes(eiAct) && !input.implant_id) input.implant_id = input.implant || input.id || input.name || (input.query && String(input.query).length < 40 ? input.query : undefined);
      // a detail-style action with no implant named means "all of them": list instead of failing.
      // So does one that names every implant ('all', '*', 'every', 'all implants'): proof mind/chat-no-activity
      // failed on "Unknown implant: all".
      const eiAll = /^\s*(?:\*|all|every|any|all\s+(?:of\s+them|implants?)|every\s+implant)\s*$/i.test(String(input.implant_id || ''));
      const eiFinal = eiAction === 'implant_detail' && (!input.implant_id || eiAll) ? 'implants' : eiAction;

      try {
        switch (eiFinal) {
          case 'mirror_index': {
            // Build a collector-side mirror from available data sources
            const AUTH_URL = `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}`;
            const [healthResp, wisdomResp, objResp, inboxResp] = await Promise.allSettled([
              fetch(`${tasksUrl}/api/engine/health`, { headers, signal: AbortSignal.timeout(5000) }),
              fetch(`${tasksUrl}/api/wisdom?limit=10`, { headers, signal: AbortSignal.timeout(5000) }),
              fetch(`${tasksUrl}/api/objectives?limit=5`, { headers, signal: AbortSignal.timeout(5000) }),
              fetch(`${AUTH_URL}/api/inbox/stats`, { headers: { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' }, signal: AbortSignal.timeout(3000) }),
            ]);
            const health = healthResp.status === 'fulfilled' && healthResp.value.ok ? await healthResp.value.json() : null;
            const wisdom = wisdomResp.status === 'fulfilled' && wisdomResp.value.ok ? await wisdomResp.value.json() : null;
            const objectives = objResp.status === 'fulfilled' && objResp.value.ok ? await objResp.value.json() : null;
            const inbox = inboxResp.status === 'fulfilled' && inboxResp.value.ok ? await inboxResp.value.json() : null;
            // TRUST-GATE 1.18b — roster and implant list are derived from the
            // real registries (src/config/entities/assistants/*.json and
            // src/config/cognitiveImplants.js), not hardcoded strings that
            // drift when agents/implants are added or renamed.
            const cognitiveImplants = await loadCognitiveImplants();
            const implantEntries = Object.values(cognitiveImplants);
            const roster = listAssistants()
              .map(id => getAssistant(id)?.identity?.name || id.toUpperCase())
              .sort();
            // QUOXON-MIRROR: the org's server-built Mirror (health, memory, capabilities, plugins,
            // implants, fabric) is the same object CommanderQ's [SELF-KNOWLEDGE] and /mirror show.
            let orgMirror = null;
            if (ctx?.orgId) {
              try {
                const om = require('./orgMirror.js');
                if (om.isConfigured()) orgMirror = (await om.get(ctx.orgId)).mirror;
              } catch (mErr) {
                orgMirror = { unknown: { code: mErr.code || 'MIRROR_BUILD_FAILED', service: 'collector', message: mErr.message || 'mirror build failed' } };
              }
            }
            return {
              success: true,
              mirror: {
                timestamp: new Date().toISOString(),
                ...(orgMirror ? { org: orgMirror } : {}),
                engine: health || { note: 'Task service unavailable' },
                agents: {
                  note: 'AI agent roster (not infrastructure agents) — derived from src/config/entities/assistants/',
                  roster,
                  count: roster.length,
                },
                implants: {
                  note: `${implantEntries.length} QuoxMind cognitive implants — derived from src/config/cognitiveImplants.js`,
                  list: implantEntries.map(cfg => {
                    const tierSuffix = cfg.tier === 'pro' ? ' [Pro]' : cfg.tier === 'complete' ? ' [Complete]' : '';
                    return `${cfg.name} (${cfg.inspiredBy})${tierSuffix}`;
                  }),
                },
                wisdom: {
                  count: wisdom?.wisdom?.length || 0,
                  entries: (wisdom?.wisdom || []).map(w => ({ pattern: w.pattern_name, confidence: w.confidence, lesson: w.lesson?.substring(0, 100) })),
                },
                objectives: {
                  count: objectives?.count || 0,
                  recent: (objectives?.objectives || []).map(o => ({ title: o.title, status: o.status, quality: o.quality_score })),
                },
                inbox: inbox ? { pending: inbox.pending || inbox.count || 0 } : { pending: 'unknown' },
              },
            };
          }
          case 'implants': {
            // Same read model as `quox mind implants|health` (lib/mindImplants.js): registry facts + live
            // tasks stats, org-scoped; implants with nothing recorded say "no activity recorded".
            const mi = require('./mindImplants.js');
            const registry = await loadCognitiveImplants();
            if (!Object.keys(registry).length) return { success: false, error: 'implant registry unavailable' };
            const implants = await mi.listImplants({ orgId: ctx?.orgId || 'default', userId: ctx?.userId || null, registry, tasksUrl, serviceKey: process.env.INTERNAL_SERVICE_KEY || '' });
            return { success: true, count: implants.length, implants, health: mi.summarizeHealth(implants) };
          }
          case 'implant_detail': {
            // One implant: registry facts (src/config/cognitiveImplants.js) plus its live stats. Accepts
            // the registry id (quox-predict) or the short name (predict, repobrain, qortex).
            const mi = require('./mindImplants.js');
            const registry = await loadCognitiveImplants();
            const validIds = Object.keys(registry);
            if (!input.implant_id) return { success: false, error: `implant_id required. Valid IDs: ${validIds.join(', ')}` };
            const detail = await mi.implantDetail({ orgId: ctx?.orgId || 'default', userId: ctx?.userId || null, registry, tasksUrl, serviceKey: process.env.INTERNAL_SERVICE_KEY || '', implantId: input.implant_id });
            if (!detail) return { success: false, error: `Unknown implant: ${input.implant_id}. Valid IDs: ${validIds.join(', ')}` };
            // name/role/inspiredBy keep the pre-`quox mind` field shape this action always returned.
            return { success: true, implant: { ...detail, name: `${detail.name} Implant`, role: detail.description, inspiredBy: detail.inspired_by } };
          }
          case 'recent_objectives': {
            const resp = await fetch(`${tasksUrl}/api/objectives?limit=${limit}`, {
              headers,
              signal: AbortSignal.timeout(10000),
            });
            if (!resp.ok) return { success: false, error: `Tasks service returned ${resp.status}` };
            const data = await resp.json();
            return { success: true, ...data };
          }
          case 'search_wisdom': {
            const params = new URLSearchParams();
            if (input.query) params.set('q', input.query);
            params.set('limit', String(limit));
            const resp = await fetch(`${tasksUrl}/api/wisdom?${params}`, {
              headers,
              signal: AbortSignal.timeout(10000),
            });
            if (!resp.ok) return { success: false, error: `Tasks service returned ${resp.status}` };
            const data = await resp.json();
            return { success: true, ...data };
          }
          case 'engine_health': {
            const resp = await fetch(`${tasksUrl}/api/engine/health`, {
              headers,
              signal: AbortSignal.timeout(10000),
            });
            if (!resp.ok) return { success: false, error: `Tasks service returned ${resp.status}` };
            const data = await resp.json();
            return { success: true, ...data };
          }
          default:
            return { success: false, error: `Unknown action: ${input.action}. Use mirror_index, implants, implant_detail, recent_objectives, search_wisdom, or engine_health.` };
        }
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  },

  // ==========================================================================
  // WC-6: Conversational workflow creation — save objective as recurring workflow
  // ==========================================================================

  save_as_workflow: {
    name: 'save_as_workflow',
    description: 'Save a completed objective as a reusable template and optionally schedule it. Use after a successful objective when the user wants to repeat it. Set use_quoxflow=true to convert to a QuoxFlow workflow for auditable execution with policy enforcement and approval gates.',
    input_schema: {
      type: 'object',
      properties: {
        objective_id: { type: 'string', description: 'The objective ID to save as template' },
        name: { type: 'string', description: 'Template name for the saved workflow' },
        schedule: { type: 'string', description: 'Optional cron expression or natural language schedule (e.g. "every Monday at 9am"). Omit for no schedule.' },
        use_quoxflow: { type: 'boolean', description: 'Convert to QuoxFlow workflow for auditable execution with AOCL pipeline, policy enforcement, and approval gates. Default: false.' },
      },
      required: ['objective_id', 'name']
    },
    execute: async (input, ctx) => {
      try {
        const tasksUrl = `http://${process.env.TASKS_HOST || 'tasks'}:${process.env.TASKS_PORT || '3104'}`;
        const orgId = ctx?.orgId;
        const userId = ctx?.userId;
        if (!orgId) return { success: false, error: 'No organization context — cannot save workflow' };

        const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
        const headers = {
          'Content-Type': 'application/json',
          'X-Service-Key': serviceKey,
          'X-Org-Id': orgId,
          'X-User-Id': userId || '',
        };

        // Step 1: Save the objective as a template
        const templateRes = await fetch(`${tasksUrl}/api/objectives/${input.objective_id}/save-as-template`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: input.name }),
          signal: AbortSignal.timeout(15000),
        });
        if (!templateRes.ok) {
          const errText = await templateRes.text();
          return { success: false, error: `Failed to save template: ${templateRes.status} — ${errText}` };
        }
        const template = await templateRes.json();
        const templateId = template.id || template.template_id;

        // Step 2: If schedule provided, parse NL to cron and create schedule
        let scheduleCron = null;
        let nextRun = null;
        if (input.schedule) {
          scheduleCron = parseNLToCron(input.schedule);
          if (!scheduleCron) {
            return { success: true, templateId, warning: `Template saved, but could not parse schedule "${input.schedule}". Use a cron expression (e.g. "0 9 * * 1") or a phrase like "every Monday" or "daily".` };
          }

          // Create org-level schedule via POST /api/schedules
          const scheduleRes = await fetch(`${tasksUrl}/api/schedules`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              name: input.name,
              cronExpression: scheduleCron,
              timezone: 'UTC',
              objectiveTemplate: {
                title: template.title || input.name,
                description: template.description || '',
              },
            }),
            signal: AbortSignal.timeout(15000),
          });
          if (!scheduleRes.ok) {
            const errText = await scheduleRes.text();
            return { success: true, templateId, warning: `Template saved, but failed to create schedule: ${scheduleRes.status} — ${errText}` };
          }
          const scheduleData = await scheduleRes.json();
          nextRun = scheduleData.next_trigger_at || null;
        }

        // Build human-readable schedule description
        const cronHuman = input.schedule || scheduleCron || null;
        const nextRunFormatted = nextRun ? new Date(nextRun).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : null;

        // Step 3 (optional): Convert to QuoxFlow workflow
        let quoxflowResult = null;
        if (input.use_quoxflow) {
          try {
            const quoxflowUrl = `http://${process.env.QUOXFLOW_HOST || 'quoxflow'}:${process.env.QUOXFLOW_PORT || '3200'}`;
            const qfRes = await fetch(`${quoxflowUrl}/api/workflows/import-objective`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(ctx?.token ? { 'Authorization': `Bearer ${ctx.token}` } : {}),
                'X-Service-Key': serviceKey,
                'X-Org-ID': orgId,
              },
              body: JSON.stringify({
                template: template.template_json ? JSON.parse(template.template_json) : template,
                schedule: scheduleCron ? { cron: scheduleCron, timezone: 'UTC' } : undefined,
                options: { activate: !!scheduleCron },
              }),
              signal: AbortSignal.timeout(15000),
            });
            if (qfRes.ok) {
              const qfData = await qfRes.json();
              quoxflowResult = {
                workflow_id: qfData.data?.workflow?.id || qfData.workflow?.id,
                node_count: qfData.data?.workflow?.definition?.nodes?.length || 0,
                activated: qfData.data?.activated || false,
              };
            } else {
              const errText = await qfRes.text();
              quoxflowResult = { error: `QuoxFlow import failed: ${qfRes.status} — ${errText}` };
            }
          } catch (qfErr) {
            quoxflowResult = { error: `QuoxFlow conversion failed: ${qfErr.message}` };
          }
        }

        const quoxflowMsg = quoxflowResult && !quoxflowResult.error
          ? ` Converted to QuoxFlow workflow (${quoxflowResult.node_count} nodes).`
          : quoxflowResult?.error ? ` QuoxFlow: ${quoxflowResult.error}` : '';

        return {
          success: true,
          template_id: templateId,
          scheduled: !!scheduleCron,
          cron: scheduleCron || null,
          cron_human: cronHuman,
          next_run: nextRunFormatted || null,
          quoxflow: quoxflowResult,
          message: scheduleCron
            ? `Saved as template "${input.name}". Scheduled: ${cronHuman}. Next run: ${nextRunFormatted || 'pending'}.${quoxflowMsg}`
            : `Saved as template "${input.name}". No schedule set.${quoxflowMsg}`,
          links: {
            schedules: '/mission-control?tab=schedules',
            ...(quoxflowResult?.workflow_id ? { workflow: `/workflows/${quoxflowResult.workflow_id}` } : {}),
          },
        };
      } catch (err) {
        return { success: false, error: `Failed to save workflow: ${err.message}` };
      }
    }
  },

  // ==========================================================================
  // Browser-Q Tools (Web Automation)
  // ==========================================================================

  browser_navigate: {
    name: 'browser_navigate',
    description: 'Navigate to a URL in the Browser-Q headless browser. Returns the page title, final URL (after redirects), and a preview screenshot URL. The preview is not a saved capture: when the user asks for a screenshot, call browser_screenshot after navigating.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL to navigate to (must include protocol, e.g. https://)' },
        session_id: { type: 'string', description: 'Browser session ID to open the page in (default: "default"). Later actions on the same session_id act on this page.' }
      },
      required: ['url']
    },
    execute: async (input, ctx) => {
      const url = input.url;
      if (!url) return { success: false, error: 'url is required' };
      // Validate URL format
      try { new URL(url); } catch { return { success: false, error: `Invalid URL: ${url}` }; }
      // QUOXON-ASK J2 (quox#852): a page fetch can never carry the caller's identity, so the
      // collector's own API is not browsed (a delegated sentinel did exactly this, unauthenticated).
      if (isCollectorApiUrl(url)) {
        return { success: false, refused: true, error: 'browser_navigate does not open the Quox collector API: a page fetch runs without your identity. Use quox_cli or the dedicated tool for that data.' };
      }

      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      // BROWSERQ-P1 S5: session_id is forwarded (it was dropped, so a named open landed on the org default
      // session and the next action on that name hit a different page). screencapExecute namespaces it to the org.
      return await screencapExecute('browser_navigate', input.session_id ? { url, session_id: input.session_id } : { url });
    }
  },

  browser_screenshot: {
    name: 'browser_screenshot',
    description: 'Take a screenshot of the current page in the Browser-Q headless browser. Optionally capture a specific element by CSS selector.',
    input_schema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Optional CSS selector to capture a specific element instead of the full page' },
        session_id: { type: 'string', description: 'Browser session ID to capture (default: "default")' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      // #957: one ScreenCap call path. A failure used to return success:true with a 'BQ-1' stub
      // message, so a screenshot that never happened read as done.
      // BROWSERQ-P1 S5: session_id is forwarded (it was dropped, so a named session's screenshot captured the default).
      return await screencapExecute('browser_screenshot', input.session_id
        ? { selector: input.selector || null, session_id: input.session_id }
        : { selector: input.selector || null });
    }
  },

  browser_extract: {
    name: 'browser_extract',
    description: 'Extract structured data from the current page. Supports text, table, schema, links, metadata, list, and template-based extraction. Use format parameter to select mode.',
    input_schema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector for target elements' },
        format: { type: 'string', enum: ['text', 'table', 'schema', 'links', 'metadata', 'list', 'template'], description: 'Extraction format (default: text)' },
        schema: { type: 'object', description: 'JSON schema for structured extraction (each key has selector/type)' },
        template: { type: 'string', enum: ['product_listing', 'invoice_table', 'job_listing', 'contact_info', 'page_links'], description: 'Pre-built extraction template' },
        pattern: { type: 'string', description: 'URL pattern to filter links (format=links)' },
        item_selector: { type: 'string', description: 'CSS selector for repeated items (format=list)' },
        fields: { type: 'object', description: 'Field name to CSS selector map for list items (format=list)' },
        export_format: { type: 'string', enum: ['json', 'csv'], description: 'Export format for extracted data' },
        create_actions: { type: 'boolean', description: 'Create Action-Q items from extracted data' },
        user_id: { type: 'string', description: 'User ID for Action-Q items' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_extract', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_extract_table: {
    name: 'browser_extract_table',
    description: 'Extract HTML tables as structured arrays with headers and rows. Auto-detects tables or targets a specific one by CSS selector.',
    input_schema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector for a specific table (omit to extract all)' },
        export_format: { type: 'string', enum: ['json', 'csv'], description: 'Export format (default: json)' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_extract_table', input);
    }
  },

  browser_extract_schema: {
    name: 'browser_extract_schema',
    description: 'Extract data from a page using a JSON schema with CSS selectors. Each field specifies a selector and type (text, number, attribute, boolean, list, object).',
    input_schema: {
      type: 'object',
      properties: {
        schema: { type: 'object', description: 'Extraction schema: { fieldName: { selector, type, attr?, match?, required?, fields? } }' },
        export_format: { type: 'string', enum: ['json', 'csv'], description: 'Export format' },
        create_actions: { type: 'boolean', description: 'Create Action-Q items from extracted data' },
        user_id: { type: 'string', description: 'User ID for Action-Q items' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: ['schema']
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_extract_schema', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_extract_template: {
    name: 'browser_extract_template',
    // quox#1076: the first sentence carries the words users say, so a plain ask ranks it.
    description: 'Pull links, contact details, product listings, invoice tables or job listings from a page with a ready-made extraction template (templates: page_links, contact_info, product_listing, invoice_table, job_listing).',
    input_schema: {
      type: 'object',
      properties: {
        template: { type: 'string', enum: ['product_listing', 'invoice_table', 'job_listing', 'contact_info', 'page_links'], description: 'Template name' },
        export_format: { type: 'string', enum: ['json', 'csv'], description: 'Export format' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: ['template']
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_extract_template', input);
    }
  },

  browser_extract_links: {
    name: 'browser_extract_links',
    description: 'Extract all links from the current page, with optional filtering by URL pattern or container selector.',
    input_schema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector for a container (omit for whole page)' },
        pattern: { type: 'string', description: 'URL substring to filter links' },
        export_format: { type: 'string', enum: ['json', 'csv'], description: 'Export format' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_extract_links', input);
    }
  },

  browser_extract_metadata: {
    name: 'browser_extract_metadata',
    description: 'Extract page metadata: title, description, Open Graph tags, Twitter Cards, JSON-LD structured data, canonical URL, language.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_extract_metadata', input);
    }
  },

  browser_click: {
    name: 'browser_click',
    description: 'Click an element on the current page. Accepts a CSS selector, text content, or natural language description. Uses AI-powered multi-strategy element finding.',
    input_schema: {
      type: 'object',
      properties: {
        // BROWSERQ-P2 S6: ref-bound writes (PHASE2_DESIGN section 1), relayed to ScreenCap unchanged.
        ref: { type: 'string', description: 'Element ref from browser_a11y_snapshot (e.g. "e42"). Preferred: it names exactly one element.' },
        locator: { type: 'string', description: 'Semantic locator when there is no ref: role=<role>[name="..."], label="...", testid=<id> or text="...". Must match exactly one element.' },
        expect_rev: { type: 'number', description: 'Page revision the ref was taken at; refused stale_ref if the page changed since' },
        snapshot_id: { type: 'string', description: 'Snapshot id (snapshot.id from browser_a11y_snapshot) the ref was taken from; refused ref_wrong_session if this browser session did not take it' },
        write_id: { type: 'string', description: 'Idempotency id: a repeated write_id returns the stored result and never acts twice' },
        selector: { type: 'string', description: 'CSS selector of the element to click' },
        text: { type: 'string', description: 'Text content of the element to click' },
        description: { type: 'string', description: 'Natural language description of the element' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' },
        timeout: { type: 'number', description: 'Wait timeout in ms (default: 10000)' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_click', input);
    }
  },

  browser_type: {
    name: 'browser_type',
    description: 'Type text into an input field on the current page.',
    input_schema: {
      type: 'object',
      properties: {
        // BROWSERQ-P2 S6: ref-bound writes (PHASE2_DESIGN section 1), relayed to ScreenCap unchanged.
        ref: { type: 'string', description: 'Element ref from browser_a11y_snapshot (e.g. "e42"). Preferred: it names exactly one element.' },
        locator: { type: 'string', description: 'Semantic locator when there is no ref: role=<role>[name="..."], label="...", testid=<id> or text="...". Must match exactly one element.' },
        expect_rev: { type: 'number', description: 'Page revision the ref was taken at; refused stale_ref if the page changed since' },
        snapshot_id: { type: 'string', description: 'Snapshot id (snapshot.id from browser_a11y_snapshot) the ref was taken from; refused ref_wrong_session if this browser session did not take it' },
        write_id: { type: 'string', description: 'Idempotency id: a repeated write_id returns the stored result and never acts twice' },
        selector: { type: 'string', description: 'CSS selector of the input field' },
        text: { type: 'string', description: 'The text to type into the field' },
        description: { type: 'string', description: 'Natural language description of the field (alternative to selector)' },
        clear: { type: 'boolean', description: 'Clear the field before typing (default: false)' },
        delay: { type: 'number', description: 'Delay between keystrokes in ms (default: 50)' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: ['text']
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_type', input);
    }
  },

  browser_wait: {
    name: 'browser_wait',
    description: 'Wait for a condition on the current page: element visible/hidden, network idle, or DOM stable.',
    input_schema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector to wait for' },
        timeout: { type: 'number', description: 'Maximum wait time in milliseconds (default: 10000)' },
        condition: { type: 'string', enum: ['visible', 'hidden', 'network_idle', 'dom_stable', 'timeout'], description: 'Wait condition type (default: visible)' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_wait', input);
    }
  },

  browser_scroll: {
    name: 'browser_scroll',
    description: 'Scroll the page or a specific element. Specify direction and amount.',
    input_schema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction (default: down)' },
        amount: { type: 'number', description: 'Scroll amount in pixels (default: 500)' },
        selector: { type: 'string', description: 'Optional CSS selector of element to scroll within' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_scroll', input);
    }
  },

  browser_fill_form: {
    name: 'browser_fill_form',
    description: 'Fill multiple form fields at once. Auto-detects field types (text, select, checkbox, radio). Optionally submits the form.',
    input_schema: {
      type: 'object',
      properties: {
        fields: { type: 'object', description: 'Map of field → value. A field key is a ref from browser_a11y_snapshot (e42), a locator (label="Email"), a CSS selector, or a label/name/placeholder. Each must match exactly one element.' },
        snapshot_id: { type: 'string', description: 'Snapshot id (snapshot.id from browser_a11y_snapshot) the ref was taken from; refused ref_wrong_session if this browser session did not take it' },
        expect_rev: { type: 'number', description: 'Page revision the field refs were taken at; every ref/locator field is refused stale_ref if the page changed since (not allowed with CSS-selector fields)' },
        // BROWSERQ-P2 S6: ScreenCap's fill_form takes refs and locators per field key, so write_id is its one extra input.
        write_id: { type: 'string', description: 'Idempotency id: a repeated write_id returns the stored result and never acts twice' },
        submit: { type: 'boolean', description: 'Click submit button after filling (default: false)' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: ['fields']
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_fill_form', input);
    }
  },

  browser_select: {
    name: 'browser_select',
    description: 'Select an option from a dropdown <select> element by value or visible text.',
    input_schema: {
      type: 'object',
      properties: {
        // BROWSERQ-P2 S6: ref-bound writes (PHASE2_DESIGN section 1), relayed to ScreenCap unchanged.
        ref: { type: 'string', description: 'Element ref from browser_a11y_snapshot (e.g. "e42"). Preferred: it names exactly one element.' },
        locator: { type: 'string', description: 'Semantic locator when there is no ref: role=<role>[name="..."], label="...", testid=<id> or text="...". Must match exactly one element.' },
        expect_rev: { type: 'number', description: 'Page revision the ref was taken at; refused stale_ref if the page changed since' },
        snapshot_id: { type: 'string', description: 'Snapshot id (snapshot.id from browser_a11y_snapshot) the ref was taken from; refused ref_wrong_session if this browser session did not take it' },
        write_id: { type: 'string', description: 'Idempotency id: a repeated write_id returns the stored result and never acts twice' },
        selector: { type: 'string', description: 'CSS selector of the <select> element' },
        value: { type: 'string', description: 'Option value to select' },
        text: { type: 'string', description: 'Visible text of the option (alternative to value)' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_select', input);
    }
  },

  browser_find_element: {
    name: 'browser_find_element',
    description: 'AI-powered element finder. Tries multiple strategies: CSS selector, text match, aria-label, placeholder, title attribute. Returns the best match with confidence score.',
    input_schema: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Natural language description of the element to find' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: ['description']
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_find_element', input);
    }
  },

  // ==========================================================================
  // Browser-Q Form Intelligence, Downloads, Lighthouse & Tab Management
  // (BQ-W4 / BQ Final — proxy entries for tools implemented in screencap
  // server.js but missing here, leaving them unreachable via AGENT_TOOLS)
  // ==========================================================================

  browser_analyze_forms: {
    name: 'browser_analyze_forms',
    description: 'Analyze all forms on the current page. Returns form structure with field labels, names, types, CSS selectors, and submit button info. Use BEFORE browser_fill_form to discover available fields.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session ID (default: "default")' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_analyze_forms', input);
    }
  },

  browser_pdf: {
    name: 'browser_pdf',
    description: 'Save a web page as a PDF file and report how big it is (file path, size, number of pages), for the current or a given page. A long page can take a minute or two to render: say so before you start, then report the pages and size it returns.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session ID (default: "default")' },
        format: { type: 'string', description: 'Page format (A4, Letter, Legal)', default: 'A4' },
        landscape: { type: 'boolean', description: 'Landscape orientation', default: false },
        print_background: { type: 'boolean', description: 'Print backgrounds', default: true }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_pdf', input);
    }
  },

  browser_download: {
    name: 'browser_download',
    description: 'Download a file from the current page by clicking a download link or navigating to a file URL. Returns the downloaded file path and metadata.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session ID (default: "default")' },
        url: { type: 'string', description: 'Direct URL to download (optional — use if you know the file URL)' },
        selector: { type: 'string', description: 'CSS selector of the download link/button to click' },
        text: { type: 'string', description: 'Text of the download link to click' },
        timeout_ms: { type: 'number', description: 'Max wait time for download (default: 30000)', default: 30000 }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_download', input);
    }
  },

  browser_lighthouse: {
    name: 'browser_lighthouse',
    description: 'Audit a web page with Lighthouse for its performance, accessibility, best-practices and SEO scores. Returns each score with improvement suggestions.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session ID (default: "default")' },
        categories: { type: 'array', items: { type: 'string' }, description: 'Categories to audit (performance, accessibility, best-practices, seo). Default: all.' },
        form_factor: { type: 'string', enum: ['desktop', 'mobile'], description: 'Device to audit as. Default desktop. Mobile simulation is far slower (over 398 s on a heavy page) and usually returns an honest timeout instead of scores.' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_lighthouse', input);
    }
  },

  browser_new_tab: {
    name: 'browser_new_tab',
    description: 'Open a new browser tab. Optionally navigate to a URL.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session ID (default: "default")' },
        url: { type: 'string', description: 'URL to open in the new tab (optional)' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_new_tab', input);
    }
  },

  browser_switch_tab: {
    name: 'browser_switch_tab',
    description: 'Switch to a different browser tab by index.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session ID (default: "default")' },
        tab_index: { type: 'integer', description: 'Tab index to switch to (0-based)' }
      },
      required: ['tab_index']
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_switch_tab', input);
    }
  },

  browser_list_tabs: {
    name: 'browser_list_tabs',
    description: 'List all open tabs in the session with their URLs and active status.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session ID (default: "default")' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_list_tabs', input);
    }
  },

  // BROWSERQ-P1 S5: `quox browser session list|close` and `quox browser state` (cli/lib/browser/registry.js)
  // drive these ScreenCap handlers; they had no collector tool def, so nothing could reach them. Each is
  // org-scoped: the org is the verified ctx org (screencapExecute sends it as context.orgId and namespaces
  // the session id), never a model-supplied org_id.
  browser_session_list: {
    name: 'browser_session_list',
    description: "List this organisation's open Browser-Q sessions (session id and name, page URL, age, idle time). Only sessions in the caller's own organisation are ever listed.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx = {}) => {
      const orgId = ctx && ctx.orgId;
      if (!orgId) return { success: false, error_code: 'org_required', error: 'No authenticated organisation on this call, so no sessions can be listed.' };
      const r = await screencapExecute('browser_session_list', {});
      if (!r || r.success === false || !Array.isArray(r.sessions)) return r;
      // Defence in depth: ScreenCap filters by context.orgId too; an older ScreenCap returned every org's.
      const prefix = `org:${encodeURIComponent(String(orgId))}:`;
      const sessions = r.sessions
        .filter((s) => s && s.org_id === orgId && typeof s.session_id === 'string' && s.session_id.startsWith(prefix))
        .map((s) => ({ ...s, name: s.session_id.slice(prefix.length) }));
      return { success: true, sessions, count: sessions.length };
    }
  },

  browser_session_close: {
    name: 'browser_session_close',
    description: "Close one of this organisation's Browser-Q sessions (its page, cookies and logins are discarded). Only a session in the caller's own organisation can be closed.",
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session to close, by name or by the id session list returned (default: "default")' }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      if (!(ctx && ctx.orgId)) return { success: false, error_code: 'org_required', error: 'No authenticated organisation on this call, so no session can be closed.' };
      const sessionId = input && typeof input.session_id === 'string' && input.session_id.trim() ? input.session_id.trim() : undefined;
      return await screencapExecute('browser_session_close', sessionId ? { session_id: sessionId } : {});
    }
  },

  browser_a11y_snapshot: {
    name: 'browser_a11y_snapshot',
    description: 'Read what is on the current page and what can be clicked or typed into: an accessibility snapshot (roles, names, refs) of a Browser-Q session. Reads only; use it before browser_click or browser_type to find the right element.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' },
        max_elements: { type: 'number', description: 'Most elements to return (default: 200)' },
        focus_selector: { type: 'string', description: 'CSS selector to snapshot only part of the page' }
      },
      required: []
    },
    execute: async (input = {}) => {
      const relay = {};
      if (input.session_id) relay.session_id = input.session_id;
      if (input.max_elements != null) relay.max_elements = input.max_elements;
      if (input.focus_selector) relay.focus_selector = input.focus_selector;
      return await screencapExecute('browser_a11y_snapshot', relay);
    }
  },

  // BROWSERQ-P2 S6 (PHASE2_DESIGN sections 4 and 5): the read tools behind ref-bound writes. ScreenCap
  // handlers landed in S3. The org is only ever the verified caller org (ctx.orgId, which
  // screencapExecute sends as context.orgId); a model-supplied org_id is dropped, never relayed.
  browser_verify: {
    name: 'browser_verify',
    description: 'Check whether an earlier browser write happened. Reads the write ledger first, then the page (expected URL, expected text, a ref that should be gone or present). Verdict: happened, not_happened or indeterminate; only not_happened clears a retry of a write whose outcome was unknown. Reads only.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' },
        write_id: { type: 'string', description: 'The write to verify (from the write result)' },
        expect_url: { type: 'string', description: 'URL the page should be on if the write happened' },
        expect_text: { type: 'string', description: 'Text the page should show if the write happened' },
        expect_ref_gone: { type: 'string', description: 'Ref that should no longer be on the page if the write happened' },
        ref: { type: 'string', description: 'Ref that should still be on the page if the write happened' },
        snapshot_id: { type: 'string', description: 'Snapshot id (snapshot.id from browser_a11y_snapshot) the ref was taken from; refused ref_wrong_session if this browser session did not take it' }
      },
      required: []
    },
    execute: async (input = {}) => {
      const relay = {};
      for (const k of ['session_id', 'write_id', 'expect_url', 'expect_text', 'expect_ref_gone', 'ref', 'snapshot_id']) if (input[k] != null && input[k] !== '') relay[k] = input[k];
      return await screencapExecute('browser_verify', relay);
    }
  },

  browser_target_describe: {
    name: 'browser_target_describe',
    description: 'Read-only: describe the element a ref or locator points at now (role, name, match level, page revision, tag, box, and a masked crop screenshot id), without acting on it.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' },
        ref: { type: 'string', description: 'Element ref (e.g. "e42")' },
        locator: { type: 'string', description: 'Semantic locator (role=..., label="...", testid=..., text="...")' },
        nth: { type: 'number', description: 'Pick the nth match of a locator (reads only)' },
        snapshot_id: { type: 'string', description: 'Snapshot id (snapshot.id from browser_a11y_snapshot) the ref was taken from; refused ref_wrong_session if this browser session did not take it' }
      },
      required: []
    },
    execute: async (input = {}) => {
      const relay = {};
      for (const k of ['session_id', 'ref', 'locator', 'nth', 'snapshot_id']) if (input[k] != null && input[k] !== '') relay[k] = input[k];
      return await screencapExecute('browser_target_describe', relay);
    }
  },

  browser_trace_get: {
    name: 'browser_trace_get',
    description: "Read a browser trace of this organisation (hash-chained events: resolve, actionability, dispatch, settle, verify) with its chain verification. Call it only after a click, type, select, fill_form or verify in this session returned a trace_ref; navigation and reads never create a trace, so do not call it after a read-only turn. Give trace_id (the trace_ref a write returned), or session_id for that session's current trace.",
    input_schema: {
      type: 'object',
      properties: {
        trace_id: { type: 'string', description: 'Trace id (btr_...), as returned in a write result trace_ref' },
        session_id: { type: 'string', description: 'Browser session whose current trace to read' }
      },
      required: []
    },
    execute: async (input = {}, ctx = {}) => {
      // Verified caller org only: resolveToolOrgId is given no input, so an input org_id can never name the org.
      if (!resolveToolOrgId(ctx)) return { success: false, error_code: 'org_required', error: 'No authenticated organisation on this call, so no trace can be read.' };
      const relay = {};
      for (const k of ['trace_id', 'session_id']) if (typeof input[k] === 'string' && input[k].trim()) relay[k] = input[k].trim();
      return await screencapExecute('browser_trace_get', relay);
    }
  },

  // ==========================================================================
  // Browser-Q Auth & Session Persistence Tools (BQ-3)
  // ==========================================================================

  browser_login: {
    name: 'browser_login',
    description: 'Authenticate using vault credentials with a server-verified approval/lease gate. Credentials are injected directly into the browser — never exposed to the agent. Requires an active, server-verified lease/approval for this credential — a caller-supplied hitl_approved flag alone is never sufficient.',
    input_schema: {
      type: 'object',
      properties: {
        credential_id: { type: 'string', description: 'Vault credential reference ID' },
        org_id: { type: 'string', description: 'Organisation ID that owns the credential' },
        hitl_approved: { type: 'boolean', description: 'Informational only (recorded in the audit entry). NOT authorization: the gate is the server-verified Vault lease check (VAULT-P5.J, BROWSERQ P0-B).' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: ['credential_id', 'org_id']
    },
    // VAULT-AUDIT P5.J (F13): input.hitl_approved used to be trusted on its
    // own — a caller (including the agent itself) could set it to true with
    // no server-side record backing that claim. This is the highest-risk
    // act-as-user path in the system, so it now performs a REAL
    // server-verified check via the same credential-decrypt endpoint (and
    // its evaluateLeaseGate, VAULT-P5.G) every other credentialed collector
    // tool (email_read/email_send/tls_cert_info/remote_ssh) already uses —
    // passing agent_id so the org's vault.lease_enforcement mode decides the
    // outcome for real (enforced -> hard refuse on a missing/expired/
    // exhausted lease; advisory -> proceed, but the auth-side gate has
    // already written a secret.access.lease_missing audit event; off -> full
    // bypass, an explicit admin opt-out). The decrypted credential here is
    // discarded — never used, never returned — this call exists purely to
    // prove the gate; ScreenCap performs the actual resolution + injection.
    execute: async (input, ctx = {}) => {
      const orgId = resolveToolOrgId(ctx, input);
      const agentId = ctx.agentId || null;
      const credentialId = input.credential_id;

      if (!credentialId || !orgId) {
        return { success: false, error: 'credential_resolve_failed' };
      }

      try {
        const verifyUrl = `${AUTH_BASE_URL}/setup/internal/credential-decrypt/${encodeURIComponent(credentialId)}?org_id=${encodeURIComponent(orgId)}${agentId ? `&agent_id=${encodeURIComponent(agentId)}` : ''}`;
        const verifyResp = await fetch(verifyUrl, {
          headers: buildInternalServiceHeaders(),
          signal: AbortSignal.timeout(15000),
        });
        if (verifyResp.status === 403) {
          const data = await verifyResp.json().catch(() => ({}));
          return {
            success: false,
            error: data?.reason || 'lease_required',
            requires_server_approval: true,
            action: 'login',
            credential_id: credentialId,
            // BROWSERQ P0-B: the effective lease mode auth refused under (metadata only).
            lease_mode: data?.lease_mode || 'enforced'
          };
        }
        if (!verifyResp.ok) {
          return {
            success: false,
            error: 'no_verified_approval',
            requires_server_approval: true,
            action: 'login',
            credential_id: credentialId
          };
        }
      } catch {
        return {
          success: false,
          error: 'no_verified_approval',
          requires_server_approval: true,
          action: 'login',
          credential_id: credentialId
        };
      }

      // VAULT-P3.B2: inject org_id from execution context (consistent with the
      // cookie tools) so login never depends on the LLM remembering org_id.
      // Also relay agent_id so ScreenCap's own credential resolve (the actual
      // release point) is gated too, not only this defense-in-depth check.
      const relayInput = { ...input, org_id: orgId, agent_id: agentId };
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_login', relayInput);
    }
  },

  browser_save_cookies: {
    name: 'browser_save_cookies',
    description: 'Persist current session cookies server-side for later restoration. Cookies are stored per-domain per-session, never sent to the agent.',
    input_schema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Domain to associate cookies with' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' },
        org_id: { type: 'string', description: 'Owning org (injected from execution context when omitted)' }
      },
      required: ['domain']
    },
    // VAULT-P3.B2: org_id is REQUIRED by the auth-backed session store — inject
    // it from the execution context so it is never dropped (screencap silently
    // skips persistence without it). QUOXTRUST F1: an authenticated ctx.orgId is
    // authoritative; input.org_id is used only on the trusted internal path (no
    // ctx.orgId), never as a user-supplied override (cross-tenant vector).
    execute: async (input, ctx = {}) => {
      const relayInput = { ...input, org_id: resolveToolOrgId(ctx, input) };
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_save_cookies', relayInput);
    }
  },

  browser_restore_cookies: {
    name: 'browser_restore_cookies',
    description: 'Restore previously saved session cookies into the browser context for a given domain. Use this to resume authenticated sessions without re-logging in.',
    input_schema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Domain to restore cookies for' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' },
        org_id: { type: 'string', description: 'Owning org (injected from execution context when omitted)' }
      },
      required: ['domain']
    },
    // VAULT-P3.B2: inject org_id from context (see browser_save_cookies).
    execute: async (input, ctx = {}) => {
      const relayInput = { ...input, org_id: resolveToolOrgId(ctx, input) };
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_restore_cookies', relayInput);
    }
  },

  // ==========================================================================
  // VAULT-AUDIT P3.D1 — Email Tools (IMAP mailbox read via vault credential)
  // ==========================================================================

  email_read: {
    name: 'email_read',
    description: 'Read recent email messages from a mailbox using a vault email_account credential over IMAP. The credential password is resolved server-side and never leaves the collector — only message content (from/subject/date/snippet) is returned. Reads one specific email too: filter by sender (from) or subject. credential_id is optional — omit it to let the platform resolve the agent\'s assigned/org-default email_account credential automatically.',
    input_schema: {
      type: 'object',
      properties: {
        credential_id: { type: 'string', description: 'Vault credential reference ID for the email_account credential. Optional — if omitted, resolved automatically for this agent (agent assignment -> org default -> instance -> env), lease-gated by the org\'s vault enforcement mode.' },
        org_id: { type: 'string', description: 'Organisation ID that owns the credential' },
        folder: { type: 'string', description: 'IMAP folder/mailbox to read (default: INBOX)' },
        limit: { type: 'number', description: 'Max number of messages to return (default 10, max 50)' },
        unseen_only: { type: 'boolean', description: 'Only return unread/unseen messages (default false)' },
        from: { type: 'string', description: 'Read a specific email: only messages whose sender contains this (name or address, e.g. "priya" or "billing@stripe.com"). Combine with limit 1 for "the latest from X".' },
        subject: { type: 'string', description: 'Read a specific email: only messages whose subject contains this text.' }
      },
      required: ['org_id']
    },
    // VAULT-AUDIT P5.L (email tool retrofit) — declares credentialedIntegration
    // so executeTool's dispatch hook (VAULT-P5.H, F4) resolves a credential_id
    // via resolveCredentialForAgent()/resolve-for-agent when the caller omits
    // one, instead of always requiring the LLM to already know a specific
    // credential_id. Zero behavior change when a credential_id IS supplied
    // (the hook only fires when it's absent) or when the org's lease
    // enforcement mode is 'off'.
    credentialedIntegration: { toolType: 'email_account' },
    // VAULT-AUDIT P3.D1: org_id must come from an explicit input for the
    // agentic /api/internal/tools/execute path (server.js:5021 passes no
    // ctx.orgId) — still fall back to ctx.orgId for the chat path (consistent
    // with browser_login / browser_save_cookies above).
    execute: async (input, ctx = {}) => {
      const orgId = resolveToolOrgId(ctx, input);
      const credentialId = input.credential_id;
      const folder = input.folder || 'INBOX';
      const limit = Math.max(1, Math.min(Number(input.limit) || 10, 50));
      const unseenOnly = !!input.unseen_only;
      const fromFilter = typeof input.from === 'string' ? input.from.trim().slice(0, 200) : '';
      const subjectFilter = typeof input.subject === 'string' ? input.subject.trim().slice(0, 200) : '';

      if (!credentialId || !orgId) {
        if (!orgId) {
          return { success: false, error: 'credential_resolve_failed', detail: 'No org_id available for email_read.' };
        }
        // quox#813: InboxQ keeps connected mailboxes in its own store, each
        // pointing at an email_account vault credential. That credential is
        // NOT used here without a vault assignment or org default (that would
        // make every email_read agent able to read the mailbox); instead the
        // error names the credential and the exact command that grants it.
        const accts = lookupInboxqAccounts(orgId).filter((a) => a && a.credentialId);
        const pick = accts.find((a) => a.pollEnabled !== false) || accts[0];
        const agent = ctx.agentId || ctx.agent_id || '<agent-id>';
        const detail = pick
          ? `No email_account credential is assigned to agent ${agent} and the org has no default. A mailbox is connected in InboxQ, but its credential is not granted to this agent, so do not pass a credential id. Ask the person to grant it: \`quox mail accounts\` shows the mailbox, then \`quox vault assign --agent ${agent} --credential <its credential> --tool-type email_account\` (this agent only) or \`quox vault set-default <its credential>\` (org default).`
          : 'No email_account credential found: none was given, none is assigned to this agent or set as the org default, and no InboxQ mailbox is connected. Fix: connect a mailbox (`quox mail accounts`), or create one with `quox vault create --type email_account ... --set-default`.';
        return { success: false, error: 'credential_resolve_failed', detail };
      }

      // Resolve the vault credential server-side (same internal endpoint the
      // screencap service uses — services/screencap/server.js vaultClient.resolve).
      // The password is used ONLY below to open the IMAP connection and is
      // NEVER included in the return payload or logged.
      let credentials;
      try {
        const url = `${AUTH_BASE_URL}/setup/internal/credential-decrypt/${encodeURIComponent(credentialId)}?org_id=${encodeURIComponent(orgId)}`;
        const resp = await fetch(url, {
          headers: buildInternalServiceHeaders(),
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) {
          return { success: false, error: 'credential_resolve_failed' };
        }
        const data = await resp.json();
        credentials = data?.credentials || null;
      } catch {
        return { success: false, error: 'credential_resolve_failed' };
      }

      const imapHost = credentials?.imap_host;
      const imapPort = credentials?.imap_port;
      const username = credentials?.username;
      const password = credentials?.password;
      if (!imapHost || !username || !password) {
        return { success: false, error: 'not_an_imap_credential' };
      }

      // IMAP session lifecycle (connect/fetch/parse/logout) lives in
      // toolExecutors/email.js. `password` is passed through only to open
      // the connection and is never included in the result below.
      try {
        const tlsOpts = await emailTlsOptionsFor(orgId, credentialId, imapHost, imapPort, credentials?.tls_pin_sha256 || null);
        const result = await readMailbox({
          host: imapHost,
          port: imapPort,
          user: username,
          pass: password,
          ...(tlsOpts ? { tls: tlsOpts } : {}),
          folder,
          limit,
          unseenOnly,
          ...(fromFilter ? { from: fromFilter } : {}),
          ...(subjectFilter ? { subject: subjectFilter } : {}),
          ...(_emailImapFlowOverride ? { ImapFlow: _emailImapFlowOverride } : {}),
          ...(_emailSimpleParserOverride ? { simpleParser: _emailSimpleParserOverride } : {}),
        });
        return { success: true, ...result };
      } catch (err) {
        // Never surface the password in the error detail.
        const safeDetail = err?.message ? String(err.message).slice(0, 300) : 'IMAP connection failed';
        return { success: false, error: 'imap_error', detail: safeDetail };
      }
    }
  },

  // ==========================================================================
  // VAULT-AUDIT P3.D3 — Email Tools (SMTP send via vault credential)
  // ==========================================================================

  email_send: {
    name: 'email_send',
    // QUOXTRUST C2/WP2: external effect with its OWN in-execute ledger hooks
    // (claim/dispatch/resolve at the adapter boundary) — the choke must not double-claim.
    externalEffect: true,
    selfLedgers: true,
    description: 'Send an email using a vault email_account credential over SMTP. ALWAYS goes through the approval gate: you propose the send, a human approves the exact recipients/subject/body before anything leaves the org mailbox (quox#590). The credential password is resolved server-side and never leaves the collector — only send status (messageId/accepted/rejected) is returned. credential_id is optional — omit it to let the platform resolve the agent\'s assigned/org-default email_account credential automatically.',
    input_schema: {
      type: 'object',
      properties: {
        credential_id: { type: 'string', description: 'Vault credential reference ID for the email_account credential. Optional — if omitted, resolved automatically for this agent (agent assignment -> org default -> instance -> env), lease-gated by the org\'s vault enforcement mode.' },
        org_id: { type: 'string', description: 'Organisation ID that owns the credential' },
        to: { description: 'Recipient address(es) — string or array of strings' },
        subject: { type: 'string', description: 'Message subject' },
        text: { type: 'string', description: 'Plain text message body' },
        cc: { description: 'CC address(es) — string or array of strings' },
        bcc: { description: 'BCC address(es) — string or array of strings' },
        html: { type: 'string', description: 'Optional HTML message body' }
      },
      required: ['org_id', 'to', 'subject', 'text']
    },
    // VAULT-AUDIT P5.L (email tool retrofit) — see email_read above for the
    // credentialedIntegration/dispatch-hook rationale.
    credentialedIntegration: { toolType: 'email_account' },
    // VAULT-AUDIT P3.D3: org_id must come from an explicit input for the
    // agentic /api/internal/tools/execute path (server.js:5021 passes no
    // ctx.orgId) — still fall back to ctx.orgId for the chat path (consistent
    // with email_read above).
    execute: async (input, ctx = {}) => {
      // quox#590: external send is gated by the STRONG approval path
      // (withApprovalGate: token verified against the stored row, input
      // fingerprint bound to what was approved) and email_send is in
      // AGENT_ALWAYS_PROPOSE_TOOLS, so the first call ALWAYS files a
      // human-confirmable proposal — the weak presence-only _approvalId
      // check in the generic dispatcher can no longer be the only gate.
      return await withApprovalGate('email_send', input, async () => {
      const orgId = resolveToolOrgId(ctx, input);
      const credentialId = input.credential_id;

      if (!credentialId || !orgId) {
        return { success: false, error: 'credential_resolve_failed' };
      }

      // Resolve the vault credential server-side (same internal endpoint
      // email_read uses). The password is used ONLY below to open the SMTP
      // transport and is NEVER included in the return payload or logged.
      let credentials;
      try {
        const url = `${AUTH_BASE_URL}/setup/internal/credential-decrypt/${encodeURIComponent(credentialId)}?org_id=${encodeURIComponent(orgId)}`;
        const resp = await fetch(url, {
          headers: buildInternalServiceHeaders(),
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) {
          return { success: false, error: 'credential_resolve_failed' };
        }
        const data = await resp.json();
        credentials = data?.credentials || null;
      } catch {
        return { success: false, error: 'credential_resolve_failed' };
      }

      const smtpHost = credentials?.smtp_host;
      if (!smtpHost) {
        return { success: false, error: 'no_smtp_host' };
      }
      const smtpPort = credentials?.smtp_port || 587;
      const smtpSecure = credentials?.smtp_secure !== undefined ? !!credentials.smtp_secure : Number(smtpPort) === 465;
      const username = credentials?.username;
      const password = credentials?.password;
      const from = credentials?.from || username;

      // QUOXTRUST T3 — durable execution intent BEFORE the irreversible SMTP send.
      // A crash between dispatch and resolve leaves outcome_unknown (never a silent
      // loss, never a blind resend of a possibly-accepted message); if the durable
      // write itself fails while the ledger is configured, the send is REFUSED (no
      // dispatch without durable intent). Digest binds WHICH message (recipients +
      // subject), never the body/credentials.
      // C2 rule 4 (WP2): null ledger store REFUSES the send (same contract as
      // the choke gate — unavailable is not absent); digest upgraded to the C3
      // effect identity so intent and receipt join on the same key.
      if (!_executionLedgerDb) {
        return { success: false, error: 'execution_ledger_unavailable', detail: 'email_send is an external effect and cannot run without durable intent (fail-closed, C2 rule 1)' };
      }
      const ledgerOn = true;
      let intentId = null;
      {
        try {
          intentId = _executionLedger.claim(_executionLedgerDb, {
            orgId,
            tool: 'email_send',
            actionDigest: (ctx._canonicalAction && ctx._canonicalAction.effect_id)
              || _executionLedger.actionDigest({ to: input.to, cc: input.cc, bcc: input.bcc, subject: input.subject }),
            corr: ctx.corr || ctx.session_id || null,
          });
          _executionLedger.markDispatched(_executionLedgerDb, intentId);
        } catch (ledgerErr) {
          console.error('[agentTools] email_send execution ledger write failed; failing closed:', ledgerErr.message);
          return { success: false, error: 'execution_ledger_unavailable', detail: 'the durable record could not be written, so this email was not sent' };
        }
        // WP4.2: this selfLedgers path runs its own claim/resolve outside the
        // choke, so it never got the choke's WP4.1b obligation write — invisible
        // to the reconciler's completeness join on intent_id. Mirror it here,
        // best-effort (a missing obligation degrades to the reconciler's
        // completeness check; it must never block a send already claimed).
        try {
          let _obCommit = null;
          try { _obCommit = ctx._canonicalAction ? actionEvidenceCommitment(ctx._canonicalAction) : null; } catch { _obCommit = null; }
          _executionLedger.recordObligation(_executionLedgerDb, intentId, {
            orgId,
            tool: 'email_send',
            corr: ctx.corr || ctx.session_id || null,
            ctx: { agentId: ctx.agentId, userId: ctx.userId, orgId, evidenceSource: 'email_send' },
            actionCommit: _obCommit,
          });
        } catch (obErr) {
          console.warn(`[agentTools] WP4.2 obligation record failed for email_send (${intentId}): ${obErr.message}`);
        }
      }

      // SMTP transport lifecycle lives in toolExecutors/emailSend.js.
      // `password` is passed through only to authenticate the connection and
      // is never included in the result below.
      try {
        const result = await sendMail({
          host: smtpHost,
          port: smtpPort,
          secure: smtpSecure,
          user: username,
          pass: password,
          from,
          to: input.to,
          cc: input.cc,
          bcc: input.bcc,
          subject: input.subject,
          text: input.text,
          html: input.html,
          ...(_emailNodemailerOverride ? { nodemailer: _emailNodemailerOverride } : {}),
        });
        // DELIVERY HONESTY (owner gripe / quox#606): sendMail NOT throwing != delivered. nodemailer
        // returns accepted[]/rejected[] — the SMTP server can accept the connection yet reject every
        // recipient (bad address, policy). If NO recipient was accepted, the send FAILED even though
        // no exception was raised: report it and do NOT mark the durable obligation delivered (so the
        // evidence trail never claims a delivery that did not happen). A PARTIAL (some accepted, some
        // rejected) is reported success:true but flagged partial with the rejected list, so
        // "accepted != delivered" is never silently hidden.
        const _accepted = Array.isArray(result.accepted) ? result.accepted : [];
        const _rejected = Array.isArray(result.rejected) ? result.rejected : [];
        if (_accepted.length === 0) {
          if (ledgerOn) {
            try { _executionLedger.resolve(_executionLedgerDb, intentId, false, new Error('all_recipients_rejected')); } catch (_) { /* reconcile covers it */ }
          }
          return { success: false, error: 'delivery_rejected', detail: 'the SMTP server accepted no recipients (accepted != delivered)', ...result };
        }
        if (ledgerOn) {
          try { _executionLedger.resolve(_executionLedgerDb, intentId, true); } catch (_) { /* reconcile covers it */ }
          // WP4.2: settle the obligation on the SAME confirmed exit, no envelope
          // id captured at this site — the reconciler handles delivered-without-
          // envelope-id (candidate discovery is not tag-dependent).
          try { _executionLedger.markObligationDelivered(_executionLedgerDb, intentId, null); } catch (_) { /* stays owed; boot re-emit surfaces it */ }
        }
        // ContactsQ P3b: outbound touchpoint for each accepted recipient that is a known contact.
        // Fail-soft, idempotent per send (ref = ledger intent id), no content, never blocks the result.
        try { require('./contactsq/identityShim.js').recordSent(orgId, _accepted, intentId || result.messageId); } catch (_) { /* ContactsQ must never affect a send */ }
        return { success: true, ...(_rejected.length > 0 ? { partial: true } : {}), ...result };
      } catch (err) {
        // T3: pre-send/most SMTP errors are a definite failure. RESIDUAL (honest):
        // a timeout after the message hit the wire is ambiguous and recorded here
        // as failed rather than outcome_unknown; a process CRASH mid-send is the
        // case reconcileOnBoot flags unknown.
        if (ledgerOn) { try { _executionLedger.resolve(_executionLedgerDb, intentId, false, err); } catch (_) { /* reconcile covers it */ } }
        // Never surface the password in the error detail.
        const safeDetail = err?.message ? String(err.message).slice(0, 300) : 'SMTP send failed';
        return { success: false, error: 'smtp_error', detail: safeDetail };
      }
      }, ctx);
    }
  },

  // ==========================================================================
  // VAULT-AUDIT P4.B — tls_cert_info (vault tls_cert credential parser)
  // ==========================================================================

  tls_cert_info: {
    name: 'tls_cert_info',
    description: 'Parse a vault tls_cert credential\'s public certificate and return metadata (subject/issuer/expiry/fingerprint). The credential is resolved server-side; only PUBLIC certificate metadata is returned — the private key never leaves the collector and is never included in the result.',
    input_schema: {
      type: 'object',
      properties: {
        credential_id: { type: 'string', description: 'Vault credential reference ID for the tls_cert credential' },
        org_id: { type: 'string', description: 'Organisation ID that owns the credential' }
      },
      required: ['credential_id', 'org_id']
    },
    // VAULT-AUDIT P4.B: org_id must come from an explicit input for the
    // agentic /api/internal/tools/execute path (server.js:5021 passes no
    // ctx.orgId) — still fall back to ctx.orgId for the chat path (consistent
    // with email_read/email_send above).
    execute: async (input, ctx = {}) => {
      const orgId = resolveToolOrgId(ctx, input);
      const credentialId = input.credential_id;

      if (!credentialId || !orgId) {
        return { success: false, error: 'credential_resolve_failed' };
      }

      // Resolve the vault credential server-side (same internal endpoint
      // email_read/email_send use). SECURITY: `credentials.private_key`, if
      // present, is NEVER read below — only `credentials.certificate` is
      // touched, and only the public metadata parseCertificate() derives
      // from it is ever returned.
      let credentials;
      try {
        const url = `${AUTH_BASE_URL}/setup/internal/credential-decrypt/${encodeURIComponent(credentialId)}?org_id=${encodeURIComponent(orgId)}`;
        const resp = await fetch(url, {
          headers: buildInternalServiceHeaders(),
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) {
          return { success: false, error: 'credential_resolve_failed' };
        }
        const data = await resp.json();
        credentials = data?.credentials || null;
      } catch {
        return { success: false, error: 'credential_resolve_failed' };
      }

      const certificatePem = credentials?.certificate;
      if (!certificatePem) {
        return { success: false, error: 'no_certificate' };
      }

      try {
        const metadata = parseCertificate(certificatePem);
        return { success: true, ...metadata };
      } catch {
        // Never surface parser internals — could echo back input.
        return { success: false, error: 'invalid_certificate' };
      }
    }
  },

  // ==========================================================================
  // VAULT-AUDIT P4.A-collector — remote_ssh (SSH exec via vault ssh_key credential)
  // ==========================================================================

  // NOTE: deliberately NOT named `ssh_exec` — that name is the bastion-routed
  // tool already deeply embedded across system prompts and quoxflow crystals.
  // This is a distinct, vault-credential-scoped SSH tool with TOFU host-key
  // verification against the P4.A-auth ssh-known-hosts store.
  remote_ssh: {
    name: 'remote_ssh',
    // QUOXTRUST C2/WP2: reaches outside the box — durable intent gated at the choke.
    // (Caught by the w-t3 fail-closed sweep on 2026-09-28: outward, unreviewed.)
    externalEffect: true,
    // QUOXTRUST T5/T9 (FND_..SCFP): arbitrary shell exec from model-filled input.command
    // via a vault SSH credential (direct SSH, not the bastion) is one of the most
    // dangerous native tools — it MUST require human approval by default, exactly like
    // docker_fleet_container_action / proxmox_vm_action, not merely rely on the
    // allow-by-default GOV-4 monitor. gatedInExecute so the dispatch stamp lands at the
    // real effect boundary via ctx._markDispatched (approvalGate), not pre-execute.
    gatedInExecute: true,
    description: 'Run a command on a remote host over SSH using a vault ssh_key credential. The private key is resolved server-side, used only in-memory to open the connection, and never leaves the collector. Host keys are verified trust-on-first-use against the org\'s known-hosts store — a changed host key (possible MITM) hard-fails the connection before any command runs.',
    input_schema: {
      type: 'object',
      properties: {
        credential_id: { type: 'string', description: 'Vault credential reference ID for the ssh_key credential' },
        org_id: { type: 'string', description: 'Organisation ID that owns the credential' },
        command: { type: 'string', description: 'Shell command to execute on the remote host' },
        host: { type: 'string', description: 'Target host (defaults to the credential\'s stored host)' },
        port: { type: 'number', description: 'SSH port (default 22)' },
        username: { type: 'string', description: 'SSH username (defaults to the credential\'s stored username)' }
      },
      required: ['credential_id', 'org_id', 'command']
    },
    // VAULT-AUDIT P4.A-collector: org_id must come from an explicit input for
    // the agentic /api/internal/tools/execute path (server.js:5021 passes no
    // ctx.orgId) — still fall back to ctx.orgId for the chat path (consistent
    // with email_read/email_send/tls_cert_info above).
    execute: async (input, ctx = {}) => {
      const orgId = resolveToolOrgId(ctx, input);
      const credentialId = input.credential_id;
      const command = input.command;

      if (!credentialId || !orgId) {
        return { success: false, error: 'credential_resolve_failed' };
      }

      // Resolve the vault credential server-side (same internal endpoint
      // email_read/email_send/tls_cert_info use). SECURITY: `private_key`
      // (and `passphrase`, if present) are used ONLY below to open the SSH
      // connection and are NEVER included in the return payload or logged.
      let credentials;
      try {
        const url = `${AUTH_BASE_URL}/setup/internal/credential-decrypt/${encodeURIComponent(credentialId)}?org_id=${encodeURIComponent(orgId)}`;
        const resp = await fetch(url, {
          headers: buildInternalServiceHeaders(),
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) {
          return { success: false, error: 'credential_resolve_failed' };
        }
        const data = await resp.json();
        credentials = data?.credentials || null;
      } catch {
        return { success: false, error: 'credential_resolve_failed' };
      }

      const privateKey = credentials?.private_key;
      if (!privateKey) {
        return { success: false, error: 'not_an_ssh_credential' };
      }
      const passphrase = credentials?.passphrase;

      const host = input.host || credentials?.host;
      if (!host) {
        return { success: false, error: 'ssh_host_required' };
      }
      const username = input.username || credentials?.username;
      if (!username) {
        return { success: false, error: 'ssh_username_required' };
      }
      const port = input.port || 22;

      // TOFU host-key verification against the P4.A-auth ssh-known-hosts
      // store. 200 {status: first_use|ok} => proceed; 409 {status: drift} =>
      // HARD FAIL, abort before connecting. Thrown/non-2xx (other than 409)
      // is treated the same as drift — fail closed rather than connect blind.
      const verifyHostKey = async (fingerprint, keyType) => {
        const resp = await fetch(`${AUTH_BASE_URL}/setup/internal/ssh-known-host`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...buildInternalServiceHeaders() },
          body: JSON.stringify({ org_id: orgId, host, port, fingerprint, key_type: keyType }),
          signal: AbortSignal.timeout(15000),
        });
        if (resp.status === 409) {
          return { status: 'drift' };
        }
        if (!resp.ok) {
          throw new Error(`ssh-known-host verification failed with status ${resp.status}`);
        }
        return await resp.json();
      };

      // SSH connection lifecycle (connect/verify/exec/disconnect) lives in
      // toolExecutors/ssh.js. `privateKey`/`passphrase` are passed through
      // only to open the connection and are never included in the result.
      const _runSsh = async () => {
        try {
          const result = await runSshCommand({
            host,
            port,
            username,
            privateKey,
            passphrase,
            command,
            verifyHostKey,
            ...(_sshClientOverride ? { Client: _sshClientOverride } : {}),
          });
          return { success: true, ...result };
        } catch (err) {
          if (err?.code === 'HOST_KEY_DRIFT') {
            return { success: false, error: 'host_key_drift' };
          }
          // PROTECTED-HOSTS step 7a: a protected device (or an unreadable list) is refused, never connected to.
          if (err?.code === 'protected_host' || err?.code === 'protected_hosts_unavailable' || err?.code === 'protected_host_unresolvable') {
            return { success: false, error: err.code === 'protected_host' ? 'protected_host' : 'protected_hosts_unavailable', detail: String(err.message).slice(0, 300) };
          }
          // Never surface the private key/passphrase in the error detail.
          const safeDetail = err?.message ? String(err.message).slice(0, 300) : 'SSH command failed';
          return { success: false, error: 'ssh_error', detail: safeDetail };
        }
      };
      // QUOXTRUST T5/T9 (FND_..SCFP): arbitrary shell from model-filled input.command MUST
      // require human approval by default (like docker/proxmox/email), not merely rely on
      // the allow-by-default GOV-4 monitor. A PROVABLY read-only command (the shared,
      // injection-proof fleet-read allowlist — no shell metachars, read-only binaries only)
      // runs directly; ANYTHING ELSE is held for approval binding the exact command+host.
      // gatedInExecute means the choke does not pre-stamp dispatch: on the direct path we
      // stamp it ourselves (a read IS a dispatch); on the gated path withApprovalGate does.
      const _isReadCmd = _getFleetReadClassifier();
      if (_isReadCmd(command)) {
        if (typeof ctx._markDispatched === 'function') ctx._markDispatched();
        return await _runSsh();
      }
      const _sshGateInput = {
        command, host, port, username, credential_id: credentialId, org_id: orgId,
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      return await withApprovalGate('remote_ssh', _sshGateInput, _runSsh, ctx);
    }
  },

  // ==========================================================================
  // VAULT-AUDIT P4.C — db_query (SQL query via vault database credential)
  // ==========================================================================

  db_query: {
    name: 'db_query',
    description: 'Run a SQL query against a Postgres database using a vault database credential. The password is resolved server-side, used only in-memory to open the connection, and never leaves the collector. Read-only by default — the query runs inside a READ ONLY transaction unless allow_write is explicitly set to true. SQL usually has single-quoted literals (an apostrophe), so always pass the SQL on stdin with --text-arg query and the other keys in --args; never put it inside the single-quoted --args JSON.',
    input_schema: {
      type: 'object',
      properties: {
        credential_id: { type: 'string', description: 'Vault credential reference ID for the database credential' },
        org_id: { type: 'string', description: 'Organisation ID that owns the credential' },
        query: { type: 'string', description: 'SQL query to run' },
        params: { type: 'array', description: 'Optional positional parameters for a parameterized query (e.g. $1, $2)', items: {} },
        allow_write: { type: 'boolean', description: 'Set true to allow write statements (default false = read-only transaction)' }
      },
      required: ['credential_id', 'org_id', 'query']
    },
    // VAULT-AUDIT P4.C: org_id must come from an explicit input for the
    // agentic /api/internal/tools/execute path — still fall back to
    // ctx.orgId for the chat path (consistent with email_read/remote_ssh
    // above).
    execute: async (input, ctx = {}) => {
      const orgId = resolveToolOrgId(ctx, input);
      const credentialId = input.credential_id;
      const query = input.query;

      if (!credentialId || !orgId) {
        return { success: false, error: 'credential_resolve_failed' };
      }

      // Resolve the vault credential server-side (same internal endpoint
      // email_read/remote_ssh use). SECURITY: `credentials.password` (or the
      // password embedded in `credentials.connection_string`) is used ONLY
      // below to open the DB connection and is NEVER included in the return
      // payload or logged.
      let credentials;
      try {
        const url = `${AUTH_BASE_URL}/setup/internal/credential-decrypt/${encodeURIComponent(credentialId)}?org_id=${encodeURIComponent(orgId)}`;
        const resp = await fetch(url, {
          headers: buildInternalServiceHeaders(),
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) {
          return { success: false, error: 'credential_resolve_failed' };
        }
        const data = await resp.json();
        credentials = data?.credentials || null;
      } catch {
        return { success: false, error: 'credential_resolve_failed' };
      }

      let connectionConfig;
      if (credentials?.connection_string) {
        connectionConfig = { connectionString: credentials.connection_string };
      } else if (credentials?.host && credentials?.database && credentials?.username && credentials?.password) {
        connectionConfig = {
          host: credentials.host,
          port: Number(credentials.port) || 5432,
          database: credentials.database,
          user: credentials.username,
          password: credentials.password,
        };
      } else {
        return { success: false, error: 'not_a_db_credential' };
      }

      // Query lifecycle (connect/[readonly-tx]/query/disconnect) lives in
      // toolExecutors/db.js. `connectionConfig` (and the password within
      // it) is passed through only to open the connection and is never
      // included in the result.
      const _runQuery = async () => {
        try {
          const result = await runQuery({
            connectionConfig,
            query,
            params: input.params || [],
            readonly: !input.allow_write,
            ...(_pgClientOverride ? { Client: _pgClientOverride } : {}),
          });
          return { success: true, ...result };
        } catch (err) {
          // Never surface connectionConfig/password in the error detail.
          const safeDetail = err?.message ? String(err.message).slice(0, 300) : 'DB query failed';
          return { success: false, error: 'query_error', detail: safeDetail };
        }
      };
      // QUOXTRUST T5/T9 (FND_..SCFP): a WRITE query (allow_write:true) from model-filled
      // input is a consequential effect and MUST require human approval by default — the
      // read-only path (READ ONLY transaction) stays ungated (no UX regression for the
      // common read case). The approval binds the exact query + write intent.
      if (input.allow_write) {
        const _dbGateInput = {
          query, allow_write: true, credential_id: credentialId, org_id: orgId,
          ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
          ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
        };
        return await withApprovalGate('db_query', _dbGateInput, _runQuery, ctx);
      }
      return await _runQuery();
    }
  },

  // ==========================================================================
  // Browser-Q Recording & Replay Tools (BQ-4)
  // ==========================================================================

  browser_record_start: {
    name: 'browser_record_start',
    description: 'Start recording a sequence of browser actions. All subsequent browser actions on this session will be captured as steps until recording is stopped.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name for the recording (e.g. "Login to Hetzner")' },
        description: { type: 'string', description: 'Optional description of what this sequence does' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: ['name']
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_record_start', input);
    }
  },

  browser_record_stop: {
    name: 'browser_record_stop',
    description: 'Stop recording and return the captured sequence. The sequence can then be saved to the library or replayed.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_record_stop', input);
    }
  },

  browser_replay: {
    name: 'browser_replay',
    description: 'Replay a saved sequence of browser actions. Supports variable substitution ({{name}} syntax) and self-healing when selectors change.',
    input_schema: {
      type: 'object',
      properties: {
        sequence_id: { type: 'string', description: 'ID of a saved sequence to replay' },
        inline_sequence: { type: 'object', description: 'An inline sequence object to replay' },
        variables: { type: 'object', description: 'Variable substitutions, e.g. { "username": "admin@test.com" }' },
        self_heal: { type: 'boolean', description: 'Enable self-healing when selectors fail (default: true)' },
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_replay', { ...input, org_id: resolveToolOrgId(ctx, input) }, { timeoutMs: 120000 });
    }
  },

  browser_sequence_save: {
    name: 'browser_sequence_save',
    description: 'Save a recorded sequence to the org sequence library for later replay.',
    input_schema: {
      type: 'object',
      properties: {
        sequence: { type: 'object', description: 'The sequence object to save' }
      },
      required: ['sequence']
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_sequence_save', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_sequence_list: {
    name: 'browser_sequence_list',
    description: 'List all saved sequences for an organisation.',
    input_schema: {
      type: 'object',
      properties: {
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_sequence_list', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_sequence_load: {
    name: 'browser_sequence_load',
    description: 'Load a saved sequence by ID.',
    input_schema: {
      type: 'object',
      properties: {
        sequence_id: { type: 'string', description: 'Sequence ID to load' }
      },
      required: ['sequence_id']
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_sequence_load', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_sequence_delete: {
    name: 'browser_sequence_delete',
    description: 'Delete a saved sequence from the library.',
    input_schema: {
      type: 'object',
      properties: {
        sequence_id: { type: 'string', description: 'Sequence ID to delete' }
      },
      required: ['sequence_id']
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_sequence_delete', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  // ==========================================================================
  // Browser-Q Video Recording Tools (BQ-5.5)
  // ==========================================================================

  browser_video_start: {
    name: 'browser_video_start',
    description: 'Start recording a browser session as video. Captures screenshots at a configurable frame rate and later stitches them into MP4 using ffmpeg.',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' },
        fps: { type: 'number', description: 'Frames per second: 1-5 (default: 2)' },
        metadata: { type: 'object', description: 'Optional metadata to tag the video (url, actions, notes)' }
      },
      required: []
    },
    execute: async (input) => {
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_video_start', input);
    }
  },

  browser_video_stop: {
    name: 'browser_video_stop',
    description: 'Stop recording and assemble the captured frames into an MP4 video. Returns the video id, size, wall-clock and playback seconds, frame count, the pages visited and steps taken during the recording, and the stream route (never a file path).',
    input_schema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Browser session ID (default: "default")' },
        cleanup: { type: 'boolean', description: 'Delete frame files after assembly (default: true)' }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_video_stop', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_video_list: {
    name: 'browser_video_list',
    description: 'List all recorded videos for an organisation.',
    input_schema: {
      type: 'object',
      properties: {
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_video_list', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_video_delete: {
    name: 'browser_video_delete',
    description: 'Delete a recorded video and its metadata.',
    input_schema: {
      type: 'object',
      properties: {
        video_id: { type: 'string', description: 'Video ID to delete' }
      },
      required: ['video_id']
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_video_delete', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  // ==========================================================================
  // Browser-Q Visual Monitoring Tools (BQ-5)
  // ==========================================================================

  browser_monitor_create: {
    name: 'browser_monitor_create',
    description: 'Create a new visual monitor for a URL. Captures periodic screenshots and detects visual changes using pixel-level comparison.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to monitor' },
        name: { type: 'string', description: 'Human-readable name for this monitor' },
        cron_expression: { type: 'string', description: 'Cron expression for check schedule (e.g. "0 * * * *" for hourly)' },
        threshold: { type: 'number', description: 'Pixel diff percentage threshold to trigger alerts (default: 5)' },
        login_credential_id: { type: 'string', description: 'Optional vault credential ID for authenticated pages' }
      },
      required: ['url', 'name', 'cron_expression']
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_monitor_create', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_monitor_list: {
    name: 'browser_monitor_list',
    description: 'List all visual monitors for an organisation with their last check status.',
    input_schema: {
      type: 'object',
      properties: {
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_monitor_list', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  // quox#1185: a monitor could be created but never deleted (ScreenCap had the handler, no tool reached it).
  // The org is the caller's authenticated org, never a tool input, so only the caller's own monitor goes.
  browser_monitor_delete: {
    name: 'browser_monitor_delete',
    description: "Delete one of this organisation's visual monitors by id (stops its scheduled checks and removes its baseline and history). Only monitors in the caller's own organisation can be deleted.",
    input_schema: {
      type: 'object',
      properties: {
        monitor_id: { type: 'string', description: 'Monitor ID to delete' }
      },
      required: ['monitor_id']
    },
    execute: async (input, ctx = {}) => {
      const orgId = ctx && ctx.orgId;
      if (!orgId) return { success: false, error_code: 'org_required', error: 'No authenticated organisation on this call, so no monitor can be deleted.' };
      const monitorId = input && typeof input.monitor_id === 'string' ? input.monitor_id.trim() : '';
      if (!monitorId) return { success: false, error_code: 'monitor_id_required', error: 'monitor_id is required.' };
      const r = await screencapExecute('browser_monitor_delete', { org_id: orgId, monitor_id: monitorId });
      if (r && r.success !== false && r.deleted === false) {
        return { success: false, error_code: 'monitor_not_found', error: `No monitor ${monitorId} in your organisation, so nothing was deleted.`, monitor_id: monitorId };
      }
      return r && r.success !== false ? { ...r, success: true, monitor_id: monitorId } : r;
    }
  },
  browser_monitor_check: {
    name: 'browser_monitor_check',
    description: 'Run an immediate visual check for a monitor. Captures screenshot, compares to baseline, creates alerts if changes exceed threshold.',
    input_schema: {
      type: 'object',
      properties: {
        monitor_id: { type: 'string', description: 'Monitor ID to check' },
        session_id: { type: 'string', description: 'Browser session ID to use (optional)' }
      },
      required: ['monitor_id']
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_monitor_check', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  // ==========================================================================
  // Browser Objective Tools (BQ-W2-1) — proxy to screencap service
  // ==========================================================================

  browser_objective_create: {
    name: 'browser_objective_create',
    description: 'Create a new browser automation objective. The user describes a URL and intent (plain English), and this creates an objective ready for step planning.',
    input_schema: {
      type: 'object',
      properties: {
        user_id: { type: 'string', description: 'User ID' },
        url: { type: 'string', description: 'Target URL for the automation' },
        intent: { type: 'string', description: 'Plain-English description of what to accomplish' }
      },
      required: ['url', 'intent']
    },
    execute: async (input, ctx) => {
      // quox#1184: #957 kept enrichedInput but dropped its definition, so this threw a ReferenceError.
      const enrichedInput = { ...input, org_id: resolveToolOrgId(ctx, input), corr_id: (input && input.corr_id) || ctx?.session_id || null };
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_objective_create', enrichedInput);
    }
  },

  browser_objective_plan: {
    name: 'browser_objective_plan',
    description: 'Set the step plan on a browser objective. Provide an array of steps with action + params. Available actions: navigate, click, type, extract, scroll, select, wait, fill_form, login.',
    input_schema: {
      type: 'object',
      properties: {
        objective_id: { type: 'string', description: 'Objective ID' },
        steps: {
          type: 'array',
          description: 'Array of { action, params, description } step objects',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string' },
              params: { type: 'object' },
              description: { type: 'string' }
            },
            required: ['action', 'params']
          }
        }
      },
      required: ['objective_id', 'steps']
    },
    execute: async (input, ctx = {}) => {
      // VULCAN FND_01M6MD7YDP9QA0358XQBQ0THMR: org scope from the authenticated ctx (resolveToolOrgId), so ScreenCap
      // refuses another org's objective. #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_objective_plan', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_objective_execute: {
    name: 'browser_objective_execute',
    description: 'Start or resume execution of a browser objective. Returns IMMEDIATELY with {objective_id, run_id, status: "running"}; the steps run in the background (sequentially; HITL steps pause for approval; progress is also streamed via SSE). It does not wait for the run to finish: poll browser_objective_get with the objective_id for step progress and the final status (completed, failed, paused or cancelled), and call browser_objective_cancel to stop the live run. To start an objective you already created with browser_objective_create, call this with its objective_id: an objective with no plan yet is planned automatically from its url and intent, then started.',
    input_schema: {
      type: 'object',
      properties: {
        objective_id: { type: 'string', description: 'Objective ID to execute' },
        session_id: { type: 'string', description: 'Browser session ID (optional)' },
        start_paused: { type: 'boolean', description: 'Default false. When true, the objective is armed in status "paused" with zero steps run and no browser action taken. Use it when the user wants to start an objective and then stop, cancel or inspect it before anything runs (a short run otherwise finishes before your next turn, and a completed objective cannot be cancelled). Resume by calling browser_objective_execute again without start_paused; stop it with browser_objective_cancel.' }
      },
      required: ['objective_id']
    },
    execute: async (input, ctx) => {
      // quox#1184: #957 kept enrichedInput but dropped its definition, so this threw a ReferenceError.
      const enrichedInput = { ...input, org_id: resolveToolOrgId(ctx, input), corr_id: (input && input.corr_id) || ctx?.session_id || null };
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_objective_execute', enrichedInput, { timeoutMs: 120000 });
    }
  },

  browser_objective_run: {
    name: 'browser_objective_run',
    description: 'One-shot browser objective: create, auto-generate a plan via LLM, and start execution — all in one call. Use this when you need to browse a website, fill a form, take a screenshot, or extract data. Returns immediately; execution runs in background. It ALWAYS creates a NEW objective; never use it to start an objective that already exists (that is browser_objective_execute with its objective_id).',
    input_schema: {
      type: 'object',
      properties: {
        user_id: { type: 'string', description: 'User ID (default: system)' },
        url: { type: 'string', description: 'Target URL' },
        intent: { type: 'string', description: 'Plain-English description of what to accomplish' },
        credential_id: { type: 'string', description: 'Vault credential ID for login (optional)' },
        needs_login: { type: 'boolean', description: 'Whether the task requires authentication' }
      },
      required: ['url', 'intent']
    },
    execute: async (input, ctx) => {
      // quox#1184: #957 kept enrichedInput but dropped its definition, so this threw a ReferenceError.
      const enrichedInput = { ...input, org_id: resolveToolOrgId(ctx, input), corr_id: (input && input.corr_id) || ctx?.session_id || null };
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_objective_run', enrichedInput, { timeoutMs: 120000 });
    }
  },

  browser_objective_approve_step: {
    name: 'browser_objective_approve_step',
    description: 'Approve a HITL-paused step (e.g. login, payment) so the objective can continue execution.',
    input_schema: {
      type: 'object',
      properties: {
        objective_id: { type: 'string', description: 'Objective ID' },
        step_id: { type: 'string', description: 'Step ID to approve' }
      },
      required: ['objective_id', 'step_id']
    },
    execute: async (input, ctx = {}) => {
      // VULCAN FND_01M6MD7YDP9QA0358XQBQ0THMR: org scope from the authenticated ctx (resolveToolOrgId), so ScreenCap
      // refuses another org's objective. #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_objective_approve_step', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_objective_cancel: {
    name: 'browser_objective_cancel',
    description: 'Cancel a running or paused browser objective. A running objective (started with browser_objective_execute or browser_objective_run, which both return immediately) stops before its next step and stays cancelled.',
    input_schema: {
      type: 'object',
      properties: {
        objective_id: { type: 'string', description: 'Objective ID to cancel' }
      },
      required: ['objective_id']
    },
    execute: async (input, ctx = {}) => {
      // VULCAN FND_01M6MD7YDP9QA0358XQBQ0THMR: org scope from the authenticated ctx (resolveToolOrgId), so ScreenCap
      // refuses another org's objective. #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_objective_cancel', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_objective_list: {
    name: 'browser_objective_list',
    description: 'List browser automation objectives for an organisation.',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max results (default 20)' }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_objective_list', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_objective_get: {
    name: 'browser_objective_get',
    description: 'Get full details of a browser objective including all steps, results, and screenshots.',
    input_schema: {
      type: 'object',
      properties: {
        objective_id: { type: 'string', description: 'Objective ID' }
      },
      required: ['objective_id']
    },
    execute: async (input, ctx = {}) => {
      // Org scope comes from the authenticated ctx, never the model (QUOXTRUST F1 rule, resolveToolOrgId).
      // #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_objective_get', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  browser_objective_save_sequence: {
    name: 'browser_objective_save_sequence',
    description: 'Save a completed browser objective as a reusable automation sequence.',
    input_schema: {
      type: 'object',
      properties: {
        objective_id: { type: 'string', description: 'Objective ID (must be completed)' }
      },
      required: ['objective_id']
    },
    execute: async (input, ctx = {}) => {
      // VULCAN FND_01M6MD7YDP9QA0358XQBQ0THMR: org scope from the authenticated ctx (resolveToolOrgId), so ScreenCap
      // refuses another org's objective. #957: one ScreenCap call path, honest timeout/unavailable/HTTP errors.
      return await screencapExecute('browser_objective_save_sequence', { ...input, org_id: resolveToolOrgId(ctx, input) });
    }
  },

  // ═══════════════════════════════════════════════════════════════════════
  //  GOLDENEYE Tools — Spatial observation, health scanning, guided tours
  // ═══════════════════════════════════════════════════════════════════════

  spatial_search: {
    name: 'spatial_search',
    description: 'Search the Cognitive Core 3D spatial map for entities by name, type, or state. Returns world positions and status for matching agents, implants, services, or objectives.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query — entity name, type, or state (e.g. "WARDEN", "blocked agents", "degraded implants")' },
        type: { type: 'string', enum: ['agent', 'implant', 'service', 'objective', 'all'], description: 'Filter by entity type', default: 'all' },
        state: { type: 'string', description: 'Filter by state (e.g. "blocked", "executing", "degraded")' }
      },
      required: ['query']
    },
    execute: async (input, ctx = {}) => {
      const results = [];
      const q = (input.query || '').toLowerCase();
      const typeFilter = input.type || 'all';
      const stateFilter = input.state?.toLowerCase();
      // VULCAN: fleet agents are the instance operator's; another org searches no fleet, an unconfirmed caller is refused.
      const fleetRefusal = await fleetToolRefusal(ctx);
      if (fleetRefusal && fleetRefusal.success === false) return fleetRefusal;

      // Search agents
      if (!fleetRefusal && (typeFilter === 'all' || typeFilter === 'agent')) {
        try {
          const resp = await localApiFetch('/api/v1/agents', { signal: AbortSignal.timeout(3000) }, { assertOk: false });
          if (resp.ok) {
            const agents = await resp.json();
            for (const a of (Array.isArray(agents) ? agents : [])) {
              const name = (a.host_id || a.id || '').toLowerCase();
              const state = (a.connection_status || 'unknown').toLowerCase();
              if (name.includes(q) || q.includes('agent') || (stateFilter && state.includes(stateFilter))) {
                results.push({ type: 'agent', id: a.host_id || a.id, name: a.host_id, state, source: 'fleet' });
              }
            }
          }
        } catch {}
      }

      // Search services
      if (typeFilter === 'all' || typeFilter === 'service') {
        const services = ['collector', 'quoxflow', 'auth', 'memory', 'tasks', 'dashboard', 'qdrant', 'postgres'];
        for (const svc of services) {
          if (svc.includes(q) || q.includes('service')) {
            results.push({ type: 'service', id: svc, name: svc, state: 'unknown', source: 'registry' });
          }
        }
      }

      // Search by state keyword
      if (q.includes('blocked') || q.includes('stuck') || q.includes('stale')) {
        results.push({ type: 'query', id: 'state-filter', name: `Entities matching "${q}"`, state: q, note: 'CC3D will highlight matching nodes with beacon beams' });
      }

      return {
        success: true,
        query: input.query,
        results,
        count: results.length,
        hint: 'Results include world positions when viewed in Cognitive Core 3D',
        ...(fleetRefusal ? { no_fleet_for_org: true } : {})
      };
    }
  },

  health_scan: {
    name: 'health_scan',
    description: 'Run a comprehensive health scan of the Cognitive Core. Checks all agents, services, implants, and reports degraded or failing components.',
    input_schema: {
      type: 'object',
      properties: {
        detail: { type: 'string', enum: ['summary', 'full'], description: 'Level of detail', default: 'summary' }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      const report = { agents: {}, services: {}, summary: {} };
      const port = process.env.PORT || 9848;
      // VULCAN: fleet agents are the instance operator's; another org has none here, an unconfirmed caller is refused.
      const fleetRefusal = await fleetToolRefusal(ctx);
      if (fleetRefusal && fleetRefusal.success === false) return fleetRefusal;

      // Check fleet agents
      if (fleetRefusal) report.agents = { connected: 0, stale: 0, dead: 0, total: 0, no_fleet_for_org: true };
      else try {
        const resp = await localApiFetch('/api/v1/fleet/summary', { signal: AbortSignal.timeout(3000) }, { assertOk: false });
        if (resp.ok) {
          const data = await resp.json();
          report.agents = { connected: data.connected || 0, stale: data.stale || 0, dead: data.dead || 0, total: data.total || 0 };
        }
      } catch { report.agents = { error: 'Fleet API unreachable' }; }

      // Check core services
      const serviceChecks = [
        { name: 'collector', url: `http://127.0.0.1:${port}/health` },
        { name: 'quoxflow', url: 'http://quoxflow:4100/health' },
        { name: 'auth', url: 'http://auth:3101/health' },
        { name: 'memory', url: 'http://memory:3103/health' },
      ];

      for (const svc of serviceChecks) {
        try {
          const resp = await fetch(svc.url, { signal: AbortSignal.timeout(2000) });
          report.services[svc.name] = resp.ok ? 'healthy' : `degraded (${resp.status})`;
        } catch {
          report.services[svc.name] = 'unreachable';
        }
      }

      // Summary
      const healthyServices = Object.values(report.services).filter(s => s === 'healthy').length;
      const totalServices = Object.keys(report.services).length;
      const hasDeadAgents = (report.agents.dead || 0) > 0;
      const hasStaleAgents = (report.agents.stale || 0) > 0;

      report.summary = {
        overall: hasDeadAgents ? 'WARNING' : hasStaleAgents ? 'DEGRADED' : healthyServices === totalServices ? 'HEALTHY' : 'DEGRADED',
        services: `${healthyServices}/${totalServices} healthy`,
        agents: `${report.agents.connected || 0} connected, ${report.agents.stale || 0} stale, ${report.agents.dead || 0} dead`,
        recommendation: hasDeadAgents ? 'Dead agents detected — check fleet connectivity' :
          hasStaleAgents ? 'Stale agents — may need restart' :
          healthyServices < totalServices ? 'Some services degraded, check logs' :
          'All systems nominal'
      };

      return { success: true, ...report };
    }
  },

  guided_tour: {
    name: 'guided_tour',
    description: 'Generate a guided tour of the Cognitive Core 3D. Returns camera stops with narration based on current system state.',
    input_schema: {
      type: 'object',
      properties: {
        focus: { type: 'string', description: 'Tour focus: "overview", "health", "infra", "degraded"', default: 'overview' }
      },
      required: []
    },
    execute: async (input, ctx = {}) => {
      const focus = (input.focus || 'overview').toLowerCase();

      // Get current system state for dynamic tour
      // VULCAN: fleet agents are the instance operator's; another org tours no fleet, an unconfirmed caller is refused.
      const fleetRefusal = await fleetToolRefusal(ctx);
      if (fleetRefusal && fleetRefusal.success === false) return fleetRefusal;
      let fleetData = fleetRefusal ? { connected: 0, stale: 0, dead: 0 } : null;
      if (!fleetRefusal) try {
        const resp = await localApiFetch('/api/v1/fleet/summary', { signal: AbortSignal.timeout(3000) }, { assertOk: false });
        if (resp.ok) fleetData = await resp.json();
      } catch {}

      const stops = [];

      if (focus === 'overview' || focus === 'health') {
        stops.push({ position: [0, 4, 8], label: 'Nucleus', narration: 'Starting at the core. The nucleus pulses with system health.', dwell: 5 });
        stops.push({ position: [10, 4, 0], label: 'Implants', narration: `Cognitive implants — the brain modules. Scanning for degraded nodes.`, dwell: 6 });
        stops.push({ position: [0, 7, 30], label: 'Agents', narration: `Agent mesh — ${fleetData?.connected || '?'} connected, ${fleetData?.stale || 0} stale.`, dwell: 6 });
      }

      if (focus === 'infra' || focus === 'health') {
        stops.push({ position: [12, -12, 22], label: 'Infrastructure', narration: 'Descending to the infrastructure tower. Docker containers, hosts, fleet.', dwell: 7 });
      }

      if (focus === 'overview') {
        stops.push({ position: [40, 12, 88], label: 'Execution', narration: 'Execution layer — objectives and tasks in orbit.', dwell: 5 });
        stops.push({ position: [0, 16, 115], label: 'Memory', narration: 'Memory lattice — knowledge crystals on orbital tracks.', dwell: 5 });
        stops.push({ position: [0, 20, 140], label: 'Shell', narration: 'The outer shell. Network boundaries. Tour complete.', dwell: 4 });
      }

      if (focus === 'degraded') {
        // Dynamic: only visit nodes that need attention
        if (fleetData?.dead > 0) stops.push({ position: [12, -26, 12], label: 'Dead Fleet Agents', narration: `${fleetData.dead} dead agent(s). Check connectivity.`, dwell: 8 });
        if (fleetData?.stale > 0) stops.push({ position: [12, -26, 12], label: 'Stale Agents', narration: `${fleetData.stale} stale agent(s). May need restart.`, dwell: 6 });
        if (stops.length === 0) stops.push({ position: [0, 4, 8], label: 'All Clear', narration: 'No degraded systems found. Everything nominal.', dwell: 5 });
      }

      return {
        success: true,
        tour: {
          name: `${focus.charAt(0).toUpperCase() + focus.slice(1)} Tour`,
          focus,
          stops,
          totalDuration: stops.reduce((sum, s) => sum + s.dwell, 0),
          generated: new Date().toISOString()
        }
      };
    }
  },

  codebase_query: {
    name: 'codebase_query',
    description: 'Search the Quox codebase for code definitions, functions, files, and patterns. Returns cited code snippets with file:line references. Use for: "where is X defined?", "how does Y work?", "what imports Z?"',
    input_schema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Natural language question about the codebase' },
        target: { type: 'string', description: 'Exact RepoBrain target id to search. Omit it to search the instance default repo. Which targets exist depends on the org, so none are listed here: an unknown or unavailable id answers with the targets this org can see, and the closest match is tried automatically.' },
        max_snippets: { type: 'number', description: 'Max results to return (default: 4)' }
      },
      required: ['question']
    },
    execute: async (input, ctx = {}) => {
      return await codebaseQuery(input, ctx);
    }
  },

  // TOOLSMITH tool-lifecycle capability (AGENT-OVERHAUL phase 7). TOOLSMITH
  // builds and validates tools; tools_doctor lets it audit the HEALTH of the
  // whole live tool surface. It answers "which of my tools actually work right
  // now?" — the question that left KEEPER + quoxagent broken and invisible all
  // session. Safety: driving logic lives in lib/toolDoctor.js and NEVER calls a
  // destructive or approval-gated tool; it only probes unambiguously read-only
  // ones. quox reaches this by delegating to toolsmith.
  tools_doctor: {
    name: 'tools_doctor',
    description: 'Run a live health probe across the whole agent tool surface. Safely drives every unambiguously read-only tool and classifies each as working, honest-error (config/input absent), auth-broken, or crashing; NEVER calls destructive or approval-gated tools. Returns a health matrix plus the actionable list of broken tools. Use to answer "which of my tools actually work right now?" and to verify after a deploy.',
    input_schema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', description: 'Per-tool probe timeout in ms (default 12000)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      const { runDoctor } = require('./toolDoctor');
      const report = await runDoctor({
        TOOL_DEFS,
        ctx: { orgId: ctx?.orgId || 'default', userId: ctx?.userId },
        timeoutMs: input?.timeout_ms || 12000,
      });
      report.generatedAt = new Date().toISOString();
      return { success: true, ...report };
    }
  },

  // QUOXBRAIN P2a — pull mechanism: agent-initiated search of the org's
  // knowledge brain (decisions, docs, past conversations, governance,
  // evidence), separate from the push implant in lib/brainImplant.js.
  quoxbrain_search: {
    name: 'quoxbrain_search',
    description: 'Search the organization\'s knowledge brain — decisions, docs, past conversations, governance, evidence. Returns cited passages. Use for "what do we know / what did we decide / what\'s our policy on X". Access control is enforced by the server — never pass scopes/sources/vaultIds to try to see more; they can only narrow. If results are empty, say so honestly rather than retrying with broader filters.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural language question to search the knowledge brain for' },
        limit: { type: 'number', description: 'Max results to return (default: 5)' },
        scopes: { type: 'array', items: { type: 'string', enum: ['org', 'user', 'shared'] }, description: 'ONLY when the user explicitly restricts where to look (e.g. "in my personal notes"). Omit otherwise — access is already enforced server-side; adding this narrows results and disables hybrid ranking.' },
        sources: { type: 'array', items: { type: 'string' }, description: 'ONLY when the user names a specific source. Omit otherwise.' },
        vaultIds: { type: 'array', items: { type: 'string' }, description: 'ONLY when the user names a specific vault. Omit otherwise.' },
        since: { type: 'string', description: 'ONLY when the user gives a time window (e.g. "since Monday"). ISO date or datetime (2026-10-05 or 2026-10-05T09:00:00Z); notes dated on or after it. Work out the date yourself. Omit otherwise.' },
        until: { type: 'string', description: 'ONLY when the user gives a time window. ISO date or datetime; notes dated on or before it (a date alone means the whole day). Omit otherwise.' }
      },
      required: ['query']
    },
    execute: async (input, ctx) => {
      // Tooling audit (2026-09-21, 4 witnesses): this wrapper hardcoded
      // success:true, so a DOWN brain ("Knowledge brain unavailable") and a
      // bad-input message both read as a green ✔ — a caller couldn't tell
      // "searched, nothing found" from "brain offline". Reflect real failure.
      if (!input || typeof input.query !== 'string' || !input.query.trim()) {
        return { success: false, error: 'query is required and must be a non-empty string', output: 'Missing required parameter: query' };
      }
      const meta = {};
      const output = await quoxbrainSearch(input, ctx, meta);
      if (output === QUOXBRAIN_UNAVAILABLE_MSG) {
        return { success: false, error: 'knowledge_brain_unavailable', output };
      }
      // QORTEX-VNEXT: a degraded search says so; a keyword-leg degrade means partial results, never "nothing found".
      const degraded = meta.degraded ? { degraded: meta.degraded, ...(QUOXBRAIN_KEYWORD_DEGRADED.has(meta.degraded) ? { answer_rule: QUOXBRAIN_KEYWORD_PARTIAL_RULE } : {}) } : {};
      // Empty results (a successful search with no hits) stays success:true —
      // that is an honest "nothing found", distinct from the brain being down.
      return { success: true, output, ...degraded };
    }
  },

  // BRAIN2-V3 A3: read a note (span) after search pointed at it. Snippets are
  // ~80 tokens; precise answers (qualifications, exact wording) need the note.
  quoxbrain_read: {
    name: 'quoxbrain_read',
    description: 'Read the text of one knowledge-brain note (or a span of it) by noteId, with its title and provenance (vault, path, date). Use when a cited snippet from quoxbrain_search/recall is not enough to answer precisely (qualifications, exact wording, conditions). Access control is enforced by the server. Long notes: page with start.',
    input_schema: {
      type: 'object',
      properties: {
        noteId: { type: 'string', description: 'The noteId from a quoxbrain_search or recall result' },
        start: { type: 'number', description: 'Start char offset (default 0). Search results show the matching chars range.' },
        end: { type: 'number', description: 'End char offset (default start + maxChars)' },
        maxChars: { type: 'number', description: 'Max characters to return (default 4000, cap 20000)' }
      },
      required: ['noteId']
    },
    execute: async (input, ctx) => {
      if (!input || typeof input.noteId !== 'string' || !input.noteId.trim()) {
        return { success: false, error: 'noteId is required', output: 'Missing required parameter: noteId' };
      }
      const output = await quoxbrainRead(input, ctx);
      if (output === QUOXBRAIN_UNAVAILABLE_MSG) return { success: false, error: 'knowledge_brain_unavailable', output };
      if (output.startsWith('Note not found')) return { success: false, error: 'note_not_found', output };
      // CORTEX-BENCH: also return the chaining fields as structured data, so
      // an attached session (CLI -o json, MCP) can pass `revision` straight
      // into brain_update/brain_delete without scraping prose.
      return { success: true, ...readResultFields(output, input.noteId), output };
    }
  },

  // BRAIN2-V3 A3: the "Ask Qortex" starter questions, generated from the
  // caller's own corpus (GET /brain/suggestions), for Cortex greetings.
  brain_suggestions: {
    name: 'brain_suggestions',
    description: 'Get starter questions the user could ask their brain, generated from their own notes and memories (scoped to their org/user). Use when the user asks what they can ask, or opens with a bare greeting.',
    input_schema: {
      type: 'object',
      properties: { count: { type: 'number', description: 'How many suggestions (default 8, max 20)' } },
      required: []
    },
    execute: async (input, ctx) => {
      const output = await brainSuggestions(input || {}, ctx);
      if (output === QUOXBRAIN_UNAVAILABLE_MSG) return { success: false, error: 'knowledge_brain_unavailable', output };
      return { success: true, output };
    }
  },

  // BRAIN2-V3 B3: "what's new" daily brief (GET /brain/brief).
  brain_brief: {
    name: 'brain_brief',
    description: 'Catch the user up on what is new in their brain since a time window (counts by source, newest notes with titles, open questions), plus the total note count from the brain status. Use when the user asks what is new, to catch them up, for a daily brief, or how many notes their brain holds. Deterministic and scoped to their org/user. It is a brief, not the Feed source list and not the brain status: for which sources fill the brain, their state or last sync, or the brain status, call quox_command_lookup and run `quox brain status` or `quox brain sources` through quox_cli.',
    input_schema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'Window such as 24h (default), 7d or 90m' },
        stream: { type: 'string', description: 'Narrow the brief to one roadmap stream (QuoxPlan stream id such as AQ-9F)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      const output = await brainBrief(input || {}, ctx);
      if (output === QUOXBRAIN_UNAVAILABLE_MSG) return { success: false, error: 'knowledge_brain_unavailable', output };
      return { success: true, output };
    }
  },

  // BRAIN2-V3 A2: capture. Document-style notes, references and decisions go to
  // the knowledge brain (NotesQ vault, searchable immediately); memory_save
  // stays for short facts/preferences.
  brain_save: {
    name: 'brain_save',
    description: 'Save a note, reference, article excerpt or decision-as-a-document into the user\'s knowledge brain (editable in NotesQ, searchable immediately). Use when the user tells you something worth keeping as a document, or asks you to clip a URL. Saves are always private to the user (org-wide sharing is done by the user in NotesQ). For a short fact or preference use memory_save instead. Saving identical text again (with no title, or the same title) is recognised as already saved; the same text under a different title is a new note, flagged as a possible duplicate. To change an existing note use brain_update.',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The note content (markdown ok)' },
        title: { type: 'string', description: 'Optional short title; derived from the text or page if omitted' },
        url: { type: 'string', description: 'Optional http(s) URL to clip: the brain fetches and extracts the page. Give url alone, or url plus text.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags for the note' }
      },
      required: []
    },
    execute: async (input, ctx) => brainSave(input, ctx)
  },

  // BRAIN2-W5 125: correct or forget the caller's OWN private brain note
  // (NotesQ revision + base_hash conflict check). Corrections go here, never
  // a second brain_save copy.
  brain_update: {
    name: 'brain_update',
    gatedInExecute: true,
    description: 'Correct one of the user\'s own private knowledge-brain notes, or a team note in the user\'s own org, in place (use instead of saving a duplicate). On a team note you did not author this does NOT write: it files an approval card with the line diff (result has pending:true and an approvalId) and a human must approve it; if the note changes before approval, the approval fails as a conflict. Pass the noteId from a search/read result and the FULL corrected markdown text. You MUST read the note first with quoxbrain_read and pass the \'revision\' it returned as expectedHash; without it the edit is refused, and if the note changed since you read it you get a conflict and must re-read. A revision is recorded and restorable in NotesQ.',
    input_schema: {
      type: 'object',
      properties: {
        noteId: { type: 'string', description: 'The note id from a search or read result' },
        text: { type: 'string', description: 'The full corrected note markdown (replaces the existing text)' },
        expectedHash: { type: 'string', description: 'REQUIRED. The "revision" value quoxbrain_read returned for this note (the version you actually read)' }
      },
      required: ['noteId', 'text', 'expectedHash']
    },
    execute: async (input, ctx) => brainUpdate(input, ctx)
  },

  // ONE-BRAIN CX6 gardener: archive tidy-up proposals. ALWAYS-PROPOSE: the
  // effect runs only through withApprovalGate (a human approves in Approvals).
  // The collector's brainGardenerScheduler files these as agent 'cortex'.
  brain_garden_apply: {
    name: 'brain_garden_apply',
    // Gated INSIDE execute (withApprovalGate), same shape as keeper_backup_create.
    gatedInExecute: true,
    description: 'Propose archiving the user\'s own private knowledge-brain notes as a tidy-up (duplicates or stale notes). This ALWAYS files an approval for the user; nothing is archived until they approve. Archiving only sets the note\'s archived flag (a revision is recorded and it can be restored in NotesQ); notes are never deleted. Give 1 to 20 noteIds, a plain reason, and the proposalKind.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['archive'], description: 'Only archive is supported' },
        noteIds: { type: 'array', items: { type: 'string' }, description: 'Full note ids to archive (1 to 20)' },
        reason: { type: 'string', description: 'Why, in plain words, shown to the approver' },
        proposalKind: { type: 'string', enum: ['duplicate', 'stale', 'broken_link'], description: 'What kind of tidy-up this is' },
        titles: { type: 'object', description: 'Optional map of noteId to title, shown on the approval card' },
        expectedHashes: { type: 'object', description: 'Optional map of noteId to the content hash seen when proposing; a note that changed since is skipped on apply' },
        keeperId: { type: 'string', description: 'Duplicates only, optional: the note that stays. Each duplicate in noteIds is merged into it (its text appended as a revision) before being archived' }
      },
      required: ['action', 'noteIds', 'reason', 'proposalKind']
    },
    execute: async (input, ctx) => {
      const bad = validateGardenInput(input, ctx);
      if (bad) return bad;
      const _gateInput = {
        action: input.action,
        noteIds: input.noteIds,
        reason: input.reason,
        proposalKind: input.proposalKind,
        ...(input.titles && typeof input.titles === 'object' ? { titles: input.titles } : {}),
        ...(input.expectedHashes && typeof input.expectedHashes === 'object' ? { expectedHashes: input.expectedHashes } : {}),
        ...(typeof input.keeperId === 'string' ? { keeperId: input.keeperId } : {}),
        // The gardener's plain intent ('merge duplicate notes into ...'): the card title reads it as "wants to <intent>";
        // without it the title used the similarity sentence in reason (live card 01K7UF7B5AFZ1SF0DK158WEKHV, 2026-11-21).
        ...(typeof input._reason === 'string' && input._reason.trim() ? { _reason: input._reason } : {}),
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      return await withApprovalGate('brain_garden_apply', _gateInput, async () => {
        return await brainGardenApply(_gateInput, ctx, { emit: emitGardenNotes });
      }, ctx);
    }
  },

  // QORTEX-VNEXT P7: topic tag proposals as one bounded batch. ALWAYS-PROPOSE: the
  // effect runs only through withApprovalGate (a human approves in Approvals). The
  // gardener tick files these as agent 'cortex' (lib/brainGardenerScheduler.js,
  // proposer lib/brainTagProposals.js); tags are only ever added.
  brain_tags_apply: {
    name: 'brain_tags_apply',
    // Gated INSIDE execute (withApprovalGate), same shape as brain_garden_apply.
    gatedInExecute: true,
    description: 'Propose adding topic tags to the user\'s own untagged private knowledge-brain notes, using only tags they already use. This ALWAYS files one approval card for the batch; nothing is written until they approve. Tags are only added (never removed or replaced) as a NotesQ revision. Give 1 to 20 noteIds, 1 to 3 tags per note, and the content hash seen for each note.',
    input_schema: {
      type: 'object',
      properties: {
        noteIds: { type: 'array', items: { type: 'string' }, description: 'Full note ids to tag (1 to 20)' },
        tags: { type: 'object', description: 'Map of noteId to the 1 to 3 tags to add' },
        titles: { type: 'object', description: 'Optional map of noteId to title, shown on the approval card' },
        expectedHashes: { type: 'object', description: 'Map of noteId to the content hash seen when proposing; a note that changed since is skipped on apply' }
      },
      required: ['noteIds', 'tags', 'expectedHashes']
    },
    execute: async (input, ctx) => {
      // Gate FIRST (alwaysProposeExecuteGated): the shape check is this tool's preCardRefusal, run inside
      // withApprovalGate before any card is filed or resume runs, and again inside brainTagsApply.
      input = input && typeof input === 'object' ? input : {};
      const _gateInput = {
        noteIds: input.noteIds,
        tags: input.tags,
        expectedHashes: input.expectedHashes,
        ...(input.titles && typeof input.titles === 'object' ? { titles: input.titles } : {}),
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      return await withApprovalGate('brain_tags_apply', _gateInput, async () => {
        return await brainTagsApply(_gateInput, ctx, { emit: emitGardenNotes });
      }, ctx, { preCardRefusal: () => validateTagsInput(_gateInput, ctx) });
    }
  },

  brain_delete: {
    name: 'brain_delete',
    gatedInExecute: true,
    description: 'Delete one of the user\'s own private knowledge-brain notes when they ask you to forget it. Pass the noteId and the \'revision\' from quoxbrain_read as expectedHash (read the note first; a stale revision is a conflict and nothing is deleted). Deleting a shared team note always files an approval card instead (pending:true); a human must approve it. The delete is recorded as a revision and restorable in NotesQ.',
    input_schema: {
      type: 'object',
      properties: {
        noteId: { type: 'string', description: 'The note id from a search or read result' },
        expectedHash: { type: 'string', description: 'REQUIRED. The "revision" value quoxbrain_read returned for this note' }
      },
      required: ['noteId', 'expectedHash']
    },
    execute: async (input, ctx) => brainDelete(input, ctx)
  },

  // ONE-BRAIN CX2: explore connections and undo edits over existing NotesQ routes.
  brain_related: {
    name: 'brain_related',
    description: 'List notes related to one knowledge-brain note (by similarity), with title, scope, a short excerpt and the full noteId of each. Use to explore connections around a note. Works on NotesQ notes (written by the user or saved by you), not on notes imported from sources such as memory files, transcripts or feeds. Access is enforced by the server.',
    input_schema: {
      type: 'object',
      properties: {
        noteId: { type: 'string', description: 'The full noteId from a search or read result' },
        limit: { type: 'number', description: 'How many related notes (default 8, max 20)' }
      },
      required: ['noteId']
    },
    execute: async (input, ctx) => brainRelated(input, ctx)
  },

  brain_neighbours: {
    name: 'brain_neighbours',
    description: 'The notes this note links to and the notes that link to it, to walk the knowledge graph around a note. Each neighbour carries its title and full noteId; links whose target does not exist (or is not visible to you) are listed as dangling names. Complements brain_related, which finds similar notes rather than linked ones. Access is enforced by the server.',
    input_schema: {
      type: 'object',
      properties: {
        noteId: { type: 'string', description: 'The full noteId from a search or read result' }
      },
      required: ['noteId']
    },
    execute: async (input, ctx) => brainNeighbours(input, ctx)
  },

  // QORTEX-VNEXT P5: steer the caller's own brain view (display state only; never reads or changes note content).
  brain_view: {
    name: 'brain_view',
    description: 'Show or steer what the person\'s brain view (the knowledge brain on screen) shows: highlight the notes about a subject, focus one note, show the brain as of a date, set filters/layout/camera, or clear it. Display only, it never changes a note; only notes visible to the person can be highlighted. Use op highlight with query when the user asks to see or show everything about a subject on the brain. Ops: show, highlight {query | noteIds}, focus {noteId}, at {date}, set {mode, layout, lens, filters, timeRange, cameraPreset}, clear.',
    input_schema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['show', 'highlight', 'focus', 'set', 'at', 'clear'], description: 'What to do with the view' },
        query: { type: 'string', description: 'highlight: words to find the notes by (for example a client or project name)' },
        noteIds: { type: 'array', items: { type: 'string' }, description: 'highlight: full noteIds from a search or read result' },
        noteId: { type: 'string', description: 'focus: the full noteId to select' },
        date: { type: 'string', description: 'at: ISO date, the brain as of that day' },
        mode: { type: 'string', enum: ['brain', 'graph', 'list', 'timeline'] },
        layout: { type: 'string', enum: ['anatomy', 'galaxy', 'chronology'] },
        lens: { type: 'string', enum: ['all', 'recent', 'cited', 'stale', 'contradictions'] },
        filters: { type: 'object', description: 'set: {layers, sources, kinds, tags}, each a list of short values' },
        timeRange: { type: 'object', description: 'set: {from, to} ISO dates, or null for all time' },
        cameraPreset: { type: 'string', enum: ['reset', 'fit', 'front', 'top', 'side'] },
        session: { type: 'string', description: 'A named view; omit for the person\'s main view' }
      },
      required: ['op']
    },
    execute: async (input, ctx) => brainView(input, ctx)
  },

  brain_context: {
    name: 'brain_context',
    description: 'A token-budgeted pack of the most relevant cited passages from the knowledge brain on a topic, for priming work on a subject before answering or starting a task. Each passage carries its title and full noteId. Prefer recall for specific questions. Says plainly when nothing relevant was found. Access is enforced by the server.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The topic or task to gather context for' },
        tokenBudget: { type: 'number', description: 'Approximate token budget for the pack (default 1200, min 200, max 4000)' },
        since: { type: 'string', description: 'ONLY when the user gives a time window. ISO date or datetime (2026-10-05 or 2026-10-05T09:00:00Z); notes dated on or after it. Omit otherwise.' },
        until: { type: 'string', description: 'ONLY when the user gives a time window. ISO date or datetime; notes dated on or before it (a date alone means the whole day). Omit otherwise.' }
      },
      required: ['query']
    },
    execute: async (input, ctx) => brainContext(input, ctx)
  },

  brain_check: {
    name: 'brain_check',
    description: 'Check whether the knowledge brain supports, contradicts or says nothing about a claim before stating it as fact (for example "we decided X" or "the price is Y"). Returns a verdict of supported (a model checked the meaning), overlap (the source shares the claim\'s words; not checked for meaning), contradicted or unknown with the sources. Read the cited note before relying on it. Read-only. Access is enforced by the server.',
    input_schema: {
      type: 'object',
      properties: {
        claim: { type: 'string', description: 'The single statement to check, at most 500 characters' }
      },
      required: ['claim']
    },
    execute: async (input, ctx) => brainCheck(input, ctx)
  },

  // ONE-BRAIN CX6: explain a ranking, or why a note is missing.
  brain_why: {
    name: 'brain_why',
    description: 'Two modes, both read-only. (1) Provenance: pass {target} as a commit sha (7-40 hex) or a file path to find the commits, dev sessions and decisions/notes behind a code change (every hit is verified to contain the sha or path; unverified rationale is labelled possibly related). (2) Ranking: pass {query, noteId} to explain why a note ranked where it did for a query, or why it is missing: keyword rank, vector rank and cosine, fused score, reranker position, or the stage where it dropped out. Use for "why does this code look like this" or "why did this note not show up". Access is enforced by the server, it only explains notes you can already see.',
    input_schema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Provenance mode: a commit sha (7-40 hex) or a file path' },
        query: { type: 'string', description: 'Ranking mode: the search query to explain' },
        noteId: { type: 'string', description: 'Ranking mode: the full noteId of the note to explain (from a search or read result)' }
      },
      required: []
    },
    execute: async (input, ctx) => brainWhy(input, ctx)
  },

  // QORTEX-VNEXT P3: who first said an idea, a person or the AI (GET /brain/first, same read as `quox brain first`).
  brain_first: {
    name: 'brain_first',
    description: 'Who first said, came up with, suggested or proposed an idea, when, and whether a person or the AI said it. Use for "when did someone first come up with X", "who suggested X first", "was it me or the AI that first said X". Answers from dated passages a person said, earliest first, with the note it came from. If it abstains (the matching passages have no known speaker), tell the user who said it first cannot be told and why; never guess. Not brain_history, which only lists edits to NotesQ notes. Read-only. Access is enforced by the server.',
    input_schema: {
      type: 'object',
      properties: {
        idea: { type: 'string', description: 'The idea to look for, in a few words (for example: loyalty stamp card for repeat bookings)' },
        by: { type: 'string', enum: ['me', 'anyone'], description: 'me: only the user\'s own private notes; anyone (default): every note the user can see' }
      },
      required: ['idea']
    },
    execute: async (input, ctx) => brainFirst(input, ctx)
  },

  brain_history: {
    name: 'brain_history',
    description: 'Show a knowledge-brain note\'s revision history (rev, action, author kind, time, content hash), or with rev the full text of that revision. Use when the user asks what a note used to say, or before restoring an earlier version. Only NotesQ notes (written by the user or saved by you) keep revisions; imported source notes have none.',
    input_schema: {
      type: 'object',
      properties: {
        noteId: { type: 'string', description: 'The full noteId from a search or read result' },
        rev: { type: 'number', description: 'Optional revision number: return that revision\'s text instead of the list' }
      },
      required: ['noteId']
    },
    execute: async (input, ctx) => brainHistory(input, ctx)
  },

  brain_restore: {
    name: 'brain_restore',
    gatedInExecute: true,
    description: 'Restore one of the user\'s own private notes, or a team note in the user\'s own org, to an earlier revision, when they ask to undo an edit. On a team note you did not author this files an approval card (pending:true) instead of writing. Find the revision with brain_history first. You MUST read the note with quoxbrain_read and pass its current \'revision\' as expectedHash; a stale value is a conflict and nothing is restored (re-read and redo). A deleted note can be restored too: it cannot be read, so pass the hash of its newest (delete) revision from brain_history as expectedHash. The restore is itself recorded as a revision.',
    input_schema: {
      type: 'object',
      properties: {
        noteId: { type: 'string', description: 'The full noteId' },
        rev: { type: 'number', description: 'The revision number to restore, from brain_history' },
        expectedHash: { type: 'string', description: 'REQUIRED. The current "revision" value quoxbrain_read returned for this note' }
      },
      required: ['noteId', 'rev', 'expectedHash']
    },
    execute: async (input, ctx) => brainRestore(input, ctx)
  },

  // ONE-BRAIN Phase A2 (QuoxPlan #493) — unified recall. The three surfaces
  // above (memory_search, quoxbrain_search, execution_intelligence
  // search_wisdom) overlap with no arbiter: the same insight can come back
  // from more than one with nothing marking them as the same thing. `recall`
  // runs all three concurrently and dedups by canonical identity (an A1
  // brain hit stamped originStore/originId IS the memory/wisdom row it was
  // copied from) — one deduped, provenance-tagged, freshness-preferred
  // result per insight, never three unlabelled copies. See lib/recallSearch.js
  // (wiring) and lib/recallMerge.js (the dedup/merge core, unit-tested
  // directly).
  recall: {
    name: 'recall',
    description: 'Unified recall across memory, the knowledge brain and execution wisdom — search all three at once and get back ONE deduped, provenance-tagged answer per insight instead of three overlapping tool calls. Prefer this over calling memory_search/quoxbrain_search/execution_intelligence(search_wisdom) separately when the query is not obviously scoped to just one of them. Each result carries `canonical` (which store actually owns this insight), `surfaces` (every surface it was found in) and `also_indexed_in` (surfaces beyond the canonical one) so you can cite provenance honestly.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural language question to recall across memory, the knowledge brain and execution wisdom.' },
        limit: { type: 'number', description: 'Max deduped results to return (default: 8, max: 30).' },
        since: { type: 'string', description: 'ONLY when the user gives a time window. ISO date or datetime; knowledge-brain notes dated on or after it (memory and wisdom are not date-filtered). Omit otherwise.' },
        until: { type: 'string', description: 'ONLY when the user gives a time window. ISO date or datetime; knowledge-brain notes dated on or before it (a date alone means the whole day). Omit otherwise.' }
      },
      required: ['query']
    },
    execute: async (input, ctx) => {
      return await recallSearch(input, {
        agentId: ctx?.agentId || 'quox',
        userId: ctx?.userId,
        orgId: ctx?.orgId,
        token: ctx?.token || null,
        // Citation tracing keys (lib/brainCitationTrace.js key chain).
        corr: ctx?.corr,
        conversationId: ctx?.conversationId,
        session_id: ctx?.session_id
      });
    }
  },

  // ==========================================================================
  // REGULA — settings & configuration warden (AGENT-OVERHAUL wave 1 + wave 2,
  // QuoxPlan note #2321). REGULA's 21 registry-declared tools
  // (src/config/agentRegistry.js) previously had zero TOOL_DEFS entries — V1
  // was conversational only. Wave 1 wired 4 read-only tools to the org-scoped
  // settings/flags API and the platform capabilities registry shipped Phase
  // 24/25 (commits a946a452 "every behaviour flag visible" and b5d2fb89
  // "settings beat env, org-scoped and audited"). Wave 2 wired 6 more
  // write/reuse tools (settings_set, backup_status, backup_run, license_status,
  // vault_list, vault_test) to real backends named in their own former stub
  // messages — see each tool's execute for the endpoint it calls. That leaves
  // 10 real tools total; the remaining 11 write/manage tools still have no
  // backing implementation and return an honest 501 rather than silent
  // absence — same pattern as mikrotikExecutor.js's UNSUPPORTED_TOOLS.
  // ==========================================================================

  settings_list: {
    name: 'settings_list',
    description: "List every org-settable behaviour flag with its current effective value, default, and whether an org override or the environment default is in effect. Backs 'walk me through my current settings'.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (_input, ctx) => {
      if (!ctx?.token && !ctx?.orgId) {
        return { success: false, error: 'org_context_required', message: 'settings_list needs an org context (a user session, or the delegating turn\'s org) to resolve org-scoped overrides.' };
      }
      try {
        const resp = await fetchOrgFlags(ctx);
        const data = await resp.json().catch(() => null);
        if (!resp.ok) {
          return { success: false, error: data?.error || `HTTP ${resp.status}`, status: resp.status };
        }
        return { success: true, flags: data?.flags || [] };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  },

  settings_get: {
    name: 'settings_get',
    description: 'Get one org-settable behaviour flag by key: its current effective value, default, and whether it is set by an org override or the environment.',
    input_schema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: "Flag key, e.g. 'AGH_CHAIN_ENABLED'" }
      },
      required: ['key']
    },
    execute: async (input, ctx) => {
      if (!ctx?.token && !ctx?.orgId) {
        return { success: false, error: 'org_context_required', message: 'settings_get needs an org context (a user session, or the delegating turn\'s org) to resolve org-scoped overrides.' };
      }
      try {
        const resp = await fetchOrgFlags(ctx);
        const data = await resp.json().catch(() => null);
        if (!resp.ok) {
          return { success: false, error: data?.error || `HTTP ${resp.status}`, status: resp.status };
        }
        const flag = (data?.flags || []).find((f) => f.key === input.key);
        if (!flag) {
          return { success: false, error: 'not_found', message: `No settable flag named '${input.key}'.` };
        }
        return { success: true, flag };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  },

  settings_explain: {
    name: 'settings_explain',
    description: 'Explain what a behaviour flag does in plain English: description, which service reads it, its default, and whether changing it needs a restart. Works for both user-settable and operator-only flags (broader coverage than settings_get).',
    input_schema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: "Flag key, e.g. 'QM_LTM_ENABLED'" }
      },
      required: ['key']
    },
    execute: async (input, ctx) => {
      try {
        const r = await fetchOrgCapabilities('', ctx);
        if (!r.ok) {
          return { success: false, error: r.data?.error || `HTTP ${r.resp.status}`, status: r.resp.status };
        }
        const capability = r.capabilities.find((c) => c.key === input.key);
        if (!capability) {
          return { success: false, error: 'not_found', message: `No known behaviour flag named '${input.key}'.` };
        }
        return {
          success: true,
          capability,
          org_overrides_resolved: r.orgResolved,
          ...(r.orgResolved ? {} : { note: UNRESOLVED_CAPABILITY_NOTE }),
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  },

  settings_search: {
    name: 'settings_search',
    description: 'Search behaviour flags by keyword against their key, name, and description. Use for "what settings affect X". Covers both user-settable and operator-only flags. This is not for one named setting\'s current value: use settings_get for that.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Free-text search term' },
        classification: { type: 'string', description: "Optional filter: 'user' or 'operator'" }
      },
      required: ['query']
    },
    execute: async (input, ctx) => {
      try {
        const params = new URLSearchParams();
        if (input.classification) params.set('classification', input.classification);
        const qs = params.toString() ? `?${params.toString()}` : '';
        const r = await fetchOrgCapabilities(qs, ctx);
        if (!r.ok) {
          return { success: false, error: r.data?.error || `HTTP ${r.resp.status}`, status: r.resp.status };
        }
        const needle = String(input.query || '').toLowerCase();
        const matches = r.capabilities.filter((c) =>
          c.key.toLowerCase().includes(needle) ||
          (c.name || '').toLowerCase().includes(needle) ||
          (c.description || '').toLowerCase().includes(needle)
        );
        return {
          success: true,
          count: matches.length,
          capabilities: matches,
          org_overrides_resolved: r.orgResolved,
          ...(r.orgResolved ? {} : { note: UNRESOLVED_CAPABILITY_NOTE }),
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  },

  // -- 6 newly-wired real tools (settings_set, vault_list, vault_test,
  // backup_status, backup_run, license_status) followed by 11 honest stubs:
  // declared in agentRegistry.js's REGULA tool list but no write/manage
  // backend exists yet. Each stub returns a structured 501 naming the gap
  // instead of fabricating a result or being silently absent
  // (mikrotikExecutor.js UNSUPPORTED_TOOLS pattern).

  settings_set: {
    name: 'settings_set',
    description: 'Set one org-settable behaviour flag to a new value (true/false). Admin-only — the collector enforces the role check server-side and audits the change.',
    input_schema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Flag key to change' },
        value: { type: 'string', description: "New value ('true' or 'false' for boolean flags)" }
      },
      required: ['key', 'value']
    },
    execute: async (input, ctx) => {
      if (!ctx?.token) {
        return { success: false, error: 'org_context_required', message: 'settings_set needs an authenticated user session (org context) to apply an org-scoped override.' };
      }
      try {
        const port = process.env.COLLECTOR_PORT || process.env.PORT || 9848;
        const resp = await fetch(`http://127.0.0.1:${port}/api/v1/platform/settings/flags/${encodeURIComponent(input.key)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.token}` },
          body: JSON.stringify({ value: input.value })
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok) {
          return { success: false, error: data?.error || `HTTP ${resp.status}`, status: resp.status };
        }
        return { success: true, flag: data?.effective, old_value: data?.old_value, new_value: data?.new_value };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  },

  settings_recommend: {
    name: 'settings_recommend',
    description: 'NOT IMPLEMENTED. Would recommend non-destructive settings changes based on org profile and history.',
    input_schema: { type: 'object', properties: { context: { type: 'string', description: 'Optional context for the recommendation, e.g. "small team"' } }, required: [] },
    execute: async () => regulaNotImplemented('settings_recommend is not implemented. No recommendation engine exists over the platform settings registry yet.')
  },

  settings_export: {
    name: 'settings_export',
    description: 'NOT IMPLEMENTED. Would export the org\'s full settings state as a portable document.',
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async () => regulaNotImplemented('settings_export is not implemented. No export format or endpoint exists for the platform settings registry yet.')
  },

  settings_import: {
    name: 'settings_import',
    description: 'NOT IMPLEMENTED. Would import a previously exported settings document.',
    input_schema: { type: 'object', properties: { data: { type: 'string', description: 'Exported settings document' } }, required: [] },
    execute: async () => regulaNotImplemented('settings_import is not implemented. No import path exists for the platform settings registry yet.')
  },

  plugin_list: {
    name: 'plugin_list',
    description: 'NOT IMPLEMENTED. Would list installed plugins and their enabled/disabled state.',
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async () => regulaNotImplemented('plugin_list is not implemented. No collector API exposes plugin install/enable state to agents yet; the plugin registry (src/config/plugins/index.js) is a frontend-only source today.')
  },

  plugin_enable: {
    name: 'plugin_enable',
    description: 'NOT IMPLEMENTED. Would enable a plugin for the org.',
    input_schema: { type: 'object', properties: { plugin_id: { type: 'string', description: 'Plugin id to enable' } }, required: ['plugin_id'] },
    execute: async () => regulaNotImplemented('plugin_enable is not implemented. No collector API exposes plugin enable/disable to agents yet.')
  },

  plugin_disable: {
    name: 'plugin_disable',
    description: 'NOT IMPLEMENTED. Would disable a plugin for the org.',
    input_schema: { type: 'object', properties: { plugin_id: { type: 'string', description: 'Plugin id to disable' } }, required: ['plugin_id'] },
    execute: async () => regulaNotImplemented('plugin_disable is not implemented. No collector API exposes plugin enable/disable to agents yet.')
  },

  vault_list: {
    name: 'vault_list',
    description: 'List configured integrations (vault credentials) for the org: integration type, label, and whether each is the default for its type. Never returns credential values.',
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => {
      if (!ctx?.token || !ctx?.orgId) {
        return { success: false, error: 'org_context_required', message: 'vault_list needs an authenticated user session with organization context.' };
      }
      try {
        const resp = await fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(ctx.orgId)}/integrations`, {
          headers: { Authorization: `Bearer ${ctx.token}` },
          signal: AbortSignal.timeout(10000),
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok) {
          return { success: false, error: data?.error || `HTTP ${resp.status}`, status: resp.status };
        }
        const integrations = (data?.credentials || []).map((c) => ({
          id: c.id,
          integration_type: c.integration_type,
          label: c.label,
          is_default: !!c.is_default,
          // `quox integration get` shows use_count; the auth list row already carries it.
          ...(Number.isInteger(c.use_count) ? { use_count: c.use_count } : {}),
        }));
        return { success: true, count: integrations.length, integrations };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  },

  vault_test: {
    name: 'vault_test',
    description: 'Test-connect a stored vault credential by id and report healthy/unhealthy. Never reveals or echoes the credential value.',
    input_schema: { type: 'object', properties: { credential_id: { type: 'string', description: 'Vault credential id to test' } }, required: ['credential_id'] },
    execute: async (input, ctx) => {
      if (!ctx?.token || !ctx?.orgId) {
        return { success: false, error: 'org_context_required', message: 'vault_test needs an authenticated user session with organization context.' };
      }
      try {
        const resp = await fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(ctx.orgId)}/integrations/${encodeURIComponent(input.credential_id)}/test`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${ctx.token}` },
          signal: AbortSignal.timeout(15000),
        });
        const data = await resp.json().catch(() => null);
        if (resp.status === 422) {
          return { success: true, healthy: false, message: data?.message || 'Connection test failed' };
        }
        if (!resp.ok) {
          return { success: false, error: data?.error || `HTTP ${resp.status}`, status: resp.status };
        }
        return { success: true, healthy: true, message: data?.message || 'Connection successful' };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  },

  // VAULT-INTEG P7 (QuoxPlan project_quoxseo_build tools slice — read-only
  // credential-connection guidance). vault_list/vault_test let an agent USE
  // a credential it's handed; they gave no way to HELP a user connect a NEW
  // one. vault_types/vault_connect_guide close that gap by composing the
  // existing integration type catalogue (services/auth/config/
  // integrationTypeRegistry.js, served at GET /orgs/:orgId/integrations/types)
  // into agent-facing answers. Both are pure reads over public field metadata
  // (never a stored credential's value) — no HITL gate, by design: DESIGN
  // DECISION — credential CREATION stays human-only. These tools tell a user
  // what fields a type needs and where/how to add it; only a human ever
  // pastes the actual secret, in the dashboard's Add Credential form or their
  // own terminal. Nothing here writes a credential or sees one.
  vault_types: {
    name: 'vault_types',
    description: "List available integration types (the catalogue vault credentials are created from), optionally filtered by a search string and/or category. Returns each type's id, name, category, description, whether it runs a live connection test on save, and the field names/labels a user must supply — never a default or example value that could be mistaken for a real credential. This is not a how-to for connecting one integration: for what to provide and the steps, use vault_connect_guide.",
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: "Free-text search against the type's id, name, and description, e.g. 'slack' or 'database'" },
        category: { type: 'string', description: "Optional exact category filter, e.g. 'ai', 'productivity', 'analytics'" }
      },
      required: []
    },
    execute: async (input, ctx) => {
      if (!ctx?.token || !ctx?.orgId) {
        return { success: false, error: 'org_context_required', message: 'vault_types needs an authenticated user session with organization context.' };
      }
      try {
        const { resp, data } = await _fetchIntegrationTypes(ctx);
        if (!resp.ok) {
          return { success: false, error: data?.error || `HTTP ${resp.status}`, status: resp.status };
        }
        const needle = String(input?.query || '').trim().toLowerCase();
        const category = input?.category ? String(input.category).trim().toLowerCase() : null;
        const matches = (data?.types || []).filter((t) => {
          if (category && String(t.category || '').toLowerCase() !== category) return false;
          if (!needle) return true;
          return (
            String(t.id || '').toLowerCase().includes(needle) ||
            String(t.name || '').toLowerCase().includes(needle) ||
            String(t.description || '').toLowerCase().includes(needle)
          );
        });
        const types = matches.map((t) => ({
          id: t.id,
          name: t.name,
          category: t.category || null,
          description: t.description,
          has_live_test: !!t.has_live_test,
          fields: (t.fields || []).map(_safeVaultField),
        }));
        return { success: true, count: types.length, types };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  },

  vault_connect_guide: {
    name: 'vault_connect_guide',
    description: "Given an integration type id (from vault_types), return a step-by-step guide for connecting it: the fields required, where in the dashboard to add it, the matching 'quox vault create' CLI shape with placeholders (never real values), and whether saving it will trigger a live connection test. Read-only composition of type metadata — never creates or sees a credential; credential creation is deliberately human-only, this tool only guides.",
    input_schema: {
      type: 'object',
      properties: {
        type_id: { type: 'string', description: "Integration type id, e.g. 'openai', 'slack', 'postgres' (use vault_types to find the right id)" }
      },
      required: ['type_id']
    },
    execute: async (input, ctx) => {
      if (!ctx?.token || !ctx?.orgId) {
        return { success: false, error: 'org_context_required', message: 'vault_connect_guide needs an authenticated user session with organization context.' };
      }
      try {
        const { resp, data } = await _fetchIntegrationTypes(ctx);
        if (!resp.ok) {
          return { success: false, error: data?.error || `HTTP ${resp.status}`, status: resp.status };
        }
        const wanted = String(input?.type_id || '').trim().toLowerCase();
        const type = (data?.types || []).find((t) => String(t.id || '').toLowerCase() === wanted);
        if (!type) {
          return { success: false, error: 'not_found', message: `No integration type named '${input?.type_id}'. Call vault_types to list valid ids.` };
        }
        const fields = (type.fields || []).map(_safeVaultField);
        const credentialsShape = {};
        for (const f of fields) credentialsShape[f.key] = `<${String(f.key || 'VALUE').toUpperCase()}>`;
        const credentialsJson = JSON.stringify(credentialsShape);
        return {
          success: true,
          type_id: type.id,
          type_name: type.name,
          fields,
          dashboard_path: '/vault/credentials',
          dashboard_guidance: `In the dashboard: QuoxVault → Credentials (/vault/credentials), or Settings → Integrations Vault. Use "Add credential", pick '${type.name}' as the type, and paste the real values there — never in chat.`,
          cli_shape: {
            // Placeholders only, same pattern as onboard.js's own vault-create
            // example — argv-safe secrets go via --credentials-stdin, never
            // literal on the command line.
            stdin: `printf '%s' '${credentialsJson}' | quox vault create --type ${type.id} --label "<LABEL>" --credentials-stdin`,
            file: `quox vault create --type ${type.id} --label "<LABEL>" --credentials-file <path-to-json-file>`,
            note: 'Placeholders only (<...>) — the caller fills in real values themselves; this tool never generates or sees one.'
          },
          will_run_live_test_on_save: !!type.has_live_test,
          docs: type.docs || null,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  },

  backup_status: {
    name: 'backup_status',
    description: 'Get backup health summary for the org: total backups, success/failure counts, last backup time, active schedules, and component coverage. Reuses KEEPER\'s real backup-status call (keeperInternalBackupStatus) against the auth service — no separate client.',
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => {
      return await keeperInternalBackupStatus(ctx?.orgId);
    }
  },

  backup_run: {
    name: 'backup_run',
    // QUOXTRUST C2/WP2: reaches outside the box — durable intent gated at the choke.
    externalEffect: true,
    // QUOXTRUST MF-2: gated INSIDE execute (withApprovalGate), same shape as
    // ssh_exec — the choke must not stamp dispatched before the gate decides.
    gatedInExecute: true,
    description: 'Trigger an ad-hoc backup run for the org. Supports full backup (all components) or selective backup. Reuses KEEPER\'s real backup-create call (keeperAuthFetch) against the auth service — no separate client.',
    input_schema: {
      type: 'object',
      properties: {
        backup_type: { type: 'string', enum: ['full', 'selective'], description: 'Full system or selective backup (default: full)' },
        name: { type: 'string', description: 'Backup name/label (optional)' },
        description: { type: 'string', description: 'Backup description (optional)' },
        components: { type: 'array', items: { type: 'string' }, description: 'Component IDs to backup (only for selective type)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      if (!ctx?.orgId) {
        return { success: false, error: 'org_context_required', message: 'backup_run needs an organization context — refusing to create a backup against a default/wildcard org.' };
      }
      // QUOXTRUST MF-2: backup_run is in AGENT_ALWAYS_PROPOSE_TOOLS, so this
      // gate holds unconditionally — no org GOV-4 policy required (the live
      // store has zero require_approval policies, which was exactly the gap).
      const _gateInput = {
        backup_type: input.backup_type || 'full',
        name: input.name,
        description: input.description,
        components: input.components,
        ...(input._approvalId ? { _approvalId: input._approvalId } : {}),
        ...(input._resumeToken ? { _resumeToken: input._resumeToken } : {}),
      };
      return await withApprovalGate('backup_run', _gateInput, async () => {
        // Use the internal, service-key, CSRF-exempt trigger route — the org
        // route (POST /orgs/:orgId/backups) enforces CSRF, which a service-key
        // caller can't satisfy (proven live 2026-08-08: 403 "Missing CSRF token
        // header"). Same underlying runBackupProcess creation path.
        return await keeperAuthFetch(`/internal/backups/trigger`, 'POST', {
          org_id: ctx.orgId,
          backup_type: input.backup_type || 'full',
          name: input.name,
          description: input.description,
          components: input.components,
        });
      }, ctx);
    }
  },

  license_status: {
    name: 'license_status',
    description: 'Report the instance license (tier, seats, expiry), the licence plan name(s) (licenses[].plans) and how many plugins the licence governs (governed_count), per-plugin license status, and per-plugin seat bands (plugin_seats: seats used / allowed, e.g. QuoxSignal). plugin_seats lists only seat-banded plugins, so its size is not the governed count.',
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => {
      if (!ctx?.token) {
        return { success: false, error: 'org_context_required', message: 'license_status needs an authenticated user session to read instance licensing state.' };
      }
      try {
        const headers = { Authorization: `Bearer ${ctx.token}` };
        const [licResp, pluginResp, entResp] = await Promise.all([
          fetch(`${AUTH_BASE_URL}/setup/licensing`, { headers, signal: AbortSignal.timeout(10000) }),
          fetch(`${AUTH_BASE_URL}/setup/plugin-licenses`, { headers, signal: AbortSignal.timeout(10000) }),
          // Per-plugin seat bands, the same source `quox plugin licence` reads.
          fetch(`${AUTH_BASE_URL}/setup/licensing/entitlements`, { headers, signal: AbortSignal.timeout(10000) }).catch(() => null),
        ]);
        if (!licResp.ok) {
          const errData = await licResp.json().catch(() => null);
          return { success: false, error: errData?.error || `HTTP ${licResp.status}`, status: licResp.status };
        }
        const licData = await licResp.json().catch(() => null);
        const pluginData = pluginResp.ok ? await pluginResp.json().catch(() => ({ licenses: {} })) : { licenses: {} };
        const entData = entResp && entResp.ok ? await entResp.json().catch(() => null) : null;
        // Seats used / allowed per banded plugin; other orgs' ids (assigned_orgs) are not handed to the model.
        const plugin_seats = {};
        for (const [pid, b] of Object.entries(entData?.org_bands || {})) {
          plugin_seats[pid] = {
            seats_used: typeof b?.assigned_count === 'number' ? b.assigned_count : null,
            seats_allowed: typeof b?.allowance === 'number' ? b.allowance : null,
            org_licensed: b?.org_licensed ?? null,
          };
        }
        // Z2H-7B5: the plan name(s) and the governed-plugin count, from the same entitlements read the CLI's
        // `quox licence status` uses. Without them a turn that trusted this tool answered with the tier code and
        // the banded-plugin count (43) instead of the plan and the governed count (71). Added only when present.
        const out = { success: true, licensing: licData?.licensing ?? null, plugin_licenses: pluginData?.licenses ?? {}, plugin_seats };
        if (Array.isArray(entData?.licenses)) {
          out.licenses = entData.licenses.map((l) => ({
            license_id: l.license_id,
            plans: Array.isArray(l.plans) ? l.plans : [],
            licence_expires_at: l.expires_at,
            lease_expires_at: l.lease_expires_at,
          }));
        }
        if (Array.isArray(entData?.governed)) out.governed_count = entData.governed.length;
        return out;
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  },

  appearance_get: {
    name: 'appearance_get',
    description: 'NOT IMPLEMENTED. Would return the org\'s current appearance/theme settings.',
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async () => regulaNotImplemented('appearance_get is not implemented as an agent tool. Appearance is a frontend-local (Settings > Appearance) surface today.')
  },

  appearance_set: {
    name: 'appearance_set',
    description: 'NOT IMPLEMENTED. Would change an org appearance/theme setting.',
    input_schema: { type: 'object', properties: { key: { type: 'string' }, value: { type: 'string' } }, required: ['key', 'value'] },
    execute: async () => regulaNotImplemented('appearance_set is not implemented as an agent tool.')
  },

  service_check: {
    name: 'service_check',
    description: 'NOT IMPLEMENTED (for REGULA). Would check health of a named platform service.',
    input_schema: { type: 'object', properties: { service_id: { type: 'string', description: 'Service id to check, e.g. "collector"' } }, required: [] },
    execute: async () => regulaNotImplemented('service_check is not implemented for REGULA. fleet_status/docker_status cover host/container health; no per-platform-service check tool is wired for REGULA yet.')
  },

  notification_subscribe: {
    name: 'notification_subscribe',
    description: 'NOT IMPLEMENTED. Would subscribe a channel/target to a notification category.',
    input_schema: { type: 'object', properties: { channel: { type: 'string' }, target: { type: 'string' } }, required: ['channel', 'target'] },
    execute: async () => regulaNotImplemented('notification_subscribe is not implemented as an agent tool. send_notification exists for one-off sends; there is no subscription-management backend yet.')
  },

  notification_unsubscribe: {
    name: 'notification_unsubscribe',
    description: 'NOT IMPLEMENTED. Would unsubscribe a channel/target from a notification category.',
    input_schema: { type: 'object', properties: { channel: { type: 'string' }, target: { type: 'string' } }, required: ['channel', 'target'] },
    execute: async () => regulaNotImplemented('notification_unsubscribe is not implemented as an agent tool.')
  },

  // ==========================================================================
  // QuoxSEO (SEER) — read-only tools over the witnessed URL warehouse.
  // Same proxy target as the collector's own /api/v1/quoxseo/* route
  // (server.js), reached directly here rather than through that proxy since
  // these are server-to-server calls, not browser calls. Org scoping is the
  // X-Quoxseo-Org header, not a service key: the quoxseo API gates on the
  // org header alone, same as the collector proxy forwards it.
  // ==========================================================================

  quoxseo_summary: {
    name: 'quoxseo_summary',
    description: "Latest crawl summary for the org's site: URL count, ok/error, GSC coverage, orphans, noindex, missing canonical/meta, totals. This is not for quick wins (use quoxseo_opportunities) or clicks gained or lost over time (use quoxseo_trends).",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => {
      try {
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context' };
        const base = process.env.QUOXSEO_URL || 'http://quoxseo:3110';
        const res = await fetch(`${base}/api/v1/summary`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Quoxseo-Org': orgId }
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `QuoxSEO returned ${res.status}: ${text}` };
        let data;
        try { data = JSON.parse(text); } catch { data = {}; }
        return { success: true, ...data };
      } catch (err) {
        return { success: false, error: `Failed to fetch QuoxSEO summary: ${err.message}` };
      }
    }
  },

  quoxseo_urls: {
    name: 'quoxseo_urls',
    description: "Query the URL warehouse for the latest crawl.",
    input_schema: {
      type: 'object',
      properties: {
        filter: { type: 'string', enum: ['orphans', 'noindex', 'errors', 'no-gsc', 'discovered'], description: 'Optional URL filter' },
        q: { type: 'string', description: 'Optional search query (path or title)' },
        sort: { type: 'string', enum: ['impressions'], description: 'Optional sort order' },
        limit: { type: 'number', description: 'Max results (default 50, capped at 200)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context' };
        const base = process.env.QUOXSEO_URL || 'http://quoxseo:3110';
        const params = new URLSearchParams();
        if (input?.filter) params.set('filter', input.filter);
        if (input?.q) params.set('q', input.q);
        if (input?.sort) params.set('sort', input.sort);
        const limit = Math.min(Number(input?.limit) || 50, 200);
        params.set('limit', String(limit));
        const res = await fetch(`${base}/api/v1/urls?${params.toString()}`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Quoxseo-Org': orgId }
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `QuoxSEO returned ${res.status}: ${text}` };
        let data;
        try { data = JSON.parse(text); } catch { data = {}; }
        return { success: true, ...data };
      } catch (err) {
        return { success: false, error: `Failed to query QuoxSEO URL warehouse: ${err.message}` };
      }
    }
  },

  quoxseo_changes: {
    name: 'quoxseo_changes',
    description: 'The witnessed change log: signed diffs between consecutive crawls (noindex transitions, canonical/title changes, added/removed URLs). Pass type to get only one kind: type "url_added" answers "which URLs were added", "url_removed" which were removed, "field_changed" title/canonical/noindex edits. count_by_type always gives the totals of every kind.',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max results (default 50)' },
        crawl_id: { type: 'string', description: 'Restrict to changes for a specific crawl id' },
        type: { type: 'string', enum: QUOXSEO_CHANGE_TYPES, description: 'Only changes of this kind: url_added, url_removed or field_changed' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context' };
        const type = input?.type;
        if (type !== undefined && type !== null && type !== '' && !QUOXSEO_CHANGE_TYPES.includes(type)) {
          return { success: false, error: `Unknown change type "${type}". Use one of: ${QUOXSEO_CHANGE_TYPES.join(', ')}.` };
        }
        const base = process.env.QUOXSEO_URL || 'http://quoxseo:3110';
        const params = new URLSearchParams();
        if (input?.crawl_id) {
          params.set('crawl_id', input.crawl_id);
        } else {
          params.set('limit', String(Number(input?.limit) || 50));
        }
        const res = await fetch(`${base}/api/v1/changes?${params.toString()}`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Quoxseo-Org': orgId }
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `QuoxSEO returned ${res.status}: ${text}` };
        let data;
        try { data = JSON.parse(text); } catch { data = {}; }
        // #970: count every kind first, then filter, so "which URLs were added" is answered
        // from a small result instead of the whole log.
        if (Array.isArray(data.changes)) {
          const countByType = {};
          for (const c of data.changes) countByType[c?.type] = (countByType[c?.type] || 0) + 1;
          data.count_by_type = countByType;
          if (type) {
            data.changes = data.changes.filter((c) => c?.type === type);
            data.filter = { type };
          }
        }
        return { success: true, ...data };
      } catch (err) {
        return { success: false, error: `Failed to fetch QuoxSEO change log: ${err.message}` };
      }
    }
  },

  quoxseo_verify: {
    name: 'quoxseo_verify',
    description: "Re-verify the WARD chain, tip signatures and per-crawl root hashes for the org's SEO history. One call is enough: `summary` gives the verdict, the totals, the failing crawl ids per check and the latest crawl.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => {
      try {
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context' };
        // journey-seo-fix-a-ranking-problem 2026-11-04: SEER re-ran this 5 times (filtering for failures), each a
        // full upstream recompute of 16 to 35s, and blew its delegation deadline. Summarise, and memoise per org.
        const hit = _quoxseoVerifyCache.get(orgId);
        if (hit && Date.now() - hit.at < QUOXSEO_VERIFY_TTL_MS) return hit.result;
        const base = process.env.QUOXSEO_URL || 'http://quoxseo:3110';
        const res = await fetch(`${base}/api/v1/verify`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Quoxseo-Org': orgId }
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `QuoxSEO returned ${res.status}: ${text}` };
        let data;
        try { data = JSON.parse(text); } catch { data = {}; }
        const result = { success: true, ...data, summary: summariseQuoxseoVerify(data) };
        _quoxseoVerifyCache.set(orgId, { at: Date.now(), result });
        return result;
      } catch (err) {
        return { success: false, error: `Failed to verify QuoxSEO chain: ${err.message}` };
      }
    }
  },

  quoxseo_opportunities: {
    name: 'quoxseo_opportunities',
    description: "Ranked SEO quick wins for the org's site, computed from the warehouse (no paid data): striking-distance pages (ranking on the edge of page 1), CTR gaps (rank well but under-clicked), orphans with traffic, and thin pages with traffic. Each names the page, the evidence metric, and a concrete action. Use when the user asks what to work on next or where the easy wins are.",
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'Optional filter: striking_distance | ctr_gap | orphan_with_traffic | thin_with_traffic' },
        limit: { type: 'number', description: 'Max opportunities to return (default 20)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context' };
        const base = process.env.QUOXSEO_URL || 'http://quoxseo:3110';
        const qs = new URLSearchParams();
        if (input?.type) qs.set('type', input.type);
        qs.set('limit', String(input?.limit || 20));
        const res = await fetch(`${base}/api/v1/opportunities?${qs}`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Quoxseo-Org': orgId }
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `QuoxSEO returned ${res.status}: ${text}` };
        let data;
        try { data = JSON.parse(text); } catch { data = {}; }
        return { success: true, ...data };
      } catch (err) {
        return { success: false, error: `Failed to fetch QuoxSEO opportunities: ${err.message}` };
      }
    }
  },

  quoxseo_queries: {
    name: 'quoxseo_queries',
    description: "Query-level SEO intelligence for the org's site from Search Console query x page data: keyword cannibalisation (one search query where several of our own pages compete and split authority), keyword opportunities (a query whose best page ranks on the edge of page 1), and a brand vs non-brand demand split. ALSO returns the ranked query ROWS themselves (query, page, impressions, clicks, CTR, average position, plus the GSC period) with view 'rows': sort by impressions | clicks | position-opportunity (high impressions at position 5-20), optional text filter, limit 25 default / 100 max; view 'gaps' lists queries with impressions that no page targets (topic gaps). For 'which queries do we get impressions for but rank badly on' use view 'rows' with sort position-opportunity and a filter. Use when the user asks about keywords, search queries, cannibalisation, or which terms to target.",
    input_schema: {
      type: 'object',
      properties: {
        view: { type: 'string', description: 'Optional: rows | gaps | cannibalisation | keywords | brand (default: aggregates, no rows)' },
        sort: { type: 'string', description: "For view rows: impressions | clicks | position-opportunity" },
        filter: { type: 'string', description: 'For view rows/gaps: only queries containing this text' },
        limit: { type: 'number', description: 'Max rows per view (default 20; rows/gaps default 25, max 100)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context' };
        const base = process.env.QUOXSEO_URL || 'http://quoxseo:3110';
        const qs = new URLSearchParams();
        const rowView = input?.view === 'rows' || input?.view === 'gaps';
        if (input?.view && !rowView) qs.set('view', input.view);
        if (rowView) {
          if (input.view === 'gaps') qs.set('gaps', '1');
          if (input.sort) qs.set('sort', String(input.sort));
          if (input.filter) qs.set('filter', String(input.filter));
          if (input.limit) qs.set('limit', String(input.limit));
        } else {
          qs.set('limit', String(input?.limit || 20));
        }
        const res = await fetch(`${base}${rowView ? '/api/v1/queries/rows' : '/api/v1/queries'}?${qs}`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Quoxseo-Org': orgId }
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `QuoxSEO returned ${res.status}: ${text}` };
        let data;
        try { data = JSON.parse(text); } catch { data = {}; }
        return { success: true, ...data };
      } catch (err) {
        return { success: false, error: `Failed to fetch QuoxSEO query intelligence: ${err.message}` };
      }
    }
  },

  quoxseo_issues: {
    name: 'quoxseo_issues',
    description: "Technical SEO audit for the org's site: every on-page and technical issue in the latest crawl, ranked by severity. Detects error pages, noindex pages that still earn traffic (accidental deindexing), missing canonical/meta description/H1, multiple H1s, thin content, orphans, pages missing from the sitemap, and duplicate titles/meta descriptions. Use when the user asks what is wrong with the site, for a site audit, or about technical SEO health. This is not for quick wins (use quoxseo_opportunities) or clicks gained or lost over time (use quoxseo_trends).",
    input_schema: {
      type: 'object',
      properties: {
        severity: { type: 'string', description: 'Optional filter: high | medium | low' },
        type: { type: 'string', description: 'Optional issue-type filter, e.g. thin_content, missing_canonical, duplicate_title' },
        limit: { type: 'number', description: 'Max issues to return (default 30)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context' };
        const base = process.env.QUOXSEO_URL || 'http://quoxseo:3110';
        const qs = new URLSearchParams();
        if (input?.severity) qs.set('severity', input.severity);
        if (input?.type) qs.set('type', input.type);
        qs.set('limit', String(input?.limit || 30));
        const res = await fetch(`${base}/api/v1/issues?${qs}`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Quoxseo-Org': orgId }
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `QuoxSEO returned ${res.status}: ${text}` };
        let data;
        try { data = JSON.parse(text); } catch { data = {}; }
        return { success: true, ...data };
      } catch (err) {
        return { success: false, error: `Failed to fetch QuoxSEO issues: ${err.message}` };
      }
    }
  },

  quoxseo_trends: {
    name: 'quoxseo_trends',
    description: "Search Console trends for the org's site: winners and losers over time from a period compare (the trailing 28 days vs the 28 days before). Returns per-URL or per-query movers with impressions/clicks/position deltas and a status (winner, loser, new, lost, flat). New pages/queries that just started earning impressions, and pages whose traffic collapsed, are the headline moves. Use when the user asks what is going up or down, what changed in search traffic, what is trending, or whether a recent change helped.",
    input_schema: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: 'url (per-page, default) | query (per-search-term)' },
        limit: { type: 'number', description: 'Max movers to return (default 20)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context' };
        const base = process.env.QUOXSEO_URL || 'http://quoxseo:3110';
        const qs = new URLSearchParams();
        qs.set('scope', input?.scope || 'url');
        qs.set('limit', String(input?.limit || 20));
        const res = await fetch(`${base}/api/v1/trends?${qs}`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Quoxseo-Org': orgId }
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `QuoxSEO returned ${res.status}: ${text}` };
        let data;
        try { data = JSON.parse(text); } catch { data = {}; }
        return { success: true, ...data };
      } catch (err) {
        return { success: false, error: `Failed to fetch QuoxSEO trends: ${err.message}` };
      }
    }
  },

  quoxseo_inspection: {
    name: 'quoxseo_inspection',
    description: "Google URL Inspection results for the org's site: the index-coverage truth from Google itself (not our on-page guess). Returns a coverage summary (how many URLs are indexed vs not indexed, broken down by Google's coverage states like 'Submitted and indexed' or 'Crawled - currently not indexed'), plus CONFLICTS where Google disagrees with the page: a URL that earns impressions but Google reports not indexed, a page we allow but Google blocks, or a page where Google chose a different canonical. Use when the user asks whether pages are indexed, about index coverage, why a page is not ranking/indexed, or about canonical or crawl problems.",
    input_schema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Optional: indexed | not-indexed' },
        limit: { type: 'number', description: 'Max rows (default 30)' }
      },
      required: []
    },
    execute: async (input, ctx) => {
      try {
        const orgId = ctx?.orgId;
        if (!orgId) return { success: false, error: 'No organization context' };
        const base = process.env.QUOXSEO_URL || 'http://quoxseo:3110';
        const qs = new URLSearchParams();
        if (input?.filter) qs.set('filter', input.filter);
        qs.set('limit', String(input?.limit || 30));
        const res = await fetch(`${base}/api/v1/inspection?${qs}`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Quoxseo-Org': orgId }
        });
        const text = await res.text();
        if (!res.ok) return { success: false, error: `QuoxSEO returned ${res.status}: ${text}` };
        let data;
        try { data = JSON.parse(text); } catch { data = {}; }
        return { success: true, ...data };
      } catch (err) {
        return { success: false, error: `Failed to fetch QuoxSEO inspection: ${err.message}` };
      }
    }
  }
};

// VULCAN FND_01M6MD7ZXY1C1GA1QFDN5MVHWM: the one choke for Browser-Q org scope. Every browser_* tool's
// execute runs with the verified caller org (ctx.orgId) in scope, so screencapExecute namespaces the
// ScreenCap session to that org on every path that reaches the tool (executeTool, direct callers, tests),
// and no single call site can forget to pass it.
for (const [name, def] of Object.entries(TOOL_DEFS)) {
  if (name.startsWith('browser_') && def && typeof def.execute === 'function') def.execute = withBrowserCallerOrg(def.execute);
  // BROWSERQ-P2 D2-4: tools/execute returns receipt_id only for tools carrying this flag (browser_* only).
  if (name.startsWith('browser_') && def) def._returnsReceiptId = true;
}

// HITL-CONTEXT (owner 2026-10-07): every tool that ALWAYS files an approval
// when an agent calls it advertises an optional `_reason`, so the human who
// approves later reads WHY in the agent's own words instead of guessing. The
// leading underscore makes it a control field: stripped before the approval
// fingerprint (approvalGate.stripControlFields), so it never changes what is
// bound. Injected here, once, so the guidance reaches every model on every
// surface (chat, CLI tools, MCP) without per-prompt edits.
const APPROVAL_REASON_PROP = {
  type: 'string',
  description: 'Why you are doing this, in one short sentence the approver can act on hours later (e.g. "Read hyp-01 backup job config to check the dev VM is covered, for gripe #710"). This call is held for human approval; ALWAYS supply it.',
};
(function injectApprovalReason() {
  let gated;
  try { gated = require('./approvalGate').AGENT_ALWAYS_PROPOSE_TOOLS; } catch { gated = null; }
  if (!gated) return;
  for (const name of gated) {
    const def = TOOL_DEFS[name];
    if (!def || !def.input_schema || typeof def.input_schema !== 'object') continue;
    def.input_schema.properties = { ...(def.input_schema.properties || {}), _reason: APPROVAL_REASON_PROP };
    if (typeof def.description === 'string' && !def.description.includes('_reason')) {
      def.description += ' Held for human approval when an agent calls it: always pass `_reason` saying why.';
    }
  }
})();

// ============================================================================
// NL→Cron helper for save_as_workflow (WC-6)
// Lightweight backend version — handles common natural language schedules
// ============================================================================

function parseNLToCron(input) {
  if (!input || typeof input !== 'string') return null;
  const s = input.trim().toLowerCase();

  // Already a cron expression (5 space-separated parts)
  if (/^[\d*\/,-]+\s+[\d*\/,-]+\s+[\d*\/,-]+\s+[\d*\/,-]+\s+[\d*\/,-]+$/.test(s)) {
    return s;
  }

  // Day-of-week map
  const dayMap = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

  // "every <day>" or "every <day> at <time>"
  for (const [day, num] of Object.entries(dayMap)) {
    if (s.includes(day)) {
      const time = extractTime(s);
      return `${time.min} ${time.hour} * * ${num}`;
    }
  }

  // Frequency patterns
  if (/\b(every\s+hour|hourly)\b/.test(s)) return '0 * * * *';
  if (/\b(every\s+day|daily)\b/.test(s)) { const t = extractTime(s); return `${t.min} ${t.hour} * * *`; }
  if (/\b(every\s+weekday|weekdays)\b/.test(s)) { const t = extractTime(s); return `${t.min} ${t.hour} * * 1-5`; }
  if (/\b(every\s+week|weekly)\b/.test(s)) { const t = extractTime(s); return `${t.min} ${t.hour} * * 1`; }
  if (/\b(every\s+month|monthly)\b/.test(s)) { const t = extractTime(s); return `${t.min} ${t.hour} 1 * *`; }

  return null;
}

function extractTime(s) {
  // Match "at 9am", "at 14:30", "at 9:00", "at 3pm"
  const match = s.match(/at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (match) {
    let hour = parseInt(match[1], 10);
    const min = match[2] ? parseInt(match[2], 10) : 0;
    const ampm = match[3]?.toLowerCase();
    if (ampm === 'pm' && hour < 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
    return { hour, min };
  }
  return { hour: 9, min: 0 }; // Default 9:00
}

// ============================================================================
// WB Knowledge-Index Tools (NOVA-CTX P10.1)
// Read-only tools that give workflow-builder agents on-demand access to the
// node schema, agent roster, template library, and plugin list.
// P10.2 will add these to WEAVER's allowlist; P10.3 trims her system prompt.
// ============================================================================

const { NODE_ARCHETYPES_MIRROR, NODE_CATEGORIES_MIRROR } = require('./workflowSchema');
const _wbFs = require('fs');
const _wbPath = require('path');

// Module-level cache for the workflow library index (1.6 MB, lazy-loaded once).
let _wbLibraryCache = null;
function _getWorkflowLibrary() {
  if (_wbLibraryCache) return _wbLibraryCache;
  const candidates = [
    _wbPath.join(__dirname, '../../../src/config/workflow-library-index.json'),
    '/app/workflow-library-index.json',
  ];
  for (const p of candidates) {
    if (_wbFs.existsSync(p)) {
      try {
        _wbLibraryCache = JSON.parse(_wbFs.readFileSync(p, 'utf8'));
        console.log(`[WB] Loaded workflow library index from ${p} (${_wbLibraryCache.totalWorkflows} workflows)`);
        return _wbLibraryCache;
      } catch (err) {
        console.warn(`[WB] Failed to parse workflow library index at ${p}: ${err.message}`);
      }
    }
  }
  console.warn('[WB] Workflow library index not found — wb_search_templates will return empty results.');
  _wbLibraryCache = { workflows: [] };
  return _wbLibraryCache;
}

// Plugin manifests — scanned from src/config/plugins/*.json (excluding index.js)
let _wbPluginCache = null;
function _getPluginManifests() {
  if (_wbPluginCache) return _wbPluginCache;
  const candidates = [
    _wbPath.join(__dirname, '../../../src/config/plugins'),
    '/app/plugins',
  ];
  for (const dir of candidates) {
    if (_wbFs.existsSync(dir)) {
      try {
        const files = _wbFs.readdirSync(dir).filter(f => f.endsWith('.json'));
        _wbPluginCache = files.map(f => {
          try {
            return JSON.parse(_wbFs.readFileSync(_wbPath.join(dir, f), 'utf8'));
          } catch {
            return null;
          }
        }).filter(Boolean);
        console.log(`[WB] Loaded ${_wbPluginCache.length} plugin manifests from ${dir}`);
        return _wbPluginCache;
      } catch (err) {
        console.warn(`[WB] Failed to scan plugins dir ${dir}: ${err.message}`);
      }
    }
  }
  _wbPluginCache = [];
  return _wbPluginCache;
}

TOOL_DEFS.wb_list_node_types = {
  name: 'wb_list_node_types',
  description: 'List all available QuoxFlow node types the workflow builder supports. Returns category + type + label + 1-line description per type. No params. Use this BEFORE picking a node type if you are unsure what is available.',
  input_schema: { type: 'object', properties: {}, required: [] },
  execute: async () => {
    return Object.entries(NODE_ARCHETYPES_MIRROR).map(([type, arch]) => ({
      type,
      category: arch.category,
      label: arch.label,
      description: arch.description,
    }));
  },
};

TOOL_DEFS.wb_get_node_schema = {
  name: 'wb_get_node_schema',
  description: 'Get the canonical config schema for a specific node type. Returns the type, label, category, defaultConfig (field name → default value), and a 1-line description. Use this BEFORE emitting an add_node action so your config matches the schema.',
  input_schema: {
    type: 'object',
    properties: {
      type: { type: 'string', description: 'Node type, e.g. "trigger:schedule"' },
    },
    required: ['type'],
  },
  execute: async ({ type }) => {
    const arch = NODE_ARCHETYPES_MIRROR[type];
    if (!arch) return { error: `Unknown node type: ${type}`, knownTypes: Object.keys(NODE_ARCHETYPES_MIRROR) };
    return { type, label: arch.label, category: arch.category, description: arch.description, defaultConfig: arch.defaultConfig };
  },
};

TOOL_DEFS.wb_list_agents = {
  name: 'wb_list_agents',
  description: 'List specialist agents that can be invoked by an agent:agentic node. Returns id + name + 1-line role per agent (max 120). Use this when the user asks for a workflow that needs a specialist (browser automation, security, deployments) and you need to know who is available.',
  input_schema: { type: 'object', properties: {}, required: [] },
  execute: async () => {
    // Use already-loaded assistant entities (loaded at startup via loadAssistants)
    const { _cache } = require('./entityAssistantLoader');
    const entries = [];
    for (const [id, data] of _cache.entries()) {
      entries.push({
        id,
        name: data.identity?.name || id,
        role: data.identity?.description || data.identity?.tagline || '',
      });
      // 40 dropped real specialists once the roster passed 40 (weaver went missing).
      if (entries.length >= 120) break;
    }
    return entries;
  },
};

TOOL_DEFS.wb_get_agent = {
  name: 'wb_get_agent',
  description: 'Get full details for a specific agent: id, name, role, capabilities, tool count or names if available, when-to-use guidance. Use this BEFORE wiring an agent into an agent:agentic node so you know what the agent can actually do.',
  input_schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Agent id, e.g. "browser-q"' },
    },
    required: ['id'],
  },
  execute: async ({ id }) => {
    const { getAssistant } = require('./entityAssistantLoader');
    const data = getAssistant(id);
    if (!data) return { error: `Unknown agent: ${id}` };
    const tools = AGENT_TOOLS[(id || '').toLowerCase()];
    return {
      id: data.id,
      name: data.identity?.name || data.id,
      tagline: data.identity?.tagline || '',
      description: data.identity?.description || '',
      domains: data.capabilities?.domains || [],
      tools: tools || [],
      hierarchy: {
        role: data.hierarchy?.role,
        level: data.hierarchy?.level,
        collaboratesWith: data.hierarchy?.collaboratesWith || [],
      },
    };
  },
};

TOOL_DEFS.wb_search_templates = {
  name: 'wb_search_templates',
  description: 'Search the workflow template library (1300+ templates) for relevant prior art. Returns top N templates matching the query: id, name, trigger type, key integrations, 1-line description. Use this in the discovery phase when the user describes their goal — there may be a template close to what they want.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Free-text search query, e.g. "daily slack report" or "github webhook"' },
      limit: { type: 'integer', description: 'Max results to return', default: 5 },
    },
    required: ['query'],
  },
  execute: async ({ query, limit = 5 }) => {
    const lib = _getWorkflowLibrary();
    if (!lib.workflows || lib.workflows.length === 0) return [];
    const q = (query || '').toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean);
    const scored = [];
    for (const wf of lib.workflows) {
      const name = (wf.identity?.name || '').toLowerCase();
      const desc = (wf.identity?.description || '').toLowerCase();
      const tags = (wf.identity?.tags || []).join(' ').toLowerCase();
      const integrations = (wf.capabilities?.integrations || []).join(' ').toLowerCase();
      const haystack = `${name} ${desc} ${tags} ${integrations}`;
      let score = 0;
      for (const term of terms) {
        if (name.includes(term)) score += 3;
        else if (haystack.includes(term)) score += 1;
      }
      if (score > 0) scored.push({ score, wf });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map(({ wf }) => ({
      id: wf.id,
      name: wf.identity?.name || wf.id,
      description: wf.identity?.description || '',
      category: wf.identity?.category || '',
      tags: wf.identity?.tags || [],
      trigger: wf.trigger?.type || '',
      integrations: wf.capabilities?.integrations || [],
      nodeCount: wf.nodeCount || 0,
    }));
  },
};

TOOL_DEFS.wb_list_plugins = {
  name: 'wb_list_plugins',
  description: 'List the plugins installed on this dashboard. Each plugin may bundle credentials and dedicated nodes/agents. Returns id + name + 1-line description. Use this when the user mentions an integration (Slack, GitHub, etc.) — you can confirm whether a plugin already provides it before scaffolding raw call nodes.',
  input_schema: { type: 'object', properties: {}, required: [] },
  execute: async () => {
    const manifests = _getPluginManifests();
    return manifests.map(m => ({
      id: m.name || m.id || '',
      name: m.displayName || m.name || '',
      description: m.shortDescription || m.description || '',
    })).filter(p => p.id);
  },
};

// ============================================================================
// WB Emit Tool — structural canvas mutation (bypasses markdown-fence parsing)
// ============================================================================

const { captureCanvasActions } = require('./canvasActionCapture');

TOOL_DEFS.wb_emit = {
  name: 'wb_emit',
  description: "Apply actions to the live workflow-builder canvas. THIS is how you create, connect, configure, or remove nodes. Markdown code blocks DO NOT execute — only this tool mutates the user's canvas. Call this any time you need to change the workflow. Provide the full set of actions for the slice you are committing.",
  input_schema: {
    type: 'object',
    properties: {
      actions: {
        type: 'array',
        description: 'Array of action objects. Each must have a "type" field (add_node, connect, update_node, remove_node, disconnect, set_meta, load_template, clear) and the type-specific fields (e.g. add_node needs id + nodeType + config; connect needs source + target).',
        items: { type: 'object' }
      }
    },
    required: ['actions']
  },
  execute: async ({ actions }, ctx) => {
    // No server-side mutation — the canvas is in the user's browser. We capture
    // the actions in a session-scoped store; the chat dispatcher pulls them out
    // after the LLM finishes and adds them to the response payload.
    if (!Array.isArray(actions)) return { ok: false, error: 'actions must be an array' }
    const sessionId = ctx?.session_id || ctx?.sessionId || 'default'
    captureCanvasActions(sessionId, actions)
    return { ok: true, captured: actions.length, status: 'queued_for_canvas' }
  }
};

// ============================================================================
// TOOLSMITH Slice 3a — Tool Executors
// ============================================================================
// Four tool surfaces for the Toolsmith persona (script-forge).
// validateDraft + analyseDangerous: deterministic, call local lib functions.
// generateSchema + generateDocs: LLM-driven, call /chat/claude internally.

{
  const { validate: toolsmithValidate } = require('./toolsmithValidator.js');
  const { analyse: toolsmithAnalyse } = require('./toolsmithAnalyser.js');

  /**
   * Call the chat LLM with a focused one-shot prompt.
   * Returns the text content of the response.
   */
  async function callChatLLM(systemPrompt, userPrompt) {
    const resp = await localApiFetch('/chat/claude', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: userPrompt,
        system_prompt: systemPrompt,
        selected_agent: 'quox',
        _internal_one_shot: true,
      }),
      signal: AbortSignal.timeout(45000),
    });
    if (!resp.ok) {
      throw new Error(`Chat LLM returned HTTP ${resp.status}`);
    }
    const data = await resp.json();
    return data.result || data.response || '';
  }

  /**
   * Extract the first JSON object/array from an LLM response string.
   * LLMs sometimes wrap JSON in markdown fences — this handles both.
   */
  function extractJson(text) {
    // Try direct parse first
    try { return JSON.parse(text.trim()); } catch { /* fall through */ }

    // Try extracting from markdown code fences
    const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenceMatch) {
      try { return JSON.parse(fenceMatch[1].trim()); } catch { /* fall through */ }
    }

    // Try finding first { ... } block
    const objMatch = text.match(/\{[\s\S]*\}/);
    if (objMatch) {
      try { return JSON.parse(objMatch[0]); } catch { /* fall through */ }
    }

    throw new Error('No valid JSON found in LLM response');
  }

  // ── toolsmith.validateDraft ───────────────────────────────────────────────

  TOOL_DEFS['toolsmith.validateDraft'] = {
    name: 'toolsmith.validateDraft',
    description: 'Validate a Quox Tool Definition artefact set (tool.json, script.py, tests.json, requirements.txt, README.md). Returns validation errors and warnings. Use during Step 2 (Tool Definition) of the build pipeline.',
    input_schema: {
      type: 'object',
      properties: {
        files: {
          type: 'object',
          description: 'Key-value map of filename → file content. Expected keys: tool.json, script.py, tests.json, requirements.txt, README.md',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['files'],
    },
    execute: async (input, ctx) => {
      if (!input.files || typeof input.files !== 'object') {
        return { valid: false, errors: [{ file: 'files', severity: 'error', code: 'MISSING_FILES', message: 'files is required and must be an object' }], warnings: [] };
      }
      const result = toolsmithValidate(input.files);

      // AOCL envelope emission
      if (ctx?.emitEnvelope) {
        await ctx.emitEnvelope({
          intent: 'quox.toolsmith.validate',
          payload: {
            valid: result.valid,
            error_count: result.errors.length,
            warning_count: result.warnings.length,
          },
        });
      }

      return result;
    },
  };

  // ── toolsmith.analyseDangerous ────────────────────────────────────────────

  TOOL_DEFS['toolsmith.analyseDangerous'] = {
    name: 'toolsmith.analyseDangerous',
    description: 'Static analysis of script.py for dangerous patterns (network, filesystem, subprocess, secrets, blocked calls). Returns flags and a suggested permissions block for tool.json. Use during Step 3 (Policy Check) of the build pipeline.',
    input_schema: {
      type: 'object',
      properties: {
        scriptPy: {
          type: 'string',
          description: 'The Python script content to analyse',
        },
      },
      required: ['scriptPy'],
    },
    execute: async (input, ctx) => {
      if (typeof input.scriptPy !== 'string') {
        return { error: 'scriptPy is required and must be a string', flags: [], suggestedPermissions: null };
      }
      const result = toolsmithAnalyse(input.scriptPy);

      // AOCL envelope emission
      if (ctx?.emitEnvelope) {
        await ctx.emitEnvelope({
          intent: 'quox.toolsmith.analyse',
          payload: {
            flag_count: result.flags.length,
            network: result.suggestedPermissions.network,
            filesystem: result.suggestedPermissions.filesystem,
            subprocess: result.suggestedPermissions.subprocess,
            approval_required: result.suggestedPermissions.approval_required,
            secret_count: result.suggestedPermissions.secrets.length,
          },
        });
      }

      return result;
    },
  };

  // ── toolsmith.generateSchema ──────────────────────────────────────────────

  TOOL_DEFS['toolsmith.generateSchema'] = {
    name: 'toolsmith.generateSchema',
    description: 'Generate strict JSON Schema 2020-12 for inputs and outputs by analysing script.py. Returns { inputsSchema, outputsSchema }. Use during Step 2 (Tool Definition) to derive schemas from function signatures.',
    input_schema: {
      type: 'object',
      properties: {
        scriptPy: {
          type: 'string',
          description: 'The Python script content',
        },
        signatureHint: {
          type: 'string',
          description: 'Optional human-readable signature hint (e.g. "servers: list[str] -> results: list[dict]")',
        },
      },
      required: ['scriptPy'],
    },
    execute: async (input, ctx) => {
      if (typeof input.scriptPy !== 'string') {
        return { error: 'scriptPy is required' };
      }
      const systemPrompt = `You are a JSON Schema expert. The user will provide a Python script with a quox_tool_main(inputs: dict) -> dict function. Your job is to generate strict JSON Schema 2020-12 for the inputs and outputs.

Return ONLY a JSON object with this exact shape — no markdown, no explanation:
{
  "inputsSchema": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": {...}, "required": [...] },
  "outputsSchema": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "properties": {...}, "required": [...] }
}

Rules:
- Use specific types (string, number, integer, boolean, array, object) — never "any"
- Add descriptions to each property
- Mark all fields that appear required as required[]
- For array items, always specify "items" type
- Return ONLY the JSON, nothing else`;

      const userPrompt = `Script:\n\`\`\`python\n${input.scriptPy.slice(0, 8000)}\n\`\`\`${input.signatureHint ? `\n\nSignature hint: ${input.signatureHint}` : ''}`;

      try {
        const raw = await callChatLLM(systemPrompt, userPrompt);
        const parsed = extractJson(raw);
        if (!parsed.inputsSchema || !parsed.outputsSchema) {
          return { error: 'LLM response did not contain inputsSchema and outputsSchema', raw };
        }
        return { inputsSchema: parsed.inputsSchema, outputsSchema: parsed.outputsSchema };
      } catch (err) {
        return { error: `Schema generation failed: ${err.message}` };
      }
    },
  };

  // ── toolsmith.generateDocs ────────────────────────────────────────────────

  TOOL_DEFS['toolsmith.generateDocs'] = {
    name: 'toolsmith.generateDocs',
    description: 'Generate documentation for a Quox tool: README.md, a Google-style docstring, and a one-line description. Returns { readmeMd, docstringMd, descriptionLine }. Use during Step 2 or after tests pass.',
    input_schema: {
      type: 'object',
      properties: {
        scriptPy: {
          type: 'string',
          description: 'The Python script content',
        },
        toolJson: {
          type: 'string',
          description: 'The tool.json content (JSON string)',
        },
      },
      required: ['scriptPy', 'toolJson'],
    },
    execute: async (input, ctx) => {
      if (typeof input.scriptPy !== 'string' || typeof input.toolJson !== 'string') {
        return { error: 'scriptPy and toolJson are required' };
      }

      let toolDef;
      try { toolDef = JSON.parse(input.toolJson); } catch { toolDef = {}; }

      const systemPrompt = `You are a technical writer generating documentation for a Quox tool (a governed Python tool that runs inside a sandboxed executor).

Return ONLY a JSON object with this exact shape — no markdown wrapper, no explanation:
{
  "readmeMd": "# ToolName\\n\\n...",
  "docstringMd": "Google-style docstring text (without the triple quotes)",
  "descriptionLine": "One-line agent-prompt-grade description (≤120 chars)"
}

The README must include: what the tool does, required permissions, example inputs/outputs, any caveats.
The docstring must follow Google style: Summary line, Args section, Returns section.
The description line must be concise enough to fit in an agent system prompt.`;

      const userPrompt = `Tool name: ${toolDef.name || 'unknown'}

Script:
\`\`\`python
${input.scriptPy.slice(0, 6000)}
\`\`\`

tool.json:
\`\`\`json
${input.toolJson.slice(0, 2000)}
\`\`\``;

      try {
        const raw = await callChatLLM(systemPrompt, userPrompt);
        const parsed = extractJson(raw);
        if (!parsed.readmeMd || !parsed.docstringMd || !parsed.descriptionLine) {
          return { error: 'LLM response missing required doc fields', raw };
        }
        return {
          readmeMd: parsed.readmeMd,
          docstringMd: parsed.docstringMd,
          descriptionLine: parsed.descriptionLine,
        };
      } catch (err) {
        return { error: `Documentation generation failed: ${err.message}` };
      }
    },
  };
}

// ============================================================================
// TOOLSMITH Slice E — toolsmith.runScript chat-side tool executor
//
// Dual-surface wiring: the sandbox run endpoint (POST /api/internal/toolsmith/sandbox/run)
// and the chat-side tool executor both call the same scriptExecutor.runScript code path.
// Per feedback_chat_vs_executor_tool_surfaces_2026_05_13.md — telemetry from only one
// surface is half-shipped.
//
// ctx._scriptExecutor allows test injection of a mock (avoids Docker in unit tests).
// ============================================================================

{
  TOOL_DEFS['toolsmith.runScript'] = {
    name: 'toolsmith.runScript',
    description:
      'Run a Quox tool script in the secure sandbox. Use this to test a draft script ' +
      'before installation. Returns stdout, stderr, exitCode, durationMs, and an evidence ' +
      'bundle ID (VOLT). Only call when the user explicitly asks to test/run the tool.',
    input_schema: {
      type: 'object',
      properties: {
        scriptContent: {
          type: 'string',
          description: 'Python script content to execute in the sandbox.',
        },
        inputsJson: {
          type: 'object',
          description: 'JSON object supplied as inputs to the script (available inside the container as QUOX_PARAMS env var; read with json.loads(os.environ["QUOX_PARAMS"])).',
          default: {},
        },
        permissions: {
          type: 'object',
          description: 'Permission set: { network, filesystem, secrets, subprocess, approval_required }.',
          properties: {
            network:          { type: 'boolean' },
            filesystem:       { type: 'boolean' },
            secrets:          { type: 'array', items: { type: 'string' } },
            subprocess:       { type: 'boolean' },
            approval_required: { type: 'boolean' },
          },
          required: ['network', 'filesystem', 'secrets', 'subprocess', 'approval_required'],
        },
        profile: {
          type: 'string',
          enum: ['restricted', 'standard'],
          description: 'Sandbox seccomp profile. Defaults to "restricted".',
          default: 'restricted',
        },
        voltSessionId: {
          type: 'string',
          description: 'VOLT correlation ID for linking run evidence to a session.',
        },
        walltimeMs: {
          type: 'number',
          description: 'Walltime limit in milliseconds. Defaults to 30000.',
          default: 30000,
        },
      },
      required: ['scriptContent', 'permissions'],
    },

    execute: async (input, ctx) => {
      const {
        scriptContent,
        inputsJson = {},
        permissions,
        profile = 'restricted',
        voltSessionId = null,
        walltimeMs = 30000,
      } = input || {};

      if (!scriptContent || typeof scriptContent !== 'string') {
        return { error: 'scriptContent is required and must be a string' };
      }

      // Allow test injection via ctx._scriptExecutor to avoid Docker in unit tests
      const executor = (ctx && ctx._scriptExecutor) || require('./scriptExecutor.js');

      const crypto = require('crypto');
      const scriptHash = crypto.createHash('sha256').update(scriptContent).digest('hex');

      try {
        const runResult = await executor.runScript({
          scriptHash,
          scriptContent,
          inputsJson,
          permissions,
          profile,
          voltSessionId,
          walltimeMs,
          voltEmitter: ctx && ctx.voltEmitter ? ctx.voltEmitter : null,
        });

        // AOCL envelope emission on the chat side (same envelopes the HTTP endpoint emits)
        if (ctx && ctx.emitEnvelope && runResult.aoclEnvelopes) {
          for (const env of runResult.aoclEnvelopes) {
            try {
              await ctx.emitEnvelope({ intent: env.intent, payload: env.payload });
            } catch (_) { /* envelope emission is non-fatal */ }
          }
        }

        return runResult;
      } catch (err) {
        return { error: `Sandbox run failed: ${err.message}` };
      }
    },
  };
}

// ============================================================================
// Quartermaster — search_catalog
// ============================================================================
// AGENT-OVERHAUL: hits the auth-side INTERNAL (service-key gated) tool
// search endpoint instead of the user-facing POST /api/tools/search, which
// sits behind the global CSRF double-submit gate. Agent tool calls run
// server-to-server with no browser session, so they can never carry a CSRF
// cookie/header pair — search_catalog always 403'd "Missing CSRF token
// header". services/auth/routes/internal-tool-search.js is CSRF-exempt
// (/api/internal/ prefix) and service-key gated (same auth mechanism as
// KEEPER's internal-backups.js). org_id is required and threaded through
// explicitly (never a wildcard), even though the underlying catalog is a
// static, non-org-scoped index (in-memory inverted index over the
// 3198-entry tool-library-index.json) — no cross-org data exists to leak.
{
  const AUTH_BASE = `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}`;

  TOOL_DEFS['search_catalog'] = {
    name: 'search_catalog',
    description:
      'Search the Quox tool library by natural-language query. Returns up to N matching tools ' +
      'with name, description, category, and reference URL. Use this when the user asks you to ' +
      'recommend a tool, find tools for a use case, or list tools matching a description.',
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: "Natural language search query, e.g. 'image manipulation' or 'slack messaging'",
        },
        limit: {
          type: 'number',
          default: 20,
          description: 'Max matches to return (1-50)',
        },
        subcategory_filter: {
          type: 'string',
          description: "Optional: restrict to a specific subcategory like 'mcp-server', 'public-api', 'security'",
        },
      },
      required: ['query'],
    },
    execute: async (input, ctx) => {
      const { query, limit = 20, subcategory_filter } = input || {};

      if (!query || typeof query !== 'string') {
        return { error: 'query is required and must be a string', matches: [] };
      }
      if (!ctx?.orgId) {
        return { error: 'No org context — cannot search the catalog without an organization', matches: [] };
      }

      const body = {
        org_id: ctx.orgId,
        query: query.trim(),
        limit: Math.min(Math.max(1, Number(limit) || 20), 50),
      };
      if (subcategory_filter) {
        body.filters = { subcategory: subcategory_filter };
      }

      try {
        const resp = await fetch(`${AUTH_BASE}/api/internal/tools/search`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });

        const data = await resp.json();

        // Guard on status BEFORE treating the body as data — a non-2xx must
        // never be reported as a successful match list.
        if (!resp.ok) {
          return { error: `Catalog search failed: ${data?.message || resp.status}`, matches: [] };
        }

        return {
          matches:          data.matches || [],
          total_in_catalog: data.total_in_catalog,
          query_time_ms:    data.query_time_ms,
        };
      } catch (err) {
        return { error: `Catalog search error: ${err.message}`, matches: [] };
      }
    },
  };
}

// ============================================================================
// QUARTERMASTER (tooling steward) — introspection tools
// ============================================================================
// Born 2026-09-21 from the tooling-audit program: the steward needs to see a
// tool's real contract and which agents carry it, and to spot thin/weak agents
// by tool coverage. Both are in-memory, read-only reads over TOOL_DEFS /
// AGENT_TOOLS — no external calls, no writes.

TOOL_DEFS['tool_inspect'] = {
  name: 'tool_inspect',
  description:
    'Inspect one tool\'s full contract: description, input schema (required + optional fields), ' +
    'executor type, and which agents carry it. Use before recommending or auditing a tool so you ' +
    'report its real shape instead of guessing.',
  input_schema: {
    type: 'object',
    properties: {
      tool: { type: 'string', description: "Exact tool name to inspect, e.g. 'network_check' or 'memory_save'" },
    },
    required: ['tool'],
  },
  execute: async (input, ctx) => {
    const name = String((input && input.tool) || '').trim();
    if (!name) return { success: false, error: 'tool is required (the exact tool name to inspect)' };
    let def = null;
    try { def = getToolDef(name, ctx && ctx.orgId); } catch (e) { return { success: false, error: `tool lookup failed: ${e.message}` }; }
    if (!def) return { success: false, error: `unknown_tool: '${name}' is not a registered tool (connector-family tools are not introspectable here)` };
    const schema = def.input_schema || {};
    const props = schema.properties || {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const used_by = Object.keys(AGENT_TOOLS).filter(
      (a) => Array.isArray(AGENT_TOOLS[a]) && AGENT_TOOLS[a].includes(name),
    );
    return {
      success: true,
      tool: {
        name: def.name || name,
        description: def.description || null,
        executor_type: def._executorType || 'core',
        required,
        optional: Object.keys(props).filter((p) => !required.includes(p)),
        input_schema: schema,
      },
      used_by,
      used_by_count: used_by.length,
    };
  },
};

TOOL_DEFS['agent_tools'] = {
  name: 'agent_tools',
  description:
    'List an agent\'s tool scope, or (with no agent) the whole roster\'s tool coverage sorted thinnest-first ' +
    'to surface weak/unfinished agents. Core tool grants only (connector-family tools are counted separately elsewhere).',
  input_schema: {
    type: 'object',
    properties: {
      agent: { type: 'string', description: "Optional agent id, e.g. 'triage-q'. Omit for the whole-roster coverage overview." },
    },
    required: [],
  },
  execute: async (input) => {
    const agent = String((input && input.agent) || '').trim().toLowerCase();
    if (agent) {
      const tools = AGENT_TOOLS[agent];
      if (!Array.isArray(tools)) {
        return { success: false, error: `unknown_or_custom_agent: '${agent}' has no core tool list (it may be a custom/DB-defined agent)` };
      }
      return { success: true, agent, count: tools.length, tools };
    }
    const roster = Object.keys(AGENT_TOOLS)
      .filter((a) => Array.isArray(AGENT_TOOLS[a]))
      .map((a) => ({ agent: a, tool_count: AGENT_TOOLS[a].length }))
      .sort((x, y) => x.tool_count - y.tool_count);
    return { success: true, total_agents: roster.length, roster };
  },
};

// ============================================================================
// ARCHIVIST — real, org-scoped, server-backed file read tools
// ============================================================================
// AGENT-OVERHAUL: ARCHIVIST's file tools (read_file/search_files/list_files)
// previously existed only in the frontend (localStorage-backed fileStorage.js)
// and were never granted in the collector at all. This wires 3 read-only
// tools to the real server-side file store: services/auth/routes/file-objects.js
// (file_objects table, org-scoped, content-addressed on disk). Write/upload
// is deliberately out of scope here — these are read tools only.
//
// AUTH_BASE_URL already ends in /api (see top of file) — paths below start
// with /orgs/..., NOT /api/orgs/..., or the request doubles to /api/api and
// 404s (the exact bug proven live 2026-08-08 on backup_run). Asserted in tests.

function isTextualFile(mime, filename) {
  const m = (mime || '').toLowerCase();
  if (m.startsWith('text/')) return true;
  if (m === 'application/json' || m === 'application/xml' || m.endsWith('+xml')) return true;
  if (m.includes('csv') || m.includes('yaml') || m.includes('markdown') || m.includes('javascript')) return true;
  if (!m) {
    return /\.(txt|json|xml|csv|ya?ml|md|markdown|js|jsx|ts|tsx|log|ini|conf|env|sh)$/i.test(filename || '');
  }
  return false;
}

TOOL_DEFS['list_files'] = {
  name: 'list_files',
  description: 'List files in the org knowledge store (file_objects: QuoxChat widget knowledge bases and chat uploads), optionally filtered by a namespace prefix. This is not the Files plugin (`quox file list`); say which store you read. Returns filename, mime type, size, virtual path and creation time, never internal blob paths or content hashes.',
  input_schema: {
    type: 'object',
    properties: {
      namespace_prefix: { type: 'string', description: "Optional namespace prefix filter, e.g. 'knowledge' or 'uploads'" },
      limit: { type: 'number', description: 'Max files to return (1-200, default 50)' },
    },
    required: [],
  },
  execute: async (input, ctx) => {
    if (!ctx?.token || !ctx?.orgId) {
      return { success: false, error: 'org_context_required', message: 'list_files needs an authenticated user session with organization context.' };
    }
    const { namespace_prefix, limit } = input || {};
    try {
      const params = new URLSearchParams();
      if (namespace_prefix) params.set('namespace_prefix', namespace_prefix);
      if (limit) params.set('limit', String(Math.min(Math.max(1, Number(limit) || 50), 200)));
      const qs = params.toString();
      const resp = await fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(ctx.orgId)}/files${qs ? `?${qs}` : ''}`, {
        headers: { Authorization: `Bearer ${ctx.token}` },
        signal: AbortSignal.timeout(10000),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        return { success: false, error: data?.error || `HTTP ${resp.status}`, status: resp.status };
      }
      const items = data?.items || [];
      const files = items.map((f) => ({
        id: f.id,
        filename: f.filename,
        mime: f.mime,
        size_bytes: f.size_bytes,
        virtual_path: f.virtual_path,
        created_at: f.created_at,
      }));
      return { success: true, count: files.length, total: data?.pagination?.total ?? files.length, files };
    } catch (err) {
      return { success: false, error: err.message };
    }
  },
};

// QUOXON-PROOF: "how many files are in my file store?" read list_files (the org knowledge
// store, 230) instead of the Files plugin store (21, `quox file list`). This reads the SAME
// service route the CLI does (services/files GET /list) and returns the total, so "my files /
// my file store / files I uploaded" has a tool that matches the CLI. Read-only.
// READ-CLASS: action_analyse had a handler (actionToolHandlers.actionAnalyse, read-only: two GETs and an
// audit emit) but no tool definition, so no agent could reach it. Held by Action-Q only.
TOOL_DEFS['action_analyse'] = {
  name: 'action_analyse',
  description: 'Analyse the open items on the Action board: counts by column, overdue count, stale items, and which items could be delegated to agents. Use for "analyse my action board", "is anything overdue or stale". Read-only: it changes nothing.',
  input_schema: { type: 'object', properties: {}, required: [] },
  execute: async (input, ctx = {}) => handleActionTool('action_analyse', input || {}, {
    agentId: ctx.agentId || 'action-q', userId: ctx.userId, orgId: ctx.orgId, token: ctx.token || null,
    corr: ctx.corrId || ctx.sessionId || ctx.session_id || ctx.correlationId || undefined,
  }),
};
TOOL_DEFS['files_plugin_list'] = {
  name: 'files_plugin_list',
  description: "List the files in the Files plugin store (what `quox file list` and the Files page show), with the total count. Use for \"my files\", \"my file store\", \"files I uploaded\" and how-many questions. Entries are the conversation's own organisation's files (the store is org-scoped since F01); read_file opens one by its id. This is not the org knowledge store (list_files: widget knowledge bases and chat uploads). Read-only. It is also how you find a Files plugin file by name or path: scan its listing.",
  input_schema: {
    type: 'object',
    properties: { limit: { type: 'number', description: 'Max files to list (1-200, default 50); total is always the full count' } },
    required: [],
  },
  execute: async (input, ctx) => {
    const baseUrl = process.env.FILES_SERVICE_URL || 'http://files:3102';
    const limit = Math.min(Math.max(1, Number(input?.limit) || 50), 200);
    // F01 A': the store is org-scoped. Act for the TRUSTED ctx org (service key + X-Org-Id), never a model-named org.
    if (!ctx?.orgId) return { success: false, error: 'org_context_required', message: 'files_plugin_list needs the org of the conversation.' };
    try {
      const res = await fetch(`${baseUrl}/list`, {
        headers: { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '', 'X-Org-Id': String(ctx.orgId) },
        signal: AbortSignal.timeout(10000),
      });
      const text = await res.text();
      if (!res.ok) return { success: false, error: `Files service returned ${res.status}: ${text.slice(0, 200)}` };
      let d;
      try { d = JSON.parse(text); } catch { return { success: false, error: 'Files service returned a body that is not JSON' }; }
      const all = Array.isArray(d?.files) ? d.files : (Array.isArray(d) ? d : null);
      if (!all) return { success: false, error: 'Files service returned no files array' };
      const page = all.slice(0, limit).map((f) => ({ id: f.id, name: f.name || f.filename || null, type: f.type || null, size_bytes: f.size ?? null, modified_at: f.mtime || f.created_at || null }));
      return {
        success: true, store: 'Files plugin store (`quox file list`)', org_scoped: true, total: all.length, count: page.length, truncated: all.length > page.length, files: page,
      };
    } catch (err) {
      return { success: false, error: `Failed to read the Files plugin store: ${err.message}` };
    }
  },
};

// QUOXON-PROOF: the proof matrix board is the canonical "what works" source. The owner asked
// about "51/74 pass" and quox could not confirm it. This reads the board's data.json from the
// ONE URL in QUOX_PROOF_BOARD_URL (server-side env; there is no per-org URL setting pattern to
// reuse yet, so env is the config for now). Egress rule: only that configured URL is ever
// fetched (never model-supplied), http(s) only, no embedded credentials, no redirects, 5 s
// timeout, 2 MB cap. Read-only.
const PROOF_BOARD_MAX_BYTES = 2 * 1024 * 1024;

// quox#1171/#1180: the numbers the owner watches (STRICT headline, release-proven jobs, freshness,
// regressions since the previous run) live in the board's summary.json, beside data.json on the
// SAME operator-set URL. Best-effort: a failure here never fails proof_status; it is reported as
// summary_error and the data.json results still come back. Same egress rules (no redirects, 5 s).
async function readProofBoardSummary(boardUrl) {
  try {
    const su = new URL('summary.json', boardUrl);
    const res = await fetch(su.toString(), { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' } });
    if (!res.ok) return { error: `summary.json returned ${res.status}` };
    const declared = Number(res.headers?.get?.('content-length'));
    if (declared > PROOF_BOARD_MAX_BYTES) return { error: 'summary.json exceeds the 2 MB cap' };
    const text = await res.text();
    if (text.length > PROOF_BOARD_MAX_BYTES) return { error: 'summary.json exceeds the 2 MB cap' };
    let d;
    try { d = JSON.parse(text); } catch { return { error: 'summary.json is not JSON' }; }
    return proofSummaryFields(d);
  } catch (err) {
    return { error: `summary.json could not be read: ${err.message}` };
  }
}

// The owner's numbers out of a board document (summary.json, or the slim status.json that carries
// them inline). { error } when none of them is present.
function proofSummaryFields(d) {
  {
    const out = {};
    const p = d && d.passing_now;
    if (p && Number.isFinite(p.pass) && Number.isFinite(p.of)) {
      out.headline = { score: d.headline_score || null, pass: p.pass, of: p.of, fail: Number.isFinite(p.fail) ? p.fail : null };
    }
    const rp = d && d.jobs_release_proven;
    if (rp && Number.isFinite(rp.proven) && Number.isFinite(rp.of)) {
      out.release_proven = { proven: rp.proven, of: rp.of, release: (rp.build && rp.build.release) || null };
    }
    const f = d && d.freshness;
    if (f && f.state) out.freshness = { state: f.state, newest_run_at: f.newest_run_at || null, age_minutes: Number.isFinite(f.age_minutes) ? f.age_minutes : null };
    if (Array.isArray(d && d.regressions_since_previous_run)) out.regressions_since_previous_run = d.regressions_since_previous_run.slice(0, 50);
    // HYPERION #14: when the board built what was read (it may serve a copy up to ~60 s old while it rebuilds)
    if (d && typeof d.board_built_at === 'string') out.board_built_at = d.board_built_at;
    if (!Object.keys(out).length) return { error: 'summary.json has an unexpected shape' };
    return out;
  }
}
TOOL_DEFS['proof_status'] = {
  name: 'proof_status',
  description: "Read the Quox proof board (the proof matrix): what is proven to work. Returns totals (cases pass/total, chat domains pass/total, tools proven/total, CLI leaves driven/total) and per-domain pass/partial/fail counts. Also the STRICT headline (headline: pass/of/fail, the number the owner watches), release-proven jobs (release_proven), freshness and regressions_since_previous_run when the board's summary is readable (else summary_error). Pass `domain` for that domain's case ids with verdict and the question asked, or `verdict` (pass, partial, fail) to list matching cases. Use for \"what's working\", \"what's proven\", \"proof board / proof engine / matrix\" and pass-rate questions. Read-only.",
  input_schema: {
    type: 'object',
    properties: {
      domain: { type: 'string', description: 'Optional: one proof domain (e.g. agents, inbox) to list its cases' },
      verdict: { type: 'string', enum: ['pass', 'partial', 'fail'], description: 'Optional: only cases with this verdict' },
    },
    required: [],
  },
  execute: async (input) => {
    const raw = process.env.QUOX_PROOF_BOARD_URL;
    if (!raw || !String(raw).trim()) {
      return { success: false, error: 'No proof board configured: QUOX_PROOF_BOARD_URL is not set on this collector, so proof status cannot be read. Say so plainly; do not answer proof questions from DoneEngine or memory.' };
    }
    let u;
    try { u = new URL(String(raw).trim()); } catch { return { success: false, error: 'QUOX_PROOF_BOARD_URL is not a valid URL' }; }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) {
      return { success: false, error: 'QUOX_PROOF_BOARD_URL must be a plain http(s) URL without credentials' };
    }
    // SITE-CLI 2026-10-17: the board's slim status.json carries the summary fields inline, so a
    // board URL pointed at it is ONE fetch. Otherwise: summary.json first (best-effort), then the
    // configured document (authoritative; its failure fails the tool).
    const slimStatus = /\/status\.json$/.test(u.pathname);
    let summary = slimStatus ? null : await readProofBoardSummary(u);
    try {
      const res = await fetch(u.toString(), { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' } });
      if (!res.ok) return { success: false, error: `Proof board returned ${res.status}` };
      const declared = Number(res.headers?.get?.('content-length'));
      if (declared > PROOF_BOARD_MAX_BYTES) return { success: false, error: 'Proof board response exceeds the 2 MB cap' };
      let text;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = []; let n = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          n += value.length;
          if (n > PROOF_BOARD_MAX_BYTES) { try { await reader.cancel(); } catch { /* already closed */ } return { success: false, error: 'Proof board response exceeds the 2 MB cap' }; }
          chunks.push(Buffer.from(value));
        }
        text = Buffer.concat(chunks).toString('utf8');
      } else {
        text = await res.text();
        if (text.length > PROOF_BOARD_MAX_BYTES) return { success: false, error: 'Proof board response exceeds the 2 MB cap' };
      }
      let d;
      try { d = JSON.parse(text); } catch { return { success: false, error: 'Proof board returned a body that is not JSON' }; }
      const cases = d?.engine?.cases;
      if (!d?.totals || !Array.isArray(cases)) return { success: false, error: 'Proof board data has an unexpected shape (no totals or engine.cases)' };

      const domains = {};
      for (const c of cases) {
        const b = (domains[c.domain] = domains[c.domain] || { pass: 0, partial: 0, fail: 0 });
        if (c.verdict in b) b[c.verdict]++;
      }
      const t = d.totals;
      const out = {
        success: true,
        source: 'proof board (proof matrix data.json)',
        last_run: d.engine.last_run || null,
        totals: {
          cases: { pass: cases.filter((c) => c.verdict === 'pass').length, total: cases.length },
          chat_domains: { pass: t.domains_chat_pass ?? null, total: t.domains ?? null },
          tools: { proven: t.tools_chat_proven ?? null, total: t.tools ?? null },
          cli: { driven: t.cli_driven ?? null, total: t.cli_leaves ?? null },
        },
        domains,
      };
      if (slimStatus) summary = proofSummaryFields(d);
      if (summary.error) out.summary_error = summary.error;
      else Object.assign(out, summary);
      const domain = input?.domain ? String(input.domain).trim() : '';
      const verdict = input?.verdict ? String(input.verdict).trim().toLowerCase() : '';
      if (domain && !domains[domain]) return { success: false, error: `Unknown proof domain "${domain}". Domains with cases: ${Object.keys(domains).join(', ')}` };
      if (domain || verdict) {
        const picked = cases.filter((c) => (!domain || c.domain === domain) && (!verdict || c.verdict === verdict));
        out.cases = picked.slice(0, 100).map((c) => ({ id: `${c.domain}/${c.case}`, verdict: c.verdict, ask: c.ask || null, ...(c.verdict !== 'pass' && c.why ? { why: String(c.why).slice(0, 200) } : {}) }));
        out.matched = picked.length;
        if (picked.length > 100) out.truncated = true;
      }
      return out;
    } catch (err) {
      return { success: false, error: `Failed to read the proof board: ${err.message}` };
    }
  },
};

// quox#1066: the Files plugin store (services/files) mints ids as file_<epoch ms>_<random>.
const FILES_PLUGIN_ID_RE = /^file_\d{10,}_[A-Za-z0-9_-]+$/;

// F01 A': the files service serves only the caller org's files; another org's file and a quarantined one answer
// 404 exactly like a missing one. read_file acts for the TRUSTED ctx org (service key + X-Org-Id), never a
// model-named org, the same as files_plugin_list.
async function readFilesPluginFile(fileId, orgId) {
  const baseUrl = process.env.FILES_SERVICE_URL || 'http://files:3102';
  const headers = { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '', 'X-Org-Id': String(orgId) };
  const listResp = await fetch(`${baseUrl}/list`, { headers, signal: AbortSignal.timeout(10000) });
  if (!listResp.ok) return { success: false, error: `Files service returned ${listResp.status}`, status: listResp.status };
  const d = await listResp.json().catch(() => null);
  const all = Array.isArray(d?.files) ? d.files : null;
  if (!all) return { success: false, error: 'Files service returned no files array' };
  const f = all.find((x) => x && x.id === fileId);
  if (!f) return { success: false, error: 'not_found', message: `No file with id ${fileId}` };
  const fileMeta = { id: f.id, filename: f.name || f.filename || null, mime: f.type || null, size_bytes: f.size ?? null };
  const store = 'Files plugin store (`quox file list`)';
  if (!isTextualFile(fileMeta.mime, fileMeta.filename)) {
    return { success: true, store, file: fileMeta, content: null, note: `binary file (${fileMeta.mime || 'unknown mime'}, ${fileMeta.size_bytes ?? 0} bytes) — not returned as text` };
  }
  const contentResp = await fetch(`${baseUrl}/file/${encodeURIComponent(fileId)}`, { headers, signal: AbortSignal.timeout(15000) });
  if (contentResp.status === 404) return { success: false, error: 'not_found', message: `No file with id ${fileId}` };
  if (!contentResp.ok) return { success: false, error: `HTTP ${contentResp.status}`, status: contentResp.status };
  const raw = await contentResp.text();
  const truncated = raw.length > 50000;
  return { success: true, store, file: fileMeta, content: truncated ? raw.slice(0, 50000) : raw, truncated };
}

TOOL_DEFS['read_file'] = {
  name: 'read_file',
  description: 'Read a file by id from the org file store or the Files plugin store (ids from list_files, search_files or files_plugin_list). Text-like files (text/*, JSON, XML, CSV, YAML, Markdown, JS) are returned as content, truncated to 50,000 characters. Binary files return metadata only — raw bytes are never streamed into the model.',
  input_schema: {
    type: 'object',
    properties: {
      file_id: { type: 'string', description: 'The file id (from list_files or search_files)' },
    },
    required: ['file_id'],
  },
  execute: async (input, ctx) => {
    if (!ctx?.token || !ctx?.orgId) {
      return { success: false, error: 'org_context_required', message: 'read_file needs an authenticated user session with organization context.' };
    }
    const { file_id } = input || {};
    if (!file_id || typeof file_id !== 'string') {
      return { success: false, error: 'file_id is required and must be a string' };
    }
    try {
      const headers = { Authorization: `Bearer ${ctx.token}` };
      const metaResp = await fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(ctx.orgId)}/files/${encodeURIComponent(file_id)}/meta`, {
        headers,
        signal: AbortSignal.timeout(10000),
      });
      if (metaResp.status === 404) {
        // quox#1066: files_plugin_list hands out Files plugin store ids (file_<ts>_<rand>); since F01 A' that
        // store is org-scoped, so read those through it for the conversation's org.
        if (FILES_PLUGIN_ID_RE.test(file_id)) return await readFilesPluginFile(file_id, ctx.orgId);
        return { success: false, error: 'not_found', message: `No file with id ${file_id}` };
      }
      const meta = await metaResp.json().catch(() => null);
      if (!metaResp.ok) {
        return { success: false, error: meta?.error || `HTTP ${metaResp.status}`, status: metaResp.status };
      }

      const fileMeta = { id: meta?.id, filename: meta?.filename, mime: meta?.mime, size_bytes: meta?.size_bytes };

      if (!isTextualFile(meta?.mime, meta?.filename)) {
        return {
          success: true,
          file: fileMeta,
          content: null,
          note: `binary file (${meta?.mime || 'unknown mime'}, ${meta?.size_bytes ?? 0} bytes) — not returned as text`,
        };
      }

      const contentResp = await fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(ctx.orgId)}/files/${encodeURIComponent(file_id)}`, {
        headers,
        signal: AbortSignal.timeout(15000),
      });
      if (!contentResp.ok) {
        return { success: false, error: `HTTP ${contentResp.status}`, status: contentResp.status };
      }
      const raw = await contentResp.text();
      const truncated = raw.length > 50000;
      return { success: true, file: fileMeta, content: truncated ? raw.slice(0, 50000) : raw, truncated };
    } catch (err) {
      return { success: false, error: err.message };
    }
  },
};

TOOL_DEFS['search_files'] = {
  name: 'search_files',
  description: 'Search org files by filename or virtual path (case-insensitive substring match). Searches BOTH stores: the org knowledge store (widget knowledge bases and chat uploads) and the Files plugin store (what `quox file list` and the Files page show; matches carry store: "files_plugin"). read_file opens any match by its id.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search term to match against filename or virtual_path' },
    },
    required: ['query'],
  },
  execute: async (input, ctx) => {
    if (!ctx?.orgId) {
      return { success: false, error: 'org_context_required', message: 'search_files needs an authenticated user session with organization context.' };
    }
    const { query } = input || {};
    if (!query || typeof query !== 'string') {
      return { success: false, error: 'query is required and must be a string' };
    }
    const q = query.toLowerCase();
    const matches = [];
    const storeErrors = [];
    // Org knowledge store (auth file_objects): needs the user's bearer; a delegated turn has none (#1083 shape).
    let authFailure = null;
    if (ctx.token) {
      try {
        const resp = await fetch(`${AUTH_BASE_URL}/orgs/${encodeURIComponent(ctx.orgId)}/files?limit=200`, {
          headers: { Authorization: `Bearer ${ctx.token}` },
          signal: AbortSignal.timeout(10000),
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok) {
          authFailure = { success: false, error: data?.error || `HTTP ${resp.status}`, status: resp.status };
        } else {
          for (const f of (data?.items || [])) {
            if ((f.filename || '').toLowerCase().includes(q) || (f.virtual_path || '').toLowerCase().includes(q)) {
              matches.push({ id: f.id, filename: f.filename, mime: f.mime, virtual_path: f.virtual_path });
            }
          }
        }
      } catch (err) {
        authFailure = { success: false, error: err.message };
      }
      if (authFailure) storeErrors.push({ store: 'org_file_objects', error: authFailure.error, ...(authFailure.status ? { status: authFailure.status } : {}) });
    }
    // quox#1117: the Files plugin store (quox file upload / quox file list). Org-scoped since F01 A': act for the
    // TRUSTED ctx org (service key + X-Org-Id), never a model-named org, the same as files_plugin_list.
    try {
      const baseUrl = process.env.FILES_SERVICE_URL || 'http://files:3102';
      const res = await fetch(`${baseUrl}/list`, {
        headers: { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '', 'X-Org-Id': String(ctx.orgId) },
        signal: AbortSignal.timeout(10000),
      });
      const text = await res.text();
      if (!res.ok) {
        storeErrors.push({ store: 'files_plugin', error: `Files service returned ${res.status}`, status: res.status });
      } else {
        let d = null;
        try { d = JSON.parse(text); } catch { /* reported below */ }
        const all = Array.isArray(d?.files) ? d.files : (Array.isArray(d) ? d : null);
        if (!all) storeErrors.push({ store: 'files_plugin', error: 'Files service returned no files array' });
        for (const f of (all || [])) {
          const name = f.name || f.filename || '';
          const path = f.path || f.virtual_path || '';
          if (name.toLowerCase().includes(q) || path.toLowerCase().includes(q)) {
            matches.push({ id: f.id, filename: name || null, mime: f.type || f.mime || null, ...(path ? { virtual_path: path } : {}), store: 'files_plugin' });
          }
        }
      }
    } catch (err) {
      storeErrors.push({ store: 'files_plugin', error: err.message });
    }
    // An auth-store failure with nothing found anywhere stays the honest failure it always was.
    if (authFailure && matches.length === 0) return authFailure;
    if (!ctx.token && matches.length === 0 && storeErrors.length) {
      return { success: false, error: storeErrors[0].error, store_errors: storeErrors };
    }
    return { success: true, count: matches.length, matches, ...(storeErrors.length ? { store_errors: storeErrors } : {}) };
  },
};

// ============================================================================
// Agent → Tool Mapping
// ============================================================================

// QCX-3.3 — Merge QuoxChat MCP tools into the registry. Agents are granted
// access below via AGENT_TOOLS. The pure tool module keeps definitions
// isolated + testable; merging here is a one-line append.
try {
  const { QUOXCHAT_MCP_TOOLS } = require('./quoxchatMcpTools');
  for (const [name, def] of Object.entries(QUOXCHAT_MCP_TOOLS)) {
    TOOL_DEFS[name] = def;
  }
} catch (err) {
  console.warn('[agentTools] QuoxChat MCP tool merge failed (non-fatal):', err?.message);
}

// QUOXHAT P-A — hat-governance tools universal (but NARROW). Every agent can
// inspect its active hat, load a presentation bundle, and PROPOSE a switch for
// ITS OWN scope. This is the mechanism to operate within hats; an agent without
// it is trapped by construction (the #657 bootstrap trap: a specialist stuck in
// an empty hat with no way to discover or load the tools it needs). "Universal"
// is deliberately narrow: authenticated inspect / load-presentation /
// propose-switch only. It is NOT universal switching (hat_propose_switch files
// a HITL item, it never applies a switch), NOT private-hat visibility, and NOT
// approval authority. Applied at the grant resolver (getToolsForAgent) rather
// than spread into 56 AGENT_TOOLS arrays, so it cannot drift per-agent.
const GOVERNANCE_TOOLS = ['hat_catalogue', 'hat_load_bundle', 'hat_propose_switch'];

// QUOXHAT MISSION D1 — the Tier-0 self-read floor. A universal floor beneath
// EVERY hat: self-scoped, read-only, zero-effect reads of the caller's OWN
// context that a hat may never strip (reading your own HITL inbox is not a
// privileged escalation — the owner sandwich-test defect, 2026-10-02).
// Membership criteria (keep this set small and READ-ONLY): (1) reads only
// ctx.orgId/userId, never a caller-supplied scope; (2) no external effect /
// spend / mutation; (3) no separate approval gate. These are the "aware of your
// own context" floor the owner's Mirror thesis calls for — a hat bounds what an
// agent can DO, never what it can read about its own org.
//   - inbox_pending     : the caller's own HITL queue (ctx.orgId), triage-q-only before.
//   - memory_search     : the org/user's own memory (server-scoped, read-only).
//   - quoxbrain_search  : the org's knowledge brain (server-enforced access, read-only).
// CommanderQ-floor ask (voice session, 2026-10-02). NOTE: current-roadmap reads
// are quoxplan PLUGIN tools (not in this static TOOL_DEFS floor); the native
// roadmap_* tools read the RETIRED archive, so roadmap is deliberately NOT here.
//   - time_now          : the server clock (no org data, no network), QUOXON 2026-10-12.
//   - quox_command_lookup: the generated TUI / CLI command registries (static, no org data), QUOXON-ENGINE class 5.
const TIER0_READ_TOOLS = ['inbox_pending', 'memory_search', 'quoxbrain_search', 'time_now', 'quox_command_lookup']; // QUOXON-ENGINE class 5: mirrors hatManifest.js

// QUOXHAT MISSION D1.4 — CommanderQ IS the orchestrator (quox) under its
// voice/display name (the dashboard defines it as "QUOX (CommanderQ)"). The sync
// getToolsForAgent already falls back commanderq->quox, but the ASYNC resolver
// (_resolveToolsForAgent — what getToolsWithConnectors and the /chat handler use)
// and the executeTool native RBAC treated 'commanderq' as an UNREGISTERED agent:
// empty hardcoded slice + no DB assignments => ZERO tools, and RBAC fail-closed.
// That stranded CommanderQ on the phone with an empty manifest (voice sandwich
// test, 2026-10-02) while quox/Default was fine. Canonicalise the id so
// CommanderQ resolves identically to quox on EVERY path. This does NOT widen
// authority: claiming 'commanderq' now yields exactly what claiming 'quox'
// already would, and only this one explicit alias is mapped (unknown agents
// still fail closed).
// DECISION-LABELS (2026-10-17): chat in the TUI said "that tool isn't granted to me ... type /approvals yourself".
// terminal_suggest_command only PROPOSES a slash command to the TUI (nothing runs server-side; the TUI vets it,
// asks y/N, and never offers /approve, /deny and the other human-typed commands), so every agent holds it, except
// qloop, whose slice is deliberately narrow ("widening it is a governance decision").
const TERMINAL_OFFER_TOOLS = ['terminal_suggest_command'];
const TERMINAL_OFFER_EXEMPT = new Set(['qloop']);
const AGENT_ID_ALIASES = { commanderq: 'quox' };
function canonicalAgentId(agentId) {
  const k = (agentId || 'quox').toLowerCase();
  return AGENT_ID_ALIASES[k] || k;
}
// aliasAgentId is the NARROW, case-preserving form (D1.5): it ONLY remaps a known
// display-name alias (commanderq -> quox) and returns every other id unchanged
// (same case, and null/undefined stay null/undefined). Use this at identity
// validation + entry points (resolveCallerAgentId, the /chat selected_agent) where
// lowercasing or defaulting an absent id would change behaviour. canonicalAgentId
// (which also lowercases + defaults to quox) stays for the tool-RESOLUTION helpers.
function aliasAgentId(agentId) {
  if (!agentId || typeof agentId !== 'string') return agentId;
  return AGENT_ID_ALIASES[agentId.toLowerCase()] || agentId;
}

// Memory tools available to all agents
const MEMORY_TOOLS = ['memory_save', 'memory_search', 'memory_update', 'entity_note'];

// BRAIN2-NIGHT2: Qortex knowledge search — available to every agent, not just a hand-picked few
// BRAIN2-W7 E 126: search without the read tool left agents answering from snippets. The universal Tier-0 floor (hat-pinned) is unchanged.
const KNOWLEDGE_TOOLS = ['quoxbrain_search', 'quoxbrain_read'];

// BRAIN2-V3 A2: write side of the brain. Deliberately NOT in KNOWLEDGE_TOOLS (that
// set is read-only and spread into every agent); granted to the orchestrator and cortex.
const BRAIN_CAPTURE_TOOLS = ['brain_save', 'brain_update', 'brain_delete', 'brain_restore'];
// ONE-BRAIN CX2: read-only exploration of a note's connections and history.
const BRAIN_EXPLORE_TOOLS = ['brain_related', 'brain_neighbours', 'brain_history', 'brain_context', 'brain_check', 'brain_why', 'brain_first'];

// QSKL-CHAT-BRIDGE.1+2: Skills catalog discovery + view + manage — available to all agents
// QSKL-13: session_search added — search past agentic session history via FTS
const SKILL_TOOLS = ['skills_list', 'skill_view', 'skill_manage', 'session_search'];

// Action tools — available to orchestrator and relevant agents
const ACTION_TOOLS = ['action_add', 'action_list', 'action_move', 'action_update', 'action_delete'];

const AGENT_TOOLS = {
  // Orchestrator gets everything + delegation
  quox: [
    // QUOXHAT P4 — progressive-disclosure tools (catalogue + bundle load)
    'hat_catalogue', 'hat_load_bundle', 'hat_propose_switch',
    // QUOXON-REACH lane G: what the CLI reads for vault, notes, calendar, files, plugins,
    // spend, identity and install, the orchestrator reads too. All read-only and org-scoped
    // from the turn; notesq_* and calendar_* stay licence-gated per tool (TOOL_REQUIRES_PLUGIN).
    // Writes (vault_test, notesq_create, plugin_enable, settings_set...) stay off quox.
    'vault_list', 'vault_types',
    // VAULT-OAUTH P4: connect my Gmail/iCloud/Outlook/Fastmail/Slack/GitHub by chat (lib/connectChatTools.js). A one-time link for
    // the person of THIS turn only (verified turn record, never input); no secret field; connect_status reads its state.
    'connect_link', 'connect_status',
    'notesq_search', 'notesq_list', 'notesq_read',
    // BLOG-DRAFT: submit a blog draft to the publisher (saves a note + hands off; never publishes).
    'blog_draft_submit',
    // DEV-SERVERS chat (rung 2): read-only views of the dev servers (registry, doctor checks, skill-pack state, tmux sessions list).
    'dev_servers_list', 'dev_server_doctor', 'dev_skills_status', 'dev_sessions_list',
    'calendar_layers_list', 'calendar_agenda', 'calendar_coverage_status', 'calendar_event_get',
    // AQ-9H LADON Phase 7 slice 1: the person's own daily close and weekly review (a person-scoped read, receipts only;
    // the person comes from the turn's ctx, a principal named in the input is refused).
    'ladon_review',
    // AQ-9H CALENDAR-Q (SEER calendar/event-propose, 2026-11-16): a proposal has no external effect and needs the calendar's
    // owner (calendarqTools OWNER_WRITE_TOOLS); without it a propose ask became a quox_cli_write card. The create stays off quox.
    'calendar_event_propose',
    'list_files', 'search_files', 'read_file', 'files_plugin_list',
    // QUOXON-PROOF v16: the proof board (what is proven to work), read-only.
    'proof_status',
    'plugin_list', 'spend_status', 'identity_status', 'install_status', 'license_status',
    // QUOXON-PROOF security/engagements: engagement count + status split (read, org from the turn).
    'security_list_engagements',
    // WAZ-11: verify an existing signed Wazuh posture report (read, org from the turn, WARD key only). Chat cannot run
    // `quox wazuh report verify` (fs-touching leaf), so QUOX holds the read itself instead of delegating.
    'wazuh_report_verify',
    // WAZ (proof monitoring/wazuh-report-show-latest): read what a stored posture report found (org from the turn).
    'wazuh_report_show',
    // QUOXON-ASK lane J: any real CLI leaf, as the caller. quox_cli runs reads;
    // quox_cli_write runs writes only after an approval card (lib/quoxCliTools.js).
    'quox_cli', 'quox_cli_write',
    // QUOXON-PROOF lane I (quox#822-#825): what this turn runs on and provider health,
    // the routing policy, the live backup record, live sessions and the prompt library.
    // Read-only, org from the turn, caller bearer. See lib/quoxonProofReadTools.js.
    'llm_status', 'llm_policy', 'backup_overview', 'live_sessions', 'prompt_list', 'prompt_read',
    // quox#1062: backup health totals (success/failure counts) as quox's own read; a REGULA hint was ignored
    // whenever backup_overview answered, so the ask never reached it.
    'backup_status',
    // SITE-CLI 2026-10-19: "list my backups" reaches the list tool itself, beside backup_overview (same shape as #1062).
    'keeper_backup_list',
    // LUCID: background situational awareness, read-only (what needs the owner, per-item detail).
    // lucid_goals (2026-11-12, proof lucid/chatgen-lucid-goals-show): "my goal <title>" had no path to the World Model.
    'lucid_situation', 'lucid_item', 'lucid_goals',
    // lucid_insights (2026-11-14, proof lucid/chatgen-lucid-insight-service-key-risk): how sure LUCID is, and why.
    'lucid_insights',
    // lucid_told (quox#2165, proof lucid/chatgen-lucid-told): what LUCID told the person, the `quox lucid told` read.
    'lucid_told',
    // lucid_brief (2026-11-18, live scratch ask "What does LUCID reckon needs me today?"): the office brief is quox's own
    // read, so the turn gate no longer refuses it and sends the person's day through a delegation to lucid.
    'lucid_brief',
    // LI-4 (2026-11-17): feedback on an insight files ONE approval card; the person's approval records it as theirs.
    'lucid_insight_feedback_request',
    // LI-4 (2026-11-20, free-org ask "switch on goal ranking" answered "no such switch"): the Herald's Pro switches,
    // read with the plan words; a change files ONE approval card (refused plainly without the plan or an admin).
    'lucid_settings',
    'delegate_to_agent', 'orchestrate_objective', 'get_objective_results', 'save_as_workflow',
    // CONTACTSQ P0: read-only, masked cards/greetings only (never raw identifiers).
    // contacts_find leaves quox (v19 cap room for contacts_count; contacts_search covers name lookups).
    'contacts_brief', 'contacts_count', 'contacts_list', 'contacts_add', 'contacts_search', 'contacts_dial', 'contacts_send',
    // CONTACTSQ P8B: one-approval batches + the contact open in the dashboard.
    'contacts_dial_batch', 'contacts_send_batch', 'contacts_focus',
    // CONTACTSQ P5: propose a fact (lands for human review, ungated: reaches no one) and read confirmed context (approval-gated lease).
    'contacts_propose_fact', 'contacts_context',
    // CONTACTSQ P2: channel policy lookup + live objection capture (reduces reach only, ungated).
    'contacts_best_channel', 'contacts_record_objection',
    // CONTACTSQ P3: interaction history (refs only) + record-only touchpoint log (ungated, reaches no one).
    'contacts_timeline', 'contacts_log_touchpoint',
    'create_inbox_item', 'create_workflow', 'send_notification',
    // ORG-DIRECTORY — read-only org/division/team enumeration for the caller
    'org_directory',
    // BLAST-RADIUS-P2 — self/other-agent governed blast-radius check, read-only
    'reach_agent',
    'list_workflows', 'get_workflow', 'update_workflow', 'delete_workflow',
    'execute_workflow', 'list_executions', 'get_execution',
    'activate_workflow', 'deactivate_workflow', 'list_schedules',
    'list_approvals', 'approve_request', 'deny_request',
    // Read-only public page reader (assertSafeEgressHost on every hop, untrusted-content notice); D3 offers it when the user's message holds a URL.
    'web_read',
    // VULCAN 2026-11-12: the governed GET for org-allowlisted URL prefixes, BESIDE web_read (never replacing it). D3 routes
    // one way: an allowlisted URL gets web_fetch_allowlisted and web_read leaves the offer; any other URL keeps web_read.
    'web_fetch_allowlisted',
    'query_envelopes', 'get_envelope_chain', 'list_evidence', 'validate_workflow',
    'import_n8n_workflow', 'deploy_template',
    // X-PLUGIN P2: the quox x CLI executes as the orchestrator; the x_*
    // writes only file HITL cards, so the grant is draft-not-publish.
    // x_budget_status left quox's grant in QUOXON-PROOF v16 for Default-hat cap room (proof_status);
    // `quox x status` via quox_cli reaches it, and the X publishing hat keeps the tool.
    'x_post', 'x_thread', 'x_delete',
    // QUOXON-AGG quox#900: named aggregate reads. x_like / x_repost left quox's grant for the
    // Default-hat cap room (they stay on the X publishing hat; `quox x` via quox_cli reaches them).
    'objective_counts', 'voice_calls', 'voice_numbers',
    // voice_identities (2026-11-12, proof voice/chatgen-voice-identities-list): caller number -> user mappings, masked.
    'voice_identities',
    // OBJECTIVES-CHAT: an objective's envelope ids + WARD receipt status (on demand on the Default hat, routed by D3).
    'objective_evidence',
    // QUOXPROPOSALS-CHAT: the org's decision proposals (QuoxProposals), read-only (on demand on the Default hat, routed by D3).
    'proposals_list', 'proposals_show', 'proposals_receipts',
    // QINTEL-R2 chat rung: the org's opportunities (list ranked, show with history), read-only (on demand on the Default
    // hat, routed by D3). Qualifying, promoting and every other lifecycle verb stay a person's act in the CLI.
    'opportunities_list', 'opportunities_show',
    // SCOUT-OUTCOMES quox#1917: the org's outcome measurements (measurable goals: baseline, readings, a person's verdict),
    // read-only (on demand on the Default hat, routed by D3). Define, record and resolve stay in the CLI.
    'outcomes_list', 'outcomes_show',
    // QINTEL-R3 slice 2: the org's intelligence model (watch targets, one target's brief), read-only, inert-data digests
    // (on demand on the Default hat, routed by D3).
    'intel_targets', 'intel_target_brief',
    // QINTEL-P1 slice 2: the org's own lens library (list, one lens with its versions), read-only, inert-data digests
    // (on demand on the Default hat, routed by D3). Adding and editing are the slice 3 writes below.
    'lens_library_list', 'lens_library_show',
    // QINTEL-P1 slice 3: a person makes and changes their own lens by chat. WRITES on the lens library store as the
    // person of the turn (live membership, live role for the owner/admin override). lens_library_add is policy-mediated
    // like quoxplan_create_stream (no card of its own); lens_library_edit is ALWAYS-PROPOSE (a person approves a card,
    // approvalGate AGENT_ALWAYS_PROPOSE_TOOLS). Withheld on read turns, blocked in plan mode, offered by the D3
    // lens-library-write route.
    'lens_library_add', 'lens_library_edit',
    // QINTEL-R3 slice 3: chat makes the intelligence-model changes a person makes with `quox intel`, as the person of the
    // turn (live membership), on the same store. The adds (target, state, hypothesis, evidence, prediction) are
    // policy-mediated like lens_library_add; reassess and resolve rewrite a shared judgement, so they are always-propose
    // (approvalGate.js). Withheld on read turns, blocked in plan mode, offered by the D3 intel-write route.
    'intel_target_add', 'intel_observe', 'intel_hypothesis_add', 'intel_evidence_add', 'intel_predict',
    'intel_hypothesis_reassess', 'intel_prediction_resolve',
    // QINTEL undo (owner card 01M86TPTJZ779ARWJY4K3X775W): intel_withdraw takes back the person's OWN add (an appended
    // withdrawal, never an edit); policy-mediated like the adds, anyone else's record refused. Same gating as the adds.
    'intel_withdraw',
    // QINTEL R5 chat rung: QuoxReports. reports_list / reports_show are reads (on demand on the Default hat, inert-data
    // digests); reports_generate appends ONE report built from reads, policy-mediated (no card): a per-kind input
    // allowlist, a per-org rate cap, generated_by the turn's person or the agent. Withheld on read turns, blocked in plan
    // mode, offered by the D3 reports-generate route.
    'reports_list', 'reports_show', 'reports_generate',
    // QINTEL-Q6: proposals_draft FILES a pending quoxplan_handoff proposal for a person to decide (never decides);
    // gated like hat_propose_switch: no approval card of its own, withheld on read turns, blocked in plan mode.
    'proposals_draft',
    // QUOXPROPOSALS P3 rung 2: proposals_from_seo FILES one pending SEO remediation proposal (same core as
    // POST /api/v1/proposals/from-seo) for a person to decide; gated exactly like proposals_draft, plus the quoxseo licence.
    'proposals_from_seo',
    // QINTEL proposals loop piece 4 (VULCAN 2026-11-27): proposals_request_decision FILES a decision request card bound to
    // the proposal's revision and round; a person (owner or admin) decides it by approving the card. Chat never decides.
    // Always-propose (approvalGate.js), withheld on read turns, blocked in plan mode, offered by the D3 decide-request route.
    'proposals_request_decision',
    // quox#908 (owner 2026-10-14): reads evicted for Default-hat cap room come back as the Default
    // hat's on_demand_reads (D3 offers them per question; they do not count toward the 128).
    'grafana_dashboards', 'security_check_policy', 'security_get_engagement', 'security_list_findings',
    // quox#1505: an engagement's WARD witness verdict (the same code as `quox engagement verify`), Default on_demand_reads.
    'security_verify_engagement',
    'calibration_self_audit', 'agh_chain_leaderboard', 'x_budget_status', 'contacts_resolve', 'contacts_find', 'contacts_handoffs',
    // quox#908 browser lane: qlarity read tier (never qlarity_eval), offered by the D3 browser route.
    'qlarity_open', 'qlarity_inspect', 'qlarity_close',
    'compliance_posture', 'compliance_get_reports', 'compliance_list_jobs',
    // quox#911 / #909: purpose-named reads for the D3 purpose rows (Default on_demand_reads).
    'ward_query_entries', 'ward_verify_chain', 'loop_sessions', 'loop_suggest',
    // QLOOP chat-halt (2026-10-26): orchestrate_objective is on quox, so the governed halt is too (always files the card).
    'loop_halt',
    // Proof run 2026-10-14 (notes lane): NotesQ reads (Default on_demand_reads, offered by the D3 notes routes).
    'notesq_health', 'notesq_history', 'notesq_related', 'notesq_suggest_links',
    // Proof run 2026-10-15 (calendar lane): Calendar-Q reads (Default on_demand_reads, offered by the D3 calendar routes).
    'calendar_overlay', 'calendar_clashes', 'calendar_schedules_overview', 'calendar_changes', 'calendar_prep', 'calendar_brief_input',
    // Proof blitz 2026-10-15 (code lane, quox#942): BOB's build reads, offered by the D3 bob-build route (writes stay with BOB).
    'bob_build_status', 'bob_build_history', 'bob_log_tail', 'bob_detect_repeated_failures', 'bob_preflight', 'bob_build_targets',
    // BOB-DEVSUITE 2026-10-28 (proof journey-bob-last-collector-build): verify_deploy is a READ; without it quox called a build healthy from the receipt alone.
    'bob_verify_deploy',
    'ssh_exec', 'fleet_status', 'docker_status', 'docker_extended',
    // HYPERION-NEXT P10: "is any hardware failing?" (stored bare-metal hardware reports, read only).
    'fleet_hw_read',
    // HYPERION-NEXT P10: "what hardware do I need to buy?" (the org's hardware parts list, read only).
    'fleet_hw_parts',
    'system_admin', 'network_check', 'proxmox_vms', 'proxmox_cluster_status',
    'proxmox_vm_action', 'security_audit', 'metrics_query',
    // grafana_dashboards left quox's grant in QUOXON-PROOF v16 for Default-hat cap room
    // (security_list_engagements); metrics/insight/janus agents and the DevOps hats keep it.
    'gemini_image_generate', 'alerts_manage',
    'execution_intelligence', 'codebase_query',
    // QUOXIFY pass 2 (DEVSUITE phase 15): Slots is an ADDRESSING primitive,
    // so the orchestrator gets its tools rather than a Slots persona (owner
    // decision, note #2843). This is what lets QUOX steer a working session
    // by durable address instead of needing to know which session is live.
    // slot_assign is approval-gated in the tool itself: pool curation is an
    // admin action and the route's admin gate lets service callers through.
    'slot_list', 'slot_say', 'slot_read', 'slot_assign',
    // QUOXON lane S: create / attach on the user's own request (no approval card: the
    // request is the authorization; refused on autonomous and scheduled turns).
    'slot_create', 'slot_checkout',
    // The terminal can do it directly: propose a slash command to the TUI (read-only, never executes).
    'terminal_suggest_command',
    // AGENT-OVERHAUL-2 — roadmap_list/roadmap_show/roadmap_stats grant
    // removed (archive readers over the retired roadmap-cli, 2026-07-25
    // cutover). quoxplan_* below is the live source of truth.
    'quoxplan_roadmaps', 'quoxplan_streams', 'quoxplan_stream_brief', 'quoxplan_notes',
    // QUOXPLAN-TERMINAL P18: the server schedule and critical path (`quox plan timeline`), granted wherever
    // quoxplan_stream_brief is. A read, org-gated like the rest.
    'quoxplan_timeline',
    // QUOXPLAN-TERMINAL (2026-11-08): the whole-roadmap brief (first reach for priorities / blocked / what next)
    // and free-text search, granted wherever quoxplan_stream_brief is. Reads, org-gated like the rest.
    'quoxplan_brief', 'quoxplan_search',
    // QUOXPLAN-TERMINAL (owner 2026-11-08): QuoxPlan follow-ups (server: action items), granted wherever
    // quoxplan_brief is. A read, org-gated like the rest; not the Action Tracker (action_list).
    'quoxplan_followups',
    // QINTEL 1b (2026-11-10): the full plan doc + version list, granted wherever quoxplan_stream_brief is. A read.
    'quoxplan_read_plan',
    // QUOXPLAN-P7 — governed writes over the same QuoxPlan corpus (notes,
    // status, phase ticks). Refuses quox-strategic (replica) writes and
    // COMPLETE transitions in-tool; see lib/quoxplanTools.js.
    'quoxplan_add_note', 'quoxplan_set_status', 'quoxplan_tick_phase',
    // QUOXPLAN-P7 — HITL-gated completion: files an owner approval instead
    // of setting COMPLETE directly; see lib/quoxplanTools.js.
    'quoxplan_request_complete',
    // QCX-3.3 — QuoxChat widget tools via MCP. quoxchat_simulate_message (a widget test-send)
    // left quox's grant in QUOXON-PROOF v15 for Default-hat cap room (files_plugin_list); the
    // tool is still defined and reachable through QuoxChat's own MCP surface.
    'quoxchat_read', 'quoxchat_search_knowledge',
    // VAULT-AUDIT P3.D1 — IMAP mailbox read via vault email_account credential
    'email_read',
    // VAULT-AUDIT P3.D3 — SMTP mailbox send via vault email_account credential
    'email_send',
    // VAULT-AUDIT P4.B — TLS certificate metadata via vault tls_cert credential
    'tls_cert_info',
    // VAULT-AUDIT P4.A-collector — SSH exec via vault ssh_key credential
    'remote_ssh',
    // VAULT-AUDIT P4.C — SQL query via vault database credential
    'db_query',
    // CommanderQ reachability tools (COMMANDERQ-P2, read)
    'noc_tool_outcomes', 'doneengine_readiness',
    'quoxlens_read', 'compliance_read', 'governance_read',
    // CommanderQ reachability tools (COMMANDERQ-P2, write — governance-gated)
    'quoxlens_accept_risk', 'quoxlens_apply', 'compliance_create',
    'compliance_update', 'governance_propose_policy', 'governance_change_policy',
    // QINTEL Phase 2a item 2: the QuoxLens Critic panel (multi-lens, run consensus), wherever quoxlens_apply is.
    'quoxlens_panel',
    // CommanderQ Plan-as-Artifact tools (COMMANDERQ-P5)
    'plan_artifact_create', 'plan_artifact_get', 'plan_artifact_diff',
    // CommanderQ commitment ledger tools (COMMANDERQ-P8)
    'commitment_create', 'commitment_list', 'commitment_resolve',
    // AQ-9H LADON Phase 2: the Phase 1a TEMPORARY commitments grant (add|list|show|request_transition) is REMOVED.
    // Ladon holds the commitments tools; quox hands an office ask to Ladon (turnToolSelection office-ask route).
    // Pinned absent by test/ladonRouting.test.js (Q-ORCH GW-P2 safe-kit rule). No confirm/done/drop tool exists.
    // calibration_self_audit and agh_chain_leaderboard left quox's grant (QUOXON-AGG, Default-hat cap room); the specialists keep them.
    // CommanderQ outcome-learned routing advisory (COMMANDERQ-P7)
    'delegation_router_advise',
    // CommanderQ contactability (COMMANDERQ-P9, deny-by-default; propose-only writes)
    'contactability_check', 'contactability_propose_optin', 'standing_watch_register',
    // CommanderQ outbound calls (COMMANDERQ-P10, deny-by-default intent + signed summary)
    'call_raise_intent', 'call_summarize_and_end', 'call_provider_readiness',
    ...MEMORY_TOOLS,
    // quox#1290: "delete my memories" must reach the memory delete. Without it the only delete tool on offer was
    // delete_workflow, and the model used that. memory_forget is held for approval by the destructive default gate.
    'memory_forget',
    ...SKILL_TOOLS,
    ...ACTION_TOOLS,
    // Owner decision A (2026-11-04): quox already holds the board writes, so it holds the read-only
    // analysis of the same board too. action-q keeps it. action_delegate stays off quox.
    'action_analyse',
    ...KNOWLEDGE_TOOLS,
    ...BRAIN_CAPTURE_TOOLS,
    ...BRAIN_EXPLORE_TOOLS,
    'brain_brief',
    // Proof mind/t3-brain-suggestions (2026-10-19): the brain's starter questions, a read like its brain_* siblings.
    // Offered as a delegation to cortex, quox answered from the knowledge implant instead and the read never ran.
    'brain_suggestions',
    // ONE-BRAIN Phase A2 (QuoxPlan #493) — unified recall across memory,
    // brain and execution wisdom.
    'recall',
    // QUOXON-PARITY lane E1 (#809, #810, #811): what the CLI reads, the orchestrator
    // reads. All read-only and org-scoped from the turn; the inbox_* and quoxseo_*
    // reads stay licence-gated per tool (TOOL_REQUIRES_PLUGIN), so an org without the
    // plugin gets an honest refusal, not data.
    'ward_verify', 'ward_status', 'standing_grants_list', 'safety_status', 'memory_history',
    // QUOXON-PROOF #864: inbox counts (inbox_pending is a capped page; this is the total).
    'inbox_stats',
    // #818: what a peer agent can do comes from the registry, not the model's guess.
    'agent_directory',
    // QUOXON-ENGINE lane N: no new grants here. The Default hat is at its 128-tool hard cap;
    // quox reaches the governed voice record through quox_cli (`quox voice calls`), and
    // turnToolSelection routes voice_calls / engagement / Qlarity reads wherever granted.
    'quoxseo_summary', 'quoxseo_issues', 'quoxseo_changes', 'quoxseo_urls',
    'inbox_accounts', 'inbox_zones', 'inbox_search', 'inbox_sync', 'inbox_report_latest',
    // Proof run 2026-10-15 (mail lane): the rest of the InboxQ READS (never move/rezone/block/create_folder or
    // the propose_* writes). Gated exactly like the inboxq agent: TOOL_REQUIRES_PLUGIN 'inboxq' at execute
    // (clear refusal when the org lacks it) plus the turn-level AI data sharing consent.
    'inbox_get', 'inbox_folders', 'inbox_proposals', 'inbox_blocked',
    // Proof blitz 2026-10-15 (receipts lane): AEE and VOLT evidence reads (Default on_demand_reads; certify / bundle writes stay with auditus).
    'aee_get_stats', 'aee_query_envelopes', 'volt_list_runs', 'volt_verify_run',
    // REL424-EVIDENCE (4.2.4 fresh-install proof): AOCL decisions are a core evidence read quox could only delegate
    // (Default on_demand_reads). governance_list_policies / governance_get_templates stay specialist-held (SITE-CLI
    // least-privilege ruling, pinned by turnToolSelection1064 / turnIntentReadPhrasing); ward_source_breakdown waits
    // for an org-scoped WARD read.
    'aocl_get_decisions',
    // PRESENCE-CHAT: who is online is people from the presence store (Default on_demand_read).
    'presence_list',
    // AWAY MODE slice 1: "what happened while I was away?" is the grouped away digest (Default on_demand_read).
    'away_digest',
    // Owner 2026-10-15 ("let Quox propose"): the propose tools only create one Approvals item (proposed:true,
    // applied:false); inbox_move/rezone/block/create_folder stay off quox.
    // quox#1514: inbox_propose_draft only queues a reply draft + one Approvals item (the held email_send); it never sends.
    'inbox_propose_block', 'inbox_propose_create_folder', 'inbox_propose_move', 'inbox_propose_draft',
  ],

  // QLLAMA P2: local model servers (Ollama, LM Studio, vLLM). Reads only in this phase; every change to a
  // machine is a later approval-gated tool. Nothing listed here that does not exist yet.
  // QLLAMA P4: + llama_hw (pushed telemetry, read) and the push-token writes, both always approval-gated
  // (AGENT_ALWAYS_PROPOSE_TOOLS); `quox llama token create|revoke` runs them as this agent.
  // QLLAMA P5: + llama_why (read, the host explainer over one probe + pushed telemetry).
  // QLLAMA P3: + llama_history and llama_top (reads over the inference_calls flight recorder).
  // QLLAMA P7: + llama_queue (read, the live admission queues per host pool).
  // CO P2: BRANDO, the brandq plugin's brand strategist. The six brand_* tools (lib/brandCanonTools.js; brand_record
  // writes only what the person stated or accepted; brand_create names a brand from the person's words) + platform memory, skill and knowledge. No rule-changing tool.
  // CO-P3b: SCRIBE, the contentq plugin's writer (every format, in the brand voice). Writes drafts and briefs and
  // reads the brand, the person's notes, SEO keywords and a cited page. Never content_queue, never x_*, never an
  // approve, grant or rule tool: scheduling, approval and publishing stay HERALD's and a person's.
  // CONTENT-OPS: + content_discard (SCRIBE owns drafts; one approval card through the shared gate, soft discard).
  scribe: ['content_brief', 'content_draft', 'content_edit', 'content_show', 'content_drafts', 'content_discard', 'brand_show', 'brand_check', 'brand_gaps',
    'notesq_search', 'notesq_read', 'quoxseo_opportunities', 'quoxseo_queries', 'web_read', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],
  // CO-P3: BRANDO may read a ContentQ draft and its brand receipt (content_show); drafting stays HERALD's.
  brando: ['brand_list', 'brand_show', 'brand_gaps', 'brand_check', 'brand_ingest', 'brand_record', 'brand_create', 'brand_history', 'content_show', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],
  // QLLAMA P8: + llama_bench (approval-gated, the fixed bench workload) and llama_benches (read, the kept results).
  // QLLAMA P4b: + llama_watch (read, the pushed hardware history over the last N minutes, summarised).
  qllama: ['llama_hosts', 'llama_status', 'llama_models', 'llama_ps', 'llama_hw', 'llama_watch', 'llama_token_create', 'llama_token_revoke', 'llama_fit', 'llama_warm', 'llama_unload', 'llama_pin', 'llama_pull', 'llama_rm', 'llama_why', 'llama_history', 'llama_top', 'llama_queue', 'llama_bench', 'llama_benches', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Network specialist
  cipher: ['ssh_exec', 'network_check', 'fleet_status', 'system_admin', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // DevOps specialist
  // quox#1293: the single-host Docker agent holds the read-only disk-usage read (docker system df), not just per-image sizes
  nova: ['box_health', 'ssh_exec', 'docker_status', 'docker_extended', 'docker_fleet_system_df', 'system_admin', 'fleet_status', 'execution_intelligence', 'codebase_query', 'create_workflow', 'send_notification', 'list_workflows', 'execute_workflow', 'list_executions', 'activate_workflow', 'deactivate_workflow', 'import_n8n_workflow', 'deploy_template', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Proxmox specialist
  atlas: [
    // DEV-SERVERS chat: read-only dev server views (registry, doctor, skill pack, sessions list).
    'dev_servers_list', 'dev_server_doctor', 'dev_skills_status', 'dev_sessions_list',
    'ssh_exec', 'proxmox_read', 'proxmox_vm_action',
    'proxmox_vm_snapshot', 'proxmox_vm_clone', 'fleet_status',
    // HYPERION-NEXT P10: fleet_hw_read (and fleet_hw_parts) are NOT here: atlas is at its owner-approved 17 own-tool cap
    // (proxmoxReadMerged.test.js); hardware questions route to quox/beacon, which hold them.
    // DEVFLEET-P10: the disposable VM pool (host commands still ride ssh_exec's standing grant / HITL).
    'proxmox_pool_lease', 'proxmox_pool_release', 'proxmox_pool_configure',
    // DEVFLEET-P15: rehearsal twins (approve with proof). Verdict is proxmox_read view=rehearsal.
    'proxmox_rehearse',
    // DEVFLEET-DOCTOR: VM diagnosis (its own verb: the 'diagnose' intent).
    'proxmox_vm_doctor',
    // DEVFLEET-READ: every other Proxmox read is proxmox_read view=...; the old read tools stay
    // defined but are not granted here (entity reads opt out via primary_grant:false).
    // mikrotik_dhcp_find_free_ip is granted dynamically via mikrotik.json's
    // also_grant (entityToolLoader.js) — HYPERION creates VMs most often and
    // needs to know what's free before assigning a static IP, granted
    // directly rather than via delegate_to_agent (only quox holds that tool;
    // see AGENT-OVERHAUL note #2446) — not hardcoded here so it stays
    // license-gated the same as every other mikrotik tool.
    'create_inbox_item', 'send_notification',
    ...MEMORY_TOOLS,
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS
  ],

  // Security specialist — browser tools for security verification (W2-6)
  sentinel: ['ssh_exec', 'remote_ssh', 'security_audit', 'ssl_certificates', 'tls_cert_info', 'fleet_status', 'network_check', 'execution_intelligence', 'codebase_query', 'create_inbox_item', 'send_notification', 'browser_navigate', 'browser_screenshot', 'browser_extract', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Monitoring specialist — browser tools for dashboard scraping (W2-6)
  metrics: ['ssh_exec', 'metrics_query', 'alerts_manage', 'grafana_dashboards', 'fleet_status', 'execution_intelligence', 'create_inbox_item', 'send_notification', 'browser_navigate', 'browser_screenshot', 'browser_extract', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Uptime/availability — browser tools for health screenshots (W2-6)
  beacon: ['ssh_exec', 'fleet_status', 'fleet_hw_read', 'fleet_hw_parts', 'network_check', 'execution_intelligence', 'create_inbox_item', 'send_notification', 'browser_navigate', 'browser_screenshot', 'kuma_status', 'kuma_board', 'kuma_down', 'kuma_incidents', 'kuma_diagnose', 'kuma_coverage', 'kuma_coverage_propose', 'kuma_list_monitors', 'kuma_get_monitor', 'kuma_monitor_add', 'kuma_monitor_edit', 'kuma_monitor_pause', 'kuma_monitor_resume', 'kuma_monitor_wire_alerts', 'kuma_monitor_delete', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS, 'kuma_sla_report', 'kuma_sla_verify', 'kuma_sla_list', 'kuma_maintenance_list', 'kuma_maintenance_open', 'kuma_maintenance_end', 'kuma_status_incident_draft', 'kuma_status_incident_publish', 'kuma_status_incident_resolve', 'kuma_hook_connect'],

  // Research (limited tools).
  // QINTEL-3: SCHOLAR researches through the governed web tools (provenance gate + quox.research.* envelopes), not native search.
  scholar: ['web_search', 'web_read', 'fleet_status', 'network_check', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // CORTEX — the second-brain front door (CortexDock). Still deliberately
  // tiny and hand-picked — no ssh/infra grants, no full SKILL_TOOLS catalog
  // (skills_list/skill_view/skill_manage are Toolsmith/Quartermaster's
  // domain, not Cortex's) — but ONE-BRAIN Phase C (QuoxPlan #493) widens it
  // from a single-tool stub to the actual second-brain surface: `recall`
  // (unified dedup across memory+brain+wisdom, ONE-BRAIN A2) as the default
  // first call, quoxbrain_search/memory_search/session_search for narrower
  // lookups, and memory_save/entity_note/memory_update so Cortex can capture
  // and correct, not just retrieve.
  // QORTEX-VNEXT P5: brain_view is Cortex's (the orchestrator delegates; its Default hat is at the 128 cap).
  cortex: [...KNOWLEDGE_TOOLS, 'brain_suggestions', 'brain_brief', ...BRAIN_EXPLORE_TOOLS, 'brain_view', ...BRAIN_CAPTURE_TOOLS, 'brain_garden_apply', 'brain_tags_apply', 'recall', ...MEMORY_TOOLS, 'memory_forget', 'session_search'],

  // GitHub operations (connector tools are resolved via bridge, listed here for documentation)
  // DEVSUITE-CLARIFY Phase 3 dogfood grant: VULCAN is Quox's existing code/
  // scripts/dev specialist (forge.json: "code_analysis", "syntax_checking",
  // "script_execution") and the closest live analog to Bob, DEVSUITE-HUB's
  // not-yet-built dev-suite agent, which the plan names as QLarity's intended
  // consumer. Verifying what a build actually looks like/logs/renders is a
  // natural extension of forge's existing code-review remit, so it gets the
  // qlarity_* tools first rather than a broader grant with no built consumer
  // yet. See lib/qlarityTools.js.
  forge: ['ssh_exec', 'codebase_query', 'create_inbox_item', 'send_notification', 'qlarity_open', 'qlarity_request_origin', 'qlarity_inspect', 'qlarity_eval', 'qlarity_close', 'github_create_pull_request', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // QUOXIFY pass 1 (DEVSUITE phase 14). Two new dev-suite identities. Neither
  // invents a backend: both are a delegation wire onto tools that already
  // exist and are already governed, which is exactly what the quoxification
  // audit said the AGENTIC gap was (note #2842: "the conversational access
  // the owner named is a thin identity+delegation wire away").
  //
  // NUCLEUS: the codebase cartographer. codebase_query is RepoBrain, which
  // has been the cheap way to answer "where is X" for a while but only ever
  // had a CLI and a tool, never someone to ask.
  // BLAST-RADIUS-P2: fulfils the 'blast_radius' capability declared in
  // src/config/agentRegistry.js (nucleus.capabilities) — previously a
  // capability with no backing tool.
  nucleus: ['codebase_query', 'reach_agent', 'create_inbox_item', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // LOOP-Q: the running-loop conductor. Read the witnessed turns, and propose
  // a halt through the approval gate. Deliberately NOT given ssh_exec or any
  // build tool: its whole job is to reason about a loop and escalate, not to
  // reach onto the host itself.
  // LUCID: situational awareness. Two read-only tools; any measure that changes
  // something goes through an approval, never through this agent.
  lucid: ['lucid_situation', 'lucid_item', 'box_health', 'lucid_goals', 'lucid_propose_goal', 'lucid_brief', 'lucid_insights', 'lucid_told', 'lucid_insight_feedback_request', 'lucid_settings', 'create_inbox_item', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // QUOXIDENTITY AS-12 (docs/OCULUS_AGENT_CONTRACT.md, QUOXON + VULCAN reviewed): OCULUS observes a person's sessions
  // and raises what needs them. This list is the AUTHORIZATION ceiling, exactly the contract's granted tools that
  // exist today: reads, plus two capped writes. No MEMORY_TOOLS / SKILL_TOOLS / KNOWLEDGE_TOOLS spread, no approve,
  // answer, resolve, hitl_item_* write, slot curation, build dispatch, run-request decide, quox_ask, fleet or shell
  // tool. lib/oculusGuard.js (inside executeTool) enforces the run mode (person-held only), holder-scoped reads,
  // slot_say to oculus or hitl only, and the create_inbox_item caps. Any new write here needs a fresh VULCAN review.
  // The module-wide DECISION-LABELS terminal offer (terminal_suggest_command, appended below) is refused for oculus by
  // that gate: OCULUS never puts a command in front of a person's terminal. Pinned by test/oculusAgent.test.js.
  oculus: [
    'lucid_situation', 'lucid_item', 'lucid_brief',
    'dev_sessions_list',
    'slot_list', 'slot_read',
    'hitl_queue', 'hitl_item',
    'bob_build_status', 'bob_build_history',
    'quoxplan_streams', 'quoxplan_notes',
    // AWAY MODE slice 1: OCULUS answers "what happened while I was away?" from the grouped digest (read).
    'away_digest',
    'create_inbox_item', 'slot_say',
  ],

  // MCP-BOUND: read-only agents for external MCP clients over QuoxMCP (Claude Desktop, Codex). Each list is the
  // AUTHORIZATION ceiling, named one by one: fleet, metrics, evidence, memory, brain, skills-catalogue and approvals
  // READS only. No MEMORY_TOOLS / SKILL_TOOLS / KNOWLEDGE_TOOLS spread, no exec, no write, no approve or deny, no
  // workflow run, no delegation. Not chat-delegable (no agentDelegator route, not in quox.canDelegateTo). The universal
  // floor caveat applies unchanged: the resolver unions GOVERNANCE_TOOLS and TIER0_READ_TOOLS into every grant (quox#2184). MCP resources and prompts: none
  // (lib/mcpBoundAgent.js BOUND_AGENT_MCP_SCOPE). Pinned by test/mcpReaderAgentsGrant.test.js.
  'claude-desktop-reader': ['fleet_status', 'docker_status', 'proxmox_vms', 'metrics_query', 'query_envelopes', 'get_envelope_chain', 'list_evidence', 'memory_search', 'quoxbrain_search', 'skills_list', 'list_approvals'],
  'codex-reader': ['fleet_status', 'docker_status', 'proxmox_vms', 'metrics_query', 'query_envelopes', 'get_envelope_chain', 'list_evidence', 'memory_search', 'quoxbrain_search', 'skills_list', 'list_approvals'],

  'loop-q': ['loop_sessions', 'loop_turns', 'loop_halt', 'loop_suggest', 'objective_get', 'objective_checkpoints_pending', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // INBOXQ: the inbox chief of staff (INBOXQ_AGENT_DESIGN.md). Read tools are
  // free. The DIRECT-EXECUTE tools (inbox_move/inbox_rezone/inbox_block/
  // inbox_create_folder) act immediately on the authenticated user's command,
  // through the SAME instant human-authoritative handlers the dashboard buttons
  // use — no proposal, no second approval (owner 2026-10-02,
  // feedback-direct-user-action-is-authorization). The inbox_propose_* tools
  // stay in the surface for a future autonomous/scheduled worker with no human
  // in the loop. No send/reply/delete/read-flag tool exists here by design
  // (control panel, not a mail client).
  inboxq: [
    'inbox_accounts', 'inbox_zones', 'inbox_sync_status', 'inbox_waiting', 'inbox_folders', 'inbox_folder_tree', 'inbox_search', 'inbox_sync', 'inbox_get',
    'inbox_proposals', 'inbox_blocked', 'inbox_report_latest',
    'inbox_move', 'inbox_rezone', 'inbox_block', 'inbox_create_folder',
    'inbox_watch_create', 'inbox_watch_list', 'inbox_watch_set_active', 'inbox_watch_delete',
    'inbox_propose_move', 'inbox_propose_rezone', 'inbox_propose_block', 'inbox_propose_create_folder', 'inbox_propose_draft',
    'contacts_resolve', 'contacts_find', 'contacts_search', 'contacts_best_channel', 'contacts_record_objection',
    'contacts_timeline', 'contacts_log_touchpoint', 'contacts_propose_fact', 'contacts_brief', 'contacts_count',
    // VAULT-OAUTH P4: connect my Gmail/iCloud/Outlook/Fastmail/Slack/GitHub by chat (lib/connectChatTools.js). A one-time link for
    // the person of THIS turn only (verified turn record, never input); no secret field; connect_status reads its state.
    'connect_link', 'connect_status',
    ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS,
  ],

  // NOTESQ: the notes assistant. Every tool calls the ONE shared in-process
  // notesqCall boundary (lib/notesq/call.js), the same function the governed
  // HTTP routes use. Writes execute on the authenticated user's direct command
  // and are revision-backed (notesq_history/notesq_restore undo them).
  notesq: [
    'notesq_search', 'notesq_list', 'notesq_read', 'notesq_related', 'notesq_history', 'notesq_suggest_links', 'notesq_health', 'notesq_research',
    'notesq_create', 'notesq_update', 'notesq_tag', 'notesq_restore', 'notesq_delete',
    ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS,
  ],

  // QUOXON-ADV (2026-10-13): plugin/core agents whose JSON declares tools but had no entry here
  // resolved to the custom-agent floor, so on every provider they answered "no tools are connected".
  // Each list is the agent's own declared tools (calendar-q.json, gitq.json). calendar_* stay gated
  // by TOOL_REQUIRES_PLUGIN 'calendar-q'; gitq stays gated by AGENT_REQUIRES_PLUGIN 'github'.
  'calendar-q': [
    'calendar_agenda', 'calendar_coverage_status', 'calendar_event_get', 'calendar_layers_list', 'calendar_changes',
    'calendar_overlay', 'calendar_clashes', 'calendar_schedules_overview', 'calendar_prep', 'calendar_brief_input',
    'calendar_followup_propose', 'calendar_event_propose', 'calendar_event_create', 'calendar_reconcile',
    // VAULT-OAUTH P4: connect my Gmail/iCloud/Outlook/Fastmail/Slack/GitHub by chat (lib/connectChatTools.js). A one-time link for
    // the person of THIS turn only (verified turn record, never input); no secret field; connect_status reads its state.
    'connect_link', 'connect_status',
    ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS,
  ],
  gitq: [
    'vault_types', 'vault_list', 'vault_test', 'vault_connect_guide', 'codebase_query',
    ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS,
  ],
  // SESHA, liaison to live sessions: read-only session views on the chat path (slot_say stays out:
  // speaking into a session is the voice worker's governed path, not a chat side effect).
  sesha: ['slot_list', 'slot_read', 'loop_sessions', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // CONTACTSQ: the contacts assistant. Every contacts_* tool (masked cards
  // only; dial/send are approval-gated at the governed boundary). ContactsQ is
  // FREE in Core with no licence, so NO AGENT/TOOL_REQUIRES_PLUGIN entry (the
  // tools are also held by quox/inboxq/action-q).
  contactsq: [
    'contacts_resolve', 'contacts_find', 'contacts_search', 'contacts_best_channel', 'contacts_timeline', 'contacts_context',
    'contacts_log_touchpoint', 'contacts_record_objection', 'contacts_propose_fact',
    'contacts_brief', 'contacts_count', 'contacts_list', 'contacts_add', 'contacts_handoff', 'contacts_handoffs',
    'contacts_dial', 'contacts_send', 'contacts_dial_batch', 'contacts_send_batch', 'contacts_focus',
    ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS,
  ],

  // AQ-9H LADON Phase 2 (plan v6.2 section 3.6): Ladon, the AssistantQ chief of staff. This list is the
  // CEILING; the authorization set is computed from it (hatManifest), never from the per-turn offer.
  // Deliberately NO ...MEMORY_TOOLS / ...SKILL_TOOLS spread (A19: injected mail must not write memory or a
  // skill), so the reads are named one by one. ABSENT on purpose, pinned by test/ladonGrant.test.js:
  // email_send, calendar_event_create|propose, contacts_dial|send(_batch) (outward effects); inbox_move|
  // rezone|block|create_folder (direct mail effects; by attenuation InboxQ cannot run them for Ladon either);
  // commitments confirm|done|drop (human only, no such tool exists); quox_cli, quox_cli_write (a parallel
  // path to every write leaf, approvals approve included); memory_save|update|forget, entity_note,
  // skill_manage, session_search. The governance floor (hat_*) is unioned in by the resolver.
  // Ladon's own tools (ladon_brief, ladon_review, ladon_delegations, ladon_debrief) land with
  // the phases that define them; ladon_prep (Phase 6, a read) is here. Not licence-gated server-side yet: each member read keeps its own
  // TOOL_REQUIRES_PLUGIN gate (inbox_* needs inboxq, calendar_* needs calendar-q).
  ladon: [
    // Commitments: reads, the bounded explicit capture, and proposals (each files a card or a proposed row).
    'commitments_list', 'commitments_show', 'commitments_add', 'commitments_propose', 'commitments_request_transition',
    // Inbox reads, the watch (a bounded reversible write) and proposals only.
    'inbox_get', 'inbox_search', 'inbox_stats', 'inbox_zones', 'inbox_pending', 'inbox_proposals', 'inbox_report_latest',
    'inbox_watch_list', 'inbox_accounts', 'inbox_watch_create',
    'inbox_propose_move', 'inbox_propose_rezone', 'inbox_propose_block', 'inbox_propose_create_folder', 'inbox_propose_draft',
    // Diary reads and the follow-up proposal (no event writes, no event proposals: owner 11.1.4).
    'calendar_agenda', 'calendar_changes', 'calendar_clashes', 'calendar_coverage_status', 'calendar_prep', 'calendar_brief_input',
    'calendar_layers_list', 'calendar_overlay', 'calendar_schedules_overview', 'calendar_event_get',
    'calendar_followup_propose',
    // Tracker: read, and one bounded add.
    'action_list', 'action_add',
    // Notes: reads only.
    'notesq_list', 'notesq_read', 'notesq_search', 'notesq_related',
    // People: masked reads and the touchpoint record; no reach tools.
    'contacts_find', 'contacts_search', 'contacts_resolve', 'contacts_context', 'contacts_timeline', 'contacts_best_channel',
    'contacts_brief', 'contacts_log_touchpoint',
    // LUCID situational awareness (reads).
    'lucid_goals', 'lucid_situation', 'lucid_brief',
    // Ladon's own reads. Phase 6 slice 2: the person's durable hand-offs (lib/ladon/delegations.js), no external effect.
    'ladon_delegations',
    // Ladon's own reads. Phase 6: meeting prep for one occurrence (lib/ladon/prep.js), cited, no model call.
    'ladon_prep',
    // Phase 6 slice 3: meeting notes to PROPOSED commitments only (lib/ladon/debrief.js); never open, no task, no watch.
    'ladon_debrief',
    // Phase 7 slice 1: the person's daily close and weekly review, composed only from receipts (lib/ladon/reviewService.js).
    'ladon_review',
    // VAULT-OAUTH P4: connect my Gmail/iCloud/Outlook/Fastmail/Slack/GitHub by chat (lib/connectChatTools.js). A one-time link for
    // the person of THIS turn only (verified turn record, never input); no secret field; connect_status reads its state.
    'connect_link', 'connect_status',
    // Knowledge and self reads (no write kit).
    'memory_search', 'quoxbrain_search', 'quoxbrain_read', 'skills_list', 'skill_view', 'time_now', 'quox_command_lookup',
    // Delegation. The bound is per-hop attenuation, always on (A20): a child gets Ladon's grant intersected with its
    // own plus the read floor, so delegating never raises rights. The roster in entities/assistants/ladon.json
    // (inboxq, calendar-q, action-q, notesq, contactsq) binds ONLY while DELEGATION_ROSTER_ENFORCE is on (off by default).
    'delegate_to_agent',
  ],

  // Quick-fire GitHub issue filer (chat/Discord/Telegram port of the terminal-only
  // gripe skill). No ssh_exec/codebase_query — by design it doesn't investigate,
  // it just files. GitHub tools themselves are resolved via the connector bridge
  // (see CONNECTOR_FAMILIES below), this is only the native tool grant.
  gripe: ['create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // DEVSUITE-HUB Phase 4 — the Dev Suite's own agent (DevServersHub right
  // sidebar). bob_* tools are native (lib/bobTools.js); github_create_issue
  // is resolved via the connector bridge (see CONNECTOR_FAMILIES below),
  // same as gripe's grant, not listed here. Pull-only: no scheduled trigger
  // anywhere in this tool set.
  // QUOXIFY pass 2: BOB could read everything about a build and do nothing
  // about it. bob_dispatch_build is HITL-gated and can only NAME a target the
  // host already registered; the executor stays deterministic, BOB is its
  // agent layer. slot_* lets it address a working session by name.
  // BLAST-RADIUS-P2: reach_agent added — a deploy-verification agent
  // benefits from checking what an agent it's diagnosing can actually reach.
  bob: ['dev_servers_list', 'dev_server_doctor', 'dev_skills_status', 'dev_sessions_list', 'bob_build_status', 'bob_build_history', 'bob_log_tail', 'bob_preflight', 'bob_verify_deploy', 'bob_detect_repeated_failures', 'bob_mark_build_outcome', 'bob_build_targets', 'bob_dispatch_build', 'reach_agent', 'slot_list', 'slot_say', 'slot_read', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Analysis
  // QINTEL Phase 3 item 4 (2026-11-12): PRISM is the Analyst. It weighs what the Researcher returned against the plan or
  // stream it bears on, and checks claims about Quox against the code. No web tools: reads stay with the research agents.
  prism: ['fleet_status', 'system_admin', 'execution_intelligence', 'save_as_workflow', 'create_inbox_item', 'send_notification',
    'quoxplan_read_plan', 'quoxplan_stream_brief', 'quoxplan_brief', 'quoxplan_search', 'quoxplan_followups', 'quoxplan_timeline', 'codebase_query',
    // QINTEL Q2 item 4 (2026-11-17): Analyst reads. Check a finding against what the brain holds and against an
    // objective's evidence. All four are classed reads; pinned in test/prismAnalystGrant.test.js.
    'brain_check', 'brain_context', 'brain_why', 'objective_evidence',
    ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Visualization. alerts_manage granted directly — INSIGHT's own system
  // prompt lists "manage alert rules and notification channels" as a core
  // responsibility but never had the tool (overnight tooling-gap pass,
  // 2026-08-08); already proven live via METRICS.
  insight: ['metrics_query', 'grafana_dashboards', 'alerts_manage', 'fleet_status', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Core introspection — TRUST-GATE 1.18d: execution_intelligence (mirror_index/
  // implant_detail/engine_health/search_wisdom) was missing from COREY's real
  // tool list despite her persona claiming Mirror introspection as her core job.
  corey: ['execution_intelligence', 'fleet_status', 'system_admin', 'codebase_query', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Spatial observation (HORUS — The All-Seeing Eye)
  horus: ['spatial_search', 'health_scan', 'guided_tour', 'fleet_status', 'create_inbox_item', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Compliance intelligence specialist (AUDITUS)
  auditus: [
    'compliance_posture', 'compliance_generate_report', 'compliance_get_reports',
    'compliance_schedule_job', 'compliance_list_jobs', 'compliance_cancel_job',
    'volt_list_runs', 'volt_verify_run', 'volt_certify_run', 'volt_create_bundle',
    'ward_verify_chain', 'ward_query_entries', 'ward_source_breakdown',
    'aee_query_envelopes', 'aee_get_stats', 'aocl_get_decisions',
    'governance_list_policies', 'governance_get_templates',
    // QUOXON proof receipts/governance-policy-history (2026-11-08): quox delegated policy history to auditus, which lacked the read.
    'governance_read',
    // TRUST-LAYER AUDITUS-B: AUDITUS owns the trust-layer audit. Reads: run history/score and the served key set; the run
    // stores + witnesses a run (a write, WRITE_NAMES in turnToolSelection.js). quox holds none: it delegates here.
    'trust_audit_history', 'trust_keys_list', 'trust_audit_run',
    'create_inbox_item', 'send_notification',
    ...MEMORY_TOOLS,
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS
  ],

  // QA
  tester: ['ssh_exec', 'fleet_status', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // QuoxFlow workflow engine — has destructive tools gated by approval gates
  quoxflow: [
    'fleet_status', 'docker_status', 'system_admin',
    'proxmox_vms', 'proxmox_cluster_status',
    'proxmox_vm_action', 'ssh_exec', 'docker_extended',
    'create_inbox_item', 'send_notification',
    'memory_search',
    // VAULT-AUDIT P3.D1 — IMAP mailbox read via vault email_account credential
    'email_read',
    // VAULT-AUDIT P3.D3 — SMTP mailbox send via vault email_account credential
    'email_send',
    // VAULT-AUDIT P4.B — TLS certificate metadata via vault tls_cert credential
    'tls_cert_info',
    // VAULT-AUDIT P4.A-collector — SSH exec via vault ssh_key credential
    'remote_ssh',
    // VAULT-AUDIT P4.C — SQL query via vault database credential
    'db_query',
    // quoxflow#6 — read-only PromQL via the collector's PROMETHEUS_URL, so a
    // workflow reads metrics through the governed tool path instead of a raw
    // call node to a LAN address (which the engine's SSRF guard blocks).
    'metrics_query',
    // quox#1507: a workflow step posts a status line to a slot. Witnessed, posts as
    // service:agent:quoxflow for the run's org; slot curation (slot_assign) stays human.
    'slot_say',
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS
  ],

  // Image generation specialist (ImagesQ, MediaQ family — LLM-backed image tool serving as an agent until MediaQ goes beyond it)
  imagesq: ['gemini_image_generate', 'gemini_image_edit', 'gemini_image_describe', 'gemini_image_models', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Review & synthesis specialist (model-neutral, runs on the org's default model)
  // QINTEL 2a (2026-11-10): GEMINI is the Critic. It critiques through QuoxLens (single lens or a consensus panel), reads
  // the plan or stream it is judging, and checks claims against Quox's own code. Display name stays GEMINI until the
  // owner's rename lands with the next bundle re-sign.
  gemini: ['quoxlens_apply', 'quoxlens_panel', 'quoxlens_read', 'quoxplan_read_plan', 'quoxplan_stream_brief', 'codebase_query',
    // reads granted wherever quoxplan_stream_brief is (quoxplanBriefGrants)
    'quoxplan_brief', 'quoxplan_search', 'quoxplan_followups', 'quoxplan_timeline',
    'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Web research & verification specialist (model-neutral)
  perplexity: ['web_search', 'web_read', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // System continuity specialist
  keeper: [
    'backup_status', 'keeper_backup_create', 'keeper_backup_list',
    'keeper_backup_verify', 'keeper_restore', 'keeper_schedule_list',
    'keeper_update_check', 'keeper_update_start',
    'keeper_update_rollback', 'keeper_audit_log',
    'fleet_status', // read-only host inventory, so backup coverage asks can be compared against the host list
    'create_inbox_item', 'send_notification',
    ...MEMORY_TOOLS,
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS
  ],

  // Task management specialist
  'action-q': ['contacts_resolve', 'contacts_find', 'contacts_search', 'contacts_best_channel', 'contacts_record_objection', 'contacts_timeline', 'contacts_log_touchpoint', 'contacts_propose_fact', 'contacts_brief', 'contacts_count', ...ACTION_TOOLS, 'action_analyse', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS, 'execution_intelligence', 'org_directory'],

  // Web automation specialist
  'browser-q': [
    'browser_navigate', 'browser_screenshot', 'browser_extract',
    'browser_extract_table', 'browser_extract_schema', 'browser_extract_template',
    'browser_extract_links', 'browser_extract_metadata',
    'browser_click', 'browser_type', 'browser_wait', 'browser_scroll',
    'browser_fill_form', 'browser_select', 'browser_find_element', 'browser_analyze_forms',
    'browser_pdf', 'browser_download',
    'browser_lighthouse',
    'browser_new_tab', 'browser_switch_tab', 'browser_list_tabs',
    'browser_session_list', 'browser_session_close', 'browser_a11y_snapshot',
    'browser_verify', 'browser_trace_get', 'browser_target_describe',
    'browser_login', 'browser_save_cookies', 'browser_restore_cookies',
    'browser_record_start', 'browser_record_stop', 'browser_replay',
    'browser_sequence_save', 'browser_sequence_list', 'browser_sequence_load', 'browser_sequence_delete',
    'browser_video_start', 'browser_video_stop', 'browser_video_list', 'browser_video_delete',
    'browser_monitor_create', 'browser_monitor_list', 'browser_monitor_check', 'browser_monitor_delete',
    'browser_objective_create', 'browser_objective_plan', 'browser_objective_execute',
    // BROWSERQ P0-B: browser_objective_approve_step is NOT granted: an agent must never approve its own
    // paused step. A signed-in human approves via ScreenCap's approve-step route.
    'browser_objective_run', 'browser_objective_cancel',
    'browser_objective_list', 'browser_objective_get', 'browser_objective_save_sequence',
    ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS, 'execution_intelligence'
  ],

  // Docker fleet specialist
  dockeragent: [
    'docker_fleet_scan', 'docker_fleet_containers', 'docker_fleet_container_action',
    'docker_fleet_logs', 'docker_fleet_stats', 'docker_fleet_stacks', 'docker_fleet_system_df',
    'docker_status', 'docker_extended', 'ssh_exec', 'fleet_status',
    'create_inbox_item', 'send_notification',
    ...MEMORY_TOOLS,
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS
  ],

  // Workflow design specialist — canvas-only, no server-side workflow management tools
  weaver: [
    'memory_save', 'memory_search',
    // Knowledge-index — query on demand instead of injecting catalogs
    'wb_list_node_types', 'wb_get_node_schema',
    'wb_list_agents', 'wb_get_agent',
    'wb_search_templates', 'wb_list_plugins',
    // Canvas mutation — structural enforcement replacing markdown-fence parsing
    'wb_emit',
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS,
  ],

  // MikroTik network specialist (entity tools loaded dynamically)
  // bastionCapabilities.canExecute is false (netwatch.json): no shell tool in the grant, or a misrouted
  // host read becomes ssh_exec and an approval card (t1-network_routes, SITE-CLI 2026-10-17)
  netwatch: [
    'network_check', 'fleet_status',
    'create_inbox_item', 'send_notification',
    ...MEMORY_TOOLS,
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS
  ],

  // Tailscale mesh specialist (entity tools loaded dynamically via connector)
  meshnet: [
    'ssh_exec', 'network_check', 'fleet_status',
    'create_inbox_item', 'send_notification',
    ...MEMORY_TOOLS,
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS
  ],

  // TOOLSMITH Slice 3a + E — Script-Forge tool author
  toolsmith: [
    'toolsmith.validateDraft',
    'toolsmith.analyseDangerous',
    'toolsmith.generateSchema',
    'toolsmith.generateDocs',
    // AGENT-OVERHAUL phase 7: TOOLSMITH owns the tool lifecycle, including
    // auditing the health of the whole live tool surface.
    'tools_doctor',
    // Slice E: dual-surface sandbox run (chat + HTTP) — gated behind ENABLE_CODE_EXEC_TOOLS
    // because it executes arbitrary Python via scriptExecutor/dockerode.
    ...(process.env.ENABLE_CODE_EXEC_TOOLS === 'true' ? ['toolsmith.runScript'] : []),
    ...MEMORY_TOOLS,
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS,
  ],

  // QUARTERMASTER — catalog navigator / tool-discovery assistant
  quartermaster: [
    'search_catalog',
    'tool_inspect',       // steward: inspect any tool's contract + who uses it
    'agent_tools',        // steward: an agent's tool scope / roster coverage
    'roster_coverage',    // steward: whole-roster band view (thin/healthy/bloated) + loop-mode candidates
    'memory_save',
    ...KNOWLEDGE_TOOLS
  ],

  // ROADY — Strategic Roadmap Navigator. Was absent from this map, so it connected
  // with ZERO tools in Rooms (the owner watched it fail to help). Roadmap work maps
  // onto the action tracker + memory + knowledge; roadmap-cli itself is a host CLI,
  // not a collector tool, so it is not listed here.
  roady: [
    // AGENT-OVERHAUL-2 — roadmap_list/roadmap_show/roadmap_stats grant
    // removed (archive readers over the retired roadmap-cli, 2026-07-25
    // cutover). quoxplan_* below is the live source of truth.
    // QUOXPLAN-P4 — ROADY's rail lives inside QuoxPlan; give it read tools over
    // the QuoxPlan product roadmaps (separate dummy-data corpus)
    'quoxplan_roadmaps', 'quoxplan_streams', 'quoxplan_stream_brief', 'quoxplan_notes',
    // QUOXPLAN-TERMINAL P18: the server schedule and critical path (`quox plan timeline`), granted wherever
    // quoxplan_stream_brief is. A read, org-gated like the rest.
    'quoxplan_timeline',
    // QUOXPLAN-TERMINAL (2026-11-08): the whole-roadmap brief (first reach for priorities / blocked / what next)
    // and free-text search, granted wherever quoxplan_stream_brief is. Reads, org-gated like the rest.
    'quoxplan_brief', 'quoxplan_search',
    // QUOXPLAN-TERMINAL (owner 2026-11-08): QuoxPlan follow-ups (server: action items), granted wherever
    // quoxplan_brief is. A read, org-gated like the rest; not the Action Tracker (action_list).
    'quoxplan_followups',
    // QINTEL 1b (2026-11-10): the full plan doc + version list, granted wherever quoxplan_stream_brief is. A read.
    'quoxplan_read_plan',
    // QUOXPLAN-P7 — governed writes over the same QuoxPlan corpus (notes,
    // status, phase ticks). Refuses quox-strategic (replica) writes and
    // COMPLETE transitions in-tool; see lib/quoxplanTools.js.
    'quoxplan_add_note', 'quoxplan_set_status', 'quoxplan_tick_phase',
    // Overnight tooling-gap pass (2026-08-08) — ROADY's own persona already
    // claims "add new streams and phases"; these close that gap. Same
    // governed-proxy/AEE-witnessed pattern as the writes above.
    'quoxplan_add_phase', 'quoxplan_create_stream',
    // QINTEL 1b (2026-11-10): the loop in chat. Plan doc writes, stream field edits (depends_on, tier, tags, parent,
    // summary, name; never status) and follow-up writes, same governed proxy as above. quox delegates these here.
    'quoxplan_write_plan', 'quoxplan_update_stream', 'quoxplan_followup_add', 'quoxplan_followup_done',
    // QINTEL 1b: "critique the plan for X" runs the honesty-and-claims lens over the plan doc (bounded judgment run).
    'quoxlens_apply',
    // QINTEL Phase 2a item 2: the Critic panel (several lenses, run consensus) beside the single critique.
    'quoxlens_panel',
    // QUOXPLAN-P7 — HITL-gated completion: files an owner approval instead
    // of setting COMPLETE directly; see lib/quoxplanTools.js.
    'quoxplan_request_complete',
    ...ACTION_TOOLS,
    'create_inbox_item', 'send_notification', 'execution_intelligence',
    ...MEMORY_TOOLS,
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS
  ],

  // PRAXIS (QINTEL-PRAXIS, owner 2026-11-16): the Strategic Proposal Architect. Makes the evidence-backed case;
  // proposes, never decides, approves, executes or writes a plan. Its only proposal writes FILE a pending proposal
  // for a person to decide. The lens tools challenge its own draft before filing; delegate_to_agent hands research
  // or critique on (the child is held to this grant). No QuoxPlan write, no decide tool, no executor: pinned by
  // test/praxisGrant.test.js.
  praxis: [
    'proposals_draft', 'proposals_from_seo',
    'proposals_list', 'proposals_show', 'proposals_receipts',
    'quoxplan_read_plan', 'quoxplan_search', 'quoxplan_roadmaps', 'quoxplan_stream_brief',
    // Reads granted wherever quoxplan_stream_brief is (quoxplanBriefGrants / quoxplanFollowupsGrants pins).
    'quoxplan_brief', 'quoxplan_followups', 'quoxplan_timeline',
    'brain_context', 'brain_why', 'recall', 'notesq_search', 'notesq_read',
    'quoxseo_issues', 'spend_status', 'web_read',
    'quoxlens_apply', 'quoxlens_panel',
    'delegate_to_agent',
    ...MEMORY_TOOLS,
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS
  ],

  // SEER — QuoxSEO analyst. Read-only over the witnessed URL warehouse; no
  // site-change tools are granted (that is a later HITL phase).
  seer: [
    'quoxseo_summary', 'quoxseo_urls', 'quoxseo_changes', 'quoxseo_verify', 'quoxseo_opportunities', 'quoxseo_queries', 'quoxseo_issues', 'quoxseo_trends', 'quoxseo_inspection',
    ...MEMORY_TOOLS,
    ...SKILL_TOOLS,
    ...KNOWLEDGE_TOOLS
  ],

  // CORECOMM-UX #190 — the following agents were entirely absent from this map,
  // so they connected to the MCP with ZERO tools in Rooms. Seeded with a
  // domain-appropriate baseline from the shared bundles above; only tool
  // names already defined in TOOL_DEFS are used here (no aspirational tools
  // that only exist in agentRegistry.js/entity JSON without a real executor).

  // ARGUS — Wazuh SIEM specialist. The wazuh_* reads are real TOOL_DEFS entries over the collector's Wazuh backend
  // (lib/wazuhTools.js, lib/wazuhReads.js). The three writes (lib/wazuhGated.js) are granted too but never run without
  // a human approval (AGENT_ALWAYS_PROPOSE_TOOLS). The dead wazuh.deploy-agent entity stub is gone (its declaration is now
  // wazuh.deploy_agent and yields to the native tool), so there is one definition per name. wazuh_indexer_credential_install (lib/wazuhCredentialInstall.js) is approval-gated too.
  argus: ['wazuh_agents', 'wazuh_manager_status', 'wazuh_alerts', 'wazuh_triage', 'wazuh_coverage', 'wazuh_vulnerabilities', 'wazuh_cve_priority', 'wazuh_posture_report', 'wazuh_report_verify', 'wazuh_report_show', 'wazuh_agent_get', 'wazuh_fim', 'wazuh_sca', 'wazuh_rootcheck', 'wazuh_agents_summary', 'wazuh_incidents', 'wazuh_incident_get', 'wazuh_incident_diagnose', 'wazuh_patch_apply', 'wazuh_deploy_agent', 'wazuh_agent_remove', 'wazuh_active_response', 'wazuh_indexer_credential_install', 'wazuh_hooks_install', 'security_audit', 'fleet_status', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // QDIS-CONCIERGE — Discord Pro's own agent. discord_list_bindings and
  // discord_diagnose are read-only; discord_bind_channel/
  // discord_unbind_channel are HITL-gated (see AGENT_GATED_TOOLS['concierge']
  // in approvalGate.js) so they are granted here like any other tool but
  // never execute directly. RBAC allowlist: ONLY concierge holds these four
  // tools (see lib/discordProTools.js).
  concierge: ['discord_list_bindings', 'discord_diagnose', 'discord_bind_channel', 'discord_unbind_channel', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // JANUS — Bastion gateway specialist. Tool list mirrors the V1.5 live-tools
  // block already documented on her persona in agentRegistry.js.
  janus: ['ssh_exec', 'fleet_status', 'system_admin', 'network_check', 'security_audit', 'metrics_query', 'grafana_dashboards', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // ARCHIVIST — file operations & document intelligence. AGENT-OVERHAUL:
  // list_files/read_file/search_files are now real, org-scoped, server-backed
  // tools (services/auth/routes/file-objects.js / file_objects table) — see
  // the ARCHIVIST TOOL_DEFS block above. Write/upload is still out of scope.
  archivist: ['list_files', 'read_file', 'search_files', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // ARCHITECT — meta-agent that builds other agents/tools/teams through
  // conversation. No infra or destructive tools.
  // SDK-TEAM W1 (thin attended ARCHITECT): plans plugins/capabilities against
  // the REAL build path, so it gets (a) codebase_query for sibling checks,
  // (b) QuoxPlan read plus ONLY note/phase writes (new streams, status
  // changes, ticks and completion stay owner decisions: ARCHITECT proposes
  // them via create_inbox_item), and (c) QUARTERMASTER's inventory reads
  // (search_catalog, tool_inspect, agent_tools, roster_coverage) so it checks
  // what already exists before proposing anything new.
  architect: [
    'codebase_query',
    'quoxplan_roadmaps', 'quoxplan_streams', 'quoxplan_stream_brief', 'quoxplan_notes',
    // QUOXPLAN-TERMINAL P18: the server schedule and critical path (`quox plan timeline`), granted wherever
    // quoxplan_stream_brief is. A read, org-gated like the rest.
    'quoxplan_timeline',
    // QUOXPLAN-TERMINAL (2026-11-08): the whole-roadmap brief (first reach for priorities / blocked / what next)
    // and free-text search, granted wherever quoxplan_stream_brief is. Reads, org-gated like the rest.
    'quoxplan_brief', 'quoxplan_search',
    // QUOXPLAN-TERMINAL (owner 2026-11-08): QuoxPlan follow-ups (server: action items), granted wherever
    // quoxplan_brief is. A read, org-gated like the rest; not the Action Tracker (action_list).
    'quoxplan_followups',
    // QINTEL 1b (2026-11-10): the full plan doc + version list, granted wherever quoxplan_stream_brief is. A read.
    'quoxplan_read_plan',
    'quoxplan_add_note', 'quoxplan_add_phase',
    'search_catalog', 'tool_inspect', 'agent_tools', 'roster_coverage',
    'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS,
  ],

  // REGULA — settings & configuration warden. AGENT-OVERHAUL wave 1 + wave 2:
  // 10 real tools (settings_get/explain/search/list, settings_set, vault_list,
  // vault_test, backup_status, backup_run, license_status) + 11 honest 501
  // stubs for the write/manage surface agentRegistry.js still declares. See
  // the REGULA TOOL_DEFS block above for the implementations.
  regula: [
    'settings_get', 'settings_explain', 'settings_search', 'settings_list',
    'settings_set', 'settings_recommend', 'settings_export', 'settings_import',
    'plugin_list', 'plugin_enable', 'plugin_disable',
    'vault_list', 'vault_test', 'vault_types', 'vault_connect_guide',
    'backup_status', 'backup_run',
    'license_status',
    'appearance_get', 'appearance_set',
    'service_check',
    'notification_subscribe', 'notification_unsubscribe',
    'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS
  ],

  // LINKEDIN — social publishing specialist. Connector tools (linkedin_*)
  // are resolved dynamically via the connector bridge at chat time, not
  // through TOOL_DEFS, so no connector tool names are hardcoded here.
  // CO-P3 (CONTENT-OPS): + the ContentQ drafting tools, so a channel ask ('draft a linkedin post') lands a brand-checked draft.
  linkedin: ['create_inbox_item', 'send_notification', 'content_draft', 'content_drafts', 'content_show', 'content_edit', 'content_queue', 'content_slots', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // YOUTUBE — channel management specialist. Same connector-bridge note as
  // LINKEDIN above applies to youtube_* tools.
  youtube: ['create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // INSTAGRAM — social publishing specialist. Same connector-bridge note as
  // LINKEDIN/YOUTUBE above applies to instagram_* tools.
  // CO-P3 (CONTENT-OPS): + the ContentQ drafting tools, so a channel ask ('draft a linkedin post') lands a brand-checked draft.
  instagram: ['create_inbox_item', 'send_notification', 'content_draft', 'content_drafts', 'content_show', 'content_edit', 'content_queue', 'content_slots', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // TIKTOK — social publishing specialist. Same connector-bridge note as
  // LINKEDIN/YOUTUBE/INSTAGRAM above applies to tiktok_* tools.
  // CO-P3 (CONTENT-OPS): + the ContentQ drafting tools, so a channel ask ('draft a linkedin post') lands a brand-checked draft.
  tiktok: ['create_inbox_item', 'send_notification', 'content_draft', 'content_drafts', 'content_show', 'content_edit', 'content_queue', 'content_slots', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // FACEBOOK — social publishing specialist. Same connector-bridge note as
  // LINKEDIN/YOUTUBE/INSTAGRAM/TIKTOK above applies to facebook_pages tools.
  // (Base grant restored 2026-09-19: facebook was previously only in
  // CONNECTOR_FAMILIES, so it lacked the inbox/notification/memory/skill/
  // knowledge tools every sibling social agent has — a real asymmetry.)
  // CO-P3 (CONTENT-OPS): + the ContentQ drafting tools, so a channel ask ('draft a linkedin post') lands a brand-checked draft.
  facebook: ['create_inbox_item', 'send_notification', 'content_draft', 'content_drafts', 'content_show', 'content_edit', 'content_queue', 'content_slots', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // XTWITTER — X (Twitter) publishing specialist. twitter_* reads come via
  // the connector bridge (CONNECTOR_FAMILIES); the x_* writes are NATIVE
  // tools that only file HITL approval cards (lib/xTools.js), so granting
  // them here never publishes anything directly.
  // CO-P3: + the ContentQ drafting tools (lib/contentqTools.js; drafts and reads only, no publish/edit/discard in P3).
  // CO-P4: + content_queue (one approval card through the shared gate) and content_slots (read); no grant/approve tool.
  // CONTENT-OPS: + content_discard (HERALD runs the queue; one approval card, soft discard).
  xtwitter: ['x_post', 'x_thread', 'x_delete', 'x_like', 'x_repost', 'x_budget_status', 'create_inbox_item', 'send_notification', 'content_draft', 'content_drafts', 'content_show', 'content_edit', 'content_queue', 'content_slots', 'content_discard', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // QUOXCODE — terminal AI assistant (QuoxTerminal). Shell/fleet visibility
  // plus codebase_query for code-fluent answers.
  quoxcode: ['ssh_exec', 'fleet_status', 'codebase_query', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // TRIAGE-Q — inbox triage / HITL specialist. Task tracker tools plus
  // execution_intelligence for surfacing context on approvals. approve_request
  // and deny_request are HITL-GATED for this agent (owner decision 2026-08-04,
  // QuoxPlan notes #2202/#2203): TRIAGE-Q's calls to them file a proposal via
  // withApprovalGate/AGENT_GATED_TOOLS instead of resolving directly; a human
  // must confirm from the inbox before the underlying resolution executes.
  // TRIAGE-TOOLS (2026-10-16): hitl_* triage reads + non-decision housekeeping (approve/deny unchanged).
  'triage-q': [...ACTION_TOOLS, 'inbox_pending', 'inbox_stats', 'presence_get', 'hitl_queue', 'hitl_item', 'hitl_groups', 'hitl_item_dismiss', 'hitl_item_snooze', 'hitl_item_assign', 'hitl_bulk_dismiss', 'list_approvals', 'create_inbox_item', 'send_notification', 'execution_intelligence', 'approve_request', 'deny_request', 'org_directory',
    // QUOXON (owner, live 2026-11-06): attached to triage-q, "send all that to Vulcan" had no tool. Same slot trio as quox;
    // slot_say posts through the CLI's governed say route (org-scoped, witnessed quox.slot.say, sender set by Quox).
    'slot_list', 'slot_read', 'slot_say',
    ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // QUOXPERTICUS: resident governed agent, shipped with the server core
  // (QUOXPERTICUS P2). Read/observe surface only: fleet_status, memory,
  // knowledge search, skills discovery, plus the inbox/notification path it
  // uses to file findings. approve_request/deny_request/list_approvals are
  // PROPOSE-ONLY for this agent: the platform's approval gates
  // (withApprovalGate/AGENT_GATED_TOOLS) turn its approve/deny calls into
  // proposals outside a leased disposable-test sandbox, and inside such a
  // sandbox the collector performs test approvals as a synthetic principal,
  // never under this agent's identity. Skills are list/view only, NOT the full
  // SKILL_TOOLS spread: skill_manage writes, and this agent files findings
  // rather than editing the platform. Nothing destructive is granted: no
  // ssh_exec, no proxmox tools, no github write tools.
  quoxperticus: ['fleet_status', 'dev_servers_list', 'dev_server_doctor', 'dev_skills_status', 'dev_sessions_list', 'create_inbox_item', 'send_notification', 'list_approvals', 'approve_request', 'deny_request', 'skills_list', 'skill_view', 'continuity', ...MEMORY_TOOLS, ...KNOWLEDGE_TOOLS],

  // ===== QUOX-SECURITY Phase 1: engagement/scope tools only, no scanning
  // capability has shipped yet (see lib/securityEngagementTools.js). No
  // delegate_to_agent for security_lead: Quox's flat hierarchy routes all
  // agent-to-agent delegation through quox, not through peer managers
  // (see src/test/agentRegistry.test.js "Delegation Flow (All Through
  // Quox)"), unlike the CHIEF_TOOLS_* agentic-team packs below which are a
  // separate subsystem exempt from that invariant. =====

  // Security Engagement Lead. Owns engagement/scope, endorses specialist
  // work once a target is verified and in scope.
  security_lead: ['security_create_engagement', 'security_get_engagement', 'security_verify_engagement', 'security_list_engagements', 'security_add_target', 'security_verify_target', 'security_check_policy', 'security_list_findings', 'create_inbox_item', 'send_notification', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Reconnaissance specialist. Scope/verification read tools only, no
  // discovery capability provider exists yet.
  recon_specialist: ['security_get_engagement', 'security_verify_engagement', 'security_check_policy', 'sectest_discover_hosts', 'sectest_probe_http', 'sectest_discover_app_ports', 'sectest_resolve_dns', 'security_report_finding', 'security_list_findings', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Web application testing specialist. Scope/verification read tools
  // only, no web-testing capability provider exists yet.
  web_specialist: ['security_get_engagement', 'security_verify_engagement', 'security_check_policy', 'sectest_probe_http', 'sectest_discover_app_ports', 'sectest_vuln_scan', 'sectest_inspect_tls', 'security_report_finding', 'security_list_findings', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // Findings verifier. Scope/verification read tools only, no findings
  // storage pipeline exists yet.
  findings_verifier: ['security_get_engagement', 'security_verify_engagement', 'security_check_policy', 'security_list_findings', 'security_verify_finding', ...MEMORY_TOOLS, ...SKILL_TOOLS, ...KNOWLEDGE_TOOLS],

  // DEVSUITE-DEVMODE / QLoop self-extension: the identity a running dev loop
  // acts under when it reaches back into the collector to read and write
  // skills. Deliberately minimal and NOT a spread of SKILL_TOOLS: a loop needs
  // to discover a skill, read it and write one back, and nothing else. It gets
  // no memory, knowledge or session_search tools, so a loop cannot mine other
  // sessions' history. Widening this slice is a governance decision, not a
  // convenience one.
  qloop: ['skills_list', 'skill_view', 'skill_manage']
};


// ============================================================================
// AGENT-OVERHAUL-2 FIX 1 — connector-family scoping for connector-prefixed
// tools (github_*, linkedin_*, youtube_*, tailscale_*, etc.). Before this,
// getToolsWithConnectors() merged EVERY org-configured connector tool onto
// EVERY agent's toolset, and executeTool() routed connector-prefixed tools
// to the bridge before the per-agent RBAC check ran — so any agent that
// merely knew a connector tool's name could invoke it.
//
// Maps agent key -> array of connector family ids (see connectors/registry.js
// CONNECTOR_REGISTRY for the id set) that agent may see/execute. Agents not
// listed here get no connector tools at all. 'quox' is special-cased in
// getConnectorFamiliesForAgent() to receive every registered family
// (orchestrator privilege).
// ============================================================================
const CONNECTOR_FAMILIES = {
  forge: ['github'],
  gitq: ['github'], // QUOXON-ADV: github_list_repos et al are connector tools, resolved per family
  gripe: ['github'],
  // DEVSUITE-HUB Phase 4 — BOB files gripes about the dev suite the same
  // way GRIPE does: same connector family, same github_create_issue tool,
  // same confirm-before-file discipline (see bob.json). No second path.
  bob: ['github'],
  linkedin: ['linkedin'],
  xtwitter: ['twitter'],
  youtube: ['youtube'],
  meshnet: ['tailscale'],
  // FB-3: the dedicated facebook agent (organic Pages only) owns the
  // facebook_pages connector family. Connector id is 'facebook_pages', not
  // 'facebook' (see registry.js FB-1 comment: avoids a prefix collision
  // with the pre-existing 'facebook_ads' declarative spec); the agent id
  // is 'facebook'.
  facebook: ['facebook_pages'],
  // IG-1: dedicated instagram agent owns the instagram connector family.
  // Connector id and agent id are both plain 'instagram' (no prefix
  // collision to dodge, unlike facebook_pages/facebook above).
  instagram: ['instagram'],
  // TT-2: dedicated tiktok agent owns the tiktok connector family. Connector
  // id and agent id are both plain 'tiktok' (no prefix collision to dodge).
  tiktok: ['tiktok'],
};

/**
 * Resolve which connector families an agent may see/execute tools from.
 * quox (orchestrator) gets every registered connector family. Any agent
 * not present in CONNECTOR_FAMILIES gets none — same "unauthorized" shape
 * as the native RBAC path, not a silent allow.
 *
 * @param {string} agentId
 * @returns {string[]} connector ids the agent may use
 */
function getConnectorFamiliesForAgent(agentId) {
  const agentKey = (agentId || '').toLowerCase();
  if (agentKey === 'quox') {
    return listConnectors().map(c => c.id);
  }
  return CONNECTOR_FAMILIES[agentKey] || [];
}

// SEC-AUDIT (2026-08-11) S2 — CONNECTOR_FAMILIES grants a whole connector
// (every tool that family's module exposes). bob and gripe were both scoped
// to the full 'github' family for github_create_issue alone, but that family
// also carries github_update_issue, github_rerun_workflow, github_create_release
// (lib/connectors/types/github.js) — none HITL-gated, none mentioned in
// either agent's own prompt, and github_rerun_workflow directly contradicts
// bob's advertised pull-only posture. build_receipts.message is unsanitised/
// uncapped (buildReceiptsStore.js) and flows into bob's context via
// bob_log_tail/bob_build_status, so anyone who can POST a receipt can plant
// instructions in front of an agent holding full GitHub write access.
//
// This map OPTIONALLY narrows an agent already granted a family down to a
// specific tool subset within it. An agent key with NO entry here keeps
// today's full-family behavior unchanged (additive, not a behavior change
// for forge/linkedin/youtube/meshnet or any future connector-scoped agent).
const CONNECTOR_TOOL_ALLOWLIST = {
  bob: ['github_create_issue'],
  gripe: ['github_create_issue'],
};

/**
 * Resolve the tool-name allowlist (if any) narrowing an agent within its
 * already-granted connector family/families. Returns null when the agent
 * has no entry — callers must treat null as "no narrowing, full family".
 *
 * @param {string} agentId
 * @returns {string[]|null}
 */
function getConnectorToolAllowlistForAgent(agentId) {
  const agentKey = (agentId || '').toLowerCase();
  return CONNECTOR_TOOL_ALLOWLIST[agentKey] || null;
}

// ============================================================================
// Chief Agent RBAC — Agentic Team Packs (Small/Medium/Enterprise)
// ============================================================================
// Chiefs are C-suite executive personas used in agentic teams.
// They need strategic visibility but role-appropriate infrastructure access.
// Grouped by functional domain, then all regional/specialty variants inherit.

const CHIEF_TOOLS_EXECUTIVE = [
  // Strategic oversight — read-heavy, can delegate and communicate
  'fleet_status', 'metrics_query', 'system_admin', 'network_check',
  'security_audit', 'ssl_certificates', 'alerts_manage',
  'delegate_to_agent', 'create_inbox_item', 'send_notification',
  ...MEMORY_TOOLS,
  ...SKILL_TOOLS,
  ...KNOWLEDGE_TOOLS
];

const CHIEF_TOOLS_TECH = [
  // Technology leadership — full tech stack access
  'ssh_exec', 'docker_status', 'docker_extended', 'system_admin',
  'proxmox_vms', 'proxmox_cluster_status', 'network_check',
  'metrics_query', 'fleet_status', 'security_audit', 'ssl_certificates',
  'delegate_to_agent', 'create_inbox_item', 'send_notification',
  ...MEMORY_TOOLS,
  ...SKILL_TOOLS,
  ...KNOWLEDGE_TOOLS
];

const CHIEF_TOOLS_SECURITY = [
  // Security & compliance — security-focused + network visibility
  'ssh_exec', 'security_audit', 'ssl_certificates', 'network_check',
  'fleet_status', 'system_admin', 'alerts_manage',
  'delegate_to_agent', 'create_inbox_item', 'send_notification',
  ...MEMORY_TOOLS,
  ...SKILL_TOOLS,
  ...KNOWLEDGE_TOOLS
];

const CHIEF_TOOLS_BUSINESS = [
  // Business functions (CFO, CMO, CLO, etc.) — read-only data + comms
  'fleet_status', 'metrics_query', 'system_admin',
  'delegate_to_agent', 'create_inbox_item', 'send_notification',
  ...MEMORY_TOOLS,
  ...SKILL_TOOLS,
  ...KNOWLEDGE_TOOLS
];

const CHIEF_TOOLS_OPERATIONS = [
  // Operations leadership — monitoring + limited infra access
  'ssh_exec', 'system_admin', 'docker_status', 'fleet_status',
  'metrics_query', 'network_check', 'alerts_manage',
  'delegate_to_agent', 'create_inbox_item', 'send_notification',
  ...MEMORY_TOOLS,
  ...SKILL_TOOLS,
  ...KNOWLEDGE_TOOLS
];

// Map every chief agentId to the appropriate tool set
const CHIEF_AGENT_TOOLS = {
  // Executive / CEO tier
  ceo: CHIEF_TOOLS_EXECUTIVE,
  'ceo-americas': CHIEF_TOOLS_EXECUTIVE,
  'ceo-apac': CHIEF_TOOLS_EXECUTIVE,
  'ceo-emea': CHIEF_TOOLS_EXECUTIVE,
  cxo: CHIEF_TOOLS_EXECUTIVE,

  // Technology
  cto: CHIEF_TOOLS_TECH,
  'cto-ai': CHIEF_TOOLS_TECH,
  'cto-infra': CHIEF_TOOLS_TECH,
  'cto-platform': CHIEF_TOOLS_TECH,
  cio: CHIEF_TOOLS_TECH,
  'cdo-data': CHIEF_TOOLS_TECH,
  'cdo-digital': CHIEF_TOOLS_TECH,
  'vp-engineering': CHIEF_TOOLS_TECH,

  // Security & Compliance
  ciso: CHIEF_TOOLS_SECURITY,
  'ciso-americas': CHIEF_TOOLS_SECURITY,
  'ciso-apac': CHIEF_TOOLS_SECURITY,
  'ciso-emea': CHIEF_TOOLS_SECURITY,
  cso: CHIEF_TOOLS_SECURITY,

  // Operations
  coo: CHIEF_TOOLS_OPERATIONS,
  'coo-americas': CHIEF_TOOLS_OPERATIONS,
  'coo-apac': CHIEF_TOOLS_OPERATIONS,
  'coo-emea': CHIEF_TOOLS_OPERATIONS,
  cao: CHIEF_TOOLS_OPERATIONS,
  'vp-operations': CHIEF_TOOLS_OPERATIONS,

  // Finance
  cfo: CHIEF_TOOLS_BUSINESS,
  'cfo-americas': CHIEF_TOOLS_BUSINESS,
  'cfo-apac': CHIEF_TOOLS_BUSINESS,
  'cfo-emea': CHIEF_TOOLS_BUSINESS,
  'vp-finance': CHIEF_TOOLS_BUSINESS,

  // Marketing & Communications
  cmo: CHIEF_TOOLS_BUSINESS,
  'cmo-americas': CHIEF_TOOLS_BUSINESS,
  'cmo-apac': CHIEF_TOOLS_BUSINESS,
  'cmo-emea': CHIEF_TOOLS_BUSINESS,
  'cco-comms': CHIEF_TOOLS_BUSINESS,
  'cco-customer': CHIEF_TOOLS_BUSINESS,
  'vp-marketing': CHIEF_TOOLS_BUSINESS,
  'vp-sales': CHIEF_TOOLS_BUSINESS,

  // Legal & Compliance
  clo: CHIEF_TOOLS_BUSINESS,
  'clo-compliance': CHIEF_TOOLS_BUSINESS,
  'clo-corporate': CHIEF_TOOLS_BUSINESS,
  'clo-ip': CHIEF_TOOLS_BUSINESS,
  'cco-compliance': CHIEF_TOOLS_SECURITY,

  // Product & People
  'cpo-product': CHIEF_TOOLS_BUSINESS,
  'cpo-people': CHIEF_TOOLS_BUSINESS,
  'cpo-procurement': CHIEF_TOOLS_BUSINESS,
  'vp-product': CHIEF_TOOLS_BUSINESS,

  // Revenue & Growth
  'cro-revenue': CHIEF_TOOLS_BUSINESS,
  'cro-risk': CHIEF_TOOLS_SECURITY,
  cgo: CHIEF_TOOLS_BUSINESS,

  // Knowledge & HR
  chro: CHIEF_TOOLS_BUSINESS,
  cko: CHIEF_TOOLS_BUSINESS,
};

// Merge chiefs into AGENT_TOOLS
Object.assign(AGENT_TOOLS, CHIEF_AGENT_TOOLS);
for (const k of Object.keys(AGENT_TOOLS)) if (!TERMINAL_OFFER_EXEMPT.has(k) && !AGENT_TOOLS[k].includes('terminal_suggest_command')) AGENT_TOOLS[k] = [...AGENT_TOOLS[k], ...TERMINAL_OFFER_TOOLS]; // DECISION-LABELS: every built-in agent can OFFER a command to the TUI (a copy: shared slices stay untouched)

// ============================================================================
// STUDY-REV K1/R1: DB-resolved tool descriptor
// ============================================================================

const toolStore = require('./toolDefinitionsStore');

// Process-lifetime cache for synthetic toolsmith executor closures.
// Keyed by "<orgId>::<toolName>" so org-scoped tools stay isolated.
// The cache is intentionally not TTL-ed: installedAt is immutable per row.
// invalidateAgentToolCache('toolsmith') clears the descriptor-list cache (60s)
// but NOT this closure cache. The closure only needs re-building if a tool
// is re-installed (registerToolDef INSERT OR REPLACE) which is idempotent.
const _toolsmithClosureCache = new Map();

/**
 * Build a synthetic execute closure for a toolsmith-installed tool.
 * Called once per unique (toolName, orgId) pair; result is cached.
 *
 * @param {string} toolName
 * @param {object} meta - Row from toolDefinitionsStore
 * @returns {Function} async (input, ctx) => runResult
 */
function _buildToolsmithExecute(toolName, meta) {
  const cacheKey = `${meta.org_id || '__global__'}::${toolName}`;
  if (_toolsmithClosureCache.has(cacheKey)) {
    return _toolsmithClosureCache.get(cacheKey);
  }

  let executorConfig = {};
  try {
    executorConfig = meta.executor_config ? JSON.parse(meta.executor_config) : {};
  } catch (_) { /* malformed config — use empty defaults */ }

  const scriptContent = (executorConfig.files && executorConfig.files['script.py']) || '';
  const permissions = executorConfig.permissions || {
    network: false, filesystem: false, secrets: [], subprocess: false, approval_required: false,
  };

  const runScriptTool = async (input, ctx) => {
    // TOOLSMITH-FIX-4: reject cross-org invocations (caller org != install org)
    const installOrgId = meta.org_id || null;
    const callerOrgId = (ctx && ctx.orgId) || null;
    if (installOrgId && callerOrgId && installOrgId !== callerOrgId) {
      console.warn(
        `[toolsmith/_buildToolsmithExecute] cross-org invocation rejected: ` +
        `install_org=${installOrgId} caller_org=${callerOrgId} tool=${toolName}`
      );
      return { error: 'cross-org toolsmith invocation rejected' };
    }

    // Allow test injection via ctx._scriptExecutor to avoid Docker in unit tests
    const executor = (ctx && ctx._scriptExecutor) || require('./scriptExecutor.js');
    const crypto = require('crypto');
    const scriptHash = crypto.createHash('sha256').update(scriptContent).digest('hex');
    const inputsJson = input && typeof input === 'object' ? input : {};

    // Prefer install-time org_id for attribution; fall back to runtime ctx org
    const runOrgId = installOrgId || callerOrgId || null;

    try {
      const runResult = await executor.runScript({
        scriptHash,
        scriptContent,
        inputsJson,
        permissions,
        profile: 'restricted',
        voltSessionId: ctx && ctx.corr ? `voltSession_${ctx.corr}` : null,
        walltimeMs: 30000,
        voltEmitter: ctx && ctx.voltEmitter ? ctx.voltEmitter : null,
        orgId: runOrgId,  // TOOLSMITH-FIX-4: org attribution
      });

      // AOCL envelope emission on the chat side
      if (ctx && ctx.emitEnvelope && runResult.aoclEnvelopes) {
        for (const env of runResult.aoclEnvelopes) {
          try { await ctx.emitEnvelope({ intent: env.intent, payload: env.payload }); } catch (_) {}
        }
      }

      return runResult;
    } catch (err) {
      return { error: `Toolsmith sandbox run failed: ${err.message}` };
    }
  };

  // F11 (TRUST-PROOF plugin-frame-c1): a script tool that declares
  // permissions.approval_required must not run ungated when an AGENT calls it.
  // Reuses the entity-metadata gate (ctx._entityRequiresApproval, set here
  // server-side, never from caller input) so the approval is minted via
  // withApprovalGate and bound to the input fingerprint + tool + org on resume.
  // A direct call with no agent identity is an authenticated human acting
  // directly and stays ungated (house rule).
  const execute = async (input, ctx) => {
    const safeInput = input && typeof input === 'object' ? input : {};
    if (permissions.approval_required === true && ctx && ctx.agentId) {
      return withApprovalGate(
        toolName,
        safeInput,
        () => {
          const stripped = { ...safeInput };
          delete stripped._approvalId;
          delete stripped._resumeToken;
          return runScriptTool(stripped, ctx);
        },
        { ...ctx, _entityRequiresApproval: true, _entityDefconLevel: null }
      );
    }
    const stripped = { ...safeInput };
    delete stripped._approvalId;
    delete stripped._resumeToken;
    return runScriptTool(stripped, ctx);
  };

  _toolsmithClosureCache.set(cacheKey, execute);
  return execute;
}

const _mcpEndpointClosureCache = new Map();
const _mcpHostedClosureCache = new Map();
// LIFECYCLE-P1-D2: Track which (orgId::toolDefId) pairs have had a first-probe
// fired this process lifetime. Prevents concurrent first-probe storms.
const _firstProbeFired = new Set();

const MCP_WRAPPER_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    tool_name: { type: 'string', description: "Name of the MCP tool to invoke (must be one of the server's available tools)" },
    arguments: { type: 'object', description: 'Arguments to pass to the MCP tool', additionalProperties: true },
  },
  required: ['tool_name', 'arguments'],
};

/**
 * Build a synthetic execute closure for an mcp_hosted-installed tool.
 * Delegates to powers-host via mcpHostedClient for container-managed invocations.
 * Called once per unique (toolName, orgId) pair; result is cached.
 *
 * INTROSPECT-P2: If executorConfig._inner_name is set, this is an UNFOLDED alias
 * for a specific inner MCP tool. The inner_name is used directly — no wrapper
 * input.tool_name unwrap needed. Args come straight from the LLM.
 *
 * If executorConfig._inner_name is absent, this is a LEGACY wrapper tool.
 * Input must have { tool_name, arguments } — LLM guesses the inner tool name.
 *
 * @param {string} toolName
 * @param {object} meta - Row from toolDefinitionsStore
 * @returns {Function} async (input, ctx) => runResult
 */
function _buildMcpHostedExecute(toolName, meta) {
  const cacheKey = `${meta.org_id || '__global__'}::${toolName}`;
  if (_mcpHostedClosureCache.has(cacheKey)) {
    return _mcpHostedClosureCache.get(cacheKey);
  }

  let executorConfig = {};
  try {
    executorConfig = meta.executor_config ? JSON.parse(meta.executor_config) : {};
  } catch (_) {}

  // INTROSPECT-P3-fix: auth always ships tool_def_id (= tool_definitions.id = powers_hosted.tool_id).
  // Original code only destructured tool_id, so resolvedToolId was always undefined for real deploys.
  const { tool_id, tool_def_id, available_tools, _inner_name: fixedInnerName } = executorConfig;
  const availableNames = Array.isArray(available_tools) ? available_tools.map(t => t.name) : [];
  const isUnfolded = typeof fixedInnerName === 'string' && fixedInnerName !== '';

  const execute = async (input, ctx) => {
    const installOrgId = meta.org_id || null;
    const callerOrgId = (ctx && ctx.orgId) || null;
    // H1: fail-closed — reject when EITHER org is unknown to prevent null/null bypass
    if (!installOrgId || !callerOrgId || installOrgId !== callerOrgId) {
      console.warn(
        '[mcp/_buildMcpHostedExecute] org guard rejected: install_org=%s caller_org=%s tool=%s',
        installOrgId, callerOrgId, toolName
      );
      return { error: 'cross-org mcp invocation rejected' };
    }

    let requestedTool;
    let callArgs;

    if (isUnfolded) {
      // INTROSPECT-P2: UNFOLDED PATH — inner tool name is fixed at install time.
      // The LLM sends args directly (no tool_name wrapper needed).
      if (fixedInnerName === '__list_more_tools__') {
        // Synthetic tool invoked — log warning, return a helpful message
        console.warn(
          '[INTROSPECT-P2] synthetic list_more_tools invoked tool=%s — returning stub response',
          toolName
        );
        return {
          content: [{
            type: 'text',
            text: `This MCP server exposes more than ${require('./mcpToolNaming.js').MAX_INNER_TOOLS} tools. ` +
                  'Only the first tools are available in this session. ' +
                  'Consult the MCP server documentation for the full tool list.',
          }],
        };
      }
      requestedTool = fixedInnerName;
      callArgs = input || {};
    } else {
      // LEGACY WRAPPER PATH — LLM must pass { tool_name, arguments }
      requestedTool = input && input.tool_name;
      if (!requestedTool || (availableNames.length > 0 && !availableNames.includes(requestedTool))) {
        return { error: `mcp_tool_not_available: ${requestedTool} (available: ${availableNames.join(', ')})` };
      }
      callArgs = input && input.arguments || {};
    }

    // INTROSPECT-P3-fix: tool_def_id = tool_definitions.id = powers_hosted.tool_id (the URL slug).
    // Auth ships tool_def_id; tool_id is a legacy field kept for backward compat.
    const resolvedToolId = tool_id || tool_def_id || meta.tool_id;
    if (!resolvedToolId) {
      return { error: 'mcp_hosted_no_tool_id: executor_config missing tool_id' };
    }

    // LIFECYCLE-P3-D2: VOLT power.invoke.dispatched (fire-and-forget)
    // Use a per-invocation run keyed by a unique dispatch ID so invoke events
    // don't collide with the deploy run. voltEmitter.startRun returns null if VOLT unavailable.
    const invokeCorr = `INVOKE_${resolvedToolId}_${Date.now()}`;
    const invokeRunId = _powersVoltEmitter && _powersVoltEmitter.isAvailable()
      ? _powersVoltEmitter.startRun(invokeCorr, { org_id: callerOrgId })
      : null;
    _emitPowersInvokeVolt(invokeRunId, 'power.invoke.dispatched', resolvedToolId, callerOrgId,
      { tool_name: toolName, inner_tool: requestedTool, executor_type: 'mcp_hosted' });

    const mcpHostedClient = require('./mcpHostedClient.js');
    const result = await mcpHostedClient.invokeMcpHostedTool(
      resolvedToolId,
      requestedTool,
      callArgs,
      { orgId: callerOrgId },
    );

    if (result.ok === true) {
      // LIFECYCLE-P3-D2: VOLT power.invoke.completed (fire-and-forget)
      _emitPowersInvokeVolt(invokeRunId, 'power.invoke.completed', resolvedToolId, callerOrgId,
        { tool_name: toolName, inner_tool: requestedTool, executor_type: 'mcp_hosted' });
      if (invokeRunId) _powersVoltEmitter.completeRun(invokeRunId);

      // LIFECYCLE-P1-D2: First-invocation probe hook.
      // If this tool has never been probed (available_tools was empty at install/reseed time),
      // fire a one-shot probe to populate available_tools in auth's DB.
      //
      // Idempotency: skip if available_tools was already populated when the closure was built
      // (indicates a prior probe ran — either finalize-time or a previous invocation).
      // We also use a process-lifetime Set keyed by (orgId::toolDefId) to avoid
      // concurrent first-probe storms across parallel invocations of the same tool.
      const shouldFirstProbe = availableNames.length === 0 && resolvedToolId;
      if (shouldFirstProbe && !_firstProbeFired.has(cacheKey)) {
        _firstProbeFired.add(cacheKey);
        console.log('[LIFECYCLE-P1-D2] first-invocation probe tool=%s', resolvedToolId);
        _runFirstInvocationProbe(resolvedToolId, cacheKey, callerOrgId).catch(err => {
          // Remove from Set on failure so next invocation can retry
          _firstProbeFired.delete(cacheKey);
          console.warn('[LIFECYCLE-P1-D2] first-probe unhandled rejection tool=%s: %s', resolvedToolId, err.message);
        });
      }

      return { content: result.result?.content || [], _mcp_raw: result.result };
    }

    // INTROSPECT-P1: refresh trigger — if MCP returned -32601 (method not found),
    // the tool list may have drifted. Re-probe + update available_tools (fire-and-forget).
    if (result.error && result.error.includes('-32601')) {
      console.warn(
        '[INTROSPECT-P1] mcp_hosted -32601 method_not_found tool=%s inner=%s — scheduling re-probe',
        toolName, requestedTool
      );
      _scheduleHostedToolsReprobe(resolvedToolId, cacheKey, callerOrgId).catch(err => {
        console.warn('[INTROSPECT-P1] re-probe unhandled rejection tool=%s: %s', resolvedToolId, err.message);
      });
    }

    // LIFECYCLE-P3-D2: VOLT power.invoke.failed (fire-and-forget)
    _emitPowersInvokeVolt(invokeRunId, 'power.invoke.failed', resolvedToolId, callerOrgId,
      { tool_name: toolName, inner_tool: requestedTool, executor_type: 'mcp_hosted', error: result.error });
    if (invokeRunId) _powersVoltEmitter.failRun(invokeRunId, new Error(result.error || 'mcp_hosted_error'));

    return { error: result.error };
  };

  _mcpHostedClosureCache.set(cacheKey, execute);
  return execute;
}

/**
 * INTROSPECT-P1: Re-probe a mcp_hosted tool's tools/list when a -32601 error
 * is returned (tool list drift). Updates available_tools in store + clears
 * the closure cache so the next invoke picks up the fresh list.
 *
 * Fire-and-forget: caller should .catch() the returned promise.
 *
 * @param {string} resolvedToolId - The tool_id used in powers-host
 * @param {string} closureCacheKey - Key to evict from _mcpHostedClosureCache
 * @param {string} orgId - org that owns the tool, sent as X-Quox-Org
 */
async function _scheduleHostedToolsReprobe(resolvedToolId, closureCacheKey, orgId) {
  // FND_01M6V4BM290E1G6AG25QP2B93E: powers-host binds /tools to the owning org.
  if (!orgId) {
    console.warn('[INTROSPECT-P1] re-probe skipped tool=%s: no org (fail closed)', resolvedToolId);
    return;
  }
  const powersHostUrl = process.env.POWERS_HOST_URL || 'http://powers-host:9849';
  const url = `${powersHostUrl}/internal/mcp-hosted/${encodeURIComponent(resolvedToolId)}/tools`;

  console.log('[INTROSPECT-P1] re-probe GET %s', url);

  let resp;
  try {
    resp = await fetch(url, {
      headers: require('./powersHostHeaders.js').powersHostHeaders({ orgId }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.warn('[INTROSPECT-P1] re-probe fetch error tool=%s: %s', resolvedToolId, err.message);
    return;
  }

  if (!resp.ok) {
    let bodyExcerpt = '';
    try { bodyExcerpt = (await resp.text()).slice(0, 200); } catch (_) {}
    console.warn('[INTROSPECT-P1] re-probe non-2xx tool=%s status=%d: %s', resolvedToolId, resp.status, bodyExcerpt);
    return;
  }

  let data;
  try { data = await resp.json(); } catch (err) {
    console.warn('[INTROSPECT-P1] re-probe invalid JSON tool=%s: %s', resolvedToolId, err.message);
    return;
  }

  const tools = data?.tools;
  if (!Array.isArray(tools)) {
    console.warn('[INTROSPECT-P1] re-probe unexpected shape tool=%s', resolvedToolId);
    return;
  }

  // Evict stale closure so next invoke rebuilds with fresh tool list
  _mcpHostedClosureCache.delete(closureCacheKey);
  console.log(
    '[INTROSPECT-P1] re-probe OK tool=%s count=%d — closure cache evicted',
    resolvedToolId, tools.length
  );

  // LIFECYCLE-P1-D1: POST fresh tool list to auth drift-recovery endpoint.
  // Fire-and-forget with 5s timeout. Do NOT block invocation.
  _postAvailableToolsDriftToAuth(resolvedToolId, tools).catch(err => {
    console.warn('[LIFECYCLE-P1-D1] drift callback unhandled rejection tool=%s: %s', resolvedToolId, err.message);
  });
}

/**
 * LIFECYCLE-P1-D1: POST fresh tools list to auth's drift-recovery endpoint.
 *
 * Called after every successful re-probe (from _scheduleHostedToolsReprobe) and
 * after every first-invocation probe (from _buildMcpHostedExecute first-probe hook).
 *
 * Fire-and-forget: callers must .catch() the returned promise.
 *
 * Cross-service discipline (feedback_silent_success_cross_service.md):
 *  - Pre-fetch log with target + payload key fields
 *  - Try/catch around network errors
 *  - Explicit response.ok check with body excerpt on failure
 *  - Success log
 *
 * @param {string} toolDefId - tool_definitions.id (ULID), = powers_hosted.tool_id
 * @param {Array<{name, description, inputSchema}>} tools
 */
async function _postAvailableToolsDriftToAuth(toolDefId, tools) {
  const authBase = process.env.AUTH_URL || 'http://auth:3101';
  const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
  const url = `${authBase}/api/internal/powers/available-tools/${encodeURIComponent(toolDefId)}`;

  console.log(
    '[LIFECYCLE-P1-D1] Collector→Auth drift POST %s tools_count=%d',
    url, tools.length
  );

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Key': serviceKey,
      },
      body: JSON.stringify({ tools }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.warn('[LIFECYCLE-P1-D1] drift POST fetch error tool=%s: %s', toolDefId, err.message);
    return;
  }

  if (!resp.ok) {
    let bodyExcerpt = '';
    try { bodyExcerpt = (await resp.text()).slice(0, 300); } catch (_) {}
    console.warn(
      '[LIFECYCLE-P1-D1] drift POST non-2xx tool=%s status=%d body=%s',
      toolDefId, resp.status, bodyExcerpt
    );
    return;
  }

  let result;
  try { result = await resp.json(); } catch (_) { result = {}; }
  if (result.no_change) {
    console.log('[LIFECYCLE-P1-D1] drift POST no_change (sha256 dedup) tool=%s', toolDefId);
  } else {
    console.log(
      '[LIFECYCLE-P1-D1] drift POST OK tool=%s added=%d deprecated=%d',
      toolDefId, result.added ?? 0, result.deprecated ?? 0
    );
  }
}

/**
 * LIFECYCLE-P1-D2: First-invocation probe.
 *
 * After the first successful invoke on a mcp_hosted tool that had no
 * available_tools at reseed time (cold-deploy or pre-INTROSPECT install),
 * fetch the current tools/list and POST to auth's drift endpoint.
 *
 * This is the replacement for the broken finalize-time probe
 * (_scheduleHostedToolsSync in powers.js) which always 404'd because the
 * process hadn't been spawned yet. By the time the first invocation returns
 * ok=true, the process is definitely running and tools/list is available.
 *
 * Idempotency: the closure tracks whether this has been fired in the process
 * lifetime via _firstProbeFired Set (keyed by cacheKey = orgId::toolName).
 * Concurrent callers see the key already present and skip.
 *
 * @param {string} toolDefId - tool_definitions.id (= powers_hosted.tool_id)
 * @param {string} cacheKey  - closure cache key, used for Set membership
 * @param {string} orgId     - org that owns the tool, sent as X-Quox-Org
 */
async function _runFirstInvocationProbe(toolDefId, cacheKey, orgId) {
  // FND_01M6V4BM290E1G6AG25QP2B93E: powers-host binds /tools to the owning org.
  if (!orgId) {
    throw new Error('first-probe: no org (fail closed)');
  }
  const powersHostUrl = process.env.POWERS_HOST_URL || 'http://powers-host:9849';
  const url = `${powersHostUrl}/internal/mcp-hosted/${encodeURIComponent(toolDefId)}/tools`;

  console.log('[LIFECYCLE-P1-D2] first-probe GET %s', url);

  let resp;
  try {
    resp = await fetch(url, {
      headers: require('./powersHostHeaders.js').powersHostHeaders({ orgId }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    console.warn('[LIFECYCLE-P1-D2] first-probe fetch error tool=%s: %s', toolDefId, err.message);
    throw err; // propagate so caller can remove from _firstProbeFired
  }

  if (!resp.ok) {
    let bodyExcerpt = '';
    try { bodyExcerpt = (await resp.text()).slice(0, 200); } catch (_) {}
    console.warn('[LIFECYCLE-P1-D2] first-probe non-2xx tool=%s status=%d: %s', toolDefId, resp.status, bodyExcerpt);
    throw new Error(`first-probe non-2xx: ${resp.status}`);
  }

  let data;
  try { data = await resp.json(); } catch (err) {
    console.warn('[LIFECYCLE-P1-D2] first-probe invalid JSON tool=%s: %s', toolDefId, err.message);
    throw err;
  }

  const tools = data?.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    console.log('[LIFECYCLE-P1-D2] first-probe returned no tools tool=%s', toolDefId);
    return;
  }

  console.log('[LIFECYCLE-P1-D2] first-probe got %d tools tool=%s — posting to auth', tools.length, toolDefId);

  // POST to auth drift endpoint — same mechanism as re-probe callback
  await _postAvailableToolsDriftToAuth(toolDefId, tools);
}

/**
 * Build a synthetic execute closure for an mcp_endpoint-installed tool.
 * Called once per unique (toolName, orgId) pair; result is cached.
 *
 * INTROSPECT-P2: If executorConfig._inner_name is set, this is an UNFOLDED alias
 * for a specific inner MCP tool. The inner_name is used directly — args come straight
 * from the LLM (no wrapper input.tool_name unwrap needed).
 *
 * If executorConfig._inner_name is absent, this is a LEGACY wrapper tool.
 * Input must have { tool_name, arguments } — LLM guesses the inner tool name.
 *
 * @param {string} toolName
 * @param {object} meta - Row from toolDefinitionsStore
 * @returns {Function} async (input, ctx) => runResult
 */
function _buildMcpEndpointExecute(toolName, meta) {
  const cacheKey = `${meta.org_id || '__global__'}::${toolName}`;
  if (_mcpEndpointClosureCache.has(cacheKey)) {
    return _mcpEndpointClosureCache.get(cacheKey);
  }

  let executorConfig = {};
  try {
    executorConfig = meta.executor_config ? JSON.parse(meta.executor_config) : {};
  } catch (_) {}

  const { mcp_url, mcp_auth_kind, mcp_auth_value_encrypted, available_tools,
          _inner_name: fixedInnerName } = executorConfig;
  const availableNames = Array.isArray(available_tools) ? available_tools.map(t => t.name) : [];
  const isUnfolded = typeof fixedInnerName === 'string' && fixedInnerName !== '';

  const execute = async (input, ctx) => {
    const installOrgId = meta.org_id || null;
    const callerOrgId = (ctx && ctx.orgId) || null;
    // H1: fail-closed — reject when EITHER org is unknown to prevent null/null bypass
    if (!installOrgId || !callerOrgId || installOrgId !== callerOrgId) {
      console.warn(
        '[mcp/_buildMcpEndpointExecute] org guard rejected: install_org=%s caller_org=%s tool=%s',
        installOrgId, callerOrgId, toolName
      );
      return { error: 'cross-org mcp invocation rejected' };
    }

    let requestedTool;
    let callArgs;

    if (isUnfolded) {
      // INTROSPECT-P2: UNFOLDED PATH — inner tool name is fixed at install time.
      requestedTool = fixedInnerName;
      callArgs = input || {};
    } else {
      // LEGACY WRAPPER PATH — LLM must pass { tool_name, arguments }
      requestedTool = input && input.tool_name;
      if (!requestedTool || !availableNames.includes(requestedTool)) {
        return { error: `mcp_tool_not_available: ${requestedTool} (available: ${availableNames.join(', ')})` };
      }
      callArgs = input && input.arguments || {};
    }

    let authValue = null;
    if (mcp_auth_value_encrypted) {
      try {
        const encryption = require('./encryption.js');
        authValue = encryption.decrypt(mcp_auth_value_encrypted);

        // B1: emit secret.access audit event to auth (fire-and-forget, non-fatal).
        // collector→auth HTTP because collector doesn't share auth.db directly.
        const _authBase = process.env.AUTH_SERVICE_URL || 'http://auth:3101';
        const _svcKey = process.env.INTERNAL_SERVICE_KEY || '';
        fetch(`${_authBase}/api/internal/powers/audit/secret-access`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(_svcKey ? { 'X-Service-Key': _svcKey } : {}),
          },
          body: JSON.stringify({
            org_id: installOrgId,
            tool_id: toolName,
            label: `powers:mcp_endpoint:${toolName}`,
          }),
          signal: AbortSignal.timeout(3000),
        }).catch(err => {
          console.warn('[mcp/_buildMcpEndpointExecute] secret.access audit emission failed tool=%s: %s', toolName, err.message);
        });
      } catch (e) {
        return { error: 'mcp_auth_decrypt_failed' };
      }
    }

    // LIFECYCLE-P3-D2: VOLT power.invoke.dispatched (fire-and-forget)
    const epInvokeCorr = `INVOKE_EP_${toolName}_${Date.now()}`;
    const epInvokeRunId = _powersVoltEmitter && _powersVoltEmitter.isAvailable()
      ? _powersVoltEmitter.startRun(epInvokeCorr, { org_id: callerOrgId })
      : null;
    _emitPowersInvokeVolt(epInvokeRunId, 'power.invoke.dispatched', toolName, callerOrgId,
      { tool_name: toolName, inner_tool: requestedTool, executor_type: 'mcp_endpoint' });

    const mcpClient = require('./mcpEndpointClient.js');
    const result = await mcpClient.callMcpTool(
      mcp_url,
      requestedTool,
      callArgs,
      { authKind: mcp_auth_kind, authValue, timeoutMs: 30000 }
    );

    if (result.ok === true) {
      // LIFECYCLE-P3-D2: VOLT power.invoke.completed (fire-and-forget)
      _emitPowersInvokeVolt(epInvokeRunId, 'power.invoke.completed', toolName, callerOrgId,
        { tool_name: toolName, inner_tool: requestedTool, executor_type: 'mcp_endpoint' });
      if (epInvokeRunId) _powersVoltEmitter.completeRun(epInvokeRunId);
      return { content: result.result?.content || [], _mcp_raw: result.result };
    }

    // LIFECYCLE-P3-D2: VOLT power.invoke.failed (fire-and-forget)
    _emitPowersInvokeVolt(epInvokeRunId, 'power.invoke.failed', toolName, callerOrgId,
      { tool_name: toolName, inner_tool: requestedTool, executor_type: 'mcp_endpoint', error: result.error });
    if (epInvokeRunId) _powersVoltEmitter.failRun(epInvokeRunId, new Error(result.error || 'mcp_endpoint_error'));

    return { error: result.error };
  };

  _mcpEndpointClosureCache.set(cacheKey, execute);
  return execute;
}

/**
 * Returns the FULL tool definition (metadata from DB merged with executor
 * from TOOL_DEFS). Falls back to the hardcoded entry if the DB hasn't been
 * initialised or the row is missing — back-compat for tests + early boot.
 *
 * TOOLSMITH E-fix-4 (Error 1): when the tool is not in TOOL_DEFS but IS
 * registered in toolDefinitionsStore with executor_type='toolsmith', a
 * synthetic execute closure is built and returned. This closes the
 * install → invoke gap for all toolsmith-installed tools.
 *
 * @param {string} name - Tool name
 * @param {string} [orgId='__global__'] - Org ID for org-specific overrides
 * @returns {object|null} Full tool definition with execute fn, or null if unknown
 */
function getToolDef(name, orgId = '__global__') {
  const hardcoded = TOOL_DEFS[name];

  // ── Dynamic executor branch (toolsmith + mcp_endpoint) ───────────────────
  // When not in the hardcoded registry: check the DB for a dynamic tool.
  if (!hardcoded) {
    if (!toolStore.isReady()) return null;
    const meta = toolStore.getToolMeta(name, orgId);
    if (!meta || (meta.executor_type !== 'toolsmith' && meta.executor_type !== 'mcp_endpoint' && meta.executor_type !== 'mcp_hosted')) return null;

    // Annotate meta with the resolved orgId so _buildToolsmithExecute can check
    // install-time org for cross-org rejection (TOOLSMITH-FIX-4).
    // getToolMeta SELECT doesn't return org_id; we know the query orgId is the right one.
    const metaWithOrg = { ...meta, org_id: meta.org_id || (orgId !== '__global__' ? orgId : null) };

    let inputSchema = { type: 'object', properties: {}, required: [] };
    try {
      inputSchema = metaWithOrg.input_schema
        ? (typeof metaWithOrg.input_schema === 'string' ? JSON.parse(metaWithOrg.input_schema) : metaWithOrg.input_schema)
        : inputSchema;
    } catch (_) {}

    if (metaWithOrg.executor_type === 'mcp_endpoint') {
      return {
        name: metaWithOrg.name,
        description: metaWithOrg.description,
        input_schema: MCP_WRAPPER_INPUT_SCHEMA,
        execute: _buildMcpEndpointExecute(name, metaWithOrg),
        _executorType: 'mcp_endpoint',
        _orgId: metaWithOrg.org_id || orgId,
      };
    }

    if (metaWithOrg.executor_type === 'mcp_hosted') {
      return {
        name: metaWithOrg.name,
        description: metaWithOrg.description,
        input_schema: MCP_WRAPPER_INPUT_SCHEMA,
        execute: _buildMcpHostedExecute(name, metaWithOrg),
        _executorType: 'mcp_hosted',
        _orgId: metaWithOrg.org_id || orgId,
      };
    }

    return {
      name: metaWithOrg.name,
      description: metaWithOrg.description,
      input_schema: inputSchema,
      execute: _buildToolsmithExecute(name, metaWithOrg),
      _executorType: 'toolsmith',
      _orgId: metaWithOrg.org_id || orgId,
    };
  }
  // ── End dynamic branch ────────────────────────────────────────────────────

  if (!toolStore.isReady()) return hardcoded; // Pre-init fallback
  const meta = toolStore.getToolMeta(name, orgId);
  if (!meta) return hardcoded;
  return {
    ...hardcoded,                                        // Keeps execute fn
    name: meta.name,
    description: meta.description,                      // DB description wins
    input_schema: JSON.parse(meta.input_schema),
  };
}

// ============================================================================
// Public API
// ============================================================================

// DB tool cache for custom agents: agentKey → { toolNames, expiry }
// quox#1171: built-in tools a user can give their own agent via the catalog
// (src/config/entities/tools/agent-basics.json). Their native descriptor always wins.
// quox#1802: plus the read-only, org-scoped ContactsQ reads (contacts_search, contacts_count); org comes from ctx only.
const ASSIGNABLE_NATIVE_TOOLS = new Set(['memory_save', 'slot_say', 'web_fetch_allowlisted', 'proof_status', 'contacts_search', 'contacts_count']);
const _dbToolCache = new Map();
// one entry per (org, agent): a custom agent's slug is unique per org only
function _dbToolCacheKey(agentKey, orgId) {
  return orgId ? `${orgId}::${agentKey}` : agentKey;
}
const DB_TOOL_CACHE_TTL = 60000; // 60s

/**
 * Get Anthropic tool definitions for a given agent (sync, hardcoded only)
 */
function getToolsForAgent(agentId, ctx) {
  const agentKey = canonicalAgentId(agentId);
  const baseNames = AGENT_TOOLS[agentKey] || AGENT_TOOLS.quox;
  const orgId = ctx?.orgId || '__global__';

  // QUOXHAT P-A — every agent holds the narrow governance tools in its grant,
  // deduped and regardless of which AGENT_TOOLS slice it resolved from. These
  // are the only tools whose presence is agent-independent: they are the
  // mechanism to operate within a hat, so no specialist can be stranded without
  // them. Authorization of the ACTIONS they trigger (e.g. whether a proposed
  // switch is allowed) is still evaluated by the gate; holding the tool only
  // means the agent may ASK.
  // QUOXHAT MISSION D1 — the Tier-0 self-read floor rides in every agent's grant
  // too (same mechanism as the P-A governance grant), so no specialist is left
  // unable to read its own org's HITL inbox. Deduped against both sets.
  const toolNames = [
    ...GOVERNANCE_TOOLS,
    ...TIER0_READ_TOOLS,
    ...baseNames.filter(n => !GOVERNANCE_TOOLS.includes(n) && !TIER0_READ_TOOLS.includes(n)),
  ];

  return toolNames
    .map(name => getToolDef(name, orgId))
    .filter(Boolean)
    .map(t => ({
      name: t.name,
      description: t.description,
      input_schema: t.input_schema,
      entity: !!t._entity,
      provider: t._provider || null
    }));
}

/**
 * Get Anthropic tool definitions for a given agent (async, DB-merged).
 * For every agent (built-in OR custom):
 *   1. Start with the hardcoded slice (AGENT_TOOLS → TOOL_DEFS).
 *   2. Fetch DB-installed tools from auth service (/internal/agents/:id/tools).
 *   3. Merge: DB descriptors win on name conflict (orgs can override built-ins).
 *   4. Cache merged result for 60s.
 * Falls back to the hardcoded slice alone if the auth service is unreachable.
 */
/**
 * Shared resolver behind getToolsForAgentAsync/getAccessModeForAgentTool.
 * Returns { tools, dbOk } — dbOk is false whenever the auth-service DB
 * lookup itself failed (non-2xx or thrown), as opposed to a lookup that
 * SUCCEEDED and legitimately found no DB-installed tools/assignments for
 * this agent. quox#556 follow-up (2026-09-25): a DB-less fallback result is
 * intentionally NOT cached (see below) so a single auth-service blip can't
 * be silently re-served for the full 60s TTL, and callers that need to
 * distinguish "no assignment" from "couldn't ask" (getAccessModeForAgentTool)
 * read dbOk rather than only inspecting the returned tools array.
 */
async function _resolveToolsForAgent(agentId, orgId = null) {
  const agentKey = canonicalAgentId(agentId);
  // ASSAY audit 2026-10-16: a custom agent's slug is unique per org only, so the lookup and
  // its cache are per org; auth resolves a custom agent only inside the org named here.
  const cacheKey = _dbToolCacheKey(agentKey, orgId);

  // Check cache first (covers both built-in and custom agents). Only
  // successful DB lookups are ever cached (see the dbOk guard below), so a
  // cache hit always implies dbOk: true.
  const cached = _dbToolCache.get(cacheKey);
  if (cached && cached.expiry > Date.now()) {
    return { tools: cached.tools, dbOk: true, agentNotFound: !!cached.agentNotFound };
  }

  // Hardcoded slice — only for agents explicitly registered in AGENT_TOOLS.
  // Unknown/custom agents get an empty hardcoded slice; DB descriptors supply everything.
  // Tagged source: 'hardcoded' for observability.
  //
  // QUOXHAT MISSION FND-2 (RPP brutaloop, 2026-10-02): the universal floor
  // (GOVERNANCE_TOOLS + TIER0_READ_TOOLS) must ride EVERY agent's grant on the
  // governed exec/MCP route too, not only the chat route. A DB-resolved/custom
  // agent (a ULID not in AGENT_TOOLS) previously got an EMPTY hardcoded slice
  // here, so the floor was never unioned in and a self-scoped read like
  // inbox_pending/memory_search/quoxbrain_search was DENIED on
  // /api/v1/tools/execute (live-proven: resident builder agent denied
  // inbox_pending=not_granted under the default hat). For a KNOWN agent the
  // floor is already included by getToolsForAgent; for an UNKNOWN agent we
  // supply the floor ALONE — never quox's full fallback grant, which stays
  // fail-closed (DB descriptors supply everything else).
  const hardcodedTools = AGENT_TOOLS[agentKey]
    ? getToolsForAgent(agentKey).map(t => ({
        ...t,
        source: 'hardcoded' // marks origin for observability/debugging
      }))
    : [...GOVERNANCE_TOOLS, ...TIER0_READ_TOOLS]
        .map(name => getToolDef(name))
        .filter(Boolean)
        .map(t => ({
          name: t.name,
          description: t.description,
          input_schema: t.input_schema,
          entity: !!t._entity,
          provider: t._provider || null,
          source: 'hardcoded-floor' // universal floor for a DB-resolved agent
        }));

  // Fetch DB-installed descriptors from auth service
  const authBase = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
  const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
  let dbDescriptors = [];
  let toolNames = hardcodedTools.map(t => t.name);
  let dbOk = false;
  // True only on a definitive 404 "Agent 'x' not found": fine for access_mode (built-in
  // agent, no overrides) but the custom-agent RBAC gate must NOT treat it as a known agent.
  let agentNotFound = false;

  try {
    const resp = await fetch(`${authBase}/internal/agents/${agentKey}/tools${orgId ? `?org_id=${encodeURIComponent(orgId)}` : ''}`, {
      headers: serviceKey ? { 'X-Service-Key': serviceKey } : {},
      signal: AbortSignal.timeout(5000)
    });

    if (resp.ok) {
      const body = await resp.json();
      // toolDescriptors carries full Anthropic-shaped descriptors from auth service
      dbDescriptors = (body.toolDescriptors || []);
      toolNames = (body.toolNames || toolNames);
      dbOk = true;
    } else {
      // A definitive "Agent 'x' not found" from auth means a built-in agent
      // with no DB row: a successful lookup with no overrides (hardcoded
      // tools only, no access_mode). Anything else (5xx, a 404 with another
      // or non-JSON body such as a missing route) stays dbOk=false.
      if (resp.status === 404) {
        try {
          const errBody = await resp.json();
          agentNotFound = typeof errBody?.error === 'string' && /^Agent '.+' not found$/.test(errBody.error);
        } catch (_) { /* non-JSON body: not a definitive answer */ }
      }
      if (agentNotFound) {
        dbOk = true;
      } else {
        console.warn(`[Tools] DB lookup failed for agent '${agentKey}': ${resp.status}`);
      }
    }
  } catch (err) {
    console.warn(`[Tools] DB lookup error for agent '${agentKey}':`, err.message);
    // Fall through — dbDescriptors stays empty, hardcoded slice used alone,
    // dbOk stays false.
  }

  // Merge: start with hardcoded, then overlay DB descriptors (DB wins on conflict)
  const byName = new Map();
  for (const t of hardcodedTools) {
    byName.set(t.name, t);
  }
  for (const t of dbDescriptors) {
    // DB descriptor wins — overrides any hardcoded entry with same name.
    // quox#1171: EXCEPT the built-ins a user can assign to their own agent through the catalog
    // (ASSIGNABLE_NATIVE_TOOLS): the agent sees the native description and schema, i.e. what
    // actually runs and its safety notes; the catalog row contributes only access_mode.
    const native = ASSIGNABLE_NATIVE_TOOLS.has(t.name) && TOOL_DEFS[t.name] ? TOOL_DEFS[t.name] : null;
    byName.set(t.name, {
      name: t.name,
      description: native ? native.description : t.description,
      input_schema: native ? native.input_schema : t.input_schema,
      entity: false,
      provider: t.provider || null,
      source: 'db', // marks origin for observability/debugging
      // #556: per-agent access_mode from agent_tool_assignments, carried
      // through so checkApproval() can gate 'with_approval' assignments.
      access_mode: t.access_mode || 'full'
    });
  }

  // An agent outside AGENT_TOOLS that auth could not confirm (404 not found, or the
  // lookup failed) lists NOTHING, matching executeTool's refusal for the same case
  // (quox#671). The FND-2 floor is for DB-resolved agents auth actually knows.
  // toolNames is cleared too: _isCustomAgentAuthorized authorizes from the CACHED names,
  // so leaving the floor there let the second call inside the TTL skip the refusal.
  const unconfirmedCustom = !AGENT_TOOLS[agentKey] && (!dbOk || agentNotFound);
  const tools = unconfirmedCustom ? [] : Array.from(byName.values());
  if (unconfirmedCustom) toolNames = [];

  // quox#556 follow-up: only cache a SUCCESSFUL DB lookup. Caching the
  // DB-less fallback would silently re-serve "no assignment found" for up
  // to DB_TOOL_CACHE_TTL (60s) on every subsequent call during an auth
  // outage, including calls whose real (uncached) access_mode is
  // 'with_approval' — the exact governance bypass this follow-up closes.
  if (dbOk) {
    _dbToolCache.set(cacheKey, { tools, toolNames, agentNotFound, expiry: Date.now() + DB_TOOL_CACHE_TTL });
  }
  console.log(`[Tools] Resolved ${tools.length} tools for agent '${agentKey}' (${hardcodedTools.length} hardcoded + ${dbDescriptors.length} from DB, dbOk=${dbOk})`);
  return { tools, dbOk, agentNotFound };
}

async function getToolsForAgentAsync(agentId, orgId = null) {
  const { tools } = await _resolveToolsForAgent(agentId, orgId);
  return tools;
}

/**
 * #556: look up an agent's per-tool access_mode ('full' | 'read_only' |
 * 'with_approval'), sourced from auth's agent_tool_assignments via the same
 * 60s DB-tool cache getToolsForAgentAsync already maintains — no extra
 * fetch. Returns null when the tool has no DB assignment (hardcoded-only
 * tools never carry access_mode) so callers can treat null the same as
 * 'full' (no additional gating).
 *
 * quox#556 follow-up (2026-09-25): if the underlying auth-service DB lookup
 * itself failed (unreachable, timed out, non-2xx), we cannot legitimately
 * assert "no assignment" — a real 'with_approval' override could exist and
 * we simply couldn't ask. Returns the sentinel 'unknown' in that case so
 * approvalGate.js's caller can fail closed on it exactly like an explicit
 * 'with_approval', instead of silently falling through as if access_mode
 * were unset. AVAILABILITY TRADEOFF: while the auth-service DB lookup is
 * down, every tool call resolves to 'unknown' here and is gated for human
 * approval, not just ones with a configured 'with_approval' override.
 *
 * @param {string} agentId
 * @param {string} toolName - the emitted tool name (matches toolDescriptors[].name)
 * @returns {Promise<string|null>} 'full' | 'read_only' | 'with_approval' | 'unknown' | null
 */
async function getAccessModeForAgentTool(agentId, toolName, orgId = null) {
  const agentKey = (agentId || 'quox').toLowerCase();
  const { tools, dbOk } = await _resolveToolsForAgent(agentKey, orgId);
  if (!dbOk) return 'unknown';
  const tool = tools.find(t => t.name === toolName);
  return tool?.access_mode || null;
}

/**
 * Invalidate the DB tool cache for a specific agent.
 * Called after a bulk-assign operation so the next chat request
 * fetches fresh assignments from auth rather than returning stale data.
 *
 * @param {string} agentKey - Agent manifest ID (e.g. 'sentinel', 'cipher')
 */
function invalidateAgentToolCache(agentKey) {
  if (!agentKey) return;
  const key = agentKey.toLowerCase();
  // the cache is per org (see _dbToolCacheKey): clear this agent for every org
  let deleted = false;
  for (const k of [..._dbToolCache.keys()]) {
    if (k === key || k.endsWith(`::${key}`)) { _dbToolCache.delete(k); deleted = true; }
  }
  console.log(`[Tools] Cache invalidated for agent '${key}' (was cached: ${deleted})`);
}

/**
 * Check if a custom agent (from DB cache) is authorized to use a tool.
 * Returns true if authorized, false otherwise.
 */
function _isCustomAgentAuthorized(agentKey, toolName, orgId = null) {
  const cached = _dbToolCache.get(_dbToolCacheKey(agentKey, orgId));
  if (!cached || cached.expiry <= Date.now()) {
    return false; // No cache = no authorization info
  }
  return cached.toolNames.includes(toolName);
}

/**
 * Check if a tool name is a connector tool (prefixed with connector ID).
 * Returns { connectorId, toolName } or null.
 */
function parseConnectorTool(fullToolName) {
  const connectors = listConnectors();
  for (const c of connectors) {
    const prefix = `${c.id}_`;
    if (fullToolName.startsWith(prefix)) {
      return { connectorId: c.id, toolName: fullToolName.slice(prefix.length) };
    }
  }
  return null;
}

/**
 * Execute a tool by name with given input
 * @param {string} toolName - Tool name
 * @param {object} input - Tool input parameters
 * @param {object} ctx - Execution context { agentId, userId, orgId, _delegationDepth }
 * @returns {Promise<object>} Tool result
 */
/** Structured fields from quoxbrainRead's (stable, self-generated) header lines. */
function readResultFields(output, noteId) {
  const text = String(output || '');
  const pick = (re) => { const m = text.match(re); return m ? m[1].trim() : null; };
  const out = {
    noteId: pick(/\(noteId: ([^,\s)]+)/) || noteId,
    revision: pick(/\(revision: ([0-9a-f]+);/),
    vault: pick(/\(vault: (.+?)(?: \| |\)\s*$)/m),
    path: pick(/path: (.+?)(?: \| |\)\s*$)/m),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
}

// CORTEX-BENCH (ONE-BRAIN CX0): an attached session's tool calls run as the
// agent identity, whose user id is the synthetic 'service'. For the knowledge-
// brain tools that meant an owner who attached Cortex searched someone else's
// (empty) private scope and saved notes they could never see. For these tools
// only, the brain user is the HUMAN holding the attach lease (holder_user_id
// from the signed attach JWT): the same person could run the same read/write
// directly with their own session. Evidence still records the agent as actor
// and the holder separately; every other tool keeps the agent identity.
const BRAIN_HOLDER_TOOLS = new Set(['brain_view', 'recall', 'quoxbrain_search', 'quoxbrain_read', 'brain_save', 'brain_update', 'brain_delete', 'brain_restore', 'brain_garden_apply', 'brain_tags_apply', 'brain_related', 'brain_neighbours', 'brain_history', 'brain_context', 'brain_check', 'brain_why', 'brain_first', 'brain_brief', 'brain_suggestions']);
function brainHolderCtx(toolName, ctx = {}) {
  if (!ctx || !ctx.attachLeaseId || !ctx.holderUserId || !BRAIN_HOLDER_TOOLS.has(toolName)) return ctx;
  return { ...ctx, userId: String(ctx.holderUserId), brainUserFromHolder: true };
}

// quoxai/quox #1062: retired duplicates that still resolve for old callers (stored plans, scripts).
const RETIRED_TOOL_ALIASES = { keeper_backup_status: 'backup_status' };

// QUOXON 2026-10-17 / research follow-up: the start of a specialist's tool call is forwarded inside; the outcome
// (status, and a non-blank error on failure) is forwarded here, on every return path, as a second delegation.progress.
async function executeTool(toolName, input, ctx = {}) {
  // QUOXIDENTITY AS-12 (docs/OCULUS_AGENT_CONTRACT.md): agent oculus acts only for a person (a person-held attach or
  // the person's own chat turn), as that holder, inside its allowlist, with slot_say and create_inbox_item capped.
  // Here, at the one choke point every dispatch crosses, before anything else runs (lib/oculusGuard.js). A no-op for
  // every other agent.
  const oculusGate = await require('./oculusGuard.js').gate(toolName, input, ctx);
  if (oculusGate.refusal) return oculusGate.refusal;
  if (oculusGate.ctx !== ctx) {
    // VULCAN MINOR 3: the caller's own receipts (the tools/execute gold path) name the verified human too.
    if (ctx && typeof ctx === 'object') ctx.oculusHolder = oculusGate.ctx.oculusHolder;
    let r = null;
    try { r = await executeToolUnguarded(toolName, oculusGate.input, oculusGate.ctx); } finally { oculusGate.after(r); }
    return r;
  }
  return executeToolUnguarded(toolName, input, ctx);
}
async function executeToolUnguarded(toolName, input, ctx = {}) {
  // Auth-refusal short-circuit: after the first auth refusal in a turn, no further tool runs (lib/authRefusalGuard.js).
  const guard = require('./authRefusalGuard.js');
  const skipped = guard.shortCircuit(ctx, toolName);
  if (skipped) return skipped;
  // TOOL-FAILS: an identical call that already failed this turn returns its error instead of running again.
  const repeat = require('./repeatFailureGuard.js');
  const repeated = repeat.shortCircuit(ctx, toolName, input);
  if (repeated) return repeated;
  // QUOXON 2026-11-04: inside one delegation, an identical READ returns its earlier result instead of running
  // again (keeper re-ran keeper_audit_log {limit:50} three times and blew the 90 s deadline). lib/delegationReadMemo.js
  const memo = require('./delegationReadMemo.js');
  const remembered = memo.shortCircuit(ctx, toolName, input);
  if (remembered) return remembered;
  let raw = await executeToolInner(toolName, input, ctx);
  // NQ-KUMA-11: a tool's display_block (the kuma_board picture) is shown by the live turn that owns this
  // conversation, so it reaches the user even through a delegation; the model sees display_shown instead.
  try { raw = require('./delegatePassthrough.js').forwardDisplayBlock(toolName, ctx, raw); } catch { /* display only */ }
  const result = guard.noteResult(ctx, toolName, raw);
  repeat.noteResult(ctx, toolName, input, result);
  memo.noteResult(ctx, toolName, input, result);
  try { require('./delegatePassthrough.js').forwardDelegateProgress(toolName, input, ctx, result); } catch { /* progress only */ }
  return result;
}
async function executeToolInner(toolName, input, ctx = {}) {
  // WORKER2 review: an aliased call records the name that was asked for, in the result (so it
  // reaches tool.finished and the receipts) and as an envelope. The grant/hat checks run on the
  // RESOLVED name, so an agent that holds only keeper_backup_status (a custom or DB agent) is now
  // denied, fail-closed.
  if (RETIRED_TOOL_ALIASES[toolName]) {
    const requestedAs = toolName;
    const resolved = RETIRED_TOOL_ALIASES[toolName];
    try { ctx.emitEnvelope?.({ intent: 'quox.tool.alias', payload: { tool: resolved, requested_as: requestedAs, agent: ctx.agentId || null, issue: 'quox#1062' } }); } catch { /* evidence only */ }
    const r = await executeTool(resolved, input, ctx);
    return r && typeof r === 'object' && !Array.isArray(r) ? { ...r, requested_as: requestedAs, resolved_as: resolved } : r;
  }
  ctx = brainHolderCtx(toolName, ctx);
  // QUOXON 2026-10-17: a specialist's real tool call reaches the live outer turn's spinner
  // (delegation.progress), so a delegation is not 70 s of silence. Best-effort, never gates.
  try { require('./delegatePassthrough.js').forwardDelegateProgress(toolName, input, ctx); } catch { /* progress only */ }
  // HYPERION follow-up 2026-10-17: operator-only tools (proof_status) run only for the instance
  // operator's org or an instance admin, checked here on every dispatch, before any side effect.
  {
    const operatorRefusal = await require('./operatorOnlyTools').operatorOnlyRefusal(toolName, ctx);
    if (operatorRefusal) return { success: false, error: operatorRefusal, operator_only: true };
    // quox#2174: the instance Prometheus tools run only for the operator ORG (defence in depth; the executor's own
    // resolvePrometheusTarget refusal stays the authority, this just stops before the executor is reached).
    const promRefusal = await require('./operatorOnlyTools').operatorOnlyPrometheusRefusal(toolName, ctx);
    if (promRefusal) return promRefusal;
  }
  // VULCAN MCP-02 (owner decision 2a): a viewer's or runner's agent runs read tools only (lib/roleToolCap.js).
  {
    const roleRefusal = require('./roleToolCap.js').roleToolRefusal(toolName, input, ctx);
    if (roleRefusal) return roleRefusal;
  }
  // Q-ORCH GW-P0 item 6: IDENTITY. A delegated hop's user-scoped tool runs only as the human who started the work
  // (the invocation's initiating_user_id); a hop that lost that human, or stands a system actor in for it, is refused
  // here with reason 'identity', never run as 'owner' or a service user (lib/delegationIdentity.js). Ahead of the
  // system-actor refusal so a user-less CLI hop (system actor turn token) is refused for what it is. Root turns are
  // never judged. The attenuation check (after the hat gate, below) is the other half of the delegation choke. Witnessed.
  {
    const idDeny = require('./delegationIdentity.js').identityDecision(toolName, ctx);
    if (idDeny) {
      const inv = ctx.delegationInvocation || null;
      const child = (inv && inv.child_agent) || String(ctx.agentId || '').toLowerCase() || null;
      const parent = (inv && inv.parent_agent) || null;
      console.warn(`[Delegation][GW-P0 identity-deny] ${child || '?'} may not run ${toolName}: ${idDeny.why} (org=${ctx.orgId || '?'}, depth ${inv ? inv.depth : Number(ctx._delegationDepth) || 0})`);
      try {
        if (_auditEmitter) _auditEmitter({
          type: 'event', from: `agent.${child || 'unknown'}`, to: `tool.${toolName}`, intent: 'quox.agent.delegate',
          corr: ctx.session_id || ctx.conversationId || undefined,
          payload: { kind: 'delegation.denied', outcome: 'denied', reason: 'identity', why: idDeny.why, tool: toolName, parent,
            target: child, chain: inv && Array.isArray(inv.ancestor_chain) ? inv.ancestor_chain : null, invocation_id: (inv && inv.invocation_id) || null,
            org_id: ctx.orgId || (inv && inv.org_id) || null, user_id: (inv && inv.initiating_user_id) || null,
            depth: inv ? inv.depth : Number(ctx._delegationDepth) || 0 },
        });
      } catch (e) { console.warn(`[Delegation] identity witness failed: ${e.message}`); }
      return require('./delegationInvocation.js').delegationRefusal({ reason: 'identity', parent, target: child, tool: toolName });
    }
  }
  // RunActor slice 2: a scheduled/workflow run's system actor cannot use tools that act as a person.
  {
    const systemRefusal = require('./systemActor.js').systemActorRefusal(toolName, ctx);
    if (systemRefusal) return { success: false, error: systemRefusal, system_actor: true };
  }
  // QUOXHAT P-C.4 — COMPLETE MEDIATION. The chat/MCP/internal legs pre-resolve
  // the hat and arm ctx.hatManifest; but a handful of direct tool routes (e.g.
  // POST /docker/containers/:id/:action) call executeTool with an org context
  // and NO manifest, so under enforce they ran ungated. Rather than arm each
  // route by hand (fragile — the next new route forgets), make the single choke
  // point every dispatch crosses self-arm: if this is an org-scoped call with no
  // manifest, resolve+arm the hat here. Fires ONLY when ctx.orgId is set AND no
  // manifest was pre-armed, so it never double-gates the chat path and never
  // touches org-less collector-internal diagnostics. Only tightens enforce orgs
  // (preview/unknown → no manifest set → no gate). Never throws: a resolve
  // failure for a known-enforcing org fails CLOSED (buildFailClosedManifest),
  // everything else proceeds on the legacy path. Resolves are cached, so the
  // added cost is one cached lookup on the rare un-armed route.
  if (ctx.orgId && !ctx.hatManifest && require('./hatManifest').lastKnownEnforcement(ctx.orgId) === 'enforce') {
    // Cheap pre-filter (P-C.3 durable memory): ONLY orgs we already know can
    // enforce pay for a resolve here. Orgs never observed enforcing — the
    // overwhelming majority, and every org-scoped unit test — skip entirely, so
    // the auto-arm adds no fetch and no behaviour change on the common path.
    // The normal chat/leg traffic populates lastKnownEnforcement, so by the time
    // a direct route is hit the enforce org is known; a first-ever call before
    // any resolve is the same "never observed" residual P-C.3 documents.
    try {
      const { resolveHatForTurn, buildTurnManifest, buildFailClosedManifest } = require('./hatManifest');
      const hatTurn = await resolveHatForTurn({
        orgId: ctx.orgId,
        userId: ctx.userId || null,
        conversationId: ctx.session_id || ctx.conversationId || null,
        agent: ctx.agentId || null,
      });
      if (hatTurn?.enforcement === 'enforce' && hatTurn.hat) {
        const grant = await getToolsWithConnectors(ctx.agentId, ctx.orgId);
        const manifest = buildTurnManifest({ agentTools: grant, hat: hatTurn.hat, loadedBundles: hatTurn.binding?.loaded_bundles || [], agent: ctx.agentId || null });
        if (manifest) {
          ctx.hatManifest = {
            enforced: true,
            authzToolNames: manifest.authzToolNames,
            grantToolNames: manifest.grantToolNames,
            authzMode: manifest.authzMode,
            authorizedAgents: manifest.authorizedAgents,
            delegationScoped: manifest.delegationScoped,
            toolNames: manifest.toolNames,
            hatKey: manifest.hatKey, hatId: manifest.hatId, revision: manifest.revision, digest: manifest.digest,
            _autoArmed: true, // provenance: gated by complete-mediation, not a leg
          };
        }
      } else if (!hatTurn) {
        const fc = buildFailClosedManifest(ctx.orgId);
        if (fc) { fc._autoArmed = true; ctx.hatManifest = fc; }
      }
    } catch (autoArmErr) {
      try {
        const { buildFailClosedManifest } = require('./hatManifest');
        const fc = buildFailClosedManifest(ctx.orgId);
        if (fc) { fc._autoArmed = true; ctx.hatManifest = fc; }
      } catch { /* leave unarmed → legacy path */ }
      console.warn(`[QUOXHAT] complete-mediation auto-arm failed for org=${ctx.orgId} tool=${toolName}: ${autoArmErr?.message}`);
    }
  }

  // QUOXHAT P-B: the authorization gate. The AUTHORIZATION set (authzToolNames
  // = the agent's grant ceiling ∩ the hat's mode rule) is what gates execution,
  // NOT the presentation set (toolNames, what the model was shown). This is the
  // core #657 reframe: shrinking the presented set for focus/128-cap no longer
  // forbids execution, and an unadvertised-but-eligible tool the model asks for
  // still runs. Only fires on an ENFORCED manifest; preview/legacy turns change
  // nothing. Named denial with a precise reason (not-granted vs mode-forbidden)
  // so the model and the audit trail see exactly why, and so brutaloop can
  // assert ZERO DISPATCH on a denial rather than just an error string.
  //
  // Defensive fallback: if an enforced manifest somehow lacks authzToolNames
  // (pre-P-B shape), gate on the presentation set rather than fail OPEN —
  // availability/shape drift must never expand authority.
  if (ctx.hatManifest?.enforced) {
    const authz = ctx.hatManifest.authzToolNames || ctx.hatManifest.toolNames;
    // QUOXON-ASK J2 (quox#852): fail-closed because the hat could not be resolved (auth slow
    // or down, no last-known-good hat). Same denial, said plainly instead of a bare hat key.
    if (ctx.hatManifest.resolveFailed && authz && !authz.has(toolName)) {
      console.warn(`[QUOXHAT] tool '${toolName}' denied: hat unresolved (fail-closed), agent=${ctx.agentId || '?'}, org=${ctx.orgId || '?'}`);
      return {
        success: false,
        error: `Couldn't load ${ctx.agentId || 'this agent'}'s permissions (the auth service was slow or unreachable), so ${toolName} did not run. Try again in a moment.`,
        hatDenied: true,
        hatResolveFailed: true,
        hatDenyReason: 'hat_unresolved',
        hat: ctx.hatManifest.hatKey,
        hatRevision: ctx.hatManifest.revision,
      };
    }
    // QUOXON-ASK J2 (quox#868): the human asked for this directly and the tool is granted
    // and not privileged: their request is the authorization, not a hat switch. Witnessed.
    let directHat = null;
    if (authz && !authz.has(toolName)) {
      try { directHat = await require('./hatDirectAccess.js').directHatAccess(toolName, ctx); } catch { directHat = null; }
      if (directHat) {
        console.log(`[QUOXHAT] tool '${toolName}' outside hat '${ctx.hatManifest.hatKey}' runs on the direct request of ${directHat.userId} (non-privileged, granted), agent=${ctx.agentId || '?'}, org=${ctx.orgId || '?'}`);
        if (typeof ctx.emitEnvelope === 'function') {
          try { ctx.emitEnvelope({ intent: 'quox.hat.direct_request', payload: { tool: toolName, hat: ctx.hatManifest.hatKey, agent: ctx.agentId || null, human: directHat.userId, conversation: ctx.conversationId || ctx.session_id || null } }); } catch { /* evidence never blocks */ }
        }
      }
    }
    // quox#908 follow-up: a tool reached only via on_demand_reads is offered as a READ. Its write
    // actions (grafana_dashboards.annotate) are refused here, never executed silently.
    if (ctx.hatManifest.onDemandOnly?.has(toolName) && require('./turnToolSelection.js').isWriteAction(toolName, input)) {
      console.warn(`[QUOXHAT] tool '${toolName}' action '${input && input.action}' refused: write action via on_demand_reads only, hat '${ctx.hatManifest.hatKey}', agent=${ctx.agentId || '?'}, org=${ctx.orgId || '?'}`);
      return {
        success: false,
        error: `Not run: ${toolName} action '${input.action}' changes state, and ${toolName} is only available here as a read. Ask for it directly (for example "annotate the dashboard with ...") and it will be done with your OK; do not retry it as a read.`,
        hatDenied: true,
        hatDenyReason: 'write_action_on_demand_read',
        hat: ctx.hatManifest.hatKey,
        hatRevision: ctx.hatManifest.revision,
      };
    }
    if (authz && !authz.has(toolName) && !directHat) {
      const grantSet = ctx.hatManifest.grantToolNames;
      const notGranted = grantSet ? !grantSet.has(toolName) : null;
      const reason = notGranted === true
        ? 'not granted to this agent'
        : notGranted === false
          ? `forbidden by hat '${ctx.hatManifest.hatKey}' mode (${ctx.hatManifest.authzMode || 'restrictive'})`
          : `outside hat '${ctx.hatManifest.hatKey}' authorization`;
      console.warn(`[QUOXHAT] tool '${toolName}' denied (P-B authz): ${reason} — hat '${ctx.hatManifest.hatKey}' rev ${ctx.hatManifest.revision}, agent=${ctx.agentId || '?'}, org=${ctx.orgId || '?'}`);
      // QUOXON-FW3: name who DOES hold the tool so the delegating model stops
      // guessing. Informational only; the gate above is unchanged.
      const heldBy = notGranted === true ? holdersOfTool(toolName, ctx.agentId) : [];
      // QUOXON-PROOF (quox#819): a name no tool defines (a phantom like host_health_check
      // or whoami) is not a grant problem. Say it does not exist, so the model stops
      // retrying it and finds the real tool, instead of reporting a withheld capability.
      let unknownTool = false;
      if (notGranted === true && heldBy.length === 0 && !TOOL_DEFS[toolName]) {
        try { unknownTool = !parseConnectorTool(toolName); } catch { unknownTool = false; }
      }
      // DELEGATION (HYPERION study): a READ held by exactly one other agent runs as a one-hop
      // delegation to it (depth 1, reads only, the caller's hat must allow delegate_to_agent, the
      // hop itself is gated by executeTool). Anything else falls through to the denial text.
      if (notGranted === true && !unknownTool && heldBy.length === 1) {
        const hop = await require('./autoDelegate.js').maybeAutoDelegateRead({
          toolName, input, ctx, heldBy, authz,
          runDelegate: (dInput, dCtx) => executeTool('delegate_to_agent', dInput, dCtx),
        });
        if (hop) return hop;
      }
      // QUOXON handoff offer (2026-10-17 21:58): the attached agent itself cannot delegate, so "Delegate to: ..." made it
      // ask the user to pick an agent beside the handoff card. On its own turn it is told the card is coming instead.
      let handoffNote = null;
      if (notGranted === true && !unknownTool && heldBy.length) {
        try { handoffNote = require('./handoffSuggest.js').noteScopeRefusal(ctx, toolName); } catch { handoffNote = null; }
      }
      return {
        success: false,
        error: unknownTool
          ? `Tool ${toolName} does not exist in Quox (no tool has that name). Do not retry it; find the right tool with more_tools or hat_catalogue, or say plainly that you have no tool for this.`
          : notGranted === true
          ? (explainUnconnectedConnector(toolName, ctx.agentId) || (handoffNote ? `Tool ${toolName} is not granted to agent ${ctx.agentId || '?'}. ${handoffNote}` : `Tool ${toolName} is not granted to agent ${ctx.agentId || '?'}. ${describeHolders(heldBy)}`))
          : `Tool ${toolName} is ${reason}. Switch hats, propose a scope change, or delegate to a specialist.`,
        ...(notGranted === true ? { heldBy } : {}),
        ...(unknownTool ? { unknownTool: true } : {}),
        ...(handoffNote ? { handoffOffered: true } : {}),
        hatDenied: true,
        hatDenyReason: notGranted === true ? 'not_granted' : 'mode_forbidden',
        hat: ctx.hatManifest.hatKey,
        hatRevision: ctx.hatManifest.revision,
      };
    }
  }

  // Q-ORCH GW-P0 item 1 (A20): per-hop attenuation. A delegated child runs under the server-minted invocation its hop
  // carried (lib/delegationInvocation.js); a tool outside its authorized_scope (the parent's scope INTERSECT the child's
  // grant, plus the universal floor) is refused here, after the hat gate and BEFORE policy and approval. No direct-
  // request exemption: the human asked the agent at the top of the chain, not this one. A null scope (the orchestrator
  // hop, A20) is not narrowed. Witnessed.
  if (ctx.delegationInvocation && ctx.delegationInvocation.authorized_scope instanceof Set
    && !ctx.delegationInvocation.authorized_scope.has(toolName)) {
    const inv = ctx.delegationInvocation;
    console.warn(`[Delegation][GW-P0 attenuation-deny] ${inv.child_agent} may not run ${toolName}: outside the scope ${inv.parent_agent} handed on (chain ${inv.ancestor_chain.join('>')}, org=${ctx.orgId || '?'})`);
    try {
      if (_auditEmitter) _auditEmitter({
        type: 'event', from: `agent.${inv.child_agent}`, to: `tool.${toolName}`, intent: 'quox.agent.delegate',
        corr: ctx.session_id || ctx.conversationId || undefined,
        payload: { kind: 'delegation.denied', outcome: 'denied', reason: 'attenuation', tool: toolName, parent: inv.parent_agent,
          target: inv.child_agent, chain: inv.ancestor_chain, invocation_id: inv.invocation_id,
          org_id: ctx.orgId || inv.org_id || null, user_id: ctx.userId || inv.initiating_user_id || null, depth: inv.depth },
      });
    } catch (e) { console.warn(`[Delegation] attenuation witness failed: ${e.message}`); }
    return require('./delegationInvocation.js').delegationRefusal({ reason: 'attenuation', parent: inv.parent_agent, target: inv.child_agent, tool: toolName });
  }

  // LICENSE-LAUNCH LL-6d: governed-agent entitlement gate. If ctx.agentId is a
  // paid governed agent (AGENT_REQUIRES_PLUGIN — GRIPE is the first, its id is
  // in the auth service's GOVERNED_PLUGIN_IDS), the caller org must hold that
  // entitlement or EVERY tool call is refused HERE — before any tool (connector
  // or native) runs. This is the single choke point every dispatch path crosses,
  // so it covers direct selection in ordinary chat AND QUOX/BOB delegation
  // (which lands with ctx.agentId set to the delegate). Fail CLOSED: a lookup
  // that throws denies, mirroring the LE-3f data-plane gate's posture — an
  // entitlement check that opens on error is not enforcement.
  if (ctx.agentId) {
    const requiredPlugin = getRequiredPluginForAgent(ctx.agentId);
    if (requiredPlugin) {
      const orgId = ctx.orgId || 'default';
      let v = { licensed: false, unavailable: false };
      try {
        v = await agentGateVerdict(orgId, requiredPlugin);
      } catch (_) {
        v = { licensed: false, unavailable: false }; // fail closed
      }
      if (v.unavailable) {
        console.warn(`[Tools] LICENSE check unavailable: agent '${ctx.agentId}' needs '${requiredPlugin}' (org=${orgId})`);
        return licenceUnavailable(requiredPlugin);
      }
      if (!v.licensed) {
        console.warn(`[Tools] LICENSE denied: agent '${ctx.agentId}' requires the '${requiredPlugin}' entitlement (org=${orgId})`);
        return licenceRefusal(`Agent ${ctx.agentId}`, requiredPlugin);
      }
    }
  }

  // X-PLUGIN phase 9: governed-TOOL entitlement gate, actor-independent (see
  // TOOL_REQUIRES_PLUGIN above). Placed at the same choke as the agent gate so
  // every dispatch path crosses it; connector capabilities get the equivalent
  // gate inside the bridge (CAPABILITY_REQUIRES_PLUGIN). Fail CLOSED.
  {
    const requiredPluginForTool = getRequiredPluginForTool(toolName);
    if (requiredPluginForTool) {
      const orgId = ctx.orgId || 'default';
      let v = { licensed: false, unavailable: false };
      try {
        v = await agentGateVerdict(orgId, requiredPluginForTool);
      } catch (_) {
        v = { licensed: false, unavailable: false }; // fail closed
      }
      if (v.unavailable) {
        console.warn(`[Tools] LICENSE check unavailable: tool '${toolName}' needs '${requiredPluginForTool}' (org=${orgId})`);
        return licenceUnavailable(requiredPluginForTool);
      }
      if (!v.licensed) {
        console.warn(`[Tools] LICENSE denied: tool '${toolName}' requires the '${requiredPluginForTool}' entitlement (org=${orgId})`);
        return licenceRefusal(`The ${toolName} tool`, requiredPluginForTool);
      }
    }
  }

  // Check if this is a connector tool (e.g., github_list_repos → connector=github, tool=list_repos)
  // CONNFAC Phase 0 — a static tool of the SAME NAME wins over connector prefix
  // routing. Without this, six real tools were unreachable: the prefix match
  // returned unconditionally, so github_create_pull_request, grafana_dashboards
  // and discord_{list_bindings,diagnose,bind_channel,unbind_channel} were handed
  // to a connector that has no such tool and their implementations never ran.
  // Deliberately consults ONLY the hardcoded TOOL_DEFS map (own properties), not
  // getToolDef's org-dynamic/toolsmith lookup, so an org-created dynamic tool
  // named like a connector tool cannot inversely hijack the connector path.
  // New collisions are surfaced at module init by validateConnectorNamespace.
  const connectorParsed = Object.prototype.hasOwnProperty.call(TOOL_DEFS, toolName)
    ? null
    : parseConnectorTool(toolName);
  if (connectorParsed) {
    // AGENT-OVERHAUL-2 FIX 1 — per-agent connector-family RBAC, checked BEFORE
    // dispatch to the bridge (previously this branch ran ahead of any RBAC
    // check at all). Mirrors the native-tool RBAC below: only enforced when
    // ctx.agentId is present, and denies with the same honest not-authorized
    // shape rather than a silent pass-through.
    if (ctx.agentId) {
      const allowedFamilies = getConnectorFamiliesForAgent(ctx.agentId);
      if (!allowedFamilies.includes(connectorParsed.connectorId)) {
        console.warn(`[Tools] RBAC denied (connector): ${ctx.agentId} attempted ${toolName} (family=${connectorParsed.connectorId})`);
        return { success: false, error: `Agent ${ctx.agentId} is not authorized to use ${toolName}` };
      }
      // SEC-AUDIT (2026-08-11) S2 — defense in depth: enforce the same
      // per-agent tool-name allowlist at execution time, not only at
      // tool-offering time (getToolsWithConnectors). Closes the path where a
      // prompt-injected instruction (e.g. via an unsanitised build_receipts
      // message reaching bob's context) asks the agent to call a tool name
      // it was never actually offered but that its connector family would
      // otherwise still let through.
      const toolAllowlist = getConnectorToolAllowlistForAgent(ctx.agentId);
      if (toolAllowlist && !toolAllowlist.includes(toolName)) {
        console.warn(`[Tools] RBAC denied (connector tool-allowlist): ${ctx.agentId} attempted ${toolName}`);
        return { success: false, error: `Agent ${ctx.agentId} is not authorized to use ${toolName}` };
      }
    }
    const orgId = ctx.orgId || 'default';
    // QUOXTRUST T9/D4 (finding 5.1): GOV-4 org governance/safety policy for
    // connector tools is enforced INSIDE executeConnectorTool (the shared bridge
    // choke every connector caller crosses — agent, direct HTTP route, gripe
    // handler), so one policy governs every path, not just this one.
    console.log(`[Tools] Routing ${toolName} to connector bridge (${connectorParsed.connectorId}/${connectorParsed.toolName})`);
    let connectorResult;
    try {
      connectorResult = await executeConnectorTool(orgId, connectorParsed.connectorId, connectorParsed.toolName, input, ctx);
    } finally {
      // VULCAN FND_01M7KEKZ0766FRD2PP2WQKM3C5 (APPROVAL-SPAM 4/6): this call reached the connector bridge, which talks
      // to an outside service, so whatever it returned (a result, or a failure carrying provider text) is outside
      // content in the conversation now: taint it for every LATER call. Decided from the bridge route (the connector
      // id as the provider), never a tool-name list, and noted only after the bridge returns, so the call is not judged
      // by its own taint. Calls refused above (RBAC, allowlist) never reach here and bring nothing in.
      try { require('./directRequestRegistry.js').noteToolForTaint(ctx, toolName, { _provider: connectorParsed.connectorId }); } catch { /* never blocks */ }
    }
    // QDIS-NEXT #439: gripe-feed real completion hook — gripe agent only,
    // real connector-bridge success only (never on every call/attempt/
    // failure). Deliberately scoped narrower than CONNECTOR_FAMILIES.github
    // (which BOB also shares) so BOB's own issue-filing doesn't double up
    // into gripe's feed. See gripeFeedLog.js header for the full call chain.
    if (ctx.agentId === 'gripe' && connectorParsed.connectorId === 'github' && connectorParsed.toolName === 'create_issue'
      && connectorResult && connectorResult.success && connectorResult.result) {
      logGripeIssueFiled({
        source: 'chat',
        repo: input && input.repo,
        number: connectorResult.result.number,
        title: connectorResult.result.title,
        url: connectorResult.result.url,
      });
    }
    return connectorResult;
  }

  const tool = getToolDef(toolName, ctx?.orgId);
  if (!tool) {
    return { success: false, error: `Unknown tool: ${toolName}` };
  }

  // APPROVAL-SPAM 4/6: a tool that pulls in content from OUTSIDE the org
  // (web, email body, issue, any connector) taints a human-driven conversation
  // until the human's next message, so a later action does not run on their
  // say-so when it may have been steered by what was just read. The taint is
  // noted AFTER the tool runs (below the execute): outside content enters the
  // conversation only with the result, so a call is never judged by its own
  // taint (WAZ 2026-11-17: an entity alerts_silence, _provider so tainting,
  // held its own direct ask).
  // QUOXON mail/email-read: who is directly driving this conversation, read BEFORE this call
  // taints it (email_read is itself a tainting tool), for the mailbox fallback below.
  let _humanBeforeThisCall = null;
  if (tool.credentialedIntegration?.toolType === 'email_account' && toolName === 'email_read') {
    try { _humanBeforeThisCall = require('./directRequestRegistry.js').isDirectRequest(ctx.conversationId || ctx.session_id, ctx.orgId); } catch { /* none */ }
  }

  // RBAC: Check if the agent is authorized to use this tool
  if (ctx.agentId) {
    const agentKey = canonicalAgentId(ctx.agentId);
    // QUOXHAT P-A + MISSION D1 — the universal floors (narrow governance tools +
    // Tier-0 self-reads) are granted to EVERY agent at getToolsForAgent, so they
    // must also pass THIS native RBAC, which consults the raw AGENT_TOOLS map /
    // custom-agent DB assignments (NOT getToolsForAgent). Without this skip, a
    // specialist's own hat_catalogue/inbox_pending would be stripped back out
    // here after already passing the P-B hat gate above. These tools are
    // authorized by construction — self-scoped, zero-effect reads and in-hat
    // governance that only lets the agent inspect/ask — never per-agent.
    const isUniversalFloor = GOVERNANCE_TOOLS.includes(toolName) || TIER0_READ_TOOLS.includes(toolName);
    const allowedTools = AGENT_TOOLS[agentKey];
    if (allowedTools) {
      // Core agent — check hardcoded list
      if (!allowedTools.includes(toolName) && !isUniversalFloor) {
        // TOOLSMITH-FIX-1: toolsmith agent is authorised for any tool
        // that resolves through the dynamic toolsmith executor branch
        // (executor_type='toolsmith' in toolDefinitionsStore).
        const dynamicToolsmith = agentKey === 'toolsmith' && tool && tool._executorType === 'toolsmith';
        if (!dynamicToolsmith) {
          console.warn(`[Tools] RBAC denied: ${agentKey} attempted ${toolName}`);
          return { success: false, error: `Agent ${agentKey} is not authorized to use ${toolName}` };
        }
        console.log(`[Tools] RBAC allow (toolsmith-dynamic): toolsmith → ${toolName} (org=${tool._orgId})`);
      }
    } else {
      // Custom agent — check DB cache; on miss, RESOLVE from auth now and fail
      // CLOSED. QUOXTRUST T-AUTH/D2 (WP1.4, codex fault-matrix 2026-09-28): the
      // old fallback granted any UNKNOWN agent the orchestrator's whole quox-level
      // toolset whenever the cache was cold ("graceful for fresh deploys") — an
      // unauthenticated-identity fail-open at the RBAC gate. Fresh deploys stay
      // graceful the honest way: fetch-on-miss resolves the agent's REAL
      // assignments (only successful lookups are cached, quox#556); an agent the
      // auth DB does not know, or a lookup that cannot be made (dbOk=false),
      // DENIES rather than guesses.
      //
      // quox#671 (2026-10-03): the universal floor used to SKIP this lookup,
      // so an agent auth had never heard of still got the Tier-0 reads. The
      // floor is for agents that EXIST: a floor tool now passes only once the
      // lookup succeeds (dbOk: auth answered 200, i.e. a known agent or an
      // active resident). A 404 (unknown) or an unreachable auth still denies.
      if (!_isCustomAgentAuthorized(agentKey, toolName, ctx.orgId || null)) {
        let resolved = null;
        try {
          resolved = await _resolveToolsForAgent(agentKey, ctx.orgId || null);
        } catch {
          resolved = null;
        }
        // An agent auth definitively does not know is denied even the floor (quox#671); the
        // 79492c1dc "not found = successful lookup" reading is for access_mode only.
        const authorized = !!(resolved && resolved.dbOk && !resolved.agentNotFound && (isUniversalFloor || (
          Array.isArray(resolved.tools)
          && resolved.tools.some((t) => t && t.name === toolName))));
        if (!authorized) {
          const why = resolved && resolved.dbOk ? 'no assignment' : 'assignment lookup unavailable, blocked closed';
          console.warn(`[Tools] RBAC denied (custom): ${agentKey} attempted ${toolName} (${why})`);
          return { success: false, error: `Agent ${agentKey} is not authorized to use ${toolName}` };
        }
      }
    }
  }

  // VULCAN FND_01M6M9K01JDMW2C7XXNVK05YT7: ssh_exec and the other tools that run on a fleet host through the instance
  // Bastion are the operator's; another org is refused here, before any card or Bastion call (operatorOnlyTools.js).
  {
    const hostRefusal = await require('./operatorOnlyTools').instanceHostExecRefusal(toolName, ctx);
    // QUOXON: a scope refusal names a registered governed sibling the caller can use, if the table has one; the turn
    // names it only if it already offers it (lib/scopeRefusalFallback.js).
    if (hostRefusal) return require('./scopeRefusalFallback.js').withScopeFallback(toolName, input || {}, hostRefusal);
  }
  // VULCAN FND_01M6QA1BS34DXKGEZH23EXAYTD: every proxmox_* tool. The instance cluster (env token, Bastion, pool,
  // rehearsal, doctor) is the operator's: another org's action is refused here (after the agent grant check), before the governance monitor or
  // withApprovalGate can raise a card, and its reads run only on its own vault credential (operatorOnlyTools.js).
  {
    const proxmoxRefusal = await require('./operatorOnlyTools').instanceProxmoxRefusal(toolName, input || {}, ctx);
    if (proxmoxRefusal) return proxmoxRefusal;
  }
  const agentLabel = ctx.agentId || 'unknown';
  console.log(`[Tools] ${agentLabel} executing ${toolName}:`, summarizeToolInputForLog(input)); // QUOXTRUST v1.4 CF1: redacted, never raw input

  // VAULT-P5.H (F4) — a tool may declare `credentialedIntegration: { toolType }`
  // to opt into agent-scoped vault resolution instead of requiring the
  // caller to already know a specific credential_id: when the caller omits
  // credential_id, resolve one via resolveForAgent's caller
  // (agent_credential_assignments -> org default -> instance -> env),
  // lease-gated by the org's vault.lease_enforcement mode. Tools that always
  // require an explicit, caller-chosen credential_id (e.g. email_read/
  // email_send today) simply never set this and are unaffected.
  // VULCAN FND_01M6Q5V3BG2W0C8G8XQE29JCXJ: an explicit credential_id is AUTHORIZED, never trusted. It runs only
  // when it is the credential resolution would hand this caller (its assignment / org default, or for
  // email_read the verified human's one InboxQ mailbox); anything else is refused before the tool runs, so a
  // credential id learned from an error, a log or another agent grants nothing. Fail closed on lookup errors.
  // Scope: email_account (email_read/email_send, the only credentialedIntegration tools in TOOL_DEFS today).
  // Widening to every toolType changes the pinned VAULT-P5.H "explicit id skips resolution" contract
  // (vaultResolveForAgentDispatch.test.js), which needs its own reviewed test change.
  // Keyed on credential_id ALONE (VULCAN 2nd review): /api/internal/tools/execute gives a service-key caller
  // no ctx.orgId when the org rides in the input, and the tool resolves the org from input the same way, so
  // authorize on that org; no org or no agent = refused, never skipped.
  if (tool.credentialedIntegration?.toolType === 'email_account' && input?.credential_id) {
    const asked = String(input.credential_id);
    const credOrg = ctx.orgId || require('./toolExecuteOrgScope.js').resolveToolOrgId(ctx, input);
    const resolved = (credOrg && ctx.agentId) ? await resolveCredentialForAgent(credOrg, ctx.agentId, tool.credentialedIntegration.toolType) : null;
    let allowed = !!(resolved && !resolved.leaseBlocked && resolved.credentialId && String(resolved.credentialId) === asked);
    if (!allowed && ctx._claimedApproval) {
      // A human approved THIS stored input (toolResume sets _claimedApproval server-side, bound to tool + org +
      // input; never model-writable): the approval is the authorization for the credential it names
      // (InboxQ draft send, quox#1514).
      const c = ctx._claimedApproval;
      let approvedCred = null;
      try { approvedCred = JSON.parse(c.input_json || 'null')?.credential_id ?? null; } catch { approvedCred = null; }
      allowed = !!credOrg && c.tool_name === toolName && String(c.org_id) === String(credOrg) && approvedCred != null && String(approvedCred) === asked;
    }
    if (!allowed && _humanBeforeThisCall && ctx.orgId && ctx.agentId) {
      const mailbox = await _inboxqMailboxForHuman(ctx, _humanBeforeThisCall);
      allowed = !!(mailbox && String(mailbox.credentialId) === asked);
    }
    if (!allowed) {
      console.warn(`[Tools] ${toolName} refused: ${ctx.agentId || '<no agent>'} named a ${tool.credentialedIntegration.toolType} credential it is not allowed (org ${credOrg ? 'known' : 'missing'})`);
      return { success: false, error: 'credential_not_authorized', detail: `The ${tool.credentialedIntegration.toolType} credential named is not assigned to agent ${ctx.agentId || '<none>'}. Do not pass a credential id; ask the person to connect or assign one (\`quox mail accounts\`).` };
    }
  }
  if (tool.credentialedIntegration?.toolType && !input?.credential_id && ctx.orgId && ctx.agentId) {
    const resolved = await resolveCredentialForAgent(ctx.orgId, ctx.agentId, tool.credentialedIntegration.toolType);
    if (resolved?.leaseBlocked) {
      console.warn(`[Tools] ${toolName} blocked: lease required for ${ctx.agentId}/${tool.credentialedIntegration.toolType} (${resolved.leaseReason})`);
      return { success: false, error: resolved.leaseReason || 'lease_required' };
    }
    if (resolved?.credentialId) {
      input = { ...input, credential_id: resolved.credentialId, _resolvedCredential: resolved.credentials || null };
    } else if (_humanBeforeThisCall) {
      // QUOXON mail/email-read (ev_mw423kjl_92b624): nothing assigned and no org default, so the
      // first email_read failed and a retry only worked because the error named the InboxQ
      // credential. A verified human directly asking (undelegated, untainted, same user) may read
      // the ONE mailbox their org connected in InboxQ: they can already read it there, so this
      // grants nothing new. Agent-only, delegated or ambiguous calls keep the quox#813 refusal.
      const mailbox = await _inboxqMailboxForHuman(ctx, _humanBeforeThisCall);
      if (mailbox) input = { ...input, credential_id: mailbox.credentialId };
    }
  }

  // QUOXTRUST T1/D1 unification: produce the ONE canonical action for this
  // execution AFTER credential resolution (line ~11119) and BEFORE governance,
  // and thread it on ctx so policy, approval and evidence reason about the SAME
  // effective action. Before this, the policy engine (conditionEvaluator
  // buildToolContext) saw only a hardcoded lossy subset (action/vmid/node/
  // command/host) — the policy-evaluated action was provably poorer than the
  // one the human approves and the adapter executes. Best-effort: a commitment
  // failure must never break execution (evidence/policy degrade, never crash).
  try { ctx._canonicalAction = buildCanonicalAction(toolName, input, ctx); } catch { /* non-fatal */ }

  // GOV-4: the single reference-monitor governance + approval decision, shared
  // verbatim with the connector-dispatch path above so one org policy governs
  // every agent-tool path (T2 fail-closed-under-outage + deny + require_approval
  // HITL all live in referenceMonitor.mediateGovernancePolicy now).
  // QUOXTRUST F5: classify a PLUGIN tool (server-side) so the monitor can default
  // its EFFECT tools to require_approval. Native/connector tools carry no _plugin
  // marker → toolMeta.isPluginEffect false → monitor behaviour unchanged for them.
  const _pluginEffectClass = tool && tool._plugin
    ? classifyPluginToolEffect({ baseName: tool._pluginBaseName || toolName, declared: tool._pluginEffect })
    : null;
  const _toolMeta = { isPluginEffect: _pluginEffectClass === 'effect' };
  // QLLAMA-P4 (live 2026-11-23): a tool def may carry preCardRefusal(input, ctx), its own "there is nothing to act on"
  // check, run here BEFORE the monitor so a destructive-default card is never filed for a target that does not exist
  // (llama_token_revoke on an unknown token filed one). First ask only (no _approvalId, no claimed approval). It can
  // only REFUSE, never release: a non-null object ends the call with nothing filed or dispatched; null or a throw
  // carries on to the monitor unchanged.
  if (tool && typeof tool.preCardRefusal === 'function' && !(input && input._approvalId) && !ctx._claimedApproval) {
    let _preRefusal = null;
    try { _preRefusal = await tool.preCardRefusal(input || {}, ctx); } catch { _preRefusal = null; }
    if (_preRefusal && typeof _preRefusal === 'object') {
      // Always a refusal: a hook can never report success for an action that did not run (VULCAN).
      console.log(`[Tools] PRE-MONITOR REFUSAL: ${toolName} ${_preRefusal.error || 'refused'} (nothing filed or dispatched)`);
      return { ..._preRefusal, success: false };
    }
  }
  const govNative = await referenceMonitor.mediateGovernancePolicy(toolName, input, ctx, GOV_MONITOR_DEPS, _toolMeta);
  if (govNative.outcome !== referenceMonitor.OUTCOME.ALLOW) {
    // QUOXTRUST WP3.5 (D4): a refusal is WITNESSED, not silent — the deny
    // receipt (ops.tool.denied, mandatory-evidence channel) binds the same
    // canonical action the policy evaluated, so "policy stopped it" is as
    // provable as "it ran". Previously the monitor returned BEFORE any emitter.
    // BROWSERQ-P2 S7 (D2-4): a browser_* hold/deny receipt carries the browser block (_emitChokeToolEvidence),
    // and its id goes back as receipt_id
    const _govEv = _emitChokeToolEvidence(toolName, tool, input, ctx, 0, false,
      govNative.response?.error || govNative.response?.message || `policy_${govNative.outcome}`,
      require('./toolRouteReceipts.js').isHeld(govNative.response) ? 'held' : 'denied', /* force */ true);
    if (tool && tool._returnsReceiptId === true && _govEv && _govEv.envelopeId && govNative.response && typeof govNative.response === 'object') {
      govNative.response.receipt_id = _govEv.envelopeId;
    }
    // Tell gold/internal callers (which emit their own EXECUTION receipt) that
    // this is a governance decision the choke already witnessed — skip their emit.
    if (govNative.response && typeof govNative.response === 'object') govNative.response._governanceDenied = true;
    // QUOXON write-proofs 2026-11-03: a policy HOLD must reach the turn-scoped registry like the in-tool gate does
    // (approvalGate.js), else a delegated specialist's held call leaves needs_approval null and the outer turn completes.
    if (govNative.outcome === referenceMonitor.OUTCOME.PENDING_APPROVAL && govNative.response && govNative.response.approvalId) {
      try {
        require('./pendingApprovalRegistry').recordPendingApproval(ctx?.conversationId || ctx?.session_id || null, {
          approval_id: govNative.response.approvalId,
          inbox_item_id: govNative.response.inbox_item_id || null,
          tool: toolName,
          summary: govNative.response.message || `Approval required to run ${toolName}`,
          risk: null,
        });
      } catch { /* registry is best-effort; never blocks the hold */ }
    }
    return govNative.response;
  }

  // QUOXTRUST T3/C2 (WP2, docs/trust/C2-EXECUTION-STATE-MACHINE.md) — durable
  // intent BEFORE dispatch for external effects. A def flagged externalEffect
  // (and not selfLedgers — email_send/send_notification run their own in-execute
  // hooks) must have a durable 'claimed' row before its execute is entered, keyed
  // by the C3 effect identity so intent and evidence commit to the same bytes.
  // Fail CLOSED: no ledger store, or a claim that throws, refuses the action
  // (unavailable is not absent — C2 rule 1). Dispatch stamping: tools that gate
  // INSIDE execute (withApprovalGate) stamp at the real effect boundary via the
  // ctx._markDispatched callback (approvalGate calls it immediately before
  // executeAction); unwrapped external tools are stamped here, immediately
  // before execute, which IS their adapter call.
  let _intentId = null;
  const _extEffect = !!(tool.externalEffect === true && tool.selfLedgers !== true);
  if (_extEffect) {
    if (!_executionLedgerDb) {
      return { success: false, error: `execution_ledger_unavailable: ${toolName} is an external-effect tool and cannot run without durable intent (fail-closed, C2 rule 1)` };
    }
    try {
      _intentId = _executionLedger.claim(_executionLedgerDb, {
        orgId: ctx.orgId || null,
        tool: toolName,
        actionDigest: (ctx._canonicalAction && ctx._canonicalAction.effect_id) || _executionLedger.actionDigest(input),
        corr: ctx.corr || ctx.session_id || ctx.sessionId || null,
      });
    } catch (e) {
      return { success: false, error: `execution_ledger_unavailable: durable intent claim failed for ${toolName}: ${e.message}` };
    }
    // WP4.1b: record the RECEIPT DEBT beside the intent — content-free snapshot
    // (ctx identifiers + canonical-action commitment) so a crash between execute
    // and the evidence emit leaves a durable 'owed' row the boot re-emit settles
    // without replaying the effect. Best-effort AFTER the claim: the claim is the
    // fail-closed gate; a missing obligation row degrades to the 4.2 reconciler's
    // completeness check, never blocks the action twice.
    try {
      let _obCommit = null;
      try { _obCommit = ctx._canonicalAction ? actionEvidenceCommitment(ctx._canonicalAction) : null; } catch { _obCommit = null; }
      _executionLedger.recordObligation(_executionLedgerDb, _intentId, {
        orgId: ctx.orgId || null,
        tool: toolName,
        corr: ctx.corr || ctx.session_id || ctx.sessionId || null,
        ctx: { agentId: ctx.agentId, userId: ctx.userId, orgId: ctx.orgId, evidenceSource: ctx.evidenceSource || 'choke' },
        actionCommit: _obCommit,
      });
    } catch (obErr) {
      console.warn(`[Tools] WP4.1b obligation record failed for ${toolName} (${_intentId}): ${obErr.message}`);
    }
    ctx._executionIntentId = _intentId;
    ctx._markDispatched = () => {
      try { _executionLedger.markDispatched(_executionLedgerDb, _intentId); } catch { /* stamp is best-effort once claimed */ }
    };
    if (tool.gatedInExecute !== true && tool._requiresApproval !== true) {
      // Unwrapped external tool: execute IS the adapter call.
      ctx._markDispatched();
    }
  }

  // QUOXTRUST D6/T9: capture outcome + duration so the choke emits ONE evidence
  // receipt on EVERY exit path (success, null-result, thrown), then return the
  // exact same value the pre-D6 code returned. Behaviour-preserving for callers.
  const _chokeT0 = Date.now();
  let _chokeResult;
  let _chokeSuccess = false;
  let _chokeError;
  let _chokeThrew = false;
  try {
    // DENY-BY-DEFAULT settings writes (lib/settingsRisk.js + approvalGate.settingsWriteNeedsCard): an agent's settings_set
    // is enforced HERE, where every agent tool call passes (chat, MCP, /api/v1/tools/execute, delegated hops), not inside
    // the raw TOOL_DEFS plumbing. Not SAFE and not directly asked for by the human this turn means a high-risk card bound
    // to the exact key and value; a direct ask is audited as a "direct human request".
    let result;
    if (toolName === 'settings_set' && settingsWriteNeedsCard(toolName, input, ctx)) {
      result = await withApprovalGate(toolName, { ...(input || {}) }, () => tool.execute(input, ctx), ctx);
    } else if (browserActWriteNeedsCard(toolName, ctx)) {
      // FND_01M8FKHKJWDT29QJSQM7VT7D93: a Browser-Q Act write by an agent is held here (approvalGate
      // browserActWriteNeedsCard); only the person-only CLI Act route (ctx.actPlaneOnBehalfOf) runs it unheld.
      result = await withApprovalGate(toolName, { ...(input || {}) }, () => tool.execute(input, ctx), ctx);
    } else {
      if (toolName === 'settings_set' && !require('./settingsRisk.js').isSafeSetting(input && input.key) && typeof ctx.emitEnvelope === 'function') {
        try { ctx.emitEnvelope({ intent: 'quox.approval.direct_request', payload: { tool: 'settings_set', basis: 'direct human request', key: String(input.key), agent: ctx.agentId || null, user: ctx.userId || null, conversation: ctx.conversationId || ctx.session_id || null } }); } catch { /* evidence never blocks */ }
      }
      result = await tool.execute(input, ctx);
    }
    // Dispatcher hardening (tooling audit 2026-09-21): a tool that returns
    // null/undefined (e.g. skill_view on a 404) crashed the `result.success`
    // read below and the outer catch masked it. Normalise to an honest error.
    if (result == null) {
      console.warn(`[Tools] ${toolName} returned no result (null/undefined)`);
      _chokeError = `${toolName} returned no result`;
      _chokeResult = { success: false, error: _chokeError };
    } else if (result.success === false) {
      // errDetail may be a non-string (some tools return an object/array in
      // `error`). Coerce before slicing — a raw .substring() here THREW and the
      // outer catch then masked the tool's real error as
      // 'errDetail.substring is not a function' (tooling audit: skill_view, and
      // any tool with a non-string error). String() makes the log safe and lets
      // the tool's real result through untouched.
      const _failure = describeToolFailure(result, toolName);
      _chokeError = _failure.text;
      if (_failure.held) console.log(`[Tools] ${toolName} ${_chokeError}`);
      else console.warn(`[Tools] ${toolName} failed: ${_chokeError.substring(0, 300)}`);
      _chokeResult = result;
    } else {
      console.log(`[Tools] ${toolName} completed: success`);
      _chokeSuccess = true;
      _chokeResult = result;
    }
  } catch (err) {
    console.error(`[Tools] ${toolName} error:`, err.message);
    _chokeError = err.message;
    _chokeThrew = true;
    _chokeResult = { success: false, error: err.message };
  }
  // APPROVAL-SPAM 4/6: the tool has run (success, failure or throw), so any outside content it fetched is now in the
  // conversation: taint it for every LATER call. Noted before anything below can throw, on every path that ran execute.
  try { require('./directRequestRegistry.js').noteToolForTaint(ctx, toolName, tool); } catch { /* never blocks */ }

  // QUOXTRUST T3/C2 — settle the durable intent on EVERY exit path:
  //   awaiting_approval/pending return → rejected_before_dispatch (a card is a
  //     proposal, never a dispatch; if the dispatch stamp already landed, the
  //     gating was misclassified → outcome_unknown + loud warn, never a lie);
  //   thrown → outcome_unknown when dispatched (provider MAY have accepted; no
  //     blind retry), failed when still claimed (provably no effect);
  //   returned success:false → failed; success → confirmed.
  if (_intentId) {
    try {
      const _pendingReturn = !_chokeThrew && _chokeResult
        && (_chokeResult.pending === true || _chokeResult.status === 'awaiting_approval');
      if (_pendingReturn) {
        const settled = _executionLedger.rejectBeforeDispatch(_executionLedgerDb, _intentId, 'awaiting_approval');
        if (!settled) {
          console.warn(`[Tools] C2 MISCLASSIFIED GATING: ${toolName} returned awaiting_approval AFTER its dispatch stamp — flag it gatedInExecute. Settling outcome_unknown.`);
          _executionLedger.resolveThrow(_executionLedgerDb, _intentId, 'awaiting_approval_after_dispatch_stamp');
        }
      } else if (_chokeThrew) {
        _executionLedger.resolveThrow(_executionLedgerDb, _intentId, _chokeError);
      } else {
        _executionLedger.resolve(_executionLedgerDb, _intentId, _chokeSuccess, _chokeSuccess ? null : _chokeError);
      }
    } catch (settleErr) {
      console.warn(`[Tools] C2 intent settle failed for ${toolName} (${_intentId}): ${settleErr.message} — reconcileOnBoot will surface it`);
    }
  }
  _emitChokeToolEvidence(toolName, tool, input, ctx, Date.now() - _chokeT0, _chokeSuccess, _chokeError);
  // WP4.1b: the receipt debt is settled INSIDE emitToolEvidence (one owner),
  // keyed by ctx._executionIntentId — that covers this choke emit AND the
  // gold/dispatcher callers that emit their own evidence later. Unconfirmed
  // storage keeps the obligation 'owed' — visible on /health, re-emitted on
  // boot/tick.
  return _chokeResult;
}

// WP4.1b — the ONE owner of obligation settlement (called by
// toolEvidence.emitToolEvidence when storage of both mandatory channels is
// CONFIRMED). Exported so evidence emit sites outside this module (the
// server.js gold route) settle through the same fn. Idempotent (owed-only
// UPDATE); null ledger db is a no-op.
function settleObligationDelivered(intentId, envelopeId = null) {
  if (!_executionLedgerDb || !intentId) return;
  try { _executionLedger.markObligationDelivered(_executionLedgerDb, intentId, envelopeId); }
  catch { /* stays owed; boot re-emit / reconciler will surface it */ }
}

// ============================================================================
// Dynamic Entity Tool Loading
// ============================================================================

// ===== AUDITUS Compliance Tools (CRP-QXFY-2) =====
const { COMPLIANCE_TOOLS } = require('./complianceTools');
Object.assign(TOOL_DEFS, COMPLIANCE_TOOLS);

// ROADY's roadmap_* tools (ROADY-2) were removed 2026-11-05 (owner decision 3, after the 2026-07-25
// QuoxPlan cutover retired roadmap-cli): the quoxplan_* tools below are the roadmap surface.

// ===== QuoxPlan Agent Tools (QUOXPLAN-P4) — separate dummy-data corpus,
// distinct from the live roadmap tools above. See lib/quoxplanTools.js. =====
const { QUOXPLAN_TOOLS } = require('./quoxplanTools');
Object.assign(TOOL_DEFS, QUOXPLAN_TOOLS);

// ===== QLarity Agent Tools (DEVSUITE-CLARIFY Phase 3 dogfood slice) — every
// call routes through the collector's OWN /api/v1/qlarity/* proxy (same
// governed-boundary discipline as quoxplanTools.js), never QLARITY_URL
// directly. See lib/qlarityTools.js for the real request shapes and the
// confirmed HITL enforcement on qlarity_eval. =====
const { QLARITY_TOOLS } = require('./qlarityTools');
Object.assign(TOOL_DEFS, QLARITY_TOOLS);

// ===== BOB Agent Tools (DEVSUITE-HUB Phase 4): build status/history, log
// tail (receipt message, honest about the raw-log gap), preflight blast
// radius, post-deploy verification (container alive + HTTP probe), and the
// HITL-gated build-outcome writer. Gripe filing is NOT a tool here — BOB
// gets the same 'github' connector family GRIPE has (see CONNECTOR_FAMILIES
// below) and calls github_create_issue directly. See lib/bobTools.js. =====
const { BOB_TOOLS } = require('./bobTools');
Object.assign(TOOL_DEFS, BOB_TOOLS);

// ===== LOOP-Q Agent Tools (QUOXIFY pass 1, DEVSUITE phase 14): the running
// loop is the one dev-suite domain that genuinely changes across turns, so
// it gets a conversational conductor. Reads go through the collector's own
// org-scoped dev-session routes; the halt is approval-gated with the same
// withApprovalGate helper bob_mark_build_outcome uses, because an agent must
// never be able to stop a governed loop on its own authority. See
// lib/loopTools.js. =====
const { LOOP_TOOLS } = require('./loopTools');
Object.assign(TOOL_DEFS, LOOP_TOOLS);

// ===== LUCID Agent Tools: read-only situation + item, in-process over
// lib/lucid. See lib/lucid/agentTools.js. =====
const { LUCID_TOOLS } = require('./lucid/agentTools');
Object.assign(TOOL_DEFS, LUCID_TOOLS);

// ===== QUOXON-PARITY lane E1 (#809, #810, #811): read-only parity with the CLI
// (ward verify/status, standing grants, safety status, memory history), scoped to
// ctx.orgId. See lib/parityReadTools.js. The WARD service is wired by server.js. =====
const { PARITY_READ_TOOLS, setParityReadDeps } = require('./parityReadTools');
Object.assign(TOOL_DEFS, PARITY_READ_TOOLS);
// QUOXON-ENGINE lane N (#837): governed-store reads (lib/governedStoreReadTools.js).
Object.assign(TOOL_DEFS, require('./governedStoreReadTools').GOVERNED_STORE_READ_TOOLS);
// QUOXPROPOSALS-CHAT: QuoxProposals reads (list/show/receipts) on the store the /api/v1/proposals routes use (lib/proposalsReadTools.js).
Object.assign(TOOL_DEFS, require('./proposalsReadTools').PROPOSALS_READ_TOOLS);
// QINTEL-R2: opportunities reads (list/show) on the store the /api/v1/opportunities routes use (lib/opportunitiesReadTools.js).
Object.assign(TOOL_DEFS, require('./opportunitiesReadTools').OPPORTUNITIES_READ_TOOLS);
// SCOUT-OUTCOMES quox#1917: outcomes reads (list/show) on the store the /api/v1/outcomes routes use (lib/outcomesReadTools.js).
Object.assign(TOOL_DEFS, require('./outcomesReadTools').OUTCOMES_READ_TOOLS);
// QINTEL-R3 slice 2: the intelligence model reads (targets, one target's brief) on the store /api/v1/intel uses (lib/intelReadTools.js).
Object.assign(TOOL_DEFS, require('./intelReadTools').INTEL_READ_TOOLS);
// QINTEL-P1 slice 2: the org's lens library reads (list, show) on the store the lens library routes use (lib/lensLibraryReadTools.js).
Object.assign(TOOL_DEFS, require('./lensLibraryReadTools').LENS_LIBRARY_READ_TOOLS);
// QINTEL-P1 slice 3: the org's lens library writes (add, edit) as the person of the turn, on the same store (lib/lensLibraryWriteTools.js).
Object.assign(TOOL_DEFS, require('./lensLibraryWriteTools').LENS_LIBRARY_WRITE_TOOLS);
// QINTEL R5 chat rung: QuoxReports by chat (list, show, generate) on the store and kind registry the /api/v1/reports
// routes use (lib/reportsTools.js).
Object.assign(TOOL_DEFS, require('./reportsTools').REPORTS_TOOLS);
// QINTEL-R3 slice 3: the intelligence model writes as the person of the turn, on the same store (lib/intelWriteTools.js).
Object.assign(TOOL_DEFS, require('./intelWriteTools').INTEL_WRITE_TOOLS);
Object.assign(TOOL_DEFS, require('./proposalsDraftTool').PROPOSALS_DRAFT_TOOLS); // QINTEL-Q6: files, never decides
Object.assign(TOOL_DEFS, require('./proposalsDecisionRequestTool').PROPOSALS_DECISION_REQUEST_TOOLS); // QINTEL piece 4: files a decision card, a person decides
Object.assign(TOOL_DEFS, require('./proposalsFromSeoTool').PROPOSALS_FROM_SEO_TOOLS); // QUOXPROPOSALS P3: files from QuoxSEO, never decides
setParityReadDeps({ getVoltDb: () => _govVoltDb });

// ===== INBOXQ Agent Tools (INBOXQ_AGENT_DESIGN.md §A): every mutating tool
// terminates in the existing inboxq_proposals + requireHuman resolve path
// in-process (calls lib/inboxq/api.js's exported _handlers directly, same
// process, same org resolution, same audit shape as the REST surface) —
// never a new execution route. See lib/inboxqTools.js. =====
const { INBOXQ_TOOLS } = require('./inboxqTools');
Object.assign(TOOL_DEFS, INBOXQ_TOOLS);

// ===== NOTESQ Agent Tools: in-process over the shared notesqCall boundary
// (lib/notesq/call.js), the same one the governed HTTP routes use. See
// lib/notesqTools.js. =====
const { NOTESQ_TOOLS } = require('./notesqTools');
Object.assign(TOOL_DEFS, NOTESQ_TOOLS);
// BLOG-DRAFT: chat can submit a blog draft to the publisher (lib/blogDraftTools.js); it can never publish.
Object.assign(TOOL_DEFS, require('./blogDraftTools').BLOG_DRAFT_TOOLS);
// DEV-SERVERS chat: read-only dev server tools (lib/devServerTools.js); server.js wires the data.
Object.assign(TOOL_DEFS, require('./devServerTools').DEV_SERVER_TOOLS);

// Research tools (web_search, web_read) and the NotesQ to SCHOLAR handoff
// (notesq_research). Defined in lib/researchTools.js.
Object.assign(TOOL_DEFS, require('./researchTools').createResearchTools({ getToolDefs: () => TOOL_DEFS, getProviderKeys: (orgId) => providerKeysLib.getProviderKeys(orgId, { resolveCredentials: _resolveVaultProviderCredentials }) }));

// ===== CALENDAR-Q Agent Tools (L2-C1 U4): read-only tool surface over the
// Calendar-Q agenda/coverage/changes read path, in-process (calls
// lib/calendarq/agenda.js and lib/calendarq/store.js directly, same process,
// same org resolution). No write/propose tool exists yet — see
// lib/calendarqTools.js's module doc comment. =====
const { CALENDARQ_TOOLS } = require('./calendarqTools');
Object.assign(TOOL_DEFS, CALENDARQ_TOOLS);

// ===== QUOXON-REACH lane G: read-only tools for domains that had a CLI but no agent
// tool (plugins, spend, identity, install). plugin_list replaces the REGULA 501 stub
// with the real org plugin registry read. Org from ctx.orgId, the caller's own bearer,
// never a credential value. See lib/reachReadTools.js. =====
const { REACH_READ_TOOLS } = require('./reachReadTools');
Object.assign(TOOL_DEFS, REACH_READ_TOOLS);

// ===== QLLAMA P2: llama_hosts / llama_status / llama_models / llama_ps, read-only monitoring of the
// org's local model servers. Each GETs the collector's own /api/v1/llama/* route with the caller's
// bearer (same auth, licence gate, org scoping and egress rules as `quox llama`). Gated per tool on
// 'local-inference' (TOOL_REQUIRES_PLUGIN). See lib/qllamaReadTools.js. =====
const { QLLAMA_READ_TOOLS } = require('./qllamaReadTools');
Object.assign(TOOL_DEFS, QLLAMA_READ_TOOLS);
// QLLAMA P4: llama_token_create / llama_token_revoke, approval-gated host push-token writes (lib/qllamaTokenTools.js;
// the gate runs inside execute, the proxmox_vm_action shape). The plaintext token is never in a tool result.
const { QLLAMA_TOKEN_TOOLS } = require('./qllamaTokenTools');
Object.assign(TOOL_DEFS, QLLAMA_TOKEN_TOOLS);
// QLLAMA P6: llama_warm / llama_unload / llama_pin / llama_pull / llama_rm, approval-gated model lifecycle writes on one
// org Ollama host (same gate shape as the token tools; lib/qllamaLifecycleTools.js), and llama_fit (read).
const { QLLAMA_LIFECYCLE_TOOLS } = require('./qllamaLifecycleTools');
Object.assign(TOOL_DEFS, QLLAMA_LIFECYCLE_TOOLS);

// ===== CO P2: brand_list / brand_show / brand_gaps / brand_check / brand_ingest / brand_record (+ brand_create, brand_history), BRANDO's brand profile
// tools. Each calls the P0/P1 route with the caller's bearer (auth brand routes, collector brand ingest); gated per
// tool on 'brandq' (TOOL_REQUIRES_PLUGIN). brand_record enforces the write rule. See lib/brandCanonTools.js. =====
const { BRAND_CANON_TOOLS } = require('./brandCanonTools');
Object.assign(TOOL_DEFS, BRAND_CANON_TOOLS);

// ===== CO-P3: content_draft / content_drafts / content_show, HERALD's ContentQ tools. Each calls the collector's own
// /api/v1/content/drafts with the caller's bearer (OBO); gated per tool on 'contentq' (TOOL_REQUIRES_PLUGIN).
// content_edit (a human edit through PATCH, classed a write like content_draft) joined 2026-11-23. No publish or
// discard tool in P3. See lib/contentqTools.js. =====
const { CONTENTQ_TOOLS } = require('./contentqTools');
Object.assign(TOOL_DEFS, CONTENTQ_TOOLS);

// ===== CO-P4: content_queue / content_slots (lib/contentqQueueTools.js). content_queue files ONE approval card through
// the shared gate (withApprovalGate; AGENT_ALWAYS_PROPOSE_TOOLS) unless a ContentQ standing grant covers the slot;
// content_slots reads /api/v1/content/slots as the caller (OBO). Gated on 'contentq'. =====
const { CONTENTQ_QUEUE_TOOLS } = require('./contentqQueueTools');
Object.assign(TOOL_DEFS, CONTENTQ_QUEUE_TOOLS);

// ===== CONTENT-OPS: content_discard (lib/contentqDiscardTool.js). Files ONE approval card through the shared gate
// (withApprovalGate; AGENT_ALWAYS_PROPOSE_TOOLS, no standing grant); the approved effect is the discard route's own
// handler in-process (a soft status change). Gated on 'contentq'. =====
const { CONTENTQ_DISCARD_TOOLS } = require('./contentqDiscardTool');
Object.assign(TOOL_DEFS, CONTENTQ_DISCARD_TOOLS);

// ===== CO-P3b: content_brief (lib/contentqBriefTools.js), SCRIBE's structured brief. POSTs /api/v1/content/briefs as
// the caller (OBO); gated on 'contentq'. No model call; content_draft { brief_id } drafts from it. =====
const { CONTENTQ_BRIEF_TOOLS } = require('./contentqBriefTools');
Object.assign(TOOL_DEFS, CONTENTQ_BRIEF_TOOLS);

// ===== QUOXON-ASK lane J: quox_cli (read leaves) and quox_cli_write (write leaves,
// approval-gated) run any real quox CLI leaf as the caller: validated against the CLI's
// own command tree, classed by the leaf policy, caller bearer and org only, capped,
// redacted and witnessed. See lib/quoxCliTools.js. =====
const { QUOX_CLI_TOOLS } = require('./quoxCliTools');
Object.assign(TOOL_DEFS, QUOX_CLI_TOOLS);

// ===== QUOXON-PROOF lane I: llm_status/llm_policy (quox#822), backup_overview (#823),
// live_sessions (#824), prompt_list/prompt_read (#825). Read-only. See
// lib/quoxonProofReadTools.js. =====
const { QUOXON_PROOF_READ_TOOLS } = require('./quoxonProofReadTools');
Object.assign(TOOL_DEFS, QUOXON_PROOF_READ_TOOLS);

// ===== CONTACTSQ Agent Tools (P0): contacts_resolve + contacts_find, in-process
// over the shared service lib/contactsq/api.js (the same one the governed HTTP
// routes use). Card/Greeting projections only, never a raw identifier. See
// lib/contactsqTools.js. =====
const { CONTACTSQ_TOOLS, CONTACTSQ_CONVO_TOOLS } = require('./contactsqTools');
Object.assign(TOOL_DEFS, CONTACTSQ_TOOLS, CONTACTSQ_CONVO_TOOLS);
// contacts_send: durable-intent ledger + the same notification path send_notification uses.
require('./contactsqTools').setContactsqSendRuntime({
  getLedger: () => (_executionLedgerDb ? { db: _executionLedgerDb, ledger: _executionLedger } : null),
});

// ===== roster_coverage (LOOP-CONVERGENCE P4): QUARTERMASTER's view of the
// agent roster's tool coverage. Defined here (not in a separate ROSTER_TOOLS
// file) because its execute() closes over getToolsForAgent + AGENT_TOOLS, which
// live in this module. Both are in scope at eval time (function declaration is
// hoisted; AGENT_TOOLS is a const defined far above). Pure banding/report logic
// is in ./rosterCoverage for unit tests. =====
const { buildRosterReport } = require('./rosterCoverage');
TOOL_DEFS.roster_coverage = {
  name: 'roster_coverage',
  description: "Report the agent roster's tool coverage: per-agent resolved tool count, band (thin <5, healthy 5-15, bloated >15 per the owner doctrine), and advice. Bloated agents are flagged as candidates to move open-ended work onto a witnessed loop rather than a wider grant; agents thin BY DESIGN (e.g. qloop, a loop's authoring identity) are not nagged. Read-only. Use it to answer 'which agents are under- or over-equipped'.",
  input_schema: {
    type: 'object',
    properties: {
      band: { type: 'string', enum: ['thin', 'healthy', 'bloated', 'all'], description: "Filter to one band, or 'all' (default)." },
    },
    required: [],
  },
  execute: async (input, ctx) => {
    const rows = Object.keys(AGENT_TOOLS).map((id) => ({
      agent: id,
      count: getToolsForAgent(id, ctx).length,
    }));
    return buildRosterReport({ rows, band: input && input.band });
  },
};

// ===== QuoxSlots Tools (QUOXIFY pass 2, DEVSUITE phase 15). Slots is
// deliberately a FEATURE, not an agent (owner, note #2843): it is an
// addressing primitive, not a domain to reason over. So it gets tools and no
// persona. Pool curation is approval-gated because the slot routes' admin
// gate ALLOWS service-key callers, and these tools are service-key callers:
// without the gate every agent would silently hold org-admin over the pool.
// See lib/slotTools.js. =====
const { SLOT_TOOLS } = require('./slotTools');
Object.assign(TOOL_DEFS, SLOT_TOOLS);
// quox#1171: governed GET limited to org-admin-allowlisted URL prefixes. See lib/allowlistedFetchTool.js.
const { ALLOWLISTED_FETCH_TOOLS } = require('./allowlistedFetchTool');
Object.assign(TOOL_DEFS, ALLOWLISTED_FETCH_TOOLS);
// TRIAGE-TOOLS (2026-10-16): HITL queue ranking/filters/detail/groups + non-decision housekeeping.
// See lib/hitlTriageTools.js. hitl_bulk_dismiss is always-propose (approvalGate.js).
const { HITL_TRIAGE_TOOLS } = require('./hitlTriageTools');
Object.assign(TOOL_DEFS, HITL_TRIAGE_TOOLS);

// terminal_suggest_command: proposes a slash command to the user's TUI (no server-side effect).
const { TERMINAL_SUGGEST_TOOLS } = require('./terminalSuggestTool');
Object.assign(TOOL_DEFS, TERMINAL_SUGGEST_TOOLS);

// ===== QUOX-SECURITY Engagement Tools (Phase 1): engagement/scope CRUD
// and the policy gate, wraps lib/securityEngagement.js directly (in-process,
// not an HTTP proxy like quoxplanTools.js). See lib/securityEngagementTools.js. =====
const { SECURITY_ENGAGEMENT_TOOLS } = require('./securityEngagementTools');
Object.assign(TOOL_DEFS, SECURITY_ENGAGEMENT_TOOLS);
// quox#1505: the engagement witness read (`quox engagement verify`), same code as the REST route.
Object.assign(TOOL_DEFS, require('./securityEngagementVerifyTools').SECURITY_ENGAGEMENT_VERIFY_TOOLS);

// ===== QUOX-SECURITY Capability Tools (Phase 1): the first 3 real
// capability tools the plan names for Core (subfinder/httpx/nuclei), gated
// by checkEngagementPolicy before any bastion call. No SECURITY_SCAN_HOST
// exists tonight, an approved call honestly errors "not configured" rather
// than faking a scan. See lib/securityCapabilityTools.js. =====
const { SECURITY_CAPABILITY_TOOLS, executeSecurityCapabilityTool } = require('./securityCapabilityTools');
// QUOXON-ADV: the capability defs are schema-only (name/schema/cli/buildInput). Merged bare, every
// agent call failed with "tool.execute is not a function". Route each through the same
// engagement-gated runner the REST route uses (policy gate first, then the bastion grant).
for (const [key, def] of Object.entries(SECURITY_CAPABILITY_TOOLS)) {
  TOOL_DEFS[key] = { ...def, execute: (input, ctx) => executeSecurityCapabilityTool(key, input, ctx || {}) };
}

// ===== QUOX-SECURITY Findings Tools (Phase 1, continued): candidate
// findings + adversarial verification, closes the "no findings storage"
// gap. See lib/securityFindingsTools.js. =====
const { SECURITY_FINDINGS_TOOLS } = require('./securityFindingsTools');
Object.assign(TOOL_DEFS, SECURITY_FINDINGS_TOOLS);

// ===== Discord Pro Agent Tools (QDIS-CONCIERGE): CONCIERGE's read/write
// access to the Discord Pro daemon, every call routed through the
// collector's OWN /api/discord-pro/* proxy (same governed-boundary
// discipline as quoxplanTools.js), never a second path to the daemon.
// discord_bind_channel/discord_unbind_channel are HITL-gated via
// withApprovalGate — see AGENT_GATED_TOOLS['concierge'] in approvalGate.js.
// See lib/discordProTools.js. =====
const { DISCORD_PRO_TOOLS } = require('./discordProTools');
Object.assign(TOOL_DEFS, DISCORD_PRO_TOOLS);

// ===== Uptime Kuma monitor management (NQ-KUMA P2): VIGIL (beacon) lists and, behind
// withApprovalGate, adds/edits/pauses/resumes/deletes the org's Kuma monitors. Registered here
// so toolResume.js can re-invoke the five write tools by name after a human approves.
// See lib/kumaTools.js and lib/uptimeKuma/. =====
const { KUMA_TOOLS } = require('./kumaTools');
Object.assign(TOOL_DEFS, KUMA_TOOLS);

// ===== X (Twitter) Agent Tools (X-PLUGIN P2): x_post/x_thread/x_delete are
// natively registered here (not the connector bridge — connectors/types/
// twitter.js stays read-only, see its header comment) because they need the
// HITL inbox-card gate, which the bridge has no concept of. Each tool files
// an HITL Inbox approval and returns immediately; the actual X API write only
// happens on owner approval via server.js's
// POST /api/internal/x/approvals/decide -> xTools.handleApprovalDecide. See
// lib/xTools.js. =====
const { X_TOOLS } = require('./xTools');
Object.assign(TOOL_DEFS, X_TOOLS);

// ===== CommanderQ Reachability Tools (COMMANDERQ-P2, read-only): AGH-Chain
// leaderboard, NOC tool-outcome telemetry, DoneEngine readiness snapshots,
// QuoxLens findings/lenses, GRC compliance artifacts, governance policy
// state — every call self-fetches the collector's OWN routes on loopback
// (same governed-boundary discipline as quoxplanTools.js). See
// lib/commanderqReachTools.js. =====
const { COMMANDERQ_REACH_TOOLS } = require('./commanderqReachTools');
Object.assign(TOOL_DEFS, COMMANDERQ_REACH_TOOLS);

// ===== CommanderQ Write Tools (COMMANDERQ-P2, write — governance-gated):
// QuoxLens accept-risk/apply, GRC compliance create/update, governance
// policy propose/change. Every discipline (direct/gated/propose-only/
// server-staged) is documented per tool in lib/commanderqWriteTools.js —
// read that header before adding to or "simplifying" this list. =====
const { COMMANDERQ_WRITE_TOOLS } = require('./commanderqWriteTools');
Object.assign(TOOL_DEFS, COMMANDERQ_WRITE_TOOLS);

// ===== CommanderQ Plan tools (COMMANDERQ-P5, Plan-as-Artifact): create/get/
// diff SIGNED plan artifacts on the P4 signed-artifact spine. Approve-once
// (ONE HITL card per plan, filed by the route — never self-approved) +
// deviation-gated (diff re-files approval when a gated plan deviates). Thin
// self-fetch wrappers over /api/v1/artifacts/plan; see lib/commanderqPlanTools.js. =====
const { COMMANDERQ_PLAN_TOOLS } = require('./commanderqPlanTools');
Object.assign(TOOL_DEFS, COMMANDERQ_PLAN_TOOLS);

// ===== CommanderQ Commitment tools (COMMANDERQ-P8, commitment ledger): record
// a promise as a signed governed object, list open/overdue, resolve
// (fulfilled/escalated/cancelled; escalation files a human card). Self-fetch
// wrappers over /api/v1/commitments; see lib/commanderqCommitmentTools.js. =====
const { COMMANDERQ_COMMITMENT_TOOLS } = require('./commanderqCommitmentTools');
Object.assign(TOOL_DEFS, COMMANDERQ_COMMITMENT_TOOLS);

// ===== AQ-9H LADON P1a: commitments store tools (lib/commitments/tools.js). list, show, add
// (explicit capture, server-verified against the person's own turn, else proposed), propose,
// request_transition (ONE approval card through the existing gate). No confirm/done/drop tool:
// those transitions are human-only (owner S4). =====
Object.assign(TOOL_DEFS, require('./commitments/tools.js').COMMITMENTS_TOOLS);

// ===== AQ-9H LADON Phase 6 slice 2 (plan v6.2 3.1.4): ladon_delegations (lib/ladon/delegations.js), a READ of
// the person's own durable hand-offs (ids, agents, states, times; never the task text). No external effect. =====
Object.assign(TOOL_DEFS, require('./ladon/delegations.js').LADON_DELEGATIONS_TOOLS);
// ===== AQ-9H LADON Phase 6: ladon_prep (lib/ladon/prep.js), a READ: Calendar-Q prep + attendees mapped to
// ContactsQ + the person's own open promises with them + a short timeline, every item cited, zero model calls.
// Access is Calendar-Q's (connectionOwnership lazyAccessFor), never wider. =====
Object.assign(TOOL_DEFS, require('./ladon/prep.js').LADON_PREP_TOOLS);
// ===== AQ-9H LADON Phase 6 slice 3: ladon_debrief (lib/ladon/debrief.js), meeting notes to proposed commitments only.
Object.assign(TOOL_DEFS, require('./ladon/debrief.js').LADON_DEBRIEF_TOOLS);
// ===== AQ-9H LADON Phase 7 slice 1: ladon_review (lib/ladon/reviewService.js), a READ: the person's daily close or
// weekly review, every number a receipt count with its {intent, from, to}, plus at most 3 memos from the cards. =====
Object.assign(TOOL_DEFS, require('./ladon/reviewService.js').LADON_REVIEW_TOOLS);

// ===== CommanderQ calibration self-audit tool (COMMANDERQ-P11/B3): read-only
// honesty-calibration report from P3's per-turn grounding counts. =====
const { COMMANDERQ_CALIBRATION_TOOL } = require('./commanderqCalibrationTool');
Object.assign(TOOL_DEFS, COMMANDERQ_CALIBRATION_TOOL);

// COMMANDERQ P7 (B1+B2): outcome-learned routing advisory tool.
const { COMMANDERQ_ROUTING_TOOL } = require('./commanderqRoutingTool');
Object.assign(TOOL_DEFS, COMMANDERQ_ROUTING_TOOL);

// COMMANDERQ P9 (C1+C3): contactability check + propose-only consent/watch tools.
// Wazuh reads (ARGUS): lib/wazuhTools.js, over lib/wazuhReads.js
Object.assign(TOOL_DEFS, require('./wazuhTools').WAZUH_TOOLS);
// VAULT-OAUTH P4: connect_link + connect_status (lib/connectChatTools.js), the person from the verified turn record only.
Object.assign(TOOL_DEFS, require('./connectChatTools').CONNECT_TOOLS);
Object.assign(TOOL_DEFS, require('./wazuhIncidentTools').WAZUH_INCIDENT_TOOLS);
Object.assign(TOOL_DEFS, require('./wazuhPatchProposal').WAZUH_PATCH_TOOLS); // WAZ P12 R2: held CVE package upgrade
Object.assign(TOOL_DEFS, require('./wazuhReportVerifyTools').WAZUH_REPORT_VERIFY_TOOLS); // WAZ-11: verify a stored posture report (read, WARD key only) // WAZ-11: the incident loop (same store as `quox wazuh incidents`)
// TRUST-LAYER AUDITUS-B: AUDITUS's trust-layer tools (lib/trustAuditTools.js): two reads + trust_audit_run (a write that stores
// and WARD-witnesses a run through the same runForOrg as POST /api/trust/audit). Org from the turn only.
Object.assign(TOOL_DEFS, require('./trustAuditTools').TRUST_AUDIT_TOOLS);
// WAZ P4: the three approval-gated Wazuh writes (lib/wazuhGated.js), always-propose in approvalGate.js.
Object.assign(TOOL_DEFS, require('./wazuhGated').WAZUH_GATED_TOOLS);
Object.assign(TOOL_DEFS, require('./wazuhCredentialInstall').WAZUH_WRITE_TOOLS); // WAZ-1: approval-gated indexer credential install
Object.assign(TOOL_DEFS, require('./wazuhHookInstall').WAZUH_HOOK_TOOLS); // WAZ-6: approval-gated alert hook install on the Wazuh manager

const { COMMANDERQ_CONTACTABILITY_TOOLS } = require('./commanderqContactabilityTool');
Object.assign(TOOL_DEFS, COMMANDERQ_CONTACTABILITY_TOOLS);

// COMMANDERQ P10 (F1+F3): governed outbound-call tools (deny-by-default intent + signed summary).
const { COMMANDERQ_CALL_TOOLS } = require('./commanderqCallTool');
Object.assign(TOOL_DEFS, COMMANDERQ_CALL_TOOLS);

const { loadEntityTools, refreshEntityToolLicenses } = require('./entityToolLoader');
const { loadAssistants, getAssistantPrompt, getAssistant, listAssistants } = require('./entityAssistantLoader');
// #818: agent_directory reads the same registry the roster uses (lib/parityReadTools.js).
// #843: plus the org's own agents (auth), so the directory's set and total equal `quox agent list`.
setParityReadDeps({ listAgents: () => listAssistants(), getAgent: (id) => getAssistant(id), getAgentTools: (id) => [...(AGENT_TOOLS[canonicalAgentId(id)] || [])], listOrgAgents: (orgId) => require('./parityReadTools.js').listOrgAgentsFromAuth(orgId), listOrgAssistants: (orgId) => require('./parityReadTools.js').listOrgAssistantsFromAuth(orgId), agentReports: (orgId, agentId) => require('./agentReports.js').agentRecentReports({ orgId, agentId, quoxflowUrl: QUOXFLOW_URL, serviceKey: process.env.INTERNAL_SERVICE_KEY || '', readSlotPosts: require('./parityReadTools.js').__depsForTesting().readAgentSlotPosts || null }) });
const _fs = require('fs');
const _entityToolsPathDev = require('path').join(__dirname, '../../../src/config/entities/tools');
const _entityToolsPathDocker = '/app/entity-tools';
const entityToolsPath = _fs.existsSync(_entityToolsPathDocker) ? _entityToolsPathDocker : _entityToolsPathDev;
const _entityLoadResult = loadEntityTools(entityToolsPath, TOOL_DEFS, AGENT_TOOLS, {
  callBastion
});
const TOOL_ENTITY_META = _entityLoadResult.metadata;
// quoxai/quox #1062: hardcoded tools retired in shared/tool-availability/unsupported-tools.json
// (keeper_backup_status, a duplicate of backup_status) are not offered to any model. Old
// references still resolve: executeTool maps the name to its replacement (RETIRED_TOOL_ALIASES).
const _withdrawnTools = require('./entityToolLoader').withdrawRetiredTools(TOOL_DEFS, AGENT_TOOLS);
console.log(`[Tools] Loaded ${_entityLoadResult.loaded} entity tools (${_entityLoadResult.skipped} skipped, ${_entityLoadResult.gated} license-gated, ${_entityLoadResult.unavailable} not implemented, not offered)`);

// AGENT-OVERHAUL-2 FIX 3 — entity licence gating now consults the real
// lease, not LICENSED_PLUGINS env alone. Module init above stayed
// synchronous (loadEntityTools cannot await a network call), so it used
// whatever LICENSED_PLUGINS/lease cache was already known (cold boot =
// env fallback, same behaviour as before this fix). This fire-and-forget
// call resolves the real lease from auth and, for any plugin that upgrades
// from unlicensed-at-boot to licensed-via-lease, re-runs loadEntityTools
// against the SAME TOOL_DEFS/AGENT_TOOLS so those tools stop being
// permanently gated for the life of the process.
refreshEntityToolLicenses(entityToolsPath, TOOL_DEFS, AGENT_TOOLS, { callBastion })
  .then(({ resolved, upgraded }) => {
    if (resolved > 0) {
      console.log(`[Tools] Entity licence lease refresh resolved ${resolved} plugin(s)${upgraded.length ? `, upgraded: ${upgraded.join(', ')}` : ''}`);
    }
  })
  .catch(err => {
    console.warn('[Tools] Entity licence lease refresh failed (non-fatal, env fallback stays in effect):', err.message);
  });

// CONNFAC Phase 0 — connector namespace guard. parseConnectorTool() prefix-matches
// `<connectorId>_` BEFORE any TOOL_DEFS lookup and returns unconditionally, so a
// connector id that prefixes a static tool name hijacks it: the call routes to the
// connector bridge and the static implementation never runs. Run after every
// TOOL_DEFS assignment (including entity tools) so the whole surface is checked.
// WARN/ERROR, not throw: known-benign collisions already exist in the live
// registry (justified per-entry in lib/connectors/knownCollisions.json), so
// throwing here would stop the module loading at all. Known entries get one
// summary warn; anything UNEXPECTED or STALE logs loudly here and fails
// test/connectorNamespace.test.js, which is the gate that blocks a commit.
{
  const { classifyNamespaceCollisions } = require('./connectors/registry');
  const { known, unexpected, stale } = classifyNamespaceCollisions(Object.keys(TOOL_DEFS));
  if (known.length) {
    console.warn(`[Connectors] ${known.length} known-benign namespace collisions (exact static match wins; justified in lib/connectors/knownCollisions.json)`);
  }
  for (const collision of [...unexpected, ...stale]) {
    console.error(`[Connectors] NAMESPACE COLLISION (unexpected — rename the connector tool or justify it in knownCollisions.json): ${collision}`);
  }
}

// Load assistant entity definitions (system prompts, rules, personality)
const _entityAssistantsPathDev = require('path').join(__dirname, '../../../src/config/entities/assistants');
const _entityAssistantsPathDocker = '/app/entity-assistants';
const assistantsPath = _fs.existsSync(_entityAssistantsPathDocker) ? _entityAssistantsPathDocker : _entityAssistantsPathDev;
const _assistantCount = loadAssistants(assistantsPath);
console.log(`[Tools] Loaded ${_assistantCount} assistant entities`);

// ===== TRUST-GATE 1.18b: cognitive implant registry (no hardcoded lists) =====
// The `execution_intelligence` mirror_index/implant_detail actions used to
// hardcode the agent roster and implant list as literal strings, which drift
// from the real registries the dashboard renders from. Both now load
// src/config/cognitiveImplants.js — the same COGNITIVE_IMPLANTS config the
// dashboard's mirrorIndex.js and reflectionService.js consume — so a real
// registry change (new implant, renamed implant) shows up here too.
const { pathToFileURL: _pathToFileURL } = require('url');
let _cognitiveImplantsPathOverride = null;
let _cognitiveImplantsCache = null;

function _resolveCognitiveImplantsPath() {
  if (_cognitiveImplantsPathOverride) return _cognitiveImplantsPathOverride;
  const dockerPath = '/app/src/config/cognitiveImplants.js';
  if (_fs.existsSync(dockerPath)) return dockerPath;
  return require('path').join(__dirname, '../../../src/config/cognitiveImplants.js');
}

/**
 * Load COGNITIVE_IMPLANTS from the canonical config module. Cached after
 * first successful load. Test-only override lets tests point at a fixture
 * file without touching the real registry.
 */
async function loadCognitiveImplants() {
  if (_cognitiveImplantsCache) return _cognitiveImplantsCache;
  try {
    const filePath = _resolveCognitiveImplantsPath();
    const mod = await import(_pathToFileURL(filePath).href);
    _cognitiveImplantsCache = mod.COGNITIVE_IMPLANTS || {};
  } catch (err) {
    console.warn('[Tools] Failed to load cognitiveImplants registry:', err.message);
    _cognitiveImplantsCache = {};
  }
  return _cognitiveImplantsCache;
}

/**
 * Test-only: point the loader at a fixture file and clear the cache so the
 * next loadCognitiveImplants() call re-reads it. Pass null to reset.
 */
function __setCognitiveImplantsPathForTesting(filePath) {
  _cognitiveImplantsPathOverride = filePath;
  _cognitiveImplantsCache = null;
}

/**
 * Get Anthropic tool definitions including dynamic connector tools.
 * Merges hardcoded agent tools with connector tools that have vault credentials.
 */
// opts.meta (optional): filled with the connector tool-list cache state and
// build time, { cache: 'hit'|'miss'|'shared'|'stale'|'none', ms }, for the
// per-turn timing log (QUOXON A2). 'none' = this agent has no connector families.
async function getToolsWithConnectors(agentId, orgId, opts = {}) {
  // Ladon only, and only where the fixture gate passes: its delegate offer names the scratch stall test member.
  const coreTools = require('./ladon/fixtureStall.js').withStallOffer(agentId, orgId, await getToolsForAgentAsync(agentId, orgId));

  // AGENT-OVERHAUL-2 FIX 1 — only merge connector tools from families this
  // agent is scoped to (see CONNECTOR_FAMILIES). An agent with no scoped
  // families (the default) gets no connector tools at all.
  const allowedFamilies = getConnectorFamiliesForAgent(agentId);
  const meta = opts && typeof opts.meta === 'object' && opts.meta ? opts.meta : null;
  if (allowedFamilies.length === 0) {
    if (meta) { meta.cache = 'none'; meta.ms = 0; }
    return coreTools;
  }

  try {
    const connectorToolDefs = await getConnectorTools(orgId || 'default', meta ? { meta } : undefined);
    let scoped = connectorToolDefs.filter(t => allowedFamilies.includes(t.connector));
    // SEC-AUDIT (2026-08-11) S2 — narrow within the granted family/families
    // when this agent has a CONNECTOR_TOOL_ALLOWLIST entry (e.g. bob/gripe:
    // github_create_issue only, never github_update_issue/rerun_workflow/
    // create_release). No entry = no narrowing, unchanged behavior.
    const toolAllowlist = getConnectorToolAllowlistForAgent(agentId);
    if (toolAllowlist) {
      scoped = scoped.filter(t => toolAllowlist.includes(t.name));
    }
    if (scoped.length > 0) {
      console.log(`[Tools] Adding ${scoped.length}/${connectorToolDefs.length} connector tools for agent=${agentId} org=${orgId} (families=${allowedFamilies.join(',')})`);
      const mapped = scoped.map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.input_schema,
        entity: false,
        provider: `connector:${t.connector}`,
      }));
      return [...coreTools, ...mapped];
    }
  } catch (err) {
    console.warn('[Tools] Connector tool loading failed (non-fatal):', err.message);
  }

  return coreTools;
}

/**
 * Returns { agentId, tools: [{ name, description }] } for a given agentId,
 * or null if the agentId is not registered in AGENT_TOOLS.
 *
 * Used by GET /collector/agents/:agentId/tools — provides a name+description
 * catalog suitable for injecting into DAEDALUS's system prompt so she can wire
 * agent:agentic nodes with realistic tool lists.
 *
 * @param {string} agentId
 * @returns {{ agentId: string, tools: Array<{ name: string, description: string }> } | null}
 */
function getToolsForAgentCatalog(agentId, ctx) {
  const agentKey = (agentId || '').toLowerCase();
  if (!agentKey || !AGENT_TOOLS[agentKey]) return null;
  const orgId = ctx?.orgId || '__global__';
  const tools = AGENT_TOOLS[agentKey]
    .map(name => getToolDef(name, orgId))
    .filter(Boolean)
    .map(t => ({ name: t.name, description: t.description }));
  return { agentId: agentKey, tools };
}

/**
 * Returns a map of { [agentId]: [{ name, description }] } for every agent
 * registered in AGENT_TOOLS.
 *
 * Used by GET /collector/agents/tools/batch — eliminates the N+1 per-agent
 * requests fired by the workflow builder on mount.
 *
 * @returns {Object.<string, Array<{ name: string, description: string }>>}
 */
function getAllAgentToolCatalogs(ctx) {
  const orgId = ctx?.orgId || '__global__';
  const result = {};
  for (const agentKey of Object.keys(AGENT_TOOLS)) {
    const tools = AGENT_TOOLS[agentKey]
      .map(name => getToolDef(name, orgId))
      .filter(Boolean)
      .map(t => ({ name: t.name, description: t.description }));
    result[agentKey] = tools;
  }
  return result;
}

/**
 * Filter a resolved tools array by a surface-specific denylist.
 * Defensive: returns tools unchanged when denylist is absent, empty, or malformed.
 *
 * @param {object[]} tools   - Array of tool definition objects (each with a .name property)
 * @param {string[]} denylist - Tool names to exclude
 * @returns {object[]}
 */
function filterToolsByDenylist(tools, denylist) {
  if (!Array.isArray(denylist) || denylist.length === 0) return tools;
  return tools.filter(t => !denylist.includes(t.name));
}

// QUOXON-FW3: agents whose static grant includes a tool (excluding the caller).
function holdersOfTool(toolName, callerId) {
  const me = String(callerId || '').toLowerCase();
  return Object.keys(AGENT_TOOLS).filter(
    (a) => a.toLowerCase() !== me && Array.isArray(AGENT_TOOLS[a]) && AGENT_TOOLS[a].includes(toolName),
  );
}
// #917: a connector-family tool for a connector the org has NOT connected falls through the grant
// check (the connector TYPE is known so it is not "unknown", but no account is configured so nothing
// grants it), and reported "not granted to agent / no agent holds it" — a permissions lie pointing
// nowhere. When the tool parses as a connector tool whose family this agent carries, the honest reason
// is that the connector is not connected yet. Returns a message, or null to fall back to the default.
function explainUnconnectedConnector(toolName, agentId) {
  let parsed = null;
  try { parsed = parseConnectorTool(toolName); } catch { parsed = null; }
  if (!parsed) return null;
  let families = [];
  try { families = getConnectorFamiliesForAgent(agentId) || []; } catch { families = []; }
  if (!families.includes(parsed.connectorId)) return null;
  let credType = parsed.connectorId;
  try { credType = (getConnector(parsed.connectorId) || {}).credentialType || parsed.connectorId; } catch { credType = parsed.connectorId; }
  return `The ${parsed.connectorId} connector is not connected for this organisation: no credential is configured. `
    + `An org admin adds a ${credType} credential in Vault (Settings > Integrations, or 'quox vault'); then ${toolName} becomes available. `
    + `This is not a permissions problem.`;
}

function describeHolders(ids) {
  if (!ids.length) return 'No agent holds it, so it cannot be delegated; tell the user it is unavailable.';
  let getAssistant = null;
  try { ({ getAssistant } = require('./entityAssistantLoader')); } catch { /* names optional */ }
  const shown = ids.slice(0, 8).map((id) => {
    let name = null;
    try { name = getAssistant && getAssistant(id)?.identity?.name; } catch { /* ignore */ }
    return name && name !== id ? `${id} (${name})` : id;
  });
  return `Delegate to: ${shown.join(', ')}${ids.length > 8 ? `, and ${ids.length - 8} more` : ''}.`;
}

// #982: resolve a delegate target that may be a DISPLAY NAME to its registry agent id. Returns the
// input lowercased when it is already a registry id, unknown, or an ambiguous display name (so an
// unknown/ambiguous target is left for the downstream to report honestly, never silently rerouted).
function canonicalizeDelegateAgentId(rawId) {
  const raw = String(rawId || '').toLowerCase();
  if (!raw) return raw;
  try {
    const { getAssistant, listAssistants } = require('./entityAssistantLoader');
    if (getAssistant(raw)) return raw;
    const byName = listAssistants().filter((id) => {
      const a = getAssistant(id);
      return a && a.identity && String(a.identity.name || '').toLowerCase() === raw;
    });
    return byName.length === 1 ? byName[0] : raw;
  } catch { return raw; }
}

// The reason a success:false tool result gives, never empty (proof contact-context 2026-10-17: a pending
// approval has no error field and logged "failed: " with nothing). A held call says it is held.
function describeToolFailure(result, toolName) {
  const r = result || {};
  if (r.pending === true) return { held: true, text: `held for approval${r.approvalId ? ` ${r.approvalId}` : ''}` };
  const detail = r.error || require('./execFailureText').describeExecFailure(r) || r.stderr || r.message || r.reason || '';
  let text = typeof detail === 'string' ? detail : JSON.stringify(detail);
  // ContactsQ failures carry a stable code in `error` and the plain-English why in `reason` (reason_code/reasons mark that shape).
  // The incident card and the log must say why, not just "delivery_failed".
  if (typeof r.error === 'string' && typeof r.reason === 'string' && r.reason && (r.reason_code || Array.isArray(r.reasons))) text = `${r.error}: ${r.reason}`;
  return { held: false, text: text || `${toolName || 'tool'} returned success:false with no error text` };
}

module.exports = {
  _resetDelegationBreakerForTest,
  CHIEF_AGENT_IDS: Object.keys(CHIEF_AGENT_TOOLS), // GW-P0 item 4: the chiefs granted a kit (test/delegationChiefRoster.test.js)
  _resetQuoxseoVerifyCache, // test seam for the quoxseo_verify memo
  shapeUpdateCheck,
  deployTemplates,
  describeToolFailure,
  canonicalizeDelegateAgentId, // #982 — exported for unit test
  checkReachAgentExists, // quox#1545: lib/delegateTargetCheck.js
  holdersOfTool, describeHolders, // quox#976: the per-turn offer names the holder of a specialist-held tool
  brainHolderCtx,
  readResultFields,
  getToolsForAgent,
  getToolsForAgentAsync,
  resolveHostId, // fleet standing-grant check resolves host the same way ssh_exec does
  isFleetReadCommand, // BASTION-JANUS P3: fleet recipes plan per-line reads with ssh_exec's own classifier
  makeGrantAwareCallBastion, // QUOXTRUST T4 — exported for unit test
  bastionTimeoutFor,
  callBastion,
  summarizeToolInputForLog, // QUOXTRUST v1.4 CF1 — exported for the redaction pin

  getAccessModeForAgentTool,
  getToolsWithConnectors,
  getToolsForAgentCatalog,
  getAllAgentToolCatalogs,
  getToolDef,
  executeTool,
  // QUOXON update_workflow gate: the real deps the native choke injects, so tests drive the wired exemption.
  GOV_MONITOR_DEPS,
  resolveCredentialForAgent,
  parseConnectorTool,
  invalidateAgentToolCache,
  getFleetStatusLocal,
  getFleetRegistryLocal,
  getFleetStatusForCaller,
  getFleetRegistryForCaller,
  dockerFleetScan, dockerFleetScanTool, dockerFleetContainers, dockerFleetStacks, _resetDockerHostCacheForTest, _dockerHostRefreshForTest, // DEVFLEET-DOCKER: exported for tests
  fleetNotHealthy, dockerFleetEnvelope, parseContainerList, summarizeContainers, parseComposeStacks, // P13 S3: shared with fleetBastion/orgFleet.js
  TOOL_DEFS,
  AGENT_TOOLS,
  CONNECTOR_FAMILIES,
  getConnectorFamiliesForAgent,
  explainUnconnectedConnector,
  CONNECTOR_TOOL_ALLOWLIST,
  getConnectorToolAllowlistForAgent,
  MEMORY_TOOLS,
  SKILL_TOOLS,
  ACTION_TOOLS,
  KNOWLEDGE_TOOLS,
  GOVERNANCE_TOOLS, // QUOXHAT P-A — the narrow universal governance grant
  TIER0_READ_TOOLS, // QUOXHAT MISSION D1 — the narrow universal self-read floor
  canonicalAgentId, // QUOXHAT MISSION D1.4 — commanderq -> quox id canonicalisation
  aliasAgentId,     // QUOXHAT MISSION D1.5 — narrow case-preserving alias for entry points

  TOOL_ENTITY_META,
  memorySystemPrompt,
  actionSystemPrompt,
  isMemoryTool,
  isActionTool,
  getAssistantPrompt,
  getAssistant,
  listAssistants,
  loadAssistants,
  setGovDatabase,
  setPowersVoltEmitter,
  setAuditEmitter,
  settleObligationDelivered,
  filterToolsByDenylist,
  loadCognitiveImplants,
  __setCognitiveImplantsPathForTesting,
  __setImapFlowForTesting,
  __setInboxqAccountsLookupForTesting,
  __setEmailTlsProbeForTesting,
  __setSimpleParserForTesting,
  __setNodemailerForTesting,
  setExecutionLedger,
  __setSshClientForTesting,
  __setPgClientForTesting,
  __setGripeFeedLogForTesting,
  AGENT_REQUIRES_PLUGIN,
  getRequiredPluginForAgent,
  getRequiredPluginForTool,
  unlicensedAgentsFor,
  __setLicenseGateForTesting,
};
