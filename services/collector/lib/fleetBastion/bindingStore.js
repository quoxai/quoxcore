'use strict';

/**
 * Per-org Bastion binding store (HYPERION-NEXT P13 S1, quoxbastion#50). STORE ONLY: nothing routes traffic from it yet.
 *
 * One row per org on the collector's aee.db handle (same ensure(db) pattern as fleetHw/store.js). EVERY query filters by
 * org_id, and org_id always comes from the verified caller (req.user), never from a body, a query or a tool input.
 *
 *   fleet_bastion_bindings  org_id (PK), credential_id (the org's vault credential of type bastion), base_url and
 *                           tls_fingerprint as checked at bind time (both non-secret), bound_at, bound_by, and the last
 *                           test result (filled by `quox fleet bastion test` through recordTest, P13 S2; null until then).
 *
 * The API token is NEVER stored here: it stays encrypted in the auth vault and is read through the org-verified
 * resolve-by-id path only when a call needs it (S2). Nothing in this table is a secret.
 */

let _db = null;

function ensure(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fleet_bastion_bindings (
      org_id           TEXT PRIMARY KEY,
      credential_id    TEXT NOT NULL,
      base_url         TEXT NOT NULL,
      tls_fingerprint  TEXT,
      bound_at         TEXT NOT NULL,
      bound_by         TEXT NOT NULL,
      last_test_at     TEXT,
      last_test_ok     INTEGER,
      last_test_detail TEXT
    );
  `);
  _db = db;
}

/** P13 S3: false until ensure(db) ran (a process that never opened the store holds no binding). */
function isReady() { return !!_db; }

function db() {
  if (!_db) throw new Error('fleetBastion bindingStore.ensure(db) must be called before use');
  return _db;
}

function needOrg(orgId) {
  if (!orgId || typeof orgId !== 'string') throw new Error('org_id is required');
  return orgId;
}

function shape(row) {
  if (!row) return null;
  const tested = !!row.last_test_at;
  return {
    credential_id: row.credential_id,
    base_url: row.base_url,
    tls_fingerprint: row.tls_fingerprint || null,
    bound_at: row.bound_at,
    bound_by: row.bound_by,
    last_test: {
      tested,
      at: row.last_test_at || null,
      ok: tested && row.last_test_ok !== null ? row.last_test_ok === 1 : null,
      detail: row.last_test_detail || null,
    },
  };
}

/** The org's binding in its shown shape, or null. */
function getBinding(orgId) {
  return shape(db().prepare('SELECT * FROM fleet_bastion_bindings WHERE org_id = ?').get(needOrg(orgId)));
}

/** Bind (or re-bind) the org. A re-bind resets the last test result: it was about the old binding. */
function setBinding(orgId, { credential_id, base_url, tls_fingerprint = null, bound_by, bound_at }) {
  needOrg(orgId);
  if (!credential_id || !base_url || !bound_by || !bound_at) throw new Error('credential_id, base_url, bound_by and bound_at are required');
  db().prepare(`
    INSERT INTO fleet_bastion_bindings (org_id, credential_id, base_url, tls_fingerprint, bound_at, bound_by, last_test_at, last_test_ok, last_test_detail)
    VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
    ON CONFLICT(org_id) DO UPDATE SET credential_id = excluded.credential_id, base_url = excluded.base_url,
      tls_fingerprint = excluded.tls_fingerprint, bound_at = excluded.bound_at, bound_by = excluded.bound_by,
      last_test_at = NULL, last_test_ok = NULL, last_test_detail = NULL
  `).run(orgId, String(credential_id), String(base_url), tls_fingerprint ? String(tls_fingerprint) : null, String(bound_at), String(bound_by));
  return getBinding(orgId);
}

/** Remove the org's binding. Returns the removed binding, or null when nothing was bound. */
function clearBinding(orgId) {
  const before = getBinding(orgId);
  if (!before) return null;
  db().prepare('DELETE FROM fleet_bastion_bindings WHERE org_id = ?').run(orgId);
  return before;
}

/**
 * Record the last `quox fleet bastion test` result (P13 S2). Only on the binding that was tested: a re-bind that landed
 * while the test ran is left alone (its own last test stays unset). detail is plain words ("4 hosts" or the error),
 * never a credential. Returns the binding in its shown shape, or null when nothing matching is bound.
 */
function recordTest(orgId, { credential_id, base_url, ok, at, detail }) {
  needOrg(orgId);
  if (!credential_id || !base_url || !at) throw new Error('credential_id, base_url and at are required');
  db().prepare(`
    UPDATE fleet_bastion_bindings SET last_test_at = ?, last_test_ok = ?, last_test_detail = ?
    WHERE org_id = ? AND credential_id = ? AND base_url = ?
  `).run(String(at), ok ? 1 : 0, detail ? String(detail).slice(0, 500) : null, orgId, String(credential_id), String(base_url));
  return getBinding(orgId);
}

module.exports = { ensure, isReady, getBinding, setBinding, clearBinding, recordTest };
