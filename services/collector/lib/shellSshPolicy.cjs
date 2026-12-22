'use strict';
/**
 * DEVSUITE-TERMINAL P13: VULCAN's conditions for web terminal SSH, as small testable rules. They are the gate any
 * later proposal to widen SSH to builders must stand on; the role rule itself (lib/shellWsGate.cjs) is unchanged.
 *
 *   (a) isInstanceOwner: key-based SSH to the Bastion host is for the INSTANCE OWNER only, the owner of the instance
 *       operator org (instance_config fleet.operator_org_id). Decided from the gate-verified JWT, never the request.
 *       An instance admin who is not that owner does not qualify. Anything unconfirmable is "no".
 *   (b) the per-org SSH host allowlist: org_platform_settings row (org_id, SSH_HOST_ALLOWLIST_KEY), org-scoped and
 *       server-side. It is deliberately NOT a platformCapabilities 'user' flag, so the generic org flags PATCH route
 *       can never write it: a tenant admin must not be able to list the instance's hosts for their own org.
 *       Value: JSON array of { host_id, host_key } where host_key is the pinned OpenSSH public host key.
 *   (c) pinned host keys: StrictHostKeyChecking=yes against a known_hosts file the collector writes from the
 *       allowlist's host_key, in a runtime dir (never ~/.ssh). No valid pinned key = no connection.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { assertNotProtected } = require('./protectedHosts.js');

const SSH_HOST_ALLOWLIST_KEY = 'webterm.ssh_host_allowlist';

// ---------------------------------------------------------------- (a)

function isInstanceOwner({ role, orgId } = {}, operatorOrgId) {
  if (!operatorOrgId || typeof operatorOrgId !== 'string') return false;
  if (!orgId || typeof orgId !== 'string') return false;
  return role === 'owner' && orgId === operatorOrgId;
}

// ---------------------------------------------------------------- (b)

/** Raw setting value -> Map<host_id, { hostKey }>. Anything unreadable is an empty list (fail closed). */
function parseSshHostAllowlist(raw) {
  const out = new Map();
  if (typeof raw !== 'string' || !raw) return out;
  let list;
  try { list = JSON.parse(raw); } catch { return out; }
  if (!Array.isArray(list)) return out;
  for (const e of list) {
    if (!e || typeof e !== 'object' || typeof e.host_id !== 'string' || !e.host_id) continue;
    out.set(e.host_id, { hostKey: typeof e.host_key === 'string' && e.host_key ? e.host_key : null });
  }
  return out;
}

/** The caller org's own allowlist. Throws only if the store itself throws (the resolver then refuses). */
function readOrgSshHostAllowlist(db, orgId) {
  if (!db || !orgId) return new Map();
  const row = db.prepare('SELECT value FROM org_platform_settings WHERE org_id = ? AND key = ?').get(orgId, SSH_HOST_ALLOWLIST_KEY);
  return parseSshHostAllowlist(row ? row.value : undefined);
}

/**
 * The write side (PUT/DELETE /terminal/webterm/ssh-hosts, lib/sshHostAllowlistRoutes.cjs). Writes the same
 * org_platform_settings row the resolver reads and appends an org_platform_settings_history row, in one transaction.
 * hostKey must already be validated (validatePinnedHostKey). Returns the stored entry list.
 */
function writeOrgSshHostAllowlist(db, orgId, mutate, actor = {}) {
  if (!db || !orgId) throw new Error('SSH host allowlist storage is not available');
  const { appendSettingsHistory } = require('./platformSettingsStore.js');
  const tx = db.transaction(() => {
    const row = db.prepare('SELECT value FROM org_platform_settings WHERE org_id = ? AND key = ?').get(orgId, SSH_HOST_ALLOWLIST_KEY);
    const before = parseSshHostAllowlist(row ? row.value : undefined);
    const after = mutate(new Map(before));
    if (!after) return null;
    const entries = [...after.entries()].map(([host_id, e]) => ({ host_id, host_key: e.hostKey || null }));
    const value = JSON.stringify(entries);
    db.prepare(`
      INSERT INTO org_platform_settings (org_id, key, value, updated_at, updated_by)
      VALUES (?, ?, ?, datetime('now'), ?)
      ON CONFLICT(org_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
    `).run(orgId, SSH_HOST_ALLOWLIST_KEY, value, actor.actorId || null);
    appendSettingsHistory(db, {
      org_id: orgId, key: SSH_HOST_ALLOWLIST_KEY, old_value: row ? row.value : null, new_value: value,
      actor_id: actor.actorId || 'unknown', actor_label: actor.actorLabel || actor.actorId || null, actor_source: actor.actorSource || 'api',
    });
    return entries;
  });
  return tx();
}

function pinOrgSshHost(db, orgId, hostId, hostKey, actor) {
  return writeOrgSshHostAllowlist(db, orgId, (m) => { m.set(hostId, { hostKey }); return m; }, actor);
}

/** null when the host was not on the list (nothing written). */
function unpinOrgSshHost(db, orgId, hostId, actor) {
  return writeOrgSshHostAllowlist(db, orgId, (m) => (m.delete(hostId) ? m : null), actor);
}

// ---------------------------------------------------------------- (c)

const HOST_KEY_TYPES = new Set([
  'ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com',
]);

/** "<type> <base64> [comment]" -> "<type> <base64>", or null. One line, known type, base64 body only. */
function validatePinnedHostKey(k) {
  if (typeof k !== 'string' || !k) return null;
  if (/[\r\n\0]/.test(k)) return null;
  const parts = k.trim().split(/[ \t]+/);
  if (parts.length < 2) return null;
  const [type, body] = parts;
  if (!HOST_KEY_TYPES.has(type)) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null;
  return `${type} ${body}`;
}

const SAFE_IP = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*)$/;

/** The one known_hosts line for this host: "ip key", or "[ip]:port key" off port 22. Throws on anything unsafe. */
function pinnedKnownHostsLine(hostInfo, hostKey) {
  const ip = hostInfo && hostInfo.ip;
  if (typeof ip !== 'string' || !SAFE_IP.test(ip)) throw new Error('Host address is not a plain IP, so it cannot be pinned.');
  const key = validatePinnedHostKey(hostKey);
  if (!key) throw new Error('This host has no valid pinned host key, so the web terminal will not connect to it.');
  const port = Number((hostInfo.ssh && hostInfo.ssh.port) || 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Host SSH port is invalid.');
  return port === 22 ? `${ip} ${key}` : `[${ip}]:${port} ${key}`;
}

const DEFAULT_KNOWN_HOSTS_DIR = () => path.join(os.tmpdir(), 'quox-shell-known-hosts');

/** Writes content to <dir>/<sha256(content)><suffix> (0600, dir 0700) and returns the path. Content-addressed. */
function writePinnedFile(content, { dir, suffix = '' } = {}) {
  const d = dir || DEFAULT_KNOWN_HOSTS_DIR();
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.chmodSync(d, 0o700);
  const name = crypto.createHash('sha256').update(content).digest('hex').slice(0, 32);
  const file = path.join(d, `${name}${suffix}`);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${content}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

/** Writes the pinned line(s) to <dir>/<sha256(line)> (0600, dir 0700) and returns the path. Content-addressed. */
function writePinnedKnownHosts(line, { dir } = {}) {
  return writePinnedFile(line, { dir });
}

/**
 * ssh argv for a resolved host. hostInfo comes from resolveOrgHostForShell: pinnedHostKey from the org allowlist,
 * bastionKeyAuthorized only for the instance owner. bastionKeyPath is a function so the key is never even located
 * for a caller who may not use it.
 */
function buildShellSshArgs({ hostInfo, bastionIp, bastionKeyPath, writeKnownHosts = writePinnedKnownHosts } = {}) {
  if (!hostInfo || typeof hostInfo.ip !== 'string') throw new Error('No host to connect to.');
  const isBastion = !!bastionIp && hostInfo.ip === bastionIp;
  if (isBastion && hostInfo.bastionKeyAuthorized !== true) {
    throw new Error('This host is not available to you.');
  }
  if (!validatePinnedHostKey(hostInfo.pinnedHostKey)) {
    throw new Error('This host has no valid pinned host key on your organisation\'s SSH allowlist, so the web terminal will not connect to it (no trust on first use).');
  }
  // PROTECTED-HOSTS: ssh connects only to a server holding the pinned key (StrictHostKeyChecking=yes), so a protected
  // pinned key, or a protected address, is refused here, before any connection. Unreadable list: refused too.
  assertNotProtected({ hostKey: hostInfo.pinnedHostKey, ip: hostInfo.ip, hostname: hostInfo.id || hostInfo.hostId }, 'ssh');
  const line = pinnedKnownHostsLine(hostInfo, hostInfo.pinnedHostKey);
  const knownHostsPath = writeKnownHosts(line);
  const sshUser = (hostInfo.ssh && hostInfo.ssh.user) || 'control';
  const sshPort = String((hostInfo.ssh && hostInfo.ssh.port) || 22);
  return [
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${knownHostsPath}`,
    '-o', 'GlobalKnownHostsFile=/dev/null',
    '-o', 'UpdateHostKeys=no',
    '-o', 'ServerAliveInterval=30',
    ...(isBastion
      ? ['-i', bastionKeyPath()]
      : ['-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=password']),
    '-p', sshPort,
    `${sshUser}@${hostInfo.ip}`,
  ];
}

// ---------------------------------------------------------------- operator tools (FND_01M7NWZ6NF3Z2J7P28YGAQS92P)
//
// The collector's own operator SSH paths (lib/bastionCheck.js, the wazuh agent-status route, lib/wazuhWrites.js
// deploy) verify every hop against the same pinned keys: the INSTANCE OPERATOR org's allowlist (instance_config
// fleet.operator_org_id), since these are operator tools reaching the instance fleet. No pinned key = no connection.

/**
 * deps: resolveOperatorOrg() -> org id, readAllowlist(org) -> Map (parseSshHostAllowlist shape),
 * ipToHostId(ip) -> registry host id (or the ip back). Returns lookup({ ip, hostId }) -> pinned key or null.
 * Throws when the operator org or its allowlist cannot be read (the caller refuses).
 */
function createOperatorPinnedKeyLookup({ resolveOperatorOrg, readAllowlist, ipToHostId } = {}) {
  return async function operatorPinnedKeyFor({ ip, hostId } = {}) {
    let op;
    try { op = typeof resolveOperatorOrg === 'function' ? await resolveOperatorOrg() : undefined; } catch { op = undefined; }
    if (!op || typeof op !== 'string') throw new Error('The instance operator org could not be confirmed, so no pinned host key was read.');
    let allow;
    try { allow = await readAllowlist(op); } catch { allow = null; }
    if (!allow || typeof allow.get !== 'function') throw new Error('The operator org SSH host list could not be read, so no pinned host key was read.');
    const ids = [];
    if (typeof hostId === 'string' && hostId) ids.push(hostId);
    if (typeof ip === 'string' && ip && typeof ipToHostId === 'function') {
      let viaRegistry = null;
      try { viaRegistry = await ipToHostId(ip); } catch { viaRegistry = null; }
      if (typeof viaRegistry === 'string' && viaRegistry) ids.push(viaRegistry);
    }
    if (typeof ip === 'string' && ip) ids.push(ip);
    for (const id of ids) {
      const e = allow.get(id);
      const key = e && validatePinnedHostKey(e.hostKey);
      if (key) return key;
    }
    return null;
  };
}

const SAFE_SSH_USER = /^[a-z_][a-z0-9_-]{0,31}$/;
const SAFE_PIN_PATH = /^[A-Za-z0-9._/-]+$/;

/**
 * ssh argv (without the remote command) for an operator tool: target, and optionally ONE jump host (the bastion) via
 * ProxyJump, so both hop keys verify LOCALLY. Each hop: { ip, port, user, hostKey }. The pinning rides in a -F
 * config as well as -o, because ssh passes -F (not -o) to the jump hop's own ssh. Either hop without a valid
 * pinned key throws before anything is written.
 */
function buildPinnedOperatorSshArgs({ target, jump, connectTimeoutSec, batchMode = false, identityFile, dir } = {}) {
  const hops = jump ? [jump, target] : [target];
  for (const h of hops) {
    if (!h || typeof h.ip !== 'string') throw new Error('No host to connect to.');
    if (!validatePinnedHostKey(h.hostKey)) {
      throw new Error(`${h.ip} has no valid pinned host key on the operator org's SSH allowlist, so the collector will not connect to it (no trust on first use).`);
    }
    if (!SAFE_SSH_USER.test(String(h.user || ''))) throw new Error('SSH user is invalid.');
    // PROTECTED-HOSTS: every hop (target and jump) is checked by pinned key and address, before anything is written.
    assertNotProtected({ hostKey: h.hostKey, ip: h.ip, hostname: h.hostId }, 'ssh');
  }
  const lines = hops.map((h) => pinnedKnownHostsLine({ ip: h.ip, ssh: { port: h.port || 22 } }, h.hostKey));
  const knownHostsPath = writePinnedKnownHosts(lines.join('\n'), { dir });
  if (!SAFE_PIN_PATH.test(knownHostsPath)) throw new Error('Pinned known_hosts path is unsafe.');
  const timeout = Number.isInteger(connectTimeoutSec) && connectTimeoutSec > 0 ? connectTimeoutSec : null;
  const cfg = [
    'StrictHostKeyChecking yes',
    `UserKnownHostsFile ${knownHostsPath}`,
    'GlobalKnownHostsFile /dev/null',
    'UpdateHostKeys no',
    ...(batchMode ? ['BatchMode yes'] : []),
    ...(timeout ? [`ConnectTimeout ${timeout}`] : []),
  ].join('\n');
  const configPath = writePinnedFile(cfg, { dir, suffix: '.conf' });
  if (!SAFE_PIN_PATH.test(configPath)) throw new Error('Pinned ssh config path is unsafe.');
  const tPort = Number(target.port || 22);
  const args = [
    '-F', configPath,
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${knownHostsPath}`,
    '-o', 'GlobalKnownHostsFile=/dev/null',
    '-o', 'UpdateHostKeys=no',
    ...(batchMode ? ['-o', 'BatchMode=yes'] : []),
    ...(timeout ? ['-o', `ConnectTimeout=${timeout}`] : []),
    ...(identityFile ? ['-i', identityFile] : []),
  ];
  if (jump) {
    const jPort = Number(jump.port || 22);
    args.push('-J', jPort === 22 ? `${jump.user}@${jump.ip}` : `${jump.user}@${jump.ip}:${jPort}`);
  }
  args.push('-p', String(tPort), `${target.user}@${target.ip}`);
  return args;
}

module.exports = {
  SSH_HOST_ALLOWLIST_KEY,
  parseSshHostAllowlist,
  readOrgSshHostAllowlist,
  pinOrgSshHost,
  unpinOrgSshHost,
  isInstanceOwner,
  validatePinnedHostKey,
  pinnedKnownHostsLine,
  writePinnedKnownHosts,
  buildShellSshArgs,
  createOperatorPinnedKeyLookup,
  buildPinnedOperatorSshArgs,
};
