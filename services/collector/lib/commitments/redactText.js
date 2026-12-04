'use strict';

/**
 * Free-text redaction for an erased person (AQ-9H LADON Phase 1a, A7 follow-up).
 *
 * Pure and store-agnostic: the caller supplies `matches(kind, normalised)`, which answers
 * whether a candidate is one of the erased person's terms. ContactsQ answers it from
 * per-org HMACs of the terms, so neither this module nor a retry ever holds the plaintext
 * name after the crypto-shred.
 *
 *   kind 'email'  the lowercased address
 *   kind 'name'   a run of up to maxWords words, each normalised by termWord, joined by
 *                 one space (only words separated by whitespace form a run)
 *
 * A hit is replaced by ERASED_TOKEN. termWords is exported so the term side and the text
 * side normalise identically.
 */

const ERASED_TOKEN = '[erased contact]';
const MAX_WORDS_CAP = 6;
const WORD_RE = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const EMAIL_RE = /[^\s@<>()[\]"',;:]+@[^\s@<>()[\]"',;:]+\.[^\s@<>()[\]"',;:]+/g;

/** Lowercase, accents stripped, a trailing possessive 's dropped. */
function termWord(w) {
  return String(w).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’]s$/, '');
}

/** The normalised words of a text, in order. */
function termWords(text) {
  if (typeof text !== 'string' || !text) return [];
  return [...text.matchAll(WORD_RE)].map((m) => termWord(m[0])).filter(Boolean);
}

/** -> { text, changed }. Non-strings pass through untouched. */
function redactText(text, matches, maxWords = 3) {
  if (typeof text !== 'string' || !text || typeof matches !== 'function') return { text, changed: false };
  const cap = Math.min(Math.max(1, maxWords | 0), MAX_WORDS_CAP);
  let out = text.replace(EMAIL_RE, (m) => {
    const clean = m.replace(/[.]+$/, '');
    return matches('email', clean.toLowerCase()) ? ERASED_TOKEN + m.slice(clean.length) : m;
  });
  const ws = [...out.matchAll(WORD_RE)].map((m) => ({ s: m.index, e: m.index + m[0].length, w: termWord(m[0]) }));
  const spans = [];
  for (let i = 0; i < ws.length;) {
    let hit = 0;
    for (let n = Math.min(cap, ws.length - i); n >= 1; n -= 1) {
      let joined = true;
      for (let k = i; k < i + n - 1; k += 1) {
        if (!/^\s+$/.test(out.slice(ws[k].e, ws[k + 1].s))) { joined = false; break; }
      }
      if (joined && matches('name', ws.slice(i, i + n).map((x) => x.w).join(' '))) { hit = n; break; }
    }
    if (hit) { spans.push([ws[i].s, ws[i + hit - 1].e]); i += hit; } else i += 1;
  }
  for (let j = spans.length - 1; j >= 0; j -= 1) out = out.slice(0, spans[j][0]) + ERASED_TOKEN + out.slice(spans[j][1]);
  return { text: out, changed: out !== text };
}

/** Redact every string inside a JSON value (objects and arrays walked). -> { value, changed } */
function redactDeep(value, matches, maxWords) {
  if (typeof value === 'string') { const r = redactText(value, matches, maxWords); return { value: r.text, changed: r.changed }; }
  if (Array.isArray(value)) {
    let changed = false;
    const v = value.map((x) => { const r = redactDeep(x, matches, maxWords); changed = changed || r.changed; return r.value; });
    return { value: v, changed };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const v = {};
    for (const k of Object.keys(value)) { const r = redactDeep(value[k], matches, maxWords); changed = changed || r.changed; v[k] = r.value; }
    return { value: v, changed };
  }
  return { value, changed: false };
}

module.exports = { ERASED_TOKEN, MAX_WORDS_CAP, termWord, termWords, redactText, redactDeep };
