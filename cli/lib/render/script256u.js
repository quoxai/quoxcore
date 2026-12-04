// VENDORED from quoxai/enqrypt src/script256u.mjs at 779a9b0 (file sha256 e9c2f57d051f9ae91f1361d506bf1682711e22c2928e120892e064a37235e2f1), unchanged below this header.
// Pure display codec, no imports. Update only by re-vendoring; test/commands/notesSealDisplay.test.js pins the alphabet hash.
// ENQRYPT Script-256 Unicode alphabet v1 (founder-approved 2026-10-30; spec/script-256-unicode-candidate.md).
// One real Unicode letter per byte, from the founder's families: katakana, Bopomofo, Thai, Burmese, Devanagari,
// cuneiform. DISPLAY encoding, NOT encryption. Every code point is stable under NFC/NFD/NFKC/NFKD.
// Terminal mode pads each cuneiform sign with one space (they draw 2 to 4 cells wide but count as 1).

export const SCRIPT256U_VERSION = 'script-256-unicode/v1';
export const ALPHABET = Object.freeze([...'カシツヌヲアイウオキクケサスセソタチテトナネノハヒフヘホマミムメモヤユラリルレワンヰヱㄅㄆㄈㄉㄊㄋㄌㄍㄎㄏㄐㄑㄒㄓㄔㄕㄖㄗㄘㄙㄚㄛㄜㄝㄞㄟㄠㄡㄢㄣㄤㄥㄦกขคงจฉชซญดตถทธนบปผฝพฟภมยรลวศษสหอฮฆฌฐฑฒณฬကခဂဃငစဆဇဈဉဋဌဍဎဏတထဒဓနဖဗဘမယရလသဟအညဠकखगघङचछजझञटठडढणतथदधनपफबभमयरलवशषसहळअआइईउऊऋएऐओऔ𒀀𒀭𒁹𒂊𒄑𒅗𒆠𒈗𒉺𒊕𒌓𒀑𒀢𒀳𒁄𒁕𒁦𒁷𒂈𒂙𒂪𒂻𒃌𒃝𒃮𒃿𒄐𒄡𒄲𒅃𒅔𒅥𒅶𒆇𒆘𒆩𒆺𒇋𒇜𒇭𒇾𒈏𒈠𒈱𒉂𒀈𒀥𒁂𒁟𒁼𒂶𒃓𒃰𒄍𒄪𒅇𒅤𒆁𒆞𒆻𒇘𒇵𒈒']);
const INDEX = new Map(ALPHABET.map((c, i) => [c, i]));
const isCuneiform = (c) => c.codePointAt(0) >= 0x12000;
const MAX = 1 << 22;
// Cap checked BEFORE the string is spread (review round 2, E08); see overCap in armor.mjs (kept local: no imports).
function overCap(text, max) {
  if (text.length <= max) return false;
  if (text.length > 2 * max) return true;
  let n = 0;
  for (const _ of text) if (++n > max) return true; // eslint-disable-line no-unused-vars
  return false;
}

export class Script256uError extends Error {
  constructor(message) { super(message); this.name = 'Script256uError'; this.code = 'BAD_SCRIPT'; }
}

/** bytes -> Script-256 text. terminal: true pads cuneiform with one space so neighbours do not overlap. */
export function toScript256u(bytes, { terminal = false } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new Script256uError('toScript256u expects a Uint8Array');
  let out = '';
  for (const b of bytes) { const c = ALPHABET[b]; out += terminal && isCuneiform(c) ? c + ' ' : c; }
  return out;
}

/** Strict: only alphabet characters; a single space is accepted only directly after a cuneiform sign. */
export function fromScript256u(text) {
  if (typeof text !== 'string') throw new Script256uError('fromScript256u expects a string');
  if (overCap(text, MAX)) throw new Script256uError('text too long');
  const chars = [...text];
  const out = [];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === ' ') {
      if (i > 0 && isCuneiform(chars[i - 1]) && chars[i - 1] !== ' ') continue;
      throw new Script256uError(`unexpected space at character ${i + 1}`);
    }
    const v = INDEX.get(c);
    if (v === undefined) throw new Script256uError(`character ${i + 1} (U+${c.codePointAt(0).toString(16).toUpperCase()}) is not in Script-256 v1`);
    out.push(v);
  }
  return Uint8Array.from(out);
}

// Terminal cell widths (wcwidth East Asian Wide ranges; katakana and Bopomofo are 2 cells, cuneiform counts 1).
const isWide = (cp) => (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xff00 && cp <= 0xff60) || cp >= 0x1f300;
const charCells = (c) => (isWide(c.codePointAt(0)) ? 2 : 1);

// Display units: a cuneiform sign and its terminal pad space travel together.
function units(text) {
  const cs = [...text];
  const out = [];
  for (let i = 0; i < cs.length; i++) {
    if (isCuneiform(cs[i]) && cs[i + 1] === ' ') { out.push(cs[i] + ' '); i++; } else out.push(cs[i]);
  }
  return out;
}
const unitCells = (u) => [...u].reduce((w, c) => w + charCells(c), 0);

/** Terminal cells a string occupies (a padded cuneiform sign is 2). */
export function displayCells(text) {
  return units(String(text)).reduce((w, u) => w + unitCells(u), 0);
}

/** Split text into rows of at most `width` cells; rows rejoin exactly and never split a sign from its pad. */
export function wrapCells(text, width) {
  const rows = [];
  let row = '', w = 0;
  for (const u of units(String(text))) {
    const uw = unitCells(u);
    if (row && w + uw > width) { rows.push(row); row = ''; w = 0; }
    row += u; w += uw;
  }
  if (row) rows.push(row);
  return rows;
}
