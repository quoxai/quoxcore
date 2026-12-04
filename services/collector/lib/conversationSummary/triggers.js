'use strict';
/**
 * COLLECTOR-RES P3d: the conversation summary delta triggers, one source, and the governed break-glass that drops and
 * recreates them (design section 10; VULCAN section 14.3: a governed operator verb, never a manual sqlite3 command).
 *
 * TRIGGER_SQL is the exact text of the three CREATE TRIGGER statements in migrations/aee/084-conversation-summary.sql
 * (sha-locked, never edited). test/conversationSummaryTriggersSql.test.js holds the two equal byte for byte, so the
 * triggers `on` recreates are the triggers the migration created.
 *
 * setTriggers(db, 'off')  one transaction: DROP the three triggers; every backfill row (every org and '*') becomes
 *                         'stale'. Envelope writes keep working (the triggers only appended deltas); reads fall back to
 *                         the old path at once (isReady is false for every org); the backfill does nothing while the
 *                         triggers are not all present (backfill.js triggersOn).
 * setTriggers(db, 'on')   one transaction: CREATE the three triggers (IF NOT EXISTS, so a partial set is completed);
 *                         clear the summary, intent counts, dirty and delta rows; reset EVERY backfill row to building
 *                         with epoch MAX(rowid), no cursor, rows_done 0 and generation + 1 (section 10 level 2: changes
 *                         made in the gap were not tracked, so every org is counted again from the table).
 * Both answer { from, to, changed }; asking for the state already in place changes nothing.
 */
const sqlm = require('./sql.js');

const T = { S: sqlm.SUMMARY_TABLE, I: sqlm.INTENT_COUNTS_TABLE, B: sqlm.BACKFILL_TABLE, D: sqlm.DIRTY_TABLE, Q: sqlm.DELTA_TABLE };

const TRIGGER_NAMES = ['trg_conv_summary_envelopes_ai', 'trg_conv_summary_envelopes_ad', 'trg_conv_summary_envelopes_au'];

// Verbatim from migration 084, in file order (insert, delete, update).
const TRIGGER_SQL = [
  `CREATE TRIGGER IF NOT EXISTS trg_conv_summary_envelopes_ai AFTER INSERT ON envelopes
BEGIN
  UPDATE conversation_summary_backfill SET epoch_rowid = NEW.rowid - 1 WHERE epoch_rowid >= NEW.rowid;
  INSERT INTO conversation_summary_delta (org_id, corr, ts, type, intent, id, rid, sign)
    SELECT NEW.org_id, NEW.corr, NEW.ts, NEW.type, NEW.intent, NEW.id, NEW.rowid, 1
    WHERE NEW.org_id IS NOT NULL AND NEW.org_id <> '';
END;`,
  `CREATE TRIGGER IF NOT EXISTS trg_conv_summary_envelopes_ad AFTER DELETE ON envelopes
WHEN OLD.org_id IS NOT NULL AND OLD.org_id <> ''
BEGIN
  INSERT INTO conversation_summary_delta (org_id, corr, ts, type, intent, id, rid, sign)
    VALUES (OLD.org_id, OLD.corr, OLD.ts, OLD.type, OLD.intent, OLD.id, OLD.rowid, -1);
END;`,
  `CREATE TRIGGER IF NOT EXISTS trg_conv_summary_envelopes_au AFTER UPDATE OF org_id, corr, ts, type, intent ON envelopes
BEGIN
  INSERT INTO conversation_summary_delta (org_id, corr, ts, type, intent, id, rid, sign)
    SELECT OLD.org_id, OLD.corr, OLD.ts, OLD.type, OLD.intent, OLD.id, OLD.rowid, -1
    WHERE OLD.org_id IS NOT NULL AND OLD.org_id <> '';
  INSERT INTO conversation_summary_delta (org_id, corr, ts, type, intent, id, rid, sign)
    SELECT NEW.org_id, NEW.corr, NEW.ts, NEW.type, NEW.intent, NEW.id, NEW.rowid, 1
    WHERE NEW.org_id IS NOT NULL AND NEW.org_id <> '';
END;`,
];

const TRIGGER_STATES = ['off', 'on'];

function presentTriggers(db) {
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'envelopes'
    AND name IN (${TRIGGER_NAMES.map(() => '?').join(', ')})`).all(...TRIGGER_NAMES);
  return rows.map((r) => r.name);
}

// 'on' (all three present), 'off' (none), 'partial' (some).
function triggerState(db) {
  const n = presentTriggers(db).length;
  if (n === TRIGGER_NAMES.length) return 'on';
  return n === 0 ? 'off' : 'partial';
}

function setTriggers(db, state) {
  if (!TRIGGER_STATES.includes(state)) throw new Error(`delta triggers state must be off or on, not ${JSON.stringify(state)}`);
  return db.transaction(() => {
    const from = triggerState(db);
    if (from === state) return { from, to: state, changed: false };
    if (state === 'off') {
      for (const n of TRIGGER_NAMES) db.exec(`DROP TRIGGER IF EXISTS ${n}`);
      db.prepare(`UPDATE ${T.B} SET state = 'stale', last_error = 'delta triggers off', updated_at = datetime('now')`).run();
    } else {
      for (const sql of TRIGGER_SQL) db.exec(sql);
      for (const t of [T.S, T.I, T.D, T.Q]) db.prepare(`DELETE FROM ${t}`).run();
      db.prepare(`INSERT OR IGNORE INTO ${T.B} (org_id, state, epoch_rowid, started_at) VALUES ('*', 'building', 0, datetime('now'))`).run();
      db.prepare(`UPDATE ${T.B} SET state = 'building', epoch_rowid = (SELECT COALESCE(MAX(rowid), 0) FROM envelopes),
        cur_corr = NULL, cur_ts = NULL, cur_rowid = NULL, rows_done = 0, generation = generation + 1,
        started_at = datetime('now'), updated_at = datetime('now'), ready_at = NULL, last_error = NULL`).run();
    }
    return { from, to: state, changed: true };
  })();
}

module.exports = { TRIGGER_NAMES, TRIGGER_SQL, TRIGGER_STATES, triggerState, presentTriggers, setTriggers };
