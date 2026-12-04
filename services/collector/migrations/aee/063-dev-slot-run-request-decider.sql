-- VULCAN hardening of QUOXON RUN-REQUEST. decider_identity: the ONE identity that may decide (and later report the
-- result of) a run request, resolved server-side when it is opened: the human holder of the target slot. NULL on rows
-- opened before this column existed, and those are never decidable (fail closed). superseded_by: the request that
-- replaced this one (the same sender re-sending the same command); a superseded request can never be approved.
ALTER TABLE dev_slot_run_requests ADD COLUMN decider_identity TEXT;
ALTER TABLE dev_slot_run_requests ADD COLUMN superseded_by TEXT;
