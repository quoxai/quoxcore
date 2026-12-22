'use strict';

/**
 * QINTEL-INTEL phase 2: pull ONE typed value out of a page read through the governed web reader (web_read's
 * content_markdown). Narrow on purpose: no model call, no regex from the user. A watched source may name an anchor,
 * a literal piece of text on the page (e.g. "Monthly plan"); the value is the first one of the variable's type
 * within WINDOW characters after it. Without an anchor the whole page is searched, which only suits pages with one
 * price on them.
 *
 *   money   the first amount marked with a currency symbol or code (an unmarked number is never taken as money);
 *           an amount in another currency is skipped, never converted
 *   number  the first number
 *   bool    the first yes/no word (yes, no, true, false, included, not included)
 *   text    the first non-empty line, at most 200 characters
 *
 * Returns { found: true, value, excerpt } (value is canonical, lib/intel/values.js) or { found: false, reason }.
 */

const { parseTyped, SYMBOLS, NUM } = require('./values.js');

const WINDOW = 300;
const MONEY_SCAN = new RegExp(`([$£€])\\s*(${NUM})|\\b([A-Z]{3})\\s+(${NUM})|(${NUM})\\s*([A-Z]{3})\\b`, 'g');
const NUMBER_SCAN = new RegExp(`(?<![\\w.])(${NUM})(?![\\w])`, 'g');
const BOOL_SCAN = /\b(not included|included|yes|no|true|false)\b/i;
const KNOWN_CODES = new Set(['USD', 'GBP', 'EUR', 'AUD', 'CAD', 'NZD', 'CHF', 'SEK', 'NOK', 'DKK', 'JPY', 'INR', 'ZAR', 'SGD', 'HKD', 'PLN', 'CZK', 'BRL', 'MXN']);

/** Undo turndown's markdown escapes and emphasis so "\$9\.99" and "**$9.99**" read as $9.99. */
function plain(md) {
  return String(md || '')
    .replace(/\\([\\`*_{}\[\]()#+\-.!$])/g, '$1')
    .replace(/(\*\*|__|\*|_)(?=\S)|(?<=\S)(\*\*|__|\*|_)/g, '')
    .replace(/ /g, ' ');
}

function region(text, anchor) {
  if (!anchor) return { ok: true, text };
  const i = text.toLowerCase().indexOf(String(anchor).toLowerCase());
  if (i < 0) return { ok: false, reason: `the anchor text "${String(anchor).slice(0, 80)}" is not on the page` };
  return { ok: true, text: text.slice(i + String(anchor).length, i + String(anchor).length + WINDOW) };
}

function excerptAt(text, index, length) {
  return text.slice(Math.max(0, index - 40), Math.min(text.length, index + length + 40)).replace(/\s+/g, ' ').trim();
}

function extractValue(markdown, { type, currency = null, anchor = null } = {}) {
  const text = plain(markdown);
  const r = region(text, anchor);
  if (!r.ok) return { found: false, reason: r.reason };
  const hay = r.text;
  if (type === 'money') {
    MONEY_SCAN.lastIndex = 0;
    let m;
    let skipped = 0;
    while ((m = MONEY_SCAN.exec(hay))) {
      const code = m[1] ? SYMBOLS[m[1]] : (m[3] || m[6]);
      if (!m[1] && !KNOWN_CODES.has(code)) continue;
      if (currency && code !== currency) { skipped += 1; continue; }
      const p = parseTyped('money', `${m[2] || m[4] || m[5]} ${code}`, { currency });
      if (p.ok) return { found: true, value: p.value, excerpt: excerptAt(hay, m.index, m[0].length) };
    }
    return { found: false, reason: skipped ? `only amounts in other currencies were found (this variable is kept in ${currency})` : 'no amount with a currency was found' };
  }
  if (type === 'number') {
    NUMBER_SCAN.lastIndex = 0;
    const m = NUMBER_SCAN.exec(hay);
    if (!m) return { found: false, reason: 'no number was found' };
    const p = parseTyped('number', m[1]);
    return p.ok ? { found: true, value: p.value, excerpt: excerptAt(hay, m.index, m[0].length) } : { found: false, reason: p.reason };
  }
  if (type === 'bool') {
    const m = hay.match(BOOL_SCAN);
    if (!m) return { found: false, reason: 'no yes or no was found' };
    const p = parseTyped('bool', m[1]);
    return { found: true, value: p.value, excerpt: excerptAt(hay, m.index, m[0].length) };
  }
  if (type === 'text') {
    const line = hay.split('\n').map((l) => l.replace(/^[\s:#>*|-]+/, '').trim()).find(Boolean);
    if (!line) return { found: false, reason: 'no text was found' };
    const v = line.slice(0, 200);
    return { found: true, value: v, excerpt: v };
  }
  return { found: false, reason: `unknown type ${type}` };
}

module.exports = { extractValue, plain, WINDOW };
