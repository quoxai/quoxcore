'use strict';
/**
 * SLOT-RICH (owner 2026-11-11: "slot messages ... always just one enormous amalgamous blob of white text";
 * "we had a similar problem on discord ... can we do the same for cli?"). ONE structure step for slot text,
 * shared by every renderer so they cannot drift:
 *   - the collector's Discord render (services/collector/lib/devSlotMatrixProvision.js readableForDiscord)
 *   - the quox TUI (cli/lib/quoxon/slotFormat.js), which ships a byte-identical copy at
 *     cli/lib/quoxon/slotStructure.cjs because the CLI package cannot reach services/ (a drift test pins them).
 *
 * The rules (born 2026-10-05 for Discord, "save my eyes"):
 *   - a message with NO line breaks that is longer than READABLE_MIN gets one sentence per line: the first
 *     sentence as a bold headline, the rest as "- " bullets; "(1) ... (2) ..." items each get their own bullet
 *     and a still-long item splits its "; " clauses into sub-bullets. Words are never changed.
 *   - a message that already has line breaks was formatted on purpose and keeps its structure.
 *   - a short leading label ("Root cause:", "Fix:") in a reflowed bullet is bold; status words (DONE, FAILED,
 *     BLOCKED ...) are bold everywhere outside `code` and existing **bold**.
 *   - `code` spans are never split, by sentences or by clauses.
 *   - tokenSpans() finds what a reader scans for in prose: URLs, `quox ...` commands, `$ ...` commands, and
 *     ids (git SHAs, PREFIX_ULID ids, #123 / repo#123 refs). Renderers colour them; the text is unchanged.
 *
 * structureSlotText(text, { liftedOver }): see reflow. Output is light Markdown text (the stored message is never changed). Pure, no dependencies, CommonJS so the
 * collector can require() it and the ESM CLI can import it.
 */

const READABLE_MIN = 120;
const NO_SPLIT_BEFORE = /\b(e\.g|i\.e|etc|vs|approx|incl|no|fig|cf|mr|ms|dr)\.$/i;

/** Replace `code` spans with placeholders so sentence and clause splits never land inside one. */
function maskCode(s) {
  if (s.includes('\u0000')) return { masked: s, unmask: (t) => t }; // the sentinel is never message text
  const spans = [];
  const masked = s.replace(/`[^`\n]*`/g, (m) => { spans.push(m); return `\u0000${spans.length - 1}\u0000`; });
  return { masked, unmask: (t) => t.replace(/\u0000(\d+)\u0000/g, (_, i) => spans[Number(i)]) };
}

function splitSentences(s) {
  const out = [];
  let cur = '';
  // Sentence end = . ! ? (optionally closing ) " ') then whitespace, then a
  // capital, digit, '(', emoji/glyph, # or *. Versions/decimals have no space
  // after the dot, so they never match.
  const re = /([.!?][)"']?)\s+(?=[A-Z0-9(#*①-➿\u{1F300}-\u{1FAFF}])/gu;
  let last = 0; let m;
  while ((m = re.exec(s)) !== null) {
    const end = m.index + m[1].length;
    const piece = s.slice(last, end);
    if (NO_SPLIT_BEFORE.test(piece.trimEnd())) continue;
    cur += piece;
    out.push(cur.trim());
    cur = '';
    last = re.lastIndex;
  }
  cur += s.slice(last);
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Owner 2026-10-05: "could be more use of bold text". A short leading label
// ("Root cause:", "Fix:", "Next step:") reads as a heading when bolded.
function boldLabel(text) {
  const m = text.match(/^([A-Za-z][A-Za-z0-9 /&'-]{0,28}):\s+(.*)$/);
  if (!m || m[1].split(/\s+/).length > 4 || text.startsWith('**')) return text;
  return `**${m[1]}:** ${m[2]}`;
}

// Status words get bold everywhere (outside `code` and existing **bold**).
const STATUS_WORDS = /\b(DONE|FIXED|SHIPPED|DEPLOYED|LIVE|VERIFIED|PROVEN|MERGED|CLOSED|BLOCKED|FAILED|FAILING|BROKEN|DOWN|PENDING|WAITING|TODO|NEXT|WARNING|URGENT)\b/g;
function boldStatusWords(text) {
  return text.split(/(`[^`]*`|\*\*[^*]+\*\*)/).map((seg, i) => (i % 2 === 1 ? seg : seg.replace(STATUS_WORDS, '**$1**'))).join('');
}

function bulletsFor(sentence) {
  // Numbered items "(1) ... (2) ..." each become their own bullet; inside a
  // still-long item, semicolon clauses become sub-bullets (the ';' stays: words and punctuation are kept).
  const items = sentence.split(/\s+(?=\(\d{1,2}\)\s)/).map((x) => x.trim()).filter(Boolean);
  const lines = [];
  for (const item of items) {
    const clauses = item.length > 120 ? item.split(/(?<=;)\s+/).map((x) => x.trim()).filter(Boolean) : [item];
    lines.push(`- ${boldLabel(clauses[0])}`);
    for (const c of clauses.slice(1)) lines.push(`  - ${c}`);
  }
  return lines;
}

function reflow(s, { liftedOver = Infinity } = {}) {
  // A renderer that lifts long `code` spans into their own blocks (the TUI, liftedOver = 32) measures the wall by
  // the prose that is left: "Published 0.2.1. Run this: `<a long command>` then tell me." is not a wall.
  const prose = liftedOver === Infinity ? s : s.replace(/`([^`\n]*)`/g, (m, inner) => (inner.trim().length > liftedOver ? '' : m));
  if (s.includes('\n') || prose.length <= READABLE_MIN) return s;
  const { masked, unmask } = maskCode(s);
  const sentences = splitSentences(masked);
  if (sentences.length < 2) return s;
  const [head, ...rest] = sentences;
  const headline = !head.includes('**') && head.length <= 200 ? `**${head}**` : head;
  return unmask([headline, ...rest.flatMap(bulletsFor)].join('\n'));
}

/** The shared structure step: a wall of text gets lines and bullets; status words get bold. Markdown out. */
function structureSlotText(text, opts) {
  const s = String(text == null ? '' : text);
  return boldStatusWords(reflow(s, opts));
}

// ---- tokens a reader scans for -------------------------------------------------------------------
// A `quox` command runs over the words after it while they look like command words (lowercase verbs, flags,
// <placeholders>, quoted args, slot names, ids) and stops at an English joining word, at sentence punctuation,
// or after 10 words. "run quox slot list then tell me" marks only "quox slot list".
const CMD_STOP = new Set(['a', 'an', 'and', 'or', 'but', 'then', 'so', 'to', 'the', 'for', 'with', 'when', 'if', 'it', 'is', 'are', 'was', 'be', 'in', 'on', 'at', 'of', 'from', 'that', 'this', 'which', 'you', 'me', 'we', 'i', 'once', 'after', 'before', 'until', 'now', 'again', 'first', 'instead', 'please', 'as', 'by', 'not', 'will', 'can', 'should', 'would', 'still', 'also', 'too', 'just', 'here', 'there', 'yourself', 'it\'s', 'and/or']);
const CMD_WORD = /^(?:--?[A-Za-z][\w-]*(?:=\S+)?|<[^>\s]+>|\[[^\]\s]+\]|"[^"]*"|'[^']*'|[\w@~./:#%+=-]+)$/;

function commandEnd(s, from) {
  // from: index just after "quox". Returns the end index of the command.
  let i = from; let end = from; let words = 0;
  const re = /\s+("[^"]*"|'[^']*'|\S+)/y;
  for (;;) {
    re.lastIndex = i;
    const m = re.exec(s);
    if (!m) break;
    let w = m[1];
    const trail = /[.,;:!?)]+$/.exec(w);
    const core = trail && !/^["']/.test(w) ? w.slice(0, -trail[0].length) : w;
    if (!core || CMD_STOP.has(core.toLowerCase()) || !CMD_WORD.test(core) || /^[A-Z][a-z]/.test(core)) break;
    end = m.index + m[0].length - (core === w ? 0 : trail[0].length);
    words++;
    if (core !== w || words >= 10) break; // sentence punctuation after the word ends the command
    i = m.index + m[0].length;
  }
  return words ? end : -1;
}

const URL_RE = /\bhttps?:\/\/[^\s<>`"')\]]+[^\s<>`"')\].,;:!?]/g;
const ID_RE = /(?<![\w./-])(?:[A-Z]{2,6}_[0-9A-Z]{10,}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}|[\w.-]*#\d{1,6})(?![\w-])/g;

/**
 * Spans of a prose line worth colouring: [{ start, end, kind: 'link' | 'command' | 'id' }], sorted, never
 * overlapping. Callers pass prose only (code spans are already code).
 */
function tokenSpans(text) {
  const s = String(text == null ? '' : text);
  const spans = [];
  const taken = (a, b) => spans.some((x) => a < x.end && b > x.start);
  for (const m of s.matchAll(URL_RE)) spans.push({ start: m.index, end: m.index + m[0].length, kind: 'link' });
  const QUOX = /(?<![\w/.-])(?:\$ )?quox(?=\s)/g;
  for (const m of s.matchAll(QUOX)) {
    if (taken(m.index, m.index + m[0].length)) continue;
    const end = commandEnd(s, m.index + m[0].length);
    if (end > 0 && !taken(m.index, end)) spans.push({ start: m.index, end, kind: 'command' });
  }
  // "$ cmd ..." inline: a shell prompt marker followed by a command, up to sentence punctuation or the line end.
  for (const m of s.matchAll(/(?<!\S)\$ [a-z][\w./-]*(?: (?:"[^"]*"|'[^']*'|[^\s.,;!?]+))*/g)) {
    if (!taken(m.index, m.index + m[0].length)) spans.push({ start: m.index, end: m.index + m[0].length, kind: 'command' });
  }
  for (const m of s.matchAll(ID_RE)) {
    if (!taken(m.index, m.index + m[0].length)) spans.push({ start: m.index, end: m.index + m[0].length, kind: 'id' });
  }
  return spans.sort((a, b) => a.start - b.start);
}

module.exports = { READABLE_MIN, structureSlotText, reflow, splitSentences, boldLabel, boldStatusWords, bulletsFor, tokenSpans };
