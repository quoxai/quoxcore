#!/usr/bin/env node
/**
 * Collector BOOT SMOKE (quox-land gate). Boots server.js the way the container does (`node server.js`, same deps)
 * with a minimal env and waits for GET /health to answer 200 or the process to exit.
 *
 * Why: 2026-10-26 a typo (`notesCall` for `notesqCall`) in server.js passed every unit test (none boots server.js),
 * deployed, and crash-looped the dev collector for ~16 minutes.
 *
 * Waits up to --timeout (default 180 s; /health took 66 s on a loaded box and 90 s timed out once) but passes the moment
 * /health answers 200, and fails FAST on process exit or a ReferenceError/SyntaxError in the output.
 *
 * Usage: node scripts/boot-smoke.js [--server <path>] [--timeout <seconds>]
 * Exit: 0 healthy | 1 startup crash / error (first error line printed) | 2 timeout / bad usage
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
const SERVER = path.resolve(opt('--server', path.join(__dirname, '..', 'server.js')));
const TIMEOUT_MS = Number(opt('--timeout', '180')) * 1000;
const ROOT = path.dirname(SERVER);

// The image runs the node major pinned in the Dockerfile (`FROM node:20-slim`). Smoking on any other major can pass
// while the image fails, so re-exec under that major (npx node@N) when the host differs, and refuse to run otherwise.
function containerMajor() {
  try { const m = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8').match(/^FROM node:(\d+)/m); return m ? m[1] : null; } catch { return null; }
}
const WANT = opt('--node-major', null) || containerMajor();
// The node@N binary npx resolves, cached by major under ~/.cache; null when it cannot be resolved (caller falls back to npx).
function containerNode(major) {
  const { spawnSync } = require('child_process');
  const isMajor = (p) => { try { return fs.existsSync(p) && spawnSync(p, ['-p', 'process.versions.node.split(".")[0]'], { encoding: 'utf8' }).stdout.trim() === String(major); } catch { return false; } };
  const f = path.join(os.homedir(), '.cache', 'quox-boot-smoke', `node${major}.path`);
  try { const p = fs.readFileSync(f, 'utf8').trim(); if (isMajor(p)) return p; } catch {}
  const save = (p) => { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, p + '\n'); } catch {} return p; };
  // a node@N npx already installed (any earlier smoke run did) is found without paying for npx again
  const npxDir = path.join(os.homedir(), '.npm', '_npx');
  try { for (const h of fs.readdirSync(npxDir)) { const p = path.join(npxDir, h, 'node_modules', 'node', 'bin', 'node'); if (isMajor(p)) return save(p); } } catch {}
  const r = spawnSync('npx', ['-y', `node@${major}`, '-p', 'process.execPath'], { encoding: 'utf8' });
  const p = String(r.stdout || '').trim().split('\n').pop();
  return r.status === 0 && p && isMajor(p) ? save(p) : null;
}
if (WANT && String(process.versions.node.split('.')[0]) !== WANT) {
  if (args.includes('--reexec')) { console.error(`BOOT SMOKE FAILED: wanted node ${WANT} (the container's), got ${process.version}`); process.exit(2); }
  // `npx -y node@N` costs 2-3 s per call on a pool worker (main red 2026-11-06: bootSmoke's 4 s timeout case ran 6.4 s on
  // w3 while the real collector boot took 5.9 s). Resolve the binary once, cache its path, exec it directly after that.
  const bin = containerNode(WANT);
  const r = bin
    ? require('child_process').spawnSync(bin, [__filename, ...args, '--reexec'], { stdio: 'inherit' })
    : require('child_process').spawnSync('npx', ['-y', `node@${WANT}`, __filename, ...args, '--reexec'], { stdio: 'inherit' });
  process.exit(r.status === null ? 2 : r.status);
}

// Every DB/file/dir path the collector defaults under /var/lib/quox gets redirected into one temp dir.
function dataEnv(dir) {
  const env = {};
  const re = /process\.env\.([A-Z0-9_]+)\s*\|\|\s*['"]\/var\/lib\/quox\/([^'"]*)['"]/g;
  const walk = (d, depth) => {
    if (depth > 4) return;
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name === 'node_modules' || e.name === 'test' || e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (/\.(js|cjs)$/.test(e.name)) {
        let src; try { src = fs.readFileSync(p, 'utf8'); } catch { continue; }
        let m; re.lastIndex = 0;
        while ((m = re.exec(src))) env[m[1]] = path.join(dir, m[2]);
      }
    }
  };
  walk(ROOT, 0);
  return env;
}


// A pool worker installs deps under its own (newer) node, so better-sqlite3 is built for that ABI while we run the
// container's major: the server then dies with "Module did not self-register" before it can reach the code under test.
// When (and only when) the addon will not load under this node, build an ABI-matched private copy in the temp dir and
// redirect require('better-sqlite3') to it with a preload. The installed node_modules is never touched.
function nativeOverlay(tmp) {
  let pkgDir;
  try { pkgDir = path.dirname(require.resolve('better-sqlite3/package.json', { paths: [ROOT] })); } catch { return []; }
  const loads = (d) => require('child_process').spawnSync(process.execPath, ['-e', `new (require(${JSON.stringify(d)}))(':memory:').close()`], { encoding: 'utf8' });
  if (loads(pkgDir).status === 0) return [];
  const copy = path.join(tmp, 'overlay', 'node_modules', 'better-sqlite3');
  fs.cpSync(pkgDir, copy, { recursive: true });
  // siblings (bindings, file-uri-to-path) resolve from the overlay's own node_modules
  for (const e of fs.readdirSync(path.join(pkgDir, '..'))) {
    if (e === 'better-sqlite3' || e.startsWith('.')) continue;
    try { fs.symlinkSync(path.join(pkgDir, '..', e), path.join(copy, '..', e)); } catch {}
  }
  fs.rmSync(path.join(copy, 'build'), { recursive: true, force: true });
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` };
  require('child_process').spawnSync('sh', ['-c', 'npx -y prebuild-install || npx -y node-gyp rebuild --release'], { cwd: copy, env, stdio: 'ignore' });
  if (loads(copy).status !== 0) return [];
  const pre = path.join(tmp, 'overlay-preload.js');
  fs.writeFileSync(pre, `const M=require('module');const o=M._resolveFilename;M._resolveFilename=function(r,...a){return o.call(this,r==='better-sqlite3'?${JSON.stringify(copy)}:r,...a)};\n`);
  return ['--require', pre];
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

function probe(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve(0));
    req.on('timeout', () => { req.destroy(); resolve(0); });
  });
}

const FATAL = /(ReferenceError|SyntaxError|TypeError|Cannot find module|Error: |FATAL|Uncaught)/;

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-boot-smoke-'));
  const port = await freePort();
  const env = {
    PATH: process.env.PATH, HOME: dir, NODE_ENV: 'test',
    ...dataEnv(dir),
    COLLECTOR_PORT: String(port),
    INTERNAL_SERVICE_KEY: 'boot-smoke-dummy-service-key',
    JWT_SECRET: 'boot-smoke-dummy-jwt-secret-not-real-0123456789',
    // no external network: every sibling service URL points at a dead loopback port
    AUTH_URL: 'http://127.0.0.1:1', MEMORY_URL: 'http://127.0.0.1:1', FILES_URL: 'http://127.0.0.1:1', QUOXFLOW_URL: 'http://127.0.0.1:1',
    COLLECTOR_URL: `http://127.0.0.1:${port}`,
  };
  const child = spawn(process.execPath, [...nativeOverlay(dir), SERVER], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const cap = (b) => { out += b.toString(); if (out.length > 200000) out = out.slice(-100000); };
  child.stdout.on('data', cap); child.stderr.on('data', cap);
  let exited = null;
  child.on('exit', (code, sig) => { exited = { code, sig }; });

  const cleanup = () => { try { child.kill('SIGKILL'); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };
  const firstError = () => {
    const lines = out.split('\n');
    return lines.find((l) => /ReferenceError|SyntaxError|Cannot find module/.test(l)) || lines.find((l) => FATAL.test(l)) || lines.filter(Boolean).slice(-1)[0] || '(no output)';
  };
  const start = Date.now();
  let code = 2, msg = '';
  while (Date.now() - start < TIMEOUT_MS) {
    if (exited) { code = 1; msg = `BOOT SMOKE FAILED: process exited (code=${exited.code} sig=${exited.sig}) before /health answered\nfirst error: ${firstError()}`; break; }
    if (/(^|\n)\S*(ReferenceError|SyntaxError):/.test(out)) { code = 1; msg = `BOOT SMOKE FAILED: error logged during boot (failing fast)\nfirst error: ${firstError()}`; break; }
    const st = await probe(port);
    if (st === 200) {
      // a crash right after listen (ReferenceError in a boot-time callback) must also fail: hold briefly
      await new Promise((r) => setTimeout(r, 1500));
      if (exited) { code = 1; msg = `BOOT SMOKE FAILED: process exited right after /health 200 (code=${exited.code})\nfirst error: ${firstError()}`; }
      else if (/(^|\n)\S*(ReferenceError|SyntaxError):/.test(out)) { code = 1; msg = `BOOT SMOKE FAILED: error logged during boot\nfirst error: ${firstError()}`; }
      else { code = 0; msg = `BOOT SMOKE OK: /health 200 in ${((Date.now() - start) / 1000).toFixed(1)}s (node ${process.version})`; }
      break;
    }
    await new Promise((r) => setTimeout(r, Math.min(400, Math.max(0, TIMEOUT_MS - (Date.now() - start)))));
  }
  if (code === 2 && !msg) msg = `BOOT SMOKE FAILED: /health did not answer 200 within ${TIMEOUT_MS / 1000}s\nlast output: ${firstError()}`;
  if (code !== 0) console.error(out.split('\n').slice(-15).join('\n'));
  console.log(msg);
  cleanup();
  process.exit(code);
})().catch((e) => { console.error('BOOT SMOKE FAILED (harness): ' + e.message); process.exit(2); });
