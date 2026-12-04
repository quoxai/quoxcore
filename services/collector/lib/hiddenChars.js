'use strict';
/**
 * FND_01M7NEY5Q68N0SSH9V7RS2FMQ2 (coordinator + VULCAN 2026-11-17): the ONE set of characters that can make what a
 * terminal shows differ from what the text is: C0 controls (ESC sequences, CR, tab, line feed), DEL, C1 controls,
 * no-break space and soft hyphen, the combining grapheme joiner, the Arabic letter mark, Hangul fillers, the Mongolian
 * vowel separator, zero-width characters and bidi marks, line/paragraph separators, bidi embeddings/overrides, the
 * whole U+2060-2069 block (word joiner, invisible operators, U+2065, bidi isolates), variation selectors, the BOM and
 * the tag characters. A run-request command carrying any of them is refused; the run why and away-mode text have them
 * removed. Use it with the u flag (the tag characters are outside the BMP).
 * The CLI keeps the identical class in cli/lib/quoxon/hiddenChars.js (it ships without the collector); a CLI test pins
 * the two character for character.
 */
const HIDDEN_CLASS = '\\u0000-\\u001f\\u007f-\\u009f\\u00a0\\u00ad\\u034f\\u061c\\u115f\\u1160\\u180e\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2060-\\u2069\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\u{E0000}-\\u{E007F}';

/** Any one of them: the run-request refusal. */
const RUN_BAD_RE = new RegExp(`[${HIDDEN_CLASS}]`, 'u');
/** Every one of them, global. keepNewline leaves \n alone (text that keeps its line breaks). */
const hiddenCharsRe = ({ keepNewline = false } = {}) => new RegExp(`[${keepNewline ? HIDDEN_CLASS.replace('\\u0000-\\u001f', '\\u0000-\\u0009\\u000b-\\u001f') : HIDDEN_CLASS}]`, 'gu');

module.exports = { HIDDEN_CLASS, RUN_BAD_RE, hiddenCharsRe };
