'use strict';
/**
 * The evidence reconciler's source-envelope fetch (QUOXTRUST WP4.2 direction 2):
 * turn an envelopes ROW into the envelope the reconciler recomputes the WARD
 * witness hash from. Extracted from server.js so it is unit-testable.
 *
 * QUOXTRUST F10 (2a4803a99) binds org_id into the AEE witness hash. The
 * witness and the envelopes.org_id column get the same resolved org, so
 * org_id is taken ONLY from the SOURCE ROW. Never from the decrypted blob
 * (client-supplied on /aee/sync, absent on synced envelopes) and never from
 * the WARD entry under test: neither may vouch for a rewritten row.
 */

function reconcilerEnvelopeFromRow(row, decrypt) {
  if (!row) return null;
  const env = decrypt(row);
  if (!env) return null;
  // The SOURCE ROW's org_id only: it is the resolved org the witness used. A decrypted blob org_id is
  // client-supplied on /aee/sync and must never shield a rewritten row (QORTEX review of bde7fe19d).
  const orgId = row.org_id != null && row.org_id !== '' ? row.org_id : null;
  return { ...env, org_id: orgId };
}

module.exports = { reconcilerEnvelopeFromRow };
