/**
 * AOCL-DISPATCH Phase 2 — Claude CLI / MCP dispatcher.
 *
 * Pure extraction of server.js handleClaudeCliWithTools (785 lines). Covers
 * both sub-paths:
 *   - MCP path  (claude CLI with --mcp-config, Claude drives tool selection)
 *   - Legacy path (regex pre-execution + single CLI shot with data injected
 *                  into the system prompt)
 *
 * Contract:
 *   dispatchClaudeCli(opts, deps) → {
 *     outcome: 'success' | 'cli_unavailable' | 'cli_error',
 *     path: 'mcp' | 'cli',
 *     text, tokensUsed, toolsUsed, model,
 *     voiceSummary, richContent, cost_usd, cliSessionId?,
 *     decisionEvidence, hint?, errorCode?,
 *   }
 *
 * Behavioural invariants preserved from the legacy handler:
 *   - MCP path runs iff deps.mcpEnabled && !opts.noToolsRequested.
 *   - MCP path writes quoxmcp-<sid>.json 0600 inside its own 0700 mkdtemp
 *     directory under os.tmpdir() (lib/privateTempFile.js), spawns claude with
 *     --mcp-config, and removes the file and directory in finally.
 *   - Legacy path: resolveFollowUp → detectAndExecuteTools → optional
 *     auto-diagnostics on flagged/mentioned hosts → single CLI call with
 *     data-injected system prompt.
 *   - Both paths: getClaudeCliHealth before spawn, VOLT run start/complete,
 *     chat.success / chat.cli_error / chat.cli_health_failed envelopes,
 *     emit session.end, kill the child on client disconnect (every 2s).
 *   - MCP: 180s default timeout (override via opts.maxDurationMs).
 *   - Legacy: 600s timeout.
 *   - Raw `prompt` (not userMessage) used for all activity.message summaries
 *     and envelope query_preview fields.
 *
 * AUDIT-REAL-4b: decision evidence support (mirrors claudeMessagesDispatcher.js
 * — payload field names/shapes MUST match exactly for downstream parity):
 *   - opts.decisionEvidenceLevel !== 'none' → deps.buildDecisionEvidenceInstructions(level)
 *     appended to the system prompt (both MCP and legacy sub-paths).
 *   - Response text run through deps.extractDecisionEvidence(); <decision_evidence>
 *     tags stripped from the returned `text`.
 *   - Captured → chat.success envelope gets `requires: {decision_evidence: level}`
 *     + `payload.decision_evidence`; VOLT `agent.decision.recorded`.
 *   - Requested but absent → `payload.decision_evidence_missing: true`, a
 *     dedicated `quox.evidence.missing` envelope, and VOLT `agent.decision.missing`.
 *     Visibility only — never blocks/fails the chat response.
 *   - Legacy sub-path has no pre-existing per-chat VOLT run; a short-lived
 *     run is opened solely to carry the two decision-evidence VOLT events.
 *
 * LLM-CHOICE Phase 2.6: model attribution/metadata (session emission, audit
 * envelopes, decision-evidence bookkeeping) previously hardcoded the literal
 * 'claude-sonnet-4-6' ~11x. Consolidated to CLAUDE_CLI_DEFAULT_MODEL below
 * (env-overridable via CLAUDE_CLI_DEFAULT_MODEL). If a caller passes
 * opts.model it wins over the default; nothing does today, and the CLI spawn
 * args never carried a --model flag either way, so this is a labeling
 * default only — no dispatch behavior changes.
 */

const { withToolCallReminder } = require('./cliToolCallReminder.js');
const { applyLenses } = require('./lensComposer.js');
const configResolver = require('./configResolver.js');
const { promptSections } = require('./promptSections.js'); // D3: section sizes on model.requested
// QUOXON-PARITY (#815, #810, #811): the same claim rules every API path gets (lib/turnToolSelection.js).
const CLAIM_RULES_MD = require('./turnToolSelection.js').CLAIM_RULES.map((r) => `- ${r}`).join('\n');
const DECISION_RULE_MD = `- ${require('./turnToolSelection.js').DECISION_RULE}`; // DECISION-LABELS: the CLI-tools prompt only; the MCP prompt is pinned byte for byte
// QUOXPERT-CHAT: the look-up-before-"can't" rule + quoxpert domain index. Only when quox_command_lookup is offered,
// so the byte-pinned MCP baseline (no tools) is unchanged.
const quoxpertBlock = (tools) => (Array.isArray(tools) && tools.some((t) => t && t.name === 'quox_command_lookup')
  ? `\n\n## Quoxpert\n- ${require('./turnToolSelection.js').QUOXPERT_RULE}\n- ${require('./quoxpertSkills.js').indexLine()}`
  : '');
const { applyTurnCredential, pickCliToolsEnv } = require('./turnToken.js'); // QUOXON-IDENTITY
const { registerTurnBearer, releaseTurnBearer } = require('./turnBearerStore.js'); // QUOXON-ASK J2
const { cliOAuthEnv } = require('./cliOAuthEnv.js'); // QUOXON-ASK J2: file token stays refreshable
const { cliFailureReason } = require('./cliFailureReason.js'); // #904: say why the provider refused
const providerHealth = require('./providerHealth.js'); // #904 part 3: limits visible before the next turn

// VAULT-INTEG P17: was a bare process.env read frozen at module load — now
// resolved per-call via configResolver.getSetting(orgId, ...)
// (platformCapabilities.js CLAUDE_CLI_DEFAULT_MODEL) inside
// dispatchClaudeCli() below, org-scoped via opts.orgId. Kept here only as
// the ultimate fallback default when the resolver itself has nothing (env
// unset, no stored override, registry unreachable).
// A family alias, not an id: the CLI resolves it to the newest Sonnet itself, so nobody maintains this.
const CLAUDE_CLI_DEFAULT_MODEL_FALLBACK = 'sonnet';

// VOICE FAST PATH (owner 2026-10-09): a phone turn must be snappy. The CLI spawn carried no
// --model and no --max-turns, so voice ran the default (Sonnet) with an unbounded agentic tool
// loop, giving 20-36s (sometimes 56s) governed turns. On a call that is fatal. For isVoice turns
// only, force a fast model and bound the loop. Non-voice paths are untouched. Constants for now
// (not env-read, to stay off the env-only-settings surface); can graduate to org settings later.
const CLAUDE_CLI_VOICE_MODEL = 'claude-haiku-4-5-20251001';
// 3 rounds: a phone ask is almost always a read (1-2 tool rounds). Capping tighter trims the
// worst-case latency; a genuinely multi-step action degrades gracefully to "let me sort that and
// come back" rather than making the caller wait through 5 slow rounds (owner 2026-10-10).
const CLAUDE_CLI_VOICE_MAX_TURNS = 3;

// QUOXON-PARITY (2026-10-13): the model the subscription CLI is told to run, so turn.started can
// name it truthfully. A claude-* request wins; anything else (or none) is the org's
// CLAUDE_CLI_DEFAULT_MODEL setting. Callers that pass opts.model get it as --model.
// The orchestrator's People line, one copy for both dispatch paths. CONTACTS-Q proof contact-context
// (2026-10-17): it used to send "history, facts" to contactsq although quox holds those reads, and a
// delegated hop no longer carries the human's direct ask, so the read was carded for approval.
const PEOPLE_PROMPT_LINE = "- People (ContactsQ): the contacts reads and records you hold, you run YOURSELF (the user's own ask is the request; handing it to another agent is not): contacts_search finds a person by name (if it says ambiguous, ask the user which one; never guess), contacts_resolve maps a number or email to a contact, contacts_context gets the user ready to talk to someone (confirmed facts and recent interactions), contacts_timeline is their history, contacts_brief and contacts_count are counts, contacts_list lists the whole address book a page at a time (use its next_offset; never fake a list by searching letters), contacts_add adds a person the user asks you to add (call it yourself, never tell the user to run a command), contacts_best_channel says which channel is allowed, contacts_record_objection records do-not-call at once, contacts_propose_fact proposes a fact for review and contacts_log_touchpoint records a touchpoint. Only calling or messaging someone do you delegate to contactsq. You never see or need the number. Report the tool result exactly: 'queued' or 'pending approval' is not 'called'.";

function resolveCliModel({ orgId = null, requestedModel = null } = {}) {
  // QUOXON-MODEL: a full id, or a family alias (fable|opus|sonnet|haiku) the CLI resolves to the newest model itself.
  if (typeof requestedModel === 'string' && /^(claude-[a-z0-9.\-]+|fable|opus|sonnet|haiku)$/i.test(requestedModel.trim())) return requestedModel.trim();
  let v = null;
  try { v = configResolver.getSetting(orgId || null, 'CLAUDE_CLI_DEFAULT_MODEL').value; } catch { v = null; }
  return v || CLAUDE_CLI_DEFAULT_MODEL_FALLBACK;
}
// --model for a non-voice turn whose caller named a model (voice keeps its fast model).
const explicitModelArgs = (isVoice, requestedModel) => (!isVoice && typeof requestedModel === 'string' && requestedModel ? ['--model', requestedModel] : []);

// CLI-QUOX history (2026-10-12): the "Recent Conversation" block used to keep
// 6 turns cut to 500 chars each, so a 1388-char reply reached the next turn
// half-written; the model concluded its own message "got cut off" and asked the
// user to confirm again. Same budgets as chatSessionHistory (4000 per turn,
// 12 turns, 12000 total), newest kept first so the latest reply is never the
// one dropped, and any cut is marked so it is never mistaken for the real text.
const RECENT_TURN_MAX_CHARS = 4000;
const RECENT_TURNS_MAX = 12;
const RECENT_TOTAL_MAX_CHARS = 12000;
function formatRecentConversation(history) {
  if (!Array.isArray(history) || history.length === 0) return '';
  const lines = [];
  let used = 0;
  let omitted = 0;
  const valid = history.filter((t) => t && t.role && typeof t.content === 'string' && t.content);
  // /compact: the stored summary heads the history. It is always carried, first, and
  // labelled as a summary (never as something the user said); its own size is capped upstream.
  const head = valid.find((t) => t.summary === true || t.role === 'summary');
  const turns = valid.filter((t) => t !== head && t.role !== 'summary').slice(-RECENT_TURNS_MAX);
  const budget = head ? Math.max(0, RECENT_TOTAL_MAX_CHARS - head.content.length) : RECENT_TOTAL_MAX_CHARS;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    let text = t.content.length > RECENT_TURN_MAX_CHARS
      ? `${t.content.slice(0, RECENT_TURN_MAX_CHARS)} [...rest of this message omitted from this summary]`
      : t.content;
    if (used + text.length > budget) { omitted = i + 1; break; }
    used += text.length;
    lines.unshift(`${t.role === 'user' ? 'User' : 'Assistant'}: ${text}`);
  }
  if (head) lines.unshift(`Summary of the earlier conversation: ${head.content}`);
  if (lines.length === 0) return '';
  return '\n\n## Recent Conversation\n'
    + (omitted ? `[${omitted} earlier message(s) omitted]\n` : '')
    + lines.join('\n') + '\n';
}

// QUOXLENS P0: no lens has ever been part of this path's prompt (verified —
// "Execution Integrity" text only ever lived in directProviderPrompt.js), so
// the default here is [], a true no-op through applyLenses.
const DEFAULT_LENSES = [];

// BRAIN2-V3 B3 phone recall: a spoken "ask your brain" question is answered by the
// orchestrator's own brain tools, and sources are spoken as natural names.
const VOICE_BRAIN_RECALL_PROMPT = `
Brain questions ("what do I know about X", "did we ever decide Y", "ask my brain", "remind me about Z"): call recall (or quoxbrain_search) yourself and answer ONLY from what comes back. For "what's new" or "catch me up" call brain_brief. Say where each fact came from in plain spoken words, for example "from your saved memory about the billing rules" or "from a note titled Alpha Rollout" or "from a past session about the login fix". Never read out citation markers such as [B1], note ids, file paths or tool names. If nothing matches, say so in one short sentence.
Capture ("note this", "jot this down", "write that down", "take a note", "remind me that..."): call brain_save yourself with the caller's words as the note text (a short title if one is obvious), do NOT delegate, then confirm in one sentence, for example "Saved to your notes." It lands in the caller's private NotesQ notebook, where it can be edited, tagged or shared later. Never claim it was saved unless brain_save succeeded.`;

// Appended AFTER the memory guidance: on voice always, in typed chat whenever the
// agent holds brain_save. Both surfaces lost "note this" to memory_save when the
// later memory text won (voice call 2026-10-07, typed chat scorecard 2026-10-08).
const captureOverride = (isVoice) => `

## ${isVoice ? 'Voice' : 'Note'} capture (overrides the memory guidance above)
When the caller says "note this", "jot this down", "write that down", "take a note" or "add to my notes", save it with brain_save (their NotesQ notebook), not memory_save, even when it reads like a short fact or a reminder. Use memory_save only when they ask you to remember a fact or preference about them. Confirm only after brain_save succeeds.
brain_save saves PRIVATE notes only. When they ask for a team, shared or org-wide note ("save it in our team notes", "a note for everyone"), use notesq_create with scope org instead, or when you do not hold it delegate the save to the Notes-Q specialist (notesq), which does; it returns a /notes?note= link you can hand on. Never present a private note as shared.`;

const wantsCaptureOverride = (isVoice, agentTools) => Boolean(isVoice) || (Array.isArray(agentTools) && agentTools.some((t) => t && t.name === 'brain_save'));

// Research turns add the CLI's WebSearch and WebFetch built-ins to the allowlist.
// Nothing else is opened; every existing restriction stays.
const CLI_TOOLS_TURN_TIMEOUT_MS = 285000;
// quox#1044: a delegation breach extends the kill by the turn's late-answer wait (capped here).
const CLI_BREACH_EXTRA_MS = 60000;
const CLI_TOOLS_BASH_TIMEOUT_MS = 240000;
// quox#1034: the spawned `quox tool exec` HTTP budget. It must outlast every specialist's delegation.wait_ms
// (Browser-Q and NotesQ 180 s), so the server's own deadline and detach decide, and stay under the Bash budget, so
// Bash never kills the call before the client can report. The CLI default (120 s) cut Browser-Q off mid-job.
const CLI_TOOL_EXEC_TIMEOUT_MS = CLI_TOOLS_BASH_TIMEOUT_MS - 10000;

function nativeAllowedTools(base, nativeWebSearch) {
  return nativeWebSearch ? `${base},WebSearch,WebFetch` : base;
}

// The CLI runs --output-format json, which has no per-tool trace, but the result
// carries server-tool usage counts. Record WebSearch / WebFetch from those so the
// "Tools used" line shows them. Only consulted when native search was enabled.
function mergeNativeTools(tracked, cliResponse, nativeWebSearch) {
  const out = Array.isArray(tracked) ? [...tracked] : [];
  if (!nativeWebSearch) return out;
  const stu = cliResponse?.usage?.server_tool_use || {};
  if ((stu.web_search_requests || 0) > 0 && !out.includes('WebSearch')) out.push('WebSearch');
  if ((stu.web_fetch_requests || 0) > 0 && !out.includes('WebFetch')) out.push('WebFetch');
  return out;
}

async function dispatchClaudeCli(opts, deps) {
  const {
    finalSystemPrompt,
    persona,
    userMessage: userMessageIn,
    prompt,
    session_id,
    effectiveSessionId,
    // 'delegate' = a delegate_to_agent hop: its warm spare is capped separately in the pool.
    warmKind,
    selected_agent,
    agentTools,
    // QUOXON-LATENCY: the eligible tools NOT in this turn's D3 offer (lib/cliToolOffer.js),
    // listed by name + argument names only. Optional; absent = agentTools is the whole list.
    agentToolIndex = null,
    routeSteer = '',
    // Turn-gate recovery (2026-10-19): { pool, message, agent, ... } = the hat-AUTHORIZED pool this turn may still
    // reach through more_tools (lib/cliToolOffer.js buildPresentedCliReach). Absent = only what the prompt lists.
    agentToolWiden = null,
    // CUSTOM-HATS: { hatKey, agents } when an enforced hat scopes the roster (delegationRoster
    // hatAgentScope); the prompt then names only the hat's agents. Absent = the full roster.
    hatAgentScope = null,
    // CUSTOM-HATS: server-authored one-turn note when the hat changed since the last turn.
    hatSwitchNote = null,
    handoffGapNote = '', // QUOXON first-text: a role gap predicted before dispatch (lib/handoffSuggest.js gapPromptNote)
    cliOAuthToken,
    userAccessToken,
    jwtOrgId,
    jwtUserId,
    jwtOrgRole, // VULCAN MCP-02: the verified login JWT's org role (signed into the turn token as org_role)
    systemActor, // RunActor slice 2: a no-user (workflow/scheduled) turn's system actor, set by /chat only
    conversation_history,
    memory_context,
    quox_context,
    userId,
    orgId,
    noToolsRequested,
    isVoice,
    maxDurationMs,
    delegatedHop = false, // QUOXON 2026-11-04: a verified delegate_to_agent hop; its tool calls share a read memo
    delegationInvocation = null, // Q-ORCH GW-P0: the verified hop's trusted invocation, bound below to this turn's token
    bearerHoldUntil, // quox#1090 ruling (b): cap for this turn's held bearer (a delegated sub-turn's parent expiry)
    turnBudgetMs, // quox#1090: the caller's turn budget; sets the process duration and the delegation wait, NEVER the token TTL
    turnMode = null, // PLAN MODE: 'plan' rides the turn token; /api/v1/tools/execute refuses state-changing calls
    clientDisconnected,
    deadlineControl = null, // quox#1044: { extend(ms) } is set here; a delegation breach pushes the kill out (capped)
    aoclCtx,
    decisionEvidenceLevel,
    model: requestedModel = null,
    nativeWebSearch = false, // research turns: allow the CLI's WebSearch + WebFetch built-ins
    // CLI-QUOX: opt-in. When a function, the CLI-tools path runs stream-json and
    // forwards each parsed event (lib/cliStreamJson.js) as it arrives. Unset:
    // the one-shot `--output-format json` path, unchanged.
    onStreamEvent = null,
    // CLI-WARM (2026-10-17): opt-in for a caller with no stream listener (a /chat/stream turn without
    // turn_id: plain `quox chat`). The turn runs stream-json internally, emitting nothing, so it can
    // take and refill a warm spare exactly as a streamed turn does. The pool key is unchanged.
    warmOneShot = false,
    // CLI-QUOX continuity (quox client only, lib/cliSessionContinuity.js):
    // { resumeSessionId, includeHistory, missedTurns, onFallback }. When set, the
    // CLI-tools path resumes that CLI session with --resume instead of sending the
    // Recent Conversation block, and never resumes session_id itself. Unset: unchanged.
    cliContinuity = null,
  } = opts;
  let userMessage = userMessageIn; // QUOXON 2026-10-19: a resumed session may lead it with the handoff section

  const {
    spawnFn,
    fetchFn = (typeof fetch === 'function' ? fetch : null),
    fsWriteFile,
    fsUnlink,
    getClaudeCliHealth,
    resolveFollowUp,
    detectAndExecuteTools,
    executeTool,
    getTrackedTools,
    getTrackedToolOutcomes,
    getTrackedQuoxEvents,
    clearTrackedTools,
    getToolCache,
    setToolCache,
    isValidUUID,
    sanitizeErrorForUser,
    voltEmitter,
    persistVoltContent,
    storeAuditEnvelope,
    emitAgentSession,
    emitAgentEvent,
    getCollectorMirrorCompact,
    memorySystemPrompt,
    actionSystemPrompt,
    buildDecisionEvidenceInstructions,
    extractDecisionEvidence,
    extractVoiceSummary,
    generateEnvelopeId,
    runtimeHomeDir,
    runtimeUser,
    bastionHost = '',
    collectorPort = 9848,
    internalServiceKey = '',
    tasksServiceUrl = 'http://tasks:3104',
    mcpEnabled = false,
    // QUOXON-LATENCY L2: warm `claude` spares (lib/cliWarmPool.js). Absent = cold spawn only.
    cliWarmPool = null,
  } = deps || {};

  if (typeof spawnFn !== 'function') throw new Error('dispatchClaudeCli: spawnFn dep missing');
  if (typeof fetchFn !== 'function') throw new Error('dispatchClaudeCli: fetchFn dep missing');

  // VAULT-INTEG P17: resolved once per call, org-scoped via opts.orgId —
  // see the module-header comment on CLAUDE_CLI_DEFAULT_MODEL_FALLBACK above.
  const claudeCliDefaultModel = configResolver.getSetting(orgId || null, 'CLAUDE_CLI_DEFAULT_MODEL').value
    || CLAUDE_CLI_DEFAULT_MODEL_FALLBACK;

  const rawPrompt = typeof prompt === 'string' ? prompt : '';

  // ────────────────────────────────────────────────────────────────────────
  // CLI-TOOLS PATH — COMMANDERQ dispatch mode. On-server agents reach tools
  // via the governed `quox tool exec <name> --args '<json>'` CLI (invoked by
  // Claude through its native Bash tool), never via MCP. Opt-in only:
  // QUOX_TOOL_MODE=cli. When unset (default) or any other value, behaviour
  // below is UNCHANGED — falls through to the existing mcpEnabled→mcp /
  // else→legacy selection.
  //
  // Security posture (do not relax without an explicit owner decision):
  //   - --strict-mcp-config + NO --mcp-config: the account's own MCP servers (claude.ai
  //     connectors like Figma/Notion) are IGNORED and none are exposed (#950). The absence of
  //     --mcp-config alone is NOT enough; the CLI would still load the account config without
  //     --strict-mcp-config.
  //   - NO --dangerously-skip-permissions. --allowedTools is scoped to the
  //     single literal `Bash(quox tool exec:*)` pattern, so the model can
  //     run nothing else in the container (no arbitrary Bash, no native
  //     file/Task/SendMessage tools). This is the entire point of the mode:
  //     the container's blast radius is exactly what `quox tool exec` itself
  //     governs (auth, org scoping, tool allowlist) server-side.
  //   - Auth reaches the collector via QUOX_AUTH_TOKEN: a short-lived per-turn
  //     JWT for the CALLER (lib/turnToken.js, audience quox:tools-execute,
  //     accepted only by /api/v1/tools/execute). The service key is NOT in this
  //     env (QUOXON-IDENTITY); tool.js never falls back to one.
  // ────────────────────────────────────────────────────────────────────────
  if (process.env.QUOX_TOOL_MODE === 'cli') {
    console.log(`[CLI-TOOLS] PATH enabled — agent=${selected_agent}, session=${session_id}`);

    const ctSessionId = effectiveSessionId || session_id
      || `SESSION_${typeof generateEnvelopeId === 'function' ? generateEnvelopeId() : Date.now().toString(36)}`;
    const ctStartTime = Date.now();

    if (typeof emitAgentSession === 'function') {
      emitAgentSession({
        id: ctSessionId,
        org_id: jwtOrgId,
        host_id: 'collector',
        agent_type: 'chat_assistant',
        agent_name: selected_agent,
        provider: 'anthropic',
        model: (requestedModel || claudeCliDefaultModel),
        status: 'running',
        user: jwtUserId || 'anonymous',
        project: 'quox-dashboard',
      });
    }
    if (typeof emitAgentEvent === 'function') {
      emitAgentEvent({
        session_id: ctSessionId,
        org_id: jwtOrgId,
        agent_name: selected_agent,
        type: 'activity.message',
        data: { role: 'user', length: rawPrompt.length, agent: selected_agent, path: 'cli-tools' },
        summary: `User: ${rawPrompt.length > 80 ? rawPrompt.substring(0, 80) + '...' : rawPrompt}`,
      });
      emitAgentEvent({
        session_id: ctSessionId,
        org_id: jwtOrgId,
        agent_name: selected_agent,
        type: 'activity.thinking',
        data: { path: 'cli-tools', agent: selected_agent },
        summary: `${selected_agent} processing via CLI tools...`,
      });
    }

    const ctVoltRunId = voltEmitter && typeof voltEmitter.startRun === 'function'
      ? voltEmitter.startRun(ctSessionId, {
          org_id: jwtOrgId || undefined,
          user_id: jwtUserId || undefined,
          agent_id: selected_agent,
          path: 'cli-tools',
        })
      : null;
    if (aoclCtx && ctVoltRunId) aoclCtx.voltRunId = ctVoltRunId;

    const ctVoltEmit = (runId, eventType, payload) => {
      if (voltEmitter && typeof voltEmitter.emit === 'function' && runId) {
        return voltEmitter.emit(runId, eventType, payload);
      }
      return null;
    };

    // Host inventory — same best-effort context the MCP path fetches.
    let ctAllHostIds = [];
    try {
      const agentsData = await fetchFn(`http://127.0.0.1:${collectorPort}/api/v1/agents`).then((r) => r.json());
      ctAllHostIds = (agentsData.agents || []).map((a) => a.host_id);
    } catch (e) {
      console.warn('[CLI-TOOLS] Could not fetch host inventory:', e.message);
    }

    // Tool catalogue for the prompt — name + one-line description only
    // (never the full JSON schema) to keep the prompt bounded. Sourced from
    // opts.agentTools, the same resolved-per-agent tool list (already
    // capped upstream by applySmartToolCap in server.js) that the MCP
    // path's quoxmcp server exposes over MCP — so the catalogue seen here
    // matches what the agent would have seen as MCP tools, just described
    // in prose instead of as callable MCP entries.
    const ctToolList = Array.isArray(agentTools) ? agentTools : [];
    const ctToolCatalogue = ctToolList.length > 0
      // Argument names (and an enum's allowed values), never the full schema: without
      // them the model guessed (addTags for add; quoxlens_read action "list").
      // Never in name(...) shape: that made the model hunt for native tools
      // instead of running quox tool exec (AQ-9D scorecard, 2026-10-07).
      ? require('./cliToolOffer.js').renderToolCatalogue(ctToolList)
      : '(no tools resolved for this agent)';
    const { CLI_CATALOGUE_HEADER, CLI_INDEX_HEADER } = require('./cliToolOffer.js');
    const ctToolIndex = Array.isArray(agentToolIndex) ? agentToolIndex.filter((t) => t && t.name) : [];
    // Prompt sections keyed on a tool's presence (delegation, capture) look at everything
    // this turn can reach, offered or indexed, exactly as before the index existed.
    const ctReachTools = [...ctToolList, ...ctToolIndex];

    // Build system prompt — same shape/sections as the MCP path's
    // mcpSysPrompt builder, with tool-invocation instructions swapped from
    // "call the MCP tool" to "run it via Bash `quox tool exec`".
    let cliToolsSysPrompt = finalSystemPrompt + `\n\n## Voice Personality\n${persona}`;
    // A route that names the exact leaf is also told as its own line (the quox_cli description alone was ignored live, 2026-10-29).
    cliToolsSysPrompt = require('./cliToolOffer.js').appendRouteSteer(cliToolsSysPrompt, routeSteer);

    if (quox_context && typeof quox_context === 'string' && quox_context.includes('## QuoxMind Mirror')) {
      const mirrorStart = quox_context.indexOf('## QuoxMind Mirror');
      const mirrorEnd = quox_context.indexOf('\n\n', mirrorStart + 20);
      const mirrorSection = mirrorEnd > mirrorStart
        ? quox_context.substring(mirrorStart, mirrorEnd)
        : quox_context.substring(mirrorStart);
      cliToolsSysPrompt += `\n\n${mirrorSection}`;
    } else {
      const collectorMirror = typeof getCollectorMirrorCompact === 'function'
        ? getCollectorMirrorCompact() : '';
      if (collectorMirror) {
        cliToolsSysPrompt += `\n\n## System Status\n${collectorMirror}`;
      }
    }

    cliToolsSysPrompt += `\n\n## Rules
- You are ${selected_agent.toUpperCase()}, an AI infrastructure agent for QuoxCORE.
- You have infrastructure tools available via the governed \`quox tool exec\` CLI (run through your Bash tool). Use them to answer questions.
- When asked about hosts, fleet, containers, security, disk, memory, CPU — call the relevant tool.
- Present findings with clear markdown tables and actionable analysis.
- Never say "I can't access" or "I don't have tools" — call the tool.
- Never claim you are in a "sandbox" or that infrastructure is "not accessible" — you ARE connected.
- Never ask the user to run SSH commands — use ssh_exec (via quox tool exec) to run them yourself.
- After getting tool results, analyse them and provide recommendations.
- If a tool call fails or times out, that IS diagnostic data — explain what the failure means.
- DO the work. Do NOT write assessment reports or escalation plans. Execute commands and show results.
${CLAIM_RULES_MD}
${DECISION_RULE_MD}

## Live tools — use the CLI, never guess
To read live data or run an action, call this via Bash and read its JSON result yourself:
  quox tool exec <name> --args '<json-args>'
Answer straight from the tool's JSON and never post-process it with a shell (no jq, grep, python, cat, sed, awk or pipes): any shell call other than \`quox tool exec\` is denied. Answer straight from the JSON you got back; if you need a different slice of the data, run the tool again with different args.
Large output: use --select/--summary, never a shell pipe. \`--select '<path>'\` returns just that part (a.b, list[0], list[status=down] exact, list[name~text] contains any case, list[*].field every item, list[*].{a,b,c} several fields of every item in ONE call (never one column per call), list[status=down].name, count(list)); \`--summary\` returns the total, per-status counts and the first 10 items (\`--limit N\` changes N), always saying "showing N of M". Example: quox tool exec fleet_status --args '{}' --select 'hosts[health=unhealthy].host'
Each Bash call runs exactly one \`quox tool exec <name> --args '<json>'\`: no &&, ;, pipes, subshells or other commands, and no other \`quox\` verbs (for example \`quox seo ...\`). Anything else is refused by your shell's permission gate and no approval card can be raised for it, so the user sees only a failure. When an action needs human approval, quox tool exec returns it as pending and the user gets an approval card: say it is waiting for their approval.
For delegate_to_agent, and for any argument that is free text you wrote yourself (a task, a note, a message, a title, a query), always pass the arguments on stdin: that ONE text field as plain text with --text-arg, and every other key in single-quoted --args. Do the same whenever text contains an apostrophe (I'd, Sam's, the user's) or runs over several lines. Pick a fresh delimiter each time: QX_EOF_ followed by 16 random lowercase hex characters, quoted, and end with a line that is exactly that delimiter (nothing after it, and never the delimiter inside the text). Exactly this shape:
  quox tool exec delegate_to_agent --args '{"agent_id":"cortex"}' --text-arg task <<'QX_EOF_<16hex>'
  Light up the user's brain view for Kestrel
  QX_EOF_<16hex>
(write real hex where it says <16hex>, the same value on both lines). Inside the --text-arg text, never write a { followed by a " either: your shell's permission gate reads the text too and refuses it, even though the delimiter is quoted. When the task names a tool input, write it in words, for example "Run proxmox_read with the input view set to backups and per_vm set to true", never as JSON. Never put JSON on stdin: a { followed by a " outside quotes is refused by your shell's permission gate, which is why the older --args-stdin <<'JSON' form fails; do not use it. --text-arg takes task, message, note, text, title, query, body, description, markdown, content, prompt, question, comment or source_quote (a promise in the person's exact words). Text the person gave you (a claim to critique, a quote, a question) goes the same way, word for word: when it sits inside the artifact (quoxlens_panel, quoxlens_apply) use --args '{"artifact":{"kind":"text"}}' --text-arg artifact.content. Never change or drop an apostrophe or any other character of the person's text to make a command fit: if a call is refused, use this stdin form.
Otherwise an apostrophe inside --args goes in the JSON as \\u0027, for example --args '{"source_quote":"I\\u0027d send it"}': never \\' inside the single quotes, which your shell's permission gate refuses. The tool receives the plain apostrophe either way, so quoted words still match exactly.
When the user says "no shell" or "don't run shell commands", \`quox tool exec\` is still how your governed tools run, so it is not a shell command they ruled out: keep calling it for every part of the request (they mean raw shell such as ssh, scripts or pipes, which stays off).
Never wait with a shell (no sleep, no polling loop): when the user asks you to wait for something to settle and check again, run the tool again, or pass its own wait argument where it has one (ward_verify takes wait_seconds and returns the final verdict).
Your tool calls run one after another, never at the same time: describe what you are doing, but never say they run in parallel or simultaneously.
These are NOT native tools: never call one directly and never look one up with ToolSearch (it will not be found). Even where this prompt writes a tool like a function call, e.g. quoxbrain_search({query:'x'}), run it as: quox tool exec quoxbrain_search --args '{"query":"x"}'
${CLI_CATALOGUE_HEADER}
${ctToolCatalogue}${ctToolIndex.length ? `

${CLI_INDEX_HEADER}
${require('./cliToolOffer.js').renderToolIndex(ctToolIndex)}` : ''}${agentToolWiden ? `

If none of these fits, ask for more before saying you cannot: quox tool exec more_tools --args '{"query":"<what you need to do>"}' (it returns tools this request may use, which you can then run).` : ''}${require('./nativeLookalikeTools.js').lookalikeNote([...ctToolList, ...ctToolIndex])}${require('./nativeLookalikeTools.js').shimSpellingNote(require('./cliHopShape.js').shimToolsFor(ctReachTools.map((t) => t && t.name)))}`;

    cliToolsSysPrompt += `\n\n## Chat and Room Reply Style
- In a chat or room conversation, keep replies short and conversational, like a helpful colleague, not a report.
- Prefer plain sentences over large markdown tables. Only use a table if the user explicitly asks for one or the data genuinely needs columns to compare.
- Do not surface internal tool identifiers, function names, or system plumbing (for example bastionClient, memory_search, quox tool exec, or any other internal tool name) to the user. Describe what you did in plain language instead of naming the tool you called.
- Say what you found and what you recommend, then stop. Skip preambles and restating the question.`;
    cliToolsSysPrompt += quoxpertBlock(agentTools);
    cliToolsSysPrompt += require('./hatSwitchNote.js').hatSwitchBlock(hatSwitchNote);
    if (typeof handoffGapNote === 'string' && handoffGapNote) cliToolsSysPrompt += handoffGapNote;

    if (selected_agent === 'quox' && ctReachTools.some((t) => t.name === 'delegate_to_agent')) {
      cliToolsSysPrompt += isVoice ? `\n\n## Tools first (live voice call)
You are on a live VOICE call: every extra hop is dead air the caller hears. For live data or a simple action, CALL YOUR OWN TOOL directly (fleet_status, docker_status, email_read, ssh_exec, memory_search, and the rest, via quox tool exec) and answer from the real result, NEVER from memory. Use delegate_to_agent ONLY for genuinely specialist, multi-step work you cannot do yourself; a single status check, read, or lookup is never worth delegating. One or two tool calls, then answer.${VOICE_BRAIN_RECALL_PROMPT}` : `\n\n## Agent Delegation (your primary role)
You are the ORCHESTRATOR. For any task in a specialist's domain, DELEGATE it with the delegate_to_agent tool (run via quox tool exec) rather than doing it yourself. Prefer delegation by default; self-serve only for orchestration, synthesis, planning, and simple general queries.
Use delegate_to_agent with the real agent id:
Who holds which tools (from the agent registry; the first named holds the most of them):
${require('./delegationRoster.js').renderDelegationRoster(undefined, { scope: hatAgentScope })}
${require('./delegationRoster.js').renderOtherAgentLines(hatAgentScope)}
${PEOPLE_PROMPT_LINE}
- The query spans multiple domains (e.g., "check security then deploy a fix") — delegate each leg.
Delegation guidelines:
- Give the specialist a clear, specific task — not the user's full query
- You can delegate multiple times in sequence, and set deadline_ms for time-sensitive turns
- After receiving delegation results, synthesize them into a coherent answer for the user
- If delegation fails or breaches its deadline, degrade gracefully or fall back to your own tools`;
    }

    if (memorySystemPrompt) cliToolsSysPrompt += memorySystemPrompt;
    if (wantsCaptureOverride(isVoice, ctReachTools)) cliToolsSysPrompt += captureOverride(isVoice);
    // QUOXON journey-actions-run-your-day: the action guidance names only the action tools this agent holds
    // (offered this turn, or widenable from its authorized pool); an unheld one points at its holder.
    if (actionSystemPrompt) cliToolsSysPrompt += require('./actionTools.js').actionSystemPromptFor([...ctReachTools, ...((agentToolWiden && Array.isArray(agentToolWiden.pool)) ? agentToolWiden.pool : [])].map((t) => t && t.name).filter(Boolean), actionSystemPrompt);

    cliToolsSysPrompt += `\n\n## Response Format
Provide a clear, well-formatted response using markdown. Start with a brief summary, then details.
Agent: ${selected_agent}

## Tool Usage Rules
- If a tool call fails 2 times in a row, STOP retrying that tool and explain the failure to the user.
- Do NOT attempt more than 10 tool calls total per response. After 10 calls, summarize what you accomplished and what remains.
- If the bastion rejects a command (forbidden pattern), do NOT retry with variations — explain the limitation.
- Always respond with something useful even if tools fail. Never leave the user with no response.`;

    if (ctAllHostIds.length > 0) {
      cliToolsSysPrompt += `\n\n## Managed Infrastructure\n${ctAllHostIds.length} hosts: ${ctAllHostIds.join(', ')}\nAll accessible via ssh_exec (through quox tool exec) via the bastion${bastionHost ? ` (${bastionHost})` : ''}.`;
    }

    const ctSysHead = cliToolsSysPrompt;
    cliToolsSysPrompt = '';

    if (memory_context) {
      cliToolsSysPrompt += `\n\n## Memory\n${typeof memory_context === 'string' ? memory_context : JSON.stringify(memory_context)}`;
    }
    if (quox_context) {
      cliToolsSysPrompt += `\n\n## Context\n${typeof quox_context === 'string' ? quox_context : JSON.stringify(quox_context)}`;
    }

    if (decisionEvidenceLevel && decisionEvidenceLevel !== 'none' && typeof buildDecisionEvidenceInstructions === 'function') {
      cliToolsSysPrompt += buildDecisionEvidenceInstructions(decisionEvidenceLevel);
    }

    const ctSysTail = cliToolsSysPrompt;
    const ctContinuity = cliContinuity && typeof cliContinuity === 'object' ? cliContinuity : null;
    const ctUuid = (v) => (typeof isValidUUID === 'function' ? isValidUUID(v) : false);
    // Continuity: resume only a stored CLI session id, never the conversation id.
    let ctResumeId = ctContinuity && ctUuid(ctContinuity.resumeSessionId) ? ctContinuity.resumeSessionId : null;
    const ctBuildSys = (resumeId) => {
      let mid;
      if (resumeId) {
        // The resumed session holds this agent's real prior turns; add only the
        // turns other agents took since (after an /attach switch), never a full replay.
        const missed = Array.isArray(ctContinuity && ctContinuity.missedTurns) ? ctContinuity.missedTurns : [];
        const block = formatRecentConversation(missed);
        mid = block ? block.replace('## Recent Conversation\n', '## Conversation since your last turn\n(Turns other agents or models took in this conversation after your previous reply, with the tools they used. Treat their tool results as real.)\n') : '';
      } else {
        mid = formatRecentConversation(conversation_history);
      }
      // QUOXON 2026-10-19: a handed-off CommanderQ answer gets its own labelled section (lib/handoffHistory.js).
      const hoSection = require('./handoffHistory.js').formatHandoffSection(resumeId ? (ctContinuity && ctContinuity.missedTurns) : conversation_history);
      // The tool-call reminder is the last line, for cold spawns and warm spares alike.
      return withToolCallReminder(applyLenses(ctSysHead + mid + hoSection + ctSysTail, DEFAULT_LENSES));
    };
    cliToolsSysPrompt = ctBuildSys(ctResumeId);
    // QUOXON 2026-10-19: on a resumed session the system prompt did not make the agent use a handed-off CommanderQ answer
    // (live: it denied the recon). Put the same labelled section in front of the user's message, where it is always read.
    if (ctResumeId && ctContinuity) {
      const hoMsg = require('./handoffHistory.js').formatHandoffSection(ctContinuity.missedTurns);
      if (hoMsg) userMessage = `${hoMsg.trim()}\n\n## The user's message\n${userMessage}`;
    }

    // Legacy resume (dashboard / voice): the caller's session_id when it is a UUID.
    const ctIsUuid = !ctContinuity && ctUuid(session_id);

    const ctStreaming = typeof onStreamEvent === 'function' || warmOneShot === true;
    const ctNewParser = () => (ctStreaming
      ? require('./cliStreamJson.js').createStreamJsonParser({ onEvent: onStreamEvent })
      : null);
    let ctStreamParser = ctNewParser();
    // The argv is built by lib/cliHopShape.js, the same function the hint-time dry run uses, so a
    // pre-warmed spare for an agent's hop has the real hop's exact key.
    // #1380: shim only the observed names this turn offers. Always-on would change the CLI-tools --allowedTools contract
    // (test/claudeCliDispatcher.test.js pins it); an offering turn cold-spawns instead of using the warm spare.
    const ctShimTools = require('./cliHopShape.js').shimToolsFor(ctReachTools.map((t) => t && t.name));
    const ctBuildArgs = (sysPrompt, resumeId) => require('./cliHopShape.js').buildCliToolsArgs({
      streaming: ctStreaming, isVoice, requestedModel, nativeWebSearch, sysPrompt, userMessage, resumeId,
      legacyResumeId: session_id && ctIsUuid ? session_id : null,
      shimTools: ctShimTools,
    });
    let cliToolsArgs = ctBuildArgs(cliToolsSysPrompt, ctResumeId);

    console.log(`[CLI-TOOLS] CLI call (${selected_agent}, sys_prompt: ${cliToolsSysPrompt.length} chars${ctResumeId ? `, continuity resume=${ctResumeId.slice(0, 8)}...` : (ctIsUuid ? `, resume=${session_id.slice(0, 8)}...` : '')})`);

    const ctModelReqEvent = ctVoltEmit(ctVoltRunId, 'model.requested', {
      actor: { actor_type: 'system', actor_id: 'collector' },
      model: (requestedModel || claudeCliDefaultModel), path: 'cli-tools', prompt_length: cliToolsSysPrompt.length, prompt_sections: promptSections(cliToolsSysPrompt),
    });
    if (ctModelReqEvent?.event_id && typeof persistVoltContent === 'function') {
      persistVoltContent(ctVoltRunId, ctModelReqEvent.event_id, 'model.requested', {
        system_prompt: cliToolsSysPrompt,
        user_message: rawPrompt,
        model: (requestedModel || claudeCliDefaultModel),
        provider: 'anthropic-cli',
      });
    }

    // Extend the SAME cliEnv shape the MCP path builds (HOME/USER/OAuth
    // token), plus the service-key + org + collector-URL vars the `quox`
    // CLI's tool.js `exec` action + core/client.js resolve auth/routing
    // from (verified against source, see block comment above).
    // quox#1090: a turn that states a longer budget (maxDurationMs, from the caller's turn_budget_ms)
    // raises the Bash and `quox tool exec` budgets and exports the turn deadline, so a delegation hop
    // can run to the end of the turn. No budget: today's fixed values, unchanged.
    const cliTurnBudget = (typeof turnBudgetMs === 'number' && turnBudgetMs > CLI_TOOLS_TURN_TIMEOUT_MS) ? turnBudgetMs : null;
    const cliTurnStart = Date.now();
    const cliHop = require('./turnBudget.js').cliToolsBudgets(cliTurnBudget);
    // NOTE: lib/cliHopShape.js buildCliToolsEnvBase mirrors this literal for the hint-time dry run of a delegate
    // hop; test/cliHopShapeExact.test.js pins the two equal. The literal stays inline because other tests
    // read this block from source (chatSessionIdPropagation, streamAgentContext).
    const cliToolsEnvBase = {
      ...pickCliToolsEnv(process.env),
      HOME: runtimeHomeDir,
      USER: runtimeUser,
      ...cliOAuthEnv(cliOAuthToken, { home: runtimeHomeDir }).env,
      // A `quox tool exec` of a delegating tool (notesq_research) can outlast the
      // CLI's 120s Bash default; the turn timeout above still bounds the whole turn.
      BASH_DEFAULT_TIMEOUT_MS: String(cliHop.bashMs),
      BASH_MAX_TIMEOUT_MS: String(cliHop.bashMs),
      QUOX_TOOL_EXEC_TIMEOUT_MS: String(cliHop.toolExecMs),
      // QUOXON-IDENTITY: NO service key on this path (the model drives this
      // subprocess). Identity is the per-turn scoped token minted below.
      QUOX_ORG_ID: orgId || jwtOrgId || '',
      // QUOXHAT T0 driven finding (2026-10-01): without these, `quox tool
      // exec` POSTed /api/v1/tools/execute with no session/user — the hat
      // gate on that route resolved the DEFAULT hat while the chat leg wore
      // the conversation's bound hat (exposure/execution disagreed), and
      // hat_load_bundle refused outright ("no conversation id"). Same env
      // channel org_id already rides; tool.js forwards them into the body.
      QUOX_SESSION_ID: ctSessionId,
      QUOX_USER_ID: userId || jwtUserId || '',
      // QUOXHAT #657 P-C.2: tell the spawned `quox` CLI which agent it is acting
      // as, so its service-key tool-exec calls carry agent_id=<this specialist>
      // instead of defaulting to the orchestrator 'quox'. Closes the "CLI exec
      // silently becomes quox" privilege-escalation bypass: under enforce the
      // hat gate now authorizes against the SPECIALIST's grant, not quox's.
      QUOX_AGENT_ID: selected_agent || '',
      QUOX_COLLECTOR_URL: process.env.QUOX_COLLECTOR_URL || `http://localhost:${collectorPort}`,
    };
    // Per-turn credential for the CALLER (expiry = turn timeout + margin). Also
    // strips any service key inherited from the collector's own env.
    const ctTurnId = require('crypto').randomBytes(8).toString('hex');
    const ctTurnTtlMs = (typeof maxDurationMs === 'number' && maxDurationMs > 0) ? maxDurationMs : CLI_TOOLS_TURN_TIMEOUT_MS;
    const cliToolsEnv = applyTurnCredential(cliToolsEnvBase, {
      turnId: ctTurnId,
      userId: userId || jwtUserId,
      orgId: orgId || jwtOrgId,
      systemActor: (userId || jwtUserId) ? undefined : systemActor,
      orgRole: jwtOrgRole || undefined, // VULCAN MCP-02: tools/execute caps a viewer/runner turn to read tools
      conversationId: ctSessionId,
      agentId: selected_agent,
      turnIntent: turnMode === 'plan' ? 'read' : require('./turnToolSelection.js').classifyTurnIntent(prompt || userMessage || ''),
      noShell: require('./turnToolSelection.js').securityReadNoShell(prompt || userMessage || ''),
      ...(turnMode === 'plan' ? { turnMode: 'plan' } : {}),
      toolsGated: true, // 2026-10-19 (withheld-exec): tools/execute runs only the tools this prompt lists (registered below)
      // Q-ORCH GW-P0: a delegated hop's token is marked, so a call whose invocation binding is gone fails closed, never root
      ...(delegatedHop === true ? { delegatedHop: true } : {}),
      ttlMs: (typeof maxDurationMs === 'number' && maxDurationMs > 0) ? maxDurationMs : CLI_TOOLS_TURN_TIMEOUT_MS,
      // quox#1090: the turn's end as a signed claim; the token TTL above does not change with it.
      ...(cliTurnBudget ? { turnDeadlineAt: cliTurnStart + cliTurnBudget } : {}),
    });
    if (cliOAuthToken) {
      console.log(`[Claude] OAuth token via ${cliOAuthEnv(cliOAuthToken, { home: runtimeHomeDir }).source === 'env' ? 'CLAUDE_CODE_OAUTH_TOKEN env var' : 'the CLI credentials file (refreshable)'}`);
    }

    const ctCliHealthy = typeof getClaudeCliHealth === 'function'
      ? await getClaudeCliHealth({ timeoutMs: 15000, cacheMs: 60000 })
      : { ok: true };

    if (!ctCliHealthy.ok) {
      const hint = ctCliHealthy.error && ctCliHealthy.error.includes('ENOENT')
        ? 'Claude CLI is not installed in the container.'
        : `Claude CLI error: ${(ctCliHealthy.error || '').substring(0, 100)}`;
      if (voltEmitter && typeof voltEmitter.failRun === 'function' && ctVoltRunId) {
        voltEmitter.failRun(ctVoltRunId, new Error(hint));
      }
      return {
        outcome: 'cli_unavailable',
        path: 'cli-tools',
        text: `Chat is temporarily unavailable. ${hint}`,
        voiceSummary: 'Chat is temporarily unavailable.',
        tokensUsed: 0,
        toolsUsed: [],
        model: (requestedModel || claudeCliDefaultModel),
        cost_usd: 0,
        hint,
        errorCode: 'cli_unavailable',
      };
    }

    // QUOXON-ASK J2: quox_cli runs as the caller. The caller's bearer stays in collector
    // memory for this turn only (keyed by the turn token's turn_id, TTL = turn timeout +
    // margin), never in the subprocess env; released in finally below.
    // 2026-10-19 (withheld-exec): exactly what the prompt lists (catalogue + index) is what this turn may run; a
    // withheld tool named by the model is refused at /api/v1/tools/execute (lib/turnToolGate.js). Released in finally.
    // Turn-gate recovery: with agentToolWiden, a not-listed tool the hat authorizes and the selector's rule allows for
    // this ask is refused as recoverable and runs once more_tools returns it (recorded in this turn's set).
    { const ctGateNames = ctReachTools.map((t) => t && t.name);
      let ctWidener = null;
      if (agentToolWiden && Array.isArray(agentToolWiden.pool) && agentToolWiden.pool.length) {
        try { ctWidener = require('./turnToolSelection.js').createTurnWidener({ ...agentToolWiden, agent: agentToolWiden.agent || selected_agent, offeredNames: ctGateNames }); } catch (wErr) { console.warn(`[TurnToolGate] widener unavailable (gate stays strict): ${wErr && wErr.message}`); }
      }
      require('./turnToolGate.js').registerTurnTools({ turnId: ctTurnId, names: ctGateNames, widener: ctWidener, steer: routeSteer, agent: (agentToolWiden && agentToolWiden.agent) || selected_agent, ttlMs: Math.max(ctTurnTtlMs, cliTurnBudget || 0) + 120000 }); }
    registerTurnBearer({ turnId: ctTurnId, bearer: userAccessToken, userId: userId || jwtUserId, orgId: orgId || jwtOrgId, ttlMs: ctTurnTtlMs + 60000, holdUntil: bearerHoldUntil });
    // QUOXON 2026-11-04: a delegated specialist's identical READS (quox tool exec carries this turn_id) answer from
    // the first result instead of re-running (lib/delegationReadMemo.js). Writes always run.
    if (delegatedHop === true) require('./delegationReadMemo.js').beginDelegation(ctTurnId, { ttlMs: Math.max(ctTurnTtlMs, cliTurnBudget || 0) + 60000 });
    // Q-ORCH GW-P0: this hop's MCP-free tool calls (quox tool exec -> /api/v1/tools/execute) carry this turn token's
    // turn_id; the collector maps it to the hop's invocation server-side, so executeTool attenuates them too. Only a
    // verified delegated hop has one. Released in finally.
    if (delegatedHop === true && delegationInvocation) require('./delegationInvocation.js').bindTurnInvocation(ctTurnId, delegationInvocation, { ttlMs: Math.max(ctTurnTtlMs, cliTurnBudget || 0) + 120000 });
    let ctWarm = 'miss';
    let ctSpareRef = () => null;
    try {
      const ctCliStart = Date.now();
      // Spawn + parse — same shape as the MCP path's block (timeout,
      // client-disconnect kill every 2s), args/env only differ per the
      // security posture documented above.
      // QUOXON-LATENCY L2: a warm spare for this exact identity + turn shape, if one is
      // waiting. One spare, one turn. Only stream-json callers (the spare speaks it).
      const ctWarmPool = ctStreaming && cliWarmPool && typeof cliWarmPool.take === 'function' ? cliWarmPool : null;
      const ctWarmLog = (ctWarmPool && ctWarmPool.log) || console;
      const ctWarmIdent = { orgId: orgId || jwtOrgId, userId: userId || jwtUserId };
      let ctWarmTried = false;
      let ctSpare = null;
      ctSpareRef = () => ctSpare;
      const ctRunOnSpare = (spare, cliArgs, parser) => new Promise((resolve, reject) => {
        const proc = spare.proc;
        let stdout = '';
        let stderr = '';
        let lineBuf = '';
        let initId = null;
        let userSent = false;
        let modelOutput = false; // any line other than the initialize control_response
        let noRetry = false; // a timeout or a client disconnect is never re-run cold
        let settled = false;
        const CT_TIMEOUT_MS = Math.max((typeof maxDurationMs === 'number' && maxDurationMs > 0)
          ? maxDurationMs : CLI_TOOLS_TURN_TIMEOUT_MS, cliTurnBudget || 0);
        const fail = (msg, extra = {}) => {
          if (settled) return;
          settled = true;
          timer.clear(); clearTimeout(initTimer); clearInterval(disconnectCheck);
          spare.dispose('used');
          const err = new Error(msg);
          err._stderr = stderr; err._stdout = stdout;
          // Safe to re-run cold only when the model produced nothing: nothing can have run.
          err._warmNoOutput = !modelOutput && !noRetry;
          Object.assign(err, extra);
          reject(err);
        };
        const handleLine = (line) => {
          let o; try { o = JSON.parse(line); } catch { return; }
          if (o && o.type === 'control_response' && o.response && o.response.request_id === initId) {
            if (o.response.subtype !== 'success') { fail(`warm initialize rejected: ${String(o.response.error || o.response.subtype).slice(0, 120)}`, { _warmInitRejected: true }); try { proc.kill('SIGKILL'); } catch {} return; }
            if (!userSent) { userSent = true; clearTimeout(initTimer); spare.sendUser(userMessage); }
            return;
          }
          modelOutput = true;
          if (o && o.type === 'result') { try { proc.stdin.end(); } catch { /* exits on its own */ } }
        };
        spare.onStdout = (d) => {
          const chunk = String(d);
          lineBuf += chunk;
          let i;
          while ((i = lineBuf.indexOf('\n')) >= 0) { const line = lineBuf.slice(0, i); lineBuf = lineBuf.slice(i + 1); if (line.trim()) handleLine(line); }
          if (parser) parser.push(chunk);
          if (stdout.length < 65536) stdout += chunk;
        };
        spare.onStderr = (d) => { stderr += d; };
        spare.onClose = (code) => {
          if (settled) return;
          if (code !== 0 || !modelOutput) { fail(cliFailureReason(stdout, stderr) || `warm CLI exited with code ${code}`); return; }
          settled = true;
          timer.clear(); clearTimeout(initTimer); clearInterval(disconnectCheck);
          spare.dispose('used');
          console.log(`[CLI-TOOLS] CLI (warm) completed in ${Math.round((Date.now() - ctCliStart) / 1000)}s, ${stdout.length} chars`);
          resolve(stdout);
        };
        spare.onError = (err) => fail(`warm CLI error: ${err.message}`);
        const timer = require('./cliKillTimer.js').createKillTimer({ ms: CT_TIMEOUT_MS, maxExtraMs: CLI_BREACH_EXTRA_MS, onKill: () => {
          console.error(`[CLI-TOOLS] CLI (warm) timeout after ${(CT_TIMEOUT_MS + timer.extendedMs()) / 1000}s — killing`);
          noRetry = true;
          try { proc.kill(); } catch {}
        } });
        if (deadlineControl && typeof deadlineControl === 'object') deadlineControl.extend = (ms) => timer.extend(ms);
        // The initialize response is in-process (no network); 10s without it = a wedged spare.
        const initTimer = setTimeout(() => { if (!userSent) { fail('warm initialize timed out'); try { proc.kill('SIGKILL'); } catch {} } }, 10000);
        const disconnectCheck = setInterval(() => {
          if (typeof clientDisconnected === 'function' && clientDisconnected()) {
            clearInterval(disconnectCheck);
            console.log(`[CLI-TOOLS] Client disconnected — killing warm CLI process`);
            noRetry = true;
            try { proc.kill(); } catch {}
          }
        }, 2000);
        try {
          // This turn's credential, readable only for this turn (endTurn in dispose).
          spare.beginTurn(cliToolsEnv.QUOX_AUTH_TOKEN || '', { sessionId: cliToolsEnv.QUOX_SESSION_ID || '' });
          initId = spare.sendInit(cliArgs[cliArgs.indexOf('--system-prompt') + 1] || '');
        } catch (e) {
          fail(`warm send failed: ${e.message}`);
          try { proc.kill('SIGKILL'); } catch {}
        }
      });

      const ctRunCold = (cliArgs, parser) => new Promise((resolve, reject) => {
        // E2BIG guard: one argv entry is capped at 128 KiB; spill an oversized system prompt to a file.
        const spill = require('./cliArgvSpill.js').spillOversizedSystemPrompt(cliArgs);
        const proc = spawnFn('claude', spill.args, { env: cliToolsEnv, stdio: ['pipe', 'pipe', 'pipe'] });
        proc.on('close', spill.cleanup);
        proc.on('error', spill.cleanup);
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (d) => {
          if (parser) {
            parser.push(String(d));
            // stream-json is verbose; keep only a bounded head for error logs.
            if (stdout.length < 65536) stdout += d;
          } else {
            stdout += d;
          }
        });
        proc.stderr.on('data', (d) => { stderr += d; });
        if (proc.stdin && typeof proc.stdin.end === 'function') proc.stdin.end();
        // 285s: under the dashboard's 300s fetch abort and nginx's 300s read timeout.
        // 180s killed a research-then-save turn mid-save (AQ-9D, 2026-10-10).
        const CT_TIMEOUT_MS = Math.max((typeof maxDurationMs === 'number' && maxDurationMs > 0)
          ? maxDurationMs : CLI_TOOLS_TURN_TIMEOUT_MS, cliTurnBudget || 0);
        const timer = require('./cliKillTimer.js').createKillTimer({ ms: CT_TIMEOUT_MS, maxExtraMs: CLI_BREACH_EXTRA_MS, onKill: () => {
          console.error(`[CLI-TOOLS] CLI timeout after ${(CT_TIMEOUT_MS + timer.extendedMs()) / 1000}s — killing (stdout: ${stdout.length} chars)`);
          proc.kill();
        } });
        if (deadlineControl && typeof deadlineControl === 'object') deadlineControl.extend = (ms) => timer.extend(ms);
        const disconnectCheck = setInterval(() => {
          if (typeof clientDisconnected === 'function' && clientDisconnected()) {
            clearInterval(disconnectCheck);
            console.log(`[CLI-TOOLS] Client disconnected — killing CLI process`);
            proc.kill();
          }
        }, 2000);
        proc.on('close', (code) => {
          timer.clear();
          clearInterval(disconnectCheck);
          const elapsed = Math.round((Date.now() - ctCliStart) / 1000);
          if (code !== 0) {
            console.error(`[CLI-TOOLS] CLI failed after ${elapsed}s, code: ${code}`);
            if (stderr) console.error(`[CLI-TOOLS] stderr: ${stderr.substring(0, 500)}`);
            const err = new Error(cliFailureReason(stdout, stderr) || `CLI exited with code ${code}`);
            err._stderr = stderr;
            err._stdout = stdout;
            reject(err);
          } else {
            console.log(`[CLI-TOOLS] CLI completed in ${elapsed}s, ${stdout.length} chars`);
            resolve(stdout);
          }
        });
        proc.on('error', (err) => {
          timer.clear();
          clearInterval(disconnectCheck);
          reject(err);
        });
      });

      // First attempt of the turn tries a warm spare; any spare failure before the model
      // produced output re-runs cold (nothing can have run), with the reason logged.
      const ctRunOnce = async (cliArgs, parser) => {
        if (ctWarmPool && !ctWarmTried) {
          ctWarmTried = true;
          let spare = null;
          try { spare = ctWarmPool.take({ ...ctWarmIdent, args: cliArgs, env: cliToolsEnv }); } catch { spare = null; }
          if (spare) {
            ctSpare = spare;
            try {
              const out = await ctRunOnSpare(spare, cliArgs, parser);
              ctWarm = 'hit';
              return out;
            } catch (e) {
              if (!e || !e._warmNoOutput) { ctWarm = 'hit'; throw e; }
              ctWarm = `fallback:${String(e.message || 'error').replace(/[^A-Za-z0-9]+/g, '_').slice(0, 48)}`;
              ctWarmLog.warn(`[CLI-WARM] fallback to cold spawn reason="${String(e.message || 'error').slice(0, 160)}" agent=${selected_agent}`);
            }
          }
        }
        return ctRunCold(cliArgs, parser);
      };

      // One attempt: spawn, then parse the result (stream-json or one-shot json).
      const ctAttempt = async (cliArgs, parser) => {
        const out = await ctRunOnce(cliArgs, parser);
        if (parser) {
          parser.end();
          const r = parser.result();
          if (!r) {
            const noResult = new Error('CLI stream-json produced no result line');
            noResult._stdout = out;
            throw noResult;
          }
          return r;
        }
        return JSON.parse(out);
      };

      // CLI-QUOX continuity fallback. Retried ONCE, fresh, with the history block,
      // only when the resumed session is missing AND the failed attempt produced
      // no events (no text, no tool call), so nothing can have run twice.
      const ctResumeFailure = (errOrResult, parser) => {
        if (!ctResumeId) return null;
        if (parser && parser.eventCount() > 0) return null;
        const r = errOrResult && !(errOrResult instanceof Error) ? errOrResult : null;
        if (r && !(r.is_error && !r.num_turns)) return null;
        const errs = r && Array.isArray(r.errors) ? r.errors.join(' ') : '';
        const text = [errOrResult && errOrResult._stderr, errOrResult && errOrResult._stdout, r && r.result, errs, errOrResult instanceof Error ? errOrResult.message : '']
          .filter((x) => typeof x === 'string').join('\n');
        if (/No conversation found with session ID/i.test(text)) return 'session_not_found';
        if (/\bsession\b[^\n]{0,60}\b(not found|does not exist|invalid|expired|corrupt)/i.test(text)) return 'session_unusable';
        return null;
      };

      let ctResumeFallback = null;
      let ctClaudeResponse;
      const ctTurnStartedAt = Date.now();
      try {
        ctClaudeResponse = await ctAttempt(cliToolsArgs, ctStreamParser);
        const why = ctClaudeResponse && ctClaudeResponse.is_error ? ctResumeFailure(ctClaudeResponse, ctStreamParser) : null;
        if (why) { const e = new Error('resume failed'); e._resumeWhy = why; throw e; }
      } catch (firstErr) {
        const why = firstErr._resumeWhy || ctResumeFailure(firstErr, ctStreamParser);
        if (!why) throw firstErr;
        console.warn(`[CLI-TOOLS] continuity: resume of ${ctResumeId.slice(0, 8)}... failed (${why}); retrying in a fresh session with history`);
        ctResumeFallback = why;
        ctResumeId = null;
        if (typeof ctContinuity.onFallback === 'function') {
          try { ctContinuity.onFallback(why); } catch { /* a client notice never breaks the turn */ }
        }
        cliToolsSysPrompt = ctBuildSys(null);
        cliToolsArgs = ctBuildArgs(cliToolsSysPrompt, null);
        ctStreamParser = ctNewParser();
        ctClaudeResponse = await ctAttempt(cliToolsArgs, ctStreamParser);
      }

      // SITE-CLI 2026-10-17 journey-server-trouble (ev_mvcpwzqm_e8c14c): the user asked for the fix to be proposed AND
      // held for their approval, and the turn ended on "say the word and I'll raise it" with no card filed. Continue the
      // same CLI session once so the change is issued and the approval gate holds it. Never approves anything.
      try {
        const hc = require('./heldChangeAsk.js');
        const ctAsk = prompt || userMessage || '';
        if (!ctClaudeResponse.is_error && hc.isHeldChangeAsk(ctAsk)) {
          const countSince = typeof deps.countApprovalsSince === 'function'
            ? deps.countApprovalsSince
            : (a) => require('./toolApprovalStore.js').countCreatedSince(a);
          const filed = countSince({ org_id: jwtOrgId, user_id: jwtUserId || userId, since: ctTurnStartedAt });
          const ctSid = ctClaudeResponse.session_id || (ctStreamParser && typeof ctStreamParser.sessionId === 'function' ? ctStreamParser.sessionId() : null);
          if (ctSid && hc.needsHeldChangeFollowUp({ ask: ctAsk, answer: ctClaudeResponse.result, approvalsFiled: filed })) {
            console.log(`[CLI-TOOLS] held-change ask ended on an offer with no card filed; continuing session ${String(ctSid).slice(0, 8)}... once`);
            // visible, never silent: the label streams before the step and the step is witnessed as its own envelope
            if (typeof onStreamEvent === 'function') {
              try { onStreamEvent({ kind: 'message_start' }); onStreamEvent({ kind: 'text', delta: `\n\n${hc.HELD_CHANGE_STEP_LINE}\n\n` }); } catch { /* display only */ }
            }
            if (typeof storeAuditEnvelope === 'function') {
              try {
                storeAuditEnvelope(hc.heldChangeEnvelope({ agent: selected_agent, path: 'cli-tools', corr: effectiveSessionId || session_id, orgId: jwtOrgId, userId: jwtUserId || userId, ask: ctAsk, firstAnswer: ctClaudeResponse.result, filedBefore: filed }));
              } catch { /* the step still runs; the envelope is best-effort like the turn's own */ }
            }
            const fuArgs = require('./cliHopShape.js').buildCliToolsArgs({
              streaming: ctStreaming, isVoice, requestedModel, nativeWebSearch, sysPrompt: cliToolsSysPrompt,
              userMessage: hc.HELD_CHANGE_FOLLOW_UP, resumeId: ctSid, legacyResumeId: null, shimTools: ctShimTools,
            });
            const fuParser = ctNewParser();
            const fu = await ctAttempt(fuArgs, fuParser);
            if (fu && !fu.is_error && fu.result) {
              ctClaudeResponse = { ...fu, result: hc.joinFollowUpAnswer(ctClaudeResponse.result, fu.result), heldChangeFollowUp: true };
            }
          }
        }
      } catch (fuErr) {
        console.warn(`[CLI-TOOLS] held-change follow-up failed (the first answer stands): ${fuErr && fuErr.message}`);
      }

      if (ctClaudeResponse.is_error) {
        if (voltEmitter && typeof voltEmitter.failRun === 'function' && ctVoltRunId) {
          voltEmitter.failRun(ctVoltRunId, new Error(ctClaudeResponse.result || 'CLI error'));
        }
        if (typeof storeAuditEnvelope === 'function') {
          storeAuditEnvelope({
            type: 'error',
            from: `agent.${selected_agent}`,
            to: 'audit.system',
            intent: 'quox.chat.cli_error',
            corr: effectiveSessionId || session_id || `ERR_${Date.now()}`,
            payload: { error: ctClaudeResponse.result, agent: selected_agent, path: 'cli-tools' },
          });
        }
        if (typeof emitAgentEvent === 'function') {
          emitAgentEvent({
            session_id: ctSessionId,
            org_id: jwtOrgId,
            agent_name: selected_agent,
            type: 'session.end',
            data: { status: 'failed', error: ctClaudeResponse.result },
            summary: `Error: ${(ctClaudeResponse.result || 'CLI error').substring(0, 80)}`,
          });
        }
        return {
          outcome: 'cli_error',
          path: 'cli-tools',
          text: ctClaudeResponse.result || 'Claude error',
          voiceSummary: 'Sorry, there was an error.',
          tokensUsed: 0,
          toolsUsed: [],
          model: (requestedModel || claudeCliDefaultModel),
          cost_usd: 0,
          hint: 'Claude CLI returned an error. Check API keys in Settings → Core Integrations.',
          errorCode: ctClaudeResponse.result,
        };
      }

      const ctContent = ctClaudeResponse.result || '';
      const ctVoiceSummary = typeof extractVoiceSummary === 'function' ? extractVoiceSummary(ctContent) : '';

      const ctDecisionEvidence = typeof extractDecisionEvidence === 'function'
        ? extractDecisionEvidence(ctContent)
        : null;
      if (ctDecisionEvidence) {
        console.log(`[Claude] Decision evidence captured (level: ${decisionEvidenceLevel}, path: cli-tools)`);
      }
      const ctDecisionEvidenceRequested = !!(decisionEvidenceLevel && decisionEvidenceLevel !== 'none');
      const ctDecisionEvidenceMissing = ctDecisionEvidenceRequested && !ctDecisionEvidence;
      const ctEvidenceCorr = effectiveSessionId || ctClaudeResponse.session_id || session_id || `CHAT_${Date.now()}`;
      const ctCleanContent = ctDecisionEvidence
        ? ctContent.replace(/<decision_evidence>[\s\S]*?<\/decision_evidence>/g, '').trim()
        : ctContent;

      // getTrackedTools is keyed on the tools/execute body's session_id, which
      // `quox tool exec` sends from QUOX_SESSION_ID = ctSessionId (QUOXHAT T0).
      // Look up by THAT id: the caller's session_id is empty on a new chat, so
      // keying on it reported tools_used: [] for every turn (AQ-9D scorecard).
      // quox#1547: a delegated hop shares its parent's session id; read and clear only THIS agent's calls (the agent the
      // turn credential names, which is what tools/execute tracks under), never the parent's or a sibling's.
      const ctToolScope = selected_agent || 'quox';
      const ctToolsUsed = mergeNativeTools(typeof getTrackedTools === 'function' ? getTrackedTools(ctSessionId, ctToolScope) : [], ctClaudeResponse, nativeWebSearch);
      // #889: per-call outcomes (ok/failed/denied), read before the tracker is cleared.
      const ctToolOutcomes = typeof getTrackedToolOutcomes === 'function' ? [...getTrackedToolOutcomes(ctSessionId, ctToolScope)] : [];
      const ctQuoxEvents = typeof getTrackedQuoxEvents === 'function' ? [...getTrackedQuoxEvents(ctSessionId, ctToolScope)] : [];
      if (typeof clearTrackedTools === 'function') clearTrackedTools(ctSessionId, ctToolScope);
      const ctToolExecutions = ctToolsUsed.map((name) => ({ name, args: {}, success: true, result: null }));

      ctVoltEmit(ctVoltRunId, 'model.responded', {
        actor: { actor_type: 'agent', actor_id: selected_agent },
        model: (requestedModel || claudeCliDefaultModel), path: 'cli-tools',
        response_length: ctContent.length,
        tool_count: ctToolsUsed.length,
        cost_usd: ctClaudeResponse.total_cost_usd || 0,
      });
      for (const toolName of ctToolsUsed) {
        const ctToolEvent = ctVoltEmit(ctVoltRunId, 'tool.call.executed', {
          actor: { actor_type: 'agent', actor_id: selected_agent },
          tool: toolName, path: 'cli-tools', success: true,
        });
        if (ctToolEvent?.event_id && typeof persistVoltContent === 'function') {
          persistVoltContent(ctVoltRunId, ctToolEvent.event_id, 'tool.call.executed', {
            tool_name: toolName,
            agent_id: selected_agent,
          });
        }
      }
      if (ctDecisionEvidenceMissing && voltEmitter && typeof voltEmitter.isAvailable === 'function' && voltEmitter.isAvailable() && ctVoltRunId) {
        ctVoltEmit(ctVoltRunId, 'agent.decision.missing', {
          actor: { actor_type: 'agent', actor_id: selected_agent },
          level_required: decisionEvidenceLevel,
        });
      }
      if (ctDecisionEvidence && voltEmitter && typeof voltEmitter.isAvailable === 'function' && voltEmitter.isAvailable() && ctVoltRunId) {
        ctVoltEmit(ctVoltRunId, 'agent.decision.recorded', {
          actor: { actor_type: 'agent', actor_id: selected_agent },
          evidence_level: decisionEvidenceLevel,
          decision: ctDecisionEvidence.decision,
          confidence: ctDecisionEvidence.confidence,
        });
      }
      if (voltEmitter && typeof voltEmitter.completeRun === 'function' && ctVoltRunId) {
        voltEmitter.completeRun(ctVoltRunId);
      }

      if (typeof emitAgentEvent === 'function') {
        emitAgentEvent({
          session_id: ctSessionId,
          org_id: jwtOrgId,
          agent_name: selected_agent,
          type: 'session.end',
          data: { status: 'finished', tools_used: ctToolsUsed, duration_ms: Date.now() - ctStartTime },
          summary: `Chat completed (${ctToolsUsed.length} tools, ${Date.now() - ctStartTime}ms)`,
        });
      }
      if (typeof storeAuditEnvelope === 'function') {
        const ctEnvelopePayload = {
          agent: selected_agent,
          path: 'cli-tools',
          response_length: ctContent.length,
          query_preview: rawPrompt.length > 240 ? rawPrompt.slice(0, 237) + '…' : rawPrompt,
          response_preview: ctContent.length > 240 ? ctContent.slice(0, 237) + '…' : ctContent,
          text: ctContent.length > 240 ? ctContent.slice(0, 237) + '…' : ctContent,
          model: ctClaudeResponse.model || (requestedModel || claudeCliDefaultModel),
          provider: 'anthropic',
          input_tokens: ctClaudeResponse.usage?.input_tokens,
          output_tokens: ctClaudeResponse.usage?.output_tokens,
          cost_usd: ctClaudeResponse.total_cost_usd || 0,
          duration_ms: Date.now() - ctStartTime,
          tools_used: ctToolsUsed,
          tools_used_count: ctToolsUsed.length,
        };
        if (ctDecisionEvidence) ctEnvelopePayload.decision_evidence = ctDecisionEvidence;
        if (ctDecisionEvidenceMissing) ctEnvelopePayload.decision_evidence_missing = true;
        storeAuditEnvelope({
          type: 'event',
          from: `agent.${selected_agent}`,
          to: 'audit.system',
          intent: 'quox.chat.success',
          org_id: jwtOrgId || undefined,
          corr: ctEvidenceCorr,
          requires: ctDecisionEvidenceRequested
            ? { decision_evidence: decisionEvidenceLevel }
            : undefined,
          payload: ctEnvelopePayload,
        });
        if (ctDecisionEvidenceMissing) {
          storeAuditEnvelope({
            type: 'event',
            from: `agent.${selected_agent}`,
            to: 'audit.system',
            intent: 'quox.evidence.missing',
            corr: ctEvidenceCorr,
            payload: {
              agent: selected_agent,
              level_required: decisionEvidenceLevel,
              corr: ctEvidenceCorr,
            },
          });
        }
      }

      // quox#1292: a cited brain handle ("[K2]") gets a Sources line naming its note (read before finalize retires it).
      let ctShownContent = ctCleanContent;
      try {
        const srcLine = require('./brainCitationTrace.js').citationSourcesLine(ctSessionId, ctCleanContent, jwtOrgId ? { orgId: jwtOrgId } : null);
        if (srcLine) {
          ctShownContent = ctCleanContent + srcLine;
          if (typeof onStreamEvent === 'function') { try { onStreamEvent({ kind: 'text', delta: srcLine }); } catch { /* display only */ } }
        }
      } catch { /* the answer stands without it */ }
      try {
        const { finalizeAnswer } = require('./brainCitationTrace.js');
        Promise.resolve(finalizeAnswer(ctSessionId, ctCleanContent)).catch(() => {});
      } catch { /* non-fatal — evidence must never affect the chat path */ }

      // QUOXON-LATENCY L2: boot the next turn's process now, while the user reads this
      // answer. Same identity, env and flags; a continuity turn resumes the session this
      // turn produced. A different next turn simply misses it and the TTL reaps it.
      if (ctStreaming && cliWarmPool && typeof cliWarmPool.prespawn === 'function') {
        const nextResume = ctContinuity ? (ctClaudeResponse.session_id || null) : null;
        const nextArgs = ctBuildArgs('', ctContinuity && ctUuid(nextResume) ? nextResume : null);
        // first-text (2026-10-16): a resume spare only serves THIS conversation's next turn.
        // Most turns open a new conversation (or switch agent), so also keep one fresh spare
        // per identity + shape; the pool keeps a live one instead of booting it again.
        const freshArgs = nextArgs.includes('--resume') ? ctBuildArgs('', null) : null;
        const warmPoolKind = warmKind === 'delegate' ? 'delegate' : 'conversation';
        setImmediate(() => {
          try { cliWarmPool.prespawn({ ...ctWarmIdent, args: nextArgs, env: cliToolsEnv, kind: warmPoolKind }); } catch (e) { console.warn(`[CLI-WARM] prespawn error: ${e.message}`); }
          if (freshArgs) {
            try { cliWarmPool.prespawn({ ...ctWarmIdent, args: freshArgs, env: cliToolsEnv, kind: warmPoolKind }); } catch (e) { console.warn(`[CLI-WARM] prespawn error: ${e.message}`); }
          }
        });
      }

      return {
        outcome: 'success',
        path: 'cli-tools',
        cliWarm: ctWarm,
        text: ctShownContent,
        voiceSummary: ctVoiceSummary,
        tokensUsed: (ctClaudeResponse.usage?.input_tokens || 0) + (ctClaudeResponse.usage?.output_tokens || 0),
        toolsUsed: ctToolsUsed,
        toolOutcomes: ctToolOutcomes,
        quoxEvents: ctQuoxEvents,
        toolExecutions: ctToolExecutions,
        model: ctClaudeResponse.model || (requestedModel || claudeCliDefaultModel),
        cost_usd: ctClaudeResponse.total_cost_usd || 0,
        // CLI-QUOX: the CLI's own numbers, null when it reported none (cost_usd above keeps its legacy 0).
        usage: require('./cliStreamJson.js').cliUsageFrom(ctClaudeResponse),
        cliSessionId: ctClaudeResponse.session_id || null,
        // CLI-QUOX continuity: whether this turn ran in a resumed session, why a
        // resume fell back, and the context size the next turn's guard checks.
        resumed: !!ctResumeId,
        resumeFallback: ctResumeFallback,
        ...require('./cliStreamJson.js').cliContextFrom(ctClaudeResponse, ctStreamParser ? ctStreamParser.lastUsage() : null),
        richContent: null,
        decisionEvidence: ctDecisionEvidence || null,
        inputTokens: ctClaudeResponse.usage?.input_tokens,
        outputTokens: ctClaudeResponse.usage?.output_tokens,
        durationMs: Date.now() - ctStartTime,
      };
    } catch (ctErr) {
      // D5: an interrupted / killed turn has no result line, but the CLI already
      // announced its session and appended to that file; hand it to the caller so
      // continuity (and the context guard) can still advance.
      if (ctErr && typeof ctErr === 'object' && ctStreamParser && typeof ctStreamParser.sessionId === 'function' && ctStreamParser.sessionId()) {
        try {
          ctErr._cliSession = {
            cliSessionId: ctStreamParser.sessionId(),
            ...require('./cliStreamJson.js').cliContextFrom(null, ctStreamParser.lastUsage()),
          };
        } catch { /* best-effort */ }
      }
      const errMsg = ctErr.message || 'CLI-tools execution error';
      console.error(`[CLI-TOOLS] Error: ${errMsg}`);
      if (ctErr._stderr) console.error(`[CLI-TOOLS] stderr: ${ctErr._stderr.substring(0, 500)}`);
      if (ctErr._stdout) console.error(`[CLI-TOOLS] stdout (first 300): ${ctErr._stdout.substring(0, 300)}`);
      if (voltEmitter && typeof voltEmitter.failRun === 'function' && ctVoltRunId) {
        voltEmitter.failRun(ctVoltRunId, ctErr);
      }
      if (ctErr && typeof ctErr === 'object') ctErr._cliWarm = ctWarm;
      throw ctErr;
    } finally {
      releaseTurnBearer(ctTurnId);
      require('./turnToolGate.js').releaseTurnTools(ctTurnId);
      require('./delegationInvocation.js').releaseTurnInvocation(ctTurnId);
      // A taken spare never outlives its turn (kills it, removes the token file).
      const sp = ctSpareRef();
      if (sp) sp.dispose('used');
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // MCP PATH — Claude drives tool selection via MCP
  // ────────────────────────────────────────────────────────────────────────
  // PLAN MODE: only the CLI-tools path above carries the plan claim to the tool door. The MCP path (service
  // key) and the legacy regex pre-execution cannot be held to it, so a plan turn here runs with NO tools.
  // Q-ORCH GW-P0 (legacy paths): a delegated hop never takes the MCP path. quoxmcp calls /api/v1/tools/execute with the
  // service key and body fields only, no per-turn token, so the hop's invocation cannot reach executeTool there (its
  // tools would run unattenuated, with no cycle check and a fresh budget). Fail closed: it falls to the legacy path
  // below, whose tool ctx carries the invocation into executeTool.
  const nonCliDelegatedHop = delegatedHop === true || !!delegationInvocation;
  if (mcpEnabled && !noToolsRequested && turnMode !== 'plan' && !nonCliDelegatedHop) {
    console.log(`[MCP] PATH enabled — agent=${selected_agent}, session=${session_id}`);

    const mcpChatSessionId = effectiveSessionId || session_id
      || `SESSION_${typeof generateEnvelopeId === 'function' ? generateEnvelopeId() : Date.now().toString(36)}`;
    const mcpChatStartTime = Date.now();

    if (typeof emitAgentSession === 'function') {
      emitAgentSession({
        id: mcpChatSessionId,
        org_id: jwtOrgId,
        host_id: 'collector',
        agent_type: 'chat_assistant',
        agent_name: selected_agent,
        provider: 'anthropic',
        model: (requestedModel || claudeCliDefaultModel),
        status: 'running',
        user: jwtUserId || 'anonymous',
        project: 'quox-dashboard',
      });
    }

    if (typeof emitAgentEvent === 'function') {
      emitAgentEvent({
        session_id: mcpChatSessionId,
        org_id: jwtOrgId,
        agent_name: selected_agent,
        type: 'activity.message',
        data: { role: 'user', length: rawPrompt.length, agent: selected_agent, path: 'mcp' },
        summary: `User: ${rawPrompt.length > 80 ? rawPrompt.substring(0, 80) + '...' : rawPrompt}`,
      });
      emitAgentEvent({
        session_id: mcpChatSessionId,
        org_id: jwtOrgId,
        agent_name: selected_agent,
        type: 'activity.thinking',
        data: { path: 'mcp', agent: selected_agent },
        summary: `${selected_agent} processing via MCP...`,
      });
    }

    const voltRunId = voltEmitter && typeof voltEmitter.startRun === 'function'
      ? voltEmitter.startRun(mcpChatSessionId, {
          org_id: jwtOrgId || undefined,
          user_id: jwtUserId || undefined,
          agent_id: selected_agent,
          path: 'mcp',
        })
      : null;
    if (aoclCtx && voltRunId) aoclCtx.voltRunId = voltRunId;

    const voltEmit = (runId, eventType, payload) => {
      if (voltEmitter && typeof voltEmitter.emit === 'function' && runId) {
        return voltEmitter.emit(runId, eventType, payload);
      }
      return null;
    };

    // Get host inventory for system prompt context
    let allHostIds = [];
    try {
      const agentsData = await fetchFn(`http://127.0.0.1:${collectorPort}/api/v1/agents`).then((r) => r.json());
      allHostIds = (agentsData.agents || []).map((a) => a.host_id);
    } catch (e) {
      console.warn('[MCP] Could not fetch host inventory:', e.message);
    }

    // Write temporary MCP config with session-specific env vars
    const mcpConfigName = `quoxmcp-${session_id || Date.now()}.json`;
    const mcpConfig = {
      mcpServers: {
        'quox-tools': {
          command: 'node',
          args: ['/app/quoxmcp/server.js'],
          env: {
            QUOX_AGENT_ID: selected_agent,
            // BRAIN2-CORTEX P1b fix: use mcpChatSessionId (effectiveSessionId ||
            // session_id), NOT raw session_id. On the stack-mode path session_id
            // is empty (the client sends none; effectiveSessionId is the real
            // per-turn id and is what the response returns). An empty
            // QUOX_SESSION_ID makes quoxmcp mint its OWN random id, so
            // registerRetrieval keyed on a value nothing else knows and the
            // citation route 404'd. Forwarding effectiveSessionId aligns the
            // tool ctx.session_id with finalizeAnswer and the response id.
            QUOX_SESSION_ID: mcpChatSessionId || '',
            QUOX_COLLECTOR_URL: `http://127.0.0.1:${collectorPort}`,
            QUOX_SERVICE_KEY: internalServiceKey,
            QUOX_ORG_ID: orgId || jwtOrgId || '',
            QUOX_USER_ID: userId || jwtUserId || '',
            QUOX_AUTH_TOKEN: userAccessToken || '',
          },
        },
      },
    };
    // VULCAN (ENG_01M72R5765F2YC6W13D9CS6PW4): the config carries the internal service key and the
    // user's token. It gets its own 0700 mkdtemp directory under os.tmpdir(), is written 0600, and
    // is removed with that directory by the finally that closes this path, on every exit. (The
    // block below keeps its old indentation so the prompt template literals stay byte for byte.)
    const mcpConfigFile = require('./privateTempFile.js').writePrivateTempFile(mcpConfigName, JSON.stringify(mcpConfig), {
      prefix: 'quoxmcp-',
      writeFile: typeof fsWriteFile === 'function' ? fsWriteFile : null,
      unlink: typeof fsUnlink === 'function' ? fsUnlink : null,
    });
    const tmpConfig = mcpConfigFile.path;
    try {

    // Build simplified system prompt — Claude calls tools itself
    let mcpSysPrompt = finalSystemPrompt + `\n\n## Voice Personality\n${persona}`;

    if (quox_context && typeof quox_context === 'string' && quox_context.includes('## QuoxMind Mirror')) {
      const mirrorStart = quox_context.indexOf('## QuoxMind Mirror');
      const mirrorEnd = quox_context.indexOf('\n\n', mirrorStart + 20);
      const mirrorSection = mirrorEnd > mirrorStart
        ? quox_context.substring(mirrorStart, mirrorEnd)
        : quox_context.substring(mirrorStart);
      mcpSysPrompt += `\n\n${mirrorSection}`;
    } else {
      const collectorMirror = typeof getCollectorMirrorCompact === 'function'
        ? getCollectorMirrorCompact() : '';
      if (collectorMirror) {
        mcpSysPrompt += `\n\n## System Status\n${collectorMirror}`;
      }
    }
    mcpSysPrompt += `\n\n## Rules
- You are ${selected_agent.toUpperCase()}, an AI infrastructure agent for QuoxCORE.
- You have infrastructure tools available via MCP. Use them to answer questions.
- When asked about hosts, fleet, containers, security, disk, memory, CPU — call the relevant tool.
- Present findings with clear markdown tables and actionable analysis.
- Never say "I can't access" or "I don't have tools" — call the tool.
- Never claim you are in a "sandbox" or that infrastructure is "not accessible" — you ARE connected.
- Never ask the user to run SSH commands — use ssh_exec to run them yourself.
- After getting tool results, analyse them and provide recommendations.
- If a tool call fails or times out, that IS diagnostic data — explain what the failure means.
- DO the work. Do NOT write assessment reports or escalation plans. Execute commands and show results.
${CLAIM_RULES_MD}`;

    // CORECOMM-UX #190 — Rooms/chat replies were coming back as huge markdown
    // tables and were leaking internal tool identifiers to the user. This
    // keeps the existing Rules/Response Format blocks intact and adds a
    // short, separate instruction for the conversational surfaces.
    mcpSysPrompt += `\n\n## Chat and Room Reply Style
- In a chat or room conversation, keep replies short and conversational, like a helpful colleague, not a report.
- Prefer plain sentences over large markdown tables. Only use a table if the user explicitly asks for one or the data genuinely needs columns to compare.
- Do not surface internal tool identifiers, function names, or system plumbing (for example bastionClient, memory_search, quox-tools, or any other internal tool name) to the user. Describe what you did in plain language instead of naming the tool you called.
- Say what you found and what you recommend, then stop. Skip preambles and restating the question.`;
    mcpSysPrompt += require('./hatSwitchNote.js').hatSwitchBlock(hatSwitchNote);

    if (selected_agent === 'quox' && Array.isArray(agentTools) && agentTools.some((t) => t.name === 'delegate_to_agent')) {
      mcpSysPrompt += isVoice ? `\n\n## Tools first (live voice call)
You are on a live VOICE call: every extra hop is dead air the caller hears. For live data or a simple action, CALL YOUR OWN TOOL directly (fleet_status, docker_status, email_read, ssh_exec, memory_search, and the rest) and answer from the real result, NEVER from memory. Use delegate_to_agent ONLY for genuinely specialist, multi-step work you cannot do yourself; a single status check, read, or lookup is never worth delegating. One or two tool calls, then answer.${VOICE_BRAIN_RECALL_PROMPT}` : `\n\n## Agent Delegation (your primary role)
You are the ORCHESTRATOR. For any task in a specialist's domain, DELEGATE it with the delegate_to_agent tool rather than doing it yourself. Prefer delegation by default; self-serve only for orchestration, synthesis, planning, and simple general queries.
Use delegate_to_agent (NOT any native messaging/subagent tool) with the real agent id:
Who holds which tools (from the agent registry; the first named holds the most of them):
${require('./delegationRoster.js').renderDelegationRoster(undefined, { scope: hatAgentScope })}
${require('./delegationRoster.js').renderOtherAgentLines(hatAgentScope)}
${PEOPLE_PROMPT_LINE}
- The query spans multiple domains (e.g., "check security then deploy a fix") — delegate each leg.
Delegation guidelines:
- Give the specialist a clear, specific task — not the user's full query
- You can delegate multiple times in sequence, and set deadline_ms for time-sensitive turns
- After receiving delegation results, synthesize them into a coherent answer for the user
- If delegation fails or breaches its deadline, degrade gracefully or fall back to your own tools`;
    }

    mcpSysPrompt += quoxpertBlock(agentTools);
    if (memorySystemPrompt) mcpSysPrompt += memorySystemPrompt;
    if (wantsCaptureOverride(isVoice, agentTools)) mcpSysPrompt += captureOverride(isVoice);
    if (actionSystemPrompt) mcpSysPrompt += require('./actionTools.js').actionSystemPromptFor((Array.isArray(agentTools) ? agentTools : []).map((t) => t && t.name).filter(Boolean), actionSystemPrompt);

    mcpSysPrompt += `\n\n## Response Format
Provide a clear, well-formatted response using markdown. Start with a brief summary, then details.
Agent: ${selected_agent}

## Tool Usage Rules
- If a tool call fails 2 times in a row, STOP retrying that tool and explain the failure to the user.
- Do NOT attempt more than 10 tool calls total per response. After 10 calls, summarize what you accomplished and what remains.
- If the bastion rejects a command (forbidden pattern), do NOT retry with variations — explain the limitation.
- Always respond with something useful even if tools fail. Never leave the user with no response.`;

    if (allHostIds.length > 0) {
      mcpSysPrompt += `\n\n## Managed Infrastructure\n${allHostIds.length} hosts: ${allHostIds.join(', ')}\nAll accessible via ssh_exec through the bastion${bastionHost ? ` (${bastionHost})` : ''}.`;
    }

    mcpSysPrompt += formatRecentConversation(conversation_history);

    if (memory_context) {
      mcpSysPrompt += `\n\n## Memory\n${typeof memory_context === 'string' ? memory_context : JSON.stringify(memory_context)}`;
    }
    if (quox_context) {
      mcpSysPrompt += `\n\n## Context\n${typeof quox_context === 'string' ? quox_context : JSON.stringify(quox_context)}`;
    }

    // AUDIT-REAL-4b: Decision Evidence injection — mirrors
    // claudeMessagesDispatcher.js so evidence requests survive on the
    // OAuth/CLI path too, not just the API-key path.
    if (decisionEvidenceLevel && decisionEvidenceLevel !== 'none' && typeof buildDecisionEvidenceInstructions === 'function') {
      mcpSysPrompt += buildDecisionEvidenceInstructions(decisionEvidenceLevel);
    }

    // QUOXLENS P0 seam. DEFAULT_LENSES is [] here, so this is a no-op today —
    // see the comment on DEFAULT_LENSES above for why.
    mcpSysPrompt = applyLenses(mcpSysPrompt, DEFAULT_LENSES);

    // GAP-2: resume the CLI's own conversation when the caller passed back a
    // real UUID session id (the CLI always returns one in claudeResponse.session_id
    // — see the `cliSessionId` field on the returned object below). The
    // collector's own generated ids (e.g. `SESSION_ENV_...`) are never UUIDs,
    // so isValidUUID correctly refuses those and the CLI starts a fresh turn.
    const mcpIsUuid = typeof isValidUUID === 'function' ? isValidUUID(session_id) : false;

    const mcpCliArgs = [
      '--output-format', 'json',
      // VOICE FAST PATH (owner 2026-10-09): a phone turn forces a fast model + bounded tool loop.
      // This is the path a live voice call actually takes (mcpEnabled). Default chat is unchanged.
      ...(isVoice ? ['--model', CLAUDE_CLI_VOICE_MODEL, '--max-turns', String(CLAUDE_CLI_VOICE_MAX_TURNS)] : []),
      ...explicitModelArgs(isVoice, requestedModel),
      '--dangerously-skip-permissions',
      // COMMANDERQ P7 (root cause #1): scope the CLI to ONLY the governed
      // quox-tools MCP server. Without this the model also saw Claude Code's
      // NATIVE tools (Task/SendMessage subagents, Bash, file IO) and used the
      // native subagent tool INSTEAD of the governed delegate_to_agent — so
      // delegation happened ungoverned (no routing_verdict, no latency
      // contract) and the model held every native tool unrestricted under
      // --dangerously-skip-permissions (a security hole). Allowlisting the MCP
      // server (not denylisting natives — allowlist is the safe posture) makes
      // delegate_to_agent the ONLY delegation path and removes native tool access.
      '--allowedTools', nativeAllowedTools('mcp__quox-tools', nativeWebSearch),
      // QUOXON-PROOF (quox#819): --allowedTools only PRE-APPROVES. Proven in the collector
      // container (CLI init event, 2026-10-14): this spawn still loaded 29 Claude Code
      // built-ins (Bash, Write, Edit, CronCreate, RemoteTrigger, Skill, Task...) and the
      // account's claude.ai connectors (Gmail, Drive, Calendar, Docs), under
      // --dangerously-skip-permissions, the source of phantom names like whoami.
      // --strict-mcp-config: only the quox-tools server below. --tools: the only built-in is
      // ToolSearch, because quox-tools are deferred and without it the model cannot reach
      // them at all (also proven); with strict config it finds only quox-tools.
      '--strict-mcp-config',
      '--tools', nativeAllowedTools('ToolSearch', nativeWebSearch),
      '--mcp-config', tmpConfig,
      '--system-prompt', mcpSysPrompt,
    ];
    if (session_id && mcpIsUuid) {
      mcpCliArgs.push('-r', session_id);
    }
    mcpCliArgs.push('-p', userMessage);

    console.log(`[MCP] CLI call (${selected_agent}, mcp_config=${tmpConfig}, sys_prompt: ${mcpSysPrompt.length} chars${mcpIsUuid ? `, resume=${session_id.slice(0, 8)}...` : ''})`);

    const mcpModelReqEvent = voltEmit(voltRunId, 'model.requested', {
      actor: { actor_type: 'system', actor_id: 'collector' },
      model: (requestedModel || claudeCliDefaultModel), path: 'mcp', prompt_length: mcpSysPrompt.length, prompt_sections: promptSections(mcpSysPrompt),
    });
    if (mcpModelReqEvent?.event_id && typeof persistVoltContent === 'function') {
      persistVoltContent(voltRunId, mcpModelReqEvent.event_id, 'model.requested', {
        system_prompt: mcpSysPrompt,
        user_message: rawPrompt,
        model: (requestedModel || claudeCliDefaultModel),
        provider: 'anthropic-cli',
      });
    }

    const cliEnv = {
      // #trust-c1 HIGH: allowlisted env only — never ...process.env, which leaked
      // JWT_SECRET / INTERNAL_SERVICE_KEY / provider keys into the model's Bash.
      ...pickCliToolsEnv(process.env),
      HOME: runtimeHomeDir,
      USER: runtimeUser,
      ...cliOAuthEnv(cliOAuthToken, { home: runtimeHomeDir }).env,
    };
    if (cliOAuthToken) {
      console.log(`[Claude] OAuth token via ${cliOAuthEnv(cliOAuthToken, { home: runtimeHomeDir }).source === 'env' ? 'CLAUDE_CODE_OAUTH_TOKEN env var' : 'the CLI credentials file (refreshable)'}`);
    }

    const cliHealthy = typeof getClaudeCliHealth === 'function'
      ? await getClaudeCliHealth({ timeoutMs: 15000, cacheMs: 60000 })
      : { ok: true };

    if (!cliHealthy.ok) {
      mcpConfigFile.cleanup();
      const hint = cliHealthy.error && cliHealthy.error.includes('ENOENT')
        ? 'Claude CLI is not installed in the container.'
        : `Claude CLI error: ${(cliHealthy.error || '').substring(0, 100)}`;
      if (voltEmitter && typeof voltEmitter.failRun === 'function' && voltRunId) {
        voltEmitter.failRun(voltRunId, new Error(hint));
      }
      return {
        outcome: 'cli_unavailable',
        path: 'mcp',
        text: `Chat is temporarily unavailable. ${hint}`,
        voiceSummary: 'Chat is temporarily unavailable.',
        tokensUsed: 0,
        toolsUsed: [],
        model: (requestedModel || claudeCliDefaultModel),
        cost_usd: 0,
        hint,
        errorCode: 'cli_unavailable',
      };
    }

    try {
      const cliStart = Date.now();
      const output = await new Promise((resolve, reject) => {
        const mcpSpill = require('./cliArgvSpill.js').spillOversizedSystemPrompt(mcpCliArgs);
        const proc = spawnFn('claude', mcpSpill.args, { env: cliEnv, stdio: ['pipe', 'pipe', 'pipe'] });
        proc.on('close', mcpSpill.cleanup);
        proc.on('error', mcpSpill.cleanup);
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (d) => { stdout += d; });
        proc.stderr.on('data', (d) => { stderr += d; });
        if (proc.stdin && typeof proc.stdin.end === 'function') proc.stdin.end();
        const MCP_TIMEOUT_MS = (typeof maxDurationMs === 'number' && maxDurationMs > 0)
          ? maxDurationMs : 180000;
        const timer = setTimeout(() => {
          console.error(`[MCP] CLI timeout after ${MCP_TIMEOUT_MS / 1000}s — killing (stdout: ${stdout.length} chars)`);
          proc.kill();
        }, MCP_TIMEOUT_MS);
        const disconnectCheck = setInterval(() => {
          if (typeof clientDisconnected === 'function' && clientDisconnected()) {
            clearInterval(disconnectCheck);
            console.log(`[MCP] Client disconnected — killing CLI process`);
            proc.kill();
          }
        }, 2000);
        proc.on('close', (code) => {
          clearTimeout(timer);
          clearInterval(disconnectCheck);
          const elapsed = Math.round((Date.now() - cliStart) / 1000);
          if (code !== 0) {
            console.error(`[MCP] CLI failed after ${elapsed}s, code: ${code}`);
            if (stderr) console.error(`[MCP] stderr: ${stderr.substring(0, 500)}`);
            const err = new Error(cliFailureReason(stdout, stderr) || `CLI exited with code ${code}`);
            err._stderr = stderr;
            err._stdout = stdout;
            reject(err);
          } else {
            console.log(`[MCP] CLI completed in ${elapsed}s, ${stdout.length} chars`);
            resolve(stdout);
          }
        });
        proc.on('error', (err) => {
          clearTimeout(timer);
          clearInterval(disconnectCheck);
          reject(err);
        });
      });

      const claudeResponse = JSON.parse(output);

      if (claudeResponse.is_error) {
        if (voltEmitter && typeof voltEmitter.failRun === 'function' && voltRunId) {
          voltEmitter.failRun(voltRunId, new Error(claudeResponse.result || 'CLI error'));
        }
        if (typeof storeAuditEnvelope === 'function') {
          storeAuditEnvelope({
            type: 'error',
            from: `agent.${selected_agent}`,
            to: 'audit.system',
            intent: 'quox.chat.cli_error',
            corr: effectiveSessionId || session_id || `ERR_${Date.now()}`,
            payload: { error: claudeResponse.result, agent: selected_agent, path: 'mcp' },
          });
        }
        if (typeof emitAgentEvent === 'function') {
          emitAgentEvent({
            session_id: mcpChatSessionId,
            org_id: jwtOrgId,
            agent_name: selected_agent,
            type: 'session.end',
            data: { status: 'failed', error: claudeResponse.result },
            summary: `Error: ${(claudeResponse.result || 'CLI error').substring(0, 80)}`,
          });
        }
        return {
          outcome: 'cli_error',
          path: 'mcp',
          text: claudeResponse.result || 'Claude error',
          voiceSummary: 'Sorry, there was an error.',
          tokensUsed: 0,
          toolsUsed: [],
          model: (requestedModel || claudeCliDefaultModel),
          cost_usd: 0,
          hint: 'Claude CLI returned an error. Check API keys in Settings → Core Integrations.',
          errorCode: claudeResponse.result,
        };
      }

      const content = claudeResponse.result || '';
      const voiceSummary = typeof extractVoiceSummary === 'function' ? extractVoiceSummary(content) : '';

      // AUDIT-REAL-4b: extract decision evidence from the CLI response —
      // mirrors claudeMessagesDispatcher.js response handling.
      const decisionEvidence = typeof extractDecisionEvidence === 'function'
        ? extractDecisionEvidence(content)
        : null;
      if (decisionEvidence) {
        console.log(`[Claude] Decision evidence captured (level: ${decisionEvidenceLevel}, path: mcp)`);
      }
      const decisionEvidenceRequested = !!(decisionEvidenceLevel && decisionEvidenceLevel !== 'none');
      const decisionEvidenceMissing = decisionEvidenceRequested && !decisionEvidence;
      const evidenceCorr = effectiveSessionId || claudeResponse.session_id || session_id || `CHAT_${Date.now()}`;
      const cleanContent = decisionEvidence
        ? content.replace(/<decision_evidence>[\s\S]*?<\/decision_evidence>/g, '').trim()
        : content;

      const mcpToolsUsed = mergeNativeTools(typeof getTrackedTools === 'function' ? getTrackedTools(session_id) : [], claudeResponse, nativeWebSearch);
      const mcpToolOutcomes = typeof getTrackedToolOutcomes === 'function' ? [...getTrackedToolOutcomes(session_id)] : []; // #889
      const mcpQuoxEvents = typeof getTrackedQuoxEvents === 'function' ? [...getTrackedQuoxEvents(session_id)] : [];
      if (typeof clearTrackedTools === 'function') clearTrackedTools(session_id);
      const mcpToolExecutions = mcpToolsUsed.map((name) => ({ name, args: {}, success: true, result: null }));

      voltEmit(voltRunId, 'model.responded', {
        actor: { actor_type: 'agent', actor_id: selected_agent },
        model: (requestedModel || claudeCliDefaultModel), path: 'mcp',
        response_length: content.length,
        tool_count: mcpToolsUsed.length,
        cost_usd: claudeResponse.total_cost_usd || 0,
      });
      for (const toolName of mcpToolsUsed) {
        const mcpToolEvent = voltEmit(voltRunId, 'tool.call.executed', {
          actor: { actor_type: 'agent', actor_id: selected_agent },
          tool: toolName, path: 'mcp', success: true,
        });
        if (mcpToolEvent?.event_id && typeof persistVoltContent === 'function') {
          persistVoltContent(voltRunId, mcpToolEvent.event_id, 'tool.call.executed', {
            tool_name: toolName,
            agent_id: selected_agent,
          });
        }
      }
      // AUDIT-REAL-4b: VOLT decision-evidence signals — recorded/missing —
      // must land on the still-open run, before completeRun below.
      if (decisionEvidenceMissing && voltEmitter && typeof voltEmitter.isAvailable === 'function' && voltEmitter.isAvailable() && voltRunId) {
        voltEmit(voltRunId, 'agent.decision.missing', {
          actor: { actor_type: 'agent', actor_id: selected_agent },
          level_required: decisionEvidenceLevel,
        });
      }
      if (decisionEvidence && voltEmitter && typeof voltEmitter.isAvailable === 'function' && voltEmitter.isAvailable() && voltRunId) {
        voltEmit(voltRunId, 'agent.decision.recorded', {
          actor: { actor_type: 'agent', actor_id: selected_agent },
          evidence_level: decisionEvidenceLevel,
          decision: decisionEvidence.decision,
          confidence: decisionEvidence.confidence,
        });
      }
      if (voltEmitter && typeof voltEmitter.completeRun === 'function' && voltRunId) {
        voltEmitter.completeRun(voltRunId);
      }

      if (typeof emitAgentEvent === 'function') {
        emitAgentEvent({
          session_id: mcpChatSessionId,
          org_id: jwtOrgId,
          agent_name: selected_agent,
          type: 'session.end',
          data: { status: 'finished', tools_used: mcpToolsUsed, duration_ms: Date.now() - mcpChatStartTime },
          summary: `Chat completed (${mcpToolsUsed.length} tools, ${Date.now() - mcpChatStartTime}ms)`,
        });
      }
      if (typeof storeAuditEnvelope === 'function') {
        const mcpEnvelopePayload = {
          agent: selected_agent,
          path: 'mcp',
          response_length: content.length,
          query_preview: rawPrompt.length > 240 ? rawPrompt.slice(0, 237) + '…' : rawPrompt,
          response_preview: content.length > 240 ? content.slice(0, 237) + '…' : content,
          text: content.length > 240 ? content.slice(0, 237) + '…' : content,
          model: claudeResponse.model || (requestedModel || claudeCliDefaultModel),
          provider: 'anthropic',
          input_tokens: claudeResponse.usage?.input_tokens,
          output_tokens: claudeResponse.usage?.output_tokens,
          cost_usd: claudeResponse.total_cost_usd || 0,
          duration_ms: Date.now() - mcpChatStartTime,
          tools_used: mcpToolsUsed,
          tools_used_count: mcpToolsUsed.length,
        };
        if (decisionEvidence) {
          mcpEnvelopePayload.decision_evidence = decisionEvidence;
        }
        if (decisionEvidenceMissing) {
          mcpEnvelopePayload.decision_evidence_missing = true;
        }
        storeAuditEnvelope({
          type: 'event',
          from: `agent.${selected_agent}`,
          to: 'audit.system',
          intent: 'quox.chat.success',
          org_id: jwtOrgId || undefined,
          corr: evidenceCorr,
          requires: decisionEvidenceRequested
            ? { decision_evidence: decisionEvidenceLevel }
            : undefined,
          payload: mcpEnvelopePayload,
        });

        if (decisionEvidenceMissing) {
          storeAuditEnvelope({
            type: 'event',
            from: `agent.${selected_agent}`,
            to: 'audit.system',
            intent: 'quox.evidence.missing',
            corr: evidenceCorr,
            payload: {
              agent: selected_agent,
              level_required: decisionEvidenceLevel,
              corr: evidenceCorr,
            },
          });
        }
      }

      // Stream R: build richContent from response text / tracked tools
      let mcpRichContent = null;
      const hasObjectiveSignal = mcpToolsUsed.includes('orchestrate_objective')
        || content.includes('Objective') || content.includes('objective')
        || content.includes('decompos') || content.includes('auto-approve');
      if (hasObjectiveSignal) {
        const objIdMatch = content.match(/\b(01[A-HJ-NP-Z0-9]{24,26})\b/);
        if (objIdMatch) {
          try {
            const svcKey = internalServiceKey || '';
            const objRes = await fetchFn(`${tasksServiceUrl}/api/objectives/${objIdMatch[1]}`, {
              headers: svcKey ? { 'x-service-key': svcKey, 'x-org-id': jwtOrgId || '', 'x-user-id': jwtUserId || '' } : {},
              signal: AbortSignal.timeout(5000),
            });
            if (objRes && objRes.ok) {
              const objData = await objRes.json();
              mcpRichContent = {
                type: objData.status === 'running' ? 'objective_progress'
                  : objData.status === 'completed' ? 'objective_complete'
                  : 'objective_created',
                objectiveId: objData.id,
                title: objData.title,
                status: objData.status,
                taskCount: objData.task_count || (objData.tasks || []).length,
                teamId: objData.team_id,
                links: { mission_control: '/mission-control?tab=objectives', opsdeck: `/opsdeck?objective=${objData.id}` },
                tasks: (objData.tasks || []).map((t) => ({ title: t.title, agent_id: t.agent_id, status: t.status })),
              };
            }
          } catch (e) { console.warn('[MCP] Rich content fetch failed:', e.message); }
        }
      } else if (mcpToolsUsed.includes('save_as_workflow')) {
        mcpRichContent = { type: 'workflow_saved', title: 'Workflow saved', links: { schedules: '/mission-control?tab=schedules' } };
      }

      if (!mcpRichContent && (
        mcpToolsUsed.includes('browser_objective_create')
          || mcpToolsUsed.includes('browser_objective_execute')
          || mcpToolsUsed.includes('browser_objective_save_sequence')
      )) {
        const objIdMatch = content.match(/obj_[a-z0-9_]+/);
        mcpRichContent = {
          type: mcpToolsUsed.includes('browser_objective_execute') ? 'browser_objective_running'
            : mcpToolsUsed.includes('browser_objective_save_sequence') ? 'browser_objective_saved'
            : 'browser_objective_created',
          objectiveId: objIdMatch ? objIdMatch[0] : null,
          links: { browser_q: '/browser-q' },
        };
      }

      // BRAIN2-V2-1: retrieval → answer. On this sub-path the tool call goes
      // out of process (claude CLI → quoxmcp → POST /api/v1/tools/execute on
      // THIS collector), and quoxmcp forwards QUOX_SESSION_ID — written from
      // `session_id` at the MCP config above — as the request's session_id,
      // which becomes ctx.session_id. mcpChatSessionId (effectiveSessionId ||
      // session_id) is written to QUOX_SESSION_ID above, so the SAME value keys
      // registerRetrieval (ctx.session_id), finalizeAnswer here, AND the
      // response session_id the dock fetches with. brainCitationTrace
      // canonicalises it to absorb quoxmcp's SAFE_ID sanitisation of
      // non-conforming ids (e.g. matrix room ids).
      try {
        const { finalizeAnswer } = require('./brainCitationTrace.js');
        Promise.resolve(finalizeAnswer(mcpChatSessionId, cleanContent)).catch(() => {});
      } catch { /* non-fatal — evidence must never affect the chat path */ }

      return {
        outcome: 'success',
        path: 'mcp',
        text: cleanContent,
        voiceSummary,
        tokensUsed: (claudeResponse.usage?.input_tokens || 0) + (claudeResponse.usage?.output_tokens || 0),
        toolsUsed: mcpToolsUsed,
        toolOutcomes: mcpToolOutcomes,
        quoxEvents: mcpQuoxEvents,
        toolExecutions: mcpToolExecutions,
        model: claudeResponse.model || (requestedModel || claudeCliDefaultModel),
        cost_usd: claudeResponse.total_cost_usd || 0,
        usage: require('./cliStreamJson.js').cliUsageFrom(claudeResponse),
        cliSessionId: claudeResponse.session_id || null,
        richContent: mcpRichContent,
        decisionEvidence: decisionEvidence || null,
        inputTokens: claudeResponse.usage?.input_tokens,
        outputTokens: claudeResponse.usage?.output_tokens,
        durationMs: Date.now() - mcpChatStartTime,
      };
    } catch (mcpErr) {
      const errMsg = mcpErr.message || 'MCP execution error';
      console.error(`[MCP] Error: ${errMsg}`);
      if (mcpErr._stderr) console.error(`[MCP] stderr: ${mcpErr._stderr.substring(0, 500)}`);
      if (mcpErr._stdout) console.error(`[MCP] stdout (first 300): ${mcpErr._stdout.substring(0, 300)}`);

      if (voltEmitter && typeof voltEmitter.failRun === 'function' && voltRunId) {
        voltEmitter.failRun(voltRunId, mcpErr);
      }
      throw mcpErr;
    } finally {
      mcpConfigFile.cleanup();
    }
    } finally {
      mcpConfigFile.cleanup();
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // LEGACY PATH — regex pre-execution + single CLI shot
  // ────────────────────────────────────────────────────────────────────────

  const resolvedPrompt = typeof resolveFollowUp === 'function'
    ? resolveFollowUp(rawPrompt, conversation_history)
    : rawPrompt;

  // VULCAN FND_01M6M9K01JDMW2C7XXNVK05YT7: legacy pre-executed tools carry the VERIFIED login org and user (never the
  // request's orgId), so the host-exec boundary judges the real caller; no verified org = refused.
  const legacyToolCtx = { orgId: jwtOrgId || null, userId: jwtUserId || null };
  // Q-ORCH GW-P0 (legacy paths): a delegated hop's pre-executed tools run under its invocation (executeTool attenuates,
  // judges identity and, for delegate_to_agent, checks the cycle and draws on the root turn's shared budget). A hop with
  // none runs under the fail-closed record (no tools). A root turn's ctx is unchanged.
  if (nonCliDelegatedHop) {
    legacyToolCtx.delegationInvocation = delegationInvocation
      || require('./delegationInvocation.js').failClosedInvocation({ orgId: jwtOrgId, userId: jwtUserId, childAgent: selected_agent });
  }
  const toolResults = typeof detectAndExecuteTools === 'function' && turnMode !== 'plan' // PLAN MODE: no pre-execution
    ? await detectAndExecuteTools(resolvedPrompt, selected_agent, legacyToolCtx)
    : [];
  const toolsUsed = toolResults.map((r) => r.tool);
  const toolExecutions = toolResults.map((r) => ({
    name: r.tool,
    args: r.input ?? {},
    success: r.result?.success !== false && !r.result?.error && !r.error,
    result: r.result ?? null,
  }));

  if (typeof storeAuditEnvelope === 'function') {
    for (const tr of toolResults) {
      storeAuditEnvelope({
        type: 'event',
        from: `agent.${selected_agent}`,
        to: 'system.tools',
        intent: 'quox.tool.pre_executed',
        corr: effectiveSessionId || session_id || `TOOL_${Date.now()}`,
        payload: { tool_name: tr.tool, pre_detected: true, agent: selected_agent, success: !tr.error },
      });
    }
  }

  // Inject cached fleet data for context — hosts inventory valuable regardless
  const sessionToolCache = typeof getToolCache === 'function' ? getToolCache(session_id) : null;
  if (sessionToolCache) {
    const hasFleetData = toolResults.some((r) => r.tool === 'fleet_status');
    const cachedFleetResults = sessionToolCache.filter((r) => r.tool === 'fleet_status');
    if (!hasFleetData && cachedFleetResults.length > 0) {
      console.log(`[Tools] Injecting cached fleet data for host context`);
      toolResults.push(...cachedFleetResults.map((r) => ({ ...r, cached: true })));
    }
    if (toolResults.length === 0) {
      console.log(`[Tools] No tools matched — re-injecting ${sessionToolCache.length} cached results`);
      toolResults.push(...sessionToolCache.map((r) => ({ ...r, cached: true })));
    }
  }

  // Cache this turn's fresh results
  const freshResults = toolResults.filter((r) => !r.cached);
  if (freshResults.length > 0 && typeof setToolCache === 'function') {
    setToolCache(session_id, freshResults);
  }

  // Context-aware auto-diagnostics
  const fleetData = toolResults.find((r) => r.tool === 'fleet_status')?.result;
  const allHostIds = (fleetData?.hosts || []).map((h) => h.host);

  function extractHostsFromConversation(history) {
    if (!Array.isArray(history) || allHostIds.length === 0) return [];
    const mentioned = new Set();
    const text = history.map((t) => t.content || '').join(' ').toLowerCase();
    for (const hostId of allHostIds) {
      if (text.includes(hostId.toLowerCase())) mentioned.add(hostId);
    }
    return [...mentioned];
  }

  const cachedFleet = toolResults.find((r) => r.cached && r.tool === 'fleet_status');
  if (cachedFleet?.result?.hosts && typeof executeTool === 'function') {
    const flaggedHosts = cachedFleet.result.hosts.filter((h) =>
      h.health !== 'healthy' || h.connection !== 'connected',
    );
    const conversationHosts = extractHostsFromConversation(conversation_history);
    const diagTargets = new Set(flaggedHosts.map((h) => h.host));
    for (const ch of conversationHosts) diagTargets.add(ch);

    if (diagTargets.size > 0) {
      console.log(`[Tools] Auto-diagnosing ${diagTargets.size} host(s): ${[...diagTargets].join(', ')}`);
      const diagPromises = [...diagTargets].slice(0, 4).flatMap((hostId) => [
        executeTool('docker_status', { host: hostId, all: true }, { ...legacyToolCtx, agentId: selected_agent })
          .then((r) => ({ tool: 'docker_status', result: { host: hostId, ...r } }))
          .catch((e) => ({ tool: 'docker_status', result: { host: hostId, error: e.message } })),
        executeTool('ssh_exec', { host: hostId, command: 'systemctl --failed' }, { ...legacyToolCtx, agentId: selected_agent })
          .then((r) => ({ tool: 'ssh_exec', result: { host: hostId, check: 'failed_services', ...r } }))
          .catch((e) => ({ tool: 'ssh_exec', result: { host: hostId, check: 'failed_services', error: e.message } })),
        executeTool('ssh_exec', { host: hostId, command: 'journalctl --no-pager -p err -n 20' }, { ...legacyToolCtx, agentId: selected_agent })
          .then((r) => ({ tool: 'ssh_exec', result: { host: hostId, check: 'recent_errors', ...r } }))
          .catch((e) => ({ tool: 'ssh_exec', result: { host: hostId, check: 'recent_errors', error: e.message } })),
        executeTool('ssh_exec', { host: hostId, command: 'ss -tlnp' }, { ...legacyToolCtx, agentId: selected_agent })
          .then((r) => ({ tool: 'ssh_exec', result: { host: hostId, check: 'listening_ports', ...r } }))
          .catch((e) => ({ tool: 'ssh_exec', result: { host: hostId, check: 'listening_ports', error: e.message } })),
      ]);
      const diagResults = await Promise.all(diagPromises);
      for (const dr of diagResults) {
        toolResults.push(dr);
        const ok = !dr.result?.error && dr.result?.success !== false;
        console.log(`[Tools] ${dr.tool} on ${dr.result?.host} (${dr.result?.check || 'docker'}): ${ok ? 'success' : 'failed'}`);
      }
    }
  }

  // Build system prompt: rules first, data second, capabilities last
  let sysPrompt = finalSystemPrompt + `\n\n## Voice Personality\n${persona}`;

  sysPrompt += `\n\n## Operating Rules (CRITICAL — follow these exactly)
- You are ${selected_agent.toUpperCase()}, an AI agent controlling real infrastructure via SSH bastion.
- The system has ALREADY executed tools and collected data for you. It is below in "Live Data".
- Your job: ANALYSE the data and present findings. Do NOT say "I'll check" or "let me investigate" — the data is already here.
- If some checks failed (SSH timeout), that IS diagnostic information — explain what the failure means (firewall, sshd down, etc).
- NEVER suggest manual SSH commands for the user to run.
- NEVER ask "shall I investigate?" — just present your analysis.
- NEVER say you are waiting for data or that sweeps are running. The data collection is COMPLETE.
- Present findings with clear markdown tables and assessment.`;

  if (toolResults.length > 0) {
    const successResults = toolResults.filter((tr) => tr.result?.success !== false && !tr.result?.error);
    const failedResults = toolResults.filter((tr) => tr.result?.success === false || tr.result?.error);

    if (successResults.length > 0) {
      sysPrompt += '\n\n## Live Data (collected just now from real systems — analyse this)\n';
      for (const tr of successResults) {
        const label = tr.tool + (tr.result?.host ? ` (${tr.result.host})` : '') + (tr.result?.check ? ` — ${tr.result.check}` : '');
        sysPrompt += `\n### ${label}:\n\`\`\`json\n${JSON.stringify(tr.result, null, 2).substring(0, 4000)}\n\`\`\`\n`;
      }
    }
    if (failedResults.length > 0) {
      sysPrompt += '\n\n## Failed Checks (these failures are diagnostic clues)\n';
      for (const tr of failedResults) {
        const host = tr.result?.host || 'unknown';
        const check = tr.result?.check || tr.tool;
        const err = tr.result?.error || tr.result?.stderr || 'timeout/unreachable';
        sysPrompt += `- ${check} on ${host}: ${err}\n`;
      }
      sysPrompt += 'SSH timeouts mean the host OS is alive (agent heartbeating) but port 22 is blocked or sshd is down.\n';
    }
  }

  if (allHostIds.length > 0) {
    const hostSummary = (fleetData?.hosts || []).map((h) =>
      `${h.host} (${h.ip || '?'}) [${h.health}] cpu:${h.cpu} mem:${h.memory}`,
    ).join('\n');
    sysPrompt += `\n\n## All Hosts (${allHostIds.length} connected)\n${hostSummary}`;
  }

  sysPrompt += formatRecentConversation(conversation_history);

  if (memory_context) {
    sysPrompt += `\n\n## Memory\n${typeof memory_context === 'string' ? memory_context : JSON.stringify(memory_context)}`;
  }
  if (quox_context) {
    sysPrompt += `\n\n## Infrastructure Context\n${typeof quox_context === 'string' ? quox_context : JSON.stringify(quox_context)}`;
  }

  sysPrompt += `\n\n## System Capabilities (for reference)
The system pre-executes these tools before each turn: ${(Array.isArray(agentTools) ? agentTools.map((t) => t.name) : []).join(', ')}.
Specialist agents available for delegation (delegate to these ids via delegate_to_agent), from the agent registry:
${require('./delegationRoster.js').renderDelegationRoster(undefined, { scope: hatAgentScope })}
All ${allHostIds.length} hosts are reachable via SSH bastion.`;
  sysPrompt += require('./hatSwitchNote.js').hatSwitchBlock(hatSwitchNote);

  // AUDIT-REAL-4b: Decision Evidence injection — mirrors
  // claudeMessagesDispatcher.js so evidence requests survive on the legacy
  // (pre-executed tools) CLI path too.
  if (decisionEvidenceLevel && decisionEvidenceLevel !== 'none' && typeof buildDecisionEvidenceInstructions === 'function') {
    sysPrompt += buildDecisionEvidenceInstructions(decisionEvidenceLevel);
  }

  // #950: --strict-mcp-config so the account's claude.ai MCP connectors are never loaded on this
  // legacy (pre-executed tools) path either; with --dangerously-skip-permissions they would auto-run.
  // #trust-c1 HIGH: --tools '' so NO native tool can run on this pre-executed path (tool results
  // are already in the prompt); with --strict-mcp-config there are no MCP tools either.
  const cliArgs = ['--output-format', 'json', '--strict-mcp-config', '--tools', '', '--dangerously-skip-permissions'];
  const hasCachedTools = toolResults.some((r) => r.cached);
  const isUuid = typeof isValidUUID === 'function' ? isValidUUID(session_id) : false;
  if (session_id && isUuid && !hasCachedTools) {
    cliArgs.push('-r', session_id);
  }
  cliArgs.push('--system-prompt', sysPrompt, '-p', userMessage);

  const allToolNames = toolResults.map((r) => r.tool);
  console.log(`[Claude] CLI call (${selected_agent}, ${allToolNames.length} pre-executed tools [${allToolNames.join(', ') || 'none'}], sys_prompt: ${sysPrompt.length} chars, user_msg: ${userMessage.length} chars) (subscription)`);

  const cliEnv = {
    // #trust-c1 HIGH: allowlisted env only (see pickCliToolsEnv) — the legacy path spread
    // ...process.env, leaking collector secrets into the spawned CLI.
    ...pickCliToolsEnv(process.env),
    HOME: runtimeHomeDir,
    USER: runtimeUser,
    ...cliOAuthEnv(cliOAuthToken, { home: runtimeHomeDir }).env,
  };
  if (cliOAuthToken) {
    console.log(`[Claude] OAuth token via ${cliOAuthEnv(cliOAuthToken, { home: runtimeHomeDir }).source === 'env' ? 'CLAUDE_CODE_OAUTH_TOKEN env var' : 'the CLI credentials file (refreshable)'}`);
  }

  const cliHealthy = typeof getClaudeCliHealth === 'function'
    ? await getClaudeCliHealth({ timeoutMs: 10000, cacheMs: 60000 })
    : { ok: true };

  if (!cliHealthy.ok) {
    const hint = cliHealthy.error && cliHealthy.error.includes('ENOENT')
      ? 'Claude CLI is not installed in the container.'
      : cliHealthy.error && cliHealthy.error.includes('timeout')
        ? 'Claude CLI is not responding. The OAuth token may be expired.'
        : `Claude CLI error: ${typeof sanitizeErrorForUser === 'function' ? sanitizeErrorForUser(cliHealthy.error) : cliHealthy.error}`;
    if (typeof storeAuditEnvelope === 'function') {
      storeAuditEnvelope({
        type: 'error',
        from: `agent.${selected_agent}`,
        to: 'audit.system',
        intent: 'quox.chat.cli_health_failed',
        corr: effectiveSessionId || session_id || `ERR_${Date.now()}`,
        payload: { error: hint, agent: selected_agent },
      });
    }
    return {
      outcome: 'cli_unavailable',
      path: 'cli',
      text: `Chat is temporarily unavailable. ${hint} Consider adding an OpenAI or Anthropic API Key in Settings → Core Integrations for a more reliable connection.`,
      voiceSummary: 'Chat is temporarily unavailable.',
      tokensUsed: 0,
      toolsUsed: allToolNames,
      toolExecutions,
      model: (requestedModel || claudeCliDefaultModel),
      cost_usd: 0,
      hint: 'Add an OpenAI or Anthropic API Key in Settings → Core Integrations for direct API access (recommended).',
      errorCode: 'cli_unavailable',
    };
  }

  const cliStart = Date.now();
  const output = await new Promise((resolve, reject) => {
    const legacySpill = require('./cliArgvSpill.js').spillOversizedSystemPrompt(cliArgs);
    const proc = spawnFn('claude', legacySpill.args, { env: cliEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    proc.on('close', legacySpill.cleanup);
    proc.on('error', legacySpill.cleanup);
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    if (proc.stdin && typeof proc.stdin.end === 'function') proc.stdin.end();
    const timer = setTimeout(() => {
      console.error(`[Claude] CLI timeout after 600s, killing (stdout: ${stdout.length} chars, stderr: ${stderr.length} chars)`);
      proc.kill();
    }, 600000);
    const disconnectCheck = setInterval(() => {
      if (typeof clientDisconnected === 'function' && clientDisconnected()) {
        clearInterval(disconnectCheck);
        console.log(`[Claude] Client disconnected — killing legacy CLI process`);
        proc.kill();
      }
    }, 2000);
    proc.on('close', (code) => {
      clearTimeout(timer);
      clearInterval(disconnectCheck);
      const elapsed = Math.round((Date.now() - cliStart) / 1000);
      if (code !== 0) {
        console.error(`[Claude] CLI failed after ${elapsed}s, code: ${code}, stdout: ${stdout.length} chars`);
        const err = new Error(cliFailureReason(stdout, stderr) || `CLI exited with code ${code}`);
        err._stderr = stderr;
        err._stdout = stdout;
        reject(err);
      } else {
        console.log(`[Claude] CLI completed in ${elapsed}s, ${stdout.length} chars`);
        resolve(stdout);
      }
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      clearInterval(disconnectCheck);
      err._stderr = stderr;
      err._stdout = stdout;
      reject(err);
    });
  });

  const claudeResponse = JSON.parse(output);

  if (claudeResponse.is_error) {
    if (typeof storeAuditEnvelope === 'function') {
      storeAuditEnvelope({
        type: 'error',
        from: `agent.${selected_agent}`,
        to: 'audit.system',
        intent: 'quox.chat.cli_error',
        corr: effectiveSessionId || session_id || `ERR_${Date.now()}`,
        payload: { error: claudeResponse.result, agent: selected_agent, path: 'cli_legacy' },
      });
    }
    return {
      outcome: 'cli_error',
      path: 'cli',
      text: claudeResponse.result || 'Claude error',
      voiceSummary: 'Sorry, there was an error.',
      tokensUsed: 0,
      toolsUsed: allToolNames,
      toolExecutions,
      model: (requestedModel || claudeCliDefaultModel),
      cost_usd: 0,
      errorCode: claudeResponse.result,
    };
  }

  const content = claudeResponse.result || '';
  const voiceSummary = typeof extractVoiceSummary === 'function' ? extractVoiceSummary(content) : '';
  const toolSuffix = toolsUsed.length > 0 ? `\n\n---\n*Tools used: ${toolsUsed.join(', ')}*` : '';

  // AUDIT-REAL-4b: extract decision evidence from the CLI response —
  // mirrors claudeMessagesDispatcher.js response handling.
  const decisionEvidence = typeof extractDecisionEvidence === 'function'
    ? extractDecisionEvidence(content)
    : null;
  if (decisionEvidence) {
    console.log(`[Claude] Decision evidence captured (level: ${decisionEvidenceLevel}, path: cli)`);
  }
  const decisionEvidenceRequested = !!(decisionEvidenceLevel && decisionEvidenceLevel !== 'none');
  const decisionEvidenceMissing = decisionEvidenceRequested && !decisionEvidence;
  const evidenceCorr = effectiveSessionId || claudeResponse.session_id || session_id || `CHAT_${Date.now()}`;
  const cleanContent = decisionEvidence
    ? content.replace(/<decision_evidence>[\s\S]*?<\/decision_evidence>/g, '').trim()
    : content;

  console.log('[Claude] CLI success, session:', claudeResponse.session_id, ', tools:', toolsUsed.join(', ') || 'none');

  // Cache tool results under the CLI-returned session_id too
  if (claudeResponse.session_id && claudeResponse.session_id !== session_id && typeof setToolCache === 'function') {
    const fresh = toolResults.filter((r) => !r.cached);
    if (fresh.length > 0) setToolCache(claudeResponse.session_id, fresh);
  }

  if (typeof storeAuditEnvelope === 'function') {
    const legacyEnvelopePayload = {
      agent: selected_agent,
      path: 'cli',
      tools_used: allToolNames,
      response_length: content.length,
      cost_usd: claudeResponse.total_cost_usd || 0,
    };
    if (decisionEvidence) {
      legacyEnvelopePayload.decision_evidence = decisionEvidence;
    }
    if (decisionEvidenceMissing) {
      legacyEnvelopePayload.decision_evidence_missing = true;
    }
    storeAuditEnvelope({
      type: 'event',
      from: `agent.${selected_agent}`,
      to: 'audit.system',
      intent: 'quox.chat.success',
      org_id: jwtOrgId || undefined,
      corr: evidenceCorr,
      requires: decisionEvidenceRequested
        ? { decision_evidence: decisionEvidenceLevel }
        : undefined,
      payload: legacyEnvelopePayload,
    });

    if (decisionEvidenceMissing) {
      storeAuditEnvelope({
        type: 'event',
        from: `agent.${selected_agent}`,
        to: 'audit.system',
        intent: 'quox.evidence.missing',
        corr: evidenceCorr,
        payload: {
          agent: selected_agent,
          level_required: decisionEvidenceLevel,
          corr: evidenceCorr,
        },
      });
    }
  }

  // AUDIT-REAL-4b: VOLT decision-evidence signals. The legacy CLI path has
  // no existing per-chat VOLT run (unlike the MCP path / messages
  // dispatcher), so a short-lived run is opened here purely to carry these
  // two events — never invented for any other purpose.
  if ((decisionEvidence || decisionEvidenceMissing) && voltEmitter
    && typeof voltEmitter.isAvailable === 'function' && voltEmitter.isAvailable()
    && typeof voltEmitter.startRun === 'function') {
    const evidenceVoltRunId = voltEmitter.startRun(evidenceCorr, {
      org_id: jwtOrgId || undefined,
      user_id: jwtUserId || undefined,
      agent_id: selected_agent,
      path: 'cli',
    });
    if (evidenceVoltRunId && typeof voltEmitter.emit === 'function') {
      if (decisionEvidenceMissing) {
        voltEmitter.emit(evidenceVoltRunId, 'agent.decision.missing', {
          actor: { actor_type: 'agent', actor_id: selected_agent },
          level_required: decisionEvidenceLevel,
        });
      }
      if (decisionEvidence) {
        voltEmitter.emit(evidenceVoltRunId, 'agent.decision.recorded', {
          actor: { actor_type: 'agent', actor_id: selected_agent },
          evidence_level: decisionEvidenceLevel,
          decision: decisionEvidence.decision,
          confidence: decisionEvidence.confidence,
        });
      }
    }
    if (evidenceVoltRunId && typeof voltEmitter.completeRun === 'function') {
      voltEmitter.completeRun(evidenceVoltRunId);
    }
  }

  // BRAIN2-V2-1: retrieval → answer. The legacy sub-path's own executeTool
  // calls pass only `{ agentId }` (no session_id), so nothing registers from
  // there and this is a no-op — kept so a turn that reached the brain through
  // any other in-process route still gets closed out rather than left to TTL.
  // Key on effectiveSessionId || session_id to match the response id (same
  // alignment as the MCP path above), should this ever stop being a no-op.
  try {
    const { finalizeAnswer } = require('./brainCitationTrace.js');
    Promise.resolve(finalizeAnswer(effectiveSessionId || session_id, cleanContent)).catch(() => {});
  } catch { /* non-fatal — evidence must never affect the chat path */ }

  return {
    outcome: 'success',
    path: 'cli',
    text: cleanContent + toolSuffix,
    voiceSummary,
    tokensUsed: (claudeResponse.usage?.input_tokens || 0) + (claudeResponse.usage?.output_tokens || 0),
    toolsUsed: allToolNames,
    toolExecutions,
    model: claudeResponse.model || (requestedModel || claudeCliDefaultModel),
    cost_usd: claudeResponse.total_cost_usd || 0,
    usage: require('./cliStreamJson.js').cliUsageFrom(claudeResponse),
    cliSessionId: claudeResponse.session_id || null,
    richContent: null,
    decisionEvidence: decisionEvidence || null,
  };
}

// #904 part 3: every finished Claude CLI turn reports to provider health, so a weekly limit shows in
// /chat/status, the TUI status line and LUCID before the next person types into it.
async function dispatchClaudeCliObserved(opts, deps) {
  const orgId = (opts && opts.orgId) || null;
  try {
    const r = await dispatchClaudeCli(opts, deps);
    if (r && r.outcome === 'success') providerHealth.observeTurn({ orgId, provider: 'anthropic', ok: true });
    else if (r && r.outcome === 'cli_error') providerHealth.observeTurn({ orgId, provider: 'anthropic', ok: false, message: [r.text, r.hint].filter(Boolean).join(' ') });
    return r;
  } catch (err) {
    providerHealth.observeTurn({ orgId, provider: 'anthropic', ok: false, message: err && err.message, body: err && err._stdout });
    throw err;
  }
}

module.exports = { PEOPLE_PROMPT_LINE, dispatchClaudeCli: dispatchClaudeCliObserved, resolveCliModel, formatRecentConversation, CLI_TOOLS_TURN_TIMEOUT_MS, CLI_TOOLS_BASH_TIMEOUT_MS, CLI_TOOL_EXEC_TIMEOUT_MS, nativeAllowedTools, mergeNativeTools, VOICE_BRAIN_RECALL_PROMPT, captureOverride, wantsCaptureOverride };
