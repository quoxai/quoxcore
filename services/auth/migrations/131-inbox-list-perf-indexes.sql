-- INBOX-PERF: the inbox list snooze filter looks up "this user's snoozed rows". The existing
-- idx_inbox_assignees_assignee (assignee_type, assignee_id) holds every assignment the user
-- ever had (3k+ rows for a busy owner), so the filter scanned all of them. A partial index
-- over only snoozed rows makes it a near-empty probe.
CREATE INDEX IF NOT EXISTS idx_inbox_assignees_snoozed_user
    ON inbox_item_assignees(assignee_type, assignee_id, snoozed_until)
    WHERE snoozed_until IS NOT NULL;

-- Org list page: filter org + not deleted, newest first.
CREATE INDEX IF NOT EXISTS idx_inbox_items_org_live_created
    ON inbox_items(org_id, created_at DESC)
    WHERE deleted_at IS NULL;
