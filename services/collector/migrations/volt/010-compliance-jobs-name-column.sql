-- 010-compliance-jobs-name-column.sql — collector VOLT database (volt.db)
--
-- Adds an optional human name to compliance_jobs ("weekly SOC 2 report job named
-- wp-seed-job"). Before this the name was silently dropped and a job could only be
-- found by format + interval. Nullable: existing rows stay NULL, never fabricated.
--
-- Duplicate-column on an already-migrated DB is tolerated as a no-op by
-- runMigrations.js (see TOLERATED_ERROR). Precedent: 005-compliance-jobs-org-id-column.sql.

ALTER TABLE compliance_jobs ADD COLUMN name TEXT;
