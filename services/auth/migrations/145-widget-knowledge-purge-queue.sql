-- FND_01M85A96NQ5XCD6317PMJ56PDM (VULCAN): a widget delete whose Qdrant
-- knowledge purge failed used to leave the collection behind forever, because
-- nothing read the widget.knowledge.purge_failed audit row. The delete route
-- now enqueues one row per widget here and the auth sweeper
-- (lib/widgetKnowledgePurgeSweeper.js) retries it with exponential backoff,
-- retiring it (audit row + admin inbox alert) after a bounded number of tries.
-- last_error holds only the public-safe reason (publicPurgeReason), never an
-- internal address. Timestamps are ISO 8601 UTC strings written by the sweeper.
CREATE TABLE IF NOT EXISTS widget_knowledge_purge_queue (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  widget_id TEXT NOT NULL UNIQUE,
  collection TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'done', 'retired')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  retired_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_wkpq_due ON widget_knowledge_purge_queue(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_wkpq_org ON widget_knowledge_purge_queue(org_id, status);
