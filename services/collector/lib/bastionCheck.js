/**
 * BASTION-UX Layer 1 — preflight SSH auth check
 *
 * Pure function used by the GET /collector/bastion/check endpoint.
 * Probes whether passwordless SSH from the collector to a fleet host
 * succeeds. Returns a structured result the frontend uses to decide
 * whether to mount xterm or render a remediation banner.
 *
 * Inject `execFn` for tests; in production it's wrapped around
 * child_process.execFile.
 *
 * Default execFn signature:
 *   execFn(cmd, args, opts) -> Promise<{ code, stdout, stderr }>
 */

import { execFile } from 'child_process';
import shellSshPolicy from './shellSshPolicy.cjs';

const { buildPinnedOperatorSshArgs } = shellSshPolicy;

/**
 * Default exec wrapper around child_process.execFile.
 */
function defaultExec(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeout, ...opts }, (err, stdout, stderr) => {
      // execFile callback: err is non-null on non-zero exit OR signal
      const code = err ? (typeof err.code === 'number' ? err.code : 255) : 0;
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * FND_01M7NWZ6NF3Z2J7P28YGAQS92P: the probe verifies the host key against the operator org's pinned key
 * (lib/shellSshPolicy.cjs), StrictHostKeyChecking=yes; it never trusts on first use. A host with no pinned key
 * returns reason 'no_pinned_key' and ssh is never run.
 *
 * Classify ssh stderr/exit into one of:
 *   ok | auth | timeout | network | unknown
 */
function classifyResult({ code, stderr }) {
  if (code === 0) return 'ok';
  if (code === 124) return 'timeout';
  const s = (stderr || '').toLowerCase();
  if (s.includes('permission denied')) return 'auth';
  if (s.includes('connection timed out') || s.includes('operation timed out')) return 'timeout';
  if (s.includes('could not resolve hostname') || s.includes('network is unreachable') || s.includes('no route to host')) return 'network';
  return 'unknown';
}

/**
 * @param {Object} args
 * @param {string} args.hostId
 * @param {{ getHost: (id: string) => Object | null }} args.hostRegistry
 * @param {string} args.sshKeyPath  Path to the SSH private key on the collector.
 * @param {number} [args.timeoutMs=3000]
 * @param {Function} [args.execFn]  Injectable for tests.
 * @param {Function} [args.pinnedKeyFor]  ({ hostId, ip }) -> pinned host key or null (createOperatorPinnedKeyLookup).
 *   Not wired = no pinned key (fail closed).
 * @param {string} [args.pinDir]  Directory for the collector-written known_hosts (tests).
 * @returns {Promise<{ ok, reason, host?, stderr? }>}
 */
export async function checkHostAuth({
  hostId,
  hostRegistry,
  sshKeyPath,
  timeoutMs = 3000,
  execFn = defaultExec,
  pinnedKeyFor,
  pinDir,
}) {
  if (!hostId || !hostRegistry || typeof hostRegistry.getHost !== 'function') {
    return { ok: false, reason: 'unknown_host' };
  }

  const raw = hostRegistry.getHost(hostId);
  if (!raw || !raw.ip) {
    return { ok: false, reason: 'unknown_host' };
  }

  const user = (raw.ssh && raw.ssh.user) || 'control';
  const port = raw.ssh && raw.ssh.port;
  const host = { id: raw.id || hostId, user, ip: raw.ip };

  let hostKey = null;
  if (typeof pinnedKeyFor === 'function') {
    try {
      hostKey = await pinnedKeyFor({ hostId: host.id, ip: raw.ip });
    } catch (err) {
      return { ok: false, reason: 'unknown', host, stderr: err && err.message ? err.message : 'pinned host key lookup failed' };
    }
  }
  if (!hostKey) {
    return { ok: false, reason: 'no_pinned_key', host, stderr: `${host.id} has no pinned host key on the operator org's SSH allowlist, so it was not probed.` };
  }

  let args;
  try {
    args = buildPinnedOperatorSshArgs({
      target: { ip: raw.ip, port: port || 22, user, hostKey },
      connectTimeoutSec: Math.max(1, Math.floor(timeoutMs / 1000)),
      batchMode: true,
      identityFile: sshKeyPath || undefined,
      dir: pinDir,
    });
  } catch (err) {
    return { ok: false, reason: 'no_pinned_key', host, stderr: err && err.message ? err.message : 'pinned host key invalid' };
  }
  args.push('true');

  let result;
  try {
    result = await execFn('ssh', args, { timeout: timeoutMs + 1000 });
  } catch (err) {
    return { ok: false, reason: 'unknown', host, stderr: err && err.message ? err.message : 'exec failed' };
  }

  const reason = classifyResult(result);
  if (reason === 'ok') return { ok: true, reason: 'ok', host };
  return { ok: false, reason, host, stderr: result.stderr || '' };
}

export default { checkHostAuth };
