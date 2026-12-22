/**
 * Scale-to-fit for the delegation stage (owner 2026-12-18: "can't it adapt to the width of the terminal?"). Pure.
 *
 * Lab art is a cell grid, not an image, so it is never resized as text. Each cell is decoded into the samples its glyph
 * really draws, the samples are box-averaged down (area weights, no nearest-neighbour), and the result is packed back into
 * the same kind of glyph:
 *   braille    one cell = 2x4 dots in the cell's foreground colour (the Argus art, and most lab characters)
 *   halfblock  one cell = 2 vertical samples (upper/lower half block, foreground + background)
 * A target sample is on when at least half its box is covered (so holes such as eyes survive when they are big enough),
 * and its colour is the coverage-weighted average of the on samples only: transparent never darkens an edge. At the native
 * size nothing is resampled. The output is the qart cell shape ({ch, rgb, bg}), so qart's cellsToAnsi writes it.
 */

const BRAILLE = 0x2800;
/** Braille dot bit for (x, y) inside a cell: dots 1-3 left column, 4-6 right, 7 and 8 the bottom row. */
const BIT = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];

/**
 * For each of `dst` target samples, the source samples its box covers and by how much: a flat [src, weight, src, weight, ...]
 * list. Weights of one target sum to src/dst (the box width in source samples).
 */
export function axisWeights(src, dst) {
  const r = src / dst, out = [];
  for (let i = 0; i < dst; i++) {
    const a = i * r, b = (i + 1) * r, list = [];
    for (let j = Math.floor(a); j < Math.min(src, Math.ceil(b - 1e-9)); j++) {
      const w = Math.min(b, j + 1) - Math.max(a, j);
      if (w > 1e-9) list.push(j, Math.round(w * 1e9) / 1e9);
    }
    out.push(list);
  }
  return out;
}

/** g = {w, h, on: Uint8Array(w*h), rgb: Uint8Array(3*w*h)} -> the same shape at tw x th. */
export function boxDownsample(g, tw, th, threshold = 0.5) {
  const wx = axisWeights(g.w, tw), wy = axisWeights(g.h, th), area = (g.w / tw) * (g.h / th);
  const on = new Uint8Array(tw * th), rgb = new Uint8Array(3 * tw * th);
  for (let y = 0; y < th; y++) {
    const ly = wy[y];
    for (let x = 0; x < tw; x++) {
      const lx = wx[x];
      let cov = 0, r = 0, gg = 0, b = 0;
      for (let p = 0; p < ly.length; p += 2) {
        const row = ly[p] * g.w, vy = ly[p + 1];
        for (let q = 0; q < lx.length; q += 2) {
          const k = row + lx[q];
          if (!g.on[k]) continue;
          const w = vy * lx[q + 1];
          cov += w; r += w * g.rgb[3 * k]; gg += w * g.rgb[3 * k + 1]; b += w * g.rgb[3 * k + 2];
        }
      }
      if (cov > 0 && cov / area >= threshold - 1e-9) {
        const o = y * tw + x;
        on[o] = 1; rgb[3 * o] = Math.round(r / cov); rgb[3 * o + 1] = Math.round(gg / cov); rgb[3 * o + 2] = Math.round(b / cov);
      }
    }
  }
  return { w: tw, h: th, on, rgb };
}

const blank = { ch: ' ', rgb: null, bg: null };
const put = (g, k, c) => { g.on[k] = 1; if (c) { g.rgb[3 * k] = c[0]; g.rgb[3 * k + 1] = c[1]; g.rgb[3 * k + 2] = c[2]; } };
const colourAt = (g, k) => [g.rgb[3 * k], g.rgb[3 * k + 1], g.rgb[3 * k + 2]];

/** Braille cells -> dots (2 per cell across, 4 down). Anything that is not a braille glyph is empty. */
export function brailleToSamples(rows) {
  const cols = Math.max(0, ...rows.map(r => r.length)), w = cols * 2, h = rows.length * 4;
  const g = { w, h, on: new Uint8Array(w * h), rgb: new Uint8Array(3 * w * h) };
  rows.forEach((row, cy) => row.forEach((c, cx) => {
    const code = c?.ch ? c.ch.codePointAt(0) - BRAILLE : -1;
    if (!(code > 0 && code <= 0xff)) return;
    for (let y = 0; y < 4; y++) for (let x = 0; x < 2; x++) if (code & BIT[y][x]) put(g, (cy * 4 + y) * w + cx * 2 + x, c.rgb || [255, 255, 255]);
  }));
  return g;
}

/** Dots -> braille cells; a cell's colour is the plain average of its on dots. */
export function samplesToBraille(g) {
  const out = [];
  for (let cy = 0; cy < g.h / 4; cy++) {
    const row = [];
    for (let cx = 0; cx < g.w / 2; cx++) {
      let m = 0, n = 0, r = 0, gg = 0, b = 0;
      for (let y = 0; y < 4; y++) for (let x = 0; x < 2; x++) {
        const k = (cy * 4 + y) * g.w + cx * 2 + x;
        if (!g.on[k]) continue;
        m |= BIT[y][x]; n++; r += g.rgb[3 * k]; gg += g.rgb[3 * k + 1]; b += g.rgb[3 * k + 2];
      }
      row.push(m ? { ch: String.fromCodePoint(BRAILLE + m), rgb: [Math.round(r / n), Math.round(gg / n), Math.round(b / n)], bg: null } : { ...blank });
    }
    out.push(row);
  }
  return out;
}

/** Half-block cells -> samples (1 across, 2 down): '▀' fg over bg, '▄' bg over fg, '█' fg twice, ' ' bg twice (or empty). */
export function halfBlockToSamples(rows) {
  const w = Math.max(0, ...rows.map(r => r.length)), h = rows.length * 2;
  const g = { w, h, on: new Uint8Array(w * h), rgb: new Uint8Array(3 * w * h) };
  rows.forEach((row, cy) => row.forEach((c, x) => {
    if (!c) return;
    const top = (cy * 2) * w + x, bot = (cy * 2 + 1) * w + x;
    const [t, b] = c.ch === '▀' ? [c.rgb, c.bg] : c.ch === '▄' ? [c.bg, c.rgb] : c.ch === '█' ? [c.rgb, c.rgb] : [c.bg, c.bg];
    if (t) put(g, top, t);
    if (b) put(g, bot, b);
  }));
  return g;
}

/** Samples -> half-block cells. */
export function samplesToHalfBlock(g) {
  const out = [];
  for (let cy = 0; cy < g.h / 2; cy++) {
    const row = [];
    for (let x = 0; x < g.w; x++) {
      const tk = (cy * 2) * g.w + x, bk = tk + g.w;
      const t = g.on[tk] ? colourAt(g, tk) : null, b = g.on[bk] ? colourAt(g, bk) : null;
      if (t && b) row.push(t.join() === b.join() ? { ch: '█', rgb: t, bg: null } : { ch: '▀', rgb: t, bg: b });
      else if (t) row.push({ ch: '▀', rgb: t, bg: null });
      else if (b) row.push({ ch: '▄', rgb: b, bg: null });
      else row.push({ ...blank });
    }
    out.push(row);
  }
  return out;
}

/**
 * Cells at their native size -> cells at exactly cols x rows. `kind` is 'braille' or 'halfblock'. The native size comes back
 * as the same object (nothing is resampled). Never scales up: callers cap the target at the native size.
 */
export function scaleCells(rows, kind, cols, rows2) {
  const nh = rows.length, nw = Math.max(0, ...rows.map(r => r.length));
  if (cols === nw && rows2 === nh) return rows;
  if (kind === 'halfblock') return samplesToHalfBlock(boxDownsample(halfBlockToSamples(rows), cols, rows2 * 2));
  return samplesToBraille(boxDownsample(brailleToSamples(rows), cols * 2, rows2 * 4));
}
