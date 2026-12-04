'use strict';
/**
 * TRUST-LAYER AUDITUS-A: trust_audit_runs reads and writes (schema: migrations/aee/083-trust-audit-runs.sql).
 * Every read takes the caller org and filters on it; there is no unscoped read.
 */

const LIST_DEFAULT = 20;
const LIST_MAX = 100;

function parseJson(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function insertRun(db, row) {
  db.prepare(`INSERT INTO trust_audit_runs
    (org_id, run_id, started_at, finished_at, score, counts, results_json, results_sha256, envelope_id, ward_entry_id, evidence_json, triggered_by)
    VALUES (@org_id, @run_id, @started_at, @finished_at, @score, @counts, @results_json, @results_sha256, @envelope_id, @ward_entry_id, @evidence_json, @triggered_by)`).run(row);
}

function toRun(row, { withResults }) {
  const run = {
    run_id: row.run_id,
    org_id: row.org_id,
    started_at: row.started_at,
    finished_at: row.finished_at,
    score: row.score,
    counts: parseJson(row.counts, {}),
    results_sha256: row.results_sha256,
    envelope_id: row.envelope_id,
    ward_entry_id: row.ward_entry_id,
    evidence: parseJson(row.evidence_json, null),
    triggered_by: row.triggered_by,
  };
  if (withResults) run.results = parseJson(row.results_json, []);
  return run;
}

function listRuns(db, orgId, { limit } = {}) {
  const n = Math.min(LIST_MAX, Math.max(1, Number.parseInt(limit, 10) || LIST_DEFAULT));
  return db.prepare('SELECT * FROM trust_audit_runs WHERE org_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?')
    .all(orgId, n).map((r) => toRun(r, { withResults: false }));
}

function getRun(db, orgId, runId) {
  const row = db.prepare('SELECT * FROM trust_audit_runs WHERE org_id = ? AND run_id = ?').get(orgId, String(runId));
  return row ? toRun(row, { withResults: true }) : null;
}

/** The org's newest run (run_id + started_at only), or null. The cooldown in routes.js reads this, so it is durable. */
function latestRunStart(db, orgId) {
  return db.prepare('SELECT run_id, started_at FROM trust_audit_runs WHERE org_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1')
    .get(orgId) || null;
}

module.exports = { insertRun, listRuns, getRun, toRun, latestRunStart, LIST_DEFAULT, LIST_MAX };
