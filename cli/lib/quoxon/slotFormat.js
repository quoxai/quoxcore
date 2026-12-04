/**
 * SLOT-RUN A (owner 2026-10-16, about a slot message that arrived as a wrapped wall of text around a long
 * shell command: "messy needs a format, structure, styling"). Incoming slot message bodies render light
 * markdown: paragraphs, - bullets, **bold**, `inline code` and fenced blocks.
 *
 * Code is never wrapped mid-token. A long inline command is lifted into its own block; a block line that does
 * not fit breaks ONLY at unquoted whitespace and ends in " \" (shell line continuation), so a copied block is
 * still the same command. A single token longer than the row hard-breaks with a visible " ↩".
 *
 * Pure layout: rows of segments { t, role, bold?, italic? }. render.js paints them; no grey roles (owner rule).
 *
 * SLOT-RICH (owner 2026-11-11: "one enormous amalgamous blob of white text ... multiple paragraphs or coloured
 * text for bold parts or commands or details"): the text is made safe first (another party wrote it: escapes and
 * control characters never reach the terminal), then given the SAME structure the Discord render uses
 * (slotStructure.cjs: a wall of text gets a bold headline and one bullet per sentence, status words bold), then
 * laid out: nested "- " bullets, "1." and "(1)" numbers with hanging indents, *italic*, and in prose the
 * things a reader scans for (quox/$ commands, ids and SHAs, URLs) in their own colours. No marker is ever
 * drawn raw: no asterisks, no backticks.
 */
import { graphemes } from './textBuffer.js';
import { safeForeignText } from './foreignText.js';
import slotStructure from './slotStructure.cjs';

const { structureSlotText, tokenSpans } = slotStructure;
/** Slot text made safe to draw (see foreignText.js safeForeignText). */
export const safeSlotText = safeForeignText;
const TOKEN_ROLE = { link: 'link', command: 'command', id: 'id' };

export const CONT = ' \\';
export const HARD = ' ↩';
export const GUTTER = '│ ';
export const LONG_INLINE = 32; // an inline code span longer than this gets its own block

const len = (s) => graphemes(String(s)).length;

/** Where a line may break: unquoted, unescaped whitespace before any unquoted # comment. */
function safeBreaks(chars) {
  const safe = new Array(chars.length).fill(false);
  let q = null; let comment = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (comment) continue;
    if (q === "'") { if (ch === "'") q = null; continue; }
    if (q === '"') { if (ch === '\\') i++; else if (ch === '"') q = null; continue; }
    if (ch === '\\') { i++; continue; }
    if (ch === "'" || ch === '"') { q = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(chars[i - 1]))) { comment = true; continue; }
    if (/\s/.test(ch)) safe[i] = true;
  }
  return safe;
}

/** One command line as rows of at most `width` columns. Continuation rows are indented two spaces. */
export function wrapShell(line, width) {
  const w = Math.max(12, width);
  const chars = [...String(line)];
  if (chars.length <= w) return [chars.join('')];
  const safe = safeBreaks(chars);
  const out = [];
  let start = 0;
  for (;;) {
    const indent = out.length ? '  ' : '';
    const avail = w - indent.length;
    if (chars.length - start <= avail) { out.push(indent + chars.slice(start).join('')); break; }
    const lim = avail - CONT.length;
    let cut = -1;
    for (let i = start + lim; i > start; i--) if (safe[i]) { cut = i; break; }
    if (cut > start) {
      out.push(indent + chars.slice(start, cut).join('').replace(/\s+$/, '') + CONT);
      start = cut;
      while (start < chars.length && safe[start]) start++;
    } else {
      const n = avail - HARD.length;
      out.push(indent + chars.slice(start, start + n).join('') + HARD);
      start += n;
    }
  }
  return out;
}

/** Inline runs of one line: plain text, **bold**, *italic*, `code`. An unpaired ** or ` marker is dropped. */
function inlineRuns(text) {
  const out = [];
  const re = /(`+)([^`]+?)\1|\*\*\*([^*]+?)\*\*\*|\*\*([^*]+?)\*\*|(?<![\w*])\*(?![\s*])([^*\n]+?)(?<!\s)\*(?![\w*])/g;
  let last = 0; let m;
  const s = String(text);
  const plain = (t) => { t = t.replace(/\*\*+|`+/g, ''); if (t) out.push({ kind: 'text', t }); };
  while ((m = re.exec(s))) {
    if (m.index > last) plain(s.slice(last, m.index));
    if (m[1]) out.push({ kind: 'code', t: m[2].trim() });
    else if (m[3] !== undefined) out.push({ kind: 'bold', t: m[3] });
    else if (m[4] !== undefined) out.push({ kind: 'bold', t: m[4] });
    else out.push({ kind: 'italic', t: m[5] });
    last = m.index + m[0].length;
  }
  if (last < s.length) plain(s.slice(last));
  return out;
}

/** Prose runs split at the tokens a reader scans for (commands, ids, URLs): each part keeps its run's style. */
function tokenRuns(runs) {
  const out = [];
  for (const r of runs) {
    if (r.kind === 'code') { out.push(r); continue; }
    let i = 0;
    for (const sp of tokenSpans(r.t)) {
      if (sp.start > i) out.push({ ...r, t: r.t.slice(i, sp.start) });
      out.push({ ...r, t: r.t.slice(sp.start, sp.end), tok: TOKEN_ROLE[sp.kind] });
      i = sp.end;
    }
    if (i < r.t.length) out.push({ ...r, t: r.t.slice(i) });
  }
  return out;
}

/** Block structure: code (fenced, `$ ` lines, long inline spans), bullets, paragraphs, gaps. */
function blocks(text) {
  const src = structureSlotText(safeForeignText(text), { liftedOver: LONG_INLINE }).split('\n');
  const out = [];
  const push = (b) => {
    if (b.type === 'gap' && (!out.length || out[out.length - 1].type === 'gap')) return;
    out.push(b);
  };
  for (let i = 0; i < src.length; i++) {
    const line = src[i];
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const lines = [];
      for (i++; i < src.length && !src[i].trim().startsWith(fence[1]); i++) lines.push(src[i]);
      push({ type: 'code', lines });
      continue;
    }
    if (/^\s*\$ \S/.test(line)) {
      const prev = out[out.length - 1];
      if (prev?.type === 'code' && prev.dollar) prev.lines.push(line.trim()); else push({ type: 'code', lines: [line.trim()], dollar: true });
      continue;
    }
    if (!line.trim()) { push({ type: 'gap' }); continue; }
    // Lists: "- " / "* " / "• " bullets (nested by indent, two spaces a level), "1." / "1)" and "(1)" numbers.
    // A "- (1) item" (the Discord structure's numbered bullet) shows as "(1) item", one marker not two.
    const bullet = /^(\s*)(?:([-*•+])|(\d+[.)])|\((\d{1,2})\))\s+(.*)$/.exec(line);
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
    const kind = bullet ? 'bullet' : 'para';
    let body = bullet ? bullet[5] : heading ? `**${heading[1]}**` : line;
    let mark = '';
    if (bullet) {
      const depth = Math.min(3, Math.floor(bullet[1].replace(/\t/g, '  ').length / 2));
      const inner = bullet[2] && /^\((\d{1,2})\)\s+(.*)$/.exec(body);
      if (inner) body = inner[2];
      const m = bullet[3] ? `${bullet[3]} ` : bullet[4] ? `(${bullet[4]}) ` : inner ? `(${inner[1]}) ` : depth ? '◦ ' : '• ';
      mark = '  '.repeat(depth) + m;
    }
    // A long inline command is lifted out into its own block between the prose around it.
    let pending = [];
    let first = true;
    const flush = () => {
      if (!pending.length) return;
      if (pending.some(r => r.kind !== 'text' || r.t.trim())) push({ type: kind, runs: pending, mark: first ? mark : ' '.repeat(len(mark)) });
      first = false; pending = [];
    };
    for (const r of inlineRuns(body)) {
      if (r.kind === 'code' && len(r.t) > LONG_INLINE) { flush(); push({ type: 'code', lines: [r.t] }); first = false; }
      else pending.push(r);
    }
    flush();
  }
  while (out.length && out[out.length - 1].type === 'gap') out.pop();
  return out;
}

/** Word-wrap inline runs to `width`; code spans are unbreakable atoms (hard-split only if wider than the row). */
function wrapRuns(runs, width, role, prefix) {
  const atoms = [];
  for (const r of tokenRuns(runs)) {
    if (r.kind === 'code') { atoms.push({ t: r.t, role: 'code', sp: /^\s/.test(r.t) }); continue; }
    const parts = r.t.split(/(\s+)/);
    for (const p of parts) {
      if (!p) continue;
      if (/^\s+$/.test(p)) { atoms.push({ space: true }); continue; }
      atoms.push({ t: p, role: r.tok || role, bold: r.kind === 'bold' || undefined, italic: r.kind === 'italic' || undefined });
    }
  }
  const rows = [];
  let cur = []; let w = 0; let gap = false;
  const ind = len(prefix);
  const room = Math.max(8, width - ind);
  const add = (seg) => {
    const last = cur[cur.length - 1];
    if (last && last.role === seg.role && last.bold === seg.bold && last.italic === seg.italic) last.t += seg.t; else cur.push({ ...seg });
  };
  const newRow = () => { rows.push(cur); cur = []; w = 0; };
  for (const a of atoms) {
    if (a.space) { gap = true; continue; }
    const sep = cur.length && gap ? 1 : 0; // runs that touch (`a`**b**) stay touching

    let t = a.t;
    if (w + sep + len(t) > room && cur.length) newRow();
    else if (sep) { // a space inside one style (a bold headline, a command) keeps that style, so the run stays whole
      const last = cur[cur.length - 1];
      const same = last && last.role === a.role && last.bold === a.bold && last.italic === a.italic;
      add(same ? { t: ' ', role: a.role, bold: a.bold, italic: a.italic } : { t: ' ', role, bold: undefined }); w += 1;
    }
    while (len(t) > room) { const g = graphemes(t).map(x => x.text); add({ t: g.slice(0, room - w).join(''), role: a.role, bold: a.bold, italic: a.italic }); t = g.slice(room - w).join(''); newRow(); }
    add({ t, role: a.role, bold: a.bold, italic: a.italic }); w += len(t);
    gap = false;
  }
  if (cur.length) rows.push(cur);
  const depth = Math.floor((len(prefix) - len(prefix.trimStart())) / 2);
  const markRole = ['bullet1', 'bullet2', 'bullet3'][depth % 3];
  return rows.map((r, i) => (prefix ? [{ t: i === 0 ? prefix : ' '.repeat(ind), role: markRole }, ...r] : r));
}

/** A code block's rows: gutter, the code, and the continuation marker in the label colour. */
export function codeRows(lines, width) {
  const rows = [];
  // TUI-POLISH (owner 2026-11-12): a command handed over whole (a bash -c '...' script) keeps its own line breaks, one row
  // per source line; only a line wider than the row gets a continuation mark.
  for (const line of lines.flatMap((l) => String(l ?? '').split(/\r?\n/))) {
    for (const piece of wrapShell(line, Math.max(12, width - len(GUTTER)))) {
      const mk = piece.endsWith(CONT) ? CONT : piece.endsWith(HARD) ? HARD : '';
      const body = mk ? piece.slice(0, -mk.length) : piece;
      rows.push([{ t: GUTTER, role: 'label' }, { t: body || ' ', role: 'code' }, ...(mk ? [{ t: mk, role: 'label' }] : [])]);
    }
  }
  return rows;
}

/** The body of a slot message as rows of segments, at most `width` columns each. */
export function formatSlotBody(text, width, { role = 'text' } = {}) {
  const rows = [];
  for (const b of blocks(text)) {
    if (b.type === 'gap') rows.push([]);
    else if (b.type === 'code') rows.push(...codeRows(b.lines, width));
    else rows.push(...wrapRuns(b.runs, width, role, b.mark));
  }
  return rows;
}

/** Plain text of each row (tests, NO_COLOR). */
export const rowsText = (rows) => rows.map(r => r.map(s => s.t).join(''));

/** A short plain one-liner keeps the chat shape: on the header line after the time. */
export function inlineable(text, room) {
  const t = String(text ?? '');
  return !/[\n`]|\*\*/.test(t) && !/^\s*(?:[-*•]\s|\d+[.)]\s|\(\d{1,2}\)\s|\$ |#{1,6}\s)/.test(t) && len(t) <= room
    && !structureSlotText(t, { liftedOver: LONG_INLINE }).includes('\n'); // SLOT-RICH: a wall the shared structure breaks into lines renders below
}
