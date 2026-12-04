/**
 * Bastion SSH Executor
 *
 * Inline executor for entity tools that run commands on remote hosts via
 * the SSH bastion. Maps entity tool IDs to the correct shell commands,
 * reusing the same command patterns as the native tool executors.
 *
 * Registered as internal executor "bastion_ssh" — entity JSON files use:
 *   "endpoints": { "base": "internal", "api": "bastion_ssh" }
 */

const BASTION_URL = process.env.BASTION_URL || '';
const BASTION_TOKEN = process.env.BASTION_API_TOKEN || '';
const { hostPath } = require('../utils/runtimePaths.js');
const { BASTION_UNAVAILABLE_MESSAGE } = require('./bastionUnavailable');
const { buildTraceCommand } = require('./traceCommand.js');
// VULCAN #447: approval-grants/mint* are decision routes (DECISION_SERVICE_KEY when set).
const { buildScopedServiceHeaders } = require('./internalServiceHeaders.js');

// TRUST-PROOF slice 4 — QuoxBastion's (config-gated, rolling out) approval
// gate verifies an X-Bastion-Approval-Grant header: a short-lived Ed25519-
// signed envelope minted by auth (services/auth/routes/internal-approval-
// grants.js) binding the EXACT command/tool+params and targets to a HITL
// inbox item that a human just approved. See mintApprovalGrant() below.
const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}`;
const INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || '';
const APPROVAL_GRANT_HEADER = 'X-Bastion-Approval-Grant';

/**
 * Mint a short-lived signed approval grant for an already-HITL-approved
 * bastion call. Binds the EXACT command (action:'exec') or tool id + params
 * (action:'tool') and the exact targets, so QuoxBastion's grant verifier
 * can refuse a replay against a different command/target.
 *
 * TODO(TRUST-PROOF soft-fail removal): this is a SOFT FAIL by design while
 * the bastion approval-grant gate is a config-gated rollout — a mint
 * failure (auth unreachable, item not found/stale, etc.) must NEVER block
 * fleet ops, so this NEVER throws; it logs loudly and returns null, and the
 * caller proceeds WITHOUT the header. Once the gate is mandatory on every
 * bastion instance, this soft-fail should be reconsidered (a missing grant
 * would then just get refused bastion-side anyway, so the soft-fail may
 * become redundant rather than dangerous — re-audit at that point).
 *
 * @param {object} opts
 * @param {string} opts.itemId - approved HITL inbox item id (ctx.hitlApprovedItemId)
 * @param {'exec'|'tool'} opts.action
 * @param {string} [opts.command] - exact command string (action:'exec')
 * @param {string} [opts.toolId] - bastion tool id (action:'tool')
 * @param {object} [opts.params] - tool params, string values (action:'tool')
 * @param {string[]} opts.targets - exact target host ids/aliases (or "group:<name>")
 * @returns {Promise<string|null>} grant_base64, or null on any failure
 */
async function mintApprovalGrant({ itemId, action, command, stdinSha256, toolId, params, targets }) {
  if (!itemId || !AUTH_SERVICE_URL) return null;
  try {
    const resp = await fetch(`${AUTH_SERVICE_URL}/api/internal/approval-grants/mint`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildScopedServiceHeaders('decision'),
      },
      body: JSON.stringify({
        item_id: itemId,
        action,
        ...(command ? { command } : {}),
        ...(stdinSha256 ? { stdin_sha256: stdinSha256 } : {}),
        ...(toolId ? { tool_id: toolId } : {}),
        ...(params ? { params } : {}),
        targets: Array.isArray(targets) ? targets : [targets].filter(Boolean),
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      console.error(`[BastionSSH] approval-grant mint failed (${resp.status}) for item ${itemId}: ${text.slice(0, 300)}`);
      return null;
    }
    const data = await resp.json();
    if (!data || typeof data.grant_base64 !== 'string' || !data.grant_base64) {
      console.error(`[BastionSSH] approval-grant mint returned no grant_base64 for item ${itemId}`);
      return null;
    }
    return data.grant_base64;
  } catch (err) {
    console.error(`[BastionSSH] approval-grant mint error for item ${itemId}: ${err.message}`);
    return null;
  }
}

/**
 * Mint a grant for the current call when ctx carries an approved HITL item
 * id (set by toolResume.js's resume handler after a human approved the
 * gated tool call — see lib/approvalGate.js's withApprovalGate).
 *
 * FAIL CLOSED (TRUST-PROOF, soft-fail removed after the live HITL E2E):
 * with the bastion gate deployed, a grantless risky call is a guaranteed
 * bastion-side 403 with a worse error — and on a gate-misconfigured
 * bastion it would silently run an approved-but-unprovable command. A mint
 * failure on an approved item now THROWS code 'grant_mint_failed'; call
 * sites surface it as an executor error naming the mint step. Calls with
 * no approved item (ungated/legacy paths) still return null unchanged.
 */
async function mintGrantForCtx(ctx, { action, command, stdinSha256, toolId, params, targets }) {
  const itemId = ctx && ctx.hitlApprovedItemId;
  if (!itemId) return null;
  const grant = await mintApprovalGrant({ itemId, action, command, stdinSha256, toolId, params, targets });
  if (!grant) {
    const err = new Error(
      `approval grant mint failed for approved inbox item ${itemId} (targets: ${JSON.stringify(targets)}) — refusing to execute without the X-Bastion-Approval-Grant the human's approval is supposed to carry. Check the auth service and retry the approval.`
    );
    err.code = 'grant_mint_failed';
    throw err;
  }
  return grant;
}

/**
 * QUOXTRUST #626 (A) — mint an engagement-anchored grant for a governed
 * security scan. Unlike mintApprovalGrant (anchored to a HITL inbox item),
 * this is anchored to an ACTIVE security engagement: the auth mint-engagement
 * route re-validates the engagement authorization (verified target, risk within
 * ceiling, within time-window) via its own keyed callback to the collector's
 * check-policy endpoint BEFORE signing. Returns the base64 grant, or null when
 * auth is unconfigured/unreachable — the caller (makeEngagementMintFn) turns a
 * null/failure into a FAIL-CLOSED grant_mint_failed so no ungranted scan runs.
 *
 * @param {object} o
 * @param {string} o.orgId
 * @param {string} o.engagementId
 * @param {string} o.command   - exact scan command about to run
 * @param {string[]} o.targets - the bastion scan HOST(s) the command runs on
 * @param {string} o.target    - the in-scope engagement asset being scanned
 * @param {string} o.capabilityRisk
 * @returns {Promise<string|null>} grant_base64, or null on any failure
 */
async function mintEngagementGrant({ orgId, engagementId, command, targets, target, capabilityRisk }) {
  if (!orgId || !engagementId || !AUTH_SERVICE_URL) return null;
  try {
    const resp = await fetch(`${AUTH_SERVICE_URL}/api/internal/approval-grants/mint-engagement`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildScopedServiceHeaders('decision'),
      },
      body: JSON.stringify({
        org_id: orgId,
        engagement_id: engagementId,
        action: 'exec',
        command,
        targets: Array.isArray(targets) ? targets : [targets].filter(Boolean),
        target,
        capability_risk: capabilityRisk,
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      console.error(`[BastionSSH] engagement-grant mint failed (${resp.status}) for engagement ${engagementId}: ${text.slice(0, 300)}`);
      return null;
    }
    const data = await resp.json();
    if (!data || typeof data.grant_base64 !== 'string' || !data.grant_base64) {
      console.error(`[BastionSSH] engagement-grant mint returned no grant_base64 for engagement ${engagementId}`);
      return null;
    }
    return data.grant_base64;
  } catch (err) {
    console.error(`[BastionSSH] engagement-grant mint error for engagement ${engagementId}: ${err.message}`);
    return null;
  }
}

/**
 * Fleet standing grants (2026-10-13): mint a grant anchored to an org admin's
 * STANDING grant (lib/fleetStandingGrants.js) instead of a HITL inbox item.
 * The auth mint-standing route re-validates the standing grant (host, anchored
 * command regex, VMID range, expiry, revocation) via its own keyed callback to
 * the collector BEFORE signing. Returns the base64 grant, or null on any
 * failure; the caller fails CLOSED on null.
 */
// DEVFLEET P19c: a standing-grant mint that hits a transient auth blip (network error,
// timeout, 5xx, 429) is retried; the MINT is retried, never the command. Any other 4xx is a
// refusal (revoked/expired/scope mismatch) and fails closed at once. Bounded: 3 attempts,
// 1 s then 3 s backoff. delaysMs/sleep are overridable for tests.
const standingMintRetry = {
  delaysMs: [1000, 3000],
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  retries: 0,
  exhausted: 0,
};

async function mintStandingGrant({ orgId, grantId, host, command, targets }) {
  if (!orgId || !grantId || !AUTH_SERVICE_URL) return null;
  const maxAttempts = standingMintRetry.delaysMs.length + 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let transient = false;
    try {
      const resp = await fetch(`${AUTH_SERVICE_URL}/api/internal/approval-grants/mint-standing`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildScopedServiceHeaders('decision'),
        },
        body: JSON.stringify({
          org_id: orgId,
          standing_grant_id: grantId,
          action: 'exec',
          host,
          command,
          targets: Array.isArray(targets) ? targets : [targets].filter(Boolean),
        }),
        signal: AbortSignal.timeout(12000),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        console.error(`[BastionSSH] standing-grant mint failed (${resp.status}) for ${grantId} (attempt ${attempt}/${maxAttempts}): ${text.slice(0, 300)}`);
        transient = resp.status >= 500 || resp.status === 429;
        if (!transient) return null;
      } else {
        const data = await resp.json();
        return data && typeof data.grant_base64 === 'string' && data.grant_base64 ? data.grant_base64 : null;
      }
    } catch (err) {
      console.error(`[BastionSSH] standing-grant mint error for ${grantId} (attempt ${attempt}/${maxAttempts}): ${err.message}`);
      transient = true;
    }
    if (!transient || attempt === maxAttempts) break;
    standingMintRetry.retries += 1;
    console.warn(`[BastionSSH] standing-grant mint transient failure for ${grantId}, retrying (attempt ${attempt + 1}/${maxAttempts}, retries_total=${standingMintRetry.retries})`);
    await standingMintRetry.sleep(standingMintRetry.delaysMs[attempt - 1]);
  }
  standingMintRetry.exhausted += 1;
  return null;
}

// AGENT-OVERHAUL-3 (QuoxPlan notes #2332/#2333) — golden-clone snapshot/clone
// executors. DI-testable (take callBastion as a param), shared with the
// native proxmox_templates_list read tool in toolExecutors/proxmox.js so
// clone's template-flag check reuses the exact same egress path. Invoked
// below ONLY after entityToolLoader's requiresApproval -> withApprovalGate
// wrapper resolves — see src/config/entities/tools/proxmox-extended.json.
const { proxmoxVmSnapshot, proxmoxVmClone, proxmoxExtRest } = require('./toolExecutors/proxmox');
// QUOXTRUST FND_..SK5C: strict allowlist validator — bastion_ssh is a parallel implementation of
// the native fleet tools and interpolates the same model-supplied fields into shell commands.
const { isSafeShellArg } = require('./shellSafe.js');
const { runSafeRead, dockerRead } = require('./bastionSafeRead.js');

// BASTION-CRED Phase 2 — bootstrap-credential escalation fallback for hosts
// whose day-2 user has no NOPASSWD sudo yet.
const { grantNopasswdViaBootstrap, isSudoPasswordFailure } = require('./bootstrapCredential');

/**
 * Execute a command on a remote host via bastion API.
 * (Same logic as callBastion in agentTools.js, duplicated to avoid circular deps.)
 *
 * @param {string} hostId
 * @param {string} command
 * @param {string} [grant] - TRUST-PROOF slice 4: base64 X-Bastion-Approval-Grant
 *   envelope (see mintApprovalGrant above). Optional — omitted entirely when
 *   absent, since the bastion-side gate is a config-gated rollout.
 */
const isLocalHostAlias = (h) => !h || ['localhost', '127.0.0.1', '::1'].includes(String(h).trim().toLowerCase());
/** quox#1106: the answer when a tool named no real host: which host, from the fleet's own ids (best effort). */
async function hostRequiredResult() {
  let hosts = [];
  try {
    const port = process.env.COLLECTOR_PORT || process.env.PORT || 9848;
    const r = await fetch(`http://127.0.0.1:${port}/api/v1/agents`, {
      headers: process.env.INTERNAL_SERVICE_KEY ? { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (r && r.ok) hosts = ((await r.json()).agents || []).map((a) => a && a.host_id).filter(Boolean).slice(0, 50);
  } catch { hosts = []; }
  return {
    success: false, error: 'host_required', hosts,
    message: `Which host? This tool needs a fleet host id, and 'localhost' is not one Bastion knows.${hosts.length ? ` Fleet hosts: ${hosts.join(', ')}.` : ''}`,
  };
}

/**
 * WAZ-1: `opts.stdin` pipes a string to the remote command's stdin (secret
 * file delivery, e.g. `umask 077; cat > /etc/quox/x.curlrc`). The value is
 * NEVER logged, never placed in argv/command, and never echoed back in the
 * result; it travels only in the request body to Bastion, which audits just
 * its sha256 + length. Bastion honors it only for a caller presenting
 * X-Service-Key, so INTERNAL_SERVICE_KEY (== Bastion's TRUSTED_ACTOR_TOKEN, the same key every other Bastion call sends)
 * must be set; without it the call is refused here, before any network I/O.
 */
async function callBastion(hostId, command, grant, timeoutMs = 30000, opts = {}) {
  if (!BASTION_URL || !BASTION_TOKEN) {
    return { success: false, error: BASTION_UNAVAILABLE_MESSAGE };
  }
  const stdin = opts && typeof opts.stdin === 'string' && opts.stdin !== '' ? opts.stdin : undefined;
  const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
  if (stdin !== undefined && !serviceKey) {
    return { success: false, error: 'bastion_stdin_unavailable: INTERNAL_SERVICE_KEY is not configured, so secret stdin delivery is refused' };
  }

  const url = `${BASTION_URL}/api/v1/exec`;
  console.log(`[BastionSSH] exec on ${hostId}: ${command.substring(0, 80)}`);

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${BASTION_TOKEN}`,
        ...(grant ? { [APPROVAL_GRANT_HEADER]: grant } : {}),
        ...(stdin !== undefined ? { 'X-Service-Key': serviceKey } : {})
      },
      body: JSON.stringify({ targets: [hostId], command, ...(stdin !== undefined ? { stdin } : {}) }),
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!resp.ok) {
      const text = await resp.text();
      // quox#1106: tools default their host to 'localhost', which Bastion does not know on most installs. On its
      // host-not-found answer for localhost (or no host), ask which host and name the fleet's real ids; never guess.
      if (resp.status === 404 && isLocalHostAlias(hostId) && /host not found/i.test(text)) return await hostRequiredResult();
      return require("./bastionRefusal.js").bastionHttpErrorResult(resp.status, text); // #815: a 403 is a refusal, never an approval card
    }

    const data = await resp.json();
    if (stdin !== undefined) {
      // An older Bastion silently ignores the unknown `stdin` field and runs the command with EMPTY stdin.
      // A Bastion that took it echoes sha256(stdin) per target: no matching ack, no success.
      const want = require('node:crypto').createHash('sha256').update(stdin, 'utf8').digest('hex');
      const r0 = data && Array.isArray(data.results) ? data.results[0] : null;
      if (!r0 || r0.stdin_sha256 !== want) {
        return { success: false, error_code: 'bastion_stdin_unsupported', error: 'bastion_stdin_unsupported: Bastion did not acknowledge the stdin it was sent (it is too old to take secret stdin), so the delivery is not trusted.' };
      }
    }
    if (data.results && data.results.length > 0) {
      const r = data.results[0];
      return {
        success: r.exit_code === 0,
        exit_code: r.exit_code,
        stdout: r.stdout,
        stderr: r.stderr,
        error: r.error || (r.exit_code !== 0 ? r.stderr : undefined),
        host: r.host_id,
        duration_ms: r.duration_ms
      };
    }
    return data;
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Run one of Bastion's own native builtin tools (sudo-setup, ssh-key-deploy,
 * etc.) via its generic /api/v1/tools/run endpoint, instead of reimplementing
 * the same logic as a raw SSH command. Reuses the real, visudo-validated Go
 * implementation rather than a JS shell-string duplicate.
 */
/**
 * @param {string} toolId
 * @param {string} host
 * @param {object} [params]
 * @param {string} [grant] - TRUST-PROOF slice 4: base64 X-Bastion-Approval-Grant
 *   envelope (see mintApprovalGrant above). Optional, same contract as callBastion.
 */
async function callBastionToolRun(toolId, host, params = {}, grant) {
  if (!BASTION_URL || !BASTION_TOKEN) {
    return { success: false, error: BASTION_UNAVAILABLE_MESSAGE };
  }

  const url = `${BASTION_URL}/api/v1/tools/run`;
  console.log(`[BastionSSH] tool run '${toolId}' on ${host}`);

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${BASTION_TOKEN}`,
        ...(grant ? { [APPROVAL_GRANT_HEADER]: grant } : {})
      },
      body: JSON.stringify({ tool_id: toolId, targets: [host], params }),
      signal: AbortSignal.timeout(30000)
    });

    if (!resp.ok) {
      const text = await resp.text();
      return { success: false, error: `Bastion tools/run returned ${resp.status}: ${text}` };
    }

    const data = await resp.json();
    const hostResult = Array.isArray(data.results) ? data.results.find(r => r.host_id === host) || data.results[0] : null;
    if (hostResult) {
      return {
        success: !!hostResult.success,
        output: hostResult.output,
        error: hostResult.error,
        exit_code: hostResult.exit_code,
        stderr: hostResult.stderr,
        duration_ms: hostResult.duration_ms
      };
    }
    return data;
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ============================================================================
// Command Builders — map entity tool IDs to SSH commands
// ============================================================================

/**
 * System tools (system.json)
 */
function buildSystemCommand(toolId, input) {
  const host = input.host || 'localhost';

  switch (toolId) {
    case 'system.uptime':
      return { host, cmd: `uptime && echo '---' && cat /proc/loadavg` };

    case 'system.services': {
      const filter = input.filter || 'all';
      let cmd;
      if (filter === 'failed' && !input.pattern) {
        // fleet/t1-system_services: the status of every failed unit (Result, exit status, since) in one read, so
        // nobody needs a shell to learn why. systemctl status exits 3 when a unit is failed: that is the answer.
        return { host, cmd: `systemctl status --state=failed --type=service --no-pager --lines=0`, okExitCodes: [3] };
      } else if (filter === 'failed') {
        cmd = `systemctl list-units --type=service --state=failed --no-pager --plain`;
      } else if (filter === 'running') {
        cmd = `systemctl list-units --type=service --state=running --no-pager --plain | head -50`;
      } else {
        cmd = `systemctl list-units --type=service --no-pager --plain | head -100`;
      }
      if (input.pattern) {
        cmd += ` | grep -i '${input.pattern.replace(/'/g, "'\\''")}'`;
      }
      return { host, cmd };
    }

    case 'system.service_restart': {
      const service = input.service;
      if (!service) return { host, error: 'Missing required field: service' };
      return { host, cmd: `sudo systemctl restart ${service} && systemctl status ${service} --no-pager` };
    }

    case 'system.processes': {
      const sortBy = input.sort_by || 'cpu';
      const limit = Math.min(parseInt(input.limit) || 20, 50);
      const cmd = sortBy === 'memory'
        ? `ps aux --sort=-%mem | head -${limit + 1}`
        : `ps aux --sort=-%cpu | head -${limit + 1}`;
      return { host, cmd: input.filter ? `${cmd} | grep -i '${input.filter.replace(/'/g, "'\\''")}'` : cmd };
    }

    case 'system.disk_usage':
      return {
        host,
        cmd: input.path
          ? `du -sh ${input.path}/* 2>/dev/null | sort -rh | head -20`
          : `df -h --output=source,size,used,avail,pcent,target | grep -v tmpfs | grep -v udev`
      };

    case 'system.logs': {
      const unit = input.unit ? `-u ${input.unit}` : '';
      const priority = input.priority ? `-p ${input.priority}` : '';
      // A relative span gets exactly one " ago" (the model often sends "30 days ago" already:
      // "30 days ago ago" made journalctl refuse, ev_mwimesvq_eb5262). Dates and keywords pass as-is.
      const rawSince = String(input.since || '1h').trim().replace(/\s+ago$/i, '');
      const absolute = /^\d{4}-\d{2}-\d{2}/.test(rawSince) || /^(today|yesterday|now)$/i.test(rawSince);
      const since = absolute ? rawSince : `${rawSince} ago`;
      const lines = Math.min(parseInt(input.lines) || 100, 500);
      let cmd = `journalctl ${unit} ${priority} --since "${since}" --no-pager -n ${lines}`;
      if (input.grep) {
        cmd += ` | grep -i '${input.grep.replace(/'/g, "'\\''")}'`;
      }
      return { host, cmd };
    }

    case 'system.cron':
      return {
        host,
        cmd: input.user
          ? `crontab -u ${input.user} -l 2>/dev/null || echo 'No crontab for user'`
          : require('./cronReadCommand.js').CRON_ALL_CMD
      };

    case 'system.memory':
      return { host, cmd: `free -h && echo '---' && cat /proc/meminfo | head -20` };

    default:
      return null;
  }
}

/**
 * DEVFLEET-BUILTINS: which docker-extended tools have a docker-read builtin equivalent.
 * Filtered logs (since/grep) and filtered images keep the raw command: the builtin cannot filter.
 * Output is converted back to the tab-separated text the raw command printed.
 */
function dockerReadBuiltinFor(toolId, input) {
  const container = input.container || input.container_id || '';
  switch (toolId) {
    case 'docker.logs':
      return (container && !input.since && !input.grep)
        ? dockerRead.logs(container, Math.min(parseInt(input.tail) || 100, 500)) : null;
    case 'docker.stats': return dockerRead.stats(container, '\t');
    case 'docker.inspect': return container ? dockerRead.inspect(container) : null;
    case 'docker.images': return input.filter ? null : dockerRead.images('\t');
    default: return null;
  }
}

/**
 * Docker extended tools (docker-extended.json)
 */
function buildDockerCommand(toolId, input) {
  const host = input.host || 'docker01';
  const container = input.container || input.container_id || '';

  switch (toolId) {
    case 'docker.logs': {
      if (!container) return { host, error: 'Missing required field: container' };
      const tail = Math.min(parseInt(input.tail) || 100, 500);
      const since = input.since ? ` --since "${input.since}"` : '';
      const grep = input.grep ? ` | grep -i "${input.grep.replace(/"/g, '\\"')}"` : '';
      return { host, cmd: `docker logs ${container} --tail ${tail}${since}${grep}` };
    }

    case 'docker.stats':
      return {
        host,
        cmd: container
          ? `docker stats ${container} --no-stream --format "{{.Name}}\\t{{.CPUPerc}}\\t{{.MemUsage}}\\t{{.MemPerc}}\\t{{.NetIO}}\\t{{.BlockIO}}"`
          : `docker stats --no-stream --format "{{.Name}}\\t{{.CPUPerc}}\\t{{.MemUsage}}\\t{{.MemPerc}}\\t{{.NetIO}}\\t{{.BlockIO}}"`
      };

    case 'docker.restart': {
      if (!container) return { host, error: 'Missing required field: container' };
      return { host, cmd: `docker restart ${container} && sleep 2 && docker inspect ${container} --format '{{.State.Health.Status}}' 2>/dev/null || echo 'restarted'` };
    }

    case 'docker.inspect': {
      if (!container) return { host, error: 'Missing required field: container' };
      return { host, cmd: `docker inspect ${container} --format '{{json .}}'` };
    }

    case 'docker.images': {
      let cmd = `docker images --format "{{.Repository}}:{{.Tag}}\\t{{.Size}}\\t{{.CreatedSince}}"`;
      if (input.filter) {
        cmd += ` | grep -i '${input.filter.replace(/'/g, "'\\''")}'`;
      }
      return { host, cmd };
    }

    case 'docker.prune': {
      const pruneType = input.type || 'all';
      let cmd;
      switch (pruneType) {
        case 'containers': cmd = 'docker container prune -f'; break;
        case 'images': cmd = 'docker image prune -a -f'; break;
        case 'volumes': cmd = 'docker volume prune -f'; break;
        case 'networks': cmd = 'docker network prune -f'; break;
        default: cmd = 'docker system prune -a -f --volumes';
      }
      return { host, cmd };
    }

    default:
      return null;
  }
}

/**
 * Network tools (network.json, network-extended.json)
 */
function buildNetworkCommand(toolId, input) {
  // SITE-CLI 2026-10-17 (story-a): no borrowed 'gw-01' default (one fleet's edge box). No host -> the localhost path,
  // which Bastion answers 404 and callBastion turns into host_required with this fleet's own host ids (quox#1106).
  const host = input.host || input.source || 'localhost';

  switch (toolId) {
    case 'network.ping': {
      const target = input.target;
      if (!target) return { host, error: 'Missing required field: target' };
      const count = Math.min(parseInt(input.count) || 4, 10);
      return { host, cmd: `ping -c ${count} -W 2 ${target}` };
    }

    case 'network.traceroute': {
      const target = input.target;
      if (!target) return { host, error: 'Missing required field: target' };
      const maxHops = Math.min(parseInt(input.maxHops) || 20, 30);
      // traceroute, else tracepath (labelled), else a clear one-line note; never bare exit-127 "command not found"
      return { host, cmd: buildTraceCommand({ target, maxHops, missingNote: `# traceroute and tracepath not installed on ${host}` }), timeoutMs: 45000 };
    }

    case 'network.dns': {
      const target = input.target;
      if (!target) return { host, error: 'Missing required field: target' };
      const dnsType = input.dnsType || 'A';
      return { host, cmd: `dig +short ${target} ${dnsType}` };
    }

    case 'network.ports': {
      const target = input.target;
      if (!target) return { host, error: 'Missing required field: target' };
      const ports = input.ports || [22, 80, 443];
      const portList = (Array.isArray(ports) ? ports : [ports]).slice(0, 10);
      const portChecks = portList
        .map(p => `timeout 2 bash -c "echo >/dev/tcp/${target}/${p}" 2>/dev/null && echo "${p}:open" || echo "${p}:closed"`)
        .join('; ');
      return { host, cmd: portChecks };
    }

    case 'network.interfaces': {
      const includeLo = input.include_loopback ? '' : ' | grep -v "^lo"';
      return { host, cmd: `ip -br addr show${includeLo} && echo '---' && ip -s link show${includeLo}` };
    }

    case 'network.connections': {
      const state = input.state || 'established';
      let stateFlag = '';
      if (state === 'established') stateFlag = 'state established';
      else if (state === 'listening') stateFlag = 'state listening';
      else if (state === 'time_wait') stateFlag = 'state time-wait';
      let cmd = `ss -tunp ${stateFlag} | head -100`;
      if (input.port) {
        cmd = `ss -tunp ${stateFlag} | grep ':${input.port}' | head -100`;
      }
      return { host, cmd };
    }

    case 'network.routes':
      return { host, cmd: `ip route show` };

    case 'network.arp':
      return { host, cmd: `ip neigh show` };

    case 'network.bandwidth': {
      const target = input.target;
      if (!target) return { host, error: 'Missing required field: target' };
      const duration = Math.min(parseInt(input.duration) || 10, 30);
      return { host, cmd: `iperf3 -c ${target} -t ${duration} -J 2>/dev/null || echo '{"error": "iperf3 not available or target not listening"}'` };
    }

    case 'network.mtr': {
      const target = input.target;
      if (!target) return { host, error: 'Missing required field: target' };
      const count = Math.min(parseInt(input.count) || 10, 30);
      return { host, cmd: `mtr -r -c ${count} ${target} 2>/dev/null || { ${buildTraceCommand({ target, maxHops: 20, missingNote: `# mtr, traceroute and tracepath not installed on ${host}` })}; }`, timeoutMs: 45000 };
    }

    default:
      return null;
  }
}

/**
 * Security extended tools (security-extended.json)
 */
function buildSecurityCommand(toolId, input) {
  const host = input.host || 'localhost';

  switch (toolId) {
    case 'security.certificate_check': {
      const targets = input.targets;
      if (!targets || !Array.isArray(targets) || targets.length === 0) {
        return { host, error: 'Missing required field: targets' };
      }
      const checks = targets.slice(0, 10).map(t => {
        const [domain, port] = t.includes(':') ? t.split(':') : [t, '443'];
        return `echo "=== ${t} ===" && echo | openssl s_client -servername ${domain} -connect ${domain}:${port} 2>/dev/null | openssl x509 -noout -dates -subject -issuer 2>/dev/null || echo "ERROR: Cannot connect"`;
      }).join(' && ');
      return { host, cmd: checks };
    }

    case 'security.failed_logins': {
      const hours = Math.min(parseInt(input.hours) || 24, 168);
      return { host, cmd: `journalctl -u ssh -u sshd --since "${hours}h ago" --no-pager | grep -i "failed\\|invalid" | tail -200` };
    }

    case 'security.active_sessions': {
      // 4.2.5: user_id was accepted but never applied. It lands in a shell command, so only a plain username passes.
      const user = input.user_id;
      if (user === undefined || user === null || user === '') return { host, cmd: `who -u && echo '---' && last -20` };
      if (typeof user !== 'string' || !/^[a-z_][a-z0-9_.-]{0,31}$/i.test(user)) return { host, error: 'user_id must be a plain username (letters, digits, _ . -; max 32)' };
      return { host, cmd: `who -u | awk '$1 == "${user}"' && echo '---' && last -20 ${user}` };
    }

    case 'security.session_revoke': {
      const sessionId = input.session_id;
      if (!sessionId) return { host, error: 'Missing required field: session_id' };
      // This is an auth-service operation, not SSH — return guidance
      return { host, error: 'Session revocation requires auth service API. Use the auth service endpoint directly.' };
    }

    case 'security.permission_audit': {
      const auditPath = input.path;
      if (!auditPath) return { host, error: 'Missing required field: path' };
      let cmd = `find ${auditPath} -maxdepth 3`;
      const checks = [];
      if (input.check_world_writable !== false) {
        checks.push(`echo "=== World-writable ===" && find ${auditPath} -maxdepth 3 -perm -o+w -type f 2>/dev/null | head -50`);
      }
      if (input.check_setuid !== false) {
        checks.push(`echo "=== SUID/SGID ===" && find ${auditPath} -maxdepth 3 \\( -perm -4000 -o -perm -2000 \\) -type f 2>/dev/null | head -50`);
      }
      cmd = checks.join(' && ');
      return { host, cmd };
    }

    case 'security.user_audit': {
      // This is an auth-service operation — query the database
      const inactiveDays = parseInt(input.check_inactive_days) || 90;
      const authDbPath = hostPath('quox-dashboard', 'services', 'auth', 'data', 'auth.db');
      const cmd = `sqlite3 -json ${authDbPath} "SELECT id, email, display_name, role, last_login, created_at FROM users ORDER BY last_login ASC" 2>/dev/null || echo '[]'`;
      return { host: 'localhost', cmd };
    }

    case 'security.audit': {
      // Query auth service audit_events database
      const auditHours = Math.min(parseInt(input.hours) || 24, 168);
      const auditLimit = Math.min(parseInt(input.limit) || 100, 500);
      const since = new Date(Date.now() - auditHours * 60 * 60 * 1000).toISOString();
      let whereClause = `created_at > '${since}'`;
      if (input.eventTypes && Array.isArray(input.eventTypes)) {
        const types = input.eventTypes.map(t => `'${t.replace(/'/g, "''")}'`).join(',');
        whereClause += ` AND action IN (${types})`;
      }
      const dbPath = hostPath('quox-dashboard', 'services', 'auth', 'data', 'auth.db');
      return { host: 'localhost', cmd: `sqlite3 -json ${dbPath} "SELECT id, action, actor_type, actor_id, target_type, target_id, status, ip_address, created_at FROM audit_events WHERE ${whereClause} ORDER BY created_at DESC LIMIT ${auditLimit}"` };
    }

    default:
      return null;
  }
}

/**
 * Proxmox extended tools (proxmox-extended.json)
 * These use pvesh CLI commands via SSH to the Proxmox nodes.
 */
function buildProxmoxExtCommand(toolId, input) {
  const node = input.node || 'hyp-01';

  switch (toolId) {
    case 'proxmox.storage.usage':
      // #1042: usage per node and storage (used/total), cluster-wide, the same data the REST path reads.
      // `pvesh get /storage` is the storage CONFIG with no usage, which sent the model back node by node.
      return { host: node, cmd: `pvesh get /cluster/resources --type storage --output-format json 2>/dev/null` };

    case 'proxmox.snapshots.list': {
      // #1042: ask each VM on the node it lives on (pvesh proxies across the cluster), skip
      // templates and containers. A serial loop on $(hostname) timed out on a real
      // cluster and returned nothing for VMs on other nodes. vmid is digits (injection guard).
      // 16 at a time and a 55s budget: 8 at a time still overran the 30s default live (~170 guests).
      const only = input.vmid ? ` and str(r['vmid'])=='${input.vmid}'` : '';
      const cmd = `pvesh get /cluster/resources --type vm --output-format json 2>/dev/null | python3 -c "import sys,json; [print(r['node'], r['vmid']) for r in json.load(sys.stdin) if r.get('type')=='qemu' and not r.get('template')${only}]" | xargs -P 16 -n 2 sh -c 'o=$(pvesh get /nodes/$0/qemu/$1/snapshot --output-format json 2>/dev/null); printf "=== VM %s ===\\n%s\\n" "$1" "$o"'`;
      return { host: node, cmd, timeoutMs: 55000 };
    }

    case 'proxmox.snapshots.cleanup': {
      // Always dry-run first for safety
      return { host: node, error: 'Snapshot cleanup requires approval and is best handled via the Proxmox API. Use proxmox_vm_action with the appropriate parameters.' };
    }

    case 'proxmox.vm.resources':
      return { host: node, cmd: `pvesh get /cluster/resources --type vm --output-format json 2>/dev/null` };

    case 'proxmox.node.resources':
      // $(hostname), not the JS-side `node` value, matching proxmox.snapshots.list's
      // pattern above — the pvesh node path must be resolved server-side by the
      // host actually running the command, not re-embedded from client input.
      return { host: node, cmd: `pvesh get /nodes/$(hostname)/status --output-format json 2>/dev/null` };

    case 'proxmox.backup.status': {
      const days = Math.min(parseInt(input.days) || 7, 30);
      // HYPERION-NEXT P9: optional limit, an integer clamped 1..1000 (default 20, unchanged).
      const limit = Math.min(1000, Math.max(1, parseInt(input.limit, 10) || 20));
      return { host: node, cmd: `pvesh get /cluster/backup --output-format json 2>/dev/null && echo '---TASKS---' && pvesh get /nodes/$(hostname)/tasks --typefilter vzdump --limit ${limit} --output-format json 2>/dev/null` };
    }

    case 'proxmox.ha.status':
      return { host: node, cmd: `pvesh get /cluster/ha/status/current --output-format json 2>/dev/null && echo '---' && pvesh get /cluster/ha/resources --output-format json 2>/dev/null` };

    default:
      return null;
  }
}

/**
 * Fleet tools (fleet.json)
 * Route to collector's own fleet API endpoints.
 */
async function executeFleetTool(toolId, input) {
  const collectorUrl = process.env.COLLECTOR_URL || 'http://localhost:9848';

  switch (toolId) {
    case 'fleet.health_matrix': {
      try {
        // quox#1062: a self-read passes the default-deny gate only with the service key (as fleet_status's
        // localApiFetch does); without it every call was a 401.
        const resp = await fetch(`${collectorUrl}/api/v1/agents`, {
          headers: process.env.INTERNAL_SERVICE_KEY ? { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY } : {},
          signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) return { success: false, error: `Fleet API ${resp.status}` };
        const data = await resp.json();
        const agents = data.agents || [];

        const warnCpu = input.warn_cpu || 80;
        const warnMem = input.warn_memory || 85;
        const warnDisk = input.warn_disk || 80;

        const hosts = agents.map(a => {
          const cpu = a.resources?.cpu?.usage_percent;
          const mem = a.resources?.memory?.usage_percent;
          // Disk is an array of mount points — find root (/) or highest usage
          const diskMounts = Array.isArray(a.resources?.disk) ? a.resources.disk : [];
          const rootDisk = diskMounts.find(d => d.mount_point === '/') || diskMounts[0];
          const disk = rootDisk?.usage_percent;
          return {
            host: a.host_id,
            ip: a.ip,
            health: a.status?.health || 'unknown',
            cpu: cpu != null ? cpu.toFixed(1) + '%' : 'n/a',
            memory: mem != null ? mem.toFixed(1) + '%' : 'n/a',
            disk: disk != null ? disk.toFixed(1) + '%' : 'n/a',
            warnings: [
              ...(cpu > warnCpu ? [`CPU ${cpu.toFixed(1)}% > ${warnCpu}%`] : []),
              ...(mem > warnMem ? [`Memory ${mem.toFixed(1)}% > ${warnMem}%`] : []),
              ...(disk > warnDisk ? [`Disk ${disk.toFixed(1)}% > ${warnDisk}%`] : [])
            ]
          };
        });

        const warnings = hosts.filter(h => h.warnings.length > 0);
        return {
          success: true,
          hosts,
          summary: {
            total: hosts.length,
            healthy: hosts.filter(h => h.health === 'healthy').length,
            warnings: warnings.length
          }
        };
      } catch (err) {
        return { success: false, error: `Fleet API unreachable: ${err.message}` };
      }
    }

    case 'fleet.execute': {
      const hosts = input.hosts;
      const command = input.command;
      if (!hosts || !command) return { success: false, error: 'Missing required fields: hosts, command' };

      // Resolve "all" to actual host list
      let targetHosts = hosts;
      if (hosts === 'all' || (Array.isArray(hosts) && hosts[0] === 'all')) {
        try {
          const resp = await fetch(`${collectorUrl}/api/v1/agents`, { signal: AbortSignal.timeout(5000) });
          // 2026-10-17: a non-OK fleet response is a failure, never an empty fleet
          if (!resp.ok) return { success: false, error: `Cannot resolve hosts: fleet list returned ${resp.status}` };
          const data = await resp.json();
          targetHosts = (data.agents || []).map(a => a.host_id).filter(Boolean);
        } catch (err) {
          return { success: false, error: `Cannot resolve hosts: ${err.message}` };
        }
        // 2026-10-17: right after a collector restart the fleet list is EMPTY (still loading). Running on zero hosts and
        // reporting success:true would say "ran everywhere" when it ran nowhere.
        if (!targetHosts.length) return { success: false, error: 'fleet_not_loaded', message: 'The fleet host list came back empty (the collector may still be loading it after a restart, or no hosts are registered), so "all" resolved to no hosts and nothing ran. Retry in a minute; if it stays empty, check `quox fleet list`.' };
      }
      if (!Array.isArray(targetHosts)) targetHosts = [targetHosts];

      // Execute via bastion on each host
      const results = await Promise.all(targetHosts.map(async (hostId) => {
        const result = await callBastion(hostId, command);
        return { host: hostId, ...result };
      }));

      return {
        success: results.every(r => r.success !== false),
        results,
        total: results.length,
        succeeded: results.filter(r => r.success !== false).length,
        failed: results.filter(r => r.success === false).length
      };
    }

    case 'fleet.compare': {
      const hosts = input.hosts;
      const compareType = input.compare_type;
      if (!hosts || !compareType) return { success: false, error: 'Missing required fields: hosts, compare_type' };

      let cmd;
      switch (compareType) {
        case 'packages': cmd = `dpkg -l 2>/dev/null | tail -n +6 | awk '{print $2, $3}' | head -200 || rpm -qa --qf '%{NAME} %{VERSION}\\n' 2>/dev/null | head -200`; break;
        case 'services': cmd = `systemctl list-units --type=service --state=running --no-pager --plain | awk '{print $1}' | head -100`; break;
        case 'config_file': {
          if (!input.config_path) return { success: false, error: 'Missing required field: config_path for config_file comparison' };
          cmd = `cat ${input.config_path} 2>/dev/null || echo 'FILE_NOT_FOUND'`;
          break;
        }
        default: return { success: false, error: `Invalid compare_type: ${compareType}` };
      }

      const results = await Promise.all((Array.isArray(hosts) ? hosts : [hosts]).map(async (hostId) => {
        const result = await callBastion(hostId, cmd);
        return { host: hostId, output: result.stdout || '' };
      }));

      return {
        success: true,
        compare_type: compareType,
        results
      };
    }

    default:
      return { success: false, error: `Unknown fleet tool: ${toolId}` };
  }
}

/**
 * Alerts tools (alerts.json)
 * Route to Alertmanager/Prometheus APIs.
 */
async function executeAlertsTool(toolId, input, ctx = {}) {
  // quox#1061: resolved per call from the ALERTMANAGER_URL platform setting
  // (org > instance > env > legacy monitoring-config.json), never env-only.
  // FND_01M6M9GA5AF135ZPF1R5THSX43: instance Alertmanager layers and the
  // instance Prometheus serve only the operator org; others get the honest
  // per-org message and no request reaches the operator's monitoring.
  const amConfig = require('./alertmanagerConfig.js');
  const am = await amConfig.resolveAlertmanagerTarget(ctx && ctx.orgId);
  const alertmanagerUrl = am.url;
  const needsProm = toolId === 'alerts.history' || toolId === 'alerts.test';
  const prom = needsProm
    ? await amConfig.resolvePrometheusTarget(ctx && ctx.orgId, { readUrl: () => process.env.PROMETHEUS_URL || '' })
    : { url: '' };
  if (prom.notConfiguredForOrg) return { success: false, error: prom.error };
  const prometheusUrl = prom.url;

  switch (toolId) {
    case 'alerts.active': {
      if (!alertmanagerUrl) return { success: false, error: am.error };
      try {
        const resp = await fetch(`${alertmanagerUrl}/api/v2/alerts?active=true`, { redirect: 'manual',
          signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) return { success: false, error: `Alertmanager returned ${resp.status}` };
        const alerts = await resp.json();
        const formatted = (Array.isArray(alerts) ? alerts : []).map(a => ({
          alertname: a.labels?.alertname,
          severity: a.labels?.severity,
          instance: a.labels?.instance,
          summary: a.annotations?.summary || a.annotations?.description,
          started_at: a.startsAt
        }));
        if (input.severity && input.severity !== 'all') {
          const filtered = formatted.filter(a => a.severity === input.severity);
          return { success: true, alerts: filtered, count: filtered.length };
        }
        return {
          success: true,
          alerts: formatted,
          summary: {
            total: formatted.length,
            critical: formatted.filter(a => a.severity === 'critical').length,
            warning: formatted.filter(a => a.severity === 'warning').length
          }
        };
      } catch (err) {
        return { success: false, error: `Alertmanager unreachable: ${err.message}` };
      }
    }

    case 'alerts.silence': {
      if (!alertmanagerUrl) return { success: false, error: am.error };
      // Same parsers and refusals as alerts_manage (toolExecutors/monitoring.js): "10m" is ten minutes, never 10 hours,
      // and matchers are real label matchers whether they come as a map, a list or a JSON string (never label "0").
      const { parseSilenceDuration, silenceMatchers, MATCHERS_ERROR } = require('./toolExecutors/monitoring.js');
      const matchers = silenceMatchers(input.matchers);
      if (!matchers) return { success: false, error: MATCHERS_ERROR };
      const durationMs = input.duration == null || input.duration === '' ? 2 * 60 * 60 * 1000 : parseSilenceDuration(input.duration);
      if (durationMs == null) {
        return { success: false, error: `Invalid duration ${JSON.stringify(String(input.duration).slice(0, 40))}: use minutes, hours or days like 10m, 2h or 1d (1 minute to 7 days).` };
      }
      const startsAt = new Date();
      const endsAt = new Date(startsAt.getTime() + durationMs);
      try {
        const resp = await fetch(`${alertmanagerUrl}/api/v2/silences`, { redirect: 'manual',
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            matchers,
            startsAt: startsAt.toISOString(),
            endsAt: endsAt.toISOString(),
            createdBy: input.created_by || 'quox',
            comment: input.comment || 'Silenced via Quox'
          }),
          signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) { const t = await resp.text(); return { success: false, error: `Silence failed: ${t}` }; }
        const result = await resp.json();
        return { success: true, silence_id: result.silenceID || result.id, ends_at: endsAt.toISOString() };
      } catch (err) {
        return { success: false, error: `Alertmanager unreachable: ${err.message}` };
      }
    }

    case 'alerts.silences': {
      if (!alertmanagerUrl) return { success: false, error: am.error };
      try {
        const resp = await fetch(`${alertmanagerUrl}/api/v2/silences`, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
        if (!resp.ok) return { success: false, error: `Alertmanager returned ${resp.status}` };
        const all = await resp.json();
        // all:true (strictly boolean) is `quox mon silences --all`: expired and pending too, each row naming its state.
        // Anything else keeps the active-only default.
        if (input.all === true) {
          const rows = (Array.isArray(all) ? all : []).map(s => ({
            id: s.id, state: s.status?.state || 'unknown', matchers: s.matchers, created_by: s.createdBy, comment: s.comment, starts_at: s.startsAt, ends_at: s.endsAt
          }));
          const by_state = {};
          for (const s of rows) by_state[s.state] = (by_state[s.state] || 0) + 1;
          return { success: true, silences: rows, count: rows.length, by_state };
        }
        const active = (Array.isArray(all) ? all : []).filter(s => s.status?.state === 'active').map(s => ({
          id: s.id, matchers: s.matchers, created_by: s.createdBy, comment: s.comment, starts_at: s.startsAt, ends_at: s.endsAt
        }));
        return { success: true, silences: active, count: active.length };
      } catch (err) {
        return { success: false, error: `Alertmanager unreachable: ${err.message}` };
      }
    }

    case 'alerts.unsilence': {
      if (!alertmanagerUrl) return { success: false, error: am.error };
      if (!input.silence_id) return { success: false, error: 'Missing required field: silence_id' };
      try {
        const resp = await fetch(`${alertmanagerUrl}/api/v2/silence/${input.silence_id}`, { redirect: 'manual',
          method: 'DELETE', signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) { const t = await resp.text(); return { success: false, error: `Unsilence failed: ${t}` }; }
        return { success: true, silence_id: input.silence_id, message: 'Silence removed' };
      } catch (err) {
        return { success: false, error: `Alertmanager unreachable: ${err.message}` };
      }
    }

    case 'alerts.history': {
      if (!prometheusUrl) return { success: false, error: 'Prometheus not configured. Set PROMETHEUS_URL.' };
      const hours = Math.min(parseInt(input.hours) || 24, 168);
      const end = new Date();
      const start = new Date(end.getTime() - hours * 60 * 60 * 1000);
      try {
        const resp = await fetch(`${prometheusUrl}/api/v1/query_range?query=ALERTS&start=${start.toISOString()}&end=${end.toISOString()}&step=60s`, {
          signal: AbortSignal.timeout(15000)
        });
        if (!resp.ok) return { success: false, error: `Prometheus returned ${resp.status}` };
        const data = await resp.json();
        const results = data.data?.result || [];
        const history = results.map(r => ({
          alertname: r.metric?.alertname, severity: r.metric?.severity, instance: r.metric?.instance, datapoints: r.values?.length || 0
        }));
        return { success: true, hours, alerts: history, count: history.length };
      } catch (err) {
        return { success: false, error: `Prometheus unreachable: ${err.message}` };
      }
    }

    case 'alerts.test': {
      if (!prometheusUrl) return { success: false, error: 'Prometheus not configured. Set PROMETHEUS_URL.' };
      if (!input.rule) return { success: false, error: 'Missing required field: rule' };
      try {
        const resp = await fetch(`${prometheusUrl}/api/v1/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `query=${encodeURIComponent(input.rule)}`,
          signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) { const t = await resp.text(); return { success: false, error: `Prometheus ${resp.status}: ${t.slice(0, 300)}` }; }
        const data = await resp.json();
        const results = data.data?.result || [];
        return {
          success: true,
          would_fire: results.length > 0,
          matching_series: results.length,
          results: results.slice(0, 20).map(r => ({ metric: r.metric, value: r.value?.[1] }))
        };
      } catch (err) {
        return { success: false, error: `Prometheus unreachable: ${err.message}` };
      }
    }

    default:
      return { success: false, error: `Unknown alerts tool: ${toolId}` };
  }
}

// NQ-KUMA P7: uptime.sla_report is backed by Uptime Kuma heartbeat history, signed and verifiable
// (lib/uptimeKuma/kumaSlaReports.js). The original honest message stays for an org with no usable Kuma credential.
const SLA_NOT_CONNECTED = 'SLA reporting requires a monitoring backend (e.g., Uptime Kuma). Not yet connected.';
const SLA_NO_CREDENTIAL_CODES = new Set(['org_required', 'not_configured', 'vault_unavailable']);
async function executeKumaSlaReport(input, ctx) {
  const orgId = ctx && ctx.orgId;
  if (!orgId) return { success: false, error: SLA_NOT_CONNECTED };
  const period = ['day', 'week', 'month', 'quarter'].includes(input.period) ? input.period : 'month';
  const slaReports = require('./uptimeKuma/kumaSlaReports');
  // Window anchored on the report module's clock (not the wall clock) so the spec and generateReport agree on "now".
  const now = new Date(slaReports.now());
  let spec;
  if (period === 'month') {
    spec = { month: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7) };
  } else {
    const days = { day: 1, week: 7, quarter: 90 }[period];
    spec = { from: new Date(now.getTime() - days * 86400000).toISOString(), to: now.toISOString() };
  }
  const out = await slaReports.generateReport(orgId, spec, { ...ctx, agentId: (ctx && ctx.agentId) || 'beacon' });
  if (!out.success) {
    if (SLA_NO_CREDENTIAL_CODES.has(out.error_code)) return { success: false, error: SLA_NOT_CONNECTED };
    return { success: false, error: out.error, error_code: out.error_code };
  }
  const r = out.report;
  return {
    success: true,
    period: r.period.label,
    report_id: out.report_id,
    report_sha256: out.report_sha256,
    trust_anchored: out.trust_anchored,
    rollup: r.rollup,
    services: r.monitors.map((m) => ({ id: m.monitor_id, name: m.name, status: m.status, uptime_pct: m.uptime_pct, outages: m.outages.count, downtime_seconds: m.outages.total_downtime_seconds })),
    verify: `quox kuma sla verify ${out.report_id}`,
  };
}

/**
 * Uptime tools (uptime.json)
 * HTTP-based service checks.
 */
async function executeUptimeTool(toolId, input, ctx) {
  switch (toolId) {
    case 'uptime.check': {
      const urls = input.urls;
      if (!urls || !Array.isArray(urls) || urls.length === 0) {
        return { success: false, error: 'Missing required field: urls (array)' };
      }
      const timeout = Math.min(parseInt(input.timeout) || 10, 30) * 1000;
      const expectedStatus = input.expected_status || 200;

      const results = await Promise.all(urls.slice(0, 20).map(async (url) => {
        const start = Date.now();
        try {
          const resp = await fetch(url, { signal: AbortSignal.timeout(timeout) });
          const latency = Date.now() - start;
          return {
            url,
            status: resp.status,
            latency_ms: latency,
            healthy: resp.status === expectedStatus
          };
        } catch (err) {
          return { url, status: 0, latency_ms: Date.now() - start, healthy: false, error: err.message };
        }
      }));

      return {
        success: true,
        results,
        summary: {
          total: results.length,
          healthy: results.filter(r => r.healthy).length,
          unhealthy: results.filter(r => !r.healthy).length
        }
      };
    }

    case 'uptime.sla_report':
      return executeKumaSlaReport(input || {}, ctx);

    case 'uptime.incidents':
      return { success: false, error: 'Incident history requires a monitoring backend. Not yet connected.' };

    case 'uptime.dependencies':
      return { success: false, error: 'Dependency checking requires a service map. Not yet connected.' };

    default:
      return { success: false, error: `Unknown uptime tool: ${toolId}` };
  }
}

// ============================================================================
// Main execute() entry point
// ============================================================================

// quox#1197: the user audit reads ONE org (the caller's verified org) from the auth service. It used to SSH to
// 'localhost' (never a Bastion host) and read every org's users with a column that does not exist.
async function executeUserAudit(input = {}, ctx = {}) {
  const orgId = ctx && ctx.orgId;
  if (!orgId) return { success: false, error_code: 'org_required', error: 'No authenticated organisation on this call, so no user audit can run.' };
  const authBase = AUTH_SERVICE_URL;
  let resp;
  try {
    resp = await fetch(`${authBase}/api/internal/orgs/${encodeURIComponent(orgId)}/user-audit`, {
      headers: { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    return { success: false, error_code: 'auth_unreachable', error: `The auth service did not answer the user audit: ${(err && err.message) || 'request failed'}` };
  }
  if (!resp.ok) return { success: false, error_code: 'auth_error', error: `The auth service answered the user audit with HTTP ${resp.status}` };
  const users = ((await resp.json()) || {}).users || [];
  const now = Number(input._now) || Date.now();
  const days = parseInt(input.check_inactive_days, 10) || 90;
  const cutoff = now - days * 86400000;
  const when = (t) => (t ? Date.parse(String(t).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(t)) ? '' : 'Z')) : NaN);
  const brief = (u) => ({ id: u.id, email: u.email, display_name: u.display_name, role: u.role, last_active_at: u.last_active_at || null });
  const inactive = users.filter((u) => { const t = when(u.last_active_at); return !Number.isFinite(t) || t < cutoff; }).map(brief);
  const locked = users.filter((u) => { const t = when(u.lockout_until); return Number.isFinite(t) && t > now; }).map((u) => ({ ...brief(u), lockout_until: u.lockout_until, failed_login_count: u.failed_login_count }));
  const out = { success: true, org_id: orgId, total_users: users.length, inactive_days: days, inactive, locked };
  if (input.check_mfa !== false) out.without_mfa = users.filter((u) => !u.mfa_enabled).map(brief);
  return out;
}


// ---------------------------------------------------------------------------
// quox/quoxbastion#27: security.permission_audit across the fleet. A fleet audit used to be one host per
// call, so one stale id (Bastion 404 "host not found") or one dead host ("no route to host") ended the
// audit, and the model fell back to a raw ssh_exec sweep that is (rightly) held for approval. The audit is
// read-only (two `find` listings, nothing written), so it stays ungated; the fleet form skips hosts that
// cannot be reached, marks each per host, and finishes for the rest.
const PERMISSION_AUDIT_MAX_HOSTS = 40;
const PERMISSION_AUDIT_CONCURRENCY = 4;
/** 'stale' = the id is not in Bastion's fleet (404); 'unreachable' = known but cannot be reached; else 'error'. */
function classifyHostFailure(errText, httpStatus) {
  const t = String(errText || '');
  if (Number(httpStatus) === 404 || /host not found|unknown host|no such host/i.test(t)) return 'stale';
  if (/no route to host|unreachable|connection (?:refused|timed out|reset)|timed? ?out|i\/o timeout|EHOSTUNREACH|ETIMEDOUT|ECONNREFUSED|offline|dial tcp/i.test(t)) return 'unreachable';
  return 'error';
}
/** The host argument as a list: a fleet id, 'a,b,c', an array, or 'all' / '*' (null = the whole fleet). */
function parseAuditHosts(hostArg) {
  const raw = Array.isArray(hostArg) ? hostArg : String(hostArg == null ? '' : hostArg).split(/[\s,]+/);
  const list = raw.map((h) => String(h).trim()).filter(Boolean);
  if (list.some((h) => /^(?:all|\*|fleet)$/i.test(h))) return null;
  return [...new Set(list)];
}
async function fleetHostIds() {
  // Bastion's own host list first (the ids it will accept); the collector's agent list when Bastion cannot say.
  if (BASTION_URL && BASTION_TOKEN) {
    try {
      const b = await fetch(`${BASTION_URL}/api/v1/hosts`, { headers: { Authorization: `Bearer ${BASTION_TOKEN}` }, signal: AbortSignal.timeout(8000) });
      if (b && b.ok) {
        const data = await b.json();
        const ids = [...new Set((data.hosts || data || []).map((h) => h && (h.id || h.host_id || h.hostname)).filter(Boolean))];
        if (ids.length) return ids;
      }
    } catch { /* fall through to the agent list */ }
  }
  const port = process.env.COLLECTOR_PORT || process.env.PORT || 9848;
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/agents`, {
    headers: process.env.INTERNAL_SERVICE_KEY ? { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY } : {},
    signal: AbortSignal.timeout(8000),
  });
  if (!r || !r.ok) throw new Error(`fleet list returned ${r && r.status}`);
  return [...new Set(((await r.json()).agents || []).map((a) => a && a.host_id).filter(Boolean))];
}
/**
 * Run runOne(host) for every host (bounded concurrency); a host that throws or fails never stops the rest.
 * runOne resolves {success, output?, error?, http_status?}. Returns per-host rows in input order.
 */
async function auditHostsSoft(hosts, runOne, concurrency = PERMISSION_AUDIT_CONCURRENCY) {
  const rows = new Array(hosts.length);
  let next = 0;
  async function worker() {
    while (next < hosts.length) {
      const i = next++;
      const host = hosts[i];
      try {
        const r = await runOne(host);
        if (r && r.skipped) rows[i] = { host, status: 'registry_down', registry_state: r.registry_state };
        else if (r && r.success !== false) rows[i] = { host, status: 'audited', output: r.output || '' };
        else rows[i] = { host, status: classifyHostFailure(r && r.error, r && r.http_status), error: String((r && r.error) || 'failed').slice(0, 300) };
      } catch (e) {
        rows[i] = { host, status: classifyHostFailure(e && e.message), error: String((e && e.message) || e).slice(0, 300) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length) }, worker));
  return rows;
}

// Registry-state pre-check for the security READ tools: a host Bastion already marks down is skipped, not connected to.
// A cost and honesty optimisation, never a gate: unreadable registry or unknown host returns null and the call proceeds.
const REGISTRY_CACHE_MS = 30000;
const REGISTRY_SKIP_TOOLS = new Set(['security.failed_logins', 'security.active_sessions', 'security.audit', 'security.certificate_check', 'security.permission_audit']);
let registryCache = null; // { at, map: Map<lowercased id, state|null> }
async function registryHostState(hostId) {
  if (!hostId || !BASTION_URL || !BASTION_TOKEN) return null;
  try {
    if (!registryCache || Date.now() - registryCache.at > REGISTRY_CACHE_MS) {
      const b = await fetch(`${BASTION_URL}/api/v1/hosts`, { headers: { Authorization: `Bearer ${BASTION_TOKEN}` }, signal: AbortSignal.timeout(5000) });
      if (!b || !b.ok) return null;
      const data = await b.json();
      const list = Array.isArray(data) ? data : (data && Array.isArray(data.hosts) ? data.hosts : null);
      if (!list) return null;
      const map = new Map();
      for (const h of list) {
        if (!h || typeof h !== 'object') continue;
        const state = require('./fleetAsk.js').bastionHostFields(h).state;
        for (const k of [h.id, h.host_id, h.hostname]) if (k) map.set(String(k).toLowerCase(), state);
      }
      registryCache = { at: Date.now(), map };
    }
    const st = registryCache.map.get(String(hostId).toLowerCase());
    return typeof st === 'string' && st ? st : null;
  } catch { return null; }
}
async function registrySkipResult(toolId, input) {
  if (!REGISTRY_SKIP_TOOLS.has(toolId)) return null;
  const host = input && input.host;
  if (!host || typeof host !== 'string' || /[\s,]/.test(host) || /^(?:all|\*|fleet)$/i.test(host)) return null;
  const state = await registryHostState(host);
  if (!state || state.toLowerCase() === 'active') return null;
  return { success: true, skipped: true, host, registry_state: state, message: `${host} is marked ${state} in the fleet registry, so it was not checked. Name it in your answer as not checked; do not retry it or fall back to ssh_exec.` };
}
// The read-only security tools that take a fleet form (host 'all' or a comma list), fanned out per host.
// security.failed_logins joined after proof security.json asked for failed logins fleet-wide and Bastion 404'd on 'all'.
const FLEET_FORM_TOOLS = new Set(['security.permission_audit', 'security.failed_logins']);
async function executePermissionAudit(input, ctx, deps = {}) {
  const toolId = deps.toolId || 'security.permission_audit';
  const hosts = parseAuditHosts(input.host);
  const isFleetForm = hosts === null || (hosts && hosts.length > 1);
  if (!isFleetForm) return null; // a single named host keeps the one-call path
  let targets = hosts;
  if (targets === null) {
    try { targets = await (deps.fleetHostIds || fleetHostIds)(); }
    catch (e) { return { success: false, error: 'fleet_list_unavailable', message: `Could not list the fleet to audit it all (${e.message}). Name the hosts to audit.` }; }
  }
  const truncated = targets.length > PERMISSION_AUDIT_MAX_HOSTS;
  targets = targets.slice(0, PERMISSION_AUDIT_MAX_HOSTS);
  if (!targets.length) return { success: false, error: 'host_required', message: 'No fleet hosts to audit.' };
  const built = buildSecurityCommand(toolId, { ...input, host: targets[0] });
  if (built.error) return { success: false, error: built.error };
  // One host at a time through the SAME single-host path (grant mint, builder, callBastion): no new call site.
  const run = deps.runOne || (async (host) => {
    const r = await module.exports.execute(toolId, { ...input, host }, ctx);
    if (r && r.skipped) return { skipped: true, registry_state: r.registry_state };
    return { success: r.success !== false, output: r.output || '', error: r.error, http_status: /Bastion returned 404/.test(String(r.error || '')) ? 404 : undefined };
  });
  const rows = await auditHostsSoft(targets, run);
  const count = (st) => rows.filter((r) => r.status === st).length;
  const audited = count('audited'), stale = count('stale'), unreachable = count('unreachable'), registryDown = count('registry_down'), errored = count('error');
  const skipped = rows.filter((r) => r.status !== 'audited').map((r) => `${r.host} (${r.status})`);
  return {
    success: audited > 0,
    tool: toolId,
    ...(toolId === 'security.permission_audit' ? { path: input.path } : {}),
    summary: { requested: targets.length, audited, stale, unreachable, registry_down: registryDown, error: errored, ...(truncated ? { truncated_at: PERMISSION_AUDIT_MAX_HOSTS } : {}) },
    hosts: rows,
    message: `Audited ${audited} of ${targets.length} host(s)${skipped.length ? `; skipped ${skipped.join(', ')}` : ''}. Skipped hosts are reported per host, not fatal: finish the report for the audited hosts and list the skipped ones. Do not fall back to ssh_exec.`,
    ...(audited === 0 ? { error: 'no_host_audited' } : {}),
  };
}

/**
 * VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: the grant_scope an approval card for this tool must carry,
 * i.e. exactly what execute() below sends to the approval-grant mint on the approved resume:
 * system.sudo_setup -> tool sudo-setup + { user } on input.host; every builder-backed tool -> its
 * built command on built.host (security.permission_audit fleet form: one entry per named host).
 * Tools that never mint here (fleet/alerts/uptime, security.user_audit, the multi-step proxmox
 * snapshot/clone) return null. Pure function of the stored input (lib/grantScope.js).
 */
function grantScopeFor(toolId, input = {}) {
  const { execEntry } = require('./grantScope.js');
  const prefix = String(toolId || '').split('.')[0];
  if (['fleet', 'alerts', 'uptime'].includes(prefix) || toolId === 'security.user_audit') return null;
  if (toolId === 'proxmox.vm.snapshot' || toolId === 'proxmox.vm.clone') return null;
  if (toolId === 'system.sudo_setup') {
    if (!input.host || typeof input.host !== 'string') return null;
    return [{ action: 'tool', tool_id: 'sudo-setup', params: { user: input.user || 'control' }, targets: [input.host], multi_use: false }];
  }
  const builders = { system: buildSystemCommand, docker: buildDockerCommand, network: buildNetworkCommand, security: buildSecurityCommand, proxmox: buildProxmoxExtCommand };
  const build = builders[prefix];
  if (!build) return null;
  const entryFor = (inp) => {
    const built = build(toolId, inp);
    if (!built || built.error) return null;
    return execEntry(built.cmd, [built.host]);
  };
  let hostsList = null;
  if (FLEET_FORM_TOOLS.has(toolId)) {
    const hosts = parseAuditHosts(input.host);
    if (hosts === null) return null; // whole-fleet form: the host list is only known at run time
    if (hosts.length > 1) hostsList = hosts.slice(0, PERMISSION_AUDIT_MAX_HOSTS);
  }
  const entries = (hostsList ? hostsList.map((h) => entryFor({ ...input, host: h })) : [entryFor(input)]);
  return entries.every(Boolean) ? entries : null;
}

const FLEET_SCOPED_PREFIXES = new Set(['fleet', 'system', 'docker', 'network', 'security']);
const FLEET_READ_TOOLS = new Set(['fleet.status', 'fleet.health_matrix']);
// P13 S3: the entity tools a bound org reads from its own Bastion.
const ORG_BASTION_READ_TOOLS = new Set(['fleet.status', 'security.failed_logins']);

module.exports = {
  async execute(toolId, input, ctx) {
    // Determine the tool category from the ID prefix
    const prefix = toolId.split('.')[0];

    // VULCAN FND_01M77BHSF3BXR7EBWZA9K06QXB: the fleet/system/docker/network/security tools run on the instance
    // operator's fleet (Bastion with the env token on a model-supplied host, or the collector's own fleet list read with
    // the service key). Same boundary as executeToolInner's host exec tools, judged on ctx.orgId only (never
    // input.org_id), before the registry is read or Bastion is called. A fleet READ answers another org with the honest
    // empty fleet; anything that runs on a host is refused. security.user_audit reads the caller's own org through auth
    // and stays open.
    // WAZ TOOLS climb 2026-11-21: a certificate check that names no fleet host (or only a local alias) runs on no fleet
    // host at all: it is the collector's own TLS handshake to the targets, public egress only (tlsProbe.js
    // assertSafeEgressHost), so it is the caller's read, not an action on the operator's fleet. It answers every org;
    // naming a real fleet host still goes through the operator boundary below.
    // VULCAN 2026-11-21: a non-operator org is held to TLS ports and a per-org rate, so the probe is never a port scanner
    // in our name; the operator org keeps any port.
    if (toolId === 'security.certificate_check' && input && (!input.host || isLocalHostAlias(input.host))) {
      const orgId = ctx && ctx.orgId;
      if (!orgId) return { success: false, error_code: 'org_required', error: 'A certificate check needs an organisation.' };
      const operator = !(await require('./operatorOnlyTools').instanceFleetActionRefusal({ orgId, userId: ctx && ctx.userId }));
      return await directCertificateCheck(input.targets, undefined, operator ? {} : { orgId, allowedPorts: TENANT_TLS_PORTS });
    }
    // HYPERION-NEXT P13 S3: fleet.status and security.failed_logins for an org with its OWN Bastion bound go to that
    // Bastion only (fleetBastion/orgFleet.js: inventory read, one server-built template, host checked against the org's
    // inventory). The operator keeps the path below; an unbound org is refused with the plain no-fleet answer; a bound
    // org whose Bastion fails gets that error, never the instance fleet.
    if (ORG_BASTION_READ_TOOLS.has(toolId)) {
      const OF = require('./fleetBastion/orgFleet.js');
      const route = await OF.orgFleetRoute({ orgId: ctx && ctx.orgId, userId: ctx && ctx.userId }, { host: input && input.host });
      if (route.kind === 'bound') {
        return toolId === 'security.failed_logins' ? OF.boundFailedLogins(route, input || {}) : OF.boundFleetStatus(route, input || {});
      }
      if (route.kind === 'refused' && toolId === 'fleet.status') return route.result;
      if (route.kind === 'refused' && route.result && route.result.no_fleet_for_org) {
        return { success: false, refused: true, no_fleet_for_org: true, error_code: 'not_fleet_operator', error: `Failed logins were not read and nothing ran: ${require('./operatorOnlyTools').NO_FLEET_MESSAGE}` };
      }
      if (route.kind === 'refused') return { refused: true, ...route.result, error_code: route.result.error_code || 'fleet_operator_unconfirmed' };
    }
    if (FLEET_SCOPED_PREFIXES.has(prefix) && toolId !== 'security.user_audit') {
      const O = require('./operatorOnlyTools');
      const who = { orgId: ctx && ctx.orgId, userId: ctx && ctx.userId };
      const refusal = FLEET_READ_TOOLS.has(toolId) ? await O.instanceFleetRefusal(who) : await O.instanceFleetActionRefusal(who);
      if (refusal) return refusal;
    }

    // Tools that don't use SSH — handle directly
    if (prefix === 'fleet') {
      return executeFleetTool(toolId, input);
    }
    if (prefix === 'alerts') {
      return executeAlertsTool(toolId, input, ctx);
    }
    if (prefix === 'uptime') {
      return executeUptimeTool(toolId, input, ctx);
    }
    if (toolId === 'security.user_audit') {
      return executeUserAudit(input, ctx);
    }
    {
      const skip = await registrySkipResult(toolId, input);
      if (skip) return skip;
    }
    if (FLEET_FORM_TOOLS.has(toolId)) {
      const fleet = await executePermissionAudit(input, ctx, { toolId });
      if (fleet) return fleet;
    }

    // VULCAN FND_01M6QA1BS34DXKGEZH23EXAYTD: the proxmox.* tools reach the instance cluster (Bastion, env token).
    // Same boundary as executeToolInner, judged on ctx.orgId only (never a model-supplied input.org_id).
    if (prefix === 'proxmox') {
      const proxmoxRefusal = await require('./operatorOnlyTools').instanceProxmoxRefusal(toolId, input || {}, { orgId: ctx && ctx.orgId, userId: ctx && ctx.userId });
      if (proxmoxRefusal) return proxmoxRefusal;
    }

    // Proxmox golden-clone tools — multi-step (template-flag lookup + act),
    // so they bypass the generic single-command build+execute flow below.
    // Real Proxmox calls only happen here, AFTER withApprovalGate resolves
    // (both are requiresApproval:true in proxmox-extended.json).
    if (toolId === 'proxmox.vm.snapshot') {
      return proxmoxVmSnapshot(callBastion, input);
    }
    if (toolId === 'proxmox.vm.clone') {
      return proxmoxVmClone(callBastion, input);
    }

    // system.sudo_setup proxies to Bastion's own native sudo-setup tool
    // (visudo-validated) via /api/v1/tools/run, not a raw SSH command.
    // BASTION-CRED Phase 2: when the day-2 user itself has no sudo (Bastion
    // reports the exact sentinel `sudo_password_required`), fall back to the
    // host's linked bootstrap credential: grant NOPASSWD directly, verify via
    // the day-2 path, then revoke the bootstrap credential. This whole tool
    // is behind requiresApproval, so the fallback runs only inside an
    // already-approved call.
    if (toolId === 'system.sudo_setup') {
      if (!input.host) return { success: false, error: 'Missing required field: host' };
      const user = input.user || 'control';
      // TRUST-PROOF: fail-closed grant mint (see mintGrantForCtx) binding
      // this exact tool+params+target to the approved HITL item.
      let sudoSetupGrant;
      try {
        sudoSetupGrant = await mintGrantForCtx(ctx, {
          action: 'tool',
          toolId: 'sudo-setup',
          params: { user },
          targets: [input.host],
        });
      } catch (err) {
        if (err && err.code === 'grant_mint_failed') return { success: false, error: err.message };
        throw err;
      }
      const result = await callBastionToolRun('sudo-setup', input.host, { user }, sudoSetupGrant);
      if (result.success || !isSudoPasswordFailure(result)) return result;

      const orgId = (ctx && ctx.orgId) || input.org_id || null;
      if (!orgId) {
        return {
          ...result,
          fallback: 'Bootstrap-credential fallback unavailable: no org context on this call.',
        };
      }
      console.log(`[BastionSSH] sudo-setup hit sudo_password_required on ${input.host}, trying bootstrap-credential fallback`);
      const fb = await grantNopasswdViaBootstrap({ hostId: input.host, orgId, user });
      if (!fb.success) {
        return {
          success: false,
          error: `sudo_password_required, and bootstrap fallback failed (${fb.code}): ${fb.detail}`,
          steps: fb.steps,
        };
      }
      return { success: true, output: fb.detail, fallback_used: 'bootstrap_credential', steps: fb.steps };
    }

    // SSH-based tools — build command and execute via bastion
    // QUOXTRUST FND_..SK5C (shell-injection): validate EVERY model-supplied field that any builder
    // below interpolates into the shell command, BEFORE the command is built or a grant is minted.
    // Positive allowlist per field kind (lib/shellSafe.js); refuse (never escape) on violation.
    // This is the single choke for all five builder families — the same discipline applied to the
    // native executors (SGFV/SHGH), now on this parallel bastion_ssh code path. The raw-exec tools
    // (fleet.execute / *.execute, input.command) are handled elsewhere and are approval-gated.
    const _scalarKinds = {
      container: 'container', container_id: 'container', since: 'since', grep: 'grep',
      path: 'path', unit: 'unit', priority: 'priority', user: 'user',
      target: 'host', domain: 'host', node: 'host',
      dns_type: 'dnsrr', dnsType: 'dnsrr', vmid: 'vmid', org_id: 'orgid', db_path: 'path',
      // VULCAN FND_01M76M7K96ATN0HMCZCDHE6ZBG: network.connections `grep ':<port>'`, the traceroute/mtr fallback's
      // `echo "... on <host>"` (host = input.host || input.source) and service_restart's `systemctl restart <service>`.
      // test/bastionBuilderFieldsInjection.test.js scans every builder's input.<field> so a new field cannot skip this.
      port: 'port', host: 'host', source: 'host', service: 'unit',
    };
    for (const [field, kind] of Object.entries(_scalarKinds)) {
      if (!isSafeShellArg(kind, input[field])) {
        return { success: false, error: `invalid_${field}`, detail: `bastion_ssh: ${field} contains characters not allowed in a shell argument (injection guard)` };
      }
    }
    const _arrayChecks = [['ports', 'port'], ['targets', 'host'], ['eventTypes', 'eventtype']];
    for (const [field, kind] of _arrayChecks) {
      const v = input[field];
      const arr = Array.isArray(v) ? v : (v != null ? [v] : []);
      for (const el of arr) {
        if (!isSafeShellArg(kind, String(el))) {
          return { success: false, error: `invalid_${field}`, detail: `bastion_ssh: ${field} entries contain characters not allowed in a shell argument (injection guard)` };
        }
      }
    }

    // DEVFLEET-A2: Proxmox read tools go over the REST API (vault token) first;
    // raw Bastion `pvesh` always 403s with approval_required. Falls through to
    // the unchanged pvesh path only when the REST API is not configured.
    let restError = null;
    if (prefix === 'proxmox') {
      const restResult = await proxmoxExtRest(toolId, input, { orgId: (ctx && ctx.orgId) || input.org_id || null, onFallback: (note) => { restError = note; } });
      if (restResult) return restResult;
    }

    let built = null;

    switch (prefix) {
      case 'system':
        built = buildSystemCommand(toolId, input);
        break;
      case 'docker':
        built = buildDockerCommand(toolId, input);
        break;
      case 'network':
        built = buildNetworkCommand(toolId, input);
        break;
      case 'security':
        built = buildSecurityCommand(toolId, input);
        break;
      case 'proxmox':
        built = buildProxmoxExtCommand(toolId, input);
        break;
      default:
        return { success: false, error: `Bastion SSH executor: no handler for tool category '${prefix}' (toolId: ${toolId})` };
    }

    if (!built) {
      return { success: false, error: `Bastion SSH executor: unrecognised tool '${toolId}'` };
    }

    // Check for validation errors from the builder
    if (built.error) {
      return { success: false, error: built.error };
    }

    // TOOL-FAILS: certificate_check with no fleet host (or one Bastion does not know) probes the targets over TLS from
    // the collector instead of failing on a borrowed host.
    if (toolId === 'security.certificate_check' && (!input.host || isLocalHostAlias(input.host))) {
      return await directCertificateCheck(input.targets);
    }

    // TRUST-PROOF: fail-closed grant mint (see mintGrantForCtx) binding
    // this exact command+target to the approved HITL item.
    let execGrant;
    try {
      execGrant = await mintGrantForCtx(ctx, {
        action: 'exec',
        command: built.cmd,
        targets: [built.host],
      });
    } catch (err) {
      if (err && err.code === 'grant_mint_failed') return { success: false, error: err.message };
      throw err;
    }

    // DEVFLEET-BUILTINS: docker READ tools go through the docker-read builtin first; the raw
    // command runs only if Bastion does not know the tool. Writes (restart, prune) stay raw.
    const safeRead = prefix === 'docker' ? dockerReadBuiltinFor(toolId, input) : null;
    const result = safeRead
      ? await runSafeRead('docker-read', built.host, safeRead.params,
          () => callBastion(built.host, built.cmd, execGrant, built.timeoutMs), { convert: safeRead.convert, fallbackWhen: safeRead.fallbackWhen })
      : await callBastion(built.host, built.cmd, execGrant, built.timeoutMs);

    if (toolId === 'security.certificate_check' && result.success === false && /host not found|Bastion returned 404/i.test(String(result.error || ''))) {
      return await directCertificateCheck(input.targets);
    }
    // quoxbastion#27: ONE stale (404) or unreachable host in a permission audit is a per-host skip, not a failed tool:
    // the model audits the other hosts instead of falling back to a shell sweep. Not audited, and said so.
    if (toolId === 'security.permission_audit' && result.success === false) {
      const hs = classifyHostFailure(result.error, /Bastion returned 404/.test(String(result.error || '')) ? 404 : undefined);
      if (hs === 'stale' || hs === 'unreachable') {
        return { success: true, audited: false, host: built.host, tool: toolId, host_status: hs, skipped: true, output: '', error_detail: String(result.error).slice(0, 300),
          message: `Host ${built.host} is ${hs} and was NOT audited. Continue with the other hosts and list this one as ${hs} in the report; do not use ssh_exec.` };
      }
    }
    // Return raw result with context
    return okResult(built, {
      success: result.success !== false,
      host: built.host,
      tool: toolId,
      output: result.stdout || result.output || '',
      stderr: result.stderr || '',
      exit_code: result.exit_code,
      duration_ms: result.duration_ms,
      ...(restError ? { rest_error: restError } : {}),
      ...(result.error && result.success === false ? { error: result.error } : {}),
      ...(toolId === 'security.permission_audit' && result.success === false ? { host_status: classifyHostFailure(result.error, /Bastion returned 404/.test(String(result.error || '')) ? 404 : undefined) } : {})
    });
  }
};

const TENANT_TLS_PORTS = Object.freeze([443, 8443, 465, 587, 993, 995, 636]);
const CERT_RATE_PER_MIN = 30;
const _certRate = new Map(); // orgId -> timestamps (ms) of targets probed in the last minute
function certRateTake(orgId, n, now = Date.now()) {
  // Bounded: drop every org whose last probe is over a minute old (VULCAN 2026-11-21).
  for (const [k, ts] of _certRate) if (!ts.length || now - ts[ts.length - 1] >= 60000) _certRate.delete(k);
  const recent = (_certRate.get(orgId) || []).filter((t) => now - t < 60000);
  if (recent.length + n > CERT_RATE_PER_MIN) { if (recent.length) _certRate.set(orgId, recent); return false; }
  for (let i = 0; i < n; i++) recent.push(now);
  _certRate.set(orgId, recent);
  return true;
}

async function directCertificateCheck(targets, probe = require('./tlsProbe.js').probeTls, { orgId = null, allowedPorts = null } = {}) {
  probe = probe || require('./tlsProbe.js').probeTls;
  const list = (Array.isArray(targets) ? targets : []).slice(0, 10).map(String);
  if (!list.length) return { success: false, error: 'Missing required field: targets' };
  if (allowedPorts) {
    const bad = list.filter((t) => { const p = t.includes(':') ? parseInt(t.split(':')[1], 10) : 443; return !allowedPorts.includes(p); });
    if (bad.length) return { success: false, error_code: 'port_not_allowed', error: `Certificate checks from this organisation can use TLS ports ${allowedPorts.join(', ')} only; refused: ${bad.join(', ')}. Nothing was probed.` };
    if (!certRateTake(orgId, list.length)) return { success: false, error_code: 'rate_limited', error: `At most ${CERT_RATE_PER_MIN} certificate targets a minute per organisation. Nothing was probed; try again in a minute.` };
  }
  const certificates = [];
  for (const t of list) {
    const [domain, port] = t.includes(':') ? t.split(':') : [t, '443'];
    const r = await probe(domain, { port: parseInt(port, 10) || 443 });
    certificates.push(r.success ? r.certificate : { domain, error: r.error, message: r.message });
  }
  const output = certificates.map((c) => c.error ? `=== ${c.domain} ===\nERROR: ${c.message || c.error}`
    : `=== ${c.domain} ===\nnotAfter=${c.notAfter}\ndaysUntilExpiry=${c.daysUntilExpiry}\nsubject=${c.subject || ''}\nissuer=${c.issuer || ''}`).join('\n');
  return { success: certificates.some((c) => !c.error), tool: 'security.certificate_check', checked_from: 'collector', certificates, output,
    ...(certificates.every((c) => c.error) ? { error: certificates.map((c) => `${c.domain}: ${c.message || c.error}`).join('; ') } : {}) };
}

/** A builder may name exit codes that are an answer, not a failure (systemctl status exits 3 for a failed unit). */
function okResult(built, out) {
  if (out.success === false && built && Array.isArray(built.okExitCodes) && built.okExitCodes.includes(out.exit_code)) {
    const { error, ...rest } = out;
    return { ...rest, success: true };
  }
  return out;
}

// Test-only surface (bastionGrantFailClosed.test.js pins the fail-closed
// mint semantics without driving a full executor call).
module.exports.grantScopeFor = grantScopeFor;
module.exports._internal = { _certRateSize: () => _certRate.size, certRateTake, registryHostState, registrySkipResult, _resetRegistryCache: () => { registryCache = null; }, okResult, buildNetworkCommand, buildSecurityCommand, buildDockerCommand, hostRequiredResult, executeFleetTool, classifyHostFailure, parseAuditHosts, auditHostsSoft, executePermissionAudit, buildSystemCommand, buildProxmoxExtCommand, callBastion, callBastionToolRun, mintGrantForCtx, mintApprovalGrant, mintEngagementGrant, mintStandingGrant, standingMintRetry };
