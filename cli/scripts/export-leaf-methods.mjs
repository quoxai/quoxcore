#!/usr/bin/env node
// Static HTTP-method scan of every invocable quox CLI leaf, used by scripts/matrix/leaf-policy.mjs
// so a leaf that POSTs/PATCHes/PUTs/DELETEs can never be classed `read` by its verb name.
// Reads each leaf's action handler source from the commander registry (nothing is parsed or run),
// plus the module-level helper functions it calls (transitively, same file), and records the
// mutating client calls found. Nothing here classifies; it only reports evidence.
//
// Writes docs/matrix/sources/cli-leaf-methods.json.
// Usage: node cli/scripts/export-leaf-methods.mjs [--check]
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, '..', '..', 'docs', 'matrix', 'sources', 'cli-leaf-methods.json');
const check = process.argv.includes('--check');

const sandboxHome = mkdtempSync(join(tmpdir(), 'qx-leafm-'));
for (const k of Object.keys(process.env)) if (/^QUOX_|TOKEN|SECRET|KEY/i.test(k)) delete process.env[k];
process.env.HOME = sandboxHome;
process.env.XDG_CONFIG_HOME = join(sandboxHome, 'cfg');
process.env.XDG_CACHE_HOME = join(sandboxHome, 'cache');
process.env.NO_COLOR = '1';

const MUT = /\b(?:client|c|api|http)\s*\.\s*(post|put|patch|delete|del)\s*\(/g;
const MUT_ANY = /\.\s*(post|put|patch|delete)\s*\(\s*(?:ep\.path|[`'"]\/)/g;
// Any route to the network or to a helper that may hold one (client, ctx, fetch, http, request, an api module). A leaf
// whose handler and same-file helpers show none of these is LOCAL: it reads this machine (config, profiles, tips), so
// its CLI truth and an org-scoped chat answer cannot be the same source (matrix principle 9). Conservative: a reference
// to ctx or to a helper in another file counts as HTTP, so a leaf is only ever called local when nothing could reach out.
const NET = /\b(?:client|ctx|auth|fetch|https?|request|axios|api\w*|collector\w*|socket|WebSocket|EventSource)\b/;

try {
  const { Command } = await import('commander');
  const { loadConfig } = await import('../lib/core/config.js');
  const { createAuth } = await import('../lib/core/auth.js');
  const { createClient } = await import('../lib/core/client.js');
  const { COMMAND_REGISTRARS, COMMAND_REGISTRARS_BASE } = await import('../lib/core/commandRegistrars.js');
  // commander wraps the handler; capture the original function as it is registered.
  const origAction = Command.prototype.action;
  Command.prototype.action = function (fn) { this.__fn = fn; return origAction.call(this, fn); };
  const program = new Command().name('quox');
  const config = loadConfig();
  const auth = createAuth(config);
  const client = createClient(config, auth);
  const ctx = { config, auth, client, program };
  const fileSrc = {};
  const leafFile = {};
  let curFile = null;
  for (const [path, name] of COMMAND_REGISTRARS) {
    const url = new URL(path, COMMAND_REGISTRARS_BASE);
    const mod = await import(url.href);
    fileSrc[url.pathname] = readFileSync(url, 'utf8');
    curFile = url.pathname;
    const before = new Set();
    const mark = (cmd, p) => { for (const s of cmd.commands) { const k = [...p, s.name()].join(' '); before.add(k); mark(s, [...p, s.name()]); } };
    mark(program, []);
    mod[name](program, ctx);
    const after = (cmd, p) => { for (const s of cmd.commands) { const k = [...p, s.name()].join(' '); if (!before.has(k)) leafFile[k] = curFile; after(s, [...p, s.name()]); } };
    after(program, []);
  }

  // Helper bodies: top-level `function name(` or `const name = (async)? (...) =>` in the same file, crude brace match.
  const helperIndex = (src) => {
    const idx = {};
    const re = /^(?:async\s+)?function\s+(\w+)\s*\(|^const\s+(\w+)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|\w+\s*=>)/gm;
    let m;
    while ((m = re.exec(src))) {
      const name = m[1] || m[2];
      let i = src.indexOf('{', m.index);
      if (i < 0) continue;
      let depth = 0, j = i;
      for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
      idx[name] = src.slice(m.index, j + 1);
    }
    return idx;
  };
  const helpers = {};
  for (const [f, s] of Object.entries(fileSrc)) helpers[f] = helperIndex(s);
  // the network scan also sees helpers declared inside a registrar (`const list = async (o) => {...}` in the closure);
  // the mutating scan above keeps its top-level index unchanged
  // (the body starts at the brace after the parameter list, so a default `(o = {})` is not taken for the body)
  const deepIndex = (src) => {
    const idx = {};
    const re = /^[ \t]*(?:async\s+)?function\s+(\w+)\s*\(|^[ \t]*const\s+(\w+)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|\w+\s*=>)/gm;
    let m;
    while ((m = re.exec(src))) {
      const open = /\)\s*\{|=>\s*\{|=>\s*[^{\s]/g; open.lastIndex = m.index;
      const o = open.exec(src); if (!o) continue;
      if (!o[0].endsWith('{')) { idx[m[1] || m[2]] = src.slice(m.index, src.indexOf('\n', o.index) + 1 || src.length); continue; }
      let depth = 0, j = o.index + o[0].length - 1;
      for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
      idx[m[1] || m[2]] = src.slice(m.index, j + 1);
    }
    return idx;
  };
  const deep = {};
  for (const [f, s] of Object.entries(fileSrc)) deep[f] = deepIndex(s);

  const scan = (body, file, seen = new Set(), depth = 0) => {
    const found = new Set();
    for (const re of [MUT, MUT_ANY]) { re.lastIndex = 0; let m; while ((m = re.exec(body))) found.add(m[1] === 'del' ? 'delete' : m[1]); }
    if (depth < 4) {
      for (const [name, hb] of Object.entries(helpers[file] || {})) {
        if (seen.has(name) || hb === body) continue;
        if (new RegExp(`\\b${name}\\s*\\(`).test(body)) { seen.add(name); for (const x of scan(hb, file, seen, depth + 1)) found.add(x); }
      }
    }
    return found;
  };

  // a wrapper (`guard(fn)` returning `async (...args) => fn(...args)`) hides the real handler from String(fn): not local
  const WRAPPER = /\b\w+\s*\(\s*\.\.\.\w+|\.apply\s*\(|\bfn\s*\(/;
  const net = (body, file, seen = new Set(), depth = 0) => {
    if (NET.test(body) || (depth === 0 && WRAPPER.test(body))) return true;
    if (depth >= 4) return false;
    for (const [name, hb] of Object.entries(deep[file] || {})) {
      if (seen.has(name) || hb === body) continue;
      if (new RegExp(`\\b${name}\\s*\\(`).test(body)) { seen.add(name); if (net(hb, file, seen, depth + 1)) return true; }
    }
    // a call into another module (an import used as a function) may reach out: not local
    const imported = [...(fileSrc[file] || '').matchAll(/^import\s+\{([^}]+)\}\s+from\s+['"][^'"]+['"]/gm)].flatMap((m) => m[1].split(',').map((x) => x.trim().split(/\s+as\s+/).pop()).filter(Boolean));
    return imported.some((n) => new RegExp(`\\b${n}\\s*\\(`).test(body));
  };
  const leaves = {}, local = [];
  const walk = (cmd, path) => {
    for (const sub of cmd.commands) {
      if (sub.name() === 'help') continue;
      const p = [...path, sub.name()];
      if (sub._actionHandler) {
        const k = p.join(' ');
        const file = leafFile[k];
        const methods = file ? [...scan(String(sub.__fn || ''), file)].sort() : [];
        if (methods.length) leaves[k] = methods;
        if (file && !net(String(sub.__fn || ''), file)) local.push(k);
      }
      walk(sub, p);
    }
  };
  walk(program, []);
  const sorted = Object.fromEntries(Object.keys(leaves).sort().map((k) => [k, leaves[k]]));
  const body = JSON.stringify({ generated_by: 'cli/scripts/export-leaf-methods.mjs', note: 'leaves whose handler (or same-file helper it calls) issues a mutating HTTP call', mutating: sorted, local_note: 'leaves whose handler and same-file helpers reach no client, ctx, fetch, http or imported helper: they read only this machine', local: local.sort() }, null, 1) + '\n';
  if (check) {
    const cur = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
    if (cur !== body) { console.error('cli-leaf-methods.json is stale; run: node cli/scripts/export-leaf-methods.mjs'); process.exitCode = 1; }
    else console.log(`cli-leaf-methods.json is current (${Object.keys(sorted).length} mutating leaves, ${local.length} local)`);
  } else { writeFileSync(OUT, body); console.log(`wrote ${Object.keys(sorted).length} mutating leaves, ${local.length} local`); }
} finally { rmSync(sandboxHome, { recursive: true, force: true }); }
process.exit(process.exitCode || 0);
