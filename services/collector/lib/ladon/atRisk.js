'use strict';

/**
 * AQ-9H LADON Phase 7 gap (found 2026-11-17): the deterministic at-risk sweep over commitments.db.
 *
 * transitions.js has always allowed open -> at_risk for a SERVICE actor only ("the at-risk loop"),
 * but nothing ran that loop, so no commitment was ever at_risk: the weekly review's "slipped" count
 * (quox.commitments.at_risk + escalated) stayed 0 and the brief's at-risk lines never fired.
 *
 * One pass (runAtRiskTick):
 *   - the org gate (LADON_AT_RISK_SWEEP_ENABLED, a registered org setting, read fresh) is decided
 *     ONCE per pass for the orgs that have candidate rows, then applied in SQL, so rows of an org
 *     with the sweep off never fill the bounded batch (the P6 starvation fix, 4c58ea71b);
 *   - one bounded query picks OPEN i_owe rows (the person's own promise) with a due date at or
 *     before now + the person's at-risk window (ladon_brief_settings.at_risk_window_hours in
 *     lucid-world.db; the documented default, 48 h, for anyone without settings). Past due and
 *     still open is inside the window by construction: that is what "slipped" means. proposed,
 *     at_risk, done, dropped and escalated rows, owed_to_me and agent_promise rows, and rows with
 *     no due date are never selected. Ids and due dates only: the quote, `what` and the
 *     counterparty label are never read;
 *   - each row goes through transitions.applyTransition as { kind: 'service' } with the row's own
 *     principal, via 'at_risk_loop', so the store writes the history row and the normal
 *     quox.commitments.at_risk witness (ids only);
 *   - the transition is a compare-and-set on the current status, so a row moves at most once and
 *     two collectors racing on it cannot both move or witness it (the loser sees a conflict and
 *     skips it);
 *   - failure accounting: a settings read that throws, or a transition that throws or is refused
 *     for any reason other than a conflict, counts as a FAILURE (never as empty); a row that fails
 *     MAX_ATTEMPTS times (a repeated conflict included,
 *     counted as skipped) is retired durably (ladon_at_risk_failures.retired_at) and never selected
 *     again.
 */

const SETTING_KEY = 'LADON_AT_RISK_SWEEP_ENABLED';
const SWEEP_LIMIT = 500;
const MAX_ATTEMPTS = 3;
const HOUR_MS = 3_600_000;
// briefStore.validateSettings caps the window at 14 days; nothing further out can be at risk.
const MAX_WINDOW_HOURS = 24 * 14;

const _ensured = new WeakSet();
function ensureAtRiskTables(d) {
  if (_ensured.has(d)) return d;
  d.exec(`
    CREATE TABLE IF NOT EXISTS ladon_at_risk_failures (
      commitment_id TEXT PRIMARY KEY,
      org_id        TEXT NOT NULL,
      attempts      INTEGER NOT NULL DEFAULT 0,
      last_error    TEXT,
      updated_at    INTEGER NOT NULL,
      retired_at    INTEGER
    );
    CREATE TEMP TABLE IF NOT EXISTS ladon_at_risk_orgs (org_id TEXT PRIMARY KEY);
    CREATE TEMP TABLE IF NOT EXISTS ladon_at_risk_windows (
      org_id TEXT NOT NULL, principal_user_id TEXT NOT NULL, cutoff TEXT NOT NULL,
      PRIMARY KEY (org_id, principal_user_id)
    );
  `);
  _ensured.add(d);
  return d;
}

const CANDIDATE = `c.status = 'open' AND c.direction = 'i_owe' AND c.due_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM ladon_at_risk_failures f WHERE f.commitment_id = c.commitment_id AND f.retired_at IS NOT NULL)`;

function recordFailure(d, row, errorClass, now, tally) {
  d.prepare(`INSERT INTO ladon_at_risk_failures (commitment_id, org_id, attempts, last_error, updated_at)
    VALUES (?, ?, 1, ?, ?)
    ON CONFLICT (commitment_id) DO UPDATE SET attempts = attempts + 1, last_error = excluded.last_error, updated_at = excluded.updated_at`)
    .run(row.commitment_id, row.org_id, String(errorClass).slice(0, 120), now);
  const r = d.prepare(`UPDATE ladon_at_risk_failures SET retired_at = ? WHERE commitment_id = ? AND attempts >= ? AND retired_at IS NULL`)
    .run(now, row.commitment_id, MAX_ATTEMPTS);
  if (r.changes === 1) tally.retired += 1;
}

/**
 * One sweep pass. Returns { marked, skipped, failed, retired, orgs }.
 * @param {object} [o]
 * @param {() => number} [o.now]
 * @param {(orgId, key) => {on:boolean}} [o.getSetting]  default configResolver.getSetting
 * @param {Function} [o.transition]   default transitions.applyTransition (tests inject)
 * @param {(orgIds) => Array} [o.listWindows]  default briefStore.listAtRiskWindows
 * @param {number} [o.limit]
 */
function runAtRiskTick({ now = () => Date.now(), getSetting, transition, listWindows, limit = SWEEP_LIMIT } = {}) {
  const store = require('../commitments/store.js');
  const read = typeof getSetting === 'function' ? getSetting : (org, key) => require('../configResolver.js').getSetting(org, key);
  const apply = typeof transition === 'function' ? transition : require('../commitments/transitions.js').applyTransition;
  const windows = typeof listWindows === 'function' ? listWindows : (orgIds) => require('./briefStore.js').listAtRiskWindows(orgIds);
  const defaultHours = require('./briefStore.js').DEFAULTS.at_risk_window_hours;
  const n = Math.min(Math.max(Number.parseInt(limit, 10) || SWEEP_LIMIT, 1), SWEEP_LIMIT);

  const t = now();
  const tally = { marked: 0, skipped: 0, failed: 0, retired: 0, orgs: 0 };
  const d = ensureAtRiskTables(store._db());

  // Strikes belong to one stretch of being open: once a row has left open (marked, closed, or gone),
  // its strike row is cleared, so a promise reopened later starts clean (VULCAN nit on 02ca6cb4e).
  d.prepare(`DELETE FROM ladon_at_risk_failures WHERE commitment_id NOT IN
    (SELECT c.commitment_id FROM commitments c WHERE c.status = 'open')`).run();

  // Orgs with a candidate row that could be inside any window, then the gate, once per org.
  const maxCutoff = new Date(t + MAX_WINDOW_HOURS * HOUR_MS).toISOString();
  const withWork = d.prepare(`SELECT DISTINCT c.org_id FROM commitments c WHERE ${CANDIDATE} AND c.due_at <= ?`).all(maxCutoff).map((r) => r.org_id);
  tally.orgs = withWork.length;
  const orgIds = [];
  for (const orgId of withWork) {
    try {
      const v = read(orgId, SETTING_KEY);
      if (v && v.on === true) orgIds.push(orgId);
    } catch (err) {
      tally.failed += 1;
      console.warn(`[ladon at-risk] sweep gate failed for an org (counted as a failure): ${err && err.message}`);
    }
  }
  if (!orgIds.length) return tally;

  // The enabled orgs and the per-person windows that differ from the default go into two
  // connection-local TEMP tables, one row per statement, so no number of orgs or people can hit
  // SQLite's bound-variable limit (VULCAN follow-up on 1b1498247). The pick is still ONE query.
  const custom = windows(orgIds) || [];
  const insOrg = d.prepare('INSERT OR IGNORE INTO temp.ladon_at_risk_orgs (org_id) VALUES (?)');
  const insWin = d.prepare('INSERT OR REPLACE INTO temp.ladon_at_risk_windows (org_id, principal_user_id, cutoff) VALUES (?, ?, ?)');
  d.transaction(() => {
    d.prepare('DELETE FROM temp.ladon_at_risk_orgs').run();
    d.prepare('DELETE FROM temp.ladon_at_risk_windows').run();
    for (const orgId of orgIds) insOrg.run(orgId);
    for (const w of custom) insWin.run(w.org_id, w.user_id, new Date(t + Number(w.at_risk_window_hours) * HOUR_MS).toISOString());
  })();
  const defaultCutoff = new Date(t + defaultHours * HOUR_MS).toISOString();
  const rows = d.prepare(`SELECT c.commitment_id, c.org_id, c.principal_user_id, c.due_at FROM commitments c
    JOIN temp.ladon_at_risk_orgs o ON o.org_id = c.org_id
    LEFT JOIN temp.ladon_at_risk_windows w ON w.org_id = c.org_id AND w.principal_user_id = c.principal_user_id
    WHERE ${CANDIDATE} AND c.due_at <= COALESCE(w.cutoff, ?)
    ORDER BY c.due_at LIMIT ${n}`).all(defaultCutoff);

  for (const row of rows) {
    let r;
    try {
      r = apply({
        orgId: row.org_id, principalUserId: row.principal_user_id, commitmentId: row.commitment_id,
        to: 'at_risk', actor: { id: 'ladon.at_risk_loop', kind: 'service' }, via: 'at_risk_loop',
      });
    } catch (err) {
      tally.failed += 1;
      console.warn(`[ladon at-risk] transition failed (${row.commitment_id}): ${err && err.message}`);
      recordFailure(d, row, (err && err.code) || 'exception', t, tally);
      continue;
    }
    if (r && r.ok) {
      tally.marked += 1;
      d.prepare('DELETE FROM ladon_at_risk_failures WHERE commitment_id = ?').run(row.commitment_id);
    } else if (r && r.error === 'conflict') {
      // Usually the row moved underneath (a person closed it, or another collector got there first) and
      // is never selected again. A row that keeps conflicting while still open would sit at the head of
      // the batch forever, so a conflict also takes a strike: skipped, not a failure, but retired at 3.
      tally.skipped += 1;
      recordFailure(d, row, 'conflict', t, tally);
    } else {
      tally.failed += 1;
      console.warn(`[ladon at-risk] transition refused (${row.commitment_id}): ${r && r.error}`);
      recordFailure(d, row, (r && r.error) || 'unknown', t, tally);
    }
  }
  return tally;
}

module.exports = { SETTING_KEY, SWEEP_LIMIT, MAX_ATTEMPTS, runAtRiskTick, ensureAtRiskTables };
