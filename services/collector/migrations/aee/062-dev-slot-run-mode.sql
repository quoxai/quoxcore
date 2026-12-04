-- QUOXON RUN-REQUEST, background or interactive (owner 2026-11-11: "y(background)/n/r to run interactive in
-- foreground"). run_interactive: the sender's hint that the command needs the human's terminal (`--interactive`), so
-- the card recommends r. run_mode: how the human chose to run it, 'background' (y) or 'interactive' (r, the terminal
-- handed over); recorded with the decision and witnessed. NULL until a run is approved.
ALTER TABLE dev_slot_messages ADD COLUMN run_interactive INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dev_slot_run_requests ADD COLUMN run_mode TEXT;
