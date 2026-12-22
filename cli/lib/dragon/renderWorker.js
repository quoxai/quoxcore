/**
 * Worker thread: loads one dragonlab character and renders frames on request, so the TUI thread never does. See frames.js.
 * On ready it reports the character's clip lengths (dragonlab's own clip table: characters.mjs clipPeriods for the newer entries, else found
 * through the character's review module) so the
 * playhead can loop each clip and draw it only once. With colour 'truecolor' each frame also carries its rows as ready-made truecolor
 * strings from dragonlab's qart.cellsToAnsi, the exact escapes dragonlab writes (colour.js says why).
 */
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const { root, id, colour = 'basic' } = workerData;
const mod = await import(pathToFileURL(`${root}/integration/companions-v1/characters.mjs`).href);
const actor = await mod.loadCharacter(id);

// characters.mjs plays Sentinel's scan forward then back over 5 s (twice its 2.5 s clip), so that clip loops at 5 s.
const LOOP_OVERRIDE = { sentinel: { scan: 5000 } };
async function clipPeriods() {
  // Newer lab entries publish their clip table through the adapter contract (characters.mjs clipPeriods); the original fifteen
  // return null there and keep the review-module lookup below.
  try {
    const own = typeof mod.clipPeriods === 'function' ? await mod.clipPeriods(id) : null;
    if (own && Object.keys(own).length) return { ...own, ...LOOP_OVERRIDE[id] };
  } catch { /* fall through to the review module */ }
  try {
    const review = mod.reviewPath(id), src = readFileSync(review, 'utf8');
    for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']+)'/g)) {
      const name = m[1].split(',').map((s) => s.trim()).find((s) => /_CLIPS$/.test(s));
      if (!name) continue;
      const clips = (await import(pathToFileURL(resolve(dirname(review), m[2])).href))[name];
      if (!Array.isArray(clips)) continue;
      const out = {};
      for (const c of clips) if (c && typeof c.id === 'string' && Number(c.duration) > 0) out[c.id] = Number(c.duration);
      return { ...out, ...LOOP_OVERRIDE[id] };
    }
  } catch { /* no clip table: the playhead falls back to drawing on demand */ }
  return {};
}
const periods = await clipPeriods();
let toAnsi = null;
if (colour === 'truecolor') {
  try { toAnsi = (await import(pathToFileURL(`${root}/vendor/quox-dragon/qart.js`).href)).cellsToAnsi; } catch { toAnsi = null; }
}

parentPort.on('message', ({ seq, req }) => {
  try {
    const r = actor.render(req.scene, req.time, { cols: req.cols, rows: req.rows, still: req.still, mono: req.mono, motionTime: req.motionTime });
    if (!r || !r.ok) parentPort.postMessage({ type: 'error', seq, code: r?.code || 'render failed' });
    else parentPort.postMessage({ type: 'frame', seq, frame: r.frame, lines: toAnsi && !req.mono ? toAnsi(r.frame) : null });
  } catch (e) { parentPort.postMessage({ type: 'error', seq, code: e.message }); }
});
parentPort.postMessage({ type: 'ready', periods });
