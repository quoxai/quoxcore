'use strict';
/**
 * Wazuh write effects, shared by the gated collector routes (deploy-agent, active-response,
 * DELETE agents/:id and the HITL decide callback in server.js) and the gated agent tools
 * (lib/wazuhGated.js). One implementation, two callers: the route bodies used to carry this inline.
 *
 * Nothing here decides approval. Callers gate first (route: HITL inbox card; tool: withApprovalGate),
 * then call these on the approved path only.
 */
const https = require('https');

let _logDeploy = () => {};
/** server.js wires its deploy_log writer in here (it owns the wazuh.db handle). */
function setDeployLogger(fn) { if (typeof fn === 'function') _logDeploy = fn; }

// FND_01M7NWZ6NF3Z2J7P28YGAQS92P: every hop of the wazuh SSH paths verifies against the operator org's pinned host
// keys. server.js wires the lookup (shellSshPolicy.createOperatorPinnedKeyLookup); unwired = no key = refuse.
let _pinnedKeyFor = null;
function setPinnedKeyLookup(fn) { if (typeof fn === 'function') _pinnedKeyFor = fn; }

/** POSIX single-quote one string for the remote login shell. */
function shQuote(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

/**
 * Run one remote command over ONE local ssh: the target, optionally via the bastion as a ProxyJump, BOTH hop keys
 * verified locally against the pinned known_hosts (strict checking, no trust on first use). execFile
 * with an args array, no local shell; remoteCommand is passed as a single argument. Never throws: resolves
 * { err, stdout, stderr } like the exec callback did. A missing pinned key resolves err and runs nothing.
 *   target / jump: { ip, port, user }
 */
async function runPinnedOperatorSsh({ target, jump, remoteCommand, timeoutMs, connectTimeoutSec = 10 }, deps = {}) {
  const pinnedKeyFor = deps.pinnedKeyFor || _pinnedKeyFor;
  const execFile = deps.execFile || require('child_process').execFile;
  let args;
  try {
    if (typeof pinnedKeyFor !== 'function') throw new Error('No pinned host key lookup is available, so the collector will not connect (no trust on first use).');
    const tKey = await pinnedKeyFor({ ip: target.ip });
    const jKey = jump ? await pinnedKeyFor({ ip: jump.ip }) : null;
    const { buildPinnedOperatorSshArgs } = require('./shellSshPolicy.cjs');
    args = buildPinnedOperatorSshArgs({
      target: { ...target, hostKey: tKey },
      jump: jump ? { ...jump, hostKey: jKey } : undefined,
      connectTimeoutSec,
      dir: deps.pinDir,
    });
  } catch (err) {
    return { err: err instanceof Error ? err : new Error(String(err)), stdout: '', stderr: '' };
  }
  args.push(remoteCommand);
  return new Promise((resolve) => {
    execFile('ssh', args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ err: err || null, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

// Input validation for shell-interpolated values (prevents command injection)
const WAZUH_VALIDATORS = {
  hostname: /^[a-zA-Z0-9._-]{1,253}$/,
  ip: /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/,
  sshUser: /^[a-z_][a-z0-9_-]{0,31}$/,
  port: /^\d{1,5}$/,
};

function validateWazuhInput(value, type, fieldName) {
  if (!value || typeof value !== 'string') {
    throw new Error(`${fieldName} is required`);
  }
  if (!WAZUH_VALIDATORS[type]) {
    throw new Error(`Unknown validation type: ${type}`);
  }
  if (!WAZUH_VALIDATORS[type].test(value)) {
    throw new Error(`Invalid ${fieldName}: contains disallowed characters`);
  }
  return value;
}

/**
 * Resolve the SSH bastion host for two-hop deploys.
 * Prefers BASTION_HOST env var; falls back to extracting hostname from BASTION_URL
 * (which is set in compose for the QuoxBastion API). Returns '' if neither is set —
 * caller treats that as "no bastion, do a one-hop direct SSH".
 */
function resolveBastionHost() {
  if (process.env.BASTION_HOST) return process.env.BASTION_HOST;
  const url = process.env.BASTION_URL || '';
  const m = url.match(/^https?:\/\/([^:/]+)/);
  return m ? m[1] : '';
}


/**
 * Build the bash install/enroll script for a Wazuh agent host.
 *
 * The script is idempotent across three states:
 *   - clean host           → install package + enroll + start
 *   - installed unenrolled → enroll only + restart  (this was the silent-bug state)
 *   - installed enrolled   → no-op
 *
 * Output markers (caller parses stdout):
 *   ALREADY_INSTALLED  — package present AND client.keys exists, nothing changed
 *   NEWLY_ENROLLED     — package was already present, client.keys was missing, agent-auth ran
 *   INSTALL_SUCCESS    — fresh install + enroll completed
 *   AGENT_AUTH_FAILED  — agent-auth could not reach manager:1515 (caller treats as error)
 */
function buildWazuhInstallScript(wazuhServer) {
  return [
    'set -e',
    // Capture initial state
    'INSTALLED=$(dpkg -l wazuh-agent 2>/dev/null | grep -q ^ii && echo yes || echo no)',
    'NEEDED_ENROLL=$(test -s /var/ossec/etc/client.keys 2>/dev/null && echo no || echo yes)',
    // Install package if missing
    'if [ "$INSTALLED" = "no" ]; then ' +
      'curl -s https://packages.wazuh.com/key/GPG-KEY-WAZUH | gpg --no-default-keyring --keyring gnupg-ring:/usr/share/keyrings/wazuh.gpg --import 2>/dev/null && ' +
      'chmod 644 /usr/share/keyrings/wazuh.gpg && ' +
      'echo "deb [signed-by=/usr/share/keyrings/wazuh.gpg] https://packages.wazuh.com/4.x/apt/ stable main" > /etc/apt/sources.list.d/wazuh.list && ' +
      'apt-get update -qq && ' +
      `WAZUH_MANAGER=${wazuhServer} apt-get install -y wazuh-agent && ` +
      'systemctl daemon-reload && ' +
      'systemctl enable wazuh-agent; ' +
    'fi',
    // Enroll if missing client.keys (agent-auth connects to manager:1515)
    'if [ "$NEEDED_ENROLL" = "yes" ]; then ' +
      `/var/ossec/bin/agent-auth -m ${wazuhServer} 2>&1 || (echo AGENT_AUTH_FAILED && exit 2); ` +
    'fi',
    // Restart to pick up keys + config (no-op if already running, harmless if no change)
    'systemctl restart wazuh-agent',
    // Outcome marker — single keyword the caller can match on
    'if [ "$INSTALLED" = "yes" ] && [ "$NEEDED_ENROLL" = "no" ]; then echo ALREADY_INSTALLED; ' +
    'elif [ "$INSTALLED" = "yes" ] && [ "$NEEDED_ENROLL" = "yes" ]; then echo NEWLY_ENROLLED; ' +
    'else echo INSTALL_SUCCESS; fi',
  ].join(' && ');
}

/** Execute a single agent deploy via SSH (extracted from deploy-agent route for reuse). deps: DI for tests. */
async function executeDeployAgent({ hostname, hostIp, wazuhServer, bastionHost, sshUser, sshPort }, { orgId } = {}, deps = {}) {
  const portStr = String(sshPort || 22);
  // Validate shell-interpolated inputs. wazuhServer is required (the agent must
  // know which manager to enroll with). bastionHost is optional — empty means
  // direct SSH from the collector to the agent host (one-hop instead of two).
  validateWazuhInput(hostname, 'hostname', 'hostname');
  validateWazuhInput(hostIp, 'ip', 'hostIp');
  if (!wazuhServer) {
    throw new Error('This organisation has no Wazuh manager address to enroll the agent with. An org admin connects it with `quox wazuh connect --url https://<manager>:55000`; the URL names the manager.');
  }
  validateWazuhInput(wazuhServer, 'ip', 'wazuhServer');
  if (bastionHost) validateWazuhInput(bastionHost, 'ip', 'bastionHost');
  validateWazuhInput(sshUser || 'control', 'sshUser', 'sshUser');
  validateWazuhInput(portStr, 'port', 'sshPort');

  const installScript = buildWazuhInstallScript(wazuhServer);

  const resolvedUser = sshUser || 'control';
  const isRoot = resolvedUser === 'root';
  // One remote argument for the target's login shell; the script runs under bash -c exactly as written.
  const runAs = `${isRoot ? '' : 'sudo -n '}bash -c ${shQuote(installScript)}`;

  console.log(`[Wazuh Deploy] Starting agent deploy to ${hostname} (${resolvedUser}@${hostIp}:${portStr})`);

  // Two-hop: collector -> bastion (ubuntu) -> host (resolvedUser) as ONE local ssh with ProxyJump, both hop keys
  // pinned locally. One-hop (no bastion configured): collector -> host, pinned the same way.
  const { err, stdout } = await runPinnedOperatorSsh({
    target: { ip: hostIp, port: Number(portStr), user: resolvedUser },
    jump: bastionHost ? { ip: bastionHost, port: 22, user: 'ubuntu' } : undefined,
    remoteCommand: runAs,
    timeoutMs: 120000,
  }, deps);

  if (err) {
    let cleanMsg = err.message;
    if (cleanMsg.includes('a password is required') || cleanMsg.includes('sudo: a terminal')) {
      cleanMsg = `Sudo requires a password. Add NOPASSWD for the deploy user.`;
    } else if (cleanMsg.includes('Permission denied')) {
      cleanMsg = `SSH key not accepted for ${resolvedUser}@${hostIp}`;
    } else if (cleanMsg.includes('No route to host') || cleanMsg.includes('Connection timed out')) {
      cleanMsg = `Host unreachable (${hostIp})`;
    }
    _logDeploy(hostname, hostIp, resolvedUser, false, cleanMsg, orgId);
    throw new Error(cleanMsg);
  }
  // agent-auth could not reach manager:1515 — agent installed locally but never enrolled
  if (stdout.includes('AGENT_AUTH_FAILED')) {
    const cleanMsg = `Agent installed but enrollment failed. Check that ${wazuhServer}:1515 is reachable from ${hostIp} and the manager has auth daemon enabled.`;
    _logDeploy(hostname, hostIp, resolvedUser, false, cleanMsg, orgId);
    return { success: false, message: cleanMsg, hostname, hostIp };
  }
  const alreadyInstalled = stdout.includes('ALREADY_INSTALLED');
  const newlyEnrolled = stdout.includes('NEWLY_ENROLLED');
  const installSuccess = stdout.includes('INSTALL_SUCCESS');
  if (alreadyInstalled) {
    _logDeploy(hostname, hostIp, resolvedUser, true, 'Already installed and enrolled', orgId);
    return { success: true, message: 'Wazuh agent already installed and enrolled', hostname, hostIp };
  } else if (newlyEnrolled) {
    _logDeploy(hostname, hostIp, resolvedUser, true, 'Already installed; newly enrolled with manager', orgId);
    return { success: true, message: 'Wazuh agent was already installed; now enrolled with manager', hostname, hostIp };
  } else if (installSuccess) {
    _logDeploy(hostname, hostIp, resolvedUser, true, 'Installed and enrolled', orgId);
    return { success: true, message: 'Wazuh agent installed and enrolled', hostname, hostIp };
  } else {
    _logDeploy(hostname, hostIp, resolvedUser, false, 'Unexpected output', orgId);
    return { success: false, message: 'Unexpected output', hostname, hostIp, stdout: stdout.slice(0, 500) };
  }
}


const ACTIVE_RESPONSE_ALLOWLIST = ['firewall-block', 'host-isolate', 'restart-wazuh-agent'];

/** One manager API call with a bearer token. Resolves { success, data, status } and never throws. */
function managerRequest(method, path, token, host, port, bodyObj) {
  return new Promise((resolve) => {
    const payload = bodyObj === undefined ? null : JSON.stringify(bodyObj);
    const headers = { 'Authorization': `Bearer ${token}` };
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
    const req = https.request({ hostname: host, port, path, method, headers, rejectUnauthorized: false, timeout: 30000 }, (resp) => {
      let data = '';
      resp.on('data', (chunk) => { data += chunk; });
      resp.on('end', () => {
        const ok = resp.statusCode >= 200 && resp.statusCode < 300;
        try { resolve({ success: ok, data: JSON.parse(data), status: resp.statusCode }); }
        catch { resolve({ success: false, data, status: resp.statusCode }); }
      });
    });
    req.on('error', (err) => resolve({ success: false, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ success: false, error: 'Timeout' }); });
    if (payload) req.write(payload);
    req.end();
  });
}

/** Trigger an allowlisted active response on the listed agents (PUT /active-response). Approved path only. */
async function executeActiveResponse(orgId, { command, agentList, args = [] }, deps = {}) {
  if (!ACTIVE_RESPONSE_ALLOWLIST.includes(command)) throw new Error(`command must be one of: ${ACTIVE_RESPONSE_ALLOWLIST.join(', ')}`);
  const ids = (agentList || []).map((id) => String(id).replace(/[^a-zA-Z0-9]/g, '')).filter(Boolean);
  if (ids.length === 0) throw new Error('No valid agent IDs');
  const { token, host, port } = await (deps.getWazuhToken || require('./wazuhReads.js').getWazuhToken)(orgId);
  // Wazuh runs a command defined in the manager's ossec.conf, or with a leading '!' a script in the agent's
  // active-response/bin. Quox's names are neither (live 2026-11-05: 'restart-wazuh-agent' restarted nothing), so
  // each maps to the stock script it means; host-isolate has no stock script and needs a custom one on the agent.
  const body = { command: AR_SCRIPT[command], arguments: args, alert: { data: { srcip: args[0] || '' } } };
  const r = await (deps.managerRequest || managerRequest)('PUT', `/active-response?agents_list=${ids.join(',')}`, token, host, port, body);
  return wazuhVerdict(r);
}

const AR_SCRIPT = { 'restart-wazuh-agent': '!restart-wazuh', 'firewall-block': '!firewall-drop', 'host-isolate': '!host-isolate' };

/**
 * Wazuh answers 200 with error 1/2 and failed_items when it did not act: a 2xx alone is never success.
 * Returns the response with success, sent_to (agents Wazuh reports reached) and failed_agents.
 */
function wazuhVerdict(r) {
  if (!r || !r.success) return r;
  const d = r.data && typeof r.data === 'object' ? r.data : {};
  const inner = d.data && typeof d.data === 'object' ? d.data : {};
  const failedItems = Array.isArray(inner.failed_items) ? inner.failed_items : [];
  const failedAgents = failedItems.flatMap((f) => (Array.isArray(f && f.id) ? f.id : [])).map(String);
  const sentTo = (Array.isArray(inner.affected_items) ? inner.affected_items : []).map((a) => String(a && typeof a === 'object' ? a.id : a));
  const anyFailed = failedItems.length > 0 || Number(inner.total_failed_items) > 0 || Number(d.error) > 0;
  if (!anyFailed) return { ...r, sent_to: sentTo, failed_agents: [] };
  const msg = failedItems.map((f) => f && f.error && f.error.message).filter(Boolean)[0] || d.message || 'Wazuh reported the command failed';
  return { ...r, success: false, error: String(msg).slice(0, 300), sent_to: sentTo, failed_agents: failedAgents };
}

/**
 * Remove one agent from the manager. Wazuh 4.x has no DELETE /agents/{id}: the delete is DELETE /agents with
 * agents_list, status and older_than as query parameters. Approved path only.
 */
async function executeAgentRemove(orgId, { agentId }, deps = {}) {
  if (!/^[a-zA-Z0-9]{1,8}$/.test(String(agentId || ''))) throw new Error('agentId must be alphanumeric and 1-8 characters');
  const { token, host, port } = await (deps.getWazuhToken || require('./wazuhReads.js').getWazuhToken)(orgId);
  const r = await (deps.managerRequest || managerRequest)('DELETE', `/agents?agents_list=${agentId}&status=all&older_than=0s`, token, host, port);
  return wazuhVerdict(r);
}

module.exports = {
  WAZUH_VALIDATORS, validateWazuhInput, resolveBastionHost, buildWazuhInstallScript, executeDeployAgent,
  ACTIVE_RESPONSE_ALLOWLIST, managerRequest, executeActiveResponse, executeAgentRemove, setDeployLogger,
  setPinnedKeyLookup, runPinnedOperatorSsh,
  // WAZ P12 R2: the POSIX single-quote builder, reused to quote the package-upgrade argv for Bastion's exec string.
  shQuote,
};
