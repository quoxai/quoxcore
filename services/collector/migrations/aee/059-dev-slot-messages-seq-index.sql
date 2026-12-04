-- QUOXON: listing slots never counts every message. An index on (org_id, slot_id)
-- carries the rowid as its trailing key, so "unread = rows after the read cursor"
-- (rowid > last_read_rowid) is a range seek within one slot instead of a scan of
-- every message the slot ever held. See countUnreadMessages in lib/devSlotsStore.js.
CREATE INDEX IF NOT EXISTS idx_dev_slot_messages_slot_seq ON dev_slot_messages(org_id, slot_id);
