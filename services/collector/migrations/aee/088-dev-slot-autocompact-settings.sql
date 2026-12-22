-- DEVSUITE-SLOTS-22 (owner card 01MA89R8JDW2N0GQ2YC4299C03): owner-tunable compaction settings on the
-- autocompact rule, set with `quox slot autocompact set <slot|--all> ...`. Every column is nullable on purpose:
-- NULL means "not set on this row", so a slot row inherits the field from the org '*' row, then the default
-- held in lib/slotControl.js (warn_at 140000, idle_rule 'prompt-empty', handover 'snapshot', resume 1,
-- cooldown_ms 1800000, force_at off). force_at 0 is an explicit "off" that overrides an org-wide ceiling.
ALTER TABLE dev_slot_autocompact ADD COLUMN warn_at INTEGER;
ALTER TABLE dev_slot_autocompact ADD COLUMN idle_rule TEXT;
ALTER TABLE dev_slot_autocompact ADD COLUMN handover TEXT;
ALTER TABLE dev_slot_autocompact ADD COLUMN resume INTEGER;
ALTER TABLE dev_slot_autocompact ADD COLUMN cooldown_ms INTEGER;
ALTER TABLE dev_slot_autocompact ADD COLUMN force_at INTEGER;
-- enabled/at_tokens are NOT NULL, so a row written by `set` without on|off or --at marks them inherited:
-- inherit_enabled / inherit_at = 1 means the stored value is a placeholder and the field resolves from the
-- org row, then the default. NULL (every on|off row) means the row sets it, exactly as before.
ALTER TABLE dev_slot_autocompact ADD COLUMN inherit_enabled INTEGER;
ALTER TABLE dev_slot_autocompact ADD COLUMN inherit_at INTEGER;
