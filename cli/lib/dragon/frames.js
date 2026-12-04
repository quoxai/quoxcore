/**
 * Smooth companion playback. Rendering a dragonlab frame costs 100 ms to over a second (Hyperion), and the old path did it
 * synchronously inside every Ink render, so the whole TUI hitched and the dragon juddered. The classic Q dragon is smooth
 * because its frames are cheap and the shared clock paces them. This does the same for companions: time is quantised to
 * the clock's frame step, frames are rendered OFF the main thread (a worker, see renderWorker.js) a few steps ahead of the
 * playhead into a cache, and the renderer only ever READS the cache. A frame that is not ready yet is held (the last one
 * shown stays), never rendered inline. The same quantised time returns the same frame object, so an unchanged frame costs
 * Ink no output at all.
 */
import { fileURLToPath, pathToFileURL } from 'node:url';

/** One animation step, the shared clock's FRAME_MS (about 12 fps). */
export const STEP_MS = 83;
/** How many steps ahead of the playhead the worker is asked to fill. */
export const LOOKAHEAD = 3;
/**
 * Memory bound for the frame cache, in estimated bytes. A cached frame is its rows of pointers to shared cells (internFrame) plus
 * its ready-made truecolor rows: measured about 16 KB at 52x15 and 26 KB at 66x22, so a full 12 s loop (145 steps) is about 2 to 4 MB
 * and the cache holds eight or more clips. Over budget, whole clips are dropped least recently used first, never the one playing; if the playing clip
 * alone would exceed it, background filling stops and only the lookahead is kept.
 */
export const CACHE_BUDGET_BYTES = 32 * 1024 * 1024;
const POOL_MAX = 65536;

export const quantise = (ms) => Math.max(0, Math.round((Number(ms) || 0) / STEP_MS) * STEP_MS);
const mod = (x, n) => ((x % n) + n) % n;

/** Replace equal cells with one shared object (pool), so a cached frame holds pointers rather than its own cells. Mutates and returns frame. */
export function internFrame(frame, pool) {
  if (pool.size > POOL_MAX) pool.clear();
  for (const row of frame) {
    if (!Array.isArray(row)) continue;
    for (let i = 0; i < row.length; i++) {
      const c = row[i];
      if (!c || typeof c !== 'object') continue;
      const k = `${c.ch}|${c.rgb ? c.rgb.join(',') : ''}|${c.bg ? c.bg.join(',') : ''}|${c.bold ? 1 : 0}`;
      const hit = pool.get(k);
      if (hit) row[i] = hit; else pool.set(k, c);
    }
  }
  return frame;
}
const frameBytes = (f) => {
  if (Number.isFinite(f?.bytes)) return f.bytes;
  if (!Array.isArray(f)) return 64;
  let n = 64;
  for (const r of f) n += 64 + (Array.isArray(r) ? r.length * 8 : String(r).length * 2);
  if (Array.isArray(f.lines)) for (const l of f.lines) n += 64 + l.length * 2;
  return n;
};

/**
 * Where the art goes: as much of the window as the art can use, up to dragonlab's --large size (120x36), the owner's ask on
 * 2026-11-11 ("lost detail"). Height leaves 18 rows for the rest of the live region (what the old 22-at-40-rows slot left, so the
 * live region never outgrows the window and Ink never wipes it); under 40 rows it stays the old 15. Width leaves 26 columns for the
 * caption and is no wider than the art's own shape needs at that height (about 10 columns per 3 rows, never under the old 52).
 * Below ART_MIN a one-line label is used instead.
 */
export const ART_MIN_COLS = 64, ART_MIN_ROWS = 30;
export const ART_MAX_COLS = 120, ART_MAX_ROWS = 36, LIVE_REGION_ROWS = 18, CAPTION_COLS = 26;
export function companionSlot(cols, rows) {
  const big = cols >= ART_MIN_COLS && rows >= ART_MIN_ROWS;
  if (!big) return { showArt: false, cols: 0, rows: 0 };
  const r = rows >= 40 ? Math.min(ART_MAX_ROWS, rows - LIVE_REGION_ROWS) : 15; // under 40 rows: the old 15-row slot, unchanged
  const shape = Math.min(ART_MAX_COLS, Math.max(52, Math.round((r * 10) / 3)));
  return { showArt: true, cols: Math.max(28, Math.min(shape, cols - CAPTION_COLS)), rows: r };
}

/**
 * Cache + playhead. `backend.render(req) -> Promise<frame>` does the real work somewhere else, at most `backend.size` requests in flight.
 * When the backend knows a scene's clip length (`backend.period(scene)`, the worker reads dragonlab's clip tables), the clip LOOPS:
 * time is taken modulo the clip, motionTime follows it (the way dragonlab's own --scene playback draws a clip), and the whole loop is
 * drawn once in the background from the playhead onwards. After that, every step is a cache read and playback never waits on drawing.
 * Scenes with no known length, and still mode, are drawn on demand a few steps ahead, as before.
 */
export function createPlayhead(backend, { onFirst = () => {}, lookahead = LOOKAHEAD, clock = () => Date.now(), budgetBytes = CACHE_BUDGET_BYTES } = {}) {
  const cache = new Map(), pending = new Set(), used = new Map();
  const conc = Math.max(1, backend.size || 1); // the backend may be a pool: keep every worker busy
  let last = null, disposed = false, failed = null, renders = 0, ema = 100, bytes = 0, seq = 0, active = null, capped = null, fill = null, paused = false;
  const keyOf = (r) => `${r.scene}|${r.time}|${r.motionTime}|${r.cols}x${r.rows}`;
  const clipOf = (r) => `${r.scene}|${r.cols}x${r.rows}`;
  const loopOf = (r, still) => {
    if (still || typeof backend.period !== 'function') return 0;
    const p = Number(backend.period(r.scene));
    return p > 0 ? Math.max(STEP_MS, Math.round(p / STEP_MS) * STEP_MS) : 0;
  };
  const drop = (k) => { const e = cache.get(k); if (e) { cache.delete(k); bytes -= e.b; } };
  function put(k, f, clip) {
    if (cache.has(k)) return;
    const b = frameBytes(f);
    cache.set(k, { f, clip, b }); bytes += b;
    while (bytes > budgetBytes) {
      let victim = null, oldest = Infinity;
      for (const [c, t] of used) if (c !== active && t < oldest) { oldest = t; victim = c; }
      if (victim) { for (const [kk, e] of cache) if (e.clip === victim) drop(kk); used.delete(victim); continue; }
      // the playing clip alone is over budget: stop filling it and keep only the newest frames
      capped = active;
      for (const kk of cache.keys()) { if (bytes <= budgetBytes) break; if (kk !== k) drop(kk); }
      break;
    }
  }
  function pump(wants) {
    for (const next of wants) {
      if (pending.size >= conc || disposed || failed) return;
      const k = keyOf(next);
      if (cache.has(k) || pending.has(k)) continue;
      pending.add(k); renders++;
      const began = clock(), clip = clipOf(next);
      Promise.resolve().then(() => backend.render(next)).then((f) => {
        ema = ema * 0.7 + (clock() - began) * 0.3;
        if (f && !disposed) { put(k, f, clip); const first = !last; last = f; if (first) onFirst(); }
      }, (e) => { failed = e; }).finally(() => { pending.delete(k); if (!disposed && !paused) pump(fillWants()); });
    }
  }
  /** The rest of the playing loop, from the playhead onwards (nothing for an unlooped scene or a capped clip). */
  function fillWants() {
    if (!fill || capped === clipOf(fill.req)) return [];
    const { req, P, t0 } = fill, n = P / STEP_MS, i0 = t0 / STEP_MS;
    return Array.from({ length: n }, (_, i) => { const t = mod(i0 + i, n) * STEP_MS; return { ...req, time: t, motionTime: t }; });
  }
  return {
    /**
     * The frame to draw for this scene/time: the cached one for this step, else the newest earlier one (held), else the last
     * one shown. null before the first ever arrives. The worker is asked for the step the playhead will be at when the
     * render lands (now + the measured render time), so a slow character still plays at the rate it can render, never stalls the TUI.
     */
    frame(req, { still = false } = {}) {
      const P = loopOf(req, still);
      const t0 = P ? quantise(req.time) % P : quantise(req.time);
      const base = P
        ? (i) => { const t = mod(t0 + i * STEP_MS, P); return { ...req, time: t, motionTime: t }; }
        : (i) => ({ ...req, time: t0 + i * STEP_MS, motionTime: quantise(req.motionTime) + i * STEP_MS });
      paused = false;
      const clip = clipOf(req);
      if (clip !== active && capped === active) capped = null;
      active = clip; used.set(clip, ++seq);
      fill = P ? { req: { scene: req.scene, cols: req.cols, rows: req.rows }, P, t0 } : null;
      const lead = still ? 0 : Math.min(6, Math.ceil(ema / STEP_MS));
      pump(still ? [base(0)] : [...Array.from({ length: Math.max(lookahead, conc * 2) + 1 }, (_, i) => base(lead + i)), ...fillWants()]);
      for (let back = 0; back <= 4; back++) {
        const hit = cache.get(keyOf(base(-back)));
        if (hit) { last = hit.f; return hit.f; }
      }
      return last;
    },
    /**
     * The dragon left the screen: draw nothing more until frame() is asked again. Renders already in flight (at most one per worker)
     * finish and are kept; the rest of the loop is not drawn in the background. Detach/exit terminate the workers (dispose).
     */
    pause() { paused = true; fill = null; },
    get paused() { return paused; },
    get error() { return failed; },
    get renders() { return renders; },
    get size() { return cache.size; },
    get bytes() { return bytes; },
    get busy() { return pending.size; },
    get lead() { return Math.min(6, Math.ceil(ema / STEP_MS)); },
    dispose() { disposed = true; cache.clear(); used.clear(); bytes = 0; backend.dispose?.(); },
  };
}

/**
 * The real backend: worker threads that load the character once and render on request (a small pool, because the heavier
 * characters take several frame steps to render and the pool renders upcoming steps in parallel). Rejects if no worker can start.
 */
export async function createWorkerBackend({ root, id, still = false, mono = false, size = null, colour = 'basic' }, { Worker, cpus = null } = {}) {
  const W = Worker || (await import('node:worker_threads')).Worker;
  const avail = cpus ?? (await import('node:os')).availableParallelism?.() ?? 2;
  const n = Math.max(1, Math.min(size ?? 3, avail - 1));
  const file = fileURLToPath(new URL('./renderWorker.js', import.meta.url));
  const waiting = new Map(), pool = new Map();
  let seq = 0, dead = null, periods = {};
  const fail = (e) => { dead = e; for (const w of waiting.values()) w.reject(e); waiting.clear(); };
  const spawn = () => new Promise((resolve, reject) => {
    const worker = new W(file, { workerData: { root, id, colour } });
    worker.unref?.();
    worker.once('error', (e) => { fail(e); reject(e); });
    worker.on('message', (m) => {
      if (m.type === 'ready') { if (m.periods && typeof m.periods === 'object') periods = m.periods; return resolve({ worker, load: 0 }); }
      const w = waiting.get(m.seq); if (!w) return;
      waiting.delete(m.seq); w.slot.load--;
      if (m.type === 'frame') { const f = internFrame(m.frame, pool); if (Array.isArray(m.lines)) f.lines = m.lines; w.resolve(f); } else w.reject(new Error(m.code || 'render failed'));
    });
    worker.once('exit', (c) => { fail(new Error(`render worker exited (${c})`)); reject(dead); });
  });
  const slots = await Promise.all(Array.from({ length: n }, spawn));
  return {
    size: n,
    /** The scene's clip length in ms from dragonlab's clip table, or null when unknown. */
    period: (scene) => (Object.hasOwn(periods, scene) ? periods[scene] : null),
    render: (req) => new Promise((resolve, reject) => {
      if (dead) return reject(dead);
      const slot = slots.reduce((a, b) => (b.load < a.load ? b : a));
      const s = ++seq; slot.load++; waiting.set(s, { resolve, reject, slot });
      slot.worker.postMessage({ seq: s, req: { ...req, still, mono } });
    }),
    dispose() { fail(new Error('disposed')); for (const s of slots) s.worker.terminate(); },
  };
}

/** Test/fallback helper: path-to-URL for a dragonlab module. */
export const labModule = (root, ...p) => pathToFileURL([root, 'integration', 'companions-v1', ...p].join('/')).href;
