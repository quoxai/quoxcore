/* 084-conversation-summary.sql: collector AEE database (aee.db)

   COLLECTOR-RES Phase 3 slice 1: storage for the conversation summary read model, plus the delta outbox
   that feeds it. Design: quoxon-work/collector-res/phase3-read-model.md sections 1, 2 and 14.

   VULCAN 2026-11-24 (section 14, binding): evidence durability outranks dashboard freshness, so the
   triggers below do NOT aggregate. Any error raised inside an AFTER INSERT trigger would refuse the
   evidence write. Each trigger only runs the epoch guard and appends one row to
   conversation_summary_delta, a table with no NOT NULL, CHECK, UNIQUE or foreign key that a value could
   violate. All aggregation (summary rows, intent counts, first and last recompute, error repair) belongs
   to the conv-summary-drain job, which folds deltas in rowid order.

   Only rows with a real org (org_id IS NOT NULL AND org_id <> '') produce deltas, the same scope as
   org_id = ? in every getConversations family statement. The epoch guard runs for every inserted row.

   Append-only: never edit this file (runMigrations sha-locks it). A change to families or triggers is a
   new migration that recreates the triggers and resets every org's backfill (generation + 1). */

CREATE TABLE IF NOT EXISTS conversation_summary (
  org_id        TEXT NOT NULL,
  corr          TEXT NOT NULL,
  family        TEXT NOT NULL,
  dash_excluded INTEGER NOT NULL,
  legacy_hidden INTEGER NOT NULL,
  first_ts      TEXT NOT NULL,
  last_ts       TEXT NOT NULL,
  count         INTEGER NOT NULL,
  first_id      TEXT,
  error_count   INTEGER NOT NULL DEFAULT 0,
  last_error_ts TEXT,
  PRIMARY KEY (org_id, corr)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cs_org_family_last ON conversation_summary(org_id, family, last_ts DESC);
CREATE INDEX IF NOT EXISTS idx_cs_org_chats_multi ON conversation_summary(org_id, last_ts DESC)
  WHERE family = 'chats' AND count > 1;

/* Replaces groupedByCorr: exactly the (intent, type, n) rows computeBreakdownFromGrouped and
   computeSeverityFromGrouped already take. */
CREATE TABLE IF NOT EXISTS conversation_intent_counts (
  org_id TEXT NOT NULL,
  corr   TEXT NOT NULL,
  intent TEXT NOT NULL,
  type   TEXT NOT NULL,
  n      INTEGER NOT NULL,
  PRIMARY KEY (org_id, corr, intent, type)
) WITHOUT ROWID;

/* Per-org backfill state. The '*' row is the default for orgs not yet discovered. Rows with
   rowid > epoch_rowid reach the summary through deltas; the backfill job covers the rest. */
CREATE TABLE IF NOT EXISTS conversation_summary_backfill (
  org_id        TEXT PRIMARY KEY,
  state         TEXT NOT NULL,
  epoch_rowid   INTEGER NOT NULL,
  cur_corr      TEXT,
  cur_ts        TEXT,
  cur_rowid     INTEGER,
  rows_done     INTEGER NOT NULL DEFAULT 0,
  rows_estimate INTEGER,
  generation    INTEGER NOT NULL DEFAULT 1,
  started_at    TEXT,
  updated_at    TEXT,
  ready_at      TEXT,
  last_error    TEXT
);
CREATE INDEX IF NOT EXISTS idx_csb_epoch ON conversation_summary_backfill(epoch_rowid);
INSERT OR IGNORE INTO conversation_summary_backfill (org_id, state, epoch_rowid, started_at)
  VALUES ('*', 'building', (SELECT COALESCE(MAX(rowid), 0) FROM envelopes), datetime('now'));

/* Rare repairs (last_error_ts after an error row is deleted). */
CREATE TABLE IF NOT EXISTS conversation_summary_dirty (
  org_id TEXT NOT NULL,
  corr   TEXT NOT NULL,
  reason TEXT,
  at     TEXT,
  PRIMARY KEY (org_id, corr)
) WITHOUT ROWID;

/* Delta outbox. seq aliases the rowid; AUTOINCREMENT keeps arrival order strictly increasing and never
   reuses a value after the drain deletes folded rows. rid is the envelope rowid the change applies to:
   the drain needs it to apply the counted rule (rid > epoch, org ready, or key at or before the backfill
   cursor) to a removal. No column carries a constraint a value could violate. */
CREATE TABLE IF NOT EXISTS conversation_summary_delta (
  seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT,
  corr   TEXT,
  ts     TEXT,
  type   TEXT,
  intent TEXT,
  id     TEXT,
  rid    INTEGER,
  sign   INTEGER
);

CREATE TRIGGER IF NOT EXISTS trg_conv_summary_envelopes_ai AFTER INSERT ON envelopes
BEGIN
  UPDATE conversation_summary_backfill SET epoch_rowid = NEW.rowid - 1 WHERE epoch_rowid >= NEW.rowid;
  INSERT INTO conversation_summary_delta (org_id, corr, ts, type, intent, id, rid, sign)
    SELECT NEW.org_id, NEW.corr, NEW.ts, NEW.type, NEW.intent, NEW.id, NEW.rowid, 1
    WHERE NEW.org_id IS NOT NULL AND NEW.org_id <> '';
END;

CREATE TRIGGER IF NOT EXISTS trg_conv_summary_envelopes_ad AFTER DELETE ON envelopes
WHEN OLD.org_id IS NOT NULL AND OLD.org_id <> ''
BEGIN
  INSERT INTO conversation_summary_delta (org_id, corr, ts, type, intent, id, rid, sign)
    VALUES (OLD.org_id, OLD.corr, OLD.ts, OLD.type, OLD.intent, OLD.id, OLD.rowid, -1);
END;

CREATE TRIGGER IF NOT EXISTS trg_conv_summary_envelopes_au AFTER UPDATE OF org_id, corr, ts, type, intent ON envelopes
BEGIN
  INSERT INTO conversation_summary_delta (org_id, corr, ts, type, intent, id, rid, sign)
    SELECT OLD.org_id, OLD.corr, OLD.ts, OLD.type, OLD.intent, OLD.id, OLD.rowid, -1
    WHERE OLD.org_id IS NOT NULL AND OLD.org_id <> '';
  INSERT INTO conversation_summary_delta (org_id, corr, ts, type, intent, id, rid, sign)
    SELECT NEW.org_id, NEW.corr, NEW.ts, NEW.type, NEW.intent, NEW.id, NEW.rowid, 1
    WHERE NEW.org_id IS NOT NULL AND NEW.org_id <> '';
END;
