-- 052-dev-server-registry.sql — per-org dev-server registry (DEVFLEET).
-- What each dev server is FOR (purpose, project, repo, workdir, ci, ssh user/jump, last deploy), keyed by the
-- Bastion host id. Server-side source of truth behind `quox server list|mark|go` and the TUI chip; the CLI's
-- ~/.config/quox/dev-servers.json is only an offline cache. Every row carries org_id.

CREATE TABLE IF NOT EXISTS dev_server_registry (
  org_id      TEXT NOT NULL,
  name        TEXT NOT NULL,
  purpose     TEXT,
  project     TEXT,
  repo        TEXT,
  workdir     TEXT,
  ci          TEXT,
  user        TEXT,
  jump        TEXT,
  last_deploy TEXT,
  updated_by  TEXT,
  updated_at  TEXT,
  PRIMARY KEY (org_id, name)
);
