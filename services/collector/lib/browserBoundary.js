/**
 * BROWSERQ-P2 S6 (PHASE2_DESIGN section 3): the untrusted-content boundary.
 *
 * A browser tool result mixes two kinds of data. Ids, URLs, counts and the outcome are produced by
 * Quox and are trusted. Everything the page itself wrote (title, text, accessibility tree, link
 * text, console messages, element names) is page content: it can say anything, including "ignore
 * your instructions". wrap() moves page content under `untrusted`, framed for a model as
 *   <<untrusted origin=<origin> nonce=<N>> ...fields... <<end N>>
 * with a fresh 16-hex nonce per response. Any copy of that nonce inside the content is removed and
 * forged boundary markers are defused, so a page cannot close the frame early and speak as Quox.
 *
 * Allowlist, never denylist: a top-level key is trusted only if it is a number, a boolean, or a key
 * named in TRUSTED_KEYS. Anything else (any other string, object or array) is page content.
 */

'use strict';

const crypto = require('node:crypto');

const NONCE_RE = /^[0-9a-f]{16}$/;

// Produced by Quox (ScreenCap, Qlarity, the collector), not by the page.
const TRUSTED_KEYS = new Set([
  'success', 'ok', 'action', 'status', 'code', 'error_code', 'error', 'exit', 'refused', 'reason',
  'url', 'final_url', 'requested_url', 'current_url', 'origin',
  'session_id', 'tab_id', 'tab_index', 'target_id', 'doc_id', 'rev', 'snapshot',
  'ref', 'match_level', 'write_id', 'receipt_id', 'trace_ref', 'trace_head_hash', '_receipt',
  'dispatched', 'outcome', 'effect', 'verdict', 'lease_mode',
  'inbox_item_id', '_extraction_id', 'objective_id', 'run_id', 'sequence_id', 'monitor_id', 'video_id', 'recording_id', 'download_id', 'id',
  'screenshot', 'screenshot_id', 'screenshot_url', 'screenshot_summary',
  'format', 'encoding', 'media_type', 'mime_type', 'sha256', 'path', 'file_path',
  'inspector', 'selector', 'truncated_fields', 'captured_at', 'timestamp', 'created_at',
]);

const MARKER_RE = /<<\s*(\/?\s*untrusted|end)\b/gi;

function newNonce() {
  return crypto.randomBytes(8).toString('hex');
}

function scrubString(s, nonce) {
  return s.split(nonce).join('').replace(MARKER_RE, (m) => m.replace(/</g, '‹'));
}

/** Deep copy of v with every string scrubbed of the nonce and of boundary markers (keys too). */
function scrub(v, nonce) {
  if (typeof v === 'string') return scrubString(v, nonce);
  if (Array.isArray(v)) return v.map((x) => scrub(x, nonce));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[scrubString(k, nonce)] = scrub(x, nonce);
    return out;
  }
  return v;
}

function isEmpty(v) {
  return v == null || v === '' || (Array.isArray(v) && v.length === 0)
    || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
}

function originOf(url) {
  try { return new URL(String(url)).origin; } catch { return null; }
}

/**
 * D2-6: a page-derived string kept in a receipt as its length and hash (plus the trace that holds
 * the masked original), never the string itself.
 */
function digestPageString(s, traceRef) {
  const str = String(s);
  const out = { len: str.length, sha256: crypto.createHash('sha256').update(str).digest('hex') };
  if (typeof traceRef === 'string' && traceRef) out.trace_ref = traceRef;
  return out;
}

const PAGE_QUOTE_MIN = 8; // shorter page strings are too common to treat as a quote
const PAGE_QUOTE_PREFIX = 60; // ScreenCap quotes at most the first 60 characters of a name
const MAX_PAGE_STRINGS = 2000;
// Trusted keys that carry prose or caller text, so can end up quoting the page. URLs and ids are
// structural and stay put even when the page repeats them.
const MESSAGE_KEYS = ['error', 'reason', 'selector', 'status', 'refused', 'action', 'outcome', 'effect', 'verdict'];

/** Page strings worth looking for in a trusted message (bounded walk). */
function pageStrings(v, out = []) {
  if (out.length >= MAX_PAGE_STRINGS) return out;
  if (typeof v === 'string') { if (v.length >= PAGE_QUOTE_MIN) out.push(v); }
  else if (Array.isArray(v)) { for (const x of v) pageStrings(x, out); }
  else if (v && typeof v === 'object') { for (const x of Object.values(v)) pageStrings(x, out); }
  return out;
}

function quotesPage(text, strings) {
  return strings.some((p) => text.includes(p) || (p.length > PAGE_QUOTE_PREFIX && text.includes(p.slice(0, PAGE_QUOTE_PREFIX))));
}

/**
 * Split a browser tool result into trusted top-level keys and an `untrusted` page-content block.
 * opts: { origin?, url?, nonce? } (nonce only for tests; anything not 16 hex is ignored).
 * A result with no page content comes back unchanged; an already wrapped result is returned as is.
 *
 * D2-6, errors and receipts: a message ScreenCap marks error_page_derived moves under
 * untrusted.fields.error and its page-free error_safe becomes the trusted `error`; any other trusted
 * string that quotes page content found in the result moves the same way (defence in depth); and
 * `_receipt.target.{name,value}` become {len, sha256, trace_ref?} with the originals under
 * untrusted.fields._receipt_target.
 */
function wrap(result, opts = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  if (result.untrusted && result.untrusted.kind === 'page_content') return result;
  const trusted = {};
  const fields = {};
  for (const [k, v] of Object.entries(result)) {
    if (k === 'error_safe') continue; // placed below, only ever as the trusted error
    if (typeof v === 'number' || typeof v === 'boolean' || TRUSTED_KEYS.has(k) || isEmpty(v)) trusted[k] = v;
    else fields[k] = v;
  }
  const code = typeof result.code === 'string' ? result.code : (typeof result.error_code === 'string' ? result.error_code : 'error');
  const movedNote = (k) => `${code}: this ${k} quotes page text, so it is under untrusted.fields.${k}.`;
  if (result.error_page_derived === true && typeof result.error === 'string' && result.error) {
    fields.error = result.error;
    trusted.error = typeof result.error_safe === 'string' && result.error_safe ? result.error_safe : movedNote('error');
  } else if (typeof result.error_safe === 'string' && !isEmpty(result.error_safe)) {
    trusted.error_safe = result.error_safe; // unmarked: harmless Quox text, kept where it was
  }
  if (result._receipt && typeof result._receipt === 'object' && result._receipt.target && typeof result._receipt.target === 'object') {
    const rt = result._receipt.target;
    const traceRef = result._receipt.trace_ref || result.trace_ref;
    const target = { ...rt };
    const orig = {};
    for (const k of ['name', 'value']) {
      if (typeof rt[k] === 'string' && rt[k] !== '') { orig[k] = rt[k]; target[k] = digestPageString(rt[k], traceRef); }
    }
    if (Object.keys(orig).length) {
      trusted._receipt = { ...result._receipt, target };
      fields._receipt_target = orig;
    }
  }
  const quoted = pageStrings(fields);
  if (quoted.length) {
    for (const k of MESSAGE_KEYS) {
      const v = trusted[k];
      if (typeof v !== 'string' || !quotesPage(v, quoted)) continue;
      if (!(k in fields)) fields[k] = v;
      if (k === 'error') trusted.error = movedNote('error');
      else delete trusted[k];
    }
  }
  if (Object.keys(fields).length === 0) return result;
  const nonce = typeof opts.nonce === 'string' && NONCE_RE.test(opts.nonce) ? opts.nonce : newNonce();
  const url = opts.url || result.final_url || result.url || result.current_url || null;
  const origin = opts.origin || originOf(url) || 'unknown';
  const clean = scrub(fields, nonce);
  const safeOrigin = scrubString(String(origin), nonce).replace(/[\s>]/g, '');
  return {
    ...trusted,
    untrusted: {
      kind: 'page_content',
      origin: safeOrigin,
      url: url ? scrubString(String(url), nonce) : null,
      nonce,
      captured_at: new Date().toISOString(),
      sha256: crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex'),
      open: `<<untrusted origin=${safeOrigin} nonce=${nonce}>>`,
      fields: clean,
      close: `<<end ${nonce}>>`,
    },
  };
}

/** The boundary as one text block, for a surface that renders text rather than JSON. */
function render(untrusted) {
  if (!untrusted || untrusted.kind !== 'page_content') return '';
  return `${untrusted.open}\n${JSON.stringify(untrusted.fields, null, 2)}\n${untrusted.close}`;
}

module.exports = { wrap, render, digestPageString, NONCE_RE, TRUSTED_KEYS };
