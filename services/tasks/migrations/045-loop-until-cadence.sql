-- 045-loop-until-cadence.sql — QLOOP runner semantics (2026-10-26)
--
-- loop_until          plain-language done criterion; set => the runner keeps taking turns until the model
--                     ends a reply with `DONE: <evidence>` (or max_iterations / max_duration_ms stops it).
-- loop_every_seconds  runner-managed cadence between turns (30..3600); NULL = next turn straight away.
-- loop_state          durable runner state (JSON): iteration, claude conversation id, phase and the next
--                     turn time while waiting, so a restart resumes instead of orphaning the loop.
ALTER TABLE objectives ADD COLUMN loop_until TEXT;
ALTER TABLE objectives ADD COLUMN loop_every_seconds INTEGER;
ALTER TABLE objectives ADD COLUMN loop_state TEXT;
--
-- loop_workspace_key  the name of the durable workspace dir (default: the objective id); a user may name one so a
--                     follow-up loop works in the same files. Org-scoped on the collector, never a path.
-- loop_workspace      where that workspace lives, as reported by the runner at spawn (shown by `quox loop status`).
-- loop_done_check     runner-verified done checks (JSON): file_exists / command_ok, run by the collector against the
--                     workspace, so the model cannot claim DONE without the evidence.
ALTER TABLE objectives ADD COLUMN loop_workspace_key TEXT;
ALTER TABLE objectives ADD COLUMN loop_workspace TEXT;
ALTER TABLE objectives ADD COLUMN loop_done_check TEXT;
