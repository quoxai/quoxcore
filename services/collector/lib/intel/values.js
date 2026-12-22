'use strict';

/**
 * QINTEL-INTEL phase 1: typed values for the org's variable catalogue (lib/intel/store.js intel_catalogue).
 *
 *   number  a plain number, e.g. "10" or "1,200" (unit says what it counts: devices, seats)
 *   money   an amount in the catalogue's currency, e.g. "9.99", "$9.99", "9.99 USD", "USD 9.99"; an amount marked
 *           with another currency is refused (it is never converted)
 *   bool    yes/no, true/false, included/not included
 *   text    any text (every variable that is not catalogued is text, so existing observations keep working)
 *
 * parseTyped returns { ok: true, value, num } with value the canonical text the store keeps, or { ok: false, reason }.
 * Pure and synchronous; the extractor (lib/intel/extract.js) uses the same rules.
 */

const VALUE_TYPES = Object.freeze(['number', 'money', 'text', 'bool']);
const SYMBOLS = Object.freeze({ $: 'USD', '£': 'GBP', '€': 'EUR' });
const NUM = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?';
const MONEY_RE = new RegExp(`^(?:([$£€])\\s*|([A-Za-z]{3})\\s+)?(${NUM})(?:\\s*([A-Za-z]{3}))?$`);
const NUMBER_RE = new RegExp(`^(${NUM})$`);
const TRUE_WORDS = new Set(['yes', 'true', 'included', 'y']);
const FALSE_WORDS = new Set(['no', 'false', 'not included', 'n']);

/** "1,200.50" -> 1200.5; canonical text drops thousands separators and trailing zeros. */
function toNumber(s) {
  const n = Number(String(s).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}
const canonical = (n) => String(Number(n.toFixed(6)));

function parseTyped(type, raw, { currency = null } = {}) {
  const s = typeof raw === 'string' ? raw.trim() : (typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : '');
  if (!VALUE_TYPES.includes(type)) return { ok: false, reason: `unknown type ${type}` };
  if (!s) return { ok: false, reason: 'the value is empty' };
  if (type === 'text') return { ok: true, value: s, num: null };
  if (type === 'bool') {
    const w = s.toLowerCase().replace(/\s+/g, ' ');
    if (TRUE_WORDS.has(w)) return { ok: true, value: 'true', num: null };
    if (FALSE_WORDS.has(w)) return { ok: true, value: 'false', num: null };
    return { ok: false, reason: 'a bool value is yes or no (true/false, included/not included)' };
  }
  if (type === 'number') {
    const m = s.match(NUMBER_RE);
    const n = m ? toNumber(m[1]) : null;
    if (n === null) return { ok: false, reason: 'a number value is digits, e.g. 10 or 1,200.5' };
    return { ok: true, value: canonical(n), num: n };
  }
  // money
  const m = s.match(MONEY_RE);
  if (!m) return { ok: false, reason: `a money value is an amount, e.g. 9.99${currency ? ` or 9.99 ${currency}` : ''}` };
  const marks = [m[1] ? SYMBOLS[m[1]] : null, m[2] ? m[2].toUpperCase() : null, m[4] ? m[4].toUpperCase() : null].filter(Boolean);
  if (new Set(marks).size > 1) return { ok: false, reason: `the amount names two currencies (${marks.join(', ')})` };
  const marked = marks[0] || null;
  if (marked && currency && marked !== currency) {
    return { ok: false, reason: `the amount is in ${marked} but this variable is kept in ${currency}; amounts are never converted` };
  }
  const n = toNumber(m[3]);
  if (n === null) return { ok: false, reason: 'a money value is an amount, e.g. 9.99' };
  return { ok: true, value: canonical(n), num: n };
}

/** The typed value a reader gets for a stored canonical text: a number for number/money, a boolean for bool. */
function typedValue(type, stored, opts) {
  if (type === 'text') return stored;
  const p = parseTyped(type, stored, opts);
  if (!p.ok) return null;
  if (type === 'bool') return p.value === 'true';
  return p.num;
}

module.exports = { VALUE_TYPES, SYMBOLS, parseTyped, typedValue, NUM };
