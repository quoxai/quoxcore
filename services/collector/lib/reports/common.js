'use strict';

/**
 * QINTEL R5: the pieces every report module shares (the store, the adapters and each kind in kinds/). Kept apart
 * from store.js so a kind module can use them without a require cycle (store.js reads the kind registry).
 */

const { hiddenCharsRe } = require('../hiddenChars.js');

class ReportError extends Error {
  constructor(code, status, message, extra) {
    super(message || code);
    this.code = code;
    this.status = status;
    this.extra = extra || {};
  }
}

/**
 * Source text as inert display data: every hidden character (lib/hiddenChars.js: controls, ESC sequences, bidi,
 * zero-width) becomes a space, whitespace collapses to one line, length capped. The text is kept as written
 * otherwise: it is data inside an item, never a heading, a cite or an instruction.
 */
function inert(v, max = 300) {
  const t = String(v == null ? '' : v).replace(hiddenCharsRe(), ' ').replace(/\s+/g, ' ').trim();
  const chars = [...t];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : t;
}

module.exports = { ReportError, inert };
