'use strict';
/**
 * webPty.cjs: the shared core of a browser terminal running the Quox CLI.
 *
 * Two runtimes use it and must never drift:
 *   - the collector's in-process fallback (services/collector/lib/quoxCliSession.cjs)
 *   - the quox-webterm sandbox container (services/webterm)
 *
 * What lives here: the fixed app allowlist (the client names an app, never a
 * command or an argument), the PTY spawn shape with an env built from scratch,
 * the per-user HOME, terminal size clamping, and the process-group kill.
 * Source tree: services/shared/webPty.cjs. Images: /app/services-shared/webPty.cjs.
 */

const crypto = require('crypto');
const path = require('path');

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;
const MAX_COLS = 500;
const MAX_ROWS = 200;
const KILL_GRACE_MS = 3000;

const SYSTEM_PATH_DIRS = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
const DEFAULT_PATH = '/usr/local/bin:/usr/bin:/bin';

/**
 * The browser terminal apps, keyed by name. The value is the fixed argv that
 * follows the CLI entry point. Every verb here exists in cli/lib/commands:
 *   quox           bare `quox`, the Quox CLI conversation app (the default)
 *   lucid-deck     `quox lucid deck`     (cli/lib/commands/lucid.js)
 *   hyperion-deck  `quox hyperion deck`  (cli/lib/commands/hyperion.js)
 *   plan-watch     `quox plan watch`     (cli/lib/commands/plan.js, the live plan board; there is no `plan tui`)
 *   fleet-watch    `quox fleet watch`    (cli/lib/commands/fleet.js)
 *   qllama-deck    `quox llama deck`     (cli/lib/commands/llama.js, the live local model server board)
 * Null prototype and frozen arrays, so no inherited key ('__proto__',
 * 'constructor', 'toString') can ever resolve to an app.
 */
const WEB_APPS = Object.freeze(Object.assign(Object.create(null), {
  quox: Object.freeze([]),
  'lucid-deck': Object.freeze(['lucid', 'deck']),
  'hyperion-deck': Object.freeze(['hyperion', 'deck']),
  'plan-watch': Object.freeze(['plan', 'watch']),
  'fleet-watch': Object.freeze(['fleet', 'watch']),
  'qllama-deck': Object.freeze(['llama', 'deck']),
}));
const DEFAULT_WEB_APP = 'quox';

/**
 * Map a client-supplied app name to its fixed argv.
 * Missing or empty means the default app. Anything not on the list is null.
 * -> { name, args } | null
 */
function resolveWebApp(name) {
  if (name === undefined || name === null || name === '') {
    return { name: DEFAULT_WEB_APP, args: [...WEB_APPS[DEFAULT_WEB_APP]] };
  }
  if (typeof name !== 'string') return null;
  if (!Object.prototype.hasOwnProperty.call(WEB_APPS, name)) return null;
  return { name, args: [...WEB_APPS[name]] };
}

/**
 * The allowlist as the browser sees it (GET /terminal/quox-cli/apps), so the /cli launcher never keeps a second list.
 * -> [{ name, command, default }] in allowlist order; command is the CLI line the app runs.
 */
function listWebApps() {
  return Object.keys(WEB_APPS).map((name) => ({
    name,
    command: ['quox', ...WEB_APPS[name]].join(' '),
    default: name === DEFAULT_WEB_APP,
  }));
}

function minimalPath(p) {
  const kept = String(p || '').split(':').filter((d) => SYSTEM_PATH_DIRS.includes(d));
  return kept.length ? [...new Set(kept)].join(':') : DEFAULT_PATH;
}

/**
 * Build the node-pty spawn for one browser session.
 * The argv is `node <cliPath> <app args>`, where the app args come from
 * WEB_APPS and never from the request.
 *
 * The env is an ALLOWLIST built from scratch, never the host process env:
 * the collector holds service keys, JWT and provider secrets, and the child
 * must see none of them. QUOX_WEB_PTY=1 tells the Quox CLI it runs in a
 * browser terminal on a server, so it refuses `!` commands, terminal
 * hand-offs, $EDITOR, command rows, restart re-exec, openers and extensions.
 * A service URL that is not given is left out (the sandbox reaches only the
 * collector and auth).
 */
function buildWebPtySpawn({ cliPath, cwd, token, homeDir, user, urls = {}, publicUrl = null, baseEnv = process.env, appArgs = [], orgId = null }) {
  const env = {
    PATH: minimalPath(baseEnv.PATH),
    HOME: homeDir,
    USER: user,
    LANG: baseEnv.LANG || 'C.UTF-8',
    TERM: 'xterm-256color',
    FORCE_COLOR: '3',
    QUOX_WEB_PTY: '1',
    QUOX_NO_LAUNCHER: '1',
    QUOX_TOKEN: token || '',
    // The person's own organisation (from their verified token), so org-scoped apps such as
    // `quox lucid deck` work; the CLI reads it only when QUOX_WEB_PTY=1, and the server still
    // locks the token to its own org. Omitted (never empty) when there is none.
    QUOX_ORG_ID: typeof orgId === 'string' && orgId ? orgId : undefined,
    // A named server keeps bare `quox` out of first-run Getting started
    // (needsGettingStarted() is false when QUOX_URL is set).
    QUOX_URL: publicUrl || urls.collector,
    QUOX_AUTH_URL: urls.auth,
    QUOX_COLLECTOR_URL: urls.collector,
    QUOX_FILES_URL: urls.files,
    QUOX_MEMORY_URL: urls.memory,
  };
  for (const k of Object.keys(env)) {
    if (env[k] === undefined || env[k] === null) delete env[k];
  }
  return {
    file: 'node',
    args: [cliPath, ...appArgs],
    options: { name: 'xterm-256color', cols: DEFAULT_COLS, rows: DEFAULT_ROWS, cwd, env },
  };
}

/**
 * Per-user HOME for the Quox CLI's local state (prompt history, transcripts,
 * settings), so one user's state is never another's. The name is a hash of
 * org+user, so no identifier appears in the path.
 */
function webHomeDir(runtimeHome, { id, orgId } = {}) {
  if (!id) throw new Error('webHomeDir needs a user id');
  const h = crypto.createHash('sha256').update(`${orgId || ''}:${id}`).digest('hex').slice(0, 32);
  return path.join(runtimeHome, '.quox-web', h);
}

/**
 * Create the per-user HOME (and its parent). -> the HOME path.
 * Without an owner (the collector fallback) both levels are private to the runtime uid (0700).
 * With an owner {uid,gid} (the quox-webterm sandbox, one uid per person) the parent is 0711, so each person can reach
 * only their own home by name, and the home is 0700 and owned by that person's uid.
 */
function prepareWebHome(runtimeHome, user, fsx = require('fs'), owner = null) {
  const home = webHomeDir(runtimeHome, user);
  const parent = path.dirname(home);
  if (!owner) {
    fsx.mkdirSync(home, { recursive: true, mode: 0o700 });
    fsx.chmodSync(parent, 0o700);
    fsx.chmodSync(home, 0o700);
    return home;
  }
  // Owner mode is the only place CAP_CHOWN is used (quox-webterm): the home must be <runtimeHome>/.quox-web/<hash>,
  // with an absolute normalised runtimeHome, checked before anything is created or chowned.
  if (typeof runtimeHome !== 'string' || !path.isAbsolute(runtimeHome) || path.resolve(runtimeHome) !== runtimeHome
    || parent !== path.join(runtimeHome, '.quox-web') || !/^[0-9a-f]{32}$/.test(path.basename(home))) {
    throw new Error(`refusing a home outside <runtimeHome>/.quox-web/<hash>: ${home}`);
  }
  fsx.mkdirSync(parent, { recursive: true, mode: 0o711 });
  if (fsx.lstatSync(parent).isSymbolicLink()) throw new Error(`refusing a homes parent that is a symlink: ${parent}`);
  fsx.chmodSync(parent, 0o711);
  let created = false;
  try { fsx.mkdirSync(home, { mode: 0o700 }); created = true; } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
  if (fsx.lstatSync(home).isSymbolicLink()) throw new Error(`refusing a home that is a symlink: ${home}`);
  if (created) {
    // A new home: 0700 (mkdir under the server's umask may give less, never more), then handed to the person.
    fsx.chmodSync(home, 0o700);
    fsx.chownSync(home, owner.uid, owner.gid);
    return home;
  }
  // An existing home belongs to the person already. The server holds no FOWNER, so it cannot chmod it, and must not
  // hand someone else's home to this person.
  const st = fsx.statSync(home);
  if (st.uid !== owner.uid) throw new Error(`home ${home} belongs to uid ${st.uid}, not ${owner.uid}`);
  return home;
}

function isNonHumanPayload(p) {
  return Boolean(p.agent_id || p.agent_ops || p.attach_lease_id
    || p.actor_type === 'agent' || p.actor_type === 'plugin' || p.actor_type === 'system');
}

function clampTerminalSize(cols, rows) {
  const n = (v, def, max) => {
    const x = Math.floor(Number(v));
    if (!Number.isFinite(x) || x <= 0) return def;
    return Math.min(x, max);
  };
  return { cols: n(cols, DEFAULT_COLS, MAX_COLS), rows: n(rows, DEFAULT_ROWS, MAX_ROWS) };
}

/**
 * Kill the PTY and everything it started. node-pty makes the child a session
 * leader, so its pid is also its process group: signalling -pid reaches the
 * app and any child it ran. SIGHUP first (a terminal hang-up), SIGKILL after
 * the grace period for anything that ignored it. Idempotent and never throws.
 */
function killPtyTree(pty, { kill = process.kill.bind(process), graceMs = KILL_GRACE_MS } = {}) {
  if (!pty || pty.__quoxKilled) return;
  pty.__quoxKilled = true;
  const pid = pty.pid;
  let grouped = false;
  if (Number.isInteger(pid) && pid > 0) {
    try { kill(-pid, 'SIGHUP'); grouped = true; } catch { /* group gone or not ours */ }
  }
  if (!grouped) {
    try { pty.kill(); } catch { /* already dead */ }
    return;
  }
  const t = setTimeout(() => {
    try { kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
  }, graceMs);
  if (t && typeof t.unref === 'function') t.unref();
}

module.exports = {
  WEB_APPS,
  DEFAULT_WEB_APP,
  resolveWebApp,
  listWebApps,
  buildWebPtySpawn,
  minimalPath,
  webHomeDir,
  prepareWebHome,
  isNonHumanPayload,
  clampTerminalSize,
  killPtyTree,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  KILL_GRACE_MS,
};
