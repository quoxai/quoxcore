'use strict';
/**
 * WAZ-1: governed install of the Wazuh indexer credential on the wazuh fleet host
 * (/etc/quox/wazuh-indexer.curlrc, root:root 0600), from the org's vault entry.
 *
 * Shape: validate and resolve the host (BEFORE any approval is filed) -> withApprovalGate -> on the approved
 * resume only: re-read the vault credential just in time, build the curl config server-side, and deliver it on
 * Bastion exec STDIN (callBastion opts.stdin, bound into the approval grant by sha256). The secret is therefore
 * never in argv, a command string, the approval input/card, a log line, Bastion's audit trail, an AEE payload or
 * a result. Remote stdout of the install is discarded (>/dev/null) and never echoed; the verify step returns only
 * an HTTP status code. Held by the ONE shared gate: wazuh_indexer_credential_install is in AGENT_ALWAYS_PROPOSE_TOOLS.
 */
const crypto = require('node:crypto');
const { CURLRC_PATH, resolveWazuhFleetHost, hostTransportPermitted, HOST_TRANSPORT_NOT_PERMITTED, HOST_TRANSPORT_REFUSAL_DETAIL } = require('./wazuhIndexerExec.js');

const TOOL = 'wazuh_indexer_credential_install';
const INTENT = 'quox.wazuh.indexer.credential.install';

const INSTALL_COMMAND = `umask 077; sudo -n install -d -m 0755 /etc/quox && sudo -n tee ${CURLRC_PATH} >/dev/null && sudo -n chmod 0600 ${CURLRC_PATH} && sudo -n chown root:root ${CURLRC_PATH}`;
const VERIFY_COMMAND = `sudo -n curl -sk --config ${CURLRC_PATH} -o /dev/null -w '%{http_code}' https://127.0.0.1:9200/`;

const failure = (code, message, extra = {}) => ({ success: false, error_code: code, error: message, ...extra });

/** curl --config content for basic auth. Values that could add config lines or split user:password are refused. */
function buildCurlrc(user, password) {
  const u = String(user == null ? '' : user);
  const p = String(password == null ? '' : password);
  if (!u || !p) throw Object.assign(new Error('indexer user and password are both required'), { code: 'wazuh_indexer_credential_missing' });
  if (/[\x00-\x1f\x7f]/.test(u + p)) throw Object.assign(new Error('indexer credential contains control characters'), { code: 'invalid_input' });
  if (u.includes(':')) throw Object.assign(new Error('indexer user name must not contain a colon'), { code: 'invalid_input' });
  const esc = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `user = "${esc(u)}:${esc(p)}"\n`;
}

function sha256Hex(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }

function defaults(deps) {
  const lazy = {
    resolveCredentialForAgent: () => require('./agentTools.js').resolveCredentialForAgent,
    resolveHost: () => (h) => require('./agentTools.js').resolveHostId(h),
    callBastion: () => require('./bastionSshExecutor.js')._internal.callBastion,
    mintGrantForCtx: () => require('./bastionSshExecutor.js')._internal.mintGrantForCtx,
    withApprovalGate: () => require('./approvalGate.js').withApprovalGate,
    listFleetAgents: () => async () => {
      const r = await fetch(`http://127.0.0.1:${process.env.PORT || 9848}/api/v1/agents`, {
        headers: process.env.INTERNAL_SERVICE_KEY ? { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY } : {},
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) throw new Error(`fleet list returned ${r.status}`);
      return (await r.json()).agents || [];
    },
  };
  const out = { ...deps };
  for (const k of Object.keys(lazy)) if (typeof out[k] !== 'function') out[k] = lazy[k]();
  return out;
}

async function readConnection(orgId, d) {
  const resolved = await d.resolveCredentialForAgent(orgId, 'argus', 'wazuh');
  return require('./wazuhCredentials.js').resolveWazuhIndexerConnection(resolved, await require('./wazuhEnvScope.js').wazuhEnvForOrg(orgId, d));
}

function connectionProblem(err) {
  if (err && err.leaseBlocked) return failure('lease_required', 'A credential lease is required before the Wazuh credential can be read.');
  return failure('wazuh_credential_unavailable', 'The Wazuh credential could not be read from the vault.');
}

async function resolveHostId(conn, wanted, d) {
  const want = String(wanted || conn.host || '').trim();
  let agents;
  try { agents = await d.listFleetAgents(); } catch (err) { return { error: failure('wazuh_fleet_unavailable', `The fleet host list could not be read: ${err.message}`) }; }
  if (!Array.isArray(agents) || agents.length === 0) return { error: failure('wazuh_fleet_not_loaded', 'The fleet host list came back empty (still loading, or no hosts registered). Retry in a minute.') };
  let id = resolveWazuhFleetHost(want, agents);
  if (!id && want) {
    let via = null;
    try { via = await d.resolveHost(want); } catch { via = null; }
    if (via && via !== want) id = resolveWazuhFleetHost(via, agents);
  }
  if (!id) return { error: failure('wazuh_host_not_in_fleet', `The Wazuh host ${want || '(unset)'} is not a registered fleet host, so it cannot be reached through Bastion.`) };
  return { id };
}

function classifyBastionFailure(r) {
  const e = String((r && (r.error || r.stderr)) || '');
  if (/sudo/i.test(e) && /password is required|not allowed|not in the sudoers|a terminal is required/i.test(e)) {
    return failure('wazuh_sudo_refused', 'The Bastion exec user on the Wazuh host cannot run sudo -n, so the credential file could not be installed. The owner grants that user a narrow NOPASSWD rule for this install.');
  }
  return failure('wazuh_install_failed', `The install command failed on the Wazuh host${r && Number.isFinite(r.exit_code) ? ` (exit ${r.exit_code})` : ''}. No credential details are shown here.`);
}

/**
 * @param {{host?: string, _approvalId?: string, _resumeToken?: string}} args
 * @param {object} ctx  { orgId, requestedBy, hitlApprovedItemId (on the approved resume), emitEnvelope? }
 * @param {object} [deps] injectable for tests
 */
async function installIndexerCredential(args, ctx, deps = {}) {
  if (!ctx || !ctx.orgId) return failure('org_required', 'No organisation on this request');
  const d = defaults(deps);
  const a = args || {};

  let conn;
  try { conn = await readConnection(ctx.orgId, d); } catch (err) { return connectionProblem(err); }
  if (!conn.password) return failure('wazuh_indexer_credential_missing', 'indexer_password is not set in the Wazuh vault entry, so there is nothing to install. Add the indexer user and password to the Wazuh credential first.');
  try { buildCurlrc(conn.user, conn.password); } catch (err) { return failure(err.code || 'invalid_input', err.message); }

  if (!(await hostTransportPermitted(ctx.orgId, d))) return failure(HOST_TRANSPORT_NOT_PERMITTED, HOST_TRANSPORT_REFUSAL_DETAIL);
  const h = await resolveHostId(conn, a.host, d);
  if (h.error) return h.error;
  const hostId = h.id;

  const gateInput = { host: hostId };
  if (a._approvalId) {
    gateInput._approvalId = a._approvalId;
    if (a._resumeToken) gateInput._resumeToken = a._resumeToken;
  }
  const gateCtx = { ...ctx, agentId: ctx.agentId || 'argus' };

  const result = await d.withApprovalGate(TOOL, gateInput, async () => {
    // Just-in-time: the secret is read here, after the human approved, and lives only in this closure.
    let live;
    try { live = await readConnection(ctx.orgId, d); } catch (err) { return connectionProblem(err); }
    let curlrc;
    try { curlrc = buildCurlrc(live.user, live.password); } catch (err) { return failure(err.code || 'invalid_input', err.message); }

    let grant = null;
    try {
      grant = await d.mintGrantForCtx(gateCtx, { action: 'exec', command: INSTALL_COMMAND, stdinSha256: sha256Hex(curlrc), targets: [hostId] });
    } catch (err) {
      if (err && err.code === 'grant_mint_failed') return failure('grant_mint_failed', 'The approval could not be turned into a Bastion grant. Re-approve and retry.');
      throw err;
    }

    const put = await d.callBastion(hostId, INSTALL_COMMAND, grant || undefined, 30000, { stdin: curlrc });
    curlrc = null;
    if (put && put.error_code === 'bastion_stdin_unsupported') return failure('bastion_stdin_unsupported', 'Bastion on this install does not support secure secret delivery yet; update Bastion.');
    if (!put || put.success === false) return classifyBastionFailure(put);

    let httpCode = 'unknown';
    const chk = await d.callBastion(hostId, VERIFY_COMMAND);
    if (chk && chk.success !== false) {
      const out = String(chk.stdout || chk.output || '').trim();
      if (/^\d{3}$/.test(out)) httpCode = out;
    }
    const verified = httpCode === '200';
    const emit = d.emitEnvelope || (ctx.emitEnvelope ? (e) => ctx.emitEnvelope(e) : null);
    if (emit) {
      try {
        emit({ type: 'event', intent: INTENT, payload: { org_id: ctx.orgId, host: hostId, path: CURLRC_PATH, http_code: httpCode, verified, approval_id: a._approvalId || null, requested_by: ctx.requestedBy || null } });
      } catch { /* evidence only */ }
    }
    return {
      success: true, installed: true, host: hostId, path: CURLRC_PATH, http_code: httpCode, verified,
      message: verified ? `Installed ${CURLRC_PATH} on ${hostId}; the indexer accepted it (HTTP 200).` : `Installed ${CURLRC_PATH} on ${hostId}, but the indexer answered HTTP ${httpCode}. Check the indexer user and password in the Wazuh vault entry.`,
    };
  }, gateCtx);
  return result;
}

// The agent tool definition (merged into TOOL_DEFS by agentTools.js). Held by the shared approval gate.
const WAZUH_WRITE_TOOLS = { wazuh_indexer_credential_install: {
  name: 'wazuh_indexer_credential_install',
  description: "Install the Wazuh indexer login on the Wazuh host (a root-only file the host-side indexer reads use), taken from the Wazuh credential in the vault. Use it when an alerts or vulnerabilities read says wazuh_indexer_credential_missing and the indexer is only reachable from the Wazuh host. It files an approval first and returns pending; after a human approves it installs the file and checks the indexer accepts it. The password is never shown.",
  input_schema: {
    type: 'object',
    properties: { host: { type: 'string', description: 'Optional: the Wazuh fleet host id. Defaults to the host in the Wazuh credential.' } },
    required: []
  },
  execute: async (input, ctx = {}) => installIndexerCredential(input || {}, ctx)
} };

// VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: the approval card's grant_scope. The command is a constant and
// the host is the one the card names. stdin is NOT bound (stdin_unbound): the secret it carries is
// read or created only AFTER the human approves (just-in-time, never on the card), so its hash cannot
// be known when the card is filed. Command + host are still bound, and the mint is single use.
require('./grantScope.js').registerGrantScopeProvider(TOOL, (input) => {
  const e = require('./grantScope.js').execEntry(INSTALL_COMMAND, [input.host], { stdin_unbound: true });
  return e ? [e] : null;
});

module.exports = { WAZUH_WRITE_TOOLS, TOOL, INTENT, INSTALL_COMMAND, VERIFY_COMMAND, buildCurlrc, installIndexerCredential };
