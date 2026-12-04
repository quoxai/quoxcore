-- 047-objectives-archive.sql (QINTEL 2026-11-18): soft archive for ended objectives.
--
-- `quox objective archive <id> --why` sets these; the row, its tasks and its
-- envelopes are never deleted. The default list and show hide an archived
-- objective; ?include_archived=true reads it back.
ALTER TABLE objectives ADD COLUMN archived_at TEXT;
ALTER TABLE objectives ADD COLUMN archived_by TEXT;
ALTER TABLE objectives ADD COLUMN archive_reason TEXT;
