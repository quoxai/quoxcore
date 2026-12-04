/**
 * CONTENT-OPS P3b Brand Canon: deterministic US / British spelling variants for the
 * default.spelling rule (kind spelling_variant). No model calls.
 *
 * The curated list lives in spelling/variants.json as [en-US, en-GB] pairs, one inflected
 * form per pair. Matching is whole word and case-insensitive; the suggestion keeps the
 * case of the word found (color > colour, Color > Colour, COLOR > COLOUR).
 *
 * Not prose, so never flagged: urls (scheme:// and www.), email addresses, and a word
 * touching a path, dotted name or identifier character (./center/, color.js, $color,
 * color_name, color=). Code, cli and quote exemptions are the checker's (check.js).
 *
 * Names stay as their owners spell them: a Capitalised or UPPER CASE word is flagged only
 * where a sentence or line starts (Color is..., COLOR SCHEMES...). Mid sentence it is read
 * as a name, a label or a keyword (World Health Organization, Settings > Organization, the
 * Authorization header, EXPLAIN ANALYZE) and left alone. A lower case word is flagged anywhere.
 */
import { readFileSync } from 'node:fs';

export const SPELLINGS = Object.freeze(['en-GB', 'en-US']);
export const MAX_SPELLING_MATCHES = 50;

let cache = null;

function load() {
    if (cache) return cache;
    const data = JSON.parse(readFileSync(new URL('./spelling/variants.json', import.meta.url), 'utf8'));
    const pairs = data.pairs.map(([us, gb]) => Object.freeze([us, gb]));
    const toGb = new Map(pairs.map(([us, gb]) => [us, gb]));
    const toUs = new Map(pairs.map(([us, gb]) => [gb, us]));
    cache = { pairs: Object.freeze(pairs), toGb, toUs };
    return cache;
}

/** The curated [en-US, en-GB] pairs. */
export function spellingPairs() {
    return load().pairs;
}

function keepCase(found, word) {
    if (found === found.toUpperCase() && found.length > 1) return word.toUpperCase();
    if (found[0] === found[0].toUpperCase()) return word[0].toUpperCase() + word.slice(1);
    return word;
}

/** The preferred form of `word` for `spelling`, case kept; null when the word is already right or not listed. */
export function suggestSpelling(word, spelling) {
    const { toGb, toUs } = load();
    const map = spelling === 'en-GB' ? toGb : spelling === 'en-US' ? toUs : null;
    if (!map) return null;
    const want = map.get(String(word).toLowerCase());
    return want ? keepCase(String(word), want) : null;
}

const blank = (s) => s.replace(/[^\n]/g, ' ');

/** Blank urls and email addresses (same length), so a word inside one is never read as prose. */
export function blankLinks(text) {
    return String(text)
        .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"')\]]+/gi, blank)
        .replace(/\bwww\.[^\s<>"')\]]+/gi, blank)
        .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, blank);
}

/** True when the word at `index` opens a sentence or a line (markdown markers, brackets and quotes skipped). */
function opensSentence(text, index) {
    let i = index - 1;
    while (i >= 0 && /[ \t"'“‘(\[*_#>|-]/.test(text[i])) i -= 1;
    return i < 0 || text[i] === '\n' || /[.!?]/.test(text[i]);
}

const WORD_RE = /(?<![\p{L}\p{N}_])\p{L}+(?![\p{L}\p{N}_])/gu;
const BEFORE_NOT_PROSE = /[./\\#@$=_<]/;
const AFTER_NOT_PROSE = /[/\\=(_@]/;

/**
 * Every listed variant in `text` that is wrong for `spelling`.
 * @returns {{ matches: Array<{ index, text, suggestion }>, truncated: boolean }}
 */
export function findSpellingVariants(text, spelling) {
    const subject = blankLinks(String(text ?? ''));
    const matches = [];
    let truncated = false;
    if (!SPELLINGS.includes(spelling)) return { matches, truncated };
    for (const m of subject.matchAll(WORD_RE)) {
        const suggestion = suggestSpelling(m[0], spelling);
        if (!suggestion) continue;
        const before = subject[m.index - 1] || '';
        const after = subject[m.index + m[0].length] || '';
        const afterNext = subject[m.index + m[0].length + 1] || '';
        if (BEFORE_NOT_PROSE.test(before) || AFTER_NOT_PROSE.test(after)) continue;
        if (after === '.' && /[\p{L}\p{N}]/u.test(afterNext)) continue; // color.js, gray.example
        if (m[0] !== m[0].toLowerCase() && !opensSentence(subject, m.index)) continue; // a name, label or keyword
        if (matches.length >= MAX_SPELLING_MATCHES) { truncated = true; break; }
        matches.push({ index: m.index, text: m[0], suggestion });
    }
    return { matches, truncated };
}
