#!/usr/bin/env node
/**
 * Static-ish binding check for server.js. Loads every module server.js requires (top-level `require('...')` forms)
 * and asserts each NAMED binding it destructures actually exists on that module's exports. Catches the
 * "renamed/typo'd export" class (2026-10-26 notesCall vs notesqCall) without booting the whole collector.
 *
 * Usage: node scripts/check-server-bindings.js [path/to/server.js]    exit 0 clean, 1 problems (printed one per line)
 * Run in a scratch process: modules are really loaded, so give it a throwaway data dir (see test/serverBindings.test.js).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const Module = require('module');

// Top-level only (column 0): indented requires are lazy/optional and may legitimately fail.
// `const { a, b: c, d = 1 } = require('x')` (possibly multi-line, optional trailing `.prop`/call-free), and
// `const { a } = require('x').y` is skipped (member access, not a plain export list).
const DESTRUCT_RE = /^(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)\s*;/gm;

function extract(src) {
  const found = [];
  let m;
  DESTRUCT_RE.lastIndex = 0;
  while ((m = DESTRUCT_RE.exec(src))) {
    const line = src.slice(0, m.index).split('\n').length;
    const names = m[1]
      .split(',')
      .map((s) => s.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim())
      .filter(Boolean)
      .map((s) => s.split(':')[0].split('=')[0].trim())
      .filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
    found.push({ line, spec: m[2], names });
  }
  return found;
}

function check(serverPath) {
  const src = fs.readFileSync(serverPath, 'utf8');
  const req = Module.createRequire(serverPath);
  const problems = [];
  let modules = 0, names = 0;
  for (const { line, spec, names: wanted } of extract(src)) {
    let mod;
    try { mod = req(spec); } catch (e) {
      problems.push(`server.js:${line} cannot load ${spec}: ${String(e.message).split('\n')[0]}`);
      continue;
    }
    modules++;
    for (const n of wanted) {
      names++;
      if (mod == null || !(n in Object(mod))) problems.push(`server.js:${line} ${spec} has no export "${n}"`);
    }
  }
  return { problems, modules, names };
}

module.exports = { check, extract };

if (require.main === module) {
  const target = path.resolve(process.argv[2] || path.join(__dirname, '..', 'server.js'));
  const { problems, modules, names } = check(target);
  if (problems.length) { console.error(problems.join('\n')); console.error(`BINDING CHECK FAILED: ${problems.length} problem(s)`); process.exit(1); }
  console.log(`BINDING CHECK OK: ${names} named bindings across ${modules} modules`);
  process.exit(0);
}
