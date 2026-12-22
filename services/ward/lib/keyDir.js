/**
 * Prepare the WARD key directory without Node's recursive mkdir.
 *
 * FND_01M9AC70EB5T7968J8H6DRJ4N4: mkdirSync(dir, { recursive: true }) spins forever in C++ when mkdir of the leaf
 * returns ENOENT while its parent exists (procfs does this), which wedged the collector main thread at 100% CPU.
 * Here each missing ancestor is created with a plain mkdir, top down, so any failure throws at once.
 */
import { mkdirSync, statSync } from 'fs';
import { dirname, resolve } from 'path';

export function ensureKeyDir(dir) {
  const target = resolve(dir);
  const missing = [];
  let cur = target;
  for (;;) {
    let st = null;
    try { st = statSync(cur); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (st) {
      if (!st.isDirectory()) { const e = new Error(`not a directory: ${cur}`); e.code = 'ENOTDIR'; throw e; }
      break;
    }
    missing.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    try { mkdirSync(missing[i]); } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
}
