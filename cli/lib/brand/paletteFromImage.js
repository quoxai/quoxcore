/**
 * Deterministic brand palette from a logo (stream CO, P5a). No image generation, no model calls.
 *
 *   decodePng(buffer)                -> { width, height, data: Uint8Array RGBA }
 *   paletteFromPixels(img, { max })  -> [{ hex, share, pixels }] sorted by pixel share
 *   suggestRoles(colours)            -> the same colours with a suggested role each
 *
 * PNG only, decoded with node:zlib: 8-bit RGB or RGBA, non-interlaced. Anything else is refused
 * with a plain reason rather than guessed at. The CLI ships without an image library, so no new
 * dependency is pulled in for this.
 *
 * Extraction: fully transparent pixels are ignored; the rest are bucketed (5 bits per channel)
 * so the work is bounded by distinct colours, not image size; k-means runs on the buckets
 * weighted by pixel count, seeded with k-means++ from a fixed-seed PRNG so the same pixels give
 * the same palette every time; clusters closer than a CIE76 delta E threshold are merged.
 */

import { inflateSync } from 'node:zlib';

export const PALETTE_ROLES = Object.freeze(['primary', 'secondary', 'accent', 'neutral', 'background']);
export const DEFAULT_MAX_COLOURS = 6;
export const MERGE_DELTA_E = 12;
const SEED = 0x5eed1e55;
const MAX_ITER = 25;
const MAX_PIXELS = 16 * 1000 * 1000;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// ── PNG decode ────────────────────────────────────────────────────────────────

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode an 8-bit RGB/RGBA non-interlaced PNG into RGBA pixels. Throws a plain-words Error otherwise. */
export function decodePng(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('not a PNG file (only PNG logos are read; export the logo as PNG and try again)');
  }
  let pos = 8;
  let ihdr = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (pos + 12 + len > buf.length) throw new Error('PNG is truncated (a chunk runs past the end of the file)');
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0), height: data.readUInt32BE(4),
        bitDepth: data[8], colorType: data[9], compression: data[10], filter: data[11], interlace: data[12],
      };
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!ihdr) throw new Error('PNG has no header (IHDR); the file is damaged');
  const { width, height, bitDepth, colorType, interlace } = ihdr;
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`only 8-bit RGB or RGBA PNG is supported (this one is ${bitDepth}-bit colour type ${colorType}); re-export the logo as 8-bit RGBA PNG`);
  }
  if (interlace !== 0) throw new Error('interlaced PNG is not supported; re-export the logo without interlacing');
  if (!width || !height || width * height > MAX_PIXELS) throw new Error(`PNG is ${width}x${height}; the limit is ${MAX_PIXELS} pixels`);
  if (!idat.length) throw new Error('PNG has no image data (IDAT); the file is damaged or truncated');

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expected = height * (stride + 1);
  // Cap the inflate at the size the header declares, plus one byte so overflow is detectable:
  // a tiny crafted stream must never expand to gigabytes before any length check runs.
  let raw;
  try { raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 }); } catch (e) {
    if (e.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|buffer.*too large/i.test(e.message)) {
      throw new Error(`PNG carries more image data than its ${width}x${height} size allows; the file is damaged or crafted`);
    }
    throw new Error(`PNG image data does not decompress: ${e.message}`);
  }
  if (raw.length > expected) throw new Error(`PNG carries more image data than its ${width}x${height} size allows; the file is damaged or crafted`);
  if (raw.length < expected) throw new Error('PNG image data is truncated');

  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const base = y * (stride + 1);
    const ft = raw[base];
    for (let i = 0; i < stride; i++) {
      const x = raw[base + 1 + i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v;
      switch (ft) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: v = x + paeth(a, b, c); break;
        default: throw new Error(`PNG row ${y} has an unknown filter type ${ft}; the file is damaged`);
      }
      cur[i] = v & 0xff;
    }
    for (let px = 0; px < width; px++) {
      const o = (y * width + px) * 4;
      out[o] = cur[px * bpp];
      out[o + 1] = cur[px * bpp + 1];
      out[o + 2] = cur[px * bpp + 2];
      out[o + 3] = bpp === 4 ? cur[px * bpp + 3] : 255;
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, data: out };
}

// ── colour maths ──────────────────────────────────────────────────────────────

function srgbToLinear(c) {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}
/** sRGB 0..255 to CIE L*a*b* (D65). */
export function rgbToLab([r, g, b]) {
  const R = srgbToLinear(r);
  const G = srgbToLinear(g);
  const B = srgbToLinear(b);
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  const fx = f((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047);
  const fy = f(0.2126 * R + 0.7152 * G + 0.0722 * B);
  const fz = f((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
const deltaE = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
const dist2 = (p, q) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
const toHex = (rgb) => `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** mulberry32: a tiny seeded PRNG, so k-means++ picks the same seeds every run. */
function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── extraction ────────────────────────────────────────────────────────────────

/**
 * Up to `max` dominant colours of an RGBA image, sorted by pixel share (ties by hex).
 * @param {{ width:number, height:number, data:Uint8Array }} img
 * @returns {Array<{ hex: string, share: number, pixels: number }>}
 */
export function paletteFromPixels(img, { max = DEFAULT_MAX_COLOURS, mergeDeltaE = MERGE_DELTA_E } = {}) {
  const data = img?.data;
  if (!data || !data.length) return [];
  const limit = Math.max(1, Math.floor(max));

  // 1. bucket opaque-enough pixels (alpha > 0) at 5 bits per channel; keep exact sums for the mean.
  const buckets = new Map();
  let total = 0;
  for (let i = 0; i + 3 < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let e = buckets.get(key);
    if (!e) { e = { key, n: 0, r: 0, g: 0, b: 0 }; buckets.set(key, e); }
    e.n++; e.r += r; e.g += g; e.b += b;
    total++;
  }
  if (!total) return [];
  // sorted so iteration order (and so the result) never depends on Map insertion order
  const points = [...buckets.values()].sort((p, q) => q.n - p.n || p.key - q.key).map((e) => {
    const rgb = [e.r / e.n, e.g / e.n, e.b / e.n];
    return { rgb, lab: rgbToLab(rgb), n: e.n };
  });

  // 2. weighted k-means++ init from a seeded PRNG, then Lloyd iterations in Lab.
  const k = Math.min(points.length, limit + 2);
  const rand = prng(SEED);
  const centres = [points[0].lab.slice()];
  const d2 = points.map((p) => dist2(p.lab, centres[0]));
  while (centres.length < k) {
    let sum = 0;
    for (let i = 0; i < points.length; i++) sum += d2[i] * points[i].n;
    if (sum === 0) break;
    let t = rand() * sum;
    let pick = points.length - 1;
    for (let i = 0; i < points.length; i++) { t -= d2[i] * points[i].n; if (t <= 0) { pick = i; break; } }
    centres.push(points[pick].lab.slice());
    for (let i = 0; i < points.length; i++) d2[i] = Math.min(d2[i], dist2(points[i].lab, centres[centres.length - 1]));
  }
  const assign = new Int32Array(points.length).fill(-1);
  for (let iter = 0; iter < MAX_ITER; iter++) {
    let moved = false;
    for (let i = 0; i < points.length; i++) {
      let best = 0;
      let bd = Infinity;
      for (let c = 0; c < centres.length; c++) {
        const d = dist2(points[i].lab, centres[c]);
        if (d < bd) { bd = d; best = c; }
      }
      if (assign[i] !== best) { assign[i] = best; moved = true; }
    }
    const acc = centres.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < points.length; i++) {
      const a = acc[assign[i]];
      const { lab, n } = points[i];
      a[0] += lab[0] * n; a[1] += lab[1] * n; a[2] += lab[2] * n; a[3] += n;
    }
    for (let c = 0; c < centres.length; c++) if (acc[c][3]) centres[c] = [acc[c][0] / acc[c][3], acc[c][1] / acc[c][3], acc[c][2] / acc[c][3]];
    if (!moved) break;
  }

  // 3. clusters as pixel-weighted mean sRGB (so the hex is a colour really in the logo).
  let clusters = centres.map(() => ({ n: 0, r: 0, g: 0, b: 0 }));
  for (let i = 0; i < points.length; i++) {
    const c = clusters[assign[i]];
    const { rgb, n } = points[i];
    c.n += n; c.r += rgb[0] * n; c.g += rgb[1] * n; c.b += rgb[2] * n;
  }
  clusters = clusters.filter((c) => c.n > 0).map((c) => {
    const rgb = [c.r / c.n, c.g / c.n, c.b / c.n];
    return { ...c, lab: rgbToLab(rgb) };
  });

  // 4. merge near duplicates, biggest first, until no pair is closer than the threshold.
  clusters.sort((p, q) => q.n - p.n);
  for (let merged = true; merged;) {
    merged = false;
    outer: for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        if (deltaE(clusters[i].lab, clusters[j].lab) < mergeDeltaE) {
          const a = clusters[i];
          const b = clusters[j];
          const n = a.n + b.n;
          const m = { n, r: a.r + b.r, g: a.g + b.g, b: a.b + b.b };
          m.lab = rgbToLab([m.r / n, m.g / n, m.b / n]);
          clusters.splice(j, 1);
          clusters[i] = m;
          clusters.sort((p, q) => q.n - p.n);
          merged = true;
          break outer;
        }
      }
    }
  }

  return clusters
    .map((c) => ({ hex: toHex([c.r / c.n, c.g / c.n, c.b / c.n]), share: c.n / total, pixels: c.n }))
    .sort((p, q) => q.pixels - p.pixels || (p.hex < q.hex ? -1 : p.hex > q.hex ? 1 : 0))
    .slice(0, limit);
}

/**
 * Suggest a role per colour (input order kept): a near-white or near-black top colour is the
 * background; low-chroma colours are neutral; chromatic colours are primary, then secondary,
 * then accent. A suggestion only: the person decides.
 */
export function suggestRoles(colours) {
  let chromatic = 0;
  return (colours || []).map((c, i) => {
    const [L, a, b] = rgbToLab(hexToRgb(c.hex));
    const chroma = Math.hypot(a, b);
    let role;
    if (i === 0 && chroma < 10 && (L > 92 || L < 12)) role = 'background';
    else if (chroma < 10) role = 'neutral';
    else role = ['primary', 'secondary'][chromatic++] || 'accent';
    return { ...c, role };
  });
}
