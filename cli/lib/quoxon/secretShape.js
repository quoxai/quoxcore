/**
 * QUOXON-SECRET-GUARD: one detector for secret-shaped text, shared by the composer (offer before send), the
 * history writer and the transcript writer (redact before write). Low false positives on purpose: a bare number
 * never matches unless a keyword sits next to it, or it is a Luhn-valid card number.
 */
const REDACTED = '[REDACTED';

const luhn = (digits) => {
  let sum = 0, dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) { let d = digits.charCodeAt(i) - 48; if (dbl) { d *= 2; if (d > 9) d -= 9; } sum += d; dbl = !dbl; }
  return sum % 10 === 0;
};

// keyword, then a value: after ":" or "=" anything non-space; after plain space/"is" only a value carrying a digit (4+ chars)
const KEYWORDS = [
  ['pin', 'pin'], ['passcode', 'pass\\s?code'], ['password', 'password|passwd|pass\\s?word'],
  ['api-key', 'api[ _-]?key'], ['secret', 'secret'], ['token', 'token']
];
const kwRe = (kw) => new RegExp(`\\b(?:${kw})\\b(?:[ \\t]+(?:number|no\\.?|code))?(?:[ \\t]*[:=][ \\t]*["']?([^\\s"',;]+)|[ \\t]+(?:is[ \\t]+)?["']?([^\\s"',;]*\\d[^\\s"',;]*))`, 'gi');

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const trimVal = (v) => v.replace(/^[(\[`<*_]+/, '').replace(/[)\]`>*_.,;:!?]+$/, '');
/**
 * Precision mode: is a keyword-adjacent value really secret-shaped, or just prose ("PIN ask", "token budget",
 * a ULID, a path, a placeholder)? pin/passcode need a 4-8 digit run; the others need a 8+ char value that mixes
 * letters and digits (or carries a symbol) and is not an id, path, url, placeholder or short hex.
 */
function preciseValueOk(kind, raw) {
  if (/^[<$\{\[~\/]|^[a-z]+:\/\/|\.\.\.|^\$|^\.{0,2}\//i.test(raw)) return false;
  const v = trimVal(raw);
  if (kind === 'pin' || kind === 'passcode') return /^\d{4,8}$/.test(v);
  if (v.length < 8 || ULID.test(v) || /^[0-9a-f]{7,12}$/i.test(v) || /^\d{4}-\d{2}-\d{2}/.test(v)) return false;
  if (/[<>{}()/\\]|^\W/.test(v) && !/^[\w!@#$%^&*+=.-]+$/.test(v)) return false;
  return /[A-Za-z]/.test(v) && /\d/.test(v);
}
const CARD_FORM = /^(?:\d{13,19}|\d{4}(?:[ -]\d{4}){2,3}(?:[ -]\d{1,3})?|\d{4}[ -]\d{6}[ -]\d{5})$/;

/** -> [{ kind, start, end }] value spans, sorted, non-overlapping. opts.precise = memory-sync mode (words are not secrets). */
export function findSecrets(text, opts = {}) {
  const s = String(text ?? '');
  const precise = !!opts.precise;
  const hits = [];
  const add = (kind, start, end) => { if (!/^\[redacted/i.test(s.slice(start, end))) hits.push({ kind, start, end }); };
  const grp = (m, i) => { const v = m[i]; const at = m.index + m[0].lastIndexOf(v); return [at, at + v.length]; };
  for (const [kind, kw] of KEYWORDS) {
    for (const m of s.matchAll(kwRe(kw))) {
      const i = m[1] ? 1 : 2;
      if (i === 2 && m[2].length < 4) continue;
      if (i === 1 && m[1].length < 2) continue;
      if (precise && !preciseValueOk(kind, m[i])) continue;
      add(kind, ...grp(m, i));
    }
  }
  for (const m of s.matchAll(/sort[ \t]*code[^\d\n]{0,15}(\d{2}-?\d{2}-?\d{2})(?!\d)/gi)) add('sort-code', ...grp(m, 1));
  for (const m of s.matchAll(/account(?:[ \t]*(?:number|no\.?|num))?[^\d\n]{0,15}(\d{8})(?!\d)/gi)) add('account-number', ...grp(m, 1));
  for (const m of s.matchAll(/customer[ \t]*(?:number|no\.?|num|id)[^\d\n]{0,15}(\d{6,})(?!\d)/gi)) add('customer-number', ...grp(m, 1));
  for (const m of s.matchAll(/(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g)) {
    const d = m[0].replace(/[ -]/g, '');
    // a digit run glued to letters/underscore is part of a longer token (hex disk serial, hash, id), never a PAN
    if (/\w/.test(s[m.index - 1] ?? '') || /\w/.test(s[m.index + m[0].length] ?? '')) continue;
    if (precise) {
      if (!CARD_FORM.test(m[0]) || /[A-Za-z_]/.test(s[m.index - 1] ?? '') || /[A-Za-z_]/.test(s[m.index + m[0].length] ?? '')) continue;
      if (/^\d{4}(?:-\d{4}){3}$/.test(m[0]) && /[0-9a-f]{4,}-$/i.test(s.slice(Math.max(0, m.index - 6), m.index))) continue;
    }
    if (d.length >= 13 && d.length <= 19 && luhn(d)) add('card-number', m.index, m.index + m[0].length);
  }
  for (const m of s.matchAll(/\bsk-[A-Za-z0-9_-]{8,}/g)) if (!precise || m[0].length >= 20) add('api-key', m.index, m.index + m[0].length);
  for (const m of s.matchAll(/\b(?:ghp|gho|ghs)_[A-Za-z0-9]{16,}/g)) add('api-key', m.index, m.index + m[0].length);
  for (const m of s.matchAll(/\bAKIA[0-9A-Z]{16}\b/g)) add('api-key', m.index, m.index + m[0].length);
  for (const m of s.matchAll(/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){1,2}/g)) add('jwt', m.index, m.index + m[0].length);
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  for (const h of hits) { const last = out[out.length - 1]; if (last && h.start < last.end) continue; out.push(h); }
  return out;
}

/** -> unique kinds in order of appearance ([] when clean). */
export const secretKinds = (text, opts) => [...new Set(findSecrets(text, opts).map(h => h.kind))];

/** Matched values become [REDACTED:<kind>]; everything else is untouched. */
export function redactSecrets(text) {
  if (typeof text !== 'string' || !text) return text;
  const hits = findSecrets(text);
  if (!hits.length) return text;
  let out = '', at = 0;
  for (const h of hits) { out += text.slice(at, h.start) + `${REDACTED}:${h.kind}]`; at = h.end; }
  return out + text.slice(at);
}
