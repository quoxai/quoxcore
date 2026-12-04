'use strict';

/**
 * AQ-9H LADON: the shared store half of "a person's choice on an approval card applies their settings".
 * Lifted out of briefStore.js (Phase 3 tranche 2c) unchanged, so the brief schedule (ladon_brief_settings_asks)
 * and the daily close / weekly review rhythm (ladon_rhythm_settings_asks, Phase 7) keep one implementation.
 *
 * One table per settings kind, same shape. createAskStore binds the functions to a table, the db handle, the
 * kind's own putSettings (the responder's settings are written exactly as the human PUT writes them) and the
 * kind's error class. Every read and write names the org AND the approval id.
 */

const ASK_STATES = ['pending', 'applied', 'declined', 'rejected', 'expired'];
const APPROVAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const TABLE = /^[a-z_]+$/;

function validApprovalId(id) { return typeof id === 'string' && APPROVAL_ID.test(id); }

/** Idempotent: the asks table and its state index, then the VULCAN T2c FIND 1 columns when an older table lacks them. */
function ensureAskTable(d, table) {
  if (!TABLE.test(table)) throw new Error(`not an asks table name: ${table}`);
  d.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
      org_id TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      registered_by TEXT NOT NULL,
      registered_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      checked_at INTEGER,
      applied_at INTEGER,
      applied_user_id TEXT,
      reason TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (org_id, approval_id)
    );
    CREATE INDEX IF NOT EXISTS ${table}_state ON ${table} (state, checked_at);
  `);
  // VULCAN T2c FIND 1: who registered (a user id, compared with the card's creator) and how ('ask' = the
  // collector filed the card itself with the registrar's bearer; 'approval' = a bare --from-approval id).
  const askCols = new Set(d.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  if (!askCols.has('registrar_user_id')) d.exec(`ALTER TABLE ${table} ADD COLUMN registrar_user_id TEXT`);
  if (!askCols.has('origin')) d.exec(`ALTER TABLE ${table} ADD COLUMN origin TEXT`);
  return d;
}

/**
 * @param {object} o
 * @param {() => object} o.db           the better-sqlite3 handle getter
 * @param {string} o.table              the asks table
 * @param {Function} o.putSettings      the kind's own ({orgId, userId}, patch, now) -> settings
 * @param {Function} o.makeError        (message, field) -> the kind's 400 error
 */
function createAskStore({ db, table, putSettings, makeError }) {
  if (!TABLE.test(table)) throw new Error(`not an asks table name: ${table}`);

  function getAsk({ orgId, approvalId }) {
    return db().prepare(`SELECT * FROM ${table} WHERE org_id = ? AND approval_id = ?`).get(orgId, approvalId) || null;
  }

  /**
   * Register an approval id for watching. Changes no settings. Idempotent: a second registration of
   * the same (org, approval id) keeps the first row as it is. Returns { ask, created }.
   */
  function registerAsk({ orgId, approvalId, registeredBy, registrarUserId, origin }, now = Date.now()) {
    if (!orgId) throw makeError('an org is required');
    if (!validApprovalId(approvalId)) throw makeError('approval_id must be an inbox item id (letters, digits, - or _, at most 40)', 'approval_id');
    const how = origin === 'ask' ? 'ask' : 'approval';
    const registrar = typeof registrarUserId === 'string' && registrarUserId ? registrarUserId.slice(0, 120) : null;
    const r = db().prepare(`INSERT OR IGNORE INTO ${table} (org_id, approval_id, registered_by, registered_at, state, attempts, registrar_user_id, origin)
      VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`).run(orgId, approvalId, String(registeredBy || 'unknown').slice(0, 120), now, registrar, how);
    return { ask: getAsk({ orgId, approvalId }), created: r.changes === 1 };
  }

  /** Pending asks, least recently checked first (never checked first). */
  function listPendingAsks(limit = 200) {
    return db().prepare(`SELECT * FROM ${table} WHERE state = 'pending'
      ORDER BY checked_at IS NOT NULL, checked_at, registered_at LIMIT ?`).all(limit);
  }

  /** Still pending (open card): checked now, error count reset. */
  function touchAsk({ orgId, approvalId }, now) {
    return db().prepare(`UPDATE ${table} SET checked_at = ?, attempts = 0, reason = NULL
      WHERE org_id = ? AND approval_id = ? AND state = 'pending'`).run(now, orgId, approvalId).changes === 1;
  }

  /** A failed check (auth unreachable, non-2xx): attempts++, the error class kept. Stays pending. */
  function recordAskError({ orgId, approvalId }, { now, reason }) {
    db().prepare(`UPDATE ${table} SET checked_at = ?, attempts = attempts + 1, reason = ?
      WHERE org_id = ? AND approval_id = ? AND state = 'pending'`).run(now, String(reason || 'error').slice(0, 80), orgId, approvalId);
    return getAsk({ orgId, approvalId });
  }

  /** Close a pending ask (declined, rejected, expired). Only a pending row moves. */
  function closeAsk({ orgId, approvalId }, { state, reason, now }) {
    if (!ASK_STATES.includes(state) || state === 'pending' || state === 'applied') throw new Error(`closeAsk takes declined, rejected or expired, never ${state}`);
    return db().prepare(`UPDATE ${table} SET state = ?, reason = ?, checked_at = ?
      WHERE org_id = ? AND approval_id = ? AND state = 'pending'`).run(state, reason ? String(reason).slice(0, 80) : null, now, orgId, approvalId).changes === 1;
  }

  /**
   * Apply the responder's choice: their settings (putSettings, which bumps schedule_version exactly as
   * the PUT route does) and the ask marked applied, in one transaction. Only a pending ask applies,
   * so a second check never re-applies. Returns the settings, or null when the ask was not pending.
   */
  function applyAsk({ orgId, approvalId }, { userId, patch, now }) {
    const d = db();
    return d.transaction(() => {
      const cur = getAsk({ orgId, approvalId });
      if (!cur || cur.state !== 'pending') return null;
      const settings = putSettings({ orgId, userId }, patch, now);
      d.prepare(`UPDATE ${table} SET state = 'applied', applied_at = ?, applied_user_id = ?, checked_at = ?, reason = NULL
        WHERE org_id = ? AND approval_id = ? AND state = 'pending'`).run(now, userId, now, orgId, approvalId);
      return settings;
    })();
  }

  return { registerAsk, getAsk, listPendingAsks, touchAsk, recordAskError, closeAsk, applyAsk };
}

module.exports = { createAskStore, ensureAskTable, validApprovalId, ASK_STATES };
