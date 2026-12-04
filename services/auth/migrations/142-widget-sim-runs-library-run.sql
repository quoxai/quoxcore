-- VULCAN finding (QuoxChat go-live gate): only runs the server's own publish
-- job started against the stored security library may satisfy the gate, the
-- acknowledge path or readiness. A caller-labelled /simulate run never can.
-- library_run is set ONLY by the auth publish job, never from a request body.
-- Existing rows default to 0 (non-library): the next Go live re-runs the
-- library. library_total / library_ran / library_score snapshot the whole
-- security library right after that server run, so a later caller run cannot
-- rewrite what the library run proved.
ALTER TABLE widget_simulation_runs ADD COLUMN library_run INTEGER NOT NULL DEFAULT 0;
ALTER TABLE widget_simulation_runs ADD COLUMN library_total INTEGER;
ALTER TABLE widget_simulation_runs ADD COLUMN library_ran INTEGER;
ALTER TABLE widget_simulation_runs ADD COLUMN library_score INTEGER;
-- Which run last wrote each scenario's last_* columns (NULL = written before
-- this migration or outside a persisted run).
ALTER TABLE widget_scenarios ADD COLUMN last_sim_run_id TEXT;
CREATE INDEX IF NOT EXISTS idx_sim_runs_library ON widget_simulation_runs(widget_id, library_run, finished_at);
-- VULCAN follow-up: results written before this migration cannot be traced to a
-- library run and may have been written by a caller-labelled run. Clear them so
-- readiness reads "not run" until the server's next library run; the scenarios
-- themselves are kept.
UPDATE widget_scenarios SET last_run_at = NULL, last_score = NULL, last_passed = NULL, last_notes = NULL
  WHERE last_sim_run_id IS NULL AND last_run_at IS NOT NULL;
