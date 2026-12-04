// ENQRYPT-NOTES: review PoC p10 (F11), adapted from quoxai/enqrypt review/poc/p10-cli-floor-file-fail-open.mjs
// (commit 6c3a109) to run against THIS CLI. The original read a truncated floor file and expected 0; the fixed
// CLI is expected to refuse, so a refusal is reported (not crashed on). CONFIRMED = the weakness is present.
// Run: node cli/scripts/enqrypt-review-poc/p10-cli-floor-file-fail-open.mjs
import { mkdtemp, writeFile, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const mod = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../lib/commands/notesSeal.js')).href;
const { readFloor, bumpFloor } = await import(mod);
const verdict = (ok, label) => console.log(`${ok ? 'CONFIRMED' : 'REFUTED'}: ${label}`);
const tryFloor = (d, o) => { try { return readFloor(d, o); } catch (e) { return `REFUSED (${e.message.slice(0, 90)}...)`; } };
const root = await mkdtemp(path.join(tmpdir(), 'p10-'));
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
try {
  bumpFloor(root, A, 7); bumpFloor(root, B, 9);
  console.log('floors before:', readFloor(root, A), readFloor(root, B));
  const f = path.join(root, 'notes-floor.json');
  await writeFile(f, (await readFile(f, 'utf8')).slice(0, 20)); // simulated crash mid-write / torn file
  const afterTrunc = tryFloor(root, A);
  console.log('after truncation, readFloor A =', afterTrunc);
  let bumpAfter; try { bumpFloor(root, B, 9); bumpAfter = 'written'; } catch (e) { bumpAfter = 'REFUSED'; }
  console.log('next bump of B ->', bumpAfter, '| file =', (await readFile(f, 'utf8')).replace(/\s+/g, ' '));
  const failOpen = afterTrunc === 0;
  // Missing file after use: a fresh process (worker) has no in-memory floor, only the marker file.
  await unlink(f);
  const missing = await new Promise((res) => {
    const w = new Worker(`const { parentPort } = require('node:worker_threads'); import(${JSON.stringify(mod)}).then((m) => { try { parentPort.postMessage(m.readFloor(${JSON.stringify(root)}, '${A}')); } catch (e) { parentPort.postMessage('REFUSED'); } });`, { eval: true });
    w.on('message', res); w.on('error', (e) => res('error ' + e.message));
  });
  console.log('floor file deleted, fresh process reads A =', missing);
  // Lost update: N workers each bump a distinct object concurrently, in a fresh directory.
  const root2 = await mkdtemp(path.join(tmpdir(), 'p10b-'));
  const N = 16;
  await Promise.all(Array.from({ length: N }, (_, i) => new Promise((res) => {
    const w = new Worker(`import(${JSON.stringify(mod)}).then(m=>{for(let k=0;k<20;k++)m.bumpFloor(${JSON.stringify(root2)}, 'obj-${i}', k+1)})`, { eval: true });
    w.on('exit', res); w.on('error', res);
  })));
  let all = {}; try { all = JSON.parse(await readFile(path.join(root2, 'notes-floor.json'), 'utf8')); } catch { all = null; }
  const kept = all ? Object.keys(all).length : 'file corrupt (JSON parse failed)';
  console.log(`concurrent bumps of ${N} distinct objects: entries kept =`, kept);
  await rm(root2, { recursive: true, force: true });
  verdict(failOpen || missing === 0, 'corrupt or missing floor file resets rollback floors to 0');
  verdict(kept !== N, 'concurrent floor writes lose updates or corrupt the file');
} finally { await rm(root, { recursive: true, force: true }); }
