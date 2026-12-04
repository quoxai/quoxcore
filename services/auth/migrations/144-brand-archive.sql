-- CO-P0 soft brand archive (docs/BRAND_CANON_P0_CONTRACT.md "Archive").
-- brands.archived_at already exists (143-brand-canon.sql); this records who archived it.
-- Archive is soft and undoable: no row or revision is ever deleted.
ALTER TABLE brands ADD COLUMN archived_by TEXT;
