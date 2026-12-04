/**
 * QUOXON select to copy (owner 2026-11-11: "copy pasting from claudecode output works much better. If commands
 * spill over lines it pastes nasty ... it sends to clip board as soon as it's selected and tells u how many
 * characters selected"). With /mouse on, a drag over the transcript copies the LOGICAL text on release.
 *
 * Pure parts only (app.js wires them to the mouse and the screen mirror):
 * - cleanRow: one screen row -> its text without frame borders, gutter or the ' ↩' hard-break mark.
 * - selectionText: rows between press and release -> text, soft wraps rejoined (the word-wrap reversal test:
 *   a row break was a wrap when the next row's first word would not have fitted on the row before).
 * - snapToSource: commands and code come back as the exact text they were drawn from (compared with all
 *   whitespace removed), so a wrapped command pastes as the one runnable line it was.
 * - copySources, charCount, copiedNote.
 */
import { graphemes } from './textBuffer.js';
import { cellWidth } from './mouse.js';
import { codeBlocks } from './copy.js';

const BORDER_OPEN = /^[╭┌╰└├┝╞]/;
const BORDER_CLOSE = /[╮┐╯┘┤┥╡]$/;
const RULE = /^[─━═┄┈╌\s]+$/;
const GUTTERS = ['│ ', '┃ ', '▏ ', '› ', '» '];
const LEAD_MARK = /^(?:[-*•◦·+]\s|\d+[.)]\s|\(\d{1,2}\)\s|[✔✖◐⚠⛔◆◇▶►●○■□✓✗→›»▸]\s)/u;

const cellsOf = (s) => graphemes(String(s)).reduce((n, g) => n + cellWidth(g.text), 0);

/**
 * One screen row -> null (a frame border or rule: never copied) or
 * { text, start, end, limit, cont, hard, blank, lead }: `start`/`end` are the 1-based cells of the first and last
 * text cell, `limit` the last cell the text could use (inside a frame) or null (the row width), `cont` a ' \'
 * shell continuation, `hard` a ' ↩' token break, `lead` a bullet or status glyph opening the row.
 */
export function cleanRow(row) {
  const raw = String(row ?? '').replace(/\s+$/, '');
  if (!raw.trim()) return { text: '', start: 1, end: 0, limit: null, cont: false, hard: false, blank: true, lead: false };
  const s = raw.trim();
  if (BORDER_OPEN.test(s) && BORDER_CLOSE.test(s)) return null;
  if (RULE.test(s)) return null;
  const gs = graphemes(raw).map(g => g.text);
  const cellAt = []; { let p = 1; for (const g of gs) { cellAt.push(p); p += cellWidth(g); } }
  let i = 0; let j = gs.length; // text is gs[i, j)
  let limit = null;
  while (i < j && gs[i] === ' ') i++;
  if (gs[i] === '│' && gs[j - 1] === '│' && j - 1 > i) { // a framed row: '│ text   │'
    limit = cellAt[j - 1] - 2;
    i++; j--;
  } else {
    const rest = gs.slice(i, i + 2).join('');
    if (GUTTERS.includes(rest)) i += 2;
  }
  while (i < j && gs[i] === ' ') i++;
  while (j > i && gs[j - 1] === ' ') j--;
  let hard = false;
  if (j > i && gs[j - 1] === '↩') { hard = true; j--; while (j > i && gs[j - 1] === ' ') j--; }
  const text = gs.slice(i, j).join('');
  if (!text) return { text: '', start: 1, end: 0, limit, cont: false, hard: false, blank: true, lead: false };
  return {
    text, start: cellAt[i], end: cellAt[j - 1] + cellWidth(gs[j - 1]) - 1, limit,
    cont: / \\$/.test(text), hard, blank: false, lead: LEAD_MARK.test(text)
  };
}

const firstWord = (t) => (String(t).match(/^\S+/) || [''])[0];
const lastWord = (t) => (String(t).match(/\S+$/) || [''])[0];

/** What goes between two consecutive kept rows: '' (a token split by the wrap), ' ' (a soft wrap) or '\n'. */
function joiner(prev, next, cols) {
  if (prev.blank || next.blank) return '\n';
  if (prev.hard) return '';
  if (prev.cont || next.lead || next.start < prev.start) return '\n';
  const limit = prev.limit ?? cols;
  const w = cellsOf(firstWord(next.text));
  if (prev.end + 1 + w <= limit) return '\n'; // it would have fitted: the break was real
  const room = limit - prev.start + 1;
  return cellsOf(lastWord(prev.text)) + w > room ? '' : ' '; // only a token wider than a row is split mid-token
}

/** The graphemes of a cleaned row whose cells overlap [from, to] (1-based, inclusive). */
function clip(c, from, to) {
  let p = c.start; let out = '';
  for (const g of graphemes(c.text)) {
    const w = cellWidth(g.text);
    if (p + w - 1 >= from && p <= to) out += g.text;
    p += w;
  }
  return out;
}

/**
 * Screen rows -> the logical text between `a` and `b` ({ row: index into rows, col: 1-based cell }, either order,
 * both inclusive). `cols` is the row width the transcript wrapped at.
 */
export function selectionText(rows, a, b, { cols = 80 } = {}) {
  let [s, e] = [a, b];
  if (s.row > e.row || (s.row === e.row && s.col > e.col)) [s, e] = [e, s];
  let out = ''; let prev = null; let any = false;
  for (let r = Math.max(0, s.row); r <= Math.min(rows.length - 1, e.row); r++) {
    const c = cleanRow(rows[r]);
    if (!c) { if (prev) prev = { ...prev, hard: false, cont: true }; continue; } // a border: a real break
    const from = r === s.row ? s.col : 1;
    const to = r === e.row ? e.col : Infinity;
    const piece = c.blank ? '' : clip(c, from, to);
    if (any) out += joiner(prev, c, cols);
    out += piece;
    prev = c; any = true;
  }
  return out.replace(/^\n+|\n+$/g, '');
}

/** Non-whitespace characters of `s` and where each sits in `s`. */
function keyOf(s) {
  const idx = []; let key = '';
  for (let i = 0; i < s.length; i++) if (!/\s/.test(s[i])) { key += s[i]; idx.push(i); }
  return { key, idx };
}

/**
 * Snap a cleaned selection to the verbatim source it was drawn from, newest source first: the whole source when
 * it is the whole selection (a leading `$ `/`! `/`› ` prompt and ' \' continuations ignored), else the exact
 * slice of the source the selection covers (at least `min` non-space characters, so a short fragment never
 * snaps by chance). No match: the text unchanged.
 */
export function snapToSource(text, sources = [], { min = 8 } = {}) {
  const t = String(text ?? '');
  const cands = new Set();
  for (const v of [t, t.replace(/[ \t]\\\n/g, '\n')]) { cands.add(v); cands.add(v.replace(/^\s*[$!›»]\s+/, '')); }
  const keys = [...cands].map(v => keyOf(v).key).filter(k => k.length >= 4);
  const list = (sources || []).filter(x => typeof x === 'string' && x.trim()).map(src => ({ src, ...keyOf(src) })).reverse();
  for (const s of list) if (keys.includes(s.key)) return s.src;
  for (const s of list) {
    for (const k of keys) {
      if (k.length < min) continue;
      const at = s.key.indexOf(k);
      if (at >= 0) return s.src.slice(s.idx[at], s.idx[at + k.length - 1] + 1);
    }
  }
  return t;
}

/** A screen selection -> what goes on the clipboard. */
export function logicalCopy(rows, a, b, { cols = 80, sources = [] } = {}) {
  return snapToSource(selectionText(rows, a, b, { cols }), sources);
}

/** Verbatim texts a selection may snap to, oldest first: typed text, run commands, `$ cmd` lines, ! output, code. */
export function copySources(items = [], answers = []) {
  const out = [];
  const add = (v) => { if (typeof v === 'string' && v.trim()) out.push(v); };
  for (const it of items || []) {
    if (!it) continue;
    if (it.kind === 'user') add(it.text);
    else if (it.kind === 'bang') add(it.text);
    else if (it.kind === 'note' && /^\$ /.test(String(it.text ?? ''))) add(String(it.text).slice(2));
    else if (it.kind === 'slotmsg') { add(it.line?.run?.cmd); codeBlocks(String(it.line?.text ?? '')).forEach(add); }
    else if (it.kind === 'text') codeBlocks(String(it.text ?? '')).forEach(add);
  }
  for (const a of answers || []) codeBlocks(String(a?.text ?? '')).forEach(add);
  return out;
}

/** Characters as a person counts them (graphemes), not bytes or cells. */
export function charCount(text) { return graphemes(String(text ?? '')).length; }

/** The status-line toast after a copy. */
export function copiedNote(text) {
  const n = charCount(text);
  return `Copied ${n.toLocaleString('en-US')} character${n === 1 ? '' : 's'}`;
}
