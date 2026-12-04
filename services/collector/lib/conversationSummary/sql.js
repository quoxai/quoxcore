'use strict';
/**
 * COLLECTOR-RES Phase 3: the single source of the conversation summary classification SQL.
 *
 * Design: quoxon-work/collector-res/phase3-read-model.md section 2. Every expression here is built from the
 * SAME LIKE predicates as the prepared statements in server.js, so SQLite's own LIKE semantics apply (ASCII
 * case-insensitive, `_` matches any one character, the Rooms rule escapes its underscore with ESCAPE '\').
 * test/conversationSummaryFamily.test.js holds these equal to the server.js statements by behaviour.
 *
 * Changing a family later means a new migration that resets every org's backfill (generation + 1), never an
 * edit to migration 084 (sha-locked by lib/runMigrations.js).
 *
 * `col` is interpolated as SQL text. Callers pass a fixed column expression (for example 'corr' or 'e.corr'),
 * never request input.
 */

const SUMMARY_TABLE = 'conversation_summary';
const INTENT_COUNTS_TABLE = 'conversation_intent_counts';
const BACKFILL_TABLE = 'conversation_summary_backfill';
const DIRTY_TABLE = 'conversation_summary_dirty';
const DELTA_TABLE = 'conversation_summary_delta';

// Precedence from server.js getConversations<Family>: chats > objectives > workflows > governance > tools >
// rooms > system (catch-all).
const FAMILIES = ['chats', 'objectives', 'workflows', 'governance', 'tools', 'rooms', 'system'];

function assertCol(col) {
  if (typeof col !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(col)) {
    throw new Error(`conversationSummary/sql: invalid column expression ${JSON.stringify(col)}`);
  }
  return col;
}

function FAMILY_CASE(col) {
  const c = assertCol(col);
  return `CASE WHEN ${c} LIKE 'CONV_%' THEN 'chats'
     WHEN ${c} LIKE 'OBJ_%' THEN 'objectives'
     WHEN ${c} LIKE 'WORKFLOW%' OR ${c} LIKE 'WF%' THEN 'workflows'
     WHEN ${c} LIKE 'AOCL_%' OR ${c} LIKE 'ANOM_%' THEN 'governance'
     WHEN ${c} LIKE 'TOOL_%' THEN 'tools'
     WHEN ${c} LIKE '!%' OR ${c} LIKE 'matrix\\_%' ESCAPE '\\' THEN 'rooms'
     ELSE 'system' END`;
}

// Dashboard and stats exclusion (dashboardConvOrgScoped, dashboardRecentOrgScoped).
const DASH_EXCLUDED_PATTERNS = ['FLEET_%', 'AUDIT_%'];

// The NOT LIKE list of aeeStatements.getConversations in server.js, in source order, verbatim.
const LEGACY_HIDDEN_PATTERNS = [
  'FLEET_%',
  'AUDIT_%',
  'MEM_%',
  'ERR_%',
  'ACTION_%',
  'mcp-%',
  'term-%',
  'TOOL_%',
  'STREAM_%',
  'OPS_%',
  'AOCL_%',
];

function anyLike(col, patterns) {
  const c = assertCol(col);
  return `(${patterns.map((p) => `${c} LIKE '${p}'`).join(' OR ')})`;
}

function DASH_EXCLUDED(col) {
  return anyLike(col, DASH_EXCLUDED_PATTERNS);
}

function LEGACY_HIDDEN(col) {
  return anyLike(col, LEGACY_HIDDEN_PATTERNS);
}

// COLLECTOR-RES P3 corr-sample parity: what ONE summary row claims, recomputed from the org's envelopes for one corr.
// A ready org's summary counts every strict-org row of the corr (rows at or below the epoch through the backfill,
// rows above it through the drain, and once ready every delta counts), so with no delta pending and no dirty row for
// the corr these equal the stored count, first_ts, last_ts, error_count and last_error_ts (backfill.js aggregate()
// and drain.js applyPlus: type 'error' only). A seek on idx_envelopes_org_corr_ts, never an org scan.
// bind (orgId, corr). The test fixture's oracle (test/helpers/convSummaryFixture.cjs) uses these same statements.
const CORR_RECOMPUTE_SQL = `SELECT COUNT(*) AS count, MIN(ts) AS first_ts, MAX(ts) AS last_ts,
    COALESCE(SUM(CASE WHEN type = 'error' THEN 1 ELSE 0 END), 0) AS error_count,
    MAX(CASE WHEN type = 'error' THEN ts END) AS last_error_ts
  FROM envelopes INDEXED BY idx_envelopes_org_corr_ts WHERE org_id = ? AND corr = ?`;

// The strict-org (intent, type, n) rows of one corr: what conversation_intent_counts claims. bind (orgId, corr).
const CORR_INTENTS_SQL = `SELECT intent, type, COUNT(*) AS n FROM envelopes INDEXED BY idx_envelopes_org_corr_ts
  WHERE org_id = ? AND corr = ? GROUP BY intent, type ORDER BY intent, type`;

module.exports = {
  CORR_RECOMPUTE_SQL,
  CORR_INTENTS_SQL,
  SUMMARY_TABLE,
  INTENT_COUNTS_TABLE,
  BACKFILL_TABLE,
  DIRTY_TABLE,
  DELTA_TABLE,
  FAMILIES,
  DASH_EXCLUDED_PATTERNS,
  LEGACY_HIDDEN_PATTERNS,
  FAMILY_CASE,
  DASH_EXCLUDED,
  LEGACY_HIDDEN,
};
