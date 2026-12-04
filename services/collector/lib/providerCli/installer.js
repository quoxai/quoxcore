'use strict';
/**
 * LAZY-AI-CLI (owner 2026-10-19): `quox provider install claude-code|codex`.
 *
 * Quox works best with both Claude and OpenAI models, but public prebuilt images do not redistribute the
 * Claude CLI (INCLUDE_CLAUDE_CLI=false). So the user's own server downloads the vendor's own npm package
 * (@anthropic-ai/claude-code or @openai/codex) from registry.npmjs.org: never a binary Quox ships.
 *
 *  - Runs as the collector user (quox), never root (#905: a root install broke the global CLI once).
 *  - Installs into a prefix on the collector-data volume (/var/lib/quox/cli-tools), so it survives
 *    image updates and restarts. Its bin dir is APPENDED to PATH at boot, after the image dirs, so a
 *    file in it can never shadow git, node or sh, and an image-baked CLI still wins where one exists.
 *  - Claude Code 2.1.303+ declares node >=22 but ships a native binary placed by its postinstall
 *    (install.cjs). The collector image is Node 20: install with engine-strict off, run install.cjs
 *    explicitly (a skipped postinstall leaves a placeholder stub), then prove it with `claude --version`.
 *  - One install at a time. The plan (source, exact package + version, download size) comes first.
 */
const path = require('path');

const DEFAULT_PREFIX = '/var/lib/quox/cli-tools';
const NPM_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_NODE_MAJOR = 18;

const TOOLS = {
  'claude-code': {
    id: 'claude-code',
    name: 'Claude Code',
    vendor: 'Anthropic',
    pkg: '@anthropic-ai/claude-code',
    bin: 'claude',
    postinstall: 'install.cjs',
    musl: true,
    nativeSpec: (key, v) => `@anthropic-ai/claude-code-${key}@${v}`,
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    vendor: 'OpenAI',
    pkg: '@openai/codex',
    bin: 'codex',
    postinstall: null,
    musl: false,
    nativeSpec: (key, v) => `@openai/codex@${v}-${key}`,
  },
};

const toolsBinDir = (prefix = DEFAULT_PREFIX) => path.posix.join(prefix, 'bin');

function ensureToolsOnPath(prefix = DEFAULT_PREFIX, env = process.env) {
  const dir = toolsBinDir(prefix);
  const parts = String(env.PATH || '').split(':').filter(Boolean);
  if (!parts.includes(dir)) env.PATH = [...parts, dir].join(':');
  return env.PATH;
}

function defaultRun(cmd, args, { timeoutMs = NPM_TIMEOUT_MS, cwd, env } = {}) {
  const { execFile } = require('child_process');
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, cwd, env: env || process.env }, (err, stdout, stderr) => {
      if (err) resolve({ code: typeof err.code === 'number' ? err.code : 1, stdout: String(stdout || ''), stderr: String(stderr || err.message || '') });
      else resolve({ code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

// The npm registry answers HEAD with no content-length; a 1-byte ranged GET returns the total in Content-Range.
async function defaultHead(url, fetchImpl = globalThis.fetch) {
  try {
    const r = await fetchImpl(url, { headers: { Range: 'bytes=0-0' } });
    const range = r.headers.get('content-range');
    try { await r.arrayBuffer(); } catch { /* drain */ }
    const m = /\/(\d+)\s*$/.exec(String(range || ''));
    if (m) return Number(m[1]);
    const n = Number(r.headers.get('content-length'));
    return r.status === 200 && Number.isFinite(n) && n > 1 ? n : null;
  } catch { return null; }
}

function detectMusl() {
  try {
    const rep = typeof process.report?.getReport === 'function' ? process.report.getReport() : null;
    return rep != null && rep.header?.glibcVersionRuntime === undefined;
  } catch { return false; }
}

const tail = (s, n = 600) => { const t = String(s || '').trim(); return t.length > n ? `…${t.slice(-n)}` : t; };
const mb = (b) => (b ? Math.max(1, Math.round(b / (1024 * 1024))) : null);

function createProviderCliInstaller({
  prefix = DEFAULT_PREFIX,
  run = defaultRun,
  head = defaultHead,
  exists = (p) => require('fs').existsSync(p),
  uid = () => (typeof process.getuid === 'function' ? process.getuid() : null),
  nodeVersion = process.version,
  platform = process.platform,
  arch = process.arch,
  musl = detectMusl,
  env = () => process.env,
} = {}) {
  let busy = null;

  const unknown = (id) => ({ ok: false, error: `No installable CLI called "${id}". Use one of: ${Object.keys(TOOLS).join(', ')}` });
  const platformKey = (t) => `${platform}-${arch}${t.musl && platform === 'linux' && (typeof musl === 'function' ? musl() : musl) ? '-musl' : ''}`;

  async function npmView(spec) {
    const r = await run('npm', ['view', spec, 'version', 'dist', '--json'], { timeoutMs: 60000, env: env() });
    if (r.code !== 0) throw new Error(`npm could not read ${spec} from the registry: ${tail(r.stderr || r.stdout, 300)}`);
    let j; try { j = JSON.parse(r.stdout); } catch { throw new Error(`npm returned an unreadable answer for ${spec}`); }
    if (Array.isArray(j)) j = j[j.length - 1];
    return j || {};
  }

  async function status(id) {
    const t = TOOLS[id];
    if (!t) return unknown(id);
    const r = await run(t.bin, ['--version'], { timeoutMs: 15000, env: env() });
    const installed = r.code === 0 && !/ENOENT/.test(r.stderr);
    return {
      ok: true,
      id,
      name: t.name,
      bin: t.bin,
      installed,
      version: installed ? String(r.stdout || '').trim().split('\n')[0] : null,
      location: installed ? (exists(path.posix.join(toolsBinDir(prefix), t.bin)) ? 'volume' : 'image') : null,
    };
  }

  async function plan(id) {
    const t = TOOLS[id];
    if (!t) return unknown(id);
    try {
      const top = await npmView(`${t.pkg}@latest`);
      const version = top.version;
      if (!version) throw new Error(`npm did not name a latest version for ${t.pkg}`);
      const nativeSpec = t.nativeSpec(platformKey(t), version);
      let native = {};
      try { native = await npmView(nativeSpec); } catch { native = {}; }
      const tarball = native.dist?.tarball || top.dist?.tarball || null;
      // Only the real tarball size is a download size; unknown stays null (the unpacked size is shown as on-disk, never as download).
      const downloadBytes = (tarball ? await head(tarball) : null) || null;
      const installedBytes = native.dist?.unpackedSize || top.dist?.unpackedSize || null;
      return {
        ok: true,
        id,
        name: t.name,
        vendor: t.vendor,
        package: t.pkg,
        version,
        nativePackage: nativeSpec,
        source: 'registry.npmjs.org',
        tarball,
        downloadBytes,
        downloadMb: mb(downloadBytes),
        installedMb: mb(installedBytes),
        prefix,
        node: nodeVersion,
      };
    } catch (e) {
      return { ok: false, id, error: e.message };
    }
  }

  async function doInstall(t, version) {
    const u = uid();
    if (u === 0) return { ok: false, error: 'Refused: the install runs as the Quox service user, never root.' };
    const major = Number(String(nodeVersion).replace(/^v/, '').split('.')[0]);
    if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) return { ok: false, error: `This server's Node ${nodeVersion} is too old to install ${t.name} (needs Node ${MIN_NODE_MAJOR} or newer).` };
    // Install exactly the version the person was shown, never a moving `latest`.
    if (!version) version = (await npmView(`${t.pkg}@latest`)).version;
    if (!version || !/^[0-9A-Za-z.+-]+$/.test(String(version))) return { ok: false, error: `npm did not name a usable version for ${t.pkg}` };
    const spec = `${t.pkg}@${version}`;
    const npm = await run('npm', ['install', '-g', '--prefix', prefix, '--no-fund', '--no-audit', '--engine-strict=false', '--loglevel=error', spec], { timeoutMs: NPM_TIMEOUT_MS, env: { ...env(), npm_config_update_notifier: 'false' } });
    if (npm.code !== 0) return { ok: false, error: `npm install ${spec} failed: ${tail(npm.stderr || npm.stdout)}` };
    const pkgDir = path.posix.join(prefix, 'lib', 'node_modules', t.pkg);
    if (t.postinstall) {
      // Places the native binary over the bin placeholder. npm normally runs it; run it again so a
      // skipped or silently failed postinstall cannot leave a stub that "installs" but never runs.
      const pi = await run('node', [path.posix.join(pkgDir, t.postinstall)], { cwd: pkgDir, timeoutMs: 120000, env: env() });
      if (pi.code !== 0) return { ok: false, error: `${t.name} installed but its setup step (${t.postinstall}) failed: ${tail(pi.stderr || pi.stdout)}` };
    }
    const binPath = path.posix.join(toolsBinDir(prefix), t.bin);
    const v = await run(binPath, ['--version'], { timeoutMs: 30000, env: env() });
    if (v.code !== 0) return { ok: false, error: `${t.name} was downloaded but \`${t.bin} --version\` did not answer: ${tail(v.stderr || v.stdout, 300)}` };
    return { ok: true, id: t.id, name: t.name, package: spec, version: String(v.stdout || '').trim().split('\n')[0], path: binPath };
  }

  async function install(id, { version } = {}) {
    const t = TOOLS[id];
    if (!t) return unknown(id);
    if (busy) return { ok: false, busy: true, error: `An install is already running (${busy}). Try again when it finishes.` };
    busy = id;
    try { return await doInstall(t, version); }
    catch (e) { return { ok: false, error: e.message }; }
    finally { busy = null; }
  }

  return { status, plan, install, prefix, busy: () => busy };
}

module.exports = { createProviderCliInstaller, TOOLS, ensureToolsOnPath, toolsBinDir, DEFAULT_PREFIX, defaultHead };
