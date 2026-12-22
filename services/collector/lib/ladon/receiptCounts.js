'use strict';

const { envelopePayloadFromRow } = require('../../utils/fieldEncryption.js');

/**
 * AQ-9H LADON Phase 7 slice 1 (Rhythm): count AEE receipts for ONE person, ONE intent, ONE half-open window
 * [from, to), in ONE org. Every number in a Ladon review is a countReceipts result, and the result carries the
 * query that made it ({intent, from, to}), so a reader can recount it and get the same number.
 *
 * One statement per intent, through idx_envelopes_org_intent_ts (org_id, intent, ts): the index bounds the range
 * and the person filter runs on that range only. The inner LIMIT caps the work at CAP + 1 rows; a count past
 * CAP is reported as CAP with capped: true, never as an unbounded scan.
 */

// The audit writer stores payloads ENCRYPTED at rest (encryptEnvelopeFields: 'enc:v1:...'), so the person cannot be
// matched in SQL (json_extract on ciphertext throws). The index bounds the org + intent + window range, the rows are
// decrypted here, and the scan stops at CAP rows: past it the count is incomplete and capped says so (VULCAN review of
// 97d90ef4f). CAP bounds the synchronous decrypt work per intent. New rows store the body once, in raw (AEE retention
// plan step 1: payload ''), so the scan reads raw too and envelopePayloadFromRow handles both row shapes.
const CAP = 2000;

const SCAN_SQL = `SELECT id, payload, raw FROM envelopes INDEXED BY idx_envelopes_org_intent_ts
  WHERE org_id = ? AND intent = ? AND ts >= ? AND ts < ?
  LIMIT ?`;

function isoOf(v) {
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/**
 * @param {import('better-sqlite3').Database} db the aee.db handle
 * @param {{orgId: string, principalUserId: string, intent: string, fromIso: string, toIso: string}} q
 * @returns {{intent: string, from: string, to: string, count: number, capped: boolean, unreadable: number, unattributed: number}}
 */
function countReceipts(db, { orgId, principalUserId, intent, fromIso, toIso } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new Error('countReceipts needs the aee db');
  if (typeof orgId !== 'string' || !orgId) throw new Error('countReceipts needs an org');
  if (typeof principalUserId !== 'string' || !principalUserId) throw new Error('countReceipts needs a person');
  if (typeof intent !== 'string' || !intent) throw new Error('countReceipts needs an intent');
  const from = isoOf(fromIso);
  const to = isoOf(toIso);
  if (!from || !to || from >= to) throw new Error('countReceipts needs a window with from before to');
  const rows = db.prepare(SCAN_SQL).all(orgId, intent, from, to, CAP + 1);
  const capped = rows.length > CAP;
  let count = 0;
  let unreadable = 0;
  let unattributed = 0; // receipts that name no person (hand-offs before Phase 7): the count may be low, never matched
  for (const row of capped ? rows.slice(0, CAP) : rows) {
    let payload = null;
    try { payload = envelopePayloadFromRow(row); } catch { payload = null; }
    if (!payload || typeof payload !== 'object') { unreadable += 1; continue; }
    if (payload.principal_user_id == null || payload.principal_user_id === '') unattributed += 1;
    else if (payload.principal_user_id === principalUserId) count += 1;
  }
  return { intent, from, to, count, capped, unreadable, unattributed };
}

module.exports = { countReceipts, SCAN_SQL, CAP };
