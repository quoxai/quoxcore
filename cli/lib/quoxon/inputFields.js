/**
 * QUOXON-RENDER (owner 2026-11-17, an approval card showed raw JSON tool input hard-wrapped mid-word with ↩: "glitchy").
 * Tool input as the approver reads it: one `key: value` row per field, a nested object indented under its key, a list of
 * plain values joined on one line (or one `- item` row each when long), a multi-line string kept line for line under its
 * key, and long values wrapped at word boundaries under a hanging indent. Never JSON, never a ↩ continuation mark.
 *
 * Every key and value came from the server (the model wrote it), so each is made safe first (foreignText.js): no
 * escape sequence, control character or bidi override reaches the terminal.
 *
 * Pure layout: rows of segments { t, role } (role: 'label' | 'code'), the same shape slotFormat.codeRows returns, so
 * render.js paints them with the existing card block. Rows never exceed `width` cells.
 */
import { safeForeignText, safeForeignLine } from './foreignText.js';
import { cellWidth } from './cells.js';
import { graphemes } from './textBuffer.js';

const MAX_DEPTH = 6;
const BULLET = '\u0000-'; // a list item's marker; a real key can never be this (safeForeignLine strips NUL)
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const scalar = (v) => (typeof v === 'string' ? safeForeignText(v) : v === undefined ? '' : String(safeForeignLine(JSON.stringify(v) ?? String(v))));

/** Word-boundary wrap of one line to `width` cells. A single word wider than the row is split (no marker). */
function wrapWords(line, width) {
  const w = Math.max(1, width);
  const out = [];
  let cur = '';
  for (const word of String(line).split(/ +/).filter(Boolean)) {
    if (cur && cellWidth(`${cur} ${word}`) <= w) { cur += ` ${word}`; continue; }
    if (cur) out.push(cur);
    cur = '';
    let g = graphemes(word).map((x) => x.text);
    while (cellWidth(g.join('')) > w) {
      let n = 0; let cw = 0;
      while (n < g.length && cw + cellWidth(g[n]) <= w) { cw += cellWidth(g[n]); n++; }
      n = Math.max(1, n);
      out.push(g.slice(0, n).join('')); g = g.slice(n);
    }
    cur = g.join('');
  }
  out.push(cur);
  return out;
}

/** Rows for `key: value` at `ind` spaces. The value wraps under its own start, or under the key when the key is long. */
function field(rows, ind, key, value, width) {
  const lines = String(value).split('\n');
  const pad = ' '.repeat(ind);
  const label = key == null ? '' : key === BULLET ? '-' : `${key}:`;
  if (lines.length > 1) { // a script or note: its lines stay its lines, indented under the key
    if (label) rows.push([{ t: pad, role: 'code' }, { t: label, role: 'label' }]);
    const sub = ' '.repeat(ind + (label ? 2 : 0));
    for (const l of lines) for (const piece of wrapWords(l || ' ', width - sub.length)) rows.push([{ t: sub, role: 'code' }, { t: piece.trim() ? piece : '', role: 'code' }]);
    return;
  }
  const head = label ? `${label} ` : '';
  const hang = ind + cellWidth(head);
  if (!label || hang <= Math.floor(width / 2)) {
    wrapWords(lines[0], width - hang).forEach((piece, i) => rows.push(i === 0
      ? [{ t: pad, role: 'code' }, ...(label ? [{ t: label, role: 'label' }, { t: ' ', role: 'code' }] : []), { t: piece, role: 'code' }]
      : [{ t: ' '.repeat(hang), role: 'code' }, { t: piece, role: 'code' }]));
    return;
  }
  rows.push([{ t: pad, role: 'code' }, { t: label, role: 'label' }]); // a long key: the value goes underneath
  for (const piece of wrapWords(lines[0], width - ind - 2)) rows.push([{ t: ' '.repeat(ind + 2), role: 'code' }, { t: piece, role: 'code' }]);
}

function walk(rows, value, ind, width, depth) {
  if (!isObj(value) && !Array.isArray(value)) { field(rows, ind, null, scalar(value), width); return; }
  const entries = Array.isArray(value) ? value.map((v, i) => [`#${i + 1}`, v]) : Object.entries(value);
  for (const [k0, v] of entries) {
    const k = safeForeignLine(k0) || '(blank)';
    if (depth >= MAX_DEPTH && (isObj(v) || Array.isArray(v))) { field(rows, ind, k, scalar(v), width); continue; }
    if (isObj(v)) {
      if (!Object.keys(v).length) { field(rows, ind, k, '(none)', width); continue; }
      rows.push([{ t: ' '.repeat(ind), role: 'code' }, { t: `${k}:`, role: 'label' }]);
      walk(rows, v, ind + 2, width, depth + 1);
    } else if (Array.isArray(v)) {
      if (!v.length) { field(rows, ind, k, '(none)', width); continue; }
      const plain = v.every((x) => !isObj(x) && !Array.isArray(x) && !(typeof x === 'string' && /\n/.test(x)));
      const joined = plain ? v.map(scalar).join(', ') : null;
      if (joined != null && ind + cellWidth(`${k}: ${joined}`) <= width) { field(rows, ind, k, joined, width); continue; }
      rows.push([{ t: ' '.repeat(ind), role: 'code' }, { t: `${k}:`, role: 'label' }]);
      if (plain) for (const x of v) field(rows, ind + 2, BULLET, scalar(x), width);
      else walk(rows, v, ind + 2, width, depth + 1);
    } else field(rows, ind, k, scalar(v), width);
  }
}

/** Tool input -> rows of segments, each at most `width` cells. A non-object input is its own (safe, wrapped) text. */
export function inputFieldRows(input, width, { clip = null } = {}) {
  const w = Math.max(16, width);
  const rows = [];
  const v = typeof clip === 'function' ? clipStrings(input, clip) : input;
  walk(rows, v, 0, w, 0);
  return rows;
}

function clipStrings(v, clip, depth = 0) {
  if (typeof v === 'string') return clip(v);
  if (depth > MAX_DEPTH || v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => clipStrings(x, clip, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipStrings(x, clip, depth + 1)]));
}
