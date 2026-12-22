/**
 * Approval Gate
 *
 * Server-side module that checks QuoxFlow policy engine before executing
 * destructive operations. When a policy requires approval, creates an
 * approval request and returns a pending status to the caller.
 *
 * Used by native tool executors (e.g., proxmox_vm_action) when
 * QUOXFLOW_APPROVAL_ENABLED=true.
 */

const crypto = require('crypto');

const QUOXFLOW_URL = process.env.QUOXFLOW_URL || 'http://localhost:3200';
const INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || '';
const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101';

// GOV-4: Policy store integration
const { listPolicies } = require('./policyStore.js');
const { mintInboxItem } = require('./inboxMint.js');
const { checkWhat } = require('./approvalWhat.js');
const { targetLabel } = require('./approvalTargetLabel.js');
const { hiddenCharsRe } = require('./hiddenChars.js');
const { buildApprovalContext, buildContextTitle, renderContextMarkdown, describeApprovalWhat } = require('./approvalContext.js');
const { resolveUserDisplayName } = require('./userDisplayName.js');
const approvalTurnContext = require('./approvalTurnContext.js');
const { evaluateCondition, buildToolContext } = require('./conditionEvaluator.js');

// BLAST-RADIUS-P3: lazy reach resolution for policy gating — only pulled in
// when a policy's condition tree actually references reach.* (see
// policiesReferenceReach below), via the same cached/witnessed runtime path
// the reach_agent tool and the GET route use.
const { getCachedStaticReach } = require('./reach/runtime.js');

// Phase 25: QUOXFLOW_APPROVAL_ENABLED now reads through the org-scoped
// settings resolver instead of a module-load-time env const, so an org
// admin's override (Settings > Execution Policy) takes effect on the very
// next tool call — no restart needed. _voltDb (set via setDatabase below)
// doubles as the platform settings store.
const platformSettingsStore = require('./platformSettingsStore.js');
function isApprovalEnabled(orgId) {
  return platformSettingsStore.getEffectiveFlag(_voltDb, orgId || null, 'QUOXFLOW_APPROVAL_ENABLED').on;
}

// HITL approve→execute bridge — durable resumable-approval store (see
// toolApprovalStore.js header for the full flow + resume_token security model).
const directRequestRegistry = require('./directRequestRegistry.js');
const toolApprovalStore = require('./toolApprovalStore.js');

// P0b (QUOXPERTICUS DEC-1 + DEC-4): whole-instance sandbox grant (disposable
// flag AND an unexpired test-approver lease), read server-side from the auth
// service, plus the synthetic principal the collector performs sandbox
// resolutions as. See the checkApproval agent gate below for their only use.
const { hasActiveSandboxApprovalGrant } = require('./disposableTestInstance.js');
const { TEST_APPROVER_PRINCIPAL, annotateTestApproval } = require('./testApprover.js');

// Reference to voltDb — set by server.js during init
let _voltDb = null;
function setDatabase(db) { _voltDb = db; }

// QUOX-SECURITY Phase 0: reference to the security.db connection, set by
// server.js during init (mirrors _voltDb/setDatabase above). Kept as a
// separate setter rather than overloading setDatabase so a caller can wire
// one without the other (e.g. tests exercising only the engagement gate).
let _securityDb = null;
function setSecurityDb(db) { _securityDb = db; }

// BLAST-RADIUS-P1: injectable blast-radius evaluator, same DI shape as
// actionToolHandlers.js's setAuditFn — a module-level slot, wired once by
// server.js at boot, defaulting to null (feature is dark until wired).
// Signature: ({ toolName, input, agentId, orgId }) => Promise<ActionRadius>
// (see lib/reach/actionRadius.js computeActionRadius, which never throws —
// this DI slot is caught around anyway, belt-and-braces).
let reachEvaluator = null;
function setReachEvaluator(fn) { reachEvaluator = (typeof fn === 'function') ? fn : null; }

/** REACH_BANDS_ON_APPROVALS resolved the same way isApprovalEnabled resolves
 * QUOXFLOW_APPROVAL_ENABLED above: stored org override > env > registry
 * default (platformCapabilities.js). It's an 'on'/'off' enum, not a
 * boolean, so the gate reads .value rather than .on — resolveEffectiveCapability's
 * .on means "differs from default" for enum types, not "is enabled". */
function isReachBandsEnabled(orgId) {
  return platformSettingsStore.getEffectiveFlag(_voltDb, orgId || null, 'REACH_BANDS_ON_APPROVALS').value === 'on';
}

/**
 * Render a computed ActionRadius (lib/reach/actionRadius.js) into the short
 * markdown block appended to an approval's body_md. Kept under ~6 lines;
 * empty sections are omitted rather than shown blank.
 */
function buildReachMarkdown(reach) {
  if (!reach) return '';
  if (reach.status === 'unavailable') {
    return `\n\n💥 Reach: unavailable (${reach.error || 'reason unknown'})`;
  }
  const lines = [`💥 Reach: ${(reach.badge && reach.badge.level) || 'unknown'}`];
  if (Array.isArray(reach.requests) && reach.requests.length > 0) {
    lines.push(`Requests: ${reach.requests.map((r) => `${r.kind}:${r.id}`).join(', ')}`);
  }
  if (reach.may) {
    lines.push(`May touch: ${reach.may.credentials || 0} creds, ${reach.may.hosts || 0} hosts, ${reach.may.egress || 0} origins, ${reach.may.delegates || 0} delegates`);
  }
  if (Array.isArray(reach.unknown) && reach.unknown.length > 0) {
    const zones = reach.unknown.map((u) => u && u.zone).filter(Boolean);
    if (zones.length > 0) lines.push(`Unknown: ${zones.join(', ')}`);
  }
  return `\n\n${lines.join('\n')}\n`;
}

/**
 * Make authenticated request to QuoxFlow API.
 * Uses INTERNAL_SERVICE_KEY for service-to-service auth. When orgId is
 * available (the org context the approval gate is operating under), it is
 * forwarded as X-Org-Id so quoxflow scopes the read/write to that tenant
 * instead of falling back to system scope.
 */
async function quoxflowFetch(endpoint, options = {}, orgId = null) {
  const url = `${QUOXFLOW_URL}/api${endpoint}`;
  const headers = {
    'Content-Type': 'application/json',
    ...(INTERNAL_SERVICE_KEY ? { 'X-Service-Key': INTERNAL_SERVICE_KEY } : {}),
    ...(orgId ? { 'X-Org-Id': orgId } : {}),
    ...options.headers,
  };

  const response = await fetch(url, {
    ...options,
    headers,
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    console.warn(`[ApprovalGate] QuoxFlow API ${response.status} on ${endpoint}: ${body.substring(0, 200)}`);
    throw new Error(`QuoxFlow API ${response.status}: ${body.substring(0, 200)}`);
  }

  const text = await response.text();
  const parsed = text ? JSON.parse(text) : null;
  // QuoxFlow wraps successful responses as { success, data, meta }. Unwrap to the
  // payload so callers read fields directly (approval.id, approval.status, ...).
  // Without this, createApprovalRequest saw approval.id === undefined and silently
  // skipped putPending + the reactions-as-HITL proposal post (the whole point).
  if (parsed && typeof parsed === 'object' && parsed.data !== undefined && ('success' in parsed || 'meta' in parsed)) {
    return parsed.data;
  }
  return parsed;
}

/**
 * Destructive actions that require approval checks.
 * Safe actions (start, resume, status) skip the gate entirely.
 */
const DESTRUCTIVE_ACTIONS = new Set(['stop', 'reboot', 'shutdown', 'remove', 'delete', 'kill']);

// SEC (2026-08-11): approval-input binding. withApprovalGate previously
// bound an approval to nothing but its id — neither execution path
// (resume-token verified, or legacy `_approvalId`-only) ever compared the
// input a human approved against the input actually being executed. A
// caller could get one input approved, then replay the same approvalId with
// a DIFFERENT input and have it execute unchecked (classic approval
// TOCTOU/replay). The fix: fingerprint the tool input at proposal time
// (persisted implicitly via toolApprovalStore's input_json, no schema
// change needed) and require the fingerprint of the input at execution time
// to match, on BOTH paths in withApprovalGate below.
//
// Control fields are stripped before fingerprinting — they carry the
// approval grant itself (or, for `_resolvedApiKey`, an unrelated
// runtime-injected value — see geminiImageExecutor.js), never part of the
// action a human evaluated, and are added/removed by callers between the
// proposal and the resume (toolResume.js strips them at persist time and
// re-adds them at replay time). Stripped generically by leading underscore
// so any future control field added by a caller is covered without another
// audit of this file.
function stripControlFields(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const key of Object.keys(input)) {
    if (key.startsWith('_')) continue;
    out[key] = input[key];
  }
  return out;
}

/**
 * Recursively produce a plain-data clone whose object keys are sorted, so
 * that two objects that are deep-equal but were built with different key
 * insertion order serialise identically. Arrays keep their order (order is
 * meaningful there — e.g. a PR's `files` list). A naive JSON.stringify is
 * key-order-dependent for objects and would let a semantically-identical
 * input dodge the fingerprint check just by reordering keys.
 */
function canonicalizeForFingerprint(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForFingerprint);
  }
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeForFingerprint(value[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Stable sha256 fingerprint of a tool input, excluding control fields.
 * Exported for tests.
 */
function computeInputFingerprint(input) {
  const stripped = stripControlFields(input);
  const canonical = canonicalizeForFingerprint(stripped);
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Look up the stored (proposal-time) input for an approval and compute its
 * fingerprint, deriving from toolApprovalStore's already-persisted
 * input_json rather than a new column (see the SEC comment above
 * DESTRUCTIVE_ACTIONS). Fails closed: any missing row, missing input_json,
 * or unparseable JSON returns ok:false rather than a fingerprint, so callers
 * must refuse execution instead of treating "we couldn't tell" as a match.
 */
function getStoredInputFingerprint(approvalId) {
  const row = toolApprovalStore.getByApprovalId(approvalId);
  // FND_01M7MXX8DE070R4ADTY8KY7W6C: a decided row's input is redacted; the raw input's fingerprint was kept
  // at that moment. Never recompute from the redacted json.
  if (row && row.input_fingerprint) return { ok: true, fingerprint: row.input_fingerprint, row };
  if (!row || !row.input_json) {
    return { ok: false, reason: 'no_stored_input' };
  }
  let parsed;
  try {
    parsed = JSON.parse(row.input_json);
  } catch {
    return { ok: false, reason: 'unparseable_stored_input' };
  }
  return { ok: true, fingerprint: computeInputFingerprint(parsed), row };
}

/**
 * Shared refusal shape for both withApprovalGate execution paths when the
 * current input does not match (or cannot be verified against) what was
 * approved. Logged via console.warn so a replay attempt is visible in
 * collector logs, not just swallowed into a generic error response.
 */
function inputMismatchResult(toolName, approvalId, reason) {
  console.warn(
    `[ApprovalGate] Refusing execution for approval ${approvalId} (tool ${toolName}): ${reason}. ` +
    `The input being executed does not verifiably match the input that was approved.`
  );
  return {
    success: false,
    error: 'Approved input does not match the input being executed; approval cannot be reused for a different action.',
    _approval: { id: approvalId, status: 'input_mismatch' },
  };
}

/**
 * A grant is bound to the exact tool and org it was issued for. The input
 * fingerprint alone is not enough: two different tools can accept an
 * identically shaped input, and a grant minted for one org must never
 * authorise a call made in another. Given the stored row (from
 * getStoredInputFingerprint) and the current call, return a refusal result if
 * the tool or org does not match, or null when the binding holds. Fails closed
 * only on a real mismatch; a row that simply does not record a tool_name/org_id
 * (older rows) is not rejected on that field alone.
 */
function grantBindingMismatch(row, toolName, ctx, approvalId) {
  if (row && row.tool_name && row.tool_name !== toolName) {
    return inputMismatchResult(
      toolName,
      approvalId,
      `approval was issued for tool '${row.tool_name}', not '${toolName}'`
    );
  }
  // quox#670: fail CLOSED. A row with no org used to skip this check
  // entirely; with a caller org in play, anything not bound to THAT org is a
  // mismatch. (Live data 2026-10-03: zero approval rows have a null org, so
  // no legitimate resume depends on the old fail-open.)
  if (row && ctx && ctx.orgId && row.org_id !== ctx.orgId) {
    return inputMismatchResult(
      toolName,
      approvalId,
      'approval was issued for a different organisation'
    );
  }
  return null;
}

/**
 * Per-agent tool gate (owner decision 2026-08-04, QuoxPlan notes #2202/#2203).
 * TRIAGE-Q is granted approve_request/deny_request so it can propose inbox
 * resolutions, but it must never resolve an item directly: its calls to
 * these tools always file an approval proposal that a human confirms from
 * the same inbox. This is independent of GOV-4 store policy and the legacy
 * APPROVAL_ENABLED flag, both of which gate by tool/action, not by agent
 * identity. Add further agent/tool pairs here as more HITL-only agents ship.
 */
const AGENT_GATED_TOOLS = {
  'triage-q': new Set(['approve_request', 'deny_request']),
  // DEVSUITE-HUB Phase 4: BOB's build-outcome write always proposes, never
  // resolves directly — same discipline as triage-q's approve/deny, applied
  // to a different tool (lib/bobTools.js's bob_mark_build_outcome). Gripe
  // filing (github_create_issue) is deliberately NOT gated here — it reuses
  // GRIPE's own confirm-before-file discipline instead of a second gate.
  bob: new Set(['bob_mark_build_outcome']),
  // QDIS-NEXT Phase 3: VULCAN's github_create_pull_request commits real code
  // to a real repository. Unlike GOV-4 store policies and the legacy
  // destructive-action check (both optional, org-configured, and would
  // silently NOT gate this tool if no admin ever set one up), this agent
  // identity gate fires unconditionally for every call VULCAN makes to this
  // tool, regardless of policy configuration — the "always requires human
  // approval" bar the owner asked for must not depend on an org having
  // remembered to configure a policy. See buildAgentGateProposal below for
  // the PR-specific proposal text.
  forge: new Set(['github_create_pull_request']),
  // QDIS-CONCIERGE: a Discord binding change can repoint a channel at an
  // arbitrary remote host via bridge_remote_host/bridge_remote_inbox (a
  // real finding in the 2026-08-11 audit), so both mutating discord_pro
  // tools always propose, never execute directly — same unconditional
  // discipline as forge's github_create_pull_request above. See
  // buildAgentGateProposal below for the binding-specific proposal text.
  concierge: new Set(['discord_bind_channel', 'discord_unbind_channel']),
};

// LOOP-CONVERGENCE (2026-09-23): destructive/admin ACTION tools that ANY agent
// may only ever PROPOSE, never execute directly — the same unconditional
// discipline as forge's github_create_pull_request, but keyed by TOOL (any
// agent) rather than by a specific agent id. Each of these tools declares in
// its own description that it "ALWAYS goes through the approval gate: you
// propose, a human resolves", and each was WRAPPED in withApprovalGate but
// registered in NONE of the gating mechanisms (not here, not
// _entityRequiresApproval, no `action` field for the legacy destructive path).
// In the default configuration checkApproval returned allowed:true and the real
// action fired immediately — governance theatre found by driving LOOP-Q:
//   loop_halt          delivered the signed loop kill        (returned killed:true)
//   slot_assign        wrote the slot-pool assignment         (returned assigned)
//   bob_dispatch_build dispatched a real build over Bastion    (returned dispatched:true)
// Distinct from AGENT_PROPOSE_ONLY_TOOLS below, which is approval-RESOLUTION
// tools carrying the DEC-1/DEC-4 sandbox exception; these are destructive
// ACTIONS and get no such bypass (a sandbox still completes end to end: the
// proposal is auto-resolved via the approve_request path, which owns that
// exception). Only ever reached on the first (agent) call — the human resume
// path returns before checkApproval.
// quox#590: email_send joins the set — an external SMTP send from the org
// mailbox, where recipients and content are exactly what a prompt-injected
// agent controls (inbound email is attacker-controlled input). A vault lease
// authorizes USE of the credential, never the send itself. The gate's input
// fingerprint binds to/cc/bcc/subject/body, so what a human approved is what
// gets sent.
// QUOXTRUST (FND_01M3CMZZD5YWVSXAF5Y5YWVSXA): send_notification joins the set for the
// SAME reason as email_send — its external channels (email/slack/telegram) are egress
// with an agent-supplied recipient, the alternate route around email_send's gate. Only
// the external path is wrapped in withApprovalGate (agentTools.js); internal `inbox`
// notifications return before the wrap and are never gated.
// QUOXTRUST T5/T9 (FND_01M3SF9C, 2026-09-30): the arbitrary-shell / arbitrary-SQL tools
// join the set for the SAME reason as loop_halt/email_send above — and this closes a
// governance-theatre gap the external-mutation class sweep found. remote_ssh and db_query
// were WRAPPED in withApprovalGate but registered in NONE of the gating mechanisms, and
// ssh_exec (a second, older doorway to the identical bastion shell) was not even wrapped.
// The live GOV-4 store carries ZERO require_approval policies, so absent this set
// checkApproval falls to its allow tail (input.command/query is not the destructive-`action`
// field) and executes arbitrary shell/SQL with no human approval. Reachable by ~15 agents.
// The read paths never reach this gate: remote_ssh/ssh_exec return direct for commands on
// the injection-proof read allowlist, and db_query gates only allow_write — so this set
// holds ONLY the mutating branch, unconditionally, no org policy required. See the
// buildAgentGateProposal cases below so none of the three renders a blind card (T4).
// QUOXTRUST MF-2 (trust-proof-self-audit, owner-chosen remediation): native
// externalEffect tools are NOT covered by referenceMonitor's plugin-effect
// default gate (that gate only classifies PLUGIN tools — see
// referenceMonitor.js's isPluginEffect block), and the live GOV-4 store
// carries zero require_approval policies, so these four ran with no default
// HITL at all. alerts_manage was the un-mediated standout (no withApprovalGate
// wrap whatsoever — silence/unsilence could suppress alerting unconditionally);
// backup_run/keeper_backup_create/deploy_template were already wrapped in
// tool.externalEffect for ledger purposes but never gated. Same lever as
// email_send/ssh_exec above: unconditional, no org policy required.
// QUOXHAT #657 P-E: system_admin + proxmox_vm_action added. These are
// unambiguous PRIVILEGED INFRA WRITES that were only ever "gated" by sitting in
// a hat's active-ops/change BUNDLE — but P-B established that bundle loading is
// presentation-only, never an authorization boundary (an agent can self-load a
// bundle). So without a global floor an agent could execute these under a
// permissive hat with no human in the loop. The faithful expression of the
// templates' "active operations are approval-gated" intent is this
// always-propose floor (every agent, every org, every hat — a hat can narrow
// further but can never remove it), NOT bundle membership. (Mixed/read-ish
// tools like quoxagent/proxmox_vms/docker_extended/execute_workflow are left for
// a future per-ACTION require_approval authz outcome rather than gating their
// reads wholesale.)
// AQ-9B L2-C2: calendar_event_create is Calendar-Q's ONLY tool with an
// external effect (a real provider event, real attendee invites if
// notifyPolicy is 'attendees') — unconditionally gated for the same reason
// as email_send/bob_dispatch_build above: a human must confirm every time,
// never contingent on an org having configured a matching GOV-4 policy.
// quox#590-shape bypass is pinned directly in
// test/calendarqApprovalMediation.test.js.
const AGENT_ALWAYS_PROPOSE_TOOLS = new Set(['proposals_request_decision', 'intel_hypothesis_reassess', 'intel_prediction_resolve', 'lens_library_edit', 'loop_halt', 'slot_assign', 'bob_dispatch_build', 'email_send', 'send_notification', 'remote_ssh', 'ssh_exec', 'db_query', 'alerts_manage', 'backup_run', 'keeper_backup_create', 'deploy_template', 'system_admin', 'proxmox_vm_action', 'proxmox_vm_clone', 'proxmox_vm_snapshot', 'proxmox_pool_configure', 'proxmox_pool_lease', 'proxmox_pool_release', 'docker_fleet_container_action', 'calendar_event_create', 'contacts_dial', 'contacts_send', 'contacts_context', 'contacts_dial_batch', 'contacts_send_batch', 'contacts_add', 'brain_garden_apply', 'brain_tags_apply', 'proxmox_rehearse',
  // NQ-KUMA P2: VIGIL's Uptime Kuma monitor writes. Never in DIRECT_REQUEST_OK_TOOLS: a human
  // asking in chat does not skip the card for a change to what gets monitored and alerted on.
  'kuma_monitor_add', 'kuma_monitor_edit', 'kuma_monitor_pause', 'kuma_monitor_resume', 'kuma_monitor_wire_alerts', 'kuma_monitor_delete',
  // NQ-KUMA P8: silencing monitors for planned work and posting/unpinning PUBLIC status-page notices.
  // Never in DIRECT_REQUEST_OK_TOOLS: a human asking in chat does not skip the card.
  'kuma_maintenance_open', 'kuma_maintenance_end', 'kuma_status_incident_publish', 'kuma_status_incident_resolve',
  // NQ-KUMA-4 (quox#2217): registering a Quox alert hook in the org's Kuma rotates the hook secret into Kuma.
  // Never in DIRECT_REQUEST_OK_TOOLS: a human asking in chat does not skip the card.
  'kuma_hook_connect',
  // AQ-9H LADON P1a (owner S4, A18): a commitment confirm/done/drop asked for in chat files ONE card listing the
  // resolved ids; the approved resume applies them as the approving human (lib/commitments/tools.js). Never in
  // DIRECT_REQUEST_OK_TOOLS: the chat ask went to a model, the tap is the human's (done and dropped are terminal).
  'commitments_request_transition',
  // LUCID-INTELLIGENCE LI-4 (2026-11-17): chat's feedback on a LUCID insight files ONE card naming the insight by its
  // headline; the approved resume records it as the approving human (lib/lucid/agentTools.js). Never in
  // DIRECT_REQUEST_OK_TOOLS: insight feedback is a person's (insightStore.recordFeedback refuses agents).
  'lucid_insight_feedback_request',
  // LUCID-INTELLIGENCE LI-4 (2026-11-20): chat's change to the LUCID Herald's Pro switches (goal ranking, interruption
  // budget) files ONE card naming each switch and its new value; the approved resume applies it (plan re-checked,
  // approver must be an org admin or owner; lib/lucid/agentTools.js). Org settings writes from chat are held by default
  // (settings_set, lib/settingsRisk.js deny-by-default). Never in DIRECT_REQUEST_OK_TOOLS. Its get action never reaches the gate.
  'lucid_settings',
  // QUOXON-ASK lane J: a quox CLI write run for the caller. Not in DIRECT_REQUEST_OK_TOOLS;
  // superseded owner policy (J2, quox#852): a direct human ask for THIS change runs without
  // a card (quoxCliDirectAuthorizes); every other caller still gets the card.
  'quox_cli_write',
  // WAZ-1: puts the Wazuh indexer password file on the Wazuh host. Never in DIRECT_REQUEST_OK_TOOLS.
  'wazuh_indexer_credential_install',
  // WAZ-6: creates a Quox alert hook, edits ossec.conf and restarts wazuh-manager. Never in DIRECT_REQUEST_OK_TOOLS.
  'wazuh_hooks_install',
  // TRIAGE-TOOLS (2026-10-16): a mass dismiss of HITL info items. Never in DIRECT_REQUEST_OK_TOOLS:
  // an agent cannot silently mass-dismiss, and the auth route re-checks the approval id.
  'hitl_bulk_dismiss',
  // WAZ P4: ARGUS's three Wazuh writes. Never in DIRECT_REQUEST_OK_TOOLS: installing a security agent on a host,
  // deleting one from the manager and triggering an active response (host isolation, firewall block) always get a card,
  // even when a human asks in chat. Executors wrap withApprovalGate (lib/wazuhGated.js).
  'wazuh_deploy_agent', 'wazuh_agent_remove', 'wazuh_active_response',
  // WAZ P12 (VULCAN review): the host diagnosis a fix_needed card runs. Read-only, but it reaches the host, so a person
  // decides every run: a direct call (ARGUS in chat, or a person's direct ask) files the card; only the approved resume
  // runs it (lib/wazuhIncidentTools.js wraps withApprovalGate). Never in DIRECT_REQUEST_OK_TOOLS.
  'wazuh_incident_diagnose',
  // WAZ P12 R2 (VULCAN bar e): the CVE package upgrade a fix_needed patch card runs. It changes the host, so a person
  // decides every run: always a card (risk high, step-up PIN), and the run itself refuses a decision that is not a
  // person's with the PIN (lib/wazuhPatchProposal.js). Never in DIRECT_REQUEST_OK_TOOLS; no standing grant covers it.
  'wazuh_patch_apply',
  // QUOXON owner decision (6), 2026-11-05: blocking a mail sender or domain always gets a card, even when InboxQ
  // calls inbox_block on the human's direct ask in its own sidebar. Never in DIRECT_REQUEST_OK_TOOLS.
  'inbox_block',
  // QLLAMA P4: minting a host push credential and revoking one always get a card, even on a person's direct ask
  // (lib/qllamaTokenTools.js). Never in DIRECT_REQUEST_OK_TOOLS.
  'llama_token_create', 'llama_token_revoke',
  // QLLAMA P6: loading, pinning, unloading, pulling and deleting a model on an org Ollama host always get a card, even
  // on a person's direct ask (lib/qllamaLifecycleTools.js). Never in DIRECT_REQUEST_OK_TOOLS.
  'llama_warm', 'llama_unload', 'llama_pin', 'llama_pull', 'llama_rm', 'llama_bench',
  // CO-P4 (docs/CONTENTQ_P4_CONTRACT.md): an agent queueing content to publish files ONE card showing the exact text
  // and its frozen payload hash (lib/contentqQueueTools.js wraps withApprovalGate). Never in DIRECT_REQUEST_OK_TOOLS:
  // a person asking in chat still gets the card. The only no-card path is a ContentQ standing grant, consulted below.
  'content_queue',
  // CONTENT-OPS (VULCAN 2026-12-08, owner rule "no agent changes the brand; a person decides"): BRANDO's brand writes
  // file ONE card showing the brand, facet path, value and the person's quoted words (lib/brandCanonTools.js wraps
  // withApprovalGate). Never in DIRECT_REQUEST_OK_TOOLS: a person asking in chat still gets the card. They run on the
  // caller's next turn (toolApprovalStore CALLER_SESSION_RESUME_TOOLS), because the brand routes need the caller's bearer.
  'brand_record', 'brand_create',
  // CONTENT-OPS (proof wp-co-content-discard): discarding a ContentQ draft files ONE card naming the draft id, brand,
  // format and title (lib/contentqDiscardTool.js wraps withApprovalGate). Never in DIRECT_REQUEST_OK_TOOLS and no
  // standing grant covers it: a person asking in chat still gets the card.
  'content_discard']);

// DENY-BY-DEFAULT org settings writes: an agent's settings_set files a human approval card (priority high),
// bound to the exact key and value by the input fingerprint (a card approved for value A cannot release value
// B), for every key except those in lib/settingsRisk.js SAFE_SETTINGS. A new setting is high risk until it is
// classified. The human CLI and dashboard call the settings route directly and are not affected.
const { isSafeSetting, SAFE_SETTINGS } = require('./settingsRisk.js');
function isSensitiveSettingsWrite(toolName, input) {
  if (toolName !== 'settings_set' || !input || typeof input !== 'object') return false;
  return !isSafeSetting(input.key);
}

// AQ-9D P3 approval mode: NotesQ write tools are agent-gated ONLY when the org's
// NOTESQ_AGENT_EDIT_POLICY is 'propose'. lib/notesqTools.js resolves that setting
// server-side and passes ctx._notesqPropose (never from tool input); 'direct' and
// 'read_only' orgs are untouched. The card (with the diff) arrives as
// ctx._notesqProposal, built by notesqTools from the note as it stands.
const { NOTESQ_PROPOSE_TOOLS } = require('./notesqProposeTools.js');
const isNotesqPropose = (toolName, ctx) => !!(ctx && ctx._notesqPropose === true && NOTESQ_PROPOSE_TOOLS.has(toolName));

// CONTACTSQ P1: the lease tools. Agent-gated like the rest of AGENT_ALWAYS_PROPOSE_TOOLS. The
// outward ones (dial, send, batches) are deliberately NOT in DIRECT_REQUEST_OK_TOOLS (a human asking
// in chat does not skip the ask for an outward call/message); contacts_context is, since #1067 (a
// read for the asker). The other no-ask path is a human-created STANDING GRANT, consulted below.
const CONTACTSQ_LEASE_TOOLS = new Set(['contacts_dial', 'contacts_send', 'contacts_context', 'contacts_dial_batch', 'contacts_send_batch']);

// SEC-AUDIT (2026-08-11): AGENT_GATED_TOOLS is keyed by LOWERCASE agent id
// (see the keys above: 'triage-q', 'bob'), but every OTHER RBAC layer in
// agentTools.js (tool-offering, native RBAC, connector-family RBAC) already
// lowercases ctx.agentId before doing its lookup. This lookup did not, so a
// caller passing an uppercase/mixed-case agentId (e.g. {agentId:'BOB'} or
// {agentId:'TRIAGE-Q'}) skipped this gate entirely — bob_mark_build_outcome
// wrote the receipt directly, and triage-q's approve_request/deny_request
// resolved directly, instead of always filing a human-confirmable proposal.
// Lowercase here so this gate is case-insensitive like every sibling check.
function isAgentGated(toolName, ctx = {}) {
  // SEC-AUDIT (2026-08-11) hardening: String() so a non-string agentId (number,
  // object, array — seen from malformed callers) can never throw here, and
  // trim() so a trailing/leading space can't skip the gate the way a bare
  // toLowerCase() allowed ('bob ' would otherwise miss AGENT_GATED_TOOLS['bob']).
  // Destructive loop-control actions (loop_halt) gate for EVERY agent,
  // unconditionally — no org policy required, no per-agent grant required.
  if (AGENT_ALWAYS_PROPOSE_TOOLS.has(toolName)) return true;
  if (isNotesqPropose(toolName, ctx)) return true;
  const agentKey = String(ctx.agentId ?? '').trim().toLowerCase();
  const gated = AGENT_GATED_TOOLS[agentKey];
  return !!(gated && gated.has(toolName));
}

/**
 * APPROVAL-SPAM 4/6 (owner, typed in the terminal 2026-10-05: "if
 * authenticated, a user request should not need additional verification,
 * unless it's relating to some yet to be seen new data"). A verified human
 * driving the conversation, with no new outside content read since their last
 * message, is the authorization for the always-propose tools below, EXCEPT
 * destructive input. Outward tools (email, notifications, posts, PRs, calendar
 * invites), approval resolution, deploys and system admin are deliberately
 * absent: they still ask even when the human asked.
 */
const DIRECT_REQUEST_OK_TOOLS = new Set([
  'ssh_exec', 'remote_ssh', 'db_query', 'proxmox_vm_action',
  'alerts_manage', 'backup_run', 'keeper_backup_create', 'slot_assign',
  // VULCAN fork (a), 2026-11-16: alerts_silence (entity alerts.json, requiresApproval) reaches the SAME Alertmanager
  // silence as alerts_manage action=silence, so it gets the SAME policy: a person's own direct, untainted ask runs it;
  // every other caller (no direct ask, delegated, tainted, another user) still files the entity card.
  'alerts_silence',
  // loop_halt is deliberately NOT here (LOOPQ-HALT, 2026-10-26): its contract is "ALWAYS files a governed halt
  // approval and returns the id". With it here, a human's direct ask skipped the card, the tool ran its kill
  // straight away against a finished per-turn session and returned killed:false with no approval id, three times.
  'bob_dispatch_build', 'docker_fleet_container_action',
  // AQ-9D: in NotesQ approval mode the person asking IS the approval for their own
  // request; an agent acting unprompted still files a diff. Delete is not here, so
  // a delete always asks.
  'notesq_create', 'notesq_update', 'notesq_tag', 'notesq_restore',
  // quox#1067: contacts_context only READS human-confirmed facts and summaries for the person asking
  // ("get me ready for my call with X"), so their direct ask is the authorization. The outward lease
  // tools (dial, send and their batches) are NOT here: they still ask even when the human asked.
  'contacts_context',
  // CONTACTSQ (owner 2026-10-25, "can not add contacts"): contacts_add only records a person the user just named; it
  // reaches no one. Their direct ask in their own conversation is the authorization (an agent acting unprompted still
  // files a card, see AGENT_ALWAYS_PROPOSE_TOOLS).
  'contacts_add',
]);
// Any match means "still ask". Deliberately broad: when in doubt, it asks.
// #1071: a redirect to /dev/null, /dev/stdout or /dev/stderr is not a write; any other /dev target (a disk) is.
const DESTRUCTIVE_SHELL = /(^|[\s;&|(])(sudo\s+)?(rm|rmdir|mkfs(\.\w+)?|dd|shred|wipefs|fdisk|parted|sgdisk|reboot|shutdown|poweroff|halt|kill|killall|pkill|userdel|groupdel|truncate|zpool)(\s|$)|crontab\s+-r|zfs\s+destroy|iptables\s+-[FX]|nft\s+flush|systemctl\s+(stop|disable|mask|kill|poweroff|reboot|halt|isolate)|docker\s+(rm|rmi|kill|stop|prune|system\s+prune|volume\s+rm|network\s+rm)|\b(qm|pct)\s+(stop|destroy|shutdown|reset|rollback)|\binit\s+[06]\b|>\s*\/(etc|boot|usr|var|bin|sbin|lib)|>\s*\/dev\/(?!(null|stdout|stderr)\b)|chmod\s+-R|chown\s+-R|drop\s+(table|database|schema)|\bdelete\s+from\b|\btruncate\s+table\b/i;
// VULCAN (ENG_01M72R5765F2YC6W13D9CS6PW4): writes into system paths that do not use a `>` redirect, service
// restarts, state-changing package managers, pipe-to-shell, crontab installs and account changes. Each is anchored
// at a command position (line start, after ; & | ( or $(, then optional sudo/xargs/env/nohup and then/do/else) so a
// read that merely MENTIONS the word ("grep install /var/log/dpkg.log", "getent passwd", "cat /etc/passwd") still
// runs direct. A "segment" is the text up to the next ; & | or newline.
const SHELL_CMD_AT = String.raw`(?:^|[;&|(\n]|\$\()\s*(?:(?:then|do|else)\s+)?(?:(?:sudo|xargs|env|nohup|command)\s+(?:-\S+\s+)*)*`;
const SHELL_SYS_PATH = String.raw`['"]?(?:\/(?:etc|boot|usr|var|bin|sbin|lib|lib32|lib64|root|opt)(?:\/|\b)|[^\s;&|'"]*\.ssh\/)`;
const SHELL_SEG = String.raw`[^;&|\n]*`;
const SYSTEM_WRITE_SHELL = [
  // tee (any arg) or chmod/chown/chgrp/chattr/truncate/dd (any arg) naming a system path
  new RegExp(`${SHELL_CMD_AT}(?:tee|chmod|chown|chgrp|chattr|truncate|dd)\\b${SHELL_SEG}[\\s=]${SHELL_SYS_PATH}`, 'i'),
  // sed in-place edit of a system path
  new RegExp(`${SHELL_CMD_AT}sed\\b(?=${SHELL_SEG}\\s(?:-[a-zA-Z]*i|--in-place))${SHELL_SEG}\\s${SHELL_SYS_PATH}`, 'i'),
  // mv touching a system path at all (it removes the source)
  new RegExp(`${SHELL_CMD_AT}mv\\b${SHELL_SEG}\\s${SHELL_SYS_PATH}`, 'i'),
  // cp / install / ln whose DESTINATION (last argument) is a system path; reading FROM /etc to /tmp is fine
  new RegExp(`${SHELL_CMD_AT}(?:cp|install|ln|rsync)\\b${SHELL_SEG}\\s${SHELL_SYS_PATH}[^\\s;&|]*\\s*(?:$|[;&|\\n])`, 'i'),
  // service state changes. Unit-file edits and manager reloads always ask. A plain restart/reload of an ordinary
  // service stays direct (APPROVAL-SPAM e752727e2 pins "systemctl restart nginx" as a no-card ask); restarting the
  // ssh daemon or the network stack can lock the operator out of the host, so those ask.
  /\bsystemctl\s+(?:-\S+\s+)*(?:edit|daemon-reload|daemon-reexec)\b/i,
  /\bsystemctl\s+(?:-\S+\s+)*(?:(?:try-|reload-or-)?restart|reload)\s+(?:-\S+\s+)*(?:sshd?|networking|network|NetworkManager|systemd-networkd|systemd-resolved|firewalld|ufw)(?:\.service)?\b/i,
  /\bservice\s+(?:sshd?|networking|network|NetworkManager|firewalld|ufw)\s+(?:restart|reload|stop|force-reload)\b/i,
  // package managers that change state
  new RegExp(`${SHELL_CMD_AT}(?:apt|apt-get|aptitude|dnf|yum|zypper|apk|pip3?|python3?\\s+-m\\s+pip|npm|pnpm|yarn|snap|gem|dpkg)\\s+(?:-\\S+\\s+)*(?:install|i|add|remove|rm|del|uninstall|un|purge|autoremove|upgrade|dist-upgrade|full-upgrade|erase)\\b`, 'i'),
  // pipe-to-shell and fetched-script execution
  /\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:env\s+)?(?:ba|z|da|k)?sh\b/i,
  /\b(?:ba|z|da|k)?sh\s+-c\s+["']?\$\(\s*(?:curl|wget)\b/i,
  /<\(\s*(?:curl|wget)\b/i,
  // crontab install (a file, stdin or -e); only -l is a read
  new RegExp(`${SHELL_CMD_AT}crontab\\b(?!${SHELL_SEG}\\s-l\\b)`, 'i'),
  // account and sudoers changes
  new RegExp(`${SHELL_CMD_AT}(?:visudo|passwd|chpasswd|useradd|usermod|adduser|groupadd|groupmod|gpasswd)(?:\\s|$)`, 'i'),
];
function isDestructiveShell(cmd) {
  return DESTRUCTIVE_SHELL.test(cmd) || SYSTEM_WRITE_SHELL.some((re) => re.test(cmd));
}
const READ_ONLY_SQL = /^\s*(select|show|explain|describe|desc|with)\b/i;
const WRITE_SQL = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|replace|merge|attach|detach|vacuum|pragma)\b/i;

function isDestructiveForDirectRequest(toolName, input = {}) {
  if (toolName === 'ssh_exec' || toolName === 'remote_ssh') {
    const cmd = String(input.command || '');
    return !cmd.trim() || isDestructiveShell(cmd);
  }
  if (toolName === 'db_query') {
    const q = String(input.query || input.sql || '');
    return !(READ_ONLY_SQL.test(q) && !WRITE_SQL.test(q));
  }
  if (toolName === 'proxmox_vm_action') {
    const action = String(input.action || '').toLowerCase();
    return !action || DESTRUCTIVE_ACTIONS.has(action);
  }
  return false;
}

/**
 * QUOXON-ASK J2 (quox#852), owner policy: a quox CLI write the human asked for directly runs
 * at once, as them, witnessed, with no card. All must hold: a verified human is driving this
 * conversation (untainted) and the call is theirs; it comes from the agent they are talking
 * to (not a delegated specialist: API paths carry _delegationDepth, the CLI path differs by
 * agent); their own message asks for THIS change (lib/quoxCli/directIntent.js); the input
 * validates (never-class leaves are refused before the gate). Otherwise: the card.
 */
// TRUST-LAYER (owner card 01M9REHRTSS7DBTAJXAW7MH8J4, 2026-12-13): chat routes governance policy and template-pack writes
// to quox_cli_write. A policy or pack changes what every agent in the org may do, and the native tools these asks used
// never applied one without a person (propose-only creates, 4-eyes staged changes, pack enable human-only), so a direct
// ask never releases these leaves: each one keeps its approval card for a verified human.
// PRAXIS-GAPFILL (VULCAN 2026-12-13 on a2dbf205d): suspending or reactivating a member and revoking or resending an
// invitation change who can get into the org, so a direct ask keeps the card here too (the route steers promise it).
const DIRECT_ASK_KEEPS_CARD = new Set([
  'governance policy create', 'governance policy update', 'governance policy delete', 'governance template enable',
  'users disable', 'users enable', 'invites revoke', 'invites resend',
]);
function quoxCliDirectAuthorizes(input, ctx = {}) {
  const human = directRequestRegistry.isDirectRequest(ctx.conversationId || ctx.session_id, ctx.orgId);
  if (!human || !ctx.userId || String(ctx.userId) !== human.userId) return null;
  if (Number(ctx._delegationDepth) > 0) return null;
  const agent = String(ctx.agentId || '').trim().toLowerCase();
  if (human.agentId && agent && agent !== human.agentId) return null;
  try {
    const plan = require('./quoxCliTools.js').planCall(input || {});
    if (!plan.ok || plan.cls.class === 'never') return null;
    if (DIRECT_ASK_KEEPS_CARD.has(plan.built.leaf.path.map((p) => String(p).toLowerCase()).join(' '))) return null;
    if (!require('./quoxCli/directIntent.js').askMatchesLeaf(human.message, plan.built, plan.argv)) return null;
    if (!cliAskUnnegated(human.message, plan.built, plan.argv)) return null;
  } catch { return null; }
  return human;
}

// SITE-CLI ruling (c): a DELEGATED specialist carries the human's direct request only for the tool
// whose action the ask names. A DIRECT_REQUEST_OK tool not in this map does not carry over.
// A note-write ask, judged per SENTENCE (split at . ! ? ; before a space or the end): <verb> then a NOTE object
// (a/an/my/the/this/that/new [up to 2 plain words] note(s)), with no negator anywhere earlier in that sentence. A
// pronoun object (it / its / them) counts only when the SAME sentence names a note that way ("Create a note titled
// X, then tag it"). A bare quote binds to nothing, so it never counts. HYPERION review 2026-10-17.
const RETRACT_PHRASE = /\b(?:actually,?\s+no|no,?\s+wait|wait,?\s+no|never\s?mind|cancel\s+that|scratch\s+that|forget\s+(?:it|that)|on\s+second\s+thoughts?|ignore\s+that|undo\s+that|(?:don'?t|do\s+not)\s+do\s+(?:it|that|this)|nah|belay\s+that|scrap\s+(?:it|that)|hold\s+off|not\s+now)\b/i;
const RETRACT_CLAUSE = /(?:^|[.!?;,]|\s[-\u2013\u2014])\s*(?:no|don'?t|do\s+not|never|cancel|stop)\b(?!\s+(?:the|my|a|an|this|that)\s+\w)/i;
// VULCAN 2026-11-11 (2): negation and retraction are judged on BOTH views of the ask (lib/quoxCli/directIntent.js
// askViews): the stripped text and the copy where zero-width characters are spaces ("do\u200Bnot" reads "do not").
// A negator or retraction in either keeps the card. Offsets are into view.text.
function negatedIn(view, from, to, neg) {
  return neg.test(view.text.slice(from, to)) || neg.test(view.spaced.slice(view.toSpaced(from), view.toSpaced(to)));
}
function retractedFrom(view, end) {
  return [view.text.slice(end), view.spaced.slice(view.toSpaced(end))].some((r) => {
    const rest = r.replace(/"[^"]*"/g, ' ');
    return RETRACT_PHRASE.test(rest) || RETRACT_CLAUSE.test(rest);
  });
}
const NOTE_OBJECT = '(?:a|an|my|the|this|that|new|another)\\s+(?:[a-z0-9]+\\s+){0,2}notes?\\b';
function noteWriteAsk(verbs) {
  // HYPERION follow-up: "change the text of my note X" names the note through "the text/contents/body/title of".
  const named = new RegExp(`\\b(?:${verbs})\\b\\s+(?:(?:the\\s+)?(?:text|contents?|body|title)\\s+of\\s+)?${NOTE_OBJECT}`, 'gi');
  const pronoun = new RegExp(`\\b(?:${verbs})\\b\\s+(?:it|its|them)\\b`, 'gi');
  const namesANote = new RegExp(`\\b${NOTE_OBJECT}`, 'i');
  const NEG = /\b(?:don'?t|do\s+not|never|no|not|stop|avoid|without)\b/i;
  const unnegated = (sent, re) => { for (const m of sent.matchAll(re)) if (!NEG.test(sent.slice(0, m.index))) return true; return false; };
  // HYPERION follow-up: a sentence ending in "?" is a question, never a request ("Make a note? No."), unless it is the
  // polite form of a request ("Could you create a note titled X?").
  const POLITE_ASK = /^\s*(?:(?:please|pls|hey|hi|quox)[,\s]+)*(?:can|could|would|will)\s+you\b|^\s*please\b/i;
  const sentences = (t) => {
    const p = t.split(/([.!?;])(?=\s|$)/); const out = []; let off = 0;
    for (let i = 0; i < p.length; i += 2) { out.push({ s: p[i], at: off, q: p[i + 1] === '?' && !POLITE_ASK.test(p[i]) }); off += p[i].length + (p[i + 1] || '').length; }
    return out;
  };
  // the END offset (in the whole ask) of the last unnegated match in one sentence, or -1
  const lastEnd = (view, sent, at, re) => { let e = -1; for (const m of sent.matchAll(re)) if (!negatedIn(view, at, at + m.index, NEG)) e = m.index + m[0].length; return e; };
  // SITE-CLI 2026-10-17: a retraction AFTER the authorizing verb (same sentence or later) means no authorization.
  // Quoted text is the note's own words, never a retraction; a bare negator retracts only when it opens a clause.
  return { test: (ask) => {
    const view = require('./quoxCli/directIntent.js').askViews(ask);
    const t = view.text; let end = -1;
    for (const { s: sent, at, q } of sentences(t)) {
      if (q) continue;
      let e = lastEnd(view, sent, at, named);
      if (namesANote.test(sent)) e = Math.max(e, lastEnd(view, sent, at, pronoun));
      if (e >= 0) end = at + e;
    }
    return end >= 0 && !retractedFrom(view, end);
  } };
}
const DELEGATED_TOOL_ASK = {
  // 2026-10-17 (proof notes/note-*): the note write the human's own words name. Delete is deliberately absent
  // (not in DIRECT_REQUEST_OK_TOOLS either), so a delete always asks. HYPERION review: the verb must take a NOTE as
  // its object (a/my/the/this note), and a negated ask ("do not create a note") never authorizes.
  notesq_create: noteWriteAsk('create|make|add|write|save|start'),
  notesq_update: noteWriteAsk('update|edit|change|append(?:\\s+to)?|rewrite|amend'),
  notesq_tag: noteWriteAsk('tag'),
  notesq_restore: noteWriteAsk('restore|undelete|recover|bring\\s+back'),
};

// WAZ (VULCAN ruling 2026-11-16): the act a person's own words must ask for before their direct ask rides a
// delegation hop to a specialist they did not name (delegatedDirectAskAuthorizes). Judged per sentence like
// noteWriteAsk: an unnegated silence / mute / snooze used as a VERB (not "the current silence"), never in a plain
// question (the polite "could you ..." form excepted), and no retraction after it.
function alertSilenceAsk() {
  const verb = /(?<!\b(?:the|a|an|this|that|any|my|current|active|existing|those|these|its|their)\s+)\b(?:silence|mute|snooze)\b(?!s\b)/gi;
  const NEG = /\b(?:don'?t|do\s+not|never|no|not|stop|avoid|without)\b/i;
  const POLITE_ASK = /^\s*(?:(?:please|pls|hey|hi|quox)[,\s]+)*(?:can|could|would|will)\s+you\b|^\s*please\b/i;
  return { test: (ask) => {
    const view = require('./quoxCli/directIntent.js').askViews(ask);
    const p = view.text.split(/([.!?;])(?=\s|$)/); let off = 0; let end = -1;
    for (let i = 0; i < p.length; i += 2) {
      const sent = p[i]; const at = off; const q = p[i + 1] === '?' && !POLITE_ASK.test(sent);
      off += sent.length + (p[i + 1] || '').length;
      if (q) continue;
      for (const m of sent.matchAll(verb)) if (!negatedIn(view, at, at + m.index, NEG)) end = at + m.index + m[0].length;
    }
    return end >= 0 && !retractedFrom(view, end);
  } };
}
// Kept apart from DELEGATED_TOOL_ASK on purpose: these tools ride a hop ONLY through delegatedDirectAskAuthorizes
// (every VULCAN condition), never through the ask-names-the-specialist path.
const DELEGATION_HOP_TOOL_ASK = {
  alerts_manage: alertSilenceAsk(),
  alerts_silence: alertSilenceAsk(),
};

/**
 * VULCAN gap (iv), 2026-11-16: the matcher values a silence would apply, or null when it is not a plain, named,
 * exact silence (no matcher, an empty value, isRegex, or a regex/glob metacharacter). alerts_manage takes one
 * alert_name (alertname=<it>); alerts_silence takes matchers as { label: value } (or a list of { name, value, isRegex }).
 */
const SILENCE_WILDCARD = /[*?[\]{}()|^$\\+~]|\.\*|\.\+/;
function silenceMatcherValues(toolName, input = {}) {
  let pairs = [];
  if (toolName === 'alerts_manage') pairs = [{ value: input.alert_name, isRegex: false }];
  else if (toolName === 'alerts_silence') {
    const m = input.matchers;
    if (Array.isArray(m)) pairs = m.map((x) => (x && typeof x === 'object' ? { value: x.value, isRegex: x.isRegex === true || x.isEqual === false } : { value: null }));
    else if (m && typeof m === 'object') pairs = Object.values(m).map((v) => ({ value: v, isRegex: false }));
  } else return null;
  if (!pairs.length) return null;
  const out = [];
  for (const { value, isRegex } of pairs) {
    if (isRegex || (typeof value !== 'string' && typeof value !== 'number')) return null;
    const v = String(value).trim();
    if (!v || SILENCE_WILDCARD.test(v)) return null;
    out.push(v);
  }
  return out;
}
/** Is every value named in the ask as a whole token (case-insensitive)? */
function askNamesEveryValue(ask, values) {
  if (!ask || typeof ask !== 'string' || !Array.isArray(values) || !values.length) return false;
  return values.every((v) => new RegExp(`(?<![A-Za-z0-9_])${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'i').test(ask));
}

/** Does the specialist hold this tool in its own grant (the static pool, entity tools included)? Fail closed. */
function specialistHoldsTool(agentId, toolName) {
  try {
    const at = require('./agentTools.js');
    const key = typeof at.canonicalAgentId === 'function' ? at.canonicalAgentId(agentId) : agentId;
    const pool = at.AGENT_TOOLS && at.AGENT_TOOLS[key];
    return Array.isArray(pool) && pool.includes(toolName);
  } catch { return false; }
}

/**
 * WAZ (VULCAN ruling 2026-11-16, proven live 20:44Z: "Mute the alert named X" to default chat went quox -> metrics and
 * carded). A person's direct ask rides ONE delegation hop to a specialist their words did not name, only when ALL hold:
 *  1. the server-minted invocation (ctx.delegationInvocation, never a body) is depth 1, for this org, this specialist
 *     and this person (initiating_user_id === ctx.userId === the registry entry's user);
 *  2. the parent's (quox's) registry entry, found by the invocation's recorded conversation keys, is untainted and
 *     belongs to the agent that minted the hop;
 *  3. the specialist's own entry is untainted: the same entry when it shares the parent's key, else its own (an
 *     aliased entry); a specialist key with no entry cannot show its taint, so it holds;
 *  4. the call is the invocation's recorded expect_tool, is in DIRECT_REQUEST_OK_TOOLS, is inside authorized_scope when
 *     that is a Set, and is in the specialist's own grant;
 *  5. the person's own words ask for this act (DELEGATION_HOP_TOOL_ASK). The tool's own bounds (destructive input, the
 *     silence duration parser and cap) still apply after this;
 *  6. every matcher value of the silence is named in the person's own words (whole token, any case); no matcher, an
 *     empty value, a regex or a wildcard holds (VULCAN gap iv).
 * Returns { human, hop } or null (null keeps the card).
 */
function delegatedDirectAskAuthorizes(toolName, input, ctx = {}) {
  const inv = ctx.delegationInvocation;
  if (!inv || typeof inv !== 'object') return null;
  if (Number(inv.depth) !== 1 || Number(ctx._delegationDepth) > 1) return null;
  if (!Array.isArray(inv.ancestor_chain) || inv.ancestor_chain.length !== 2) return null;
  if (Number(inv.expires_at) && Date.now() > Number(inv.expires_at)) return null;
  const agent = String(ctx.agentId || '').trim().toLowerCase();
  if (!agent || agent !== String(inv.child_agent || '').toLowerCase()) return null;
  if (!ctx.orgId || String(inv.org_id || '') !== String(ctx.orgId)) return null;
  const uid = inv.initiating_user_id ? String(inv.initiating_user_id) : '';
  if (!uid || !ctx.userId || String(ctx.userId) !== uid) return null;
  if (!inv.expect_tool || inv.expect_tool !== toolName) return null;
  if (!DIRECT_REQUEST_OK_TOOLS.has(toolName)) return null;
  const verb = DELEGATION_HOP_TOOL_ASK[toolName];
  if (!verb) return null;
  if (inv.authorized_scope instanceof Set && !inv.authorized_scope.has(toolName)) return null;
  if (!specialistHoldsTool(agent, toolName)) return null;
  // 2: every parent key that has an entry must be untainted; at least one must exist.
  const parentKeys = Array.isArray(inv.conversation_keys) ? inv.conversation_keys.filter(Boolean).map(String) : [];
  let parent = null;
  for (const k of parentKeys) {
    if (!directRequestRegistry.driverFor(k, ctx.orgId)) continue;
    const e = directRequestRegistry.isDirectRequest(k, ctx.orgId);
    if (!e) return null;
    if (!parent) parent = e;
  }
  if (!parent || parent.userId !== uid) return null;
  if ((parent.agentId || 'quox') !== String(inv.parent_agent || '').toLowerCase()) return null;
  // 3: the specialist's own turn.
  const childKey = String(ctx.conversationId || ctx.session_id || '');
  if (!childKey) return null;
  if (!parentKeys.includes(childKey)) {
    const child = directRequestRegistry.isDirectRequest(childKey, ctx.orgId);
    if (!child || child.userId !== uid) return null;
    if (child.delegatedTo && child.delegatedTo !== agent) return null;
  }
  if (!verb.test(parent.ask || '')) return null;
  // 6 (VULCAN gap iv): every matcher value of the silence is named in the person's own words; wildcards never ride.
  if (!askNamesEveryValue(parent.ask, silenceMatcherValues(toolName, input))) return null;
  return { human: parent, hop: { parent_agent: String(inv.parent_agent || ''), child_agent: agent, invocation_id: inv.invocation_id || null, turn_id: inv.turn_id || null, expect_tool_source: inv.expect_tool_source || null } };
}

/** Witness a direct-ask authorization: the via-delegation hop gets its own intent naming both agents. */
function witnessDirectRequest(toolName, ctx, human) {
  if (typeof ctx.emitEnvelope !== 'function') return;
  try {
    if (human.viaDelegation) {
      const h = human.viaDelegation;
      ctx.emitEnvelope({ intent: 'quox.approval.direct_ask_via_delegation', payload: { tool: toolName, parent_agent: h.parent_agent, child_agent: h.child_agent, invocation_id: h.invocation_id, turn_id: h.turn_id, expect_tool_source: h.expect_tool_source || null, human: human.userId, conversation: ctx.conversationId || ctx.session_id || null } });
    } else {
      ctx.emitEnvelope({ intent: 'quox.approval.direct_request', payload: { tool: toolName, agent: ctx.agentId || null, human: human.userId, conversation: ctx.conversationId || ctx.session_id || null } });
    }
  } catch { /* evidence never blocks */ }
}

function directRequestAuthorizes(toolName, input, ctx = {}) {
  if (toolName === 'quox_cli_write') return quoxCliDirectAuthorizes(input, ctx);
  if (!DIRECT_REQUEST_OK_TOOLS.has(toolName)) return null;
  let human = directRequestRegistry.isDirectRequest(ctx.conversationId || ctx.session_id, ctx.orgId);
  if (!human) return null;
  // Only the human's OWN turn rides their say-so: /api/v1/tools/execute takes a
  // body-supplied session_id, so another member or an agent that learned the
  // conversation id must not inherit it.
  if (!ctx.userId || String(ctx.userId) !== human.userId) return null;
  // SITE-CLI ruling: a DELEGATED specialist (nested hop, or an agent other than the one the human is
  // talking to), whether it shares the parent's entry or was aliased, rides the direct request only when
  // the human's own words name it AND the tool is one the ask names. The entry is already untainted here.
  // The human's own agent is unchanged. Depth is set on the API dispatchers' tool ctx; the CLI
  // tools/execute ctx carries no depth, so the agent mismatch is what catches it there.
  const agent = String(ctx.agentId || '').trim().toLowerCase();
  // A human turn with no agent recorded (selected_agent null) talked to the default, quox: fail closed,
  // so a CLI specialist (no depth on that ctx) is never mistaken for the human's own agent.
  const humanAgent = human.agentId || 'quox';
  const delegated = Number(ctx._delegationDepth) > 0 || !!(agent && agent !== humanAgent);
  if (delegated) {
    const namedRides = (() => {
      const verb = DELEGATED_TOOL_ASK[toolName];
      if (!verb || !agent || !verb.test(human.ask || '')) return false;
      if (human.delegatedTo && agent !== human.delegatedTo) return false;
      let names = [agent];
      try { const a = require('./entityAssistantLoader').getAssistant(agent); names = [agent, a?.identity?.name, a?.identity?.shortName]; } catch { /* id alone */ }
      return directRequestRegistry.askNamesAgent(human.ask, directRequestRegistry.specialistNames(agent, names));
    })();
    if (!namedRides) {
      // WAZ: the one other way a delegated hop rides: every VULCAN condition on the server-minted invocation.
      const via = delegatedDirectAskAuthorizes(toolName, input, ctx);
      if (!via) return null;
      human = { ...via.human, viaDelegation: via.hop };
    }
  }
  if (isDestructiveForDirectRequest(toolName, input)) return null;
  return human;
}

/**
 * Proof case actions/action-delete (2026-10-19), owner rule feedback-direct-user-action-is-authorization-2026-10-02:
 * the human's direct, explicit ask for a NATIVE destructive tool is the authorization, so the quox#1290 destructive
 * default gate (referenceMonitor) does not raise a card for it. Same floor as quox_cli_write (quoxCliDirectAuthorizes)
 * and the same act check (lib/quoxCli/directIntent.js askMatchesLeaf), with the tool's removal verb + thing as the leaf:
 *  - a verified human is driving this conversation, untainted, and this call is THEIR turn (same userId);
 *  - not a system/agent actor, not a delegated hop (depth or another agent), not an aliased specialist entry;
 *  - one sentence of their ask, not a question (polite "could you ..." excepted), names the thing (action_delete:
 *    "action", delete_workflow: "workflow") AND carries an unnegated removal word, with no retraction after it.
 * Returns { userId, orgId, agentId, ask } or null (null keeps the card). Connector tools never reach this: only the
 * native path injects it.
 */
const DESTRUCTIVE_NOUN_ALIASES = { notesq: ['note'], brain: ['memory'], repo: ['repository'] };
const DESTRUCTIVE_NEG = /\b(?:don'?t|do\s+not|never|no|not|stop|avoid|without)\b/i;
const DESTRUCTIVE_POLITE_ASK = /^\s*(?:(?:please|pls|hey|hi|quox)[,\s]+)*(?:can|could|would|will)\s+you\b|^\s*please\b/i;
function destructiveLeaf(toolName, input) {
  const { DESTRUCTIVE_VERBS } = require('./referenceMonitor.js');
  const verbs = new Set(DESTRUCTIVE_VERBS.split('|'));
  const parts = String(toolName || '').toLowerCase().split('_').filter(Boolean);
  const i = parts.findIndex((p) => verbs.has(p));
  if (i >= 0) return { verb: parts[i], noun: parts[i + 1] || parts[i - 1] || null };
  const m = input && typeof input.action === 'string' ? input.action.toLowerCase().match(/^\s*([a-z]+)/) : null;
  if (!m || !verbs.has(m[1])) return null;
  const rest = parts.filter((p) => !['manage', 'action', 'tool', 'tools'].includes(p));
  return { verb: m[1], noun: rest[rest.length - 1] || null };
}
function destructiveAskNames(ask, leaf) {
  const { askMatchesLeaf, ACTION_WORDS, askViews } = require('./quoxCli/directIntent.js');
  const nouns = [leaf.noun, ...(DESTRUCTIVE_NOUN_ALIASES[leaf.noun] || [])];
  const verbWords = [leaf.verb, ...(ACTION_WORDS[leaf.verb] || [])].filter((w) => /^[a-z]+$/.test(w));
  const verbRe = new RegExp(`\\b(?:${verbWords.map((w) => w.replace(/e$/, '')).join('|')})\\w*`, 'gi');
  const view = askViews(ask);
  const text = view.text;
  const parts = text.split(/([.!?;])(?=\s|$)/);
  let end = -1; let off = 0;
  for (let k = 0; k < parts.length; k += 2) {
    const sent = parts[k]; const at = off;
    off += sent.length + (parts[k + 1] || '').length;
    if (parts[k + 1] === '?' && !DESTRUCTIVE_POLITE_ASK.test(sent)) continue; // a question is never the ask
    if (!nouns.some((n) => askMatchesLeaf(sent, { leaf: { path: [n, leaf.verb] } }, []))) continue; // thing + verb, same sentence
    for (const m of sent.matchAll(verbRe)) {
      if (!negatedIn(view, at, at + m.index, DESTRUCTIVE_NEG)) end = Math.max(end, at + m.index + m[0].length);
    }
  }
  if (end < 0) return false;
  return !retractedFrom(view, end);
}
// VULCAN 2026-11-11: askMatchesLeaf only checks that the thing and an action word appear, so "Don't delete the
// nightly workflow" authorized workflow delete with no card. The same per-sentence rule as destructiveAskNames:
// one sentence names the leaf (askMatchesLeaf on that sentence) and carries an action word with no negator earlier
// in that sentence, and nothing after the last such word retracts it.
function cliAskUnnegated(message, built, argv) {
  const { askMatchesLeaf, leafVerbWords, askViews } = require('./quoxCli/directIntent.js');
  const verbWords = leafVerbWords(built, argv).filter((w) => /^[a-z]+(?: [a-z]+)*$/.test(w));
  if (!verbWords.length) return false;
  const verbRe = new RegExp(`\\b(?:${verbWords.map((w) => w.replace(/e$/, '').replace(/ /g, '\\s+')).join('|')})\\w*`, 'gi');
  const view = askViews(message);
  const text = view.text;
  const parts = text.split(/([.!?;])(?=\s|$)/);
  let end = -1; let off = 0;
  for (let k = 0; k < parts.length; k += 2) {
    const sent = parts[k]; const at = off;
    off += sent.length + (parts[k + 1] || '').length;
    if (!askMatchesLeaf(sent, built, argv)) continue;
    for (const m of sent.matchAll(verbRe)) {
      if (!negatedIn(view, at, at + m.index, DESTRUCTIVE_NEG)) end = Math.max(end, at + m.index + m[0].length);
    }
  }
  if (end < 0) return false;
  return !retractedFrom(view, end);
}
/**
 * THE direct-human floor (one predicate, shared): is THIS call the verified human's own turn, with the agent
 * they are talking to, and nothing in between? destructiveDirectAuthorizes, settingsDirectAuthorizes and the
 * email_read InboxQ mailbox fallback (agentTools.js, VULCAN FND_01M6Q5V0Q5C0DYB6EMK8ZAMPPR) all consume it, so
 * a hardening here reaches every caller. `human` is directRequestRegistry.isDirectRequest(...) for the ctx's
 * conversation (untainted, unexpired). Refuses: no/other/system user; a non-human actorType; a delegated hop
 * (depth, or an aliased specialist entry: delegatedTo); an agent other than the one the human is talking to
 * (a turn with no agent recorded talked to quox). With requireAuthenticatedTurn, the ctx must also PROVE the
 * caller holds the human's turn: a per-turn credential (turnId, signed claim on tools/execute) or the user's
 * own access JWT whose subject is ctx.userId. A service-key caller (body-supplied session/user/org on
 * /api/v1/tools/execute) has neither. Returns { agent, humanAgent } or null.
 */
function directHumanFloor(ctx = {}, human, { requireAuthenticatedTurn = false } = {}) {
  if (!human) return null;
  if (!ctx.userId || String(ctx.userId) !== human.userId || String(ctx.userId).toLowerCase() === 'system') return null;
  if (ctx.actorType && !['user', 'human'].includes(String(ctx.actorType).toLowerCase())) return null;
  if (Number(ctx._delegationDepth) > 0 || human.delegatedTo) return null;
  const agent = String(ctx.agentId || '').trim().toLowerCase();
  const humanAgent = human.agentId || 'quox';
  if (agent && agent !== humanAgent) return null;
  if (requireAuthenticatedTurn && !ctxProvesHumanTurn(ctx)) return null;
  return { agent, humanAgent };
}
function ctxProvesHumanTurn(ctx = {}) {
  if (ctx.turnId) return true;
  if (!ctx.token || typeof ctx.token !== 'string') return false;
  try {
    const r = require('../utils/wsAuth.js').verifyToken(ctx.token);
    return !!(r && r.valid && r.payload && r.payload.sub && String(r.payload.sub) === String(ctx.userId));
  } catch { return false; }
}
/**
 * Owner card 01M94P0V2SGEX58PC5RDFW8FEK (answered a, 2026-12-06), VULCAN design 2026-12-06 03:22Z. JOURNEYS
 * mail/mail-watch-delete: "Delete the Stonebridge quotes <run> alert" asked in MAIN chat reaches inbox_watch_delete on
 * the quox -> inboxq hop, and a delegated hop never rides the direct-ask release, so the person's own removal of their
 * own alert was carded. On ONE such hop it runs with no card only when ALL hold (null keeps the card):
 *  1. the server-minted invocation (ctx.delegationInvocation, never a body) is depth 1, unexpired, for this org, the
 *     child inboxq, and this person (initiating_user_id === ctx.userId);
 *  2. the parent's registry entry (by the invocation's conversation keys) is untainted, this person's, and quox's, and
 *     the child's own entry, when it has one, is untainted and this person's;
 *  3. the person's RAW turn text from the registry (never tool input or the model's restatement) has one sentence,
 *     not a question, with an unnegated removal verb and "alert" or "watch", not retracted after;
 *  4. that text names the target watch's label as a whole phrase (any case);
 *  5. the watch exists, was created by this person, and sits on no mailbox or on one this person owns;
 *  6. exactly ONE watch in the org carries that label (0 or 2+ holds, never a first match);
 *  7. the release is witnessed with the watch id, label, owner and source turn.
 * inbox_watch_delete ONLY: no other tool takes this path.
 */
// (d) the registry entries (org | conversation key | recorded-at) that already released one direct watch delete.
const _watchDeleteConsumed = new Map();
function delegatedWatchDeleteAuthorizes(input, ctx = {}) {
  const inv = ctx.delegationInvocation;
  if (!inv || typeof inv !== 'object') return null;
  // LIVE 2026-12-07: the CLI tool route (POST /api/v1/tools/execute) carries the server-minted invocation but never sets
  // _delegationDepth, so an absent field falls back to the invocation's own depth; a present one must still be exactly 1.
  const hopDepth = ctx._delegationDepth == null ? Number(inv.depth) : Number(ctx._delegationDepth);
  if (Number(inv.depth) !== 1 || hopDepth !== 1) return null;
  if (!Array.isArray(inv.ancestor_chain) || inv.ancestor_chain.length !== 2) return null;
  if (Number(inv.expires_at) && Date.now() > Number(inv.expires_at)) return null;
  const agent = String(ctx.agentId || '').trim().toLowerCase();
  if (agent !== 'inboxq' || String(inv.child_agent || '').toLowerCase() !== 'inboxq') return null;
  if (String(inv.parent_agent || '').toLowerCase() !== 'quox') return null;
  if (!ctx.orgId || String(inv.org_id || '') !== String(ctx.orgId)) return null;
  const uid = inv.initiating_user_id ? String(inv.initiating_user_id) : '';
  if (!uid || !ctx.userId || String(ctx.userId) !== uid) return null;
  const parentKeys = Array.isArray(inv.conversation_keys) ? inv.conversation_keys.filter(Boolean).map(String) : [];
  let parent = null; let parentKey = null;
  for (const k of parentKeys) {
    if (!directRequestRegistry.driverFor(k, ctx.orgId)) continue;
    const e = directRequestRegistry.isDirectRequest(k, ctx.orgId);
    if (!e) return null;
    if (!parent) { parent = e; parentKey = k; }
  }
  if (!parent || parent.userId !== uid || (parent.agentId || 'quox') !== 'quox' || !parent.ask) return null;
  // (d) one direct delete per ask: the registry entry (conversation key + the time the person's turn was recorded).
  const consumeKey = `${ctx.orgId}|${parentKey}|${parent.at || ''}`;
  if (!parent.at || _watchDeleteConsumed.has(consumeKey)) return null;
  const childKey = String(ctx.conversationId || ctx.session_id || '');
  if (!childKey) return null;
  if (!parentKeys.includes(childKey) && directRequestRegistry.driverFor(childKey, ctx.orgId)) {
    const child = directRequestRegistry.isDirectRequest(childKey, ctx.orgId);
    if (!child || child.userId !== uid) return null;
  }
  const watchId = input && typeof input.watchId === 'string' ? input.watchId : '';
  if (!watchId) return null;
  let watch; let all; let account = null;
  try {
    const store = require('./inboxq/store.js');
    watch = store.getWatch(ctx.orgId, watchId);
    if (!watch || String(watch.createdBy || '') !== uid) return null;
    if (watch.accountId) {
      account = store.getAccount(ctx.orgId, watch.accountId);
      if (!account || String(account.ownerUserId || '') !== uid) return null;
    }
    all = store.listWatches(ctx.orgId);
  } catch { return null; }
  // (a) VULCAN: a blank or very short label could match almost any ask.
  const label = String(watch.label || '').trim();
  if (label.length < 3) return null;
  const want = label.toLowerCase();
  const sameLabel = all.filter((w) => String(w.label || '').trim().toLowerCase() === want);
  if (sameLabel.length !== 1 || sameLabel[0].id !== watch.id) return null;
  // (b) VULCAN: the label sits right beside "alert"/"watch" in a sentence that itself asks for the removal
  // (unnegated, not a question, not retracted), never just anywhere in the ask.
  // VULCAN round 2: bind per CLAUSE, not per sentence, so "keep the X alert but delete the Y alert", "delete Y, not X"
  // and "delete Y and leave X alone" never release X: every clause that names a watch beside the noun must itself ask
  // for the removal. "Delete the Y alert and the X alert" then holds X (a card), the safe side.
  const nouns = ['alert', 'watch'];
  let clauses;
  try {
    if (!nouns.some((noun) => destructiveAskNames(parent.ask, { verb: 'delete', noun }))) return null;
    clauses = String(parent.ask).split(/(?<=[.!?;,])\s+|\s+(?=\b(?:but|and|or|not|except|keep|leave|then|while|whereas)\b)/i).filter(Boolean);
  } catch { return null; }
  const isRemoval = (clause) => { try { return nouns.some((noun) => destructiveAskNames(clause, { verb: 'delete', noun })); } catch { return false; } };
  const besideNoun = (lab) => {
    const e = lab.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const re = new RegExp(`(?<![A-Za-z0-9_])${e}(?:\\s+(?:mail|e-?mail|inbox))?\\s+(?:alert|watch)\\b|\\b(?:alert|watch)\\s+(?:called|named|labell?ed|titled|for)\\s+["'\u2018\u201c]?${e}(?![A-Za-z0-9_])`, 'i');
    const hits = clauses.filter((c) => re.test(c));
    return hits.length > 0 && hits.every(isRemoval);
  };
  if (!besideNoun(label)) return null;
  // (c) VULCAN: when another of the person's watches is also named that way and is longer or contains this label,
  // the person most likely meant that one: the longest match wins, anything else keeps the card.
  for (const w of all) {
    if (w.id === watch.id || String(w.createdBy || '') !== uid) continue;
    const other = String(w.label || '').trim();
    if (other.length < 3 || !besideNoun(other)) continue;
    if (other.length >= label.length || other.toLowerCase().includes(want)) return null;
  }
  if (typeof ctx.emitEnvelope === 'function') {
    try {
      ctx.emitEnvelope({ intent: 'quox.approval.direct_ask_via_delegation', payload: {
        tool: 'inbox_watch_delete', parent_agent: 'quox', child_agent: 'inboxq', invocation_id: inv.invocation_id || null,
        turn_id: inv.turn_id || null, human: uid, conversation: childKey, watch_id: watch.id, watch_label: watch.label,
        watch_owner: uid, watch_account_id: watch.accountId || null } });
    } catch { /* evidence never blocks */ }
  }
  _watchDeleteConsumed.set(consumeKey, Date.now());
  if (_watchDeleteConsumed.size > 500) {
    const cutoff = Date.now() - (directRequestRegistry.TTL_MS || 30 * 60 * 1000);
    for (const [k, t] of _watchDeleteConsumed) if (t < cutoff) _watchDeleteConsumed.delete(k);
  }
  return { userId: uid, orgId: ctx.orgId, agentId: agent, ask: parent.ask };
}

function destructiveDirectAuthorizes(toolName, input, ctx = {}) {
  if (toolName === 'inbox_watch_delete' && ctx && ctx.delegationInvocation) {
    const viaHop = delegatedWatchDeleteAuthorizes(input, ctx);
    if (viaHop) return viaHop;
  }
  const human = directRequestRegistry.isDirectRequest(ctx.conversationId || ctx.session_id, ctx.orgId);
  if (!human || !human.ask) return null;
  const floor = directHumanFloor(ctx, human);
  if (!floor) return null;
  const { agent, humanAgent } = floor;
  try {
    const leaf = destructiveLeaf(toolName, input);
    if (!leaf || !leaf.noun) return null;
    if (!destructiveAskNames(human.ask, leaf)) return null;
  } catch { return null; }
  return { userId: human.userId, orgId: human.orgId, agentId: agent || humanAgent, ask: human.ask };
}

/**
 * Owner rule (never double-approve): the human's OWN message this turn that directly asks for THIS exact settings
 * change IS the authorization, so no card. Same floor as destructiveDirectAuthorizes (directRequestRegistry: a
 * verified human, untainted, same user, the agent they are talking to, no delegated hop, not a system/agent actor;
 * the ask is the user's message text, never tool output or model text), plus one sentence of the ask that is not a
 * question (polite excepted), carries an unnegated change verb, no retraction after it, and names BOTH the key
 * (or a plain-words alias) AND the value. For RESEARCH_TRUSTED_DOMAINS the value is a whole list, so every token
 * that is not already on the built-in default list must be named. An ask for key A never releases key B, nor
 * value X value Y. Returns { userId, orgId, agentId, ask } or null (null keeps the card).
 */
const SETTINGS_KEY_ALIASES = {
  RESEARCH_TRUSTED_DOMAINS: ['trusted research domains', 'trusted research domain', 'trusted research list', 'research trusted domains', 'trusted domains'],
  RESEARCH_SEARXNG_URL: ['searxng url', 'searxng base url'],
};
const SETTINGS_CHANGE_VERB = /\b(?:set|change|update|add|allow|trust|remove|delete|drop|enable|disable|turn|switch|make|configure|use|put|point)\w*/gi;
const escRe = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function sentenceMentions(sentLower, needle) {
  const n = String(needle).toLowerCase();
  if (!n) return false;
  return new RegExp(`(?:^|[^a-z0-9_.@/-])${escRe(n)}(?=$|[^a-z0-9_@-]|\\.(?:$|\\s))`, 'i').test(sentLower);
}
function settingsDirectAuthorizes(input, ctx = {}) {
  const human = directRequestRegistry.isDirectRequest(ctx.conversationId || ctx.session_id, ctx.orgId);
  if (!human || !human.ask) return null;
  const floor = directHumanFloor(ctx, human);
  if (!floor) return null;
  const { agent, humanAgent } = floor;
  try {
    const key = String(input && input.key == null ? '' : input.key).trim().toUpperCase();
    const value = String(input && input.value == null ? '' : input.value).trim();
    if (!key || !value) return null;
    const names = [key, key.replace(/_/g, ' '), ...(SETTINGS_KEY_ALIASES[key] || [])];
    let needed;
    if (key === 'RESEARCH_TRUSTED_DOMAINS') {
      const defaults = new Set(require('./researchTrustedDefaults.js').DEFAULT_TRUSTED_SETTING.split(','));
      needed = value.toLowerCase().split(/[\s,]+/).filter(Boolean).filter((t) => !defaults.has(t));
      // a list made only of default tokens can narrow but never widen the default, so the ask need only name the key
    } else {
      needed = [value];
    }
    const view = require('./quoxCli/directIntent.js').askViews(human.ask);
    const text = view.text;
    const parts = text.split(/([.!?;])(?=\s|$)/);
    let end = -1; let off = 0;
    for (let k = 0; k < parts.length; k += 2) {
      const sent = parts[k]; const at = off;
      off += sent.length + (parts[k + 1] || '').length;
      if (parts[k + 1] === '?' && !DESTRUCTIVE_POLITE_ASK.test(sent)) continue;
      const lower = sent.toLowerCase();
      if (!names.some((n) => sentenceMentions(lower, n))) continue;
      if (!needed.every((v) => sentenceMentions(lower, v))) continue;
      for (const m of sent.matchAll(SETTINGS_CHANGE_VERB)) {
        if (!negatedIn(view, at, at + m.index, DESTRUCTIVE_NEG)) end = Math.max(end, at + m.index + m[0].length);
      }
    }
    if (end < 0) return null;
    if (retractedFrom(view, end)) return null;
  } catch { return null; }
  return { userId: human.userId, orgId: human.orgId, agentId: agent || humanAgent, ask: human.ask };
}
/** True when this settings_set must file a card: not SAFE and not directly asked for by the human this turn. */
function settingsWriteNeedsCard(toolName, input, ctx = {}) {
  if (!isSensitiveSettingsWrite(toolName, input)) return false;
  return !settingsDirectAuthorizes(input, ctx);
}

// FND_01M8FKHKJWDT29QJSQM7VT7D93 (VULCAN): Browser-Q's Act writes act on a live page (click, type, fill_form incl. its
// submit, select), so every agent call files a card, on every origin (no allowlisted-origin carve-out) and never on a
// direct ask (not in DIRECT_REQUEST_OK_TOOLS). Enforced at the executeTool choke (lib/agentTools.js), where every agent
// tool call passes, like settings_set; the card binds the resolved target (lib/browserApprovalTarget.js). The one
// unheld caller is the person-only CLI Act route: ctx.actPlaneOnBehalfOf is set only by server.js toolsExec from
// lib/browserActPersonRoute.js's Symbol run marker (never from input), with the server-chosen agent browser-q.
const BROWSER_ACT_WRITE_TOOLS = new Set(['browser_click', 'browser_type', 'browser_fill_form', 'browser_select']);
// VULCAN follow-up: browser_replay (saved or inline sequence) and browser_objective_execute (a planned objective) run
// steps that click, type and fill, so they are held the same way, always (a card for every agent run), with the same
// person-run exemption. Their reads (browser_sequence_list, browser_objective_get) stay free.
// Follow-up 2: browser_objective_run (create + plan + start in one call) and browser_download (clicks a download link
// by selector or text) act on the page too.
const BROWSER_ACT_RUN_TOOLS = new Set(['browser_replay', 'browser_objective_execute', 'browser_objective_run', 'browser_download']);
function isActPlanePersonRun(ctx = {}) {
  return !!(ctx && ctx.actPlaneOnBehalfOf && ctx.actPlaneOnBehalfOf.user_id
    && String(ctx.agentId ?? '').trim().toLowerCase() === 'browser-q');
}
/** True when this Browser-Q Act write must file a card: every caller except the verified person on the Act route. */
function browserActWriteNeedsCard(toolName, ctx = {}) {
  return (BROWSER_ACT_WRITE_TOOLS.has(toolName) || BROWSER_ACT_RUN_TOOLS.has(toolName)) && !isActPlanePersonRun(ctx);
}

/**
 * P0b (QUOXPERTICUS DEC-3 + HARD INVARIANT #1): approval-RESOLUTION tools that
 * NO agent may call to resolve directly — an agent's call always files a
 * human-confirmable proposal. This generalizes the AGENT_GATED_TOOLS discipline
 * from a per-agent allowlist to EVERY agent (previously only triage-q's
 * approve/deny were gated, so CommanderQ resolved approvals itself — the veto
 * approving itself). A human resolves via the UI / resume-token path, which
 * returns before this gate, so this only ever catches an agent caller.
 *
 * One exception (DEC-1/DEC-4): on an instance the AUTH SERVICE reports as
 * disposable_test:true AND holding an unexpired test-approver lease — both
 * whole-instance properties read server-side, never from ctx — the resolution
 * MAY proceed, but the COLLECTOR performs it as the synthetic test-approver
 * principal (never the agent's or an agent-chosen identity), so the sandbox
 * can run the loop end to end without a human in it and without any agent
 * identity ever sitting on an approval. See checkApproval below for where the
 * exception is applied; real instances are unchanged, and an expired lease
 * locks a sandbox again (leased, not latched).
 */
const AGENT_PROPOSE_ONLY_TOOLS = new Set(['approve_request', 'deny_request']);

function isApprovalResolutionByAgent(toolName, ctx = {}) {
  const agentKey = String(ctx.agentId ?? '').trim().toLowerCase();
  return AGENT_PROPOSE_ONLY_TOOLS.has(toolName) && agentKey.length > 0;
}

/**
 * #625 (QUOXTRUST T4 — reviewable authority): a human must never approve blind.
 * When the caller supplies a justification (`reason`) and/or what the action
 * relates to (`related_to` / `context` — an agent intent, task, or stream),
 * render it PROMINENTLY on every approval card, regardless of tool. Applied as
 * a universal augmentation over buildAgentGateProposal's per-tool body so it
 * covers new tools and the generic fallback automatically. bodyMd is what
 * createApprovalRequest persists and the dashboard/inbox render, so this reaches
 * the reviewer with no schema change. Pure + exported for direct testing.
 */
function appendRequestContext(bodyMd, input) {
  if (!input || typeof input !== 'object') return bodyMd;
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const reason = str(input.reason);
  const related = str(input.related_to) || str(input.context);
  if (!reason && !related) return bodyMd;
  let block = '\n\n---\n';
  if (reason) block += `\n**Why the agent asked:** ${reason}`;
  if (related) block += `\n**Related to:** ${related}`;
  return `${bodyMd}${block}`;
}

/**
 * DEVFLEET-P15 (rehearsal twins, "approve with proof"): when the proposal cites a rehearsal_id,
 * show its verdict on the card. Org-scoped lookup (ctx.orgId only), so a card can never surface
 * another org's rehearsal; an unknown/foreign id renders nothing rather than guessing. Additive,
 * never throws.
 */
function appendRehearsalContext(bodyMd, input, ctx = {}) {
  const id = input && typeof input.rehearsal_id === 'string' ? input.rehearsal_id.trim() : '';
  if (!id || !/^RH_[0-9A-F]{16}$/.test(id) || !ctx || !ctx.orgId) return bodyMd;
  try {
    const store = require('./proxmoxRehearseStore.js');
    const rec = store.get(ctx.orgId, id);
    if (!rec) return bodyMd;
    return `${bodyMd}\n\n**${store.summaryLine(rec)}** (rehearsal \`${rec.id}\`, twin of VM ${rec.vmid} on ${rec.node}). Command rehearsed: \`${String(rec.command || '').replace(/[`\r\n]/g, ' ').slice(0, 200)}\`. Check it is the same change as below.`;
  } catch { return bodyMd; }
}

// AQ-9B audit fix 3: calendar_event_create's proposal.title/attendee emails/
// visibility/connectionId are agent/attacker-controlled text interpolated
// into bodyMd, a markdown string the dashboard/inbox render verbatim. A
// hostile title containing a blank-line break plus "**Effect digest:** ..."
// or "Confirm to create" can forge a fake metadata row or call-to-action
// that reads as if the card builder itself emitted it. Escape markdown
// metacharacters (backslash FIRST, so escaping the others never double-
// escapes the backslash it just inserted) and collapse newlines to a single
// space so a multi-line payload can never masquerade as its own line.
function escapeCalendarQMarkdown(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\*/g, '\\*')
    .replace(/_/g, '\\_')
    .replace(/~/g, '\\~')
    .replace(/#/g, '\\#')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/>/g, '\\>')
    .replace(/\|/g, '\\|')
    .replace(/\r\n|\r|\n/g, ' ');
}

/**
 * Build the human-facing proposal text for an agent-gated approve/deny call.
 * Carries the target item id and the reason the agent gave, so the human
 * confirming the proposal has the same context the agent used.
 */
function buildAgentGateProposal(toolName, input, ctx) {
  // AQ-9D: NotesQ approval mode supplies its own card (title + diff), built from
  // the note as it stands when the agent proposed the change.
  if (isNotesqPropose(toolName, ctx) && ctx._notesqProposal && typeof ctx._notesqProposal.bodyMd === 'string') {
    const c = ctx._notesqProposal;
    return { targetId: String(c.targetId || toolName), reason: String(c.reason || ''), title: String(c.title || `${toolName} proposed`), bodyMd: c.bodyMd };
  }
  const agentLabel = (ctx.agentId || 'agent').toUpperCase();

  // APPROVALS 2026-10-26: a governed loop tool's card names the loop (title + id), what happens, who asked.
  const loopDescribe = require('./loopApprovalDescribe.js').LOOP_TOOL_DESCRIBERS[toolName];
  if (loopDescribe) return loopDescribe(input, ctx);

  // WAZ P4: ARGUS's Wazuh writes name the host or agent (name and id) and the command in plain words.
  const wazuhDescribe = require('./wazuhApprovalDescribe.js').WAZUH_DESCRIBERS[toolName];
  if (wazuhDescribe) return wazuhDescribe(input, ctx);

  // QUOXON 2026-11-05: system_admin and the pool lease/release name the operation, host or VM in plain words,
  // and say whether they only read (access), never the generic "approve unknown".
  const systemDescribe = require('./systemApprovalDescribe.js').SYSTEM_DESCRIBERS[toolName];
  if (systemDescribe) return systemDescribe(input, ctx);

  // QINTEL proposals loop piece 4 (VULCAN 2026-11-27): a chat-filed decision request names the proposal title, the verb
  // and the bound revision in plain words, and what a yes does; it refuses a binding that is no longer current.
  if (toolName === 'proposals_request_decision') {
    return require('./proposalsDecisionRequestTool.js').describeDecisionRequest(input, ctx);
  }

  // AQ-9H LADON P1a: each commitment by id, its `what` and the target state; never the verbatim quote.
  if (toolName === 'commitments_request_transition') {
    return require('./commitments/tools.js').describeTransitionProposal(input, ctx);
  }

  // QLLAMA P4: the push-token card names the host (create) or the token id (revoke) and says the token is shown once.
  if (toolName === 'llama_token_create' || toolName === 'llama_token_revoke') {
    return require('./qllamaTokenTools.js').describeTokenProposal(toolName, input, ctx);
  }

  // QLLAMA P6: the model lifecycle card names the action, the model, the host label and the fit check in plain words.
  // QLLAMA P8: + llama_bench (host label, model, workload and the fit line).
  if (['llama_warm', 'llama_unload', 'llama_pin', 'llama_pull', 'llama_rm', 'llama_bench'].includes(toolName)) {
    return require('./qllamaLifecycleTools.js').describeLifecycleProposal(toolName, input, ctx);
  }

  // LUCID-INTELLIGENCE LI-4: the insight by its headline, the verdict and the note; refuses an insight the person cannot see.
  if (toolName === 'lucid_insight_feedback_request') {
    return require('./lucid/agentTools.js').describeFeedbackProposal(input, ctx);
  }

  // LUCID-INTELLIGENCE LI-4: each Herald switch in plain words with its new value; refuses an update it cannot describe.
  if (toolName === 'lucid_settings') {
    return require('./lucid/agentTools.js').describeSettingsProposal(input, ctx);
  }

  // CO-P4: the exact text to be published, where, when, the frozen payload hash and why it asks.
  if (toolName === 'content_queue') {
    return require('./contentq/queue.js').describeQueueProposal(input, ctx);
  }

  // CONTENT-OPS: the brand, each facet path and value, and the person's quoted words (or the new brand's name and domains).
  if (toolName === 'brand_record' || toolName === 'brand_create') {
    return require('./brandCanonTools.js').describeBrandProposal(toolName, input, ctx);
  }

  // CONTENT-OPS: the draft id, brand, format and title or first line of the draft to discard, and that discard is soft.
  if (toolName === 'content_discard') {
    return require('./contentq/queue.js').describeDiscardProposal(input, ctx);
  }

  // QUOXON-ASK lane J: the exact command line, what the leaf does and who it runs as,
  // planned by the same code that executes it (lib/quoxCliTools.js planCall).
  if (toolName === 'quox_cli_write') {
    return require('./quoxCliTools.js').describeProposal(input, ctx);
  }

  // settings_set on a security-sensitive key: the exact key and the exact new value, so no human approves blind.
  if (isSensitiveSettingsWrite(toolName, input)) {
    const k = escapeCalendarQMarkdown(String(input.key).trim());
    const v = escapeCalendarQMarkdown(String(input.value == null ? '' : input.value).slice(0, 1500));
    return {
      targetId: String(input.key).trim(),
      reason: '',
      title: `${agentLabel} proposes: change setting ${k}`,
      bodyMd: `**${agentLabel}** proposes to set the org setting \`${k}\` (not on the safe-to-change-without-asking list) to:\n\n> ${v}\n\n` +
        `Approving releases exactly this key and this value, nothing else. Deny it if you did not ask for this change.`,
    };
  }

  // contacts_dial / contacts_send (CONTACTSQ P1): name the person (display name looked up
  // org-scoped), the channel and the purpose. NEVER a number or address: the agent has
  // none and the card must not be the place one leaks. The agent's reason is appended by
  // appendRequestContext on the way into createApprovalRequest.
  // contacts_context (CONTACTSQ P5): names the person and the purpose; never a fact value.
  if (toolName === 'contacts_context') {
    let who = 'an unknown contact';
    try {
      const row = require('./contactsq/store.js').getContactRow(ctx.orgId, input.contact_id);
      if (row) who = escapeCalendarQMarkdown(row.display_name);
    } catch { /* card still renders */ }
    const purpose = typeof input.purpose === 'string' && input.purpose ? input.purpose : 'service';
    const bodyMd = `**${agentLabel}** asks to read the confirmed context for **${who}**.\n\n` +
      `- Contact: ${who}\n- Purpose: ${escapeCalendarQMarkdown(purpose)}\n\n` +
      `The agent would see only facts a human has confirmed and that are not sensitive, plus recent interaction summaries. ` +
      `Confirm this proposal to release them for this one use, or deny it. A standing grant (Settings, ContactsQ) can pre-approve context reads.`;
    return { targetId: String(input.contact_id || 'unknown contact'), reason: typeof input.reason === 'string' ? input.reason : '', title: `${agentLabel} proposes: read context for ${who}`, bodyMd };
  }
  // contacts_dial_batch / contacts_send_batch (CONTACTSQ P8B): ONE card for the whole batch. Each person by
  // display name, with the policy pre-check as a code (never a number or address). Items the policy already
  // refuses are listed under Excluded and are not part of what the approval releases.
  if (toolName === 'contacts_dial_batch' || toolName === 'contacts_send_batch') {
    const isDial = toolName === 'contacts_dial_batch';
    const store = require('./contactsq/store.js');
    const policy = require('./contactsq/policy.js');
    const purpose = typeof input.purpose === 'string' && input.purpose ? input.purpose : 'service';
    // Plain display name (org-scoped lookup) for the what/target every surface reads; escaped for the markdown body.
    const plainNameOf = (id) => {
      try { const row = store.getContactRow(ctx.orgId, id); if (row && row.display_name) return String(row.display_name).replace(/\s+/g, ' ').trim().slice(0, 80); } catch { /* card still renders */ }
      return 'an unknown contact';
    };
    const nameOf = (id) => escapeCalendarQMarkdown(plainNameOf(id));
    const clip = (v) => escapeCalendarQMarkdown(String(v || '').replace(/\s+/g, ' ').slice(0, 160));
    const items = Array.isArray(input.items) ? input.items : [];
    const lines = items.map((it, i) => {
      const channel = isDial ? 'voice' : String(it && it.channel || 'unknown');
      let verdict = 'unknown';
      try {
        const row = store.getContactRow(ctx.orgId, it && it.contact_id);
        if (row) {
          const r = policy.evaluate(ctx.orgId, row, { purpose, channel, subject: { type: 'agent' } });
          verdict = r.decision === 'allow' ? 'allowed' : r.decision === 'approval_required' ? `approval required (${r.reasons.join(', ')})` : `would refuse (${r.reasons.join(', ')})`;
        }
      } catch { /* verdict stays unknown */ }
      const why = isDial ? ` Reason: ${clip(it && it.reason)}` : ` Message: ${clip(it && it.message)}`;
      return `${i + 1}. **${nameOf(it && it.contact_id)}** (${escapeCalendarQMarkdown(channel)}), policy: ${verdict}.${why}`;
    });
    const excluded = Array.isArray(ctx._contactsqBatchExcluded) ? ctx._contactsqBatchExcluded : [];
    const exLines = excluded.map((d) => `- ${nameOf(d.contact_id)}: refused by policy (${(d.reasons || []).map((x) => escapeCalendarQMarkdown(x)).join(', ')}). Not included.`);
    const n = items.length;
    const bodyMd = `**${agentLabel}** proposes to ${isDial ? 'place phone calls to' : 'send messages to'} **${n} ${n === 1 ? 'person' : 'people'}** in one batch.\n\n` +
      `- Purpose: ${escapeCalendarQMarkdown(purpose)}\n\n${lines.join('\n')}\n\n` +
      (exLines.length ? `Excluded (will not be contacted):\n${exLines.join('\n')}\n\n` : '') +
      `The agent never sees a number or address; the contact book releases each one for a single use, and policy is checked again for every person at the moment of approval. ` +
      `Approving releases only the ${n} listed above. A standing grant (Settings, ContactsQ) can pre-approve a batch only when every person is allowed and it fits the daily cap.`;
    // QUOXON 2026-11-08 (HIGH, transcript review): the what/target name WHO, so dashboard, TUI and Discord all show
    // the recipients (never a contact id, number or address), and the excluded people say why in plain words.
    const names = items.map((it) => plainNameOf(it && it.contact_id));
    const exText = excluded.map((d) => {
      const r = Array.isArray(d.reasons) ? d.reasons : [];
      const why = r.some((x) => x === 'do_not_call' || x === 'dnc') ? 'do-not-call' : `refused by policy${r.length ? `: ${r.join(', ')}` : ''}`;
      return `Excluded (${why}): ${plainNameOf(d.contact_id)}`;
    });
    const verbN = `${isDial ? 'call' : 'message'} ${n} ${n === 1 ? 'person' : 'people'}`;
    const target = names.join(', ');
    const what = { action: isDial ? 'call contacts' : 'message contacts', target, summary: `${verbN}: ${target}${exText.length ? `. ${exText.join('. ')}` : ''}` };
    return { targetId: target || `batch of ${n}`, reason: typeof input.reason === 'string' ? input.reason : '', title: `${agentLabel} proposes: ${verbN}`, bodyMd, what };
  }
  // QUOXON owner decision (6): the inbox_block card names the sender or domain, what one approval does, and the
  // honest limit (no provider-side mail rule yet), with the count of stored mail it would screen right now.
  if (toolName === 'inbox_block') {
    const scope = input.scope === 'domain' ? 'domain' : 'sender';
    const raw = scope === 'domain' ? (input.domain || (input.fromAddr ? String(input.fromAddr).split('@')[1] : '')) : input.fromAddr;
    const who = escapeCalendarQMarkdown(String(raw || 'an unnamed sender').trim().toLowerCase());
    let stored = null;
    try {
      stored = require('./inboxq/store.js').searchMessages(ctx.orgId, {
        accountId: input.accountId, from: scope === 'sender' ? raw : null, fromDomain: scope === 'domain' ? raw : null, limit: 1,
      }).total;
    } catch { /* card still renders */ }
    const bodyMd = `**${agentLabel}** proposes to block the ${scope} **${who}** in InboxQ.\n\n` +
      `One approval screens their stored mail inside Quox${stored != null ? ` (${stored} stored now)` : ''}, ` +
      `best-effort moves it to Junk on the mail server${scope === 'sender' ? '' : ' (sender blocks only)'}, and auto-screens everything they send in future. ` +
      `No provider-side mail rule is installed yet, so other mail clients can still receive them.\n\n` +
      `Confirm to block, or deny and nothing changes.`;
    return { targetId: String(raw || 'unknown sender'), reason: '', title: `${agentLabel} proposes: block ${scope} ${who}`, bodyMd };
  }
  if (toolName === 'contacts_add') {
    const nm = escapeCalendarQMarkdown(String(input.name || 'an unnamed contact'));
    const ids = [input.phone ? 'a phone number' : null, input.email ? 'an email address' : null].filter(Boolean);
    const bodyMd = `**${agentLabel}** proposes to add **${nm}** to the address book` +
      `${input.relationship ? ` as ${escapeCalendarQMarkdown(String(input.relationship))}` : ''}${ids.length ? `, with ${ids.join(' and ')}` : ''}.\n\n` +
      `Adding a contact reaches no one. Confirm this proposal to create it, or deny it.`;
    return { targetId: String(input.name || 'new contact'), reason: '', title: `${agentLabel} proposes: add contact ${nm}`, bodyMd };
  }
  if (toolName === 'contacts_dial' || toolName === 'contacts_send') {
    let who = 'an unknown contact';
    let plainWho = null; // the display name for what/target (never the contact id, number or address)
    try {
      const row = require('./contactsq/store.js').getContactRow(ctx.orgId, input.contact_id);
      if (row) { who = escapeCalendarQMarkdown(row.display_name); plainWho = String(row.display_name || '').replace(/\s+/g, ' ').trim().slice(0, 80) || null; }
    } catch { /* card still renders */ }
    const channel = toolName === 'contacts_dial' ? 'voice' : String(input.channel || 'unknown');
    const purpose = typeof input.purpose === 'string' && input.purpose ? input.purpose : 'service';
    const verb = toolName === 'contacts_dial' ? 'place a phone call to' : `send a ${escapeCalendarQMarkdown(channel)} message to`;
    const targetId = String(input.contact_id || 'unknown contact');
    const title = `${agentLabel} proposes: ${toolName === 'contacts_dial' ? 'call' : `${channel} message to`} ${who}`;
    // CONTACTSQ P2: when policy says approval_required (or would refuse), list the reason CODES
    // so the human sees why this needs them. Codes only, never a value.
    let policyMd = '';
    try {
      const store = require('./contactsq/store.js');
      const policy = require('./contactsq/policy.js');
      const row = store.getContactRow(ctx.orgId, input.contact_id);
      if (row) {
        const res = policy.evaluate(ctx.orgId, row, { purpose, channel, subject: { type: 'agent' } });
        if (res.decision === 'approval_required') policyMd = `- Policy: approval required (${res.reasons.join(', ')})\n`;
        else if (res.decision === 'deny') policyMd = `- Policy: would refuse this (${res.reasons.join(', ')})\n`;
      }
    } catch { /* card still renders */ }
    // A scheduled send is approved NOW and delivered by the server later: say exactly when, so nobody waits to approve again.
    let whenMd = '';
    if (toolName === 'contacts_send' && input.send_at) {
      try {
        const sendTime = require('./contactsq/sendTime.js');
        const { resolveDisplayTz } = require('./contactsq/scheduledSends.js');
        const tz = resolveDisplayTz(ctx.orgId, input.timezone);
        const at = sendTime.parseSendAt(String(input.send_at), { tz });
        whenMd = at.ok
          ? `- Scheduled: **${sendTime.describeSendAt(at.ms, tz)}**. You approve it now; the server sends it then and tells you the outcome. There is no second approval.\n`
          : `- Scheduled: send time not understood (${escapeCalendarQMarkdown(String(input.send_at).slice(0, 40))}); it will be refused.\n`;
      } catch { /* card still renders */ }
    }
    const bodyMd = `**${agentLabel}** proposes to ${verb} **${who}**.\n\n` +
      `- Contact: ${who}\n- Channel: ${escapeCalendarQMarkdown(channel)}\n- Purpose: ${escapeCalendarQMarkdown(purpose)}\n${whenMd}${policyMd}\n` +
      `The agent never sees the number or address; the contact book releases it for this one use only. ` +
      `Confirm this proposal to proceed, or deny it. A standing grant (Settings, ContactsQ) can pre-approve calls like this.`;
    const what = { action: toolName === 'contacts_dial' ? 'call contact' : `send ${channel} message`, target: plainWho || 'an unknown contact',
      summary: `${toolName === 'contacts_dial' ? 'call' : `${channel} message to`} ${plainWho || 'an unknown contact'}` };
    return { targetId: plainWho || targetId, reason: typeof input.reason === 'string' ? input.reason : '', title, bodyMd, what };
  }

  // bob_mark_build_outcome (DEVSUITE-HUB Phase 4) has its own input shape
  // (target/result/message, not approval_id/item_id) — build a matching
  // proposal instead of falling through to 'unknown'.
  if (toolName === 'bob_mark_build_outcome') {
    const targetId = input.target || 'unknown target';
    const verb = `record build outcome`;
    const title = `${agentLabel} proposes: ${verb} for ${targetId} = ${input.result || 'unknown'}`;
    const bodyMd = `**${agentLabel}** proposes to record **${input.result || 'unknown'}** for \`${targetId}\`` +
      (input.message ? ` (${input.message})` : '') +
      `\n\nConfirm this proposal to write the build receipt, or deny it to reject the proposal.`;
    return { targetId, reason: input.message || '', title, bodyMd };
  }

  // github_create_pull_request (QDIS-NEXT Phase 3) also has its own input
  // shape (repo/branch/base/title/body/files, not approval_id/item_id) —
  // build a proposal a human can actually evaluate: which repo, which
  // branch off which base, how many files, and the PR title/body VULCAN
  // wrote (which should reference the issue it investigated).
  if (toolName === 'github_create_pull_request') {
    const targetId = `${input.repo || 'unknown repo'}:${input.branch || 'unknown branch'}`;
    const fileCount = Array.isArray(input.files) ? input.files.length : 0;
    const title = `${agentLabel} proposes: open a pull request on ${input.repo || 'unknown repo'}`;
    const bodyMd = `**${agentLabel}** proposes to open a pull request:\n\n` +
      `- Repo: \`${input.repo || 'unknown'}\`\n` +
      `- Branch: \`${input.branch || 'unknown'}\` -> \`${input.base || 'repo default branch'}\`\n` +
      `- Files changed: ${fileCount}\n` +
      `- PR title: ${input.title || '(none given)'}\n\n` +
      (input.body ? `**PR body:**\n${input.body}\n\n` : '') +
      `Confirm this proposal to create the branch, commit the files, and open the PR. This never merges — the PR still needs a human review/merge afterwards. Deny to reject the proposal.`;
    return { targetId, reason: input.title || '', title, bodyMd };
  }

  // discord_bind_channel/discord_unbind_channel (QDIS-CONCIERGE) — input
  // shape is channel_id plus binding fields (mode, agent_id, bridge_* etc),
  // not approval_id/item_id. Name the channel, the mode, and (for a bridge
  // binding) the remote host, so the human approving can actually evaluate
  // where a rebind would send traffic.
  if (toolName === 'discord_bind_channel' || toolName === 'discord_unbind_channel') {
    const verb = toolName === 'discord_bind_channel' ? 'bind' : 'unbind';
    const targetId = input.channel_id || 'unknown channel';
    const modeText = input.mode ? ` as mode \`${input.mode}\`` : '';
    const agentText = input.agent_id ? ` -> agent \`${input.agent_id}\`` : '';
    const remoteText = input.bridge_remote_host ? ` -> bridge remote host \`${input.bridge_remote_host}\`` : '';
    const title = `${agentLabel} proposes: ${verb} Discord channel ${targetId}`;
    const bodyMd = `**${agentLabel}** proposes to **${verb}** Discord channel \`${targetId}\`${modeText}${agentText}${remoteText}.\n\n` +
      `A binding change can repoint a channel at an arbitrary remote host, so this always requires human confirmation.\n\n` +
      `Confirm this proposal to apply the change, or deny it to reject the proposal.`;
    return { targetId, reason: input.mode || '', title, bodyMd };
  }

  // loop_halt (LOOP-CONVERGENCE) — input is {session_id, reason}, a governed
  // signed kill of a running loop. Name the session and carry the reason the
  // agent cited from the turn record, so the human confirming can evaluate
  // whether the loop actually warrants stopping.
  if (toolName === 'loop_halt') {
    const targetId = input.objective_id || input.session_id || 'unknown loop';
    const reason = input.reason || '';
    const title = `${agentLabel} proposes: halt loop ${targetId}`;
    const bodyMd = `**${agentLabel}** proposes to **halt** the running loop \`${targetId}\`.\n\n` +
      (reason ? `Reason given: ${reason}\n\n` : '') +
      `On approval the whole loop ends as halted (not just one turn), its witnessed turns are kept, and the halt is attributed to you. ` +
      `Confirm this proposal to halt the loop, or deny it to let the loop continue.`;
    return { targetId, reason, title, bodyMd };
  }

  // hitl_bulk_dismiss (TRIAGE-TOOLS) — input is {title?, item_ids?, reason?}. Name what would be
  // dismissed (the exact title, or how many ids) so the human knows the batch; info items only.
  if (toolName === 'hitl_bulk_dismiss') {
    const ids = Array.isArray(input.item_ids) ? input.item_ids : [];
    const what = ids.length ? `${ids.length} listed info item${ids.length === 1 ? '' : 's'}` : `every open info item titled "${String(input.title || '').slice(0, 160)}"`;
    const reason = input.reason ? String(input.reason).slice(0, 300) : '';
    const title = `${agentLabel} proposes: dismiss ${ids.length ? `${ids.length} info items` : 'an info batch'}`;
    const bodyMd = `**${agentLabel}** proposes to **dismiss** ${what} in the HITL inbox.\n\n` +
      (reason ? `Reason given: ${reason}\n\n` : '') +
      `Only info items are touched: approvals, questions, incidents and tasks in the list are skipped. Dismissed items are marked cancelled, not deleted. ` +
      `Confirm this proposal to dismiss them, or deny it to leave the inbox unchanged.`;
    return { targetId: ids.length ? `${ids.length} items` : String(input.title || 'info batch').slice(0, 80), reason, title, bodyMd };
  }

  // slot_assign (DEVSUITE-SLOTS) — input is {name, session}. Curating the slot
  // pool is an org-admin action; name the slot and the session it would be
  // assigned to (or cleared) so the human can evaluate the change.
  if (toolName === 'slot_assign') {
    const targetId = input.name || 'unknown slot';
    const session = input.session;
    const change = (session === undefined || session === null || session === '')
      ? 'CLEAR its assignment'
      : `assign it to session \`${session}\``;
    const title = `${agentLabel} proposes: ${session ? 'assign' : 'clear'} slot ${targetId}`;
    const bodyMd = `**${agentLabel}** proposes to ${change} for slot \`${targetId}\`.\n\n` +
      `Curating the slot pool is an org-admin action. Confirm this proposal to apply it, or deny it to leave the pool unchanged.`;
    return { targetId, reason: session ? String(session) : 'clear', title, bodyMd };
  }

  // bob_dispatch_build (DEVSUITE-BUILD) — input is {host_id, target, message?}.
  // A dispatch signs and delivers a real build over Bastion; name the host and
  // the pre-registered target so the human confirming knows what would build.
  if (toolName === 'bob_dispatch_build') {
    const targetId = input.target || 'unknown target';
    const host = input.host_id || 'unknown host';
    const title = `${agentLabel} proposes: build ${targetId} on ${host}`;
    const bodyMd = `**${agentLabel}** proposes to dispatch a build of \`${targetId}\` on \`${host}\`` +
      (input.message ? ` (${input.message})` : '') +
      `.\n\nThe dispatch is oracle-signed and delivered over Bastion; the host only accepts a pre-registered target. ` +
      `Confirm this proposal to queue the build, or deny it to reject the proposal.`;
    return { targetId, reason: input.message || '', title, bodyMd };
  }

  // QUOXTRUST T4 (FND_01M3CJJ...): email_send was gated (quox#590) but had NO case here,
  // so the approver confirmed a send blind — no recipients, no body. The reviewer MUST see
  // the exact recipients (including BCC, the classic exfil vector) and the body.
  if (toolName === 'email_send') {
    const fmt = (v) => (Array.isArray(v) ? v.join(', ') : (v ? String(v) : ''));
    const to = fmt(input.to);
    const cc = fmt(input.cc);
    const bcc = fmt(input.bcc);
    const subject = input.subject || '(no subject)';
    const bodyText = String(input.text || input.html || '');
    const preview = bodyText.length > 800 ? bodyText.slice(0, 800) + '…' : bodyText;
    const title = `${agentLabel} proposes: email "${subject}" to ${to || '(no recipient)'}`;
    const bodyMd = `**${agentLabel}** proposes to send an email over the org mailbox.\n\n` +
      `**To:** ${to || '(none)'}\n` +
      (cc ? `**CC:** ${cc}\n` : '') +
      (bcc ? `**BCC:** ${bcc}\n` : '') +
      `**Subject:** ${subject}\n\n` +
      `**Body:**\n\n${preview || '(empty)'}\n\n` +
      `Confirm to send exactly this, or deny to stop it. Every recipient (including any BCC) is listed above — anyone not listed will not receive it.`;
    return { targetId: to || 'email', reason: subject, title, bodyMd };
  }

  // QUOXTRUST (FND_01M3CMZZD5YWVSXAF5Y5YWVSXA): external-channel notification — an
  // agent-chosen recipient on an egress channel. Show channel + recipient + message so the
  // human is not authorizing an arbitrary external send blind. (Only external channels
  // reach here; internal `inbox` returns before the gate.)
  if (toolName === 'send_notification') {
    const channel = input.channel || 'unknown';
    const recipient = input.recipient || '(no recipient)';
    const msgTitle = input.title || '';
    const message = String(input.message || '');
    const preview = message.length > 800 ? message.slice(0, 800) + '…' : message;
    const title = `${agentLabel} proposes: ${channel} notification to ${recipient}`;
    const bodyMd = `**${agentLabel}** proposes to send a **${channel}** notification, which leaves the org over an external channel.\n\n` +
      `**Channel:** ${channel}\n` +
      `**Recipient:** ${recipient}\n` +
      (msgTitle ? `**Title:** ${msgTitle}\n` : '') +
      `\n**Message:**\n\n${preview || '(empty)'}\n\n` +
      `Confirm to send it to exactly this recipient, or deny to stop it.`;
    return { targetId: recipient, reason: msgTitle || channel, title, bodyMd };
  }

  // DEVFLEET-P15 (rehearsal twins): the card shows the FULL deterministic plan (every host command),
  // read from the server-side record (org-scoped), because approving mints a grant for exactly them.
  if (toolName === 'proxmox_rehearse') {
    let stored = null;
    try { stored = require('./proxmoxRehearseStore.js').getPlan(ctx.orgId, input.rehearsal_id); } catch { stored = null; }
    const clip = (v, n) => { const t = String(v ?? ''); return t.length > n ? `${t.slice(0, n)}...` : t; };
    const vmid = Number(input.vmid); const node = String(input.node || '');
    if (!stored) {
      const title = `${agentLabel} proposes: rehearse a change on VM ${vmid} (plan unavailable)`;
      return { targetId: String(vmid), reason: '', title, bodyMd: `**${agentLabel}** proposes a rehearsal on VM ${vmid} (${node}) but its stored plan could not be loaded. Deny this and ask again.` };
    }
    const pr = stored.plan.params;
    const name = pr.name ? `**${escapeCalendarQMarkdown(pr.name)}** ` : '';
    const cmds = stored.plan.commands.map((c) => clip(c, 1500)).join('\n');
    const title = `${agentLabel} proposes: rehearse a change on VM ${vmid} in an isolated twin`;
    const bodyMd = `**${agentLabel}** asks to rehearse this command on ${name}(vmid ${vmid} @ ${node}) in an isolated twin (a full clone with every network link down, destroyed afterwards):\n\n` +
      `\`\`\`\n${clip(pr.command, 1500)}\n\`\`\`\n\n` +
      `**Approving creates a ${60}-minute grant for exactly these ${stored.plan.commands.length} commands on \`${node}\`** (VM ${vmid} and twin ${pr.twin} only, at most ${stored.plan.max_uses} uses, revoked when the rehearsal ends). Nothing else can run under it; anything outside this list asks again.\n\n` +
      `**Commands:**\n\n\`\`\`\n${cmds}\n\`\`\`\n\n` +
      `Plan hash \`${String(stored.plan_sha256).slice(0, 16)}\`, rehearsal \`${input.rehearsal_id}\`.`;
    return { targetId: String(vmid), reason: clip(pr.command, 200), title, bodyMd };
  }

  // QUOXTRUST T4/T5/T9 (FND_01M3SF9C): remote_ssh / ssh_exec run an arbitrary shell command
  // on a remote/fleet host. The read-only allowlist path never reaches this gate (agentTools
  // returns direct); only a NON-read command is held here, so the approver MUST see the exact
  // host and command — never a blind shell approval.
  if (toolName === 'remote_ssh' || toolName === 'ssh_exec') {
    const multiHosts = Array.isArray(input.hosts) && input.hosts.length ? input.hosts.map(String) : null;
    const hostNames = input.host_names && typeof input.host_names === 'object' && !Array.isArray(input.host_names) ? input.host_names : null;
    const host = multiHosts ? `${multiHosts.length} hosts: ${multiHosts.join(', ')}` : (input.host || (input.credential_id ? `(credential ${input.credential_id})` : 'unknown host'));
    const command = String(input.command || '');
    // quox#2263 follow-up: the approver sees every line; only a storage cap applies, and past it the body says so.
    const SSH_BODY_CAP = 64 * 1024;
    // VULCAN 66421: redacted like method.command (the fingerprint still binds the raw input, not this display text)
    const shown = require('./contentRedactor.js').redactSensitive(command);
    const preview = shown.length > SSH_BODY_CAP ? shown.slice(0, SSH_BODY_CAP) : shown;
    // VULCAN 66421: the fence is one backtick longer than the longest run inside, so the command can never close it
    const fence = '`'.repeat(Math.max(3, ...((preview.match(/`+/g) || []).map((r) => r.length + 1))));
    const cutLine = command.length > SSH_BODY_CAP
      ? `**Command truncated:** only the first ${SSH_BODY_CAP} of ${command.length} characters are shown here. Deny this and ask for a shorter command.\n\n`
      : '';
    const via = toolName === 'remote_ssh' ? 'direct SSH via a vault key' : 'bastion SSH';
    const _ts = Number(input.timeout_seconds);
    const timeoutLine = Number.isInteger(_ts) && _ts > 0
      ? `runs up to ${_ts >= 60 ? `${Math.floor(_ts / 60)} min${_ts % 60 ? ` ${_ts % 60} s` : ''}` : `${_ts} s`}, then it is stopped and the output so far is kept`
      : '';
    const title = `${agentLabel} proposes: run a shell command on ${host}`;
    const bodyMd = `**${agentLabel}** proposes to run a shell command on ${multiHosts ? `**${multiHosts.length} target${multiHosts.length === 1 ? '' : 's'}**:\n\n${(hostNames ? Object.entries(hostNames).sort((a, b) => (a[1] + a[0]).localeCompare(b[1] + b[0])).map(([n, id]) => `- \`${n} \u2192 ${id}\``) : multiHosts.map((h) => `- \`${h}\``)).join('\n')}\n\n${hostNames && Object.keys(hostNames).length > multiHosts.length ? `(${Object.keys(hostNames).length} names collapsed to ${multiHosts.length} target${multiHosts.length === 1 ? '' : 's'}) ` : ''}the SAME command on each, in ONE call` : `\`${host}\``} (${via}).\n\n` +
      `**Command:**\n\n${fence}\n${preview || '(empty)'}\n${fence}\n\n` + cutLine +
      // quoxbastion#40: timeout_seconds is fingerprinted, so the approver sees it. Absent = line absent.
      (timeoutLine ? `**Time limit:** ${timeoutLine}.\n\n` : '') +
      `This command is NOT on the read-only allowlist, so it is held for approval. ` +
      `Confirm to run exactly this on ${multiHosts ? 'exactly these hosts' : `\`${host}\``}, or deny to stop it.`;
    return { targetId: multiHosts ? multiHosts.join(',') : host, reason: preview.slice(0, 200), title, bodyMd };
  }

  // QUOXTRUST T4/T5/T9 (FND_01M3SF9C): db_query with allow_write runs a mutating SQL statement
  // against a vault database credential. The read path (readonly txn) runs direct; only a write
  // reaches this gate. Show the exact SQL and the target so the write is not approved blind.
  if (toolName === 'db_query') {
    const q = String(input.query || '');
    const preview = q.length > 1200 ? q.slice(0, 1200) + '…' : q;
    const cred = input.credential_id ? `credential \`${input.credential_id}\`` : 'a database credential';
    const title = `${agentLabel} proposes: run a WRITE SQL statement against ${cred}`;
    const bodyMd = `**${agentLabel}** proposes to run a mutating SQL statement (allow_write) against ${cred}.\n\n` +
      `**SQL:**\n\n\`\`\`sql\n${preview || '(empty)'}\n\`\`\`\n\n` +
      `A read query would not require approval; this is a WRITE. Confirm to execute exactly this, or deny to stop it.`;
    return { targetId: input.credential_id || 'db', reason: preview.slice(0, 200), title, bodyMd };
  }

  // NQ-KUMA P2: Uptime Kuma monitor writes. Names the monitor, what changes and the risk tier so
  // nobody approves blind. The monitor name comes from lib/uptimeKuma/kumaMonitors.js via the trusted
  // ctx._kuma (never from tool input); a changed field's VALUE is shown, a credential never exists here.
  if (toolName.startsWith('kuma_monitor_')) {
    const k = (ctx && ctx._kuma) || {};
    const verb = toolName.slice('kuma_monitor_'.length);
    const esc = (v) => escapeCalendarQMarkdown(String(v == null ? '' : v).slice(0, 300));
    const mon = input.monitor || {};
    // Never a bare id: resolve to the name (and URL) or say loudly that it could not be looked up.
    const tl = verb === 'add' ? null : targetLabel({ noun: 'Uptime Kuma monitor', id: input.id, name: k.monitorName, detail: k.monitorUrl, lookupFailed: k.lookupFailed || !k.monitorName });
    const prod = !!k.prodLooking;
    const risk = (tl && !tl.resolved) ? 'HIGH' : (k.risk || 'HIGH');
    const subject = verb === 'add'
      ? `new monitor \`${esc(mon.name)}\` (${esc(mon.type)})`
      : esc(tl.label);
    const detail = verb === 'add'
      ? Object.entries(mon).map(([f, v]) => `- ${f}: ${esc(Array.isArray(v) ? v.join(', ') : v)}`).join('\n')
      : verb === 'edit'
        ? Object.entries(input.changes || {}).map(([f, v]) => `- ${f} -> ${esc(Array.isArray(v) ? v.join(', ') : v)}`).join('\n')
        : '';
    const by = ctx && ctx.requestedBy ? ` Requested by ${esc(ctx.requestedBy)}.` : '';
    const warn = (tl && !tl.resolved ? `**WARNING: ${esc(tl.label)}.** Do not approve without checking which monitor this is.\n\n` : '')
      + (prod ? '**WARNING: this looks like a PRODUCTION monitor (its name is not proof/test). Deleting it permanently removes its history.**\n\n' : '');
    const title = `${agentLabel} proposes: ${verb} ${subject.replace(/`/g, '')}`;
    const bodyMd = `**${agentLabel}** proposes to **${verb}** ${subject} in Uptime Kuma.\n\n` +
      `Risk: **${risk}**${prod ? ' (production-looking target)' : ''}.${by}\n\n` + warn + (detail ? `${detail}\n\n` : '') +
      `Confirm this proposal to apply the change, or deny it to reject the proposal.`;
    const out = { targetId: tl ? tl.label : String(mon.name || 'new monitor'), reason: verb, title, bodyMd, risk: prod ? `${risk} (production-looking target)` : risk };
    if (tl) out.what = { action: `${verb} Uptime Kuma monitor`, target: tl.label, summary: `${verb} ${tl.label}${prod ? ' [PRODUCTION-LOOKING]' : ''}` };
    return out;
  }

  // NQ-KUMA-4: registering a Quox alert hook in Uptime Kuma. The card names the hook and the exact URL Kuma will
  // post to, and says the secret is rotated into Kuma. The secret itself never exists at proposal time.
  if (toolName === 'kuma_hook_connect') {
    const k = (ctx && ctx._kuma) || {};
    const esc = (v) => escapeCalendarQMarkdown(String(v == null ? '' : v).slice(0, 300));
    const by = ctx && ctx.requestedBy ? ` Requested by ${esc(ctx.requestedBy)}.` : '';
    // hook_id and collector_url were validated in lib/uptimeKuma/kumaHookConnect.js (kh_ + hex; a bare http(s) origin),
    // so they print verbatim inside code spans; anything else is reduced to a safe character set first.
    const plain = (v) => String(v == null ? '' : v).replace(/[^A-Za-z0-9_.:/[\]-]/g, '').slice(0, 300);
    const hookId = plain(input.hook_id);
    const url = `${plain(input.collector_url)}/api/v1/kuma/hooks/${hookId}`;
    const title = `${agentLabel} proposes: connect Quox alert hook ${hookId} to Uptime Kuma`;
    const bodyMd = `**${agentLabel}** proposes to **add a webhook notification** \`${esc(input.name)}\` in Uptime Kuma for alert hook \`${hookId}\`.\n\n` +
      `Risk: **${k.risk || 'MEDIUM'}**.${by}\n\n` +
      `- Kuma will POST alerts to \`${url}\`${input.allow_http ? ' (plain http on the LAN)' : ''}\n` +
      `- default enabled for new monitors; existing monitors are not changed (attach with wire-alerts)\n` +
      `- if Kuma already posts to this hook nothing changes; otherwise the hook secret is rotated into Kuma and the one shown at create stops working\n\n` +
      `Confirm this proposal to apply the change, or deny it to reject the proposal.`;
    return { targetId: hookId || 'hook', reason: 'connect hook', title, bodyMd,
      what: { action: 'connect Quox alert hook to Uptime Kuma', target: hookId, summary: `Kuma webhook to ${url}` } };
  }

  // NQ-KUMA P8: maintenance windows and public status-page notices. The card shows the exact window
  // (monitors silenced, start, end) or the exact public text, never a blind approval.
  if (toolName.startsWith('kuma_maintenance_') || toolName.startsWith('kuma_status_incident_')) {
    const k = (ctx && ctx._kuma) || {};
    const esc = (v) => escapeCalendarQMarkdown(String(v == null ? '' : v).slice(0, 600));
    const by = ctx && ctx.requestedBy ? ` Requested by ${esc(ctx.requestedBy)}.` : '';
    let title; let subject; let detail = ''; let targetId;
    if (toolName === 'kuma_maintenance_open') {
      const ids = Array.isArray(input.monitor_ids) ? input.monitor_ids : [];
      title = `${agentLabel} proposes: open Uptime Kuma maintenance window "${esc(input.title)}"`;
      subject = `a maintenance window \`${esc(input.title)}\``;
      detail = `- silences ${ids.length} monitor${ids.length === 1 ? '' : 's'} (ids: ${esc(ids.slice(0, 30).join(', '))}${ids.length > 30 ? ', ...' : ''})\n- ${input.duration_minutes ? `for ${esc(input.duration_minutes)} minutes from approval` : `from ${esc(input.start)} to ${esc(input.end)} (UTC)`}\n\nMonitors in a window do not alert.`;
      targetId = String(input.title || 'window');
    } else if (toolName === 'kuma_maintenance_end') {
      title = `${agentLabel} proposes: end Uptime Kuma maintenance window ${esc(input.id)}`;
      subject = `maintenance window ${esc(input.id)}${k.windowTitle ? ` \`${esc(k.windowTitle)}\`` : ''}`;
      targetId = String(input.id);
    } else if (toolName === 'kuma_status_incident_publish') {
      title = `${agentLabel} proposes: post a PUBLIC incident notice on status page ${esc(input.slug)}`;
      subject = `this notice on the PUBLIC status page \`${esc(input.slug)}\``;
      detail = `**${esc(input.title)}** (${esc(input.style)})\n\n> ${esc(input.content)}\n\nCustomers will read exactly this text.`;
      targetId = String(input.incident_id || input.slug);
    } else {
      title = `${agentLabel} proposes: mark the incident on status page ${esc(input.slug)} resolved (unpin it)`;
      subject = `the pinned incident on status page \`${esc(input.slug)}\``;
      targetId = String(input.slug);
    }
    const verb = toolName.split('_').slice(2).join(' ');
    const bodyMd = `**${agentLabel}** proposes to **${verb}** ${subject} in Uptime Kuma.\n\n` +
      `Risk: **${k.risk || 'MEDIUM'}**.${by}\n\n` + (detail ? `${detail}\n\n` : '') +
      `Confirm this proposal to apply the change, or deny it to reject the proposal.`;
    return { targetId, reason: verb, title, bodyMd };
  }

  // WAZ-1: Wazuh indexer credential install. Plain words, names the host. The password never exists here.
  if (toolName === 'wazuh_indexer_credential_install') {
    const host = escapeCalendarQMarkdown(String(input.host || 'the Wazuh host').slice(0, 200));
    const by = ctx && ctx.requestedBy ? ` Requested by ${escapeCalendarQMarkdown(String(ctx.requestedBy).slice(0, 200))}.` : '';
    const title = `${agentLabel} proposes: put the Wazuh indexer password file on ${host}`;
    const bodyMd = `**${agentLabel}** proposes to write the Wazuh indexer login to **${host}**, in the file \`/etc/quox/wazuh-indexer.curlrc\`. Only the root account on that host can read it.\n\n` +
      `The login comes from the Wazuh credential saved in your vault. It is not shown here and is not written to any log. Nothing else on the host changes, and it will then check that the indexer accepts the login.${by}\n\n` +
      `Confirm to install it, or deny to stop.`;
    return { targetId: String(input.host || 'wazuh'), reason: 'install indexer credential file', title, bodyMd, what: { action: 'install Wazuh indexer password file', target: String(input.host || 'wazuh'), summary: `install Wazuh indexer password file on ${String(input.host || 'wazuh')}` } };
  }

  // WAZ-6: Wazuh alert hook install. Plain words: the hook, the host, ossec.conf (backed up), the restart, where alerts go.
  // The hook secret does not exist yet when this card is built (it is made on the approved resume).
  if (toolName === 'wazuh_hooks_install') {
    const e = (v, fb) => escapeCalendarQMarkdown(String(v == null || v === '' ? fb : v).slice(0, 300));
    const host = e(input.host, 'the Wazuh host');
    const url = e(input.collector_url, 'the Quox collector');
    const level = Number.isInteger(input.level) ? input.level : 7;
    const label = e(input.label, 'wazuh');
    const by = ctx && ctx.requestedBy ? ` Requested by ${escapeCalendarQMarkdown(String(ctx.requestedBy).slice(0, 200))}.` : '';
    const title = `${agentLabel} proposes: send Wazuh alerts from ${host} to Quox`;
    const bodyMd = `**${agentLabel}** proposes to connect the Wazuh manager on **${host}** to Quox alert intake. If you confirm, this:\n\n` +
      `- creates a Quox alert hook labelled \`${label}\` (or gives the existing one a new secret),\n` +
      `- installs the custom-quox integration on **${host}** (\`/var/ossec/integrations/custom-quox\`),\n` +
      `- edits \`/var/ossec/etc/ossec.conf\` to add the custom-quox integration (the file is backed up first),\n` +
      `- restarts wazuh-manager on **${host}**.\n\n` +
      (String(input.collector_url || '').startsWith('http:') ? `**Plain http:** alerts and the hook secret will cross the LAN unencrypted (you allowed this with --allow-http).\n\n` : '') +
      `Alerts at level ${level} and above will be sent to ${url}. The hook secret is made only after you confirm, goes straight to the host and is not shown here or written to any log.${by}\n\n` +
      `Confirm to install it, or deny to stop.`;
    const target = String(input.host || 'wazuh');
    return { targetId: target, reason: 'install Wazuh alert hook', title, bodyMd, what: { action: 'install Wazuh alert hook', target, summary: `install the custom-quox alert hook on ${target}, edit ossec.conf and restart wazuh-manager` } };
  }

  // QUOXTRUST MF-2 (T4-style non-blind card): alerts_manage's 'silence'
  // operation suppresses alerting for a given alertname. Named here so the
  // approver sees exactly what would stop alerting, not a blind generic card.
  if (toolName === 'alerts_manage') {
    const alertName = input.alert_name || '(all matching alerts)';
    const title = `${agentLabel} proposes: silence alert ${alertName}`;
    const dur = input.duration != null && String(input.duration).trim() ? String(input.duration).trim() : '2h (default)';
    const why = typeof input.comment === 'string' && input.comment.trim() ? input.comment.trim().slice(0, 200).replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]()<>#|~!{}]/g, (c) => `\\${c}`) : 'none given';
    const bodyMd = `**${agentLabel}** proposes to **silence** alerting for \`${alertName}\` for **${dur}**. Reason: ${why}\n\n` +
      `Silencing suppresses alert notifications until the silence expires or is removed manually. ` +
      `Confirm this proposal to apply the silence, or deny it to reject the proposal.`;
    return { targetId: alertName, reason: alertName, title, bodyMd };
  }

  // QORTEX-VNEXT P7 (live 2026-11-20): the gardener files overnight, so its cards stay open 7 days, not the
  // default hour (both first cards were auto-cancelled at 06:14Z, an hour after filing, unseen).
  const GARDEN_CARD_TIMEOUT_MS = require('./approvalTtl.js').approvalMaxAgeFor('brain_garden_apply');
  // ONE-BRAIN CX6 gardener: name the kind, the reason and each note, so the
  // approver sees exactly what would be archived (never note bodies).
  // VULCAN on edff4dbda: note titles and tags are user text; C0 controls become spaces and every other hidden or bidi
  // character is spelled <U+XXXX>, so nothing on the card is reordered or hidden (same as the InboxQ cleanup card).
  const visibleText = (v) => String(v).replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(hiddenCharsRe(), (c) => `\u27E8U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}\u27E9`);
  if (toolName === 'brain_garden_apply') {
    const ids = Array.isArray(input.noteIds) ? input.noteIds : [];
    const titles = input.titles && typeof input.titles === 'object' ? input.titles : {};
    const kind = String(input.proposalKind || 'tidy-up');
    const lines = ids.slice(0, 20).map((id) => `- ${escapeCalendarQMarkdown(visibleText(titles[id] || '(untitled)').slice(0, 120))} (${String(id).slice(0, 12)})`);
    // QORTEX-VNEXT P7: a duplicate proposal naming a keeper MERGES, so say so.
    if (kind === 'duplicate' && typeof input.keeperId === 'string' && input.keeperId) {
      const t = (id) => visibleText(titles[id] || '(untitled)').replace(/\s+/g, ' ').trim().slice(0, 80);
      const keeperTitle = t(input.keeperId);
      const dupTitles = ids.length === 1 ? `"${t(ids[0])}"` : `${ids.length} duplicates (${ids.slice(0, 3).map((id) => `"${t(id)}"`).join(', ')}${ids.length > 3 ? ', ...' : ''})`;
      const title = `${agentLabel} proposes: merge into "${keeperTitle}" and archive ${dupTitles}`;
      const bodyMd = `**${agentLabel}** proposes to **merge into** "${escapeCalendarQMarkdown(keeperTitle)}" (${String(input.keeperId).slice(0, 12)}) **and archive** ${ids.length} duplicate note${ids.length === 1 ? '' : 's'}.\n\n` +
        `${escapeCalendarQMarkdown(String(input.reason || '').slice(0, 400))}\n\n${lines.join('\n')}\n\n` +
        `Each duplicate's text is added to the end of "${escapeCalendarQMarkdown(keeperTitle)}" under a "Merged from" heading (skipped when that note already contains the text), then the duplicate is archived. ` +
        `Both are normal revisions, nothing is deleted, and both notes can be restored in NotesQ. ` +
        `If either note has changed since this was proposed, that duplicate is skipped. Confirm to merge, or deny to leave them as they are.`;
      return { targetId: [input.keeperId, ...ids].join(',').slice(0, 200), reason: String(input.reason || ''), title: title.slice(0, 300), bodyMd, timeout_ms: GARDEN_CARD_TIMEOUT_MS };
    }
    const title = `${agentLabel} proposes: archive ${ids.length} ${kind} note${ids.length === 1 ? '' : 's'}`;
    const bodyMd = `**${agentLabel}** proposes to **archive** ${ids.length} of your notes (${kind}).\n\n` +
      `${escapeCalendarQMarkdown(String(input.reason || '').slice(0, 400))}\n\n${lines.join('\n')}\n\n` +
      `Archiving only sets the archived flag. A revision is recorded, nothing is deleted, and each note can be restored in NotesQ. ` +
      `A note that has changed since this was proposed is skipped. Confirm to archive, or deny to leave them as they are.`;
    return { targetId: ids.join(',').slice(0, 200) || kind, reason: String(input.reason || ''), title, bodyMd, timeout_ms: GARDEN_CARD_TIMEOUT_MS };
  }

  // QORTEX-VNEXT P7: one card per tag batch, naming each note and the tags it
  // would gain (never note bodies).
  if (toolName === 'brain_tags_apply') {
    const ids = Array.isArray(input.noteIds) ? input.noteIds : [];
    const titles = input.titles && typeof input.titles === 'object' ? input.titles : {};
    const tags = input.tags && typeof input.tags === 'object' ? input.tags : {};
    const lines = ids.slice(0, 20).map((id) => {
      const t = Array.isArray(tags[id]) ? tags[id].map((x) => visibleText(x).slice(0, 64)).join(', ') : '';
      return `- ${escapeCalendarQMarkdown(visibleText(titles[id] || '(untitled)').slice(0, 120))} (${String(id).slice(0, 12)}): ${escapeCalendarQMarkdown(t)}`;
    });
    const title = `${agentLabel} proposes: add tags to ${ids.length} note${ids.length === 1 ? '' : 's'}`;
    const bodyMd = `**${agentLabel}** proposes to **add tags** to ${ids.length} of your untagged notes, using only tags you already use.\n\n${lines.join('\n')}\n\n` +
      `This only adds tags: no tag is removed or replaced, a revision is recorded and each note can be restored in NotesQ. ` +
      `A note that has changed since this was proposed is skipped. Confirm to add the tags, or deny to leave the notes as they are.`;
    return { targetId: ids.join(',').slice(0, 200) || 'tags', reason: `add tags to ${ids.length} note${ids.length === 1 ? '' : 's'}`, title, bodyMd, timeout_ms: GARDEN_CARD_TIMEOUT_MS };
  }

  // QUOXTRUST MF-2: backup_run / keeper_backup_create trigger a real backup
  // job. Same input shape ({backup_type, name, description, components}) for
  // both tools (org-scoped vs internal variants of the same KEEPER call).
  if (toolName === 'backup_run' || toolName === 'keeper_backup_create') {
    const type = input.backup_type || 'full';
    const label = input.name ? ` "${input.name}"` : '';
    const compText = type === 'selective' && Array.isArray(input.components) && input.components.length
      ? ` (components: ${input.components.join(', ')})`
      : '';
    const title = `${agentLabel} proposes: trigger a ${type} backup${label}`;
    const bodyMd = `**${agentLabel}** proposes to trigger a **${type}** backup${label}${compText}` +
      (input.description ? `\n\n${input.description}` : '') +
      `\n\nConfirm this proposal to run the backup, or deny it to reject the proposal.`;
    return { targetId: input.name || type, reason: input.description || '', title, bodyMd };
  }

  // QUOXTRUST MF-2: deploy_template deploys a QuoxFlow workflow (real nodes,
  // real edges, possibly a schedule trigger) from a known template — name the
  // template and any config overrides so the approver knows what would run.
  if (toolName === 'deploy_template') {
    const tpl = input.template || 'unknown template';
    const label = input.name ? ` named "${input.name}"` : '';
    let configText = '';
    try {
      if (input.config && Object.keys(input.config).length > 0) {
        configText = `\n\n**Config overrides:**\n\n\`\`\`json\n${JSON.stringify(input.config, null, 2).slice(0, 1200)}\n\`\`\`\n`;
      }
    } catch { configText = ''; }
    const title = `${agentLabel} proposes: deploy workflow template "${tpl}"${label}`;
    const bodyMd = `**${agentLabel}** proposes to deploy the **${tpl}** workflow template${label} into QuoxFlow.${configText}\n\n` +
      `Confirm this proposal to deploy the workflow, or deny it to reject the proposal.`;
    return { targetId: input.name || tpl, reason: tpl, title, bodyMd };
  }

  // AQ-9B L2-C2: calendar_event_create's input is ONLY {proposalId} — the
  // approver must see the canonical effect (title, exact local time + tz,
  // attendee emails, notify behaviour, target calendar) and the effectDigest
  // it is bound to, never a blind "approve proposalId X" card. Looked up
  // from the already-persisted proposal rather than carried on the tool
  // input itself, since the input is deliberately minimal.
  if (toolName === 'calendar_event_create') {
    let proposal = null;
    try {
      const { findOperationByProposalId } = require('./calendarq/proposals.js');
      const op = findOperationByProposalId(ctx.orgId, input.proposalId);
      proposal = op ? op.proposal : null;
    } catch { proposal = null; }
    const targetId = input.proposalId || 'unknown proposal';
    if (!proposal) {
      const title = `${agentLabel} proposes: create a calendar event (proposal not found)`;
      const bodyMd = `**${agentLabel}** proposes to create a calendar event from proposal \`${targetId}\`, but the proposal could not be loaded to show its details. Deny this and ask the agent to re-propose.`;
      return { targetId, reason: '', title, bodyMd };
    }
    const when = proposal.allDay
      ? `all day ${new Date(proposal.startTs).toISOString().slice(0, 10)}`
      : `${new Date(proposal.startTs).toISOString()} - ${new Date(proposal.endTs).toISOString()} (${proposal.timezone})`;
    // Escaped-for-markdown fields: every value below is agent/attacker-
    // controlled text (the title, attendee emails, visibility and
    // connectionId all ultimately trace back to proposal input) and gets
    // interpolated into bodyMd, a markdown string rendered verbatim by the
    // dashboard/inbox. See escapeCalendarQMarkdown above.
    const safeTitle = escapeCalendarQMarkdown(proposal.title);
    const safeConnectionId = escapeCalendarQMarkdown(proposal.connectionId);
    const safeVisibility = escapeCalendarQMarkdown(proposal.visibility);
    const attendeesText = proposal.attendees.length > 0
      ? proposal.attendees.map((a) => escapeCalendarQMarkdown(a.email)).join(', ')
      : '(none)';
    const notifyText = proposal.notifyPolicy === 'attendees' ? 'Attendees WILL be emailed an invite.' : 'No one will be notified.';
    const conflictText = (proposal.preconditions.knownOverlapKeys || []).length > 0
      ? `**Disclosed conflicts:** ${proposal.preconditions.knownOverlapKeys.length} overlapping event(s) at propose time.\n`
      : '';
    const title = `${agentLabel} proposes: create "${safeTitle}"`;
    const bodyMd = `**${agentLabel}** proposes to create a calendar event on \`${safeConnectionId}\`.\n\n` +
      `**Title:** ${safeTitle}\n` +
      `**When:** ${when}\n` +
      `**Attendees:** ${attendeesText}\n` +
      `**Notify:** ${notifyText}\n` +
      `**Visibility:** ${safeVisibility}\n` +
      conflictText +
      `**Effect digest:** \`${proposal.effectDigest}\`\n\n` +
      `Confirm to create exactly this event, or deny to reject the proposal. If the effect changes after you approve, execution refuses with effect_drift rather than silently creating something different.`;
    return { targetId, reason: proposal.title, title, bodyMd };
  }

  const verb = toolName === 'deny_request' ? 'deny' : 'approve';
  const targetId = input.approval_id || input.item_id || input.id || 'unknown';
  const reason = input.reason || input.comment || '';
  const title = `${agentLabel} proposes: ${verb} ${targetId}`;
  const bodyMd = `**${agentLabel}** proposes to **${verb}** \`${targetId}\`` +
    (reason ? ` (reason: ${reason})` : '') +
    `\n\nConfirm this proposal to execute the action, or deny it to reject the proposal.`;
  return { targetId, reason, title, bodyMd };
}

// BLAST-RADIUS-P3: how long checkStorePolicies waits for a reach resolution
// before giving up and failing closed. Deliberately short and separate from
// getCachedStaticReach's own ttlMs — this bounds the tool-call hot path, the
// ttl bounds cache freshness; they answer different questions.
const REACH_POLICY_TIMEOUT_MS = 3000;

function withReachTimeout(promise, ms) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`reach resolution timed out after ${ms}ms`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => clearTimeout(timer));
}

/**
 * True if a leaf condition node's `field` names a reach.* variable. Walks
 * AND/OR group nodes recursively (same shape conditionEvaluator.js's
 * evaluateCondition consumes).
 */
function conditionReferencesReach(condition) {
  if (!condition || typeof condition !== 'object') return false;
  if (Array.isArray(condition.conditions)) {
    return condition.conditions.some(conditionReferencesReach);
  }
  return typeof condition.field === 'string' && condition.field.startsWith('reach.');
}

/**
 * BLAST-RADIUS-P3: true if any enabled governance/safety deny|require_approval
 * policy in the given list has a condition referencing reach.*. Used to
 * decide whether checkStorePolicies needs to pay for a reach resolution at
 * all — orgs that never write a reach-based policy never pay for one.
 *
 * @param {object[]} policies
 * @returns {boolean}
 */
function policiesReferenceReach(policies) {
  if (!Array.isArray(policies)) return false;
  return policies.some((pol) => {
    if (!pol || pol.enabled === false) return false;
    if (pol.category !== 'governance' && pol.category !== 'safety') return false;
    if (pol.effect !== 'deny' && pol.effect !== 'require_approval') return false;
    return conditionReferencesReach(pol.conditions);
  });
}

/**
 * GOV-4: Check governance policies from the policy store.
 * Returns the first matching policy (highest priority), or null if none match.
 *
 * BLAST-RADIUS-P3: async now — when a policy references reach.* this
 * lazily resolves the calling agent's cached/witnessed static reach and
 * attaches it to the evaluation context as ctx._reach. FAIL-CLOSED: if that
 * resolution fails or times out, ctx._reach becomes { available: false },
 * and any deny|require_approval policy whose conditions reference reach.*
 * is treated as MATCHED regardless of what evaluateCondition would compute
 * from the missing fields — absence of knowledge must never assert safety.
 *
 * @param {string} toolName - Tool identifier
 * @param {object} input - The tool input
 * @param {object} ctx - Execution context (agentId, orgId)
 * @returns {Promise<{ policy: object|null, effect: string|null }>}
 */
async function checkStorePolicies(toolName, input, ctx = {}) {
  // No policy store WIRED at all (pre-init, or a deployment that runs without
  // the GOV-4 store). This is the ABSENCE of a configured dependency, not a
  // configured dependency FAILING, so it keeps the legacy allow posture. In the
  // running collector _voltDb is always set at boot (server.js setApprovalGateDb),
  // so this branch is effectively pre-init only. The T2 fail-closed case is a
  // store that IS wired and then errors — handled in the catch below.
  if (!_voltDb) return { policy: null, effect: null };

  try {
    const orgId = ctx.orgId || '__default__';
    const result = listPolicies(_voltDb, { org_id: orgId, enabled: true });
    if (!result.data || result.data.length === 0) return { policy: null, effect: null };

    if (policiesReferenceReach(result.data)) {
      try {
        const reach = await withReachTimeout(
          getCachedStaticReach(ctx.agentId, orgId),
          REACH_POLICY_TIMEOUT_MS
        );
        ctx._reach = { available: true, ...reach };
      } catch (_err) {
        ctx._reach = { available: false };
      }
    }

    const toolCtx = buildToolContext(toolName, input, ctx);

    // Policies are sorted by priority DESC from listPolicies
    for (const pol of result.data) {
      if (!pol.conditions) continue;
      // Only evaluate governance and safety policies for tool-level gating
      if (pol.category !== 'governance' && pol.category !== 'safety') continue;
      // Only care about deny and require_approval for tool gating
      if (pol.effect !== 'deny' && pol.effect !== 'require_approval') continue;

      // FAIL-CLOSED: reach resolution failed/timed out AND this specific
      // policy depends on reach.* — treat as a forced match rather than
      // letting evaluateCondition silently read `undefined` and return
      // false, which would be indistinguishable from "evaluated, no match".
      if (ctx._reach && ctx._reach.available === false && conditionReferencesReach(pol.conditions)) {
        console.warn(`[ApprovalGate] reach unavailable — failing closed on policy ${pol.id}`);
        return { policy: pol, effect: pol.effect };
      }

      if (evaluateCondition(pol.conditions, toolCtx)) {
        return { policy: pol, effect: pol.effect };
      }
    }

    return { policy: null, effect: null };
  } catch (err) {
    // QUOXTRUST T2: the store threw (locked/corrupt/schema error). Same as the
    // !_voltDb case above — we could not evaluate, so signal unavailable rather
    // than swallowing the error into a false "no rule -> allow".
    console.warn('[ApprovalGate] Store policy check failed:', err.message);
    return { policy: null, effect: null, unavailable: true };
  }
}

// QUOXTRUST T2 (D2): when the policy store is unavailable (checkStorePolicies
// returned { unavailable: true }) a caller must fail CLOSED for consequential
// tools. Safety is decided by a POSITIVE ALLOWLIST — a tool is safe to allow
// through an outage ONLY if its name matches toolDoctor's read-only suffix set
// (_status/_list/_get/_read/_search/...) AND contains no destructive verb
// (mirroring toolDoctor.classify's precedence: a destructive verb disqualifies
// even when a read-only suffix also matches). We reuse toolDoctor's own exported
// regexes rather than classify(), because classify() also requires a live
// executor def we don't have on this path. Everything else — destructive, or
// unrecognised/new — is NOT safe. Using an allowlist (never a denylist) means a
// newly-added tool with an unfamiliar name defaults to fail-closed under outage,
// so this gap cannot silently reappear as the tool surface grows. If the
// classifier itself cannot be loaded, fail closed.
function isSafeUnderPolicyOutage(toolName) {
  try {
    const { READ_ONLY, DESTRUCTIVE } = require('./toolDoctor');
    const name = String(toolName || '');
    if (DESTRUCTIVE.test(name)) return false;
    return READ_ONLY.test(name);
  } catch {
    return false;
  }
}

/**
 * Check if an action requires approval by testing against:
 * 1. GOV-4 store policies (governance + safety categories)
 * 2. Legacy QuoxFlow inline policy (fallback)
 *
 * @param {string} toolName - Tool identifier (e.g., 'proxmox_vm_action')
 * @param {object} input - The tool input to evaluate
 * @param {object} ctx - Execution context (agentId, orgId)
 * @returns {{ allowed: boolean, requiresApproval: boolean, approvalId?: string, reason?: string, error?: string }}
 */
async function checkApproval(toolName, input, ctx = {}) {
  // Per-agent identity gate, checked before GOV-4 store policies and the
  // legacy destructive-action check, since it does not depend on either
  // being configured. See AGENT_GATED_TOOLS above.
  //
  // P0b DEC-1 sandbox exception: the per-agent allowlist gate stays
  // UNCONDITIONAL (triage-q/bob/forge/concierge never resolve directly, sandbox
  // or not). Only the broader every-agent approval-RESOLUTION gate is bypassed,
  // and only under an ACTIVE SANDBOX GRANT: the auth service reports the
  // instance as disposable_test:true AND holding an unexpired test-approver
  // lease (DEC-4 + unhackability property 5, leased not latched) — both
  // whole-instance properties read server-side, NEVER from ctx or tool input,
  // since an agent able to set its own sandbox flag or lease could unlock its
  // own veto. Real instances are unchanged: the lookup fails safe to "locked".
  // Evaluated lazily so the hot path (ordinary tools, no resolution gate) never
  // makes the auth call.
  let agentGateApplies = isAgentGated(toolName, ctx) || settingsWriteNeedsCard(toolName, input, ctx) || browserActWriteNeedsCard(toolName, ctx);
  if (!agentGateApplies && isApprovalResolutionByAgent(toolName, ctx)) {
    const grantActive = await hasActiveSandboxApprovalGrant();
    agentGateApplies = !grantActive;
    if (grantActive) {
      // DEC-4 request/perform split: the agent only REQUESTED this
      // resolution; the collector PERFORMS it as the synthetic test-approver.
      // Rewriting the shared input object here, at the decision point, is
      // deliberate — the executor closure holds the same reference, so
      // whatever executes after this gate carries the synthetic principal and
      // the AGENT-DRIVEN-TEST-APPROVAL stamp, never an agent-chosen identity
      // (input.approver is agent-supplied and could name any human).
      const agentKey = String(ctx.agentId ?? '').trim().toLowerCase();
      input.approver = TEST_APPROVER_PRINCIPAL;
      if (toolName === 'deny_request') {
        input.reason = annotateTestApproval(input.reason, agentKey);
      } else {
        input.comment = annotateTestApproval(input.comment, agentKey);
      }
      console.log(`[ApprovalGate] sandbox grant active: performing ${toolName} as ${TEST_APPROVER_PRINCIPAL} (driven by agent ${agentKey})`);
    }
  }

  // CONTACTSQ P1: the standing-grant boundary. Evaluated server-side from the trusted
  // ctx (orgId, agentId) and the tool's own shape; the grant is recorded in a private
  // WeakMap keyed by this input OBJECT (contactsq/grants.js), so no input field can
  // name or claim one. No grant, over cap, or any error -> the proposal path below.
  if (agentGateApplies && CONTACTSQ_LEASE_TOOLS.has(toolName)) {
    try {
      const contactsGrants = require('./contactsq/grants.js');
      const grant = contactsGrants.coversToolCall(toolName, ctx.orgId, ctx.agentId, input);
      if (grant) {
        contactsGrants.reserve(input, grant, ctx.orgId, ctx.agentId);
        console.log(`[ApprovalGate] contactsq standing grant ${grant.id} covers ${toolName} by ${ctx.agentId} (org ${ctx.orgId})`);
        agentGateApplies = false;
      }
    } catch (e) {
      console.warn('[ApprovalGate] contactsq grant lookup failed (falling back to a proposal):', e && e.message);
    }
  }

  // CO-P4: the ContentQ standing-grant boundary, same shape as ContactsQ above. A grant an org admin made for exactly
  // this brand + channel + pillar covers the slot only when no always-ask rule fires (brand check not passed, a claim
  // or price, a first publish to that channel); lib/contentq/grants.js reserves it on this input OBJECT, so no input
  // field can name one. No grant or any error -> the card below.
  if (agentGateApplies && toolName === 'content_queue') {
    try {
      const contentGrants = require('./contentq/grants.js');
      const grant = await contentGrants.coversToolCall(ctx.orgId, input);
      if (grant) {
        contentGrants.reserve(input, grant);
        console.log(`[ApprovalGate] contentq standing grant ${grant.id} covers content_queue by ${ctx.agentId} (org ${ctx.orgId})`);
        agentGateApplies = false;
      }
    } catch (e) {
      console.warn('[ApprovalGate] contentq grant lookup failed (falling back to a proposal):', e && e.message);
    }
  }

  // APPROVAL-SPAM 4/6: the human driving this conversation asked for it, no
  // new outside content has been read since, and it is neither destructive nor
  // outward: their request is the approval. Only the per-agent propose gate is
  // skipped; org store policies below still apply.
  if (agentGateApplies && (AGENT_ALWAYS_PROPOSE_TOOLS.has(toolName) || isNotesqPropose(toolName, ctx))) {
    const human = directRequestAuthorizes(toolName, input, ctx);
    if (human) {
      console.log(`[ApprovalGate] direct request: ${toolName} by ${ctx.agentId || '?'} authorized by human ${human.userId} driving conversation ${String(ctx.conversationId || ctx.session_id).slice(0, 40)} (org ${human.orgId})${human.viaDelegation ? ` via delegation ${human.viaDelegation.parent_agent} -> ${human.viaDelegation.child_agent} (invocation ${human.viaDelegation.invocation_id}, turn ${String(human.viaDelegation.turn_id || '').slice(0, 40)})` : ''}`);
      witnessDirectRequest(toolName, ctx, human);
      agentGateApplies = false;
    }
  }

  if (agentGateApplies) {
    const proposal = buildAgentGateProposal(toolName, input, ctx);
    // #625: fold the caller's reason/related-to into the card body so no human
    // approves blind, uniformly across every gated tool.
    proposal.bodyMd = appendRehearsalContext(appendRequestContext(proposal.bodyMd, input), input, ctx);
    try {
      const approval = await createApprovalRequest(toolName, input, {
        // F3 (first .131 drive, 2026-08-15): QuoxFlow's create schema
        // REQUIRES trigger.policyId/ruleId/condition as strings
        // (quoxflow approvals.ts:45-50). The previous
        // `{ agentGate: ctx.agentId }` 400'd on every call, so the
        // propose-not-resolve fallback never surfaced a proposal to a
        // human: fail-closed but un-approvable, the same class of bug the
        // entity-metadata branch hit in AGENT-OVERHAUL phase 7. The agent
        // identity now rides in trigger.context.
        trigger: {
          policyId: 'agent-propose-only-gate',
          ruleId: 'agent-gate',
          condition: `agent '${ctx.agentId}' proposed ${toolName}; a human must confirm`,
          context: { agentGate: String(ctx.agentId ?? '') },
        },
        approvers: ['admin'],
        // A tool may ask for a longer window (the overnight gardener: GARDEN_CARD_TIMEOUT_MS); default 1 hour.
        timeout_ms: proposal.timeout_ms || 3600000,
        title: proposal.title,
        bodyMd: proposal.bodyMd,
        targetId: proposal.targetId,
        reason: proposal.reason,
        // Resolved-target cards (id-only tools): the human-readable what + risk ride with the card.
        ...(proposal.what ? { what: proposal.what } : {}),
        ...(proposal.risk ? { risk: proposal.risk } : {}),
        ...(proposal.access ? { access: proposal.access } : {}),
        // A describer's typed card data (AQ-9H: commitments carry principal_user_id). Spread first at the mint,
        // so it can never overwrite type/toolName.
        ...(proposal.payloadExtra && typeof proposal.payloadExtra === 'object' ? { payloadExtra: proposal.payloadExtra } : {}),
      }, ctx.orgId, ctx);
      return {
        allowed: false,
        requiresApproval: true,
        approvalId: approval.id,
        reason: `${ctx.agentId} proposed this action; a human must confirm before it executes.`,
      };
    } catch (err) {
      console.warn('[ApprovalGate] Agent-gate approval creation failed:', err.message);
      // F3 caveat (first .131 drive): a surfacing failure is NOT a creation
      // failure. When the inbox mint fails (e.g. a memberless org has no
      // assignable admin) the approval WAS filed in QuoxFlow and will
      // self-expire; reporting "could not be created" sent the tester
      // chasing the wrong bug. Fail closed either way, but say what
      // actually happened.
      const surfacing = String(err.message || '').startsWith('approval_surfacing_failed');
      // AQ-9H LADON (VULCAN 2026-11-30): auth answers 409 when it deliberately refuses to file a card (a promise card
      // whose principal is not a current member). Say that plain reason, not the generic "assignable admin" hint.
      const refusedToFile = /inbox mint failed: auth 409 \(([^)]+)\)/.exec(String(err.message || ''));
      return {
        allowed: false,
        requiresApproval: false,
        error: surfacing
          ? `Proposal filed in QuoxFlow but could not be surfaced to a human inbox: ${err.message}`
          : `Failed to create approval proposal: ${err.message}`,
        reason: refusedToFile
          ? `Agent-gated action blocked and not filed for approval: ${refusedToFile[1]}`
          : surfacing
          ? 'Agent-gated action blocked; the proposal exists in QuoxFlow but no human-visible inbox item could be minted (check the org has an assignable admin). It will self-expire.'
          : 'Agent-gated action blocked; approval proposal could not be created.',
      };
    }
  }

  // AGENT-OVERHAUL-2 FIX 2 — entity tool static requiresApproval metadata.
  // Entity tools (loaded via entityToolLoader.js from src/config/entities/
  // tools/*.json) can declare requiresApproval:true on the tool itself.
  // Unlike GOV-4 store policies and the legacy destructive-action check
  // below (both optional/config-driven), a tool statically marked
  // requiresApproval in its own definition must always gate — it must not
  // silently execute just because no org happens to have configured a
  // matching policy. Checked unconditionally, same as the agent-identity
  // gate above (ctx._entityRequiresApproval is set only by
  // entityToolLoader.js's executor wrapper, never by caller input).
  // VULCAN fork (a): an entity tool in DIRECT_REQUEST_OK_TOOLS (alerts_silence) honours a person's own direct ask,
  // exactly as its native twin does above: only the entity card is skipped, and org store policies below still apply.
  // directRequestAuthorizes keeps every other caller on the card.
  let entityDirect = false;
  if (ctx._entityRequiresApproval && DIRECT_REQUEST_OK_TOOLS.has(toolName)) {
    const human = directRequestAuthorizes(toolName, input, ctx);
    if (human) {
      console.log(`[ApprovalGate] direct request: ${toolName} (entity requiresApproval) by ${ctx.agentId || '?'} authorized by human ${human.userId} driving conversation ${String(ctx.conversationId || ctx.session_id).slice(0, 40)} (org ${human.orgId})${human.viaDelegation ? ` via delegation ${human.viaDelegation.parent_agent} -> ${human.viaDelegation.child_agent} (invocation ${human.viaDelegation.invocation_id}, turn ${String(human.viaDelegation.turn_id || '').slice(0, 40)})` : ''}`);
      witnessDirectRequest(toolName, ctx, human);
      entityDirect = true;
    }
  }
  if (ctx._entityRequiresApproval && !entityDirect) {
    try {
      const approval = await createApprovalRequest(toolName, input, {
        // QuoxFlow /approvals requires trigger.policyId/ruleId/condition
        // (strings). The entity-metadata path previously sent only
        // {entityMetadata, defconLevel}, so QuoxFlow 400'd and the proposal
        // never reached a human — fail-closed but un-approvable. Supply the
        // required synthetic fields so entity requiresApproval tools file a
        // real, approvable proposal (AGENT-OVERHAUL phase 7).
        trigger: {
          policyId: 'entity-metadata-requires-approval',
          ruleId: 'entity-requires-approval',
          condition: `${toolName}.requiresApproval === true`,
          entityMetadata: 'requiresApproval',
          defconLevel: ctx._entityDefconLevel || null,
        },
        approvers: ['admin', 'group:infrastructure'],
        timeout_ms: 3600000,
      }, ctx.orgId, ctx);
      return {
        allowed: false,
        requiresApproval: true,
        approvalId: approval.id,
        reason: `${toolName} is marked requiresApproval in its entity definition; a human must approve before it executes.`,
      };
    } catch (err) {
      console.warn('[ApprovalGate] Entity-metadata approval creation failed:', err.message);
      // Fail closed: an entity tool marked requiresApproval must never fall
      // through to direct execution just because the approval mint failed.
      return {
        allowed: false,
        requiresApproval: false,
        error: `Failed to create approval proposal: ${err.message}`,
        reason: 'Entity tool requires approval; approval proposal could not be created.',
      };
    }
  }

  // LI-OVERHAUL P4 — connector tool static requiresApproval metadata. Same
  // contract as the entity branch above: a connector tool that declares
  // requiresApproval:true in its own definition (linkedin publish_post /
  // create_comment first) must ALWAYS gate, never silently execute because no
  // org happens to have a matching policy. ctx._connectorRequiresApproval is
  // set only by the bridge choke (connectors/bridge.js executeConnectorTool),
  // never by caller input. Fail closed on a failed mint.
  if (ctx._connectorRequiresApproval) {
    try {
      // P9: the connector tool's own approvalCard (title/bodyMd/payloadExtra,
      // built at the bridge choke) shapes the human-facing inbox item; the
      // synthetic trigger fields below stay the QuoxFlow contract either way.
      const card = ctx._connectorApprovalCard || null;
      const approval = await createApprovalRequest(toolName, input, {
        ...(card?.title ? { title: card.title } : {}),
        ...(card?.bodyMd ? { bodyMd: card.bodyMd } : {}),
        ...(card?.payloadExtra ? { payloadExtra: card.payloadExtra } : {}),
        trigger: {
          policyId: 'connector-tool-requires-approval',
          ruleId: 'connector-requires-approval',
          condition: `${toolName}.requiresApproval === true`,
          entityMetadata: 'requiresApproval',
          defconLevel: null,
        },
        approvers: ['admin', 'group:infrastructure'],
        timeout_ms: 3600000,
      }, ctx.orgId, ctx);
      return {
        allowed: false,
        requiresApproval: true,
        approvalId: approval.id,
        inboxItemId: approval.inbox_item_id || null,
        reason: `${toolName} is marked requiresApproval in its connector definition; a human must approve before it executes.`,
      };
    } catch (err) {
      console.warn('[ApprovalGate] Connector-metadata approval creation failed:', err.message);
      return {
        allowed: false,
        requiresApproval: false,
        error: `Failed to create approval proposal: ${err.message}`,
        reason: 'Connector tool requires approval; approval proposal could not be created.',
      };
    }
  }

  // quox#556 — agent_tool_assignments.access_mode. Per-agent, per-tool
  // control, CRUD-editable in auth (services/auth/routes/agents.js), was
  // stored but never read here: setting a tool to 'with_approval' on one
  // agent's assignment gated nothing. Checked unconditionally, same
  // discipline as the entity/connector static-metadata gates above — an org
  // admin's per-agent override must not depend on the tool's own JSON
  // definition or on an org happening to have a matching GOV-4 policy.
  // ADDITIVE ONLY: this block is unreachable once an earlier gate above has
  // already returned requiresApproval:true, so it can only ever ADD a gate,
  // never clear or downgrade one. access_mode 'full' (or no DB assignment at
  // all — hardcoded-only tools) falls straight through, unchanged.
  // TODO(#556 follow-up): 'read_only' write-blocking is a separate,
  // non-HITL enforcement and is intentionally NOT handled here.
  //
  // quox#556 SECOND fail-open, closed 2026-09-25: getAccessModeForAgentTool
  // used to return null (== "no assignment", falls through unchanged) both
  // when a tool genuinely had no override AND when the underlying auth DB
  // lookup itself failed — indistinguishable, and the failure result was
  // cached for DB_TOOL_CACHE_TTL (60s), so an auth-service blip silently
  // stopped enforcing a real 'with_approval' override for up to 60s per
  // agent, re-armed by every subsequent blip. getAccessModeForAgentTool now
  // returns the sentinel 'unknown' on a DB-lookup failure (never cached);
  // 'unknown' is treated the SAME as 'with_approval' below — fail closed —
  // while a genuine no-assignment ('full'/null from a SUCCESSFUL lookup)
  // still falls through unchanged, so this is additive only, same as the
  // rest of this block.
  // QUOX-SECURITY: refuse an out-of-scope, unverified or over-ceiling engagement request BEFORE the
  // access_mode approval below can mint a card, so a human is never asked to approve a scan that policy
  // forbids outright. Refusal only: an allowed decision falls through to every gate below unchanged (the
  // full engagement block further down still handles its own approval tier), and a policy-check error
  // blocks closed exactly as it does there.
  if (ctx._securityEngagement) {
    const { checkEngagementPolicy } = require('./securityEngagement.js');
    const { engagementId, orgId: engOrgId, targetValue, capabilityRisk } = ctx._securityEngagement;
    let early;
    try {
      early = checkEngagementPolicy({ engagementId, orgId: engOrgId, targetValue, capabilityRisk }, { db: _securityDb });
    } catch (err) {
      return {
        allowed: false,
        requiresApproval: false,
        error: `Engagement policy check failed: ${err.message}`,
        reason: 'Security engagement policy check errored; blocked closed.',
      };
    }
    if (!early.allowed) return { allowed: false, requiresApproval: false, reason: early.reason };
  }

  try {
    const { getAccessModeForAgentTool } = require('./agentTools.js');
    // Same normalization as isAgentGated/isApprovalResolutionByAgent above —
    // String()+trim()+toLowerCase() so a non-string, padded, or mixed-case
    // ctx.agentId can never dodge this gate the way a bare lookup would.
    const agentKey = String(ctx.agentId ?? '').trim().toLowerCase();
    const accessMode = await getAccessModeForAgentTool(agentKey, toolName, ctx.orgId || null);
    if (accessMode === 'with_approval' || accessMode === 'unknown') {
      const isUnknown = accessMode === 'unknown';
      const approval = await createApprovalRequest(toolName, input, {
        trigger: {
          policyId: 'agent-tool-assignment-access-mode',
          ruleId: isUnknown ? 'access-mode-unknown-dblookup-failed' : 'access-mode-with-approval',
          condition: isUnknown
            ? `agent_tool_assignments lookup failed for agent '${ctx.agentId}' on ${toolName}; access_mode unknown, blocked closed`
            : `agent_tool_assignments.access_mode === 'with_approval' for agent '${ctx.agentId}' on ${toolName}`,
        },
        approvers: ['admin', 'group:infrastructure'],
        timeout_ms: 3600000,
      }, ctx.orgId, ctx);
      return {
        allowed: false,
        requiresApproval: true,
        approvalId: approval.id,
        inboxItemId: approval.inbox_item_id || null,
        reason: isUnknown
          ? `${toolName}'s access_mode could not be resolved for ${ctx.agentId} (auth-service lookup failed); blocked closed and a human must approve.`
          : `${toolName} is set to 'with_approval' for ${ctx.agentId}; a human must approve before it executes.`,
      };
    }
  } catch (err) {
    console.warn('[ApprovalGate] access_mode lookup/approval creation failed:', err.message);
    return {
      allowed: false,
      requiresApproval: false,
      error: `Failed to check/create access_mode approval: ${err.message}`,
      reason: 'access_mode lookup or approval proposal creation failed; blocked closed.',
    };
  }

  // QUOX-SECURITY Phase 0: engagement-scope pre-check. Set only when a
  // caller is executing a capability under an active security engagement
  // (ctx._securityEngagement = {engagementId, orgId, targetValue,
  // capabilityRisk}, wired by a future Phase 1 capability-executor, never
  // by caller input directly — same discipline as ctx._entityRequiresApproval
  // above). Checked unconditionally, before the optional/config-driven GOV-4
  // and legacy gates below, since an out-of-scope or unverified target must
  // never even reach those. This gate only narrows access relative to the
  // gates below, it never grants access those gates would otherwise deny.
  if (ctx._securityEngagement) {
    const { checkEngagementPolicy } = require('./securityEngagement.js');
    const { engagementId, orgId: engOrgId, targetValue, capabilityRisk } = ctx._securityEngagement;
    let decision;
    try {
      decision = checkEngagementPolicy(
        { engagementId, orgId: engOrgId, targetValue, capabilityRisk },
        { db: _securityDb }
      );
    } catch (err) {
      // Fail closed: a policy-check error (malformed capabilityRisk, a
      // caller bug, no security.db wired) must never fall through to
      // direct execution.
      return {
        allowed: false,
        requiresApproval: false,
        error: `Engagement policy check failed: ${err.message}`,
        reason: 'Security engagement policy check errored; blocked closed.',
      };
    }

    if (!decision.allowed) {
      // Blocked regardless of whether it would also need approval once
      // unblocked — report the actual blocking reason, never a false
      // approval prompt for something that cannot run yet.
      return { allowed: false, requiresApproval: false, reason: decision.reason };
    }
    if (decision.requiresApproval) {
      try {
        const approval = await createApprovalRequest(toolName, input, {
          trigger: {
            policyId: 'security-engagement-risk-tier',
            ruleId: 'engagement-requires-approval',
            condition: 'capabilityRisk >= intrusive',
            engagementId,
            targetValue,
            capabilityRisk,
          },
          approvers: ['admin', 'group:security'],
          timeout_ms: 3600000,
        }, engOrgId, ctx);
        return {
          allowed: false,
          requiresApproval: true,
          approvalId: approval.id,
          reason: `Capability risk "${capabilityRisk}" against engagement ${engagementId} requires approval before it executes.`,
        };
      } catch (err) {
        console.warn('[ApprovalGate] Security-engagement approval creation failed:', err.message);
        return {
          allowed: false,
          requiresApproval: false,
          error: `Failed to create approval proposal: ${err.message}`,
          reason: 'Security engagement requires approval; approval proposal could not be created.',
        };
      }
    }
    // decision.allowed && !decision.requiresApproval: fall through to the
    // gates below, which still apply on top of this one.
  }

  // GOV-4: Check store policies first (always, regardless of APPROVAL_ENABLED)
  const storeResult = await checkStorePolicies(toolName, input, ctx);
  if (storeResult.policy) {
    if (storeResult.effect === 'deny') {
      return {
        allowed: false,
        requiresApproval: false,
        reason: storeResult.policy.reason || `Denied by policy: ${storeResult.policy.name}`,
        policyId: storeResult.policy.id,
      };
    }
    if (storeResult.effect === 'require_approval') {
      // Use the bastion approval system for creating approval requests
      try {
        const approval = await createApprovalRequest(toolName, input, {
          // F3 sibling: this branch carried policyId but not the ruleId and
          // condition strings QuoxFlow's schema also requires, so a
          // configured require_approval store policy 400'd at proposal time
          // and fell through the catch below toward the legacy path.
          trigger: {
            policyId: storeResult.policy.id,
            ruleId: 'store-policy-require-approval',
            condition: `policy '${storeResult.policy.name}' (${storeResult.policy.id}) matched ${toolName}`,
            context: { policyName: storeResult.policy.name },
          },
          approvers: ['admin', 'group:infrastructure'],
          timeout_ms: 3600000,
        }, ctx.orgId, ctx);
        return {
          allowed: false,
          requiresApproval: true,
          approvalId: approval.id,
          reason: storeResult.policy.reason || `Requires approval per policy: ${storeResult.policy.name}`,
          policyId: storeResult.policy.id,
        };
      } catch (err) {
        // QUOXTRUST T2 (D2) — FAIL CLOSED. This branch means a GOV-4 policy
        // MATCHED require_approval; the mint failing (e.g. approvals service down)
        // must NOT downgrade a matched approval requirement to "allowed". The old
        // "fall through to legacy check" here was a live fail-OPEN: for a
        // NON-destructive tool the legacy path early-returned allowed:true, so a
        // matched require_approval policy + approvals outage let the effect run
        // unapproved (hit every withApprovalGate consumer via checkApproval).
        // Mirror the store-unavailable block below: hold closed, never fall through.
        console.warn(`[ApprovalGate] require_approval policy '${storeResult.policy.name}' matched but approval mint failed for ${toolName} (blocking closed): ${err.message}`);
        return {
          allowed: false,
          requiresApproval: false,
          error: `Approval required by policy '${storeResult.policy.name}' but could not be surfaced: ${err.message}`,
          reason: storeResult.policy.reason
            || `Requires approval per policy '${storeResult.policy.name}'; blocked (fail-closed) because the approval could not be created.`,
          policyId: storeResult.policy.id,
        };
      }
    }
  }

  // QUOXTRUST T2 (D2): the store could NOT be consulted (unavailable), which is
  // not the same as "no matching rule". Fail closed for consequential tools —
  // hold for human approval, exactly like a require_approval policy — rather
  // than sailing through the legacy early-returns below. AVAILABILITY TRADEOFF:
  // while the policy store is down, every non-read tool is gated for approval,
  // the same accepted tradeoff as the access_mode (~:848) and legacy-catch
  // (~:1095) fail-closed paths. Read-only tools stay available (allowlist).
  if (storeResult.unavailable && !isSafeUnderPolicyOutage(toolName)) {
    try {
      const approval = await createApprovalRequest(toolName, input, {
        trigger: {
          policyId: 'store-unavailable',
          ruleId: 'quoxtrust-t2-store-unavailable-fail-closed',
          condition: `governance policy store unavailable while gating ${toolName}`,
        },
        approvers: ['admin', 'group:infrastructure'],
        timeout_ms: 3600000,
      }, ctx.orgId, ctx);
      return {
        allowed: false,
        requiresApproval: true,
        approvalId: approval.id,
        reason: `Governance policy store unavailable; ${toolName} requires human approval (fail-closed).`,
      };
    } catch (err) {
      console.warn(`[ApprovalGate] store unavailable and approval mint failed for ${toolName} (blocking closed): ${err.message}`);
      return {
        allowed: false,
        requiresApproval: false,
        error: `Policy store unavailable and approval could not be surfaced: ${err.message}`,
        reason: `Governance policy store unavailable; ${toolName} blocked (fail-closed).`,
      };
    }
  }

  // Legacy: QuoxFlow-based approval (only if the flag resolves on for this org)
  if (!isApprovalEnabled(ctx.orgId)) {
    return { allowed: true, requiresApproval: false };
  }

  // Only gate destructive actions via legacy path
  if (!DESTRUCTIVE_ACTIONS.has(input.action)) {
    return { allowed: true, requiresApproval: false };
  }

  try {
    // Test against the inline Proxmox policy
    const policy = buildProxmoxPolicy(input);
    const result = await quoxflowFetch('/policies/test', {
      method: 'POST',
      body: JSON.stringify({
        policy,
        input,
        variables: { toolName },
      }),
    }, ctx.orgId);

    if (!result) {
      return { allowed: true, requiresApproval: false };
    }

    if (result.decision === 'deny') {
      return {
        allowed: false,
        requiresApproval: false,
        reason: result.reason || 'Action denied by policy',
      };
    }

    if (result.decision === 'pending_approval') {
      // Fail CLOSED on approval-creation/surfacing errors, same discipline
      // as the outer catch below (quox#556 residual fix) — once policy has
      // said pending_approval, an error minting or surfacing that approval
      // must never fall through to open.
      let approval;
      try {
        approval = await createApprovalRequest(toolName, input, result.pendingApproval, ctx.orgId, ctx);
      } catch (err) {
        console.warn('[ApprovalGate] approval creation/surfacing failed on destructive path (blocking closed):', err.message);
        return {
          allowed: false,
          requiresApproval: false,
          error: `Failed to create approval request: ${err.message}`,
          reason: 'Action requires approval; the approval request could not be surfaced to a human. Blocked.',
        };
      }
      return {
        allowed: false,
        requiresApproval: true,
        approvalId: approval.id,
        reason: `Action requires approval. Approval ID: ${approval.id}`,
      };
    }

    return { allowed: true, requiresApproval: false };
  } catch (err) {
    // quox#556 residual fix (2026-09-25): this branch used to ALLOW the
    // destructive action through on ANY error reaching this point —
    // QuoxFlow unreachable, timed out, or erroring — logged as "allowing
    // action". That is the exact fail-open the access_mode gate above
    // (~line 848) and the pending_approval branch above already refuse to
    // repeat. We only reach this catch for DESTRUCTIVE actions (see the
    // DESTRUCTIVE_ACTIONS.has(input.action) guard above this try), so
    // failing closed here can never block a safe/non-destructive action —
    // only the error/unreachable-dependency case flips from allow to block.
    //
    // AVAILABILITY TRADEOFF: while the legacy QuoxFlow policy-check
    // dependency is down or erroring, destructive Proxmox actions (stop,
    // reboot, shutdown, remove, delete, kill) are now BLOCKED rather than
    // allowed through. That is the correct security direction (a policy
    // outage must not silently unlock destructive ops) but it does mean a
    // QuoxFlow outage now blocks destructive actions that would previously
    // have proceeded unchecked.
    console.error('[ApprovalGate] QuoxFlow check failed, blocking closed (quox#556):', err.message);
    return {
      allowed: false,
      requiresApproval: false,
      error: `Approval check failed: ${err.message}`,
      reason: 'QuoxFlow policy check unreachable or errored for a destructive action; blocked closed (quox#556).',
    };
  }
}

/**
 * Build an inline Proxmox policy for testing.
 * This is the policy definition sent to QuoxFlow's /policies/test endpoint.
 */
function buildProxmoxPolicy(input) {
  return {
    id: 'proxmox-destructive-actions',
    name: 'Proxmox Destructive Action Approval',
    version: '1.0',
    scope: { nodeTypes: ['*'] },
    rules: [
      {
        id: 'require-approval-destructive',
        name: `Require approval for ${input.action}`,
        condition: `\${input.action === 'stop' || input.action === 'reboot' || input.action === 'shutdown'}`,
        action: {
          type: 'require_approval',
          approvers: ['admin', 'group:infrastructure'],
          timeout_ms: 3600000,
        },
        message: `${input.action} action on ${input.type || 'qemu'}/${input.vmid} at ${input.node} requires approval`,
      },
      {
        id: 'allow-safe',
        name: 'Allow non-destructive actions',
        condition: 'true',
        action: { type: 'allow' },
      },
    ],
    enabled: true,
    priority: 100,
  };
}

/**
 * Create an approval request in QuoxFlow.
 *
 * HITL approve→execute bridge: once QuoxFlow confirms the approval request,
 * this also mints a crypto-random resume_token + a resumable `pending` row
 * in toolApprovalStore (so a human approval can actually re-execute the
 * gated tool call), and best-effort mints an inbox item on the auth service
 * carrying the approval id as aee_correlation_id. Both are non-fatal: a
 * failure here never blocks the approval request itself — it just means the
 * legacy `_approvalId` poll path in withApprovalGate is the only way to
 * resume, and/or no inbox item exists for a human to act on.
 *
 * @param {string} toolName
 * @param {object} input
 * @param {object} pendingApproval - From policy evaluation result
 * @param {string} [orgId] - Org context the approval gate is operating under
 * @param {object} [ctx] - Execution context (agentId, userId) — needed to persist the resumable row
 * @returns {Promise<object>} The created approval request
 */
async function createApprovalRequest(toolName, input, pendingApproval, orgId = null, ctx = {}) {
  // QUOXON 2026-10-29: a PROOF turn files no approval. The engine's read cases once left a real ssh_exec card on the owner
  // (a delegated specialist's hold); --no-holds only skipped expect_hold cases. Refuse before anything is filed or minted so
  // the call fails and nobody is paged. The flag only ever restricts (set by the requester on its own turn).
  {
    const _conv = ctx?.conversationId || ctx?.session_id || ctx?.sessionId || null;
    const _turn = _conv && orgId ? approvalTurnContext.getTurn(_conv, orgId) : null;
    if (_turn && _turn.proofTurn === true) {
      throw new Error(`approval_refused_proof_turn: this is a proof run, so ${toolName} was not held for approval and did not run. Nothing was filed.`);
    }
  }
  // BROWSERQ-P2 S7 (PHASE2_DESIGN section 4, D2-2): a browser write's card shows its resolved target and the
  // approval binds it. The target is described read-only under the verified org, and the input that is stored
  // (and so approved and replayed) is pinned to the resolved ref + revision: a target that goes stale or changes
  // after approval fails stale_ref and asks again, never re-targets. Throws (before anything is filed) when the
  // target cannot be bound.
  let browserTarget = null;
  let browserTraceRef = null;
  {
    const bat = require('./browserApprovalTarget.js');
    if (bat.BROWSER_TARGET_WRITES.has(toolName)) {
      const bound = await bat.bindApprovalTarget(toolName, input, { orgId, agentId: ctx?.agentId, userId: ctx?.userId });
      input = bound.input; // a copy: the caller's object is never mutated
      browserTarget = bound.browser_target;
      browserTraceRef = bound.trace_ref;
    }
  }
  // APPROVAL-SPAM 2/6 (owner yes 2026-10-03): the same command proposed again
  // in the same conversation (often by a delegated agent re-trying what its
  // parent already asked for) reuses the pending approval instead of minting a
  // second card. One card, one decision; approving it resumes the original.
  try {
    const _stripped = { ...input }; delete _stripped._approvalId; delete _stripped._resumeToken;
    const dup = toolApprovalStore.findPendingDuplicate({
      org_id: orgId, tool_name: toolName, input_json: JSON.stringify(_stripped),
      conversation_id: ctx?.conversationId || ctx?.session_id || null,
    });
    if (dup) {
      console.log(`[ApprovalGate] dedupe: ${toolName} by ${ctx?.agentId || '?'} reuses pending approval ${dup.approval_id}`);
      return { id: dup.approval_id, deduplicated: true };
    }
  } catch (e) {
    // A failed lookup must never block an approval from being created.
    console.warn('[ApprovalGate] dedupe lookup failed (creating a fresh approval):', e && e.message);
  }
  // NQ-KUMA: identical pending kuma writes join one card across routes (chat, `quox agent exec`, another session),
  // on the policy-layer path as well as the in-tool gate (which dedupes in lib/uptimeKuma/kumaDedupe.js).
  if (typeof toolName === 'string' && toolName.startsWith('kuma_')) {
    try {
      const _s = { ...input }; delete _s._approvalId; delete _s._resumeToken;
      const dup = toolApprovalStore.findPendingDuplicateOrgWide({ org_id: orgId, tool_name: toolName, input_json: JSON.stringify(_s) });
      if (dup) {
        console.log(`[ApprovalGate] dedupe: ${toolName} reuses pending approval ${dup.approval_id} (org-wide)`);
        return { id: dup.approval_id, deduplicated: true };
      }
    } catch (e) {
      console.warn('[ApprovalGate] kuma dedupe lookup failed (creating a fresh approval):', e && e.message);
    }
  }
  const request = {
    correlationId: `approval-${toolName}-${Date.now()}`,
    workflowId: 'native-tool-execution',
    workflowName: `Native Tool: ${toolName}`,
    executionId: `exec-${Date.now()}`,
    nodeId: toolName,
    trigger: pendingApproval?.trigger || {
      policyId: 'proxmox-destructive-actions',
      ruleId: 'require-approval-destructive',
      condition: `action === '${input.action}'`,
    },
    approvers: pendingApproval?.approvers || ['admin', 'group:infrastructure'],
    timeoutMs: pendingApproval?.timeout_ms || 3600000,
    metadata: {
      toolName,
      action: input.action,
      vmid: input.vmid,
      node: input.node,
      type: input.type || 'qemu',
      // Agent-gated proposals (e.g. TRIAGE-Q approve/deny) carry the target
      // item id + the reason the agent gave, so the human confirming it has
      // the same context. Absent for non-gated tool calls.
      target_id: pendingApproval?.targetId ?? input.approval_id ?? undefined,
      reason: pendingApproval?.reason ?? input.reason ?? input.comment ?? undefined,
      proposedBy: ctx?.agentId ?? undefined,
      requestedAt: new Date().toISOString(),
      // TRUST-PROOF twin-item fix (FND_01M2XM4SJH...): this gate mints the
      // human-facing inbox item itself (the resumable native_tool_approval
      // shape below), so QuoxFlow's onApprovalCreated hook must NOT mint a
      // second, dead twin for the same approval.
      suppress_inbox: true,
    },
  };
  if (browserTarget) {
    request.metadata.browser_target = browserTarget;
    request.metadata.trace_ref = browserTraceRef;
  }

  // BLAST-RADIUS-P1: computed blast-radius summary, attached BEFORE the
  // QuoxFlow POST so it's carried in request.metadata.reach as well as the
  // inbox mint below. Dark until server.js wires setReachEvaluator(); org
  // opt-out via REACH_BANDS_ON_APPROVALS. try/caught on top of
  // computeActionRadius's own never-throws contract — this gate's whole
  // point is that an approval is ALWAYS created, reach summary or not.
  let reach = null;
  if (reachEvaluator && isReachBandsEnabled(orgId)) {
    try {
      // BLAST-RADIUS-P2: pass the approval's own correlationId through so the
      // witnessed quox.reach.evaluate envelope for this evaluation shares the
      // same corr as the approval request itself (request.correlationId,
      // minted above), rather than a synthetic one.
      reach = await reachEvaluator({ toolName, input, agentId: ctx?.agentId, orgId, correlationId: request.correlationId });
    } catch (e) {
      reach = { status: 'unavailable', error: (e && e.message) || String(e) };
    }
  }
  if (reach) {
    request.metadata.reach = reach;
  }

  // HITL-CONTEXT (owner 2026-10-07): who is asking, on whose behalf, why, how,
  // and what stopped it, captured NOW and persisted with the item so the card
  // still reads hours later. Best-effort: a context failure never blocks the
  // approval (the gate's whole point is that an approval is ALWAYS created).
  let approvalContext = null;
  try {
    const conv = ctx?.conversationId || ctx?.session_id || ctx?.sessionId || null;
    const turn = conv ? approvalTurnContext.getTurn(conv, orgId) : null;
    // A bare user id on the card is useless to the approver: resolve the
    // display name (auth lookup, cached, best-effort). The id stays in the
    // stored context (requested_by.caller.user_id).
    let ctxForCard = ctx;
    const uid = ctx?.holderUserId || ctx?.userId;
    if (uid && !ctx?.userName) {
      const dn = await resolveUserDisplayName(orgId, uid);
      if (dn) ctxForCard = { ...ctx, userName: dn };
    }
    approvalContext = buildApprovalContext({
      toolName, input, pendingApproval, ctx: ctxForCard, turn, reach,
      fallbackAsk: conv ? directRequestRegistry.askFor(conv, orgId) : null, // APPROVAL-WWWH: the human's own words when the turn registry has none
      delegationChainFor: approvalTurnContext.delegationChainFor,
    });
    request.metadata.approval_context = approvalContext;
  } catch (e) {
    console.warn('[ApprovalGate] approval context build failed (continuing without it):', e && e.message);
  }

  // APPROVAL-WHAT (2026-10-15 live HIGH): the item must say what will happen and to what. Built from the
  // tool input; throws approval_undescribed (before anything is filed) when it cannot.
  const what = describeApprovalWhat({ toolName, input, pendingApproval });
  const whatCheck = checkWhat(what);
  if (!whatCheck.ok) throw new Error(`approval_undescribed: ${whatCheck.error} (refused before anything was filed)`);
  request.metadata.what = what;

  // VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: the Bastion grant scope this card authorises, derived from
  // EXACTLY the input persisted below (same strip, same JSON round trip), so auth can only ever sign
  // what the stored, rendered input says. null when the tool has no provider: auth then refuses to mint.
  let grantScope = null;
  {
    const _scopeInput = { ...input };
    delete _scopeInput._approvalId;
    delete _scopeInput._resumeToken;
    grantScope = require('./grantScope.js').grantScopeFor(toolName, JSON.parse(JSON.stringify(_scopeInput)));
  }

  const approval = await quoxflowFetch('/approvals', {
    method: 'POST',
    body: JSON.stringify(request),
  }, orgId);

  // Persist the resumable row — resume_token is a crypto-random secret,
  // stored ONLY here, NEVER returned to any client/LLM/response.
  //
  // QUOXTRUST T2 (C1 rule 7) — persist failure is FAIL-CLOSED and refuses BEFORE
  // the inbox mint below. The old catch logged "non-fatal" and continued, minting
  // a human-visible card whose approval could never resume (the resume path dies
  // at the stored-row lookup) — an un-executable zombie the approver believes in.
  // Codex plan-challenge B-list item 3, 2026-09-28.
  try {
    if (approval && approval.id) {
      const resumeToken = crypto.randomBytes(24).toString('hex');
      const strippedInput = { ...input };
      delete strippedInput._approvalId;
      delete strippedInput._resumeToken;
      toolApprovalStore.putPending({
        approval_id: approval.id,
        org_id: orgId,
        agent_id: ctx?.agentId || null,
        user_id: ctx?.userId || null,
        tool_name: toolName,
        input_json: JSON.stringify(strippedInput),
        resume_token: resumeToken,
        // QUOXHAT #657 (H1): persist the gating conversation so the resume
        // recheck re-resolves THIS conversation's bound hat, not the org default.
        conversation_id: ctx?.conversationId || ctx?.session_id || null,
        // quox#1748: which hold this is (the org policy id, or the monitor's default-gate id), so a caller-session
        // approval only releases the same hold it was given for.
        hold_policy_id: request.trigger && request.trigger.policyId ? String(request.trigger.policyId) : null,
      });
    }
  } catch (e) {
    throw new Error(`resumable approval persist failed (refusing before any human-visible card is minted): ${e && e.message}`);
  }

  // Inbox mint — the human-visible surface of this approval. HARD dependency
  // (BASTION-CRED Phase 3): if no inbox item exists, the approval is pending
  // in QuoxFlow but no human can ever see or act on it (the resume_token is
  // never returned to clients), so a mint failure must fail the approval
  // request loudly rather than mint a zombie. The orphaned QuoxFlow approval
  // self-expires via timeoutMs. Skipped entirely when there is no orgId
  // (legacy `_approvalId` poll path, unchanged).
  //
  // The title carries a per-approval suffix because the auth inbox dedupes
  // identical (title, kind) within 30 minutes (services/auth/routes/inbox.js)
  // and returns 200 {deduplicated:true} — which used to silently swallow
  // every repeat approval for the same tool. Same convention as
  // qlusterDelegate.js's correlation-suffixed titles.
  if (approval && approval.id && orgId) {
    let mintFailure = null;
    {
      const legacyTitle = pendingApproval?.title || what.summary;
      const baseTitle = approvalContext ? buildContextTitle(approvalContext, legacyTitle, toolName) : legacyTitle;
      // quox#562: mechanics live in lib/inboxMint.js (never throws). This
      // site keeps its OWN dedup semantics: a dedup 200 is a FAILURE here,
      // because the existing item carries a DIFFERENT approval's id and
      // approving it cannot resume this call.
      const r = await mintInboxItem({
        orgId,
        title: `${baseTitle} · ${String(approval.id).slice(-6)}`,
        bodyMd: (approvalContext ? renderContextMarkdown(approvalContext) : '') + (pendingApproval?.bodyMd || (
          `**${toolName}** requires approval before it can run.\n\n` +
          `Action: \`${input.action || 'n/a'}\`` +
          (input.vmid ? `\nVM: ${input.vmid}` : '') +
          (input.node ? `\nNode: ${input.node}` : '') +
          (input.container_id ? `\nContainer: ${input.container_id}` : '') +
          (input.host ? `\nHost: ${input.host}` : '')
        )) + buildReachMarkdown(reach)
          // VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: the human sees every command and host this approval
          // lets Bastion run (the same grant_scope the payload carries).
          + require('./grantScope.js').renderGrantScopeMarkdown(grantScope)
          // BROWSERQ-P2 S7: the exact element this approval runs on (ids, origin and a name digest, never page text)
          + (browserTarget ? require('./browserApprovalTarget.js').renderBrowserTargetMarkdown(browserTarget, browserTraceRef) : ''),
        kind: 'approval',
        priority: 'high',
        aeeCorrelationId: approval.id,
        payload: {
          // P9: payloadExtra lets the caller add typed card data (e.g. the
          // linkedin post preview) — spread FIRST so it can never overwrite
          // type/toolName, which the approve→resume dispatch keys on.
          ...(pendingApproval?.payloadExtra && typeof pendingApproval.payloadExtra === 'object' ? pendingApproval.payloadExtra : {}),
          type: 'native_tool_approval',
          toolName,
          // VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: always set AFTER the payloadExtra spread, so a
          // caller-supplied payloadExtra.grant_scope can never stand in for the derived one
          // (undefined drops out of the JSON body: no provider means no scope).
          grant_scope: grantScope || undefined,
          // Nor may payloadExtra carry the QLoop spawn rule's keys onto a collector-identified card.
          checkpoint_type: undefined,
          host_id: undefined,
          action: input.action,
          // QUOXON-REVIEW: the approval id rides on the card so a client that
          // approves it can poll GET /api/v1/approvals/:id/result.
          approval_id: approval.id,
          // APPROVAL-WHAT: action, target (or why there is none) and one human line.
          what,
          ...(pendingApproval?.targetId ? { targetId: pendingApproval.targetId } : {}),
          // BLAST-RADIUS-P1: the same computed summary attached to
          // request.metadata.reach above, mirrored here so the inbox card
          // (and anything reading payload directly) sees it without a
          // round trip back to QuoxFlow.
          ...(reach ? { reach } : {}),
          // HITL-CONTEXT: the structured block the Approvals card, `quox inbox
          // show` and notification fan-out all render from.
          ...(approvalContext ? { approval_context: approvalContext } : {}),
          // BROWSERQ-P2 S7: the resolved browser target the approval is bound to, and the session trace
          ...(browserTarget ? { browser_target: browserTarget, trace_ref: browserTraceRef } : {}),
        },
      }, { authBaseUrl: AUTH_SERVICE_URL, serviceKey: INTERNAL_SERVICE_KEY, grantBinding: true });
      if (!r.ok) {
        mintFailure = r.error;
      } else if (r.deduplicated) {
        mintFailure = `inbox dedup suppressed the item (existing_item_id=${r.itemId}); this approval would be invisible`;
      } else if (r.itemId) {
        // P9: hand the minted item id back so pending responses can point a
        // human straight at the card ("inbox item X") the way xTools does.
        approval.inbox_item_id = r.itemId;
      }
    }
    if (mintFailure) {
      console.error(`[ApprovalGate] approval_surfacing_failed for ${toolName} (approval ${approval.id}): ${mintFailure}`);
      throw new Error(`approval_surfacing_failed: ${mintFailure}. The approval was filed in QuoxFlow (${approval.id}) but no human-visible inbox item exists; it will expire on its own. Retry the tool call to re-request approval.`);
    }
  }

  // REACTIONS-AS-HITL: best-effort proposal post into the originating Matrix
  // room. ctx.session_id is stamped "matrix_<roomId>" by the appservice's
  // collectorBrain.js for every Matrix-sourced chat turn (same convention
  // other ctx.session_id / ctx.sessionId reads in agentTools.js already
  // rely on). When this approval was minted from such a turn, push a
  // proposal into that room so hitlReaction.js's 👍/👎 lookup can actually
  // resolve a human's reaction, instead of always missing. Never blocks or
  // fails the approval mint, this is a notification, not part of the
  // approval's own durability.
  try {
    const sessionId = ctx?.session_id || ctx?.sessionId || null;
    if (approval && approval.id && typeof sessionId === 'string' && sessionId.startsWith('matrix_')) {
      const appserviceUrl = process.env.APPSERVICE_HITL_URL;
      const appserviceKey = process.env.APPSERVICE_HITL_KEY;
      if (!appserviceUrl || !appserviceKey) {
        console.log('[ApprovalGate] Matrix-sourced approval but APPSERVICE_HITL_URL/APPSERVICE_HITL_KEY unset, skipping room proposal post.');
      } else {
        const roomId = sessionId.slice('matrix_'.length);
        const r = await fetch(`${appserviceUrl}/internal/hitl/proposal`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Service-Key': appserviceKey,
          },
          body: JSON.stringify({
            room_id: roomId,
            approval_id: approval.id,
            org_id: orgId,
            tool_name: toolName,
            agent_user_id: ctx.agentUserId || ctx.agentId || null,
            summary: (pendingApproval?.title || `Approval needed: ${toolName}`) + (approvalContext ? `\n${approvalContext.summary_line}` : ''),
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (!r || !r.ok) {
          console.warn('[ApprovalGate] hitl proposal post returned', r && r.status);
        }
      }
    }
  } catch (e) {
    console.warn('[ApprovalGate] hitl proposal post failed (non-fatal):', e && e.message);
  }

  return approval;
}

/**
 * Check the status of an existing approval request.
 *
 * @param {string} approvalId
 * @param {string} [orgId] - Org context the approval gate is operating under
 * @returns {Promise<{ status: string, approved: boolean, denied: boolean, pending: boolean, approval: object }>}
 */
/**
 * QUOXON-ASK lane J: the approval status of a caller-session tool (toolApprovalStore
 * CALLER_SESSION_RESUME_TOOLS) from its local row, or null for every other tool (which
 * keeps asking QuoxFlow). Only a human approval recorded by the inbox resume reads as
 * approved; past the approval max age it reads as expired.
 */
function callerSessionApprovalStatus(approvalId, toolName) {
  if (!toolApprovalStore.CALLER_SESSION_RESUME_TOOLS || !toolApprovalStore.CALLER_SESSION_RESUME_TOOLS.has(toolName)) return null;
  const row = toolApprovalStore.getByApprovalId(approvalId);
  if (!row || row.tool_name !== toolName) return { status: 'unknown', approved: false, denied: false, pending: false, expired: false, approval: {} };
  const { approvalMaxAgeFor } = require('./approvalTtl.js');
  const expired = row.created_at && (Date.now() - Number(row.created_at)) > approvalMaxAgeFor(row.tool_name);
  const approved = row.status === 'pending' && !!row.caller_approved_at && !expired;
  const status = expired ? 'expired' : approved ? 'approved' : row.status === 'pending' ? 'pending' : row.status;
  return {
    status,
    approved,
    denied: row.status === 'denied',
    pending: status === 'pending',
    expired: !!expired,
    approval: { response: { approver: row.caller_approved_by || null } },
  };
}

/**
 * quox#1748: the reference monitor's view of a caller-session approval (lane J). A policy-held
 * quox_cli_write approved in the inbox stays pending for the caller's own turn, which carries no
 * ctx._claimedApproval, so the monitor re-held it forever. This returns the stored row ONLY when
 * the server-side record proves a human approved THIS caller's hold:
 *   - the tool is a CALLER_SESSION_RESUME_TOOLS tool and the row is for this tool;
 *   - status 'pending' with caller_approved_at, approved by a real id recorded as human
 *     (caller_approved_is_human = 1, from the auth inbox respond descriptor);
 *   - same org, requesting user, agent, and conversation (when the row has one), all from ctx;
 *   - the hold that applies now (holdPolicyId) is the hold the row was minted under;
 *   - created and approved within APPROVAL_MAX_AGE_MS.
 * Input binding (effect_id) is checked by the monitor's existing claimedApprovalBinds; the single-use
 * claim stays in withApprovalGate (claimForResume). Any error, missing row or mismatch -> null (hold).
 */
function callerSessionApprovalCandidate(toolName, input, ctx, holdPolicyId) {
  try {
    const approvalId = input && typeof input._approvalId === 'string' ? input._approvalId : null;
    if (!approvalId || !holdPolicyId) return null;
    if (!toolApprovalStore.CALLER_SESSION_RESUME_TOOLS || !toolApprovalStore.CALLER_SESSION_RESUME_TOOLS.has(toolName)) return null;
    const c = ctx || {};
    const row = toolApprovalStore.getByApprovalId(approvalId);
    if (!row || row.tool_name !== toolName || row.status !== 'pending') return null;
    if (!row.caller_approved_at || !row.caller_approved_by || row.caller_approved_by === 'approver') return null;
    if (Number(row.caller_approved_is_human) !== 1) return null;
    if (!row.org_id || !c.orgId || String(row.org_id) !== String(c.orgId)) return null;
    if (!row.user_id || !c.userId || String(row.user_id) !== String(c.userId)) return null;
    if ((row.agent_id || null) !== (c.agentId || null)) return null;
    const conv = c.conversationId || c.session_id || null;
    if (row.conversation_id && row.conversation_id !== conv) return null;
    if (!row.hold_policy_id || String(row.hold_policy_id) !== String(holdPolicyId)) return null;
    const { approvalMaxAgeFor } = require('./approvalTtl.js');
    const now = Date.now();
    const maxAgeMs = approvalMaxAgeFor(row.tool_name);
    if (!row.created_at || now - Number(row.created_at) > maxAgeMs) return null;
    if (now - Number(row.caller_approved_at) > maxAgeMs) return null;
    return row;
  } catch (err) {
    console.warn(`[ApprovalGate] caller-session approval lookup failed for ${toolName} (holding): ${err && err.message}`);
    return null;
  }
}

async function getApprovalStatus(approvalId, orgId = null) {
  const approval = await quoxflowFetch(`/approvals/${approvalId}`, {}, orgId);

  return {
    status: approval.status,
    approved: approval.status === 'approved',
    denied: approval.status === 'denied',
    pending: approval.status === 'pending',
    expired: approval.status === 'expired',
    approval,
  };
}

/**
 * Execute a tool action with approval gate.
 * Wraps a native executor with policy-based approval checking.
 *
 * @param {string} toolName - Tool identifier
 * @param {object} input - Tool input
 * @param {Function} executeAction - The actual executor function
 * @param {object} [ctx] - Execution context (agentId, orgId) — forwarded to quoxflow as X-Org-Id
 * @returns {Promise<object>} Execution result or approval-pending response
 */
async function withApprovalGate(toolName, input, executeAction, ctx = {}, { preCardRefusal = null } = {}) {
  // QUOXON 2026-11-20 (alwaysProposeExecuteGated): a tool's own fail-closed check (calendar_event_create's owner check)
  // runs HERE, inside the one shared boundary, before any card is filed and before any resume runs. It can only refuse:
  // a non-null return ends the call; null carries on through the gate unchanged.
  if (typeof preCardRefusal === 'function') {
    const refused = await preCardRefusal();
    if (refused) return refused;
  }
  // HITL approve→execute bridge: the resume handler (toolResume.js)
  // re-invokes the gated tool carrying BOTH _approvalId and the
  // crypto-random _resumeToken minted at createApprovalRequest and stored
  // ONLY in the collector DB. Presence of the fields is NOT enough —
  // verifyToken() checks the token against the stored row (and that its
  // status is still executable) before allowing execution.
  if (input._approvalId && input._resumeToken) {
    const row = toolApprovalStore.verifyToken(input._approvalId, input._resumeToken);
    // MCP-14 (FND_01M6V4Q5YK7HHVWDD1WY1KXKSY): the token runs the action ONLY while the row is claimed
    // ('resuming', set by toolResume's claimForResume). A 'pending' row was never approved and an 'approved'
    // row has already run, so a leaked token can neither jump the approval nor replay it.
    if (row && row.status === 'resuming') {
      // SEC: a verified token proves this caller holds the resume secret for
      // THIS approvalId, but says nothing about whether the input it is now
      // presenting is the input that was actually approved. Bind the two.
      const stored = getStoredInputFingerprint(input._approvalId);
      if (!stored.ok) {
        return inputMismatchResult(toolName, input._approvalId, `stored input unavailable (${stored.reason})`);
      }
      if (computeInputFingerprint(input) !== stored.fingerprint) {
        return inputMismatchResult(toolName, input._approvalId, 'input fingerprint mismatch');
      }
      // Bind the grant to the tool and org it was issued for (the token path is
      // already single-use: toolResume.js consumes the grant before re-invoking).
      const bindErr = grantBindingMismatch(stored.row, toolName, ctx, input._approvalId);
      if (bindErr) return bindErr;
      // QUOXTRUST C2: this IS the effect boundary for gated tools — stamp the
      // durable intent 'dispatched' immediately before the adapter fires.
      if (typeof ctx?._markDispatched === 'function') ctx._markDispatched();
      return executeAction();
    }
    // Invalid/mismatched token — fall through to the normal (legacy) handling below.
  }

  // Check if there's a pending approval ID in the input (re-invocation after approval)
  if (input._approvalId) {
    // quox#791: an approval the resume executor already ran (or is running, or
    // that was denied/expired) answers from the stored row: never "still
    // pending", never a second execution. Org/tool/agent scoped (else 404).
    const stored791 = require('./approvalResult.js').storedApprovalOutcome(input._approvalId, toolName, ctx);
    if (stored791) return stored791;
    try {
      // QUOXON-ASK lane J: a caller-session tool's approval was recorded locally by the
      // inbox resume (QuoxFlow is never told), so the local record answers for it. Every
      // check below (fingerprint, tool/org binding, single-use claim) still applies.
      const status = callerSessionApprovalStatus(input._approvalId, toolName) || await getApprovalStatus(input._approvalId, ctx.orgId);

      if (status.approved) {
        // SEC: QuoxFlow only confirms the approval id's STATUS ('approved'),
        // never what was approved. Bind to the stored proposal-time input
        // the same way the resume-token branch above does, so this legacy
        // poll path cannot be replayed with a different input either.
        const stored = getStoredInputFingerprint(input._approvalId);
        if (!stored.ok) {
          return inputMismatchResult(toolName, input._approvalId, `stored input unavailable (${stored.reason})`);
        }
        if (computeInputFingerprint(input) !== stored.fingerprint) {
          return inputMismatchResult(toolName, input._approvalId, 'input fingerprint mismatch');
        }
        // Bind the grant to the tool and org it was issued for.
        const bindErr = grantBindingMismatch(stored.row, toolName, ctx, input._approvalId);
        if (bindErr) return bindErr;

        // Single-use: consume the grant atomically so one human approval
        // authorises exactly one execution. approvalId is not a secret and the
        // QuoxFlow status stays 'approved', so without this the same id plus a
        // matching input could be replayed to execute again and again.
        // claimForResume flips pending -> resuming and returns null if the grant
        // was already claimed or finalised, in which case we must not execute.
        const claimed = toolApprovalStore.claimForResume(input._approvalId);
        if (!claimed) {
          return {
            success: false,
            error: 'This approval has already been used and cannot authorise another execution.',
            _approval: { id: input._approvalId, status: 'already_processed' },
          };
        }

        // Approved — execute the action, then record the terminal outcome so
        // the consumed grant reflects what happened.
        let result;
        try {
          // QUOXTRUST C2: effect boundary — stamp dispatched before the adapter.
          if (typeof ctx?._markDispatched === 'function') ctx._markDispatched();
          result = await executeAction();
        } catch (err) {
          toolApprovalStore.finalize(input._approvalId, 'error', JSON.stringify({ error: err && err.message }));
          throw err;
        }
        // FND_01M8HKGYY288WJTZEFR1D4N9XY: a caller-session tool (lane J) only ever runs on this branch, so keep its
        // outcome here, as toolResume does for inbox-resumed runs, or `quox approvals result` shows no output for what ran.
        // Other tools keep the old record (no stored output, a re-poll is refused as already used).
        let resultJson = null;
        if (toolApprovalStore.CALLER_SESSION_RESUME_TOOLS && toolApprovalStore.CALLER_SESSION_RESUME_TOOLS.has(toolName)) {
          try { resultJson = result === undefined ? null : JSON.stringify(result); } catch { resultJson = JSON.stringify({ success: !(result && result.success === false), note: 'result not serialisable' }); }
        }
        toolApprovalStore.finalize(
          input._approvalId,
          result && result.success === false ? 'error' : 'approved',
          resultJson
        );
        return {
          ...result,
          _approval: {
            id: input._approvalId,
            status: 'approved',
            approvedBy: status.approval.response?.approver,
          },
        };
      }

      if (status.denied) {
        return {
          outcome: require('./heldActionWording').heldOutcomeText(toolName, input._approvalId, 'denied'),
          success: false,
          error: `Action denied by ${status.approval.response?.approver || 'approver'}`,
          reason: status.approval.response?.comment || 'No reason provided',
          _approval: { id: input._approvalId, status: 'denied' },
        };
      }

      if (status.expired) {
        return {
          outcome: require('./heldActionWording').heldOutcomeText(toolName, input._approvalId, 'expired'),
          success: false,
          error: 'Approval request has expired',
          _approval: { id: input._approvalId, status: 'expired' },
        };
      }

      // Still pending
      return {
        outcome: require('./heldActionWording').heldOutcomeText(toolName, input._approvalId),
        success: false,
        pending: true,
        message: `Approval still pending. ID: ${input._approvalId}. Waiting for admin/infrastructure team approval.`,
        _approval: { id: input._approvalId, status: 'pending' },
      };
    } catch (err) {
      return {
        success: false,
        error: `Failed to check approval status: ${err.message}`,
        _approval: { id: input._approvalId, status: 'error' },
      };
    }
  }

  // No approval ID — check if approval is needed
  const check = await checkApproval(toolName, input, ctx);

  if (check.allowed) {
    // No approval needed — execute directly. QUOXTRUST C2: still the effect
    // boundary for an externalEffect tool whose gate waved it through.
    if (typeof ctx?._markDispatched === 'function') ctx._markDispatched();
    return executeAction();
  }

  if (check.requiresApproval) {
    // QUOXHAT MISSION D2 — record the pending approval in the turn-scoped registry
    // the moment it is created, keyed by the turn's session. This is the only
    // place the pending approval is reliably visible on the OAuth/CLI path: the
    // dispatcher records toolExecutions with result:null there, and on the phone
    // CommanderQ delegates so the gate fires in a specialist sub-turn (which
    // carries the orchestrator's session_id). The response builders read this back
    // path- and delegation-independently. Best-effort; never blocks the gate.
    try {
      const { recordPendingApproval } = require('./pendingApprovalRegistry');
      recordPendingApproval(ctx?.conversationId || ctx?.session_id || null, {
        approval_id: check.approvalId,
        inbox_item_id: check.inboxItemId || null,
        tool: toolName,
        summary: check.reason || `Approval required to run ${toolName}`,
        risk: null,
      });
    } catch (regErr) {
      console.warn('[ApprovalGate] pending-approval registry record failed (non-fatal):', regErr.message);
    }
    // Approval needed — return pending response. QUOXON held-not-sent: `outcome` comes FIRST and says plainly the
    // effect has NOT happened (a held contacts_send was reported as "I sent it" when the result never said so).
    return {
      outcome: require('./heldActionWording').heldOutcomeText(toolName, check.approvalId),
      success: false,
      pending: true,
      message: check.reason,
      approvalId: check.approvalId,
      // P9: point the caller at the actual human-visible card when the mint
      // returned its id (connector-gated tools do), matching the
      // status:'awaiting_approval' + inbox_item_id contract xTools set.
      ...(check.inboxItemId ? { status: 'awaiting_approval', inbox_item_id: check.inboxItemId } : {}),
      instructions: `This action requires approval. Approval request created with ID: ${check.approvalId}. ` +
        `An admin or infrastructure team member must approve this action. ` +
        `To check status or retry after approval, re-invoke with _approvalId: "${check.approvalId}".`,
      _approval: { id: check.approvalId, status: 'pending' },
    };
  }

  // Denied by policy
  return {
    success: false,
    error: check.reason || 'Action denied by policy',
  };
}

module.exports = {
  checkApproval,
  callerSessionApprovalCandidate,
  checkStorePolicies,
  isSafeUnderPolicyOutage,
  policiesReferenceReach,
  conditionReferencesReach,
  createApprovalRequest,
  getApprovalStatus,
  withApprovalGate,
  buildProxmoxPolicy,
  setDatabase,
  setSecurityDb,
  isApprovalEnabled,
  DESTRUCTIVE_ACTIONS,
  isAgentGated,
  isSensitiveSettingsWrite,
  settingsDirectAuthorizes,
  settingsWriteNeedsCard,
  SAFE_SETTINGS,
  NOTESQ_PROPOSE_TOOLS,
  isApprovalResolutionByAgent,
  AGENT_GATED_TOOLS,
  AGENT_ALWAYS_PROPOSE_TOOLS,
  BROWSER_ACT_WRITE_TOOLS,
  BROWSER_ACT_RUN_TOOLS,
  browserActWriteNeedsCard,
  quoxCliDirectAuthorizes,
  destructiveDirectAuthorizes,
  directHumanFloor,
  isDestructiveForDirectRequest,
  directRequestAuthorizes,
  DIRECT_REQUEST_OK_TOOLS,
  CONTACTSQ_LEASE_TOOLS,
  buildAgentGateProposal,
  appendRequestContext,
  appendRehearsalContext,
  computeInputFingerprint,
  getStoredInputFingerprint,
  // BLAST-RADIUS-P1
  setReachEvaluator,
  isReachBandsEnabled,
  buildReachMarkdown,
  // quox#670 pin test
  grantBindingMismatch,
};
