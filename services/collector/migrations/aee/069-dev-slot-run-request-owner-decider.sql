-- QUOXIDENTITY AS-10(e): a run request sent to a slot nobody (no person) holds is decided by an org OWNER, not a slot
-- holder. decider_role: 'owner' on those rows (NULL = the holder-decided rows from migration 063). requester_user_id:
-- the PERSON behind the requester (a plain human login, or the holder of an attach lease), so a decider can never be
-- the person who asked, compared by user id. command_hash: sha256 of the exact command text, computed server-side at
-- open, returned with the claim so the deciding window checks it before anything runs. decided_by_user_id and
-- decided_window: who claimed it (user id) and from which window (session, pid, host, client ip; JSON).
-- consumed_step_up_jtis: the step-up token ids already spent on this row (a subject-bound token names one row only,
-- so this per-row list is the whole single-use record for the token).
ALTER TABLE dev_slot_run_requests ADD COLUMN decider_role TEXT;
ALTER TABLE dev_slot_run_requests ADD COLUMN requester_user_id TEXT;
ALTER TABLE dev_slot_run_requests ADD COLUMN command_hash TEXT;
ALTER TABLE dev_slot_run_requests ADD COLUMN decided_by_user_id TEXT;
ALTER TABLE dev_slot_run_requests ADD COLUMN decided_window TEXT;
ALTER TABLE dev_slot_run_requests ADD COLUMN consumed_step_up_jtis TEXT;
CREATE INDEX IF NOT EXISTS idx_dev_slot_run_requests_org_role_status ON dev_slot_run_requests (org_id, decider_role, status, expires_at);
