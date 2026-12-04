-- Per-viewer inbox read state for items the viewer can see WITHOUT being an assignee
-- (org admin, the filer, the personal-inbox owner after a reassign). Read state is the
-- viewer's own; it must not require, and must not create, an assignee row, because an
-- assignee row carries approval authority (isApprovalAssignee).
CREATE TABLE IF NOT EXISTS inbox_item_viewer_state (
  inbox_item_id TEXT NOT NULL REFERENCES inbox_items(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (inbox_item_id, user_id)
);
