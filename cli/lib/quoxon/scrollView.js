/**
 * QUOXON scroll view (owner 2026-11-11, after trying select-to-copy: "can't see what's being selected and scrolling
 * no longer works"). With /mouse on, the terminal sends the wheel and drags to Quox, so Quox draws its own view of
 * the transcript, the way Claude Code keeps its own scrollable transcript:
 * - It lives on the ALTERNATE screen. Opening it shows exactly what was on screen (same rows, same colours, the
 *   last row just above the cursor row); the wheel scrolls it; a drag paints the selected cells inverse, live.
 * - Leaving it (Esc, any key, wheel back to the bottom, or a release after a drag that started on the live
 *   screen) switches back to the main screen, which the terminal restores exactly. Nothing is ever painted on the
 *   main screen, so a highlight can never be left behind in scrollback.
 * - While it is up, Ink's writes are held (term.js hold/release) and replayed in order when it closes.
 *
 * Pure parts only: cells with their colours (ansiCells), wrapping, painting, the window, the footer.
 */
import { graphemes } from './textBuffer.js';
import { cellWidth } from './mouse.js';

export const ALT_ON = '\x1b[?1049h';
export const ALT_OFF = '\x1b[?1049l';
/** Rows one wheel notch scrolls. */
export const WHEEL_STEP = 3;

const SGR_RE = /\x1b\[[0-9;:]*m/y;
const RESET_RE = /^\x1b\[0*m$/;

/** A line with SGR colour codes -> [{ t, w, sgr }]: each grapheme, its cell width and the SGR active at it. */
export function ansiCells(raw) {
  const s = String(raw ?? '');
  const out = [];
  let sgr = []; let i = 0; let text = ''; let at = '';
  const flush = () => { if (!text) return; for (const g of graphemes(text)) out.push({ t: g.text, w: cellWidth(g.text), sgr: at }); text = ''; };
  while (i < s.length) {
    SGR_RE.lastIndex = i;
    const m = s[i] === '\x1b' ? SGR_RE.exec(s) : null;
    if (m) {
      flush();
      if (RESET_RE.test(m[0])) sgr = []; else { sgr.push(m[0]); if (sgr.length > 12) sgr = sgr.slice(-12); }
      at = sgr.join('');
      i += m[0].length;
      continue;
    }
    text += s[i]; i++;
  }
  flush();
  return out;
}

/** Cells -> rows of at most `cols` cells (what the terminal shows at that width); never zero rows. */
export function wrapCells(cells, cols) {
  if (!(cols > 0) || !cells.length) return [cells.slice()];
  const out = []; let row = []; let w = 0;
  for (const c of cells) {
    if (w + c.w > cols && row.length) { out.push(row); row = []; w = 0; }
    row.push(c); w += c.w;
  }
  out.push(row);
  return out;
}

export const cellsText = (cells) => cells.map(c => c.t).join('');

/** One row painted: its colours, the 1-based inclusive cell span `hl` in inverse, clipped to `width` cells. */
export function paintRow(cells, hl, width) {
  let out = ''; let cur = null; let p = 1;
  for (const c of cells) {
    if (p + c.w - 1 > width) break;
    const on = Boolean(hl) && p + c.w - 1 >= hl[0] && p <= hl[1];
    const style = `\x1b[0m${c.sgr}${on ? '\x1b[7m' : ''}`;
    if (style !== cur) { out += style; cur = style; }
    out += c.t; p += c.w;
  }
  return `${out}\x1b[0m`;
}

/** The transcript row shown on screen row `y` (1-based), or null: the last row sits on `anchor - 1` at offset 0. */
export function viewIndex(y, { total, offset, anchor }) {
  if (y >= anchor) return null;
  const idx = total - offset - (anchor - y);
  return idx >= 0 && idx < total ? idx : null;
}

/** Offsets run from 0 (the live bottom) to the one that puts the first row on screen row 1. */
export function clampOffset(offset, { total, anchor }) {
  return Math.max(0, Math.min(Number(offset) || 0, Math.max(0, total - (anchor - 1))));
}

/** The selection's cells on row `idx` as [from, to], or null. `sel` = { a, b } of { idx, col }, either order. */
export function selSpan(sel, idx, width) {
  if (!sel?.a || !sel?.b) return null;
  let [s, e] = [sel.a, sel.b];
  if (s.idx > e.idx || (s.idx === e.idx && s.col > e.col)) [s, e] = [e, s];
  if (idx < s.idx || idx > e.idx) return null;
  return [idx === s.idx ? s.col : 1, idx === e.idx ? e.col : width];
}

/** The whole view as one write: every screen row repainted (so nothing old survives), the footer on the last row. */
export function paintView({ rows, height, width, anchor, offset, sel, footer }) {
  const total = rows.length;
  let out = '\x1b[H';
  for (let y = 1; y <= height; y++) {
    out += `\x1b[${y};1H`;
    if (footer && y === height) { out += `\x1b[0m\x1b[1m${String(footer).slice(0, Math.max(0, width - 1))}\x1b[0m\x1b[K`; continue; }
    const idx = viewIndex(y, { total, offset, anchor });
    out += idx == null ? '\x1b[0m\x1b[K' : `${paintRow(rows[idx], selSpan(sel, idx, width), width)}\x1b[K`;
  }
  return out;
}

/** The terminal bell: rung once when an approval or run request arrives while the view is up. */
export const BELL = '\x07';

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * The scroll view's bottom line. While you are scrolled back, anything that arrives leads it (owner: never miss an
 * approval): `⏸ 1 approval waiting · 1 run request waiting · 3 new messages below`, after a copy toast if any.
 */
export function footerText({ offset = 0, waiting = false, toast = null, approvals = 0, runs = 0, newItems = 0 } = {}) {
  const alerts = [
    approvals > 0 ? `${plural(approvals, 'approval', 'approvals')} waiting` : null,
    runs > 0 ? `${plural(runs, 'run request', 'run requests')} waiting` : null,
    newItems > 0 ? `${plural(newItems, 'new message', 'new messages')} below` : null
  ].filter(Boolean);
  const parts = [`▲ ${offset} line${offset === 1 ? '' : 's'} up`, 'wheel scrolls', 'drag copies', 'Esc or any key: back to live'];
  if (waiting && !newItems) parts.splice(1, 0, 'new output below');
  const lead = [toast ? `✔ ${toast}` : null, alerts.length ? `⏸ ${alerts.join(' · ')}` : null].filter(Boolean);
  return lead.length ? `${lead.join(' · ')} · ${parts.join(' · ')}` : ` ${parts.join(' · ')}`;
}

/** Ring once when a new approval arrived (the count went up) or a new run request opened (a new id). */
export function rings(prev, next) {
  return (next.approvals || 0) > (prev.approvals || 0) || (Boolean(next.runId) && next.runId !== prev.runId);
}
