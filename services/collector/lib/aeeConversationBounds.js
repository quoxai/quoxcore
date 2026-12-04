'use strict';

/**
 * VULCAN (live incident 2026-11-15): bounded AEE conversation reads.
 *
 * A slot_ conversation can hold ~40,000 envelopes. An unbounded
 * `SELECT * ... WHERE corr = ? ORDER BY ts` took ~32 s synchronously and froze
 * the collector event loop. Two shapes replace it:
 *
 *  - GET /aee/conversation/:corr reads one keyset page at a time
 *    (readConversationPage): ORDER BY ts, id with an opaque (ts, id) cursor.
 *  - Readers that must hash or assemble the FULL set (evidence bundle, Qluster
 *    evidence, trace assembly) run a cheap COUNT first and refuse with
 *    413 conversation_too_large above MAX_FULL_CONVERSATION_ENVELOPES, without
 *    loading the rows (fullConversationTooLarge).
 *
 * Org scoping is the caller's: the count and the page statements carry the same
 * org predicate (mirroring lib/aeeOrgReadScope.js envelopeRowVisibleToOrg), so a
 * corr the caller cannot see counts 0 and never yields a 413 or a number.
 */

const MAX_FULL_CONVERSATION_ENVELOPES = 10000;
const CONVERSATION_PAGE_DEFAULT_LIMIT = 1000;
const CONVERSATION_PAGE_MAX_LIMIT = 2000;

function parseConversationPageLimit(raw) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return CONVERSATION_PAGE_DEFAULT_LIMIT;
  return Math.min(CONVERSATION_PAGE_MAX_LIMIT, Math.max(1, n));
}

function encodeConversationCursor({ ts, id }) {
  return Buffer.from(JSON.stringify({ ts, id }), 'utf8').toString('base64url');
}

/** Returns {ts, id} (both strings) or null for anything malformed. */
function decodeConversationCursor(raw) {
  if (typeof raw !== 'string' || !raw || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const obj = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (typeof obj.ts !== 'string' || typeof obj.id !== 'string') return null;
    return { ts: obj.ts, id: obj.id };
  } catch {
    return null;
  }
}

/**
 * One keyset page of the caller-visible rows of `corr`.
 * @param {{countByCorrForOrg: {get: Function}, getByCorrPageForOrg: {all: Function}}} stmts
 * @param {{corr: string, orgId: string|null, after?: {ts: string, id: string}|null, limit: number}} args
 * @returns {{total: number, rows: object[], next_cursor: string|null}}
 */
function readConversationPage(stmts, { corr, orgId, after = null, limit }) {
  if (!orgId || !corr) return { total: 0, rows: [], next_cursor: null };
  const total = stmts.countByCorrForOrg.get(corr, orgId).n;
  if (!total) return { total: 0, rows: [], next_cursor: null };
  const from = after || { ts: '', id: '' };
  // Fetch one extra row to know whether another page exists.
  const fetched = stmts.getByCorrPageForOrg.all(corr, orgId, from.ts, from.ts, from.id, limit + 1);
  const rows = fetched.length > limit ? fetched.slice(0, limit) : fetched;
  const last = rows[rows.length - 1];
  const next_cursor = fetched.length > limit && last ? encodeConversationCursor({ ts: last.ts, id: last.id }) : null;
  return { total, rows, next_cursor };
}

/** null when a full read of `count` envelopes is allowed, else the 413 body. */
function fullConversationTooLarge(count) {
  if (!(count > MAX_FULL_CONVERSATION_ENVELOPES)) return null;
  return { error: 'conversation_too_large', count, max: MAX_FULL_CONVERSATION_ENVELOPES };
}

module.exports = {
  MAX_FULL_CONVERSATION_ENVELOPES,
  CONVERSATION_PAGE_DEFAULT_LIMIT,
  CONVERSATION_PAGE_MAX_LIMIT,
  parseConversationPageLimit,
  encodeConversationCursor,
  decodeConversationCursor,
  readConversationPage,
  fullConversationTooLarge,
};
