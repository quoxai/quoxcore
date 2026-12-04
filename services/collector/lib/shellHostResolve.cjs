'use strict';
/**
 * Owner card 01K7GNM0DR0PQF4SRB7R1RR1P1 (option a, 2026-11-15): builders may SSH from the web terminal to their OWN
 * org's hosts. resolveHostForShell read the instance Bastion registry with the server token, so any host id resolved
 * for any caller. This resolves a host ONLY when it belongs to the caller's org.
 *
 * Host ownership is the rule the fleet doors already use (lib/operatorOnlyTools.js instanceOperatorVerdict, also behind
 * /api/v1/fleet/hosts and the Bastion proxy): the instance Bastion registry belongs to the instance operator's org
 * (instance_config fleet.operator_org_id) or an instance admin. Bastion hosts carry no org of their own, so another
 * org has no hosts in it. The caller's org and user come from the verified JWT (the upgrade gate), never the request.
 *
 * Another org's host and an unknown host throw the SAME ShellHostNotAvailableError (no existence oracle): the registry
 * is not asked at all for another org, and its status and body never reach the caller.
 *
 * DEVSUITE-TERMINAL P13 (VULCAN conditions), on top of the operator check, which stays:
 *   (b) "orgless Bastion host = operator" is gone. A host resolves only when it is on the caller org's explicit
 *       allowlist (lib/shellSshPolicy.cjs, org_platform_settings); not listed = not available, registry not asked.
 *   (a) authorizeBastionHostForShell: the Bastion host (ip === deps.bastionIp) passes only for the instance owner
 *       (deps.isInstanceOwner, given the gate-verified org, user and role); anyone else gets the same error.
 *   (c) the pinned host key comes from the allowlist entry only; anything the registry sends under those names is
 *       dropped. The returned host carries pinnedHostKey and bastionKeyAuthorized for spawnShellPty.
 */

class ShellHostNotAvailableError extends Error {
  constructor(hostId) {
    super(`Host "${hostId}" is not one of this organisation's hosts.`);
    this.name = 'ShellHostNotAvailableError';
    this.code = 'host_not_available';
  }
}

async function resolveOrgHostForShell(hostId, { orgId, userId } = {}, deps = {}) {
  const { bastionUrl, bastionToken, operatorVerdict, readAllowlist } = deps;
  const doFetch = deps.fetch;
  if (!bastionUrl) throw new Error('Bastion shell access is unavailable on this installation.');

  let verdict;
  try {
    verdict = await operatorVerdict({ orgId: orgId || null, userId: userId || null });
  } catch {
    verdict = { verdict: 'unconfirmed' };
  }
  const v = verdict && verdict.verdict;
  // Host-independent refusals: an unconfirmable check says so (it does not depend on the host asked for).
  if (v === 'unconfirmed') throw new Error("Could not confirm this organisation's hosts (auth did not answer), so no host was resolved.");
  if (v !== 'operator') throw new ShellHostNotAvailableError(hostId);

  // (b) the caller org's own explicit allowlist; no reader or a failing read resolves nothing.
  if (typeof readAllowlist !== 'function') throw new Error("This organisation's SSH host list is unavailable, so no host was resolved.");
  let allowlist;
  try {
    allowlist = await readAllowlist(orgId || null);
  } catch {
    throw new Error("Could not read this organisation's SSH host list, so no host was resolved.");
  }
  const entry = allowlist && typeof allowlist.get === 'function' ? allowlist.get(hostId) : undefined;
  if (!entry) throw new ShellHostNotAvailableError(hostId);

  let resp;
  try {
    resp = await doFetch(`${bastionUrl}/api/v1/hosts/${encodeURIComponent(hostId)}`, {
      headers: { 'Authorization': `Bearer ${bastionToken}`, 'Content-Type': 'application/json' },
    });
  } catch {
    throw new Error('Bastion could not be reached, so no host was resolved.');
  }
  if (!resp || !resp.ok) {
    console.warn(`[Shell] host "${hostId}" not resolved (bastion ${resp ? resp.status : 'no response'})`);
    throw new ShellHostNotAvailableError(hostId);
  }
  let host;
  try { host = await resp.json(); } catch { host = null; }
  if (!host || typeof host.ip !== 'string' || !host.ip) throw new ShellHostNotAvailableError(hostId);

  // (c) only the org allowlist pins; never trust the registry for these fields. (a) is a separate step, below:
  // nothing is key-authorised until authorizeBastionHostForShell says so.
  return { ...host, pinnedHostKey: entry.hostKey || null, bastionKeyAuthorized: false };
}

/**
 * (a) The Bastion host (ip === deps.bastionIp) is the instance owner's only: anyone else gets the same
 * ShellHostNotAvailableError as an unknown host. ctx is the gate-verified JWT (org, user, role). Run on the host
 * resolveOrgHostForShell returned, in the same error path. A non-Bastion host passes through, never key-authorised.
 */
async function authorizeBastionHostForShell(hostId, host, { orgId, userId, role } = {}, deps = {}) {
  const { bastionIp, isInstanceOwner } = deps;
  if (!host || typeof host.ip !== 'string') throw new ShellHostNotAvailableError(hostId);
  const isBastion = !!bastionIp && host.ip === bastionIp;
  if (!isBastion) return { ...host, bastionKeyAuthorized: false };
  let owner = false;
  try {
    owner = typeof isInstanceOwner === 'function' && (await isInstanceOwner({ orgId: orgId || null, userId: userId || null, role: role || null })) === true;
  } catch {
    owner = false;
  }
  if (!owner) throw new ShellHostNotAvailableError(hostId);
  return { ...host, bastionKeyAuthorized: true };
}

module.exports = { resolveOrgHostForShell, authorizeBastionHostForShell, ShellHostNotAvailableError };
