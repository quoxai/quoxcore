-- QUOXON RUN-REQUEST, scripts (live gap 2026-11-11): a run request `bash <file>` was approved without the file on
-- screen. The human's window now shows the file and sends its path and sha256 with the decision; they are recorded
-- here so the record says exactly which file content was approved. NULL for a plain command.
ALTER TABLE dev_slot_run_requests ADD COLUMN script_path TEXT;
ALTER TABLE dev_slot_run_requests ADD COLUMN script_sha256 TEXT;
