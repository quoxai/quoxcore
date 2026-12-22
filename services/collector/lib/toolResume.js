/**
 * toolResume.js — HITL approve→execute bridge, Phase 2: the resume executor
 * + internal endpoint for gated native tools (proxmox_vm_action,
 * docker_fleet_container_action). Clones the PROVEN
 * QLUSTER-LOOP-B resume idiom (qlusterDelegate.js createResumeHandler /
 * createResumeEndpoint).
 *
 * Flow:
 *   1. A gated tool call trips withApprovalGate (approvalGate.js) →
 *      createApprovalRequest mints a resume_token + a `pending` row in
 *      toolApprovalStore, and best-effort mints an inbox item
 *      (payload.type: 'native_tool_approval', aee_correlation_id: approvalId).
 *   2. A human resolves that inbox item. services/auth/routes/inbox.js
 *      POSTs here (fire-and-forget) with {approvalId, action, approver, org_id}.
 *   3. claimForResume(approvalId) is the idempotency lock — conditionally
 *      flips pending → resuming; a duplicate/concurrent resume sees null and
 *      no-ops. This makes a double-resume safe.
 *   4. Deny → finalize('denied'), no execution.
 *      Approve → re-run the SAME tool through executeTool() with the
 *      STORED input PLUS {_approvalId, _resumeToken: row.resume_token}, so
 *      withApprovalGate's token-verified branch executes it directly (no
 *      re-poll of QuoxFlow). Emits P2 tool evidence (toolEvidence.js) and
 *      finalizes('approved', result).
 *
 * NEVER throws to the caller — the endpoint is fire-and-forget (202
 * accepted); the resume itself runs async after responding.
 */

const { describeExecFailure, commandRan, connectFailureKind } = require('./execFailureText.js');
const toolApprovalStore = require('./toolApprovalStore.js');
const { mintInboxItem } = require('./inboxMint.js');
const { approvalMaxAgeFor } = require('./approvalTtl.js');
const { emitToolEvidence } = require('./toolEvidence.js');

// Tools whose approved execution must run in the requesting user's own session (their
// bearer), so the async resume records the approval and leaves the grant for that session.
const { CALLER_SESSION_RESUME_TOOLS } = toolApprovalStore;
// Tools whose approved execution is local and fast (in-process SQLite): the resume endpoint waits for the
// outcome and returns it, instead of the blind 202, so the approver sees a failure.
const INLINE_RESULT_TOOLS = new Set(['commitments_request_transition']);

/**
 * Build the in-process resume executor.
 *
 * @param {object} deps
 * @param {Function} deps.executeTool          - agentTools.js executeTool(toolName, input, ctx)
 * @param {Function} [deps.storeAuditEnvelope]  - server.js storeAuditEnvelope (P2 evidence)
 * @returns {Function} async runResume({ approvalId, action, approver, approverRole, org_id, reason, comment, inboxItemId, decision })
 */
function createResumeHandler(deps = {}) {
  const { executeTool, storeAuditEnvelope, resolveHatForTurn, hatAllowsToolName } = deps;
  // QUOXHAT #657 (H2): read the real enforcement cache (populated by the real
  // resolveHatForTurn) so a resolve FAILURE can fail closed; test-injectable.
  const lastKnownEnforcement = deps.lastKnownEnforcement || require('./hatManifest').lastKnownEnforcement;
  // QUOXHAT #657 P-C.1: resume must revalidate with the SAME authorization
  // predicate the executeTool gate uses (the agent's CURRENT grant ceiling ∩
  // the hat's mode rule — P-B authzToolNames), NOT the old presentation-
  // membership check (hatAllowsToolName), or the two can disagree: a permissive
  // hat authorizes a granted tool it does not list explicitly, which the old
  // resume check would wrongly deny at the approval→publish step. Both are
  // test-injectable; hatAllowsToolName is retained only as a conservative
  // fallback when the live grant cannot be fetched under enforce.
  const buildTurnManifest = deps.buildTurnManifest || require('./hatManifest').buildTurnManifest;
  const getAgentGrant = deps.getAgentGrant || (async (agentId, orgId) => require('./agentTools').getToolsWithConnectors(agentId, orgId));

  return async function runResume(params = {}) {
    const approvalId = typeof params.approvalId === 'string' ? params.approvalId : '';
    if (!approvalId) return { ok: false, reason: 'missing_approval_id' };
    if (typeof executeTool !== 'function') {
      return { ok: false, reason: 'resume_not_configured' };
    }

    // 0a) G1 CROSS-TENANT RESUME GUARD (OWASP ASI03; historical finding #591
    //     item 1). The approval row carries the org it belongs to
    //     (row.org_id). The resume request carries the org the approver acted
    //     in (params.org_id, set SERVER-SIDE by the auth inbox respond handler
    //     = the URL org the approve click came from, never model/input writable).
    //     An org-A member who learns org-B's approvalId (a ULID) must NOT be
    //     able to trigger org-B's stored gated action (proxmox_vm_action,
    //     docker_fleet_container_action, quox_cli_write) by approving a forged
    //     org-A inbox item that references it. The credential-lease variant is
    //     already org-bound; the native path had no equivalent.
    //     PEEK (do not claim / do not finalize): a cross-org attempt is refused
    //     WITHOUT consuming the victim's approval, so it stays `pending` for its
    //     rightful org — denying unauthorized execution AND avoiding a
    //     cross-tenant denial-of-service. Runs before the caller-session lane
    //     and the idempotency claim so it also protects quox_cli_write.
    //     Only bites when both orgs are known and differ; an absent
    //     params.org_id (legacy same-process callers) is unchanged.
    {
      const approverOrg = typeof params.org_id === 'string' ? params.org_id : '';
      if (approverOrg) {
        const peek = toolApprovalStore.getByApprovalId(approvalId);
        if (peek && peek.org_id && peek.org_id !== approverOrg) {
          console.warn(`[toolResume] CROSS-ORG resume refused (G1/ASI03): approval ${approvalId} belongs to org ${peek.org_id}, approver acted in org ${approverOrg} — denied, victim approval left pending`);
          return { ok: true, status: 'denied', reason: 'cross_org_denied' };
        }
      }
    }

    // 0) QUOXON-ASK lane J: a caller-session tool runs AS the person who asked (their own
    //    bearer, which only their live turn carries). This async resume has no bearer, so an
    //    approve must NOT claim the grant (claiming with no identity would burn it): it is
    //    left pending for the caller's next turn, which runs it once through
    //    withApprovalGate's approved path (fingerprint, tool, org and user bound, single
    //    use). A deny or any non-approve action falls through and finalizes as before.
    {
      const APPROVE = new Set(['approve', 'approved', 'accept', 'accepted', 'confirm', 'confirmed']);
      const peek = toolApprovalStore.getByApprovalId(approvalId);
      if (peek && CALLER_SESSION_RESUME_TOOLS.has(peek.tool_name) && peek.status === 'pending'
        && APPROVE.has(String(params.action || '').toLowerCase())) {
        const ageMs = peek.created_at ? (Date.now() - Number(peek.created_at)) : 0;
        const maxAgeMs = approvalMaxAgeFor(peek.tool_name);
        if (ageMs > maxAgeMs) {
          toolApprovalStore.finalize(approvalId, 'expired', JSON.stringify({ reason: 'approval_expired', ageMs, maxAgeMs }));
          return { ok: true, status: 'expired', ageMs, maxAgeMs };
        }
        // quox#1748: carry the auth-verified decision facts (is_human, step-up) onto the row; never tool input.
        toolApprovalStore.markCallerApproved(approvalId, params.approver || null,
          params.decision && typeof params.decision === 'object' ? params.decision : null);
        return { ok: true, status: 'awaiting_caller', tool: peek.tool_name };
      }
    }

    // 1) IDEMPOTENCY LOCK — must be the first thing we do. A duplicate/
    //    concurrent resume (double-approve, at-least-once webhook) sees
    //    null → no-op.
    const row = toolApprovalStore.claimForResume(approvalId);
    if (!row) {
      return { ok: true, noop: true, status: 'already_processed' };
    }

    // TRUST-PROOF slice 4: the auth service's inbox respond handler
    // (routes/inbox.js) already sends inbox_item_id alongside approvalId on
    // this resume call — thread it onto ctx as hitlApprovedItemId so a
    // gated executor invoked below (e.g. bastionSshExecutor.js) can mint a
    // short-lived X-Bastion-Approval-Grant bound to the SAME item a human
    // just approved. Only meaningful on the approve path below (an inbox
    // item id on a denied/unknown-action resume is never used for anything).
    const ctx = {
      orgId: row.org_id,
      agentId: row.agent_id,
      userId: row.user_id,
      hitlApprovedItemId: typeof params.inboxItemId === 'string' && params.inboxItemId ? params.inboxItemId : null,
      // Who approved, and their org role as auth verified it at respond time. Executors may only
      // NARROW what they lend on this basis (brainNotes: admin flag only for an owner/admin or the
      // note's author); the approval gate stays the one authority on whether the action runs.
      approverId: typeof params.approver === 'string' && params.approver ? params.approver : null,
      approverRole: typeof params.approverRole === 'string' && params.approverRole ? params.approverRole : null,
    };
    const action = String(params.action || '').toLowerCase();

    // DS-009: persist WHO decided (auth sends it; only auth knows the authenticated decider) so
    // `quox approvals result` can show the approver. Recorded only AFTER the claim above moved the row off
    // pending (a decision can never be pre-seeded), only for a real approve/deny, and only in the row's own org
    // (enforced in the UPDATE). A failure here must never change the outcome.
    if (params.decision && typeof params.decision === 'object'
      && ['approve', 'approved', 'accept', 'accepted', 'confirm', 'confirmed', 'deny', 'denied', 'dismissed', 'reject', 'rejected'].includes(action)
      && typeof params.org_id === 'string' && params.org_id && params.org_id === row.org_id) {
      try { toolApprovalStore.recordDecision(approvalId, params.decision, { orgId: params.org_id }); }
      catch (err) { console.error('[toolResume] DS-009 could not record decision (non-fatal, outcome unchanged):', err && err.message); }
    }

    // 2) FAIL CLOSED on the action string (LI-OVERHAUL P10, codex finding).
    //    The old shape was a deny-LIST: anything not in it — including the
    //    inbox UI's very real 'request_changes' button — fell through to the
    //    approve branch and EXECUTED the gated write. Only an explicit
    //    approve action may execute; an explicit deny finalizes denied; any
    //    other/unknown action (request_changes, typos, future buttons)
    //    finalizes denied WITHOUT executing, recording what was clicked.
    const APPROVE_ACTIONS = new Set(['approve', 'approved', 'accept', 'accepted', 'confirm', 'confirmed']);
    if (action === 'withdraw') {
      // The requester took its own hold back (QUOXON 2026-10-29): nothing runs, and it is not a denial (nobody decided).
      toolApprovalStore.finalize(approvalId, 'withdrawn', JSON.stringify({ reason: (typeof params.reason === 'string' && params.reason) || 'withdrawn_by_requester', action, approver: params.approver || null }));
      return { ok: true, status: 'withdrawn', action };
    }
    if (!APPROVE_ACTIONS.has(action)) {
      const isExplicitDeny = ['deny', 'denied', 'dismissed', 'reject', 'rejected'].includes(action);
      const reason = (typeof params.reason === 'string' && params.reason)
        || (typeof params.comment === 'string' && params.comment)
        || (isExplicitDeny ? 'denied_by_approver' : `not_executed: non-approve action '${action || 'none'}'`);
      toolApprovalStore.finalize(approvalId, 'denied', JSON.stringify({ reason, action, approver: params.approver || null }));
      return { ok: true, status: 'denied', action };
    }

    // 2b) EXPIRY REVALIDATION (QUOXTRUST T-AUTH, FND_..SRMA). The atomic claim above guarantees
    //     single-use, NOT freshness. A human clicking a STALE inbox card — long after the approval's
    //     TTL, or after the org policy that would now DENY it changed — must not execute. The legacy
    //     poll path (approvalGate.js) checks status.expired; this inbox-driven resume path had no
    //     equivalent. Refuse + finalize 'expired' beyond the max approval age. The default matches the
    //     system HITL timeout (approvalGate.js timeout_ms default, 1h) — a hardcoded security default,
    //     not an env-only knob (per-org configurability would need a real Settings surface).
    const ageMs = row.created_at ? (Date.now() - Number(row.created_at)) : 0;
    const maxAgeMs = approvalMaxAgeFor(row.tool_name);
    if (ageMs > maxAgeMs) {
      toolApprovalStore.finalize(approvalId, 'expired', JSON.stringify({ reason: 'approval_expired', ageMs, maxAgeMs }));
      return { ok: true, status: 'expired', ageMs, maxAgeMs };
    }

    // 2c) QUOXHAT P2 (study §9 approval resumes): recheck the CURRENT hat
    //     before executing. The approval was minted under whatever hat the
    //     turn wore; a hat switch or revocation between mint and click must
    //     not be bypassed by the stored grant. Only bites when the org has
    //     opted into enforcement AND the current hat's own membership does
    //     not name the tool; hat-resolve failures keep the fail-open posture
    //     documented in hatManifest.js (loudly, never silently).
    if (typeof resolveHatForTurn === 'function') {
      try {
        // H1: re-resolve the hat bound to the ORIGINATING conversation (not the
        // org default) so a per-conversation switch/revocation between mint and
        // click is honoured.
        const hatTurn = await resolveHatForTurn({ orgId: row.org_id, userId: row.user_id || null, conversationId: row.conversation_id || null });
        if (hatTurn?.enforcement === 'enforce' && hatTurn.hat) {
          // P-C.1: revalidate with the P-B authorization predicate (grant
          // ceiling ∩ hat mode), and ARM ctx.hatManifest so the executeTool
          // gate re-authorizes at dispatch too — one authorization source, no
          // competing approval system (per the reconciled design).
          let authorized;
          let authzReason = 'mode';
          try {
            const grant = await getAgentGrant(row.agent_id, row.org_id);
            const manifest = buildTurnManifest({ agentTools: grant, hat: hatTurn.hat, loadedBundles: hatTurn.binding?.loaded_bundles || [], agent: row.agent_id || null });
            if (manifest) {
              authorized = manifest.authzToolNames.has(row.tool_name);
              authzReason = manifest.grantToolNames.has(row.tool_name) ? 'mode_forbidden' : 'not_granted';
              ctx.hatManifest = {
                enforced: true,
                authzToolNames: manifest.authzToolNames,
                grantToolNames: manifest.grantToolNames,
                authzMode: manifest.authzMode,
                authorizedAgents: manifest.authorizedAgents,
                delegationScoped: manifest.delegationScoped,
                toolNames: manifest.toolNames,
                hatKey: manifest.hatKey, hatId: manifest.hatId, revision: manifest.revision, digest: manifest.digest,
              };
            } else {
              authorized = true; // no usable hat definition = no hat opinion (legacy)
            }
          } catch (grantErr) {
            // Cannot fetch the live grant under enforce — availability must not
            // expand authority. Fall back to the conservative membership check
            // when available, else fail closed.
            authorized = typeof hatAllowsToolName === 'function'
              ? hatAllowsToolName(hatTurn.hat, row.tool_name)
              : false;
            console.warn(`[QUOXHAT] approval resume grant fetch failed under enforce (${grantErr?.message}) — ${authorized ? 'membership-fallback allowed' : 'fail-closed denied'} (approval=${approvalId}, org=${row.org_id})`);
          }
          if (!authorized) {
            const reason = `hat_denied (${authzReason}): tool '${row.tool_name}' not authorized by the current hat '${hatTurn.hat.key}' (rev ${hatTurn.hat.current_revision})`;
            console.warn(`[QUOXHAT] approval resume refused: ${reason} (approval=${approvalId}, org=${row.org_id})`);
            toolApprovalStore.finalize(approvalId, 'denied', JSON.stringify({ reason, action, approver: params.approver || null, hat: hatTurn.hat.key }));
            return { ok: true, status: 'denied', reason: 'hat_denied', hat: hatTurn.hat.key };
          }
        }
        if (!hatTurn && lastKnownEnforcement && lastKnownEnforcement(row.org_id) === 'enforce') {
          // H2 fail-CLOSED: resolve returned null for an org we know enforces —
          // refuse rather than execute the stale-approved tool on legacy grant.
          const reason = `hat_resolve_failed_fail_closed: tool '${row.tool_name}' refused (org enforces, hat unresolved at resume)`;
          console.warn(`[QUOXHAT] approval resume FAIL-CLOSED: ${reason} (approval=${approvalId}, org=${row.org_id})`);
          toolApprovalStore.finalize(approvalId, 'denied', JSON.stringify({ reason, action, approver: params.approver || null }));
          return { ok: true, status: 'denied', reason: 'hat_resolve_failed' };
        }
      } catch (hatErr) {
        if (lastKnownEnforcement && lastKnownEnforcement(row.org_id) === 'enforce') {
          const reason = `hat_recheck_threw_fail_closed: ${hatErr?.message}`;
          console.warn(`[QUOXHAT] approval resume FAIL-CLOSED (recheck threw, org enforces): ${reason} (approval=${approvalId}, org=${row.org_id})`);
          toolApprovalStore.finalize(approvalId, 'denied', JSON.stringify({ reason, action, approver: params.approver || null }));
          return { ok: true, status: 'denied', reason: 'hat_recheck_error' };
        }
        console.warn(`[QUOXHAT] approval-resume hat recheck failed (continuing, fail-open — org not known-enforcing): ${hatErr?.message}`);
      }
    }

    // 3) APPROVE — replay the STORED tool input with the verified-token grant.
    let input;
    try {
      input = { ...(row.input_json ? JSON.parse(row.input_json) : {}) };
    } catch {
      input = {};
    }
    input._approvalId = approvalId;
    input._resumeToken = row.resume_token;

    // QUOXTRUST T-AUTH (C1) — the trusted handoff. This resume path is the single
    // consumption owner (claimForResume above); hand the CLAIMED row to the
    // reference monitor via server-set ctx so it can verify the binding
    // (tool + org + stored effective input). Authorization travels on ctx, never
    // on model-writable input — input._approvalId above is correlation only.
    ctx._claimedApproval = {
      approval_id: approvalId,
      tool_name: row.tool_name,
      org_id: row.org_id,
      input_json: row.input_json || null,
      // The human who clicked approve (set by the auth inbox respond handler, never by tool input).
      // DEVFLEET-P15: an ephemeral rehearsal grant is minted in this human's name and only here.
      approver: typeof params.approver === 'string' && params.approver ? params.approver : null,
    };

    const startedAt = Date.now();
    let result;
    let success = true;
    let errorMsg;
    try {
      // QUOXTRUST D6: this resume path emits its own per-tool evidence (below);
      // opt the executeTool choke out to avoid a double-emit.
      if (ctx) ctx._callerEmitsToolEvidence = true;
      result = await executeTool(row.tool_name, input, ctx);
      success = result?.success !== false;
      errorMsg = result?.error || (success ? undefined : describeExecFailure(result) || undefined);
    } catch (err) {
      success = false;
      errorMsg = err && err.message ? err.message : String(err);
      result = { success: false, error: errorMsg };
    }
    const durationMs = Date.now() - startedAt;

    try {
      // BROWSERQ-P2 S7: an approved browser write's receipt carries the same browser block as tools/execute
      // (trace, write, definition_hash, approval + approver from the server-set ctx._claimedApproval).
      const _receipts = require('./toolRouteReceipts.js');
      let _def = null;
      // only browser_* tools carry _returnsReceiptId (agentTools sets it by name), so no other resume loads the registry here
      if (String(row.tool_name).startsWith('browser_')) {
        try { _def = require('./agentTools.js').TOOL_DEFS[row.tool_name] || null; } catch { _def = null; }
      }
      const browser = _receipts.browserReceiptBlock({ tool_name: row.tool_name, toolDef: _def, input, result, ctx });
      const ev = emitToolEvidence({
        toolName: row.tool_name,
        input, // QUOXTRUST T1/D1: bind the effective action; _approvalId/_resumeToken excluded (lifecycle-stable)
        ctx,
        corrId: approvalId,
        durationMs,
        success,
        error: errorMsg,
        source: 'hitl_resume',
        storeAuditEnvelope,
        ...(browser ? { browser } : {}),
      });
      // D2-4: the receipt id goes back on the result for a browser_* tool only
      if (browser && ev && ev.envelopeId) result = _receipts.withReceiptId(_def, result, { stored: true, id: ev.envelopeId });
    } catch {
      // Evidence is best-effort — never break the resume.
    }

    // LI-OVERHAUL P10 (codex finding): an approved action whose EXECUTION
    // failed used to finalize 'approved' anyway — the card resolved, nothing
    // published, nobody was told. Finalize honestly and tell a human.
    if (!success) {
      // MCP-14: a timed-out wait does not mean the action failed; it may have run. Record that as
      // outcome unknown so `quox approvals result` never claims a failure it cannot know.
      const timedOut = !!(result && result.client_timeout) || /\btimed out\b|\btimeout\b/i.test(String(errorMsg || ''));
      const unconfirmed = unconfirmedOutcome(result);
      if (timedOut || unconfirmed) {
        const stored = { ...(result && typeof result === 'object' ? result : { result }), reason: unconfirmed ? 'unconfirmed_outcome_unknown' : 'timeout_outcome_unknown', outcome_unknown: true };
        toolApprovalStore.finalize(approvalId, 'error', JSON.stringify(stored));
        notifyResumeFailure(row, errorMsg, result).catch(() => {});
        return { ok: true, status: 'error', outcome_unknown: true, result };
      }
      toolApprovalStore.finalize(approvalId, 'error', JSON.stringify(result));
      notifyResumeFailure(row, errorMsg, result).catch(() => {});
      return { ok: true, status: 'error', result };
    }

    toolApprovalStore.finalize(approvalId, 'approved', JSON.stringify(result));
    return { ok: true, status: 'approved', result };
  };
}

/**
 * Fire-and-forget: mint an org inbox item saying the APPROVED action failed
 * to execute (provider 4xx, licence refusal at resume, ...). Without this
 * the approver's mental model is "I approved it, it happened" while nothing
 * did. Uses the same auth internal inbox mint the approval card came from.
 */
// QUOXON transcript review fp 3f496839a6f3 (2026-11-24): a held workflow run approved after its workflow was deleted.
// QuoxFlow answers 404 WORKFLOW_NOT_FOUND; the notice names the workflow and the way back instead of a bare FAILED.
function staleWorkflowId(errorMsg) {
  const raw = String(errorMsg || '');
  if (!/WORKFLOW_NOT_FOUND/.test(raw)) return null;
  const m = raw.match(/Workflow (\S+) not found/) || raw.match(/\b(wf-[A-Za-z0-9-]+)/);
  return m ? m[1] : 'the workflow';
}

// QUOXON transcript review fp 9154b4d77606 (2026-11-24): a tool that could not confirm its outcome (brain_save on a
// knowledge_brain_unavailable timeout) said so, but the notice said FAILED. Read the tool's own word for it.
// Only the tool's own structured flag counts: output text can carry outside or model-written words (VULCAN 2026-11-24).
function unconfirmedOutcome(result) {
  return !!(result && typeof result === 'object' && result.unconfirmed === true);
}

function describeResumeFailure(toolName, errorMsg) {
  const raw = String(errorMsg || 'unknown error');
  const staleWf = staleWorkflowId(raw);
  if (staleWf) return `The workflow it was to act on (${staleWf}) no longer exists: it was deleted after this approval was requested, so approving it could not run anything.`;
  if (/^Timed out after \d+s waiting for the result/.test(raw)) return raw; // client-side wait expired; already plain
  if (/\b404\b|NOT_FOUND/i.test(raw)) return 'The thing it targeted no longer exists (it was probably already removed or changed after the request was made).';
  if (/\b40[13]\b|forbidden|unauthori[sz]ed|permission/i.test(raw)) return 'The target service refused it: it is not permitted for this org or caller.';
  if (/timeout|timed out|aborted|ETIMEDOUT/i.test(raw)) return 'The target service timed out before answering. It may or may not have run; check before retrying.';
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|\b50[234]\b/i.test(raw)) return 'The target service was unreachable or errored.';
  return raw.slice(0, 300);
}

// Transcript HIGHs 23fcca4f4531 / 862a6a339360 (OCULUS 66896, 2026-12-21): the tail told the APPROVER to "re-run the
// original action", which they never ran and the card never named; for a refused or vanished target, or a host error
// that will recur, a re-run fails the same way (live 2026-12-18: one failing clone re-asked seven times). Name who asks
// again, and say when asking again cannot help.
function retryAdvice(toolName, errorMsg, who) {
  const asker = who && who.agentId ? `the agent that asked (${who.agentId})` : 'the session or agent that asked';
  const raw = String(errorMsg || '');
  if (staleWorkflowId(raw)) return 'Nothing ran. To go ahead, pick a workflow that still exists (`quox workflow list`) and ask again; that files a fresh approval for it.';
  if (/\b404\b|NOT_FOUND/i.test(raw)) return `Nothing was published/executed. Asking again would fail the same way: what it targeted is gone. Nothing to do unless that target should still exist.`;
  if (/\b40[13]\b|forbidden|unauthori[sz]ed|permission/i.test(raw)) return `Nothing was published/executed. A re-run is refused the same way until ${asker} is allowed to use **${toolName}** in this org; approving it again does not help.`;
  return `Nothing was published/executed. Approving this card again does nothing: to try again, ${asker} has to ask for **${toolName}** again, which files a fresh approval.`;
}

function buildResumeFailureBody(toolName, errorMsg, result, approvalId, who = {}) {
  const ran = commandRan(result);
  const asker = who && who.agentId ? `the agent that asked (${who.agentId})` : 'the session or agent that asked';
  const clientTimeout = !!(result && result.client_timeout);
  const kind = clientTimeout ? null : (/ssh|exec/i.test(String(toolName)) && !ran) ? connectFailureKind(result) : null;
  const host = (result && (result.host || result.hostname)) || 'the host';
  const tail = clientTimeout
    ? `The command may still be running on ${host}. Check the host before re-running; do not re-run blindly.`
    : kind
    ? `Could not connect to ${host} (${kind}); nothing ran on the host. ${kind === 'SSH key refused' ? `The bastion's key needs to be authorised on ${host}.` : `Check ${host} is reachable from the bastion; then ${asker} can ask for **${toolName}** again.`}`
    : ran
    ? `The command ran on the host and exited ${result.exit_code}. Asking again runs the same command and fails the same way until the cause above is cleared on ${host}; check the host state first.`
    : unconfirmedOutcome(result)
    ? 'The tool could not confirm the outcome: it may or may not have been applied. Check before retrying; do not re-run blindly.'
    : retryAdvice(toolName, errorMsg, who);
  return `You (or another approver) approved **${toolName}**, but executing it failed.\n\nApproval id: ${approvalId} (\`quox inbox show ${approvalId}\`)\n\n**Why:** ${unconfirmedOutcome(result) ? String(result.output).slice(0, 600) : describeResumeFailure(toolName, errorMsg)}\n\nTechnical detail:\n> ${String(errorMsg || 'unknown error').slice(0, 1800)}\n\n${tail}`;
}

// Did-not-run keeps the old wording; a command that ran and exited non-zero says so (live 2026-10-29).
function buildResumeFailureTitle(row, result) {
  if (commandRan(result) && !(result && result.client_timeout)) {
    const host = result.host || result.hostname;
    return `Approved action ran, exit ${result.exit_code}: ${row.tool_name}${host ? ` on ${host}` : ''} · ${row.approval_id}`;
  }
  if (result && result.client_timeout) {
    // The bridge stopped waiting; the command may still have run (kuma02, 2026-10-30).
    const host = result.host || result.hostname;
    return `Approved action: no result in time (it may still have run): ${row.tool_name}${host ? ` on ${host}` : ''} · ${row.approval_id}`;
  }
  if (unconfirmedOutcome(result)) {
    return `Approved action UNCONFIRMED (check before retrying): ${row.tool_name} · ${row.approval_id}`;
  }
  if (staleWorkflowId(result && result.error)) {
    return `Approved action did not run, its workflow no longer exists: ${row.tool_name} · ${row.approval_id}`;
  }
  return `Approved action FAILED to execute: ${row.tool_name} · ${row.approval_id}`;
}

async function notifyResumeFailure(row, errorMsg, result) {
  const authUrl = process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}`;
  // quox#562: mechanics live in lib/inboxMint.js (never throws).
  const r = await mintInboxItem({
    orgId: row.org_id,
    title: buildResumeFailureTitle(row, result),
    bodyMd: buildResumeFailureBody(row.tool_name, errorMsg, result, row.approval_id, { agentId: row.agent_id }),
    kind: 'incident',
    priority: 'high',
    payload: { type: 'tool_resume_failure', toolName: row.tool_name, approvalId: row.approval_id },
  }, { authBaseUrl: authUrl });
  if (!r.ok) {
    console.error('[ToolResume] Failed to mint execution-failure inbox item:', r.error);
  }
}

/**
 * Internal resume endpoint factory. Service-key guarded — NOT a Quox JWT
 * (service-to-service within Docker, called by the auth service after a
 * human acts on the inbox item). Responds fast (202) and runs the resume
 * fire-and-forget so the caller is never blocked on the tool execution
 * (proxmox/docker calls can be slow).
 *
 * @param {object} deps
 * @param {Function} deps.executeTool          - agentTools.js executeTool
 * @param {Function} [deps.storeAuditEnvelope]  - server.js storeAuditEnvelope
 * @param {string}   [deps.serviceKey]          - INTERNAL_SERVICE_KEY
 */
function createResumeEndpoint(deps = {}) {
  const { serviceKey = process.env.INTERNAL_SERVICE_KEY || '' } = deps;
  const runResume = createResumeHandler(deps);
  return function resumeEndpoint(req, res) {
    // FAIL CLOSED: with no INTERNAL_SERVICE_KEY configured this endpoint used to be open to anyone who could reach it.
    if (!serviceKey) return res.status(503).json({ error: 'resume_unavailable', message: 'INTERNAL_SERVICE_KEY is not configured' });
    const provided = req.headers['x-service-key'] || '';
    if (provided !== serviceKey) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const body = req.body || {};
    // TRUST-PROOF slice 4: inbox_item_id is already sent by the auth
    // service's inbox respond handler (routes/inbox.js) alongside
    // approvalId — this endpoint previously dropped it. Threaded through to
    // runResume() as inboxItemId, which lands on ctx.hitlApprovedItemId.
    const { approvalId, action, approver, org_id, reason, comment, inbox_item_id: inboxItemId, approver_role: approverRole, decision } = body;
    if (!approvalId || typeof approvalId !== 'string') {
      return res.status(400).json({ error: 'approvalId_required' });
    }
    // A stale approve is refused without running anything, so answer it INLINE:
    // the caller (auth's inbox respond) must learn it expired and tell the human,
    // not mark the card approved off a blind 202 (live 2026-10-10).
    const row = toolApprovalStore.getByApprovalId(approvalId);
    const isApprove = ['approve', 'approved', 'accept', 'accepted', 'confirm', 'confirmed'].includes(String(action || '').toLowerCase());
    const stale = isApprove && row && row.status === 'pending' && row.created_at && Date.now() - Number(row.created_at) > approvalMaxAgeFor(row.tool_name);
    // AQ-9H LADON (2026-11-30): a fast local tool answers INLINE too, so auth can tell the approver when the
    // approved action failed (live: every commitment row failed not_principal and the card said nothing).
    const inline = isApprove && row && row.status === 'pending' && INLINE_RESULT_TOOLS.has(row.tool_name);
    if (stale || inline) {
      return Promise.resolve(runResume({ approvalId, action, approver, approverRole, org_id, reason, comment, inboxItemId, decision }))
        .then((out) => res.status(200).json({ approvalId, ...out }))
        .catch((err) => res.status(500).json({ error: 'resume_failed', message: err && err.message }));
    }
    Promise.resolve()
      .then(() => runResume({ approvalId, action, approver, approverRole, org_id, reason, comment, inboxItemId, decision }))
      .catch((err) => console.warn('[toolResume] failed (non-fatal):', err && err.message));
    return res.status(202).json({ accepted: true, approvalId });
  };
}

module.exports = {
  CALLER_SESSION_RESUME_TOOLS,
  INLINE_RESULT_TOOLS,
  createResumeHandler,
  createResumeEndpoint,
  describeResumeFailure,
  buildResumeFailureBody,
};
