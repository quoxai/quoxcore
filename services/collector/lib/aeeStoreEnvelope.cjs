'use strict';
/**
 * Insert-and-check for POST /aee/store: only witness what was actually stored.
 *
 * The envelopes insert is INSERT OR IGNORE (EVD-1b, append-only). OR IGNORE also swallows a NOT NULL
 * violation, so an envelope with a null `corr` (every CLI emitCliEvent envelope before the corr fix) and a
 * duplicate id both reported `changes: 0` and stored nothing, yet the handler still WARD-witnessed them and
 * answered {stored:true}. WARD then held witnesses for rows that do not exist.
 *
 * Rules here:
 *  - an empty corr defaults to the envelope's own id (a standalone event is its own conversation), so older
 *    CLIs' null-corr envelopes are stored;
 *  - the insert's `.changes` decides: 0 means not stored, not witnessed, and ONE generic non-2xx answer (422,
 *    "the envelope as sent was not stored") for a duplicate id and every other dropped row alike. The id is
 *    never looked up: envelopes are keyed on id alone, so telling a duplicate apart (the old 409 duplicate_id)
 *    was a cross-org existence oracle for a known ULID (FND_01M7B1BZY51QQX8VCYY12QEF5M).
 */

/** Fill an empty corr with the envelope's own id. Mutates and returns the envelope. */
function withDefaultCorr(envelope) {
  if (envelope && !envelope.corr && envelope.id) envelope.corr = envelope.id;
  return envelope;
}

/** Run the prepared INSERT OR IGNORE; true iff a row was written. */
function insertEnvelopeRow(insertStmt, envelope, { payload, raw, orgId }) {
  const info = insertStmt.run(
    envelope.id,
    envelope.v,
    envelope.ts,
    envelope.type,
    envelope.from,
    envelope.to,
    envelope.intent,
    envelope.corr,
    envelope.reply_to || null,
    payload,
    raw,
    envelope.priority || 'normal', // EVD-1c
    orgId
  );
  return !!(info && info.changes > 0);
}

/**
 * Default corr, encrypt, insert, and witness ONLY if the row was written.
 * @returns {{stored:true} | {stored:false, reason:'not_stored', status:422}}
 */
function storeAndWitnessEnvelope({ insertStmt, envelope, orgId, encrypt, witness }) {
  withDefaultCorr(envelope);
  const { payload, raw } = encrypt(envelope);
  if (insertEnvelopeRow(insertStmt, envelope, { payload, raw, orgId })) {
    witness(envelope, orgId);
    return { stored: true };
  }
  return { stored: false, reason: 'not_stored', status: 422 };
}

/**
 * GAP-CLOSE (2026-12-13): name the missing field(s) instead of a bare 'Invalid envelope format' or a silent 422.
 * Every NOT NULL column the caller must fill. corr is not listed: it defaults to the id (withDefaultCorr).
 * The handler checks AEE_STORE_HEAD_FIELDS before `from` derivation (unchanged early refusal) and the full set
 * after it, so a `from` the server derives for the caller is never reported missing.
 */
const AEE_STORE_HEAD_FIELDS = Object.freeze(['id', 'v', 'type']);
const AEE_STORE_REQUIRED_FIELDS = Object.freeze(['id', 'v', 'ts', 'type', 'from', 'to', 'intent']);

/** null when every field is present, else the 400 body naming the missing ones. */
function envelopeFormatError(envelope, fields = AEE_STORE_REQUIRED_FIELDS) {
  const e = envelope && typeof envelope === 'object' ? envelope : {};
  const missing = fields.filter((f) => !e[f]);
  if (missing.length === 0) return null;
  return {
    error: 'Invalid envelope format',
    missing,
    message: `Envelope is missing required field(s): ${missing.join(', ')}`,
  };
}

module.exports = {
  withDefaultCorr,
  insertEnvelopeRow,
  storeAndWitnessEnvelope,
  AEE_STORE_HEAD_FIELDS,
  AEE_STORE_REQUIRED_FIELDS,
  envelopeFormatError,
};
