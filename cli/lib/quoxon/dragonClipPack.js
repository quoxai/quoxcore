/**
 * The baked delegation clip pack (scripts/bake-delegation-clips.mjs writes it, delegationStage.js reads it). Pure.
 *
 * One file per character, lossless: a palette of the exact lab colours plus, per frame, one braille dot mask byte and one
 * 16-bit palette index per cell (0xFFFF = no colour), stored planar (every frame's masks, then every frame's indices) so
 * the frames that differ only a little compress against each other, then brotli over the whole body.
 *   'QDC1' | brotli( u32 headerLength | header JSON (meta + palette + count) | masks | indices )
 * The art is never rendered from the lab at runtime; decoding a frame is a table lookup.
 */
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

const MAGIC = 'QDC1';
export const NO_COLOUR = 0xffff;

/** { meta, palette: [[r,g,b]...], frames: [{ mask: Uint8Array(n), col: Uint16Array(n) }] } -> Buffer. */
export function encodeClipPack({ meta, palette, frames }) {
  const n = meta.cols * meta.rows, count = frames.length;
  const head = Buffer.from(JSON.stringify({ meta, palette, count }), 'utf8');
  const body = Buffer.alloc(4 + head.length + count * n * 3);
  body.writeUInt32LE(head.length, 0);
  head.copy(body, 4);
  let o = 4 + head.length;
  for (const f of frames) { if (f.mask.length !== n || f.col.length !== n) throw new Error('frame size does not match the pack'); body.set(f.mask, o); o += n; }
  for (const f of frames) { for (let i = 0; i < n; i++) body.writeUInt16LE(f.col[i], o + 2 * i); o += 2 * n; }
  const packed = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } });
  return Buffer.concat([Buffer.from(MAGIC, 'latin1'), packed]);
}

/** Buffer -> { meta, palette, count, cells(i) } where cells(i) is frame i as qart cell rows ({ch, rgb, bg}). */
export function decodeClipPack(buf) {
  if (!buf || buf.length < 8 || buf.toString('latin1', 0, 4) !== MAGIC) throw new Error('not a delegation clip pack');
  const body = brotliDecompressSync(buf.subarray(4));
  const len = body.readUInt32LE(0);
  const { meta, palette, count } = JSON.parse(body.toString('utf8', 4, 4 + len));
  const n = meta.cols * meta.rows, masks = 4 + len, cols = masks + count * n;
  if (body.length !== cols + count * n * 2) throw new Error('delegation clip pack is truncated');
  const rgb = palette.map(c => Object.freeze([c[0], c[1], c[2]]));
  return {
    meta, palette, count,
    cells(i) {
      if (!(i >= 0 && i < count)) throw new Error(`no frame ${i}`);
      const out = [];
      for (let y = 0; y < meta.rows; y++) {
        const row = [];
        for (let x = 0; x < meta.cols; x++) {
          const k = y * meta.cols + x, m = body[masks + i * n + k], ci = body.readUInt16LE(cols + 2 * (i * n + k));
          row.push(m ? { ch: String.fromCodePoint(0x2800 + m), rgb: ci === NO_COLOUR ? null : rgb[ci], bg: null } : { ch: ' ', rgb: null, bg: null });
        }
        out.push(row);
      }
      return out;
    },
  };
}
