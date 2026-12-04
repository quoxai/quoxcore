'use strict';

/**
 * VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: the grant_scope an approval card carries.
 *
 * Auth's approval-grant mint signs a Bastion grant ONLY for what the approved card's
 * payload.grant_scope names (services/auth/lib/approvalGrantScope.js). The scope is
 * written when the card is filed (approvalGate.createApprovalRequest) and MUST be a
 * pure function of the stored input the card renders, so what the human approved and
 * what can be signed are the same thing. Each tool that mints on its approved resume
 * registers a provider here, next to the code that builds its command:
 *   ssh_exec, docker_fleet_container_action, proxmox_vm_action  (agentTools.js)
 *   bastion_ssh entity tools                                     (entityToolLoader.js via
 *                                                                 bastionSshExecutor.grantScopeFor)
 *   wazuh credential / hook install                              (their own modules)
 * A tool with no provider files a card with no scope, and auth refuses to mint for it.
 *
 * Entry shape: { action: 'exec'|'tool', targets: [host ids], commands?: [exact],
 *   command_sha256s?: [hex], stdin_sha256?: hex, stdin_unbound?: true, tool_id?, params?,
 *   multi_use: boolean }
 */

const crypto = require('crypto');

const providers = new Map();

function registerGrantScopeProvider(toolName, fn) {
  if (typeof toolName === 'string' && toolName && typeof fn === 'function') providers.set(toolName, fn);
}

/** The scope for a card, or null (no provider, or the input cannot mint). Never throws. */
function grantScopeFor(toolName, input) {
  const fn = providers.get(toolName);
  if (!fn) return null;
  try {
    const scope = fn(input && typeof input === 'object' ? input : {});
    return Array.isArray(scope) && scope.length > 0 ? scope : null;
  } catch (err) {
    console.warn(`[grantScope] provider for ${toolName} threw (card filed without a grant_scope, so it cannot mint): ${err && err.message}`);
    return null;
  }
}

function execEntry(command, targets, extra = {}) {
  if (typeof command !== 'string' || !command) return null;
  if (!Array.isArray(targets) || targets.length === 0 || !targets.every((t) => typeof t === 'string' && t)) return null;
  return { action: 'exec', commands: [command], ...extra, targets: [...targets], multi_use: false };
}

function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

function fenceFor(text) {
  const runs = String(text).match(/`+/g) || [];
  const longest = runs.reduce((m, r) => Math.max(m, r.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * The scope as the human reads it on the card: every command (verbatim) and every host,
 * or for a hashed scope (pack install) how many commands on which host. Appended to the
 * card body so what the approval lets Bastion run is on the card, not only in the payload.
 */
function renderGrantScopeMarkdown(scope) {
  if (!Array.isArray(scope) || scope.length === 0) return '';
  const lines = ['', '', '**Approving lets Bastion run exactly this, nothing else:**'];
  for (const e of scope) {
    const hosts = (e.targets || []).map((t) => `\`${t}\``).join(', ');
    const once = e.multi_use ? '' : ' (once)';
    if (e.action === 'tool') {
      const params = Object.keys(e.params || {}).sort().map((k) => `${k}=${e.params[k]}`).join(', ');
      lines.push(`- Bastion tool \`${e.tool_id}\`${params ? ` (${params})` : ''} on ${hosts}${once}`);
      continue;
    }
    for (const c of e.commands || []) {
      const f = fenceFor(c);
      lines.push(`- on ${hosts}${once}:`, `${f}`, c, `${f}`);
    }
    if (Array.isArray(e.command_sha256s) && e.command_sha256s.length) {
      lines.push(`- ${e.command_sha256s.length} commands on ${hosts}, each at most once (the install steps described above, bound by their sha256)`);
    }
  }
  return lines.join('\n');
}

module.exports = { registerGrantScopeProvider, grantScopeFor, execEntry, sha256Hex, renderGrantScopeMarkdown, _providers: providers };
