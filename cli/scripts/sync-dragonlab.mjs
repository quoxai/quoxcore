#!/usr/bin/env node
/**
 * Refresh cli/vendor/dragonlab from a dragonlab checkout.
 * Usage: node scripts/sync-dragonlab.mjs /path/to/dragonlab   (or: scripts/sync-dragonlab.sh /path)
 * Starts at integration/companions-v1/{lucid,hyperion,seer,sentinel,drago,cipher,vulcan,quoxperticus,janus,argus,archivist,architect,daedalus,roady,weaver,view}.mjs and follows every relative
 * './x' or '../x' string (static imports, dynamic import(), new URL(...)) so exactly the files
 * the runtime loader needs are copied, keeping the repo-relative layout. Test dirs are skipped.
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const src = resolve(process.argv[2] || process.env.QUOX_DRAGONLAB || '');
if (!process.argv[2] && !process.env.QUOX_DRAGONLAB) { console.error('usage: sync-dragonlab.mjs <dragonlab checkout>'); process.exit(2); }
const dest = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'dragonlab');
const entry = ['lucid', 'hyperion', 'seer', 'sentinel', 'drago', 'cipher', 'vulcan', 'quoxperticus', 'janus', 'argus', 'archivist', 'architect', 'daedalus', 'roady', 'weaver', 'view'].map((n) => `integration/companions-v1/${n}.mjs`);
const seen = new Set(), queue = [...entry];
while (queue.length) {
  const rel = queue.pop();
  if (seen.has(rel)) continue;
  const abs = join(src, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) { console.error(`missing in checkout: ${rel}`); process.exit(1); }
  seen.add(rel);
  if (!/\.m?js$/.test(rel)) continue;
  for (const m of readFileSync(abs, 'utf8').matchAll(/['"`](\.{1,2}\/[^'"`$]+)['"`]/g)) {
    const next = relative(src, resolve(dirname(abs), m[1]));
    if (!next.startsWith('..') && !/(^|\/)test\//.test(next) && /\.(m?js|svg|json)$/.test(next)) queue.push(next);
  }
}
const git = (...a) => execFileSync('git', ['-C', src, ...a], { encoding: 'utf8' }).trim();
const sha = git('rev-parse', 'HEAD'), branch = git('rev-parse', '--abbrev-ref', 'HEAD');
rmSync(dest, { recursive: true, force: true });
for (const rel of [...seen].sort()) { mkdirSync(dirname(join(dest, rel)), { recursive: true }); writeFileSync(join(dest, rel), readFileSync(join(src, rel))); }
writeFileSync(join(dest, 'SOURCE'), `repo: quoxai/dragonlab\ncommit: ${sha}\nbranch: ${branch}\nfiles: ${seen.size}\n`);
console.log(`vendored ${seen.size} files from dragonlab ${sha.slice(0, 12)} (${branch}) into ${dest}`);
if (git('status', '--porcelain')) console.warn('warning: source checkout has uncommitted changes; the SHA does not describe the copy');
