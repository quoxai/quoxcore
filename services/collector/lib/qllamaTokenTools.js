'use strict';
/**
 * QLLAMA P4: llama_token_create / llama_token_revoke, the approval-gated writes for host push tokens
 * (lib/qllama/pushTokens.js). Same shape as lucid_insight_feedback_request (lib/lucid/agentTools.js) and
 * proxmox_vm_action (agentTools.js): the tool goes through the shared withApprovalGate; both are in
 * AGENT_ALWAYS_PROPOSE_TOOLS (approvalGate.js) and NOT in DIRECT_REQUEST_OK_TOOLS, so every call files a card,
 * even on a person's own direct ask. Only the human resume (toolResume.js sets ctx._claimedApproval for THIS
 * approval and tool, server side) acts.
 *
 * The plaintext token never passes through here: an approved create only AUTHORIZES a claimable row (its result
 * is stored in tool_approvals.result_json, so it must hold no secret). The person who asked collects the token
 * once with `quox llama token claim <approval-id>` (POST /api/v1/llama/tokens/claim).
 *
 * The CLI drives both through POST /api/v1/tools/execute as agent qllama (cli/lib/commands/llama.js, the
 * cli/lib/commands/vm.js pattern): a held call prints its approval id.
 */

const { hideAddresses } = require('./qllamaReadTools.js');

const HOST_ID_MAX = 128;
const LABEL_MAX = 80;
const TOKEN_ID_RE = /^lpt_[0-9a-f]{16}$/;

let _deps = null;
/** server.js wires { tokens, hosts, requesterOf(approvalId) }; null = fail closed. */
function setQllamaTokenDeps(d) { _deps = d && d.tokens && d.hosts ? d : null; }

let _gateOverride = null;
function _setGateForTest(fn) { _gateOverride = typeof fn === 'function' ? fn : null; }
function gate() { return _gateOverride || require('./approvalGate.js').withApprovalGate; }

function mdEscape(v) {
  return String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').replace(/[\\`*_{}[\]()#+\-.!|>~<]/g, (c) => `\\${c}`).slice(0, 200);
}

/** For inside a `code span`: markdown escapes do not apply there, so only backticks and newlines are removed. */
function codeSafe(v) { return String(v == null ? '' : v).replace(/[`\r\n\t]+/g, '').slice(0, 200); }

function control(input, out) {
  if (input && input._approvalId) out._approvalId = input._approvalId;
  if (input && input._resumeToken) out._resumeToken = input._resumeToken;
  return out;
}

function canonicalCreate(input) {
  const out = { host_id: typeof input?.host_id === 'string' ? input.host_id.trim().slice(0, HOST_ID_MAX) : '' };
  const label = typeof input?.label === 'string' ? input.label.replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX) : '';
  if (label) out.label = label;
  return control(input, out);
}

function canonicalRevoke(input) {
  return control(input, { token_id: typeof input?.token_id === 'string' ? input.token_id.trim() : '' });
}

/** The card (approvalGate.buildAgentGateProposal). Throws approval_undescribed when it cannot say what happens. */
function describeTokenProposal(toolName, input, ctx = {}) {
  const agentLabel = String((ctx && ctx.agentId) || 'agent').toUpperCase();
  const refuse = (why) => { throw new Error(`approval_undescribed: ${why} (refused before anything was filed)`); };
  if (toolName === 'llama_token_create') {
    const host = typeof input?.host_id === 'string' ? input.host_id.trim() : '';
    if (!host) refuse('no local inference host named');
    // The card shows the label without any address in it (the stored label is unchanged).
    const label = typeof input?.label === 'string' && input.label.trim() ? hideAddresses(input.label.trim()) : '';
    return {
      targetId: host.slice(0, 200),
      reason: '',
      title: `${agentLabel} proposes: create a qllama push token for host ${mdEscape(host)}`,
      bodyMd: `**${agentLabel}** asks for a new push token for the local inference host \`${codeSafe(host)}\`${label ? ` (label: ${mdEscape(label)})` : ''}.\n\n`
        + 'The token lets that machine send its hardware and model telemetry to this org (POST /api/v1/llama/telemetry); '
        + 'it can do nothing else. Approving lets the person who asked collect it once (and only once) with `quox llama token claim <approval id>` '
        + 'within an hour; it is never shown again and only its hash is stored. Deny it if you did not expect this.',
    };
  }
  if (toolName === 'llama_token_revoke') {
    const id = typeof input?.token_id === 'string' ? input.token_id.trim() : '';
    if (!id) refuse('no push token named');
    if (!TOKEN_ID_RE.test(id)) refuse('the push token id must be lpt_ followed by 16 hex characters (quox llama token list)');
    return {
      targetId: id.slice(0, 200),
      reason: '',
      title: `${agentLabel} proposes: revoke qllama push token ${mdEscape(id)}`,
      bodyMd: `**${agentLabel}** asks to revoke the qllama push token \`${codeSafe(id)}\`. `
        + 'After approval its host can no longer push telemetry with it (401). This cannot be undone; a new token needs a new approval.',
    };
  }
  return refuse(`${toolName} is not a qllama token tool`);
}

function orgOf(ctx) { return ctx && typeof ctx.orgId === 'string' && ctx.orgId ? ctx.orgId : null; }

/** The claimed approval for THIS tool, in THIS org, or null. */
function approvedFor(tool, input, ctx) {
  const c = ctx && ctx._claimedApproval;
  if (!c || c.tool_name !== tool || !input._approvalId || c.approval_id !== input._approvalId) return null;
  if (!c.org_id || c.org_id !== orgOf(ctx)) return null;
  return c;
}

const NEEDS_APPROVAL = { success: false, error: 'human_approval_required', message: 'Push tokens are created and revoked only when a person approves the card.' };

function pollStored(tool, input, ctx) {
  try {
    const stored = require('./approvalResult.js').storedApprovalOutcome(input._approvalId, tool, ctx);
    if (stored) return stored;
  } catch { /* fall through */ }
  return { success: false, pending: true, approvalId: input._approvalId, message: 'Nothing happens until a person approves the card.' };
}

/**
 * The revoke existence check, before any card: a token this org does not have, or one already revoked, is refused so
 * nobody is asked to approve revoking nothing. Refuse-only: returns a refusal object or null (null = carry on to the
 * card). Null on a resume (_approvalId: revoke() re-checks after approval), with no deps wired, with no org, or for a
 * malformed id (the card refuses that itself).
 */
function revokePreCardRefusal(input = {}, ctx = {}) {
  const gi = canonicalRevoke(input);
  if (gi._approvalId || !_deps || !TOKEN_ID_RE.test(gi.token_id)) return null;
  const orgId = orgOf(ctx);
  if (!orgId) return null;
  const cur = _deps.tokens.get(orgId, gi.token_id);
  if (!cur) return { success: false, error: 'token_not_found', message: `No push token ${gi.token_id} in this org (see quox llama token list); nothing was filed.` };
  if (cur.state === 'revoked') return { success: false, error: 'already_revoked', message: `Push token ${gi.token_id} is already revoked; nothing was filed.` };
  return null;
}

const QLLAMA_TOKEN_TOOLS = {
  llama_token_create: {
    name: 'llama_token_create',
    externalEffect: true,
    gatedInExecute: true,
    description: "Ask for a qllama push token for one of the org's local inference hosts (an id from llama_hosts), so qllama on that machine can push its hardware and model telemetry (qllama --push <url>). ALWAYS files an approval card; nothing is created until a person approves. The token is never returned here: after approval the person who asked collects it once with `quox llama token claim <approval id>`. Tell them that.",
    input_schema: {
      type: 'object',
      properties: {
        host_id: { type: 'string', description: 'The host id from llama_hosts.' },
        label: { type: 'string', description: 'Optional: a short name for this token, e.g. mac-01 push.' },
      },
      required: ['host_id'],
    },
    execute: async (input = {}, ctx = {}) => {
      const tool = 'llama_token_create';
      if (input && input._approvalId && !input._resumeToken) return pollStored(tool, input, ctx);
      const orgId = orgOf(ctx);
      if (!orgId) return { success: false, error: 'org_context_required', message: 'llama_token_create needs an org context.' };
      const gi = canonicalCreate(input);
      if (!gi.host_id) return { success: false, error: 'host_id_required', message: 'Name the host (its id from llama_hosts).' };
      const run = async () => {
        const c = approvedFor(tool, gi, ctx);
        if (!c) return NEEDS_APPROVAL;
        const d = _deps;
        if (!d) return { success: false, error: 'qllama_tokens_unavailable' };
        let host = null;
        try { host = await d.hosts.getForOrg(gi.host_id, orgId); } catch { host = null; }
        if (!host) return { success: false, error: 'host_not_found', message: 'No local inference host with that id in this org.' };
        let requester = null;
        try { requester = typeof d.requesterOf === 'function' ? d.requesterOf(gi._approvalId) : null; } catch { requester = null; }
        const row = d.tokens.authorize({ orgId, hostId: gi.host_id, label: gi.label, approvalId: gi._approvalId, requestedBy: requester, approvedBy: c.approver || null });
        return {
          success: true, token_id: row.id, host_id: row.host_id, label: row.label, state: row.state, approval_id: gi._approvalId,
          claim_by: row.claim_by ? new Date(row.claim_by).toISOString() : null,
          next: `The person who asked collects the token once with: quox llama token claim ${gi._approvalId}`,
        };
      };
      try { return await gate()(tool, gi, run, ctx); } catch (e) { return { success: false, error: (e && e.message) || String(e) }; }
    },
  },

  llama_token_revoke: {
    name: 'llama_token_revoke',
    externalEffect: true,
    gatedInExecute: true,
    // executeTool (agentTools.js) runs this before the reference monitor, so the destructive-default card is never
    // filed for a token that is not there. It can only refuse, never release.
    preCardRefusal: async (input = {}, ctx = {}) => {
      const r = revokePreCardRefusal(input, ctx);
      return r ? hideAddresses(r) : null;
    },
    description: "Revoke a qllama push token (an id from `quox llama token list`, lpt_...). ALWAYS files an approval card; after approval that host's pushes with it are refused. Cannot be undone.",
    input_schema: {
      type: 'object',
      properties: { token_id: { type: 'string', description: 'The push token id, lpt_ followed by 16 hex characters.' } },
      required: ['token_id'],
    },
    execute: async (input = {}, ctx = {}) => {
      const tool = 'llama_token_revoke';
      if (input && input._approvalId && !input._resumeToken) return pollStored(tool, input, ctx);
      const orgId = orgOf(ctx);
      if (!orgId) return { success: false, error: 'org_context_required', message: 'llama_token_revoke needs an org context.' };
      const gi = canonicalRevoke(input);
      if (!gi.token_id) return { success: false, error: 'token_id_required', message: 'Name the push token (its id from quox llama token list).' };
      // The id's shape is checked by the card (describeTokenProposal refuses a malformed one before anything is
      // filed) and again here after approval; the gate is always reached first.
      // Inside the gate (preCardRefusal): a token this org does not have, or one already revoked, is refused before
      // any card, so nobody is asked to approve revoking nothing. revoke() re-checks after approval. The same check is
      // the tool def's preCardRefusal, which executeTool runs before the reference monitor's destructive-default card.
      const preCardRefusal = () => revokePreCardRefusal(gi, ctx);
      const run = async () => {
        const c = approvedFor(tool, gi, ctx);
        if (!c) return NEEDS_APPROVAL;
        if (!TOKEN_ID_RE.test(gi.token_id)) return { success: false, error: 'invalid_token_id', message: 'token_id is lpt_ followed by 16 hex characters (quox llama token list).' };
        if (!_deps) return { success: false, error: 'qllama_tokens_unavailable' };
        const r = _deps.tokens.revoke(orgId, gi.token_id, c.approver || null);
        if (!r.ok) return { success: false, error: r.error };
        return { success: true, token_id: gi.token_id, host_id: r.token.host_id, revoked: true };
      };
      try { return await gate()(tool, gi, run, ctx, { preCardRefusal }); } catch (e) { return { success: false, error: (e && e.message) || String(e) }; }
    },
  },
};

// A host's address never reaches chat: every result (held card, poll, refusal, executed) is scrubbed at the tool
// boundary (lib/qllamaReadTools.js hideAddresses). The token store and the routes are unchanged.
for (const t of Object.values(QLLAMA_TOKEN_TOOLS)) {
  const raw = t.execute;
  t.execute = async (input = {}, ctx = {}) => hideAddresses(await raw(input, ctx));
}

module.exports = { QLLAMA_TOKEN_TOOLS, describeTokenProposal, setQllamaTokenDeps, _setGateForTest };
