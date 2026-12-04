/**
 * FND_01M7NEY5Q68N0SSH9V7RS2FMQ2 (coordinator + VULCAN 2026-11-17): the ONE set of characters that can make what a
 * terminal shows differ from what the text is (see services/collector/lib/hiddenChars.js, the same class: the CLI ships
 * without the collector, so test/quoxon/hiddenCharsShared.test.js pins the two character for character). A run-request
 * command carrying any of them is refused; the run why and `quox away` text have them removed; a refused or stored
 * command is drawn inert with each one named. Use it with the u flag (the tag characters are outside the BMP).
 */
export const HIDDEN_CLASS = '\\u0000-\\u001f\\u007f-\\u009f\\u00a0\\u00ad\\u034f\\u061c\\u115f\\u1160\\u180e\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2060-\\u2069\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\u{E0000}-\\u{E007F}';

/** Any one of them: the run-request refusal. */
export const RUN_BAD_RE = new RegExp(`[${HIDDEN_CLASS}]`, 'u');
/** Every one of them, global. keepNewline leaves \n alone (text that keeps its line breaks). */
export const hiddenCharsRe = ({ keepNewline = false } = {}) => new RegExp(`[${keepNewline ? HIDDEN_CLASS.replace('\\u0000-\\u001f', '\\u0000-\\u0009\\u000b-\\u001f') : HIDDEN_CLASS}]`, 'gu');

/** Text made inert for display: each hidden character shown as its code point (`⟨U+001B⟩`), never interpreted. */
export const inertChars = (s) => String(s ?? '').replace(hiddenCharsRe(), (ch) => `⟨U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);
