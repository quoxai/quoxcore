#!/usr/bin/env node
/**
 * Bake the animated delegation stage clips (lib/quoxon/delegationDragonClips/<id>.qdc) from the dragon lab art bundled with
 * the CLI, for every character in delegationStage.js STAGE_CLIPS (phase 1: Argus).
 * Usage: node scripts/bake-delegation-clips.mjs   (rerun after scripts/sync-dragonlab.mjs refreshes vendor/dragonlab)
 *
 * Each clip is drawn at the lab's native --large size (120x36) at the shared playhead's step (STEP_MS, 12 fps): the take-off
 * clip once through, the work clip for exactly one loop, plus one still. Lab frames cost about a second each to draw, which
 * is why this happens here and never in the TUI. One camera for the whole set: the blank border common to EVERY frame is
 * trimmed (never per frame, so the dragon does not jitter). Lossless: the exact lab colours go into the palette.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STAGE_CLIPS } from '../lib/quoxon/delegationStage.js';
import { STEP_MS } from '../lib/dragon/frames.js';
import { encodeClipPack, decodeClipPack, NO_COLOUR } from '../lib/quoxon/dragonClipPack.js';

const NATIVE = { cols: 120, rows: 36 };
const root = fileURLToPath(new URL('../vendor/dragonlab', import.meta.url));
const { loadCharacter, clipPeriods } = await import(pathToFileURL(`${root}/integration/companions-v1/characters.mjs`).href);
const source = Object.fromEntries(readFileSync(`${root}/SOURCE`, 'utf8').split('\n').filter(l => /^[a-z-]+: /.test(l)).map(l => l.split(': ')));
const outDir = fileURLToPath(new URL('../lib/quoxon/delegationDragonClips/', import.meta.url));
mkdirSync(outDir, { recursive: true });

/** Clip lengths: the adapter contract where it has them, else the character's own _CLIPS table. */
async function periods(id) {
  const p = await clipPeriods(id);
  if (p) return p;
  const mod = await import(pathToFileURL(`${root}/design/${id}/v3/character.mjs`).href);
  const table = Object.values(mod).find(v => Array.isArray(v) && v.every(c => c && typeof c.id === 'string'));
  return Object.fromEntries(table.map(c => [c.id, c.duration]));
}

for (const [id, spec] of Object.entries(STAGE_CLIPS)) {
  const actor = await loadCharacter(id);
  const len = await periods(id);
  const draw = (scene, t, still = false) => {
    const r = actor.render(scene, t, { cols: NATIVE.cols, rows: NATIVE.rows, still, mono: false, motionTime: t });
    if (!r?.ok) throw new Error(`${id} ${scene}@${t}: ${r?.code || 'render failed'}`);
    return r.frame;
  };
  const frames = [], clips = {};
  const began = Date.now();
  frames.push(draw(spec.still, 0, true));
  clips.still = { scene: spec.still, start: 0, count: 1 };
  for (const phase of ['takeoff', 'work', 'land']) {
    const scene = spec[phase];
    if (!scene) continue;
    if (!(len[scene] > 0)) throw new Error(`${id}: no length for clip ${scene}`);
    const count = Math.max(1, Math.round(len[scene] / STEP_MS));
    clips[phase] = { scene, start: frames.length, count, loop: phase === 'work' };
    for (let i = 0; i < count; i++) frames.push(draw(scene, i * STEP_MS));
    process.stdout.write(`  ${id} ${phase} (${scene}): ${count} frames\n`);
  }
  // One camera: the union of every frame's drawn cells.
  let top = Infinity, bottom = -1, left = Infinity, right = -1;
  const ink = (c) => c && c.ch !== ' ' && c.ch !== '⠀';
  for (const f of frames) f.forEach((row, y) => row.forEach((c, x) => { if (ink(c)) { top = Math.min(top, y); bottom = Math.max(bottom, y); left = Math.min(left, x); right = Math.max(right, x); } }));
  const cols = right - left + 1, rows = bottom - top + 1, n = cols * rows;
  const palette = [], pal = new Map();
  const packed = frames.map((f) => {
    const mask = new Uint8Array(n), col = new Uint16Array(n).fill(NO_COLOUR);
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      const c = f[top + y]?.[left + x];
      if (!ink(c)) continue;
      const code = c.ch.codePointAt(0) - 0x2800;
      if (!(code > 0 && code <= 0xff)) throw new Error(`${id}: cell ${c.ch} is not braille; this pack format holds braille art only`);
      if (c.bg) throw new Error(`${id}: braille cell with a background colour is not supported`);
      mask[y * cols + x] = code;
      if (c.rgb) {
        const k = c.rgb.join(',');
        if (!pal.has(k)) { if (palette.length >= NO_COLOUR) throw new Error(`${id}: more than ${NO_COLOUR} colours`); pal.set(k, palette.length); palette.push(c.rgb.map(v => Math.round(v))); }
        col[y * cols + x] = pal.get(k);
      }
    }
    return { mask, col };
  });
  const meta = { v: 1, id, name: actor.name, version: actor.version, kind: 'braille', cols, rows, native: NATIVE, crop: { top, left }, fps: Math.round(1000 / STEP_MS), stepMs: STEP_MS, clips, lab: { repo: source.repo, commit: source.commit, second: source['second-commit'] || null } };
  const buf = encodeClipPack({ meta, palette, frames: packed });
  // Prove it is lossless before writing: every cell of every frame decodes to the lab's own cell.
  const back = decodeClipPack(buf);
  frames.forEach((f, i) => back.cells(i).forEach((row, y) => row.forEach((c, x) => {
    const o = f[top + y]?.[left + x], want = ink(o) ? `${o.ch}|${o.rgb ? o.rgb.map(v => Math.round(v)).join(',') : ''}` : ' |';
    if (`${c.ch}|${c.rgb ? c.rgb.join(',') : ''}` !== want) throw new Error(`${id}: frame ${i} cell ${x},${y} does not round trip`);
  })));
  writeFileSync(`${outDir}${spec.file}`, buf);
  const raw = frames.length * n * 3;
  console.log(`baked ${id}: ${frames.length} frames at ${cols}x${rows} (camera cropped from ${NATIVE.cols}x${NATIVE.rows}), ${palette.length} colours, ${buf.length} bytes (raw ${raw}), ${((Date.now() - began) / 1000).toFixed(0)} s`);
}
