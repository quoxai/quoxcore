-- QUOXHAT merge-upgrade (2026-10-19). An org-edited built-in hat used to be
-- frozen at its template version forever. Upgrades are now a 3-way merge
-- (base = template snapshot the hat branched from, ours = org hat, theirs =
-- new template), written as a new system-authored revision.

-- Every built-in template version this instance has shipped, so a later
-- merge can find its base even when the hat's history holds only a merged
-- (system-authored) revision for that version. Global (templates are not
-- org data); rows are only ever INSERTed.
CREATE TABLE IF NOT EXISTS quoxhat_template_snapshots (
  template_key TEXT NOT NULL,
  template_version INTEGER NOT NULL,
  definition_json TEXT NOT NULL,
  digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (template_key, template_version)
);

-- One row per applied merge upgrade (append-only), so status can say
-- "template vN, upgraded from vM, K org changes kept".
CREATE TABLE IF NOT EXISTS quoxhat_upgrades (
  hat_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  from_template_version INTEGER NOT NULL,
  to_template_version INTEGER NOT NULL,
  org_changes_kept INTEGER NOT NULL DEFAULT 0,
  conflicts_kept INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT,
  requested_by TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (hat_id, revision)
);
