-- 009-finding-fix-links.sql -- SITREP-FINDINGS: link a finding to its issue and fix.
-- A finding filed by report-finding carried no link to the issue or commit that fixed it,
-- so nothing could tell a fixed finding from an open one and LUCID kept alarming on fixed
-- issues (owner's sitrep, 2026-10-19). These columns hold the last reconciled evidence;
-- security_finding_reconciliations is the append-only audit trail of every reconcile.
--   issue_ref         owner/repo#N the finding is tracked by (distinct from gripe_url,
--                     which is only set when Quox itself filed the issue)
--   fix_commit        full sha of the fix commit
--   fix_state         'landed' (on main) | 'deployed' (in the running build), NULL = no fix known
--   fix_checked_at    when that evidence was last checked
--   last_verified_at  when verify-finding last ran on it
-- See lib/securityFindings.js reconcileFinding.

ALTER TABLE security_findings ADD COLUMN issue_ref TEXT;
ALTER TABLE security_findings ADD COLUMN fix_commit TEXT;
ALTER TABLE security_findings ADD COLUMN fix_state TEXT;
ALTER TABLE security_findings ADD COLUMN fix_checked_at TEXT;
ALTER TABLE security_findings ADD COLUMN last_verified_at TEXT;

CREATE TABLE IF NOT EXISTS security_finding_reconciliations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id  TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  reason      TEXT,
  evidence    TEXT NOT NULL,
  actor       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sec_finding_recon_finding ON security_finding_reconciliations(finding_id, org_id);
