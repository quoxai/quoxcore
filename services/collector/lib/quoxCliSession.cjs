// quoxCliSession.cjs — QUOXON browser terminal
//
// The dashboard /cli page opens the Quox conversation app (bare `quox`, the
// QUOXON client) in a PTY, signed in as the requesting user via QUOX_TOKEN.
// The old 15-item menu (`quox tui`) is no longer what /cli launches.
// Extracted from server.js so tests exercise the real spawn shape.

// The spawn shape, env allowlist, app allowlist, per-user HOME, size clamp and process-group kill are shared with
// the quox-webterm sandbox (services/shared/webPty.cjs), so the two runtimes cannot drift.
function loadWebPty() {
  for (const p of ['../../shared/webPty.cjs', '../services-shared/webPty.cjs']) {
    try { return require(p); } catch (e) { if (e && e.code !== 'MODULE_NOT_FOUND') throw e; }
  }
  throw new Error('webPty.cjs not found (services/shared in the tree, /app/services-shared in the image)');
}
const webPty = loadWebPty();
const {
  buildWebPtySpawn, clampTerminalSize, killPtyTree, webHomeDir, prepareWebHome, isNonHumanPayload, resolveWebApp,
  KILL_GRACE_MS,
} = webPty;

// The in-collector fallback stays owner/admin (owner 2026-11-09, decision 4a): it runs as the collector's user,
// beside its mounts and secrets. The page is minRole admin (src/config/routeRegistry.js).
const QUOX_CLI_MIN_ROLES = new Set(['owner', 'admin']);
// Through the quox-webterm sandbox (no host mounts, no secrets, its own network), builders get it too
// (owner decision 2026-11-15). Host bash stays owner-only either way.
const QUOX_CLI_SANDBOX_MIN_ROLES = new Set(['owner', 'admin', 'builder']);

/**
 * Build the node-pty spawn for one browser session in the collector (the fallback path).
 * The argv is fixed: `node <cliPath>` plus the allowlisted app args, nothing from the request.
 * See buildWebPtySpawn in services/shared/webPty.cjs for the env allowlist.
 */
function buildQuoxCliSpawn(opts) {
  return buildWebPtySpawn(opts);
}

/**
 * Decide the /terminal/quox-cli/ws upgrade BEFORE it happens, from the verified JWT:
 * 401 without a valid token, 403 for agents and service principals, 400 for an app not on the allowlist.
 * The role bar depends on where the session will run:
 *   sandboxAvailable true   owner, admin or builder, and the session runs in quox-webterm (via 'sandbox')
 *   sandboxAvailable false  owner or admin, and the session runs in the collector (via 'collector')
 * -> { ok:true, token, user, app, via } | { ok:false, status, error }
 */
function authorizeQuoxCliUpgrade(req, { extractToken, verifyToken, sandboxAvailable = false, app } = {}) {
  const token = extractToken(req);
  if (!token) return { ok: false, status: 401, error: 'Authentication required' };
  const v = verifyToken(token);
  if (!v || !v.valid || !v.payload || !v.payload.sub) return { ok: false, status: 401, error: 'Authentication required' };
  const p = v.payload;
  if (isNonHumanPayload(p)) return { ok: false, status: 403, error: 'The Quox browser terminal is for people, not agents' };
  const resolved = resolveWebApp(app);
  if (!resolved) return { ok: false, status: 400, error: 'Unknown app' };
  const sandbox = sandboxAvailable === true;
  const roles = sandbox ? QUOX_CLI_SANDBOX_MIN_ROLES : QUOX_CLI_MIN_ROLES;
  if (!roles.has(p.role)) {
    return { ok: false, status: 403, error: sandbox ? 'Builder role or above required' : 'Owner or admin role required' };
  }
  return {
    ok: true,
    token,
    user: { id: p.sub, orgId: p.org_id || null, email: p.email || null, role: p.role },
    app: resolved.name,
    appArgs: resolved.args,
    via: sandbox ? 'sandbox' : 'collector',
  };
}

module.exports = {
  buildQuoxCliSpawn,
  clampTerminalSize,
  killPtyTree,
  authorizeQuoxCliUpgrade,
  isNonHumanPayload,
  webHomeDir,
  prepareWebHome,
  resolveWebApp,
  QUOX_CLI_MIN_ROLES,
  QUOX_CLI_SANDBOX_MIN_ROLES,
  KILL_GRACE_MS,
};
