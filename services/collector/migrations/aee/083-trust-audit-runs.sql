-- 083-trust-audit-runs.sql: collector AEE database (aee.db)
--
-- TRUST-LAYER AUDITUS-A: durable home for `quox trust audit` runs (lib/trustAudit/). One row per run, INSERT-only.
-- org_id comes from the authenticated caller only (never a request body) and is the first column so every read is
-- written org-first. counts and results_json are JSON text; results_sha256 is the digest the run's
-- quox.trust.audit AEE envelope carries, so the WARD witness binds the stored results. ward_entry_id is NULL when
-- the run could not be witnessed (the evidence_json column says why), never a made-up id.
CREATE TABLE IF NOT EXISTS trust_audit_runs (
  org_id         TEXT NOT NULL,
  run_id         TEXT NOT NULL PRIMARY KEY,
  started_at     TEXT NOT NULL,
  finished_at    TEXT NOT NULL,
  score          REAL,
  counts         TEXT NOT NULL,
  results_json   TEXT NOT NULL,
  results_sha256 TEXT NOT NULL,
  envelope_id    TEXT,
  ward_entry_id  TEXT,
  evidence_json  TEXT,
  triggered_by   TEXT
);

CREATE INDEX IF NOT EXISTS idx_trust_audit_runs_org_started ON trust_audit_runs(org_id, started_at DESC);
