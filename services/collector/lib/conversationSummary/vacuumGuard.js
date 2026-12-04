'use strict';
/**
 * COLLECTOR-RES P3b (VULCAN section 14, binding): VACUUM may renumber envelopes rowids, and the conversation summary
 * backfill depends on rowids (the epoch and the cursor) until every org is ready. Any VACUUM of aee.db goes through
 * vacuumAee(), which REFUSES while any org (or the '*' discovery row) is 'building'. If the backfill table cannot be
 * read the answer is also a refusal (fail closed). test/conversationSummaryVacuumGuard.test.js holds every VACUUM in
 * the collector's code to this path.
 */
const { BACKFILL_TABLE } = require('./sql.js');

class VacuumRefused extends Error {
  constructor(message, orgId = null) { super(message); this.name = 'VacuumRefused'; this.code = 'vacuum_refused'; this.orgId = orgId; }
}

function vacuumBlocker(db) {
  let row;
  try {
    row = db.prepare(`SELECT org_id FROM ${BACKFILL_TABLE} WHERE state = 'building' LIMIT 1`).get();
  } catch (err) {
    return { reason: `the conversation summary backfill state could not be read (${err.message})`, orgId: null };
  }
  return row ? { reason: `the conversation summary backfill is building for ${row.org_id === '*' ? 'org discovery' : `org ${row.org_id}`}`, orgId: row.org_id } : null;
}

function assertAeeVacuumAllowed(db) {
  const b = vacuumBlocker(db);
  if (b) throw new VacuumRefused(`VACUUM of aee.db refused: ${b.reason}; rowids must not be renumbered until every org is ready`, b.orgId);
}

function vacuumAee(db) {
  assertAeeVacuumAllowed(db);
  db.exec('VACUUM');
}

module.exports = { vacuumAee, assertAeeVacuumAllowed, vacuumBlocker, VacuumRefused };
