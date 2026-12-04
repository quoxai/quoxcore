#!/usr/bin/env node
// TRUST-LAYER P1: keeps the dashboard's copies honest.
//
//   node services/shared/trust/sync-trust-vectors.mjs [--ward <dir>]           # copy vectors + CLI core, write MANIFEST.json
//   node services/shared/trust/sync-trust-vectors.mjs [--ward <dir>] --check   # exit 1 on any drift
//
// 1. Copies the shared trust vectors from the WARD spec repo (vectors/trust/) into
//    services/shared/trust/vectors/, so tests never read a sibling path at test time.
//    Only vector data is copied (*.json under canon/, keyset/, envelope/ and README.md);
//    the generators stay in the spec repo. MANIFEST.json records the source commit and a
//    sha256 per file; services/collector/test/trustVectors.test.js re-hashes the copy on
//    every run, and --check compares the copy with the spec repo.
// 2. Copies services/shared/trust/trustCore.cjs to cli/lib/trust/trustCore.cjs (the CLI
//    ships as its own package and cannot import services/). --check fails if they differ;
//    a collector test asserts the same, so drift also fails the suite without --ward.
//
// --ward defaults to ../ward beside the repo root (the WARD spec repo checkout).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');
const DEST = join(HERE, 'vectors');
const CORE = join(HERE, 'trustCore.cjs');
const CLI_CORE = join(ROOT, 'cli', 'lib', 'trust', 'trustCore.cjs');
const args = process.argv.slice(2);
const CHECK = args.includes('--check');
const wi = args.indexOf('--ward');
const WARD = wi >= 0 ? resolve(args[wi + 1]) : resolve(ROOT, '..', 'ward');
const SRC = join(WARD, 'vectors', 'trust');

const sha = (b) => createHash('sha256').update(b).digest('hex');
function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}
const wanted = (rel) => rel === 'README.md' || (/^(canon|keyset|envelope)\//.test(rel) && rel.endsWith('.json'));

let drift = 0;
const coreSame = existsSync(CLI_CORE) && readFileSync(CORE).equals(readFileSync(CLI_CORE));

if (CHECK) {
  if (!coreSame) { drift++; console.error('DRIFT cli/lib/trust/trustCore.cjs differs from services/shared/trust/trustCore.cjs'); }
  if (!existsSync(SRC)) {
    console.error(`no vectors at ${SRC} (pass --ward <ward checkout>); only the CLI core copy was checked`);
    process.exit(drift ? 1 : 2);
  }
  const files = walk(SRC).map((p) => relative(SRC, p).split('\\').join('/')).filter(wanted);
  const manifest = JSON.parse(readFileSync(join(DEST, 'MANIFEST.json'), 'utf8'));
  const listed = new Set(Object.keys(manifest.files));
  for (const rel of files) {
    const src = readFileSync(join(SRC, rel));
    const dst = existsSync(join(DEST, rel)) ? readFileSync(join(DEST, rel)) : null;
    if (!dst || !src.equals(dst)) { drift++; console.error(`DRIFT ${rel}`); }
    if (manifest.files[rel] !== sha(src)) { drift++; console.error(`MANIFEST ${rel}`); }
    listed.delete(rel);
  }
  for (const rel of listed) { drift++; console.error(`EXTRA ${rel} (not in the spec repo)`); }
  if (drift) { console.error(`check FAILED: ${drift} difference(s); run node services/shared/trust/sync-trust-vectors.mjs`); process.exit(1); }
  console.log(`check OK: ${files.length} vector files match ${SRC}; CLI trust core matches`);
  process.exit(0);
}

mkdirSync(dirname(CLI_CORE), { recursive: true });
copyFileSync(CORE, CLI_CORE);
if (!existsSync(SRC)) {
  console.error(`no vectors at ${SRC} (pass --ward <ward checkout>); copied the CLI trust core only`);
  process.exit(2);
}
const files = walk(SRC).map((p) => relative(SRC, p).split('\\').join('/')).filter(wanted);
let commit = null;
try { commit = execFileSync('git', ['-C', WARD, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* not a git checkout */ }
rmSync(DEST, { recursive: true, force: true });
const manifest = { source: 'github.com/quoxai/ward vectors/trust', commit, files: {} };
for (const rel of files) {
  const buf = readFileSync(join(SRC, rel));
  mkdirSync(dirname(join(DEST, rel)), { recursive: true });
  writeFileSync(join(DEST, rel), buf);
  manifest.files[rel] = sha(buf);
}
writeFileSync(join(DEST, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`synced ${files.length} files from ${SRC} @ ${commit ?? 'unknown'}; CLI trust core copied`);
