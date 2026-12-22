'use strict';
/**
 * WAZ P4: ARGUS's three approval-gated Wazuh writes as agent tools: wazuh_deploy_agent, wazuh_agent_remove,
 * wazuh_active_response. Same boundary as lib/uptimeKuma/kumaGated.js, through the ONE shared gate (approvalGate.
 * withApprovalGate; the three names are in AGENT_ALWAYS_PROPOSE_TOOLS, so the gate holds unconditionally):
 *   validate + build the input (BEFORE any approval is filed; a Wazuh that is not configured refuses here too)
 *   -> resolve names for the card -> withApprovalGate(tool, input, effect, ctx)
 *   -> on the approved resume only: the effect, which is lib/wazuhWrites.js, the same functions the gated routes
 *      and the HITL decide callback in server.js call -> AEE envelope after the effect.
 * No parallel enforcement path: nothing in this file decides approval, and no effect runs without the gate's say.
 * Intents match the routes' (quox.wazuh.agents.deploy.*, quox.wazuh.agents.remove.*, quox.wazuh.active-response.*).
 */

const writes = require('./wazuhWrites.js');
const wisdom = require('./wazuhWisdom.js');

const failure = (code, message, extra = {}) => ({ success: false, error: code, message, ...extra });

const OPS = {
  deploy: { tool: 'wazuh_deploy_agent', base: 'quox.wazuh.agents.deploy', requested: 'quox.wazuh.agents.deploy.requested', ok: 'quox.wazuh.agents.deploy.success', bad: 'quox.wazuh.agents.deploy.failed' },
  remove: { tool: 'wazuh_agent_remove', base: 'quox.wazuh.agents.remove', requested: 'quox.wazuh.agents.remove.requested', ok: 'quox.wazuh.agents.remove.success', bad: 'quox.wazuh.agents.remove.failed' },
  active_response: { tool: 'wazuh_active_response', base: 'quox.wazuh.active-response', requested: 'quox.wazuh.active-response.trigger', ok: 'quox.wazuh.active-response.success', bad: 'quox.wazuh.active-response.failed' },
};

const emit = (ctx, type, intent, payload) => {
  try { ctx.emitEnvelope?.({ type, intent, payload }); } catch { /* evidence only; never fails the action */ }
};

const NO_MANAGER_ADDRESS = 'This organisation has no Wazuh manager address to enroll the agent with. An org admin connects it with `quox wazuh connect --url https://<manager>:55000`; the URL names the manager.';

/** The manager a new agent enrolls with: the owner org's WAZUH_HOST, else the host of the org's vault Wazuh credential
 *  (the one every read uses), so an org connected only through the vault can still enroll agents. '' when neither. */
async function deployManagerHost(orgId, deps) {
  const fromEnv = await require('./wazuhEnvScope.js').wazuhServerForOrg(orgId, '', deps);
  if (fromEnv) return fromEnv;
  const { resolveWazuhConnection } = require('./wazuhCredentials.js');
  const resolveCred = deps.resolveCredentialForAgent || require('./agentTools.js').resolveCredentialForAgent;
  const resolved = await resolveCred(orgId, 'argus', 'wazuh', { throwOnUnavailable: true });
  try { return resolveWazuhConnection(resolved, {}).host || ''; } catch { return ''; }
}

/** Refuse upfront when the org has no usable Wazuh connection (quox#1004): never file a card for an action that can only fail. */
async function ensureConfigured(orgId, deps) {
  const { checkWazuhConfigured } = require('./wazuhConfiguredGuard.js');
  const { resolveWazuhConnection } = require('./wazuhCredentials.js');
  const resolveCred = deps.resolveCredentialForAgent || require('./agentTools.js').resolveCredentialForAgent;
  // WAZ-11: a vault that did not answer throws credential_store_unavailable here, never reads as "no credential".
  const resolveCredentialForAgent = (o, a, t) => resolveCred(o, a, t, { throwOnUnavailable: true });
  const env = await require('./wazuhEnvScope.js').wazuhEnvForOrg(orgId, deps);
  const r = await checkWazuhConfigured(orgId, { resolveCredentialForAgent, resolveWazuhConnection: (resolved) => resolveWazuhConnection(resolved, env) });
  if (r.ok) return null;
  if (r.code === 'credential_store_unavailable') {
    const { credentialStoreUnavailableBody } = require('./wazuhReads.js');
    const b = credentialStoreUnavailableBody();
    return failure(b.code, `${b.message} No approval was filed.`);
  }
  return failure('wazuh_not_configured', r.error);
}

/** Names for the approval card, from the manager. A failed lookup yields {} and the card says so. */
async function lookupAgentNames(orgId, ids, deps) {
  try {
    const reads = deps.reads || require('./wazuhReads.js');
    const r = await reads.listAgents(orgId, { agents_list: ids.join(','), limit: String(Math.min(ids.length || 1, 100)) }, deps.readDeps || {});
    const items = r.body?.data?.data?.affected_items;
    if (r.status >= 400 || !Array.isArray(items)) return {};
    return Object.fromEntries(items.filter((a) => a && a.id).map((a) => [String(a.id), String(a.name || '')]));
  } catch { return {}; }
}

const AGENT_ID_RE = /^[a-zA-Z0-9]{1,8}$/;

async function buildInput(op, args, ctx, deps) {
  const a = args || {};
  if (op === 'deploy') {
    const hostname = typeof a.hostname === 'string' ? a.hostname.trim() : '';
    const hostIp = typeof (a.host_ip ?? a.hostIp) === 'string' ? String(a.host_ip ?? a.hostIp).trim() : '';
    // The stored (approved) input uses the camelCase keys, the model uses snake_case: accept both so the resume rebuilds the same input.
    const sshUser = (a.ssh_user ?? a.sshUser) ? String(a.ssh_user ?? a.sshUser).trim() : 'control';
    const sshPort = String(a.ssh_port ?? a.sshPort ?? 22);
    const cfg = await ensureConfigured(ctx.orgId, deps);
    if (cfg) return { error: cfg };
    const wazuhServer = await deployManagerHost(ctx.orgId, deps);
    const bastionHost = writes.resolveBastionHost();
    try {
      writes.validateWazuhInput(hostname, 'hostname', 'hostname');
      writes.validateWazuhInput(hostIp, 'ip', 'host_ip');
      if (!wazuhServer) throw new Error(NO_MANAGER_ADDRESS);
      writes.validateWazuhInput(wazuhServer, 'ip', 'wazuhServer');
      if (bastionHost) writes.validateWazuhInput(bastionHost, 'ip', 'bastionHost');
      writes.validateWazuhInput(sshUser, 'sshUser', 'ssh_user');
      writes.validateWazuhInput(sshPort, 'port', 'ssh_port');
    } catch (err) { return { error: failure('invalid_input', err.message) }; }
    return { input: { hostname, hostIp, sshUser, sshPort, wazuhServer, bastionHost } };
  }
  if (op === 'remove') {
    const agentId = String(a.agent_id ?? a.agentId ?? '').trim();
    if (!AGENT_ID_RE.test(agentId)) return { error: failure('invalid_input', 'agent_id must be 1-8 letters or digits') };
    if (/^0+$/.test(agentId)) return { error: failure('invalid_input', 'agent 000 is the Wazuh manager itself and cannot be removed') };
    const cfg = await ensureConfigured(ctx.orgId, deps);
    if (cfg) return { error: cfg };
    return { input: { agentId } };
  }
  // active_response
  const command = String(a.command || '');
  if (!writes.ACTIVE_RESPONSE_ALLOWLIST.includes(command)) return { error: failure('invalid_input', `command must be one of: ${writes.ACTIVE_RESPONSE_ALLOWLIST.join(', ')}`) };
  const rawIds = Array.isArray(a.agent_ids) ? a.agent_ids : (Array.isArray(a.agentList) ? a.agentList : []);
  const agentList = rawIds.map((x) => String(x).trim());
  if (agentList.length === 0 || agentList.length > 50 || !agentList.every((x) => AGENT_ID_RE.test(x))) return { error: failure('invalid_input', 'agent_ids must be 1-50 agent ids, each 1-8 letters or digits') };
  if (agentList.includes('000')) return { error: failure('invalid_input', 'agent 000 is the Wazuh manager itself') };
  const reason = typeof a.reason === 'string' ? a.reason.trim() : '';
  if (reason.length < 10) return { error: failure('invalid_input', 'reason must be at least 10 characters') };
  const argv = a.args == null ? [] : a.args;
  if (!Array.isArray(argv) || argv.length > 10 || !argv.every((x) => typeof x === 'string' && x.length <= 200)) return { error: failure('invalid_input', 'args must be up to 10 short strings') };
  const cfg = await ensureConfigured(ctx.orgId, deps);
  if (cfg) return { error: cfg };
  return { input: { command, agentList, args: argv, reason: reason.slice(0, 300) } };
}

/** Upstream answer to a plain tool failure: status and the manager's own title, never the raw body. */
function upstreamFailure(r) {
  const up = r && r.data && typeof r.data === 'object' ? r.data : {};
  const why = r && r.error ? String(r.error) : String(up.detail || up.title || 'no detail').slice(0, 200);
  return failure('wazuh_upstream_error', `Wazuh answered ${r && r.status ? r.status : 'with no response'}: ${why}`);
}

/**
 * @param {'deploy'|'remove'|'active_response'} op
 * @param {object} args tool input (may carry _approvalId/_resumeToken on the approved resume)
 * @param {object} ctx  { orgId, agentId?, requestedBy?, emitEnvelope? }
 * @param {object} [deps] DI for tests: withApprovalGate, reads, resolveCredentialForAgent, execute { deploy, remove, activeResponse }
 */
async function wazuhWrite(op, args, ctx, deps = {}) {
  const def = OPS[op];
  if (!def) return failure('invalid_input', `unknown write op ${op}`);
  if (!ctx || !ctx.orgId) return failure('org_required', 'No organisation on this request');
  const built = await buildInput(op, args, ctx, deps);
  if (built.error) return built.error;
  // The gate binds the input in the shape the approval row stores. wazuh_agent_remove is a removal verb, so the
  // reference monitor's destructive default (quox#1290) may file its card first, storing the caller's {agent_id};
  // the resume must fingerprint that same shape or a human-approved removal is refused (live 2026-11-02).
  const gateInput = op === 'remove' ? { agent_id: built.input.agentId } : { ...built.input };
  const gateCtx = { ...ctx, agentId: ctx.agentId || 'argus' };
  const resumed = !!(args && args._approvalId);
  if (resumed) {
    gateInput._approvalId = args._approvalId;
    if (args._resumeToken) gateInput._resumeToken = args._resumeToken;
  } else {
    // Card context only: trusted, set by this module from the manager, never from tool input.
    const ids = op === 'remove' ? [built.input.agentId] : (op === 'active_response' ? built.input.agentList : []);
    gateCtx._wazuh = ids.length ? { agentNames: await lookupAgentNames(ctx.orgId, ids, deps) } : {};
    // WAZ-10: QuoxMind advisory for this action on this target (one plain line on the card). Fail-soft: a failed
    // lookup is counted and logged by wazuhWisdom, and the card is filed without the line.
    try {
      const line = await (deps.advisory || wisdom.advisoryFor)(ctx.orgId, op, built.input, gateCtx._wazuh);
      if (typeof line === 'string' && line) gateCtx._wazuh.advisory = line;
    } catch (err) { wisdom._noteFailure('advisory lookup', err); }
    emit(gateCtx, 'task', def.requested, { org_id: ctx.orgId, ...summaryOf(op, built.input), requested_by: ctx.requestedBy || null, via: 'agent_tool' });
  }
  const gate = deps.withApprovalGate || require('./approvalGate.js').withApprovalGate;
  const x = deps.execute || {};
  return gate(def.tool, gateInput, async () => {
    const { _approvalId } = gateInput;
    const effect = { ...built.input };
    const eCtx = { ...gateCtx, approvalId: _approvalId || null };
    let out;
    let failedAgents;
    try {
      if (op === 'deploy') {
        const r = await (x.deploy || writes.executeDeployAgent)(effect, { orgId: ctx.orgId });
        out = r && r.success ? { success: true, op, message: r.message, hostname: effect.hostname, hostIp: effect.hostIp } : failure('wazuh_deploy_failed', String((r && r.message) || 'deploy failed').slice(0, 300));
      } else if (op === 'remove') {
        const r = await (x.remove || writes.executeAgentRemove)(ctx.orgId, effect);
        out = r && r.success ? { success: true, op, agentId: effect.agentId } : upstreamFailure(r);
      } else {
        const r = await (x.activeResponse || writes.executeActiveResponse)(ctx.orgId, effect);
        if (r && Array.isArray(r.failed_agents)) failedAgents = r.failed_agents;
        out = r && r.success ? { success: true, op, command: effect.command, agents: effect.agentList, sent_to: r.sent_to || effect.agentList, note: 'Wazuh delivered the command to the agents; the host-side effect is not verified by this call.' } : upstreamFailure(r);
      }
    } catch (err) {
      out = failure('wazuh_unreachable', String(err && err.message || err).slice(0, 300));
    }
    emit(eCtx, out.success ? 'event' : 'error', out.success ? def.ok : def.bad, {
      org_id: ctx.orgId, ...summaryOf(op, effect), success: !!out.success, error: out.success ? undefined : out.error,
      approval_id: eCtx.approvalId, agent_id: eCtx.agentId, requested_by: ctx.requestedBy || null,
    });
    // WAZ-10: the same result teaches QuoxMind (codes only; Wazuh's own per-agent failure verdict when it gave one).
    wisdom.observe(out.success ? def.ok : def.bad, { orgId: ctx.orgId }, { ...summaryOf(op, effect), error: out.success ? undefined : out.error, failed_agents: failedAgents });
    return out;
  }, gateCtx);
}

/** Evidence payload: what was asked, never a credential (none exists in these inputs). */
function summaryOf(op, i) {
  if (op === 'deploy') return { hostname: i.hostname, hostIp: i.hostIp, sshUser: i.sshUser, sshPort: i.sshPort };
  if (op === 'remove') return { agent_id: i.agentId };
  return { command: i.command, agent_ids: i.agentList, agent_count: (i.agentList || []).length, reason: i.reason };
}

const APPROVAL_FIELDS = { _approvalId: { type: 'string', description: 'Approval ID for re-invocation after approval' } };
const GATED_NOTE = 'MUTATING. ALWAYS requires human approval before it executes: calling this tool files a proposal, it never applies the change directly. Tell the user it is awaiting approval and never imply the change is live until it has been executed.';

function gatedTool(op, name, description, properties, required) {
  return {
    name,
    // QUOXTRUST C2/WP2: reaches outside the box, durable intent gated at the choke.
    externalEffect: true,
    // The approval gate runs INSIDE execute: the dispatch stamp lands at the real effect boundary.
    gatedInExecute: true,
    description: `${description} ${GATED_NOTE}`,
    input_schema: { type: 'object', properties: { ...properties, ...APPROVAL_FIELDS }, required },
    execute: async (input, ctx = {}) => wazuhWrite(op, input || {}, ctx),
  };
}

const WAZUH_GATED_TOOLS = {
  wazuh_deploy_agent: gatedTool('deploy', 'wazuh_deploy_agent',
    'Install the Wazuh security agent on a host over SSH and enrol it with the Wazuh manager.',
    {
      hostname: { type: 'string', description: 'Host name (letters, digits, dot, dash, underscore)' },
      host_ip: { type: 'string', description: 'IPv4 address of the host to install on' },
      ssh_user: { type: 'string', description: 'SSH user with passwordless sudo (default control)' },
      ssh_port: { type: 'number', description: 'SSH port (default 22)' },
    }, ['hostname', 'host_ip']),
  wazuh_agent_remove: gatedTool('remove', 'wazuh_agent_remove',
    'Remove a Wazuh agent from the manager. The host stops being monitored and has to be enrolled again to return. Irreversible.',
    { agent_id: { type: 'string', description: 'Wazuh agent id (1-8 letters or digits). Find it with wazuh_agents.' } }, ['agent_id']),
  wazuh_active_response: gatedTool('active_response',
    'wazuh_active_response',
    'Trigger a Wazuh active response on agents: firewall-block (block an IP), host-isolate (cut a host off the network) or restart-wazuh-agent.',
    {
      command: { type: 'string', enum: writes.ACTIVE_RESPONSE_ALLOWLIST, description: 'The active response to run' },
      agent_ids: { type: 'array', items: { type: 'string' }, description: 'Wazuh agent ids to run it on' },
      args: { type: 'array', items: { type: 'string' }, description: 'Command arguments (for firewall-block, the IP to block first)' },
      reason: { type: 'string', description: 'Why, at least 10 characters. Shown to the approver.' },
    }, ['command', 'agent_ids', 'reason']),
};

module.exports = { WAZUH_GATED_TOOLS, wazuhWrite, OPS, _ensureConfigured: ensureConfigured, _deployManagerHost: deployManagerHost };
