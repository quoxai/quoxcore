-- CO-P0 Brand Canon (docs/BRAND_CANON_P0_CONTRACT.md "Storage").
-- A brand is an org-scoped record with immutable, append-only revisions
-- (definition + sha256 digest), the same shape as quoxhat_hats/quoxhat_revisions.
-- One default brand per org (partial unique index below).

CREATE TABLE IF NOT EXISTS brands (
  id TEXT PRIMARY KEY,                         -- 'brd_' + ulid
  org_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  domains_json TEXT NOT NULL DEFAULT '[]',
  is_default INTEGER NOT NULL DEFAULT 0,
  current_revision INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE (org_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_brands_org ON brands (org_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_brands_one_default ON brands (org_id) WHERE is_default = 1;

-- Immutable: rows are only ever INSERTed; a change is a new (brand_id, revision).
CREATE TABLE IF NOT EXISTS brand_revisions (
  brand_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  org_id TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  digest TEXT NOT NULL,                        -- sha256 of canonical definition_json
  change_reason TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (brand_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_brand_revisions_org ON brand_revisions (org_id);
