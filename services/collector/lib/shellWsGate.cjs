'use strict';
/**
 * VULCAN FND_01M7GM9PR74Y6012AQYJD5202A (CRITICAL, 2026-11-15, reported by web-terminal): /terminal/shell/ws only
 * checked that the JWT was valid, then spawned an interactive bash in the collector (mode local, the default) holding
 * the collector's whole environment, or an SSH session to any host in the instance's Bastion registry (mode ssh).
 * Proven live: a builder in a scratch org got a shell. /terminal/shell/observe streams those sessions.
 *
 * Both are the INSTANCE operator's hosts and secrets, so the upgrade is decided here BEFORE it happens, from the
 * verified JWT: a person (no agent or attach identity; audience tokens are already refused by verifyToken), role
 * owner or admin, in the instance operator's org or an instance admin (instanceOperatorVerdict, the predicate the
 * fleet doors use). Anything that cannot be confirmed is refused. Refused requests never get a socket.
 * -> { ok: true, token, user } | { ok: false, status, error }
 */
const { isNonHumanPayload } = require('./quoxCliSession.cjs');

const SHELL_MIN_ROLES = new Set(['owner', 'admin']);
// Owner card 01K7GNM0DR0PQF4SRB7R1RR1P1 (option a) asks for builders on an explicit SSH session. That widening is HELD
// (DEVSUITE-TERMINAL P13) until VULCAN's conditions are in: owner-only Bastion key, per-org host allowlist, pinned
// host keys. Until then an SSH session is owner or admin, exactly as P7; this set is the one place the widening lands.
const SHELL_SSH_MIN_ROLES = new Set(['owner', 'admin']);

// Owner decision 2026-11-15 (relayed by web-terminal): a bash on the collector host (shell mode local, the terminal
// apps whose `!` runs bash, and the stream of a shell) is OWNER-ONLY, permanently; builders get the quox-webterm
// sandbox. ownerOnly is that rule; only an explicit SSH session keeps owner/admin of the operator org.
// sshSession: the caller asked for mode=ssh on /terminal/shell/ws (SHELL_SSH_MIN_ROLES applies); ownerOnly always wins.
async function authorizeShellUpgrade(req, { extractToken, verifyToken, operatorVerdict, ownerOnly = false, sshSession = false } = {}) {
  const token = extractToken(req);
  if (!token) return { ok: false, status: 401, error: 'Authentication required' };
  const v = verifyToken(token);
  if (!v || !v.valid || !v.payload || !v.payload.sub) return { ok: false, status: 401, error: 'Authentication required' };
  const p = v.payload;
  if (isNonHumanPayload(p)) return { ok: false, status: 403, error: 'The shell is for people, not agents' };
  const sshRoles = sshSession && !ownerOnly;
  if (!(sshRoles ? SHELL_SSH_MIN_ROLES : SHELL_MIN_ROLES).has(p.role)) {
    return { ok: false, status: 403, error: 'Owner or admin role required' };
  }
  if (ownerOnly && p.role !== 'owner') return { ok: false, status: 403, error: 'A shell on the Quox host is for the owner only' };
  let verdict;
  try {
    verdict = await operatorVerdict({ orgId: p.org_id || null, userId: p.sub });
  } catch {
    verdict = { verdict: 'unconfirmed' };
  }
  if (!verdict || verdict.verdict !== 'operator') {
    return { ok: false, status: 403, error: "The shell reaches this instance's own hosts, so only the instance operator's org or an instance admin may open it" };
  }
  return { ok: true, token, user: { id: p.sub, orgId: p.org_id || null, email: p.email || null, role: p.role } };
}

/**
 * VULCAN FND_01M7GM9PR74Y6012AQYJD5202A: the shell's environment, built from an allowlist. It was
 * { ...process.env }, so every collector secret (service key, signing secrets, provider keys, the Bastion token)
 * sat in the shell's env. A secret the collector holds is never the shell user's, even the operator's: they reach
 * secrets through the vault, witnessed. Only locale and search-path keys pass; the terminal keys are set here.
 */
const SHELL_ENV_PASSTHROUGH = ['PATH', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TZ'];

function shellPtyEnv(src = {}, { home, user } = {}) {
  const env = {};
  for (const k of SHELL_ENV_PASSTHROUGH) {
    if (typeof src[k] === 'string' && src[k]) env[k] = src[k];
  }
  if (!env.PATH) env.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  return { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor', HOME: home, USER: user, SHELL: '/bin/bash' };
}

module.exports = { authorizeShellUpgrade, SHELL_MIN_ROLES, SHELL_SSH_MIN_ROLES, shellPtyEnv, SHELL_ENV_PASSTHROUGH };
