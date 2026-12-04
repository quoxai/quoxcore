/**
 * QUOXON (owner 2026-11-09, "this was messy.. what even is that?"): text written by ANOTHER session (slot messages,
 * broadcasts, room lines, loop observe lines) can carry terminal colour codes: a QuoxGlyph announce line printed
 * with 24-bit SGR colour. Real escapes would repaint this window; escapes whose ESC byte was dropped on the way
 * show as text (`1m38;2;56;189;248mG...0m 2m│0m`). Both are stripped here, never recoloured.
 *
 * Remnants are removed only in shapes that are never prose: a 24-bit/256 colour run (`38;2;R;G;Bm`), a run of two
 * or more SGR tokens, or a lone reset/bold/dim token (`0m`, `1m`, `2m`) glued to a letter or glyph before it, or to
 * a glyph or box character after it. "ran 5m ago", "10m", "2m 30s", "(2m)", "2min" stay as they are.
 *
 * FND_01M8FCGH9YEFGG9KZAN5P6PGWF (VULCAN): ids carry digit+m runs too (`mid0m7x`, a ULID such as `01jdx9m7kq2m...`).
 * A run of bare tokens (no `[`, no `;`) with a letter or digit right after it sits INSIDE a word, so it is kept:
 * a lone token always, a run of several only when a letter or digit also sits right before it. That exemption is
 * lost when a real escape was stripped at either edge of the run, since the run then is an orphaned CSI remnant.
 */

const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g;
const CSI = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const STR = /\x1b[PX^_][^\x1b]*(?:\x1b\\)?/g;
const ESC2 = /\x1b[@-Z\\-_]?/g;

// A run of SGR-shaped tokens with their ESC (and maybe their `[`) lost.
const RUN = /\[?\d{1,3}(?:;\d{1,3})*m(?:\[?\d{1,3}(?:;\d{1,3})*m)*/g;
const TOKEN = /\[?\d{1,3}(?:;\d{1,3})*m/g;
const COLOUR = /(?:^|;)(?:38|48|58);(?:2;\d{1,3};\d{1,3};\d{1,3}|5;\d{1,3})m$/;
const LONE = /^\[?[012]m$/;
const LETTER = /\p{L}/u;
const ASCII = /[\x00-\x7f]/;
const ALNUM = /[\p{L}\p{N}]/u;

function remnant(run, before, after, escAtEdge) {
  const toks = run.match(TOKEN) || [];
  // inside a word (an id such as mid0m7x): bare tokens followed by a letter or digit, no stripped escape beside it
  const bare = !/[[;]/.test(run);
  if (bare && !escAtEdge && ALNUM.test(after) && (toks.length === 1 || ALNUM.test(before))) return false;
  if (toks.length >= 2) return true;
  const t = toks[0] || '';
  if (COLOUR.test(t.replace(/^\[/, ''))) return true;
  if (!LONE.test(t)) return false;
  // glued before: a letter ("E0m") or a non-ASCII glyph ("│0m", "✔0m"); never a space, digit or ASCII punctuation
  const gluedBefore = before !== '' && (LETTER.test(before) || !ASCII.test(before)) && !/\s/.test(before);
  // glued after: a non-ASCII glyph or box character ("2m│"); never a letter ("2min"), space or punctuation
  const gluedAfter = after !== '' && !ASCII.test(after) && !LETTER.test(after) && !/\s/.test(after);
  return gluedBefore || gluedAfter;
}

/** Text from another session, with every terminal escape and every orphaned colour-code remnant removed. */
export function stripForeignAnsi(text) {
  let t = String(text ?? '');
  if (!t) return t;
  let marks = [];
  for (const re of [OSC, CSI, STR, ESC2]) [t, marks] = cut(t, re, marks);
  if (!/\d+m/.test(t)) return t;
  const at = new Set(marks);
  return t.replace(RUN, (run, off, s) => {
    const before = [...s.slice(Math.max(0, off - 2), off)].pop() || '';
    const after = [...s.slice(off + run.length, off + run.length + 2)][0] || '';
    return remnant(run, before, after, at.has(off) || at.has(off + run.length)) ? '' : run;
  });
}

// Remove every match of `re`, and return the text with the offsets where something was removed (earlier marks
// carried through to their place in the shorter text).
function cut(text, re, marks) {
  const gone = [];
  const out = text.replace(re, (m, off) => { gone.push([off, m.length]); return ''; });
  if (!gone.length) return [out, marks];
  const shift = (pos) => {
    let d = 0;
    for (const [o, n] of gone) {
      if (o + n <= pos) d += n;
      else if (o < pos) d += pos - o;
    }
    return pos - d;
  };
  let removed = 0;
  const fresh = gone.map(([o, n]) => { const p = o - removed; removed += n; return p; });
  return [out, [...marks.map(shift), ...fresh]];
}

// C1 string controls (8-bit DCS, SOS, OSC, PM, APC) up to their ST/BEL: the payload goes with them.
const C1_STR = /[\x90\x98\x9d\x9e\x9f][^\x07\x9c\x1b]*(?:\x07|\x9c)?/g;
// What may never reach the terminal from another party: C0 (but \n), DEL, C1, bidi overrides/isolates and
// invisible marks that reorder or hide text. ZWJ (U+200D) stays: emoji sequences need it.
const CONTROLS = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069\ufeff]/g;

/**
 * SLOT-RICH (owner 2026-11-11): slot text comes from other parties, so before it is drawn every escape sequence
 * (CSI, OSC incl. OSC 8 links and OSC 52 clipboard writes, DCS, 7- and 8-bit forms) is removed with its payload,
 * then any control character left. A carriage return becomes a line break (never an overwrite), a tab two spaces.
 */
export function safeForeignText(text) {
  let t = String(text ?? '').replace(C1_STR, '');
  t = stripForeignAnsi(t);
  t = t.replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n').replace(/\t/g, '  ');
  return t.replace(CONTROLS, '');
}

/** One line of foreign text (a sender label): safe, line breaks folded to spaces. */
export const safeForeignLine = (text) => safeForeignText(text).replace(/\s*\n\s*/g, ' ').trim();
