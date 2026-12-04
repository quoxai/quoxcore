-- QUOXIDENTITY AS-13 (docs/OCULUS_AGENT_CONTRACT.md "Evidence and proof", VULCAN ruling): the OCULUS create_inbox_item
-- per-org rate cap and the (subject, kind) dedupe survive a collector restart. One row per item OCULUS was allowed to
-- file: org, the requested kind (notify | fyi | question), the normalised subject and the time in epoch ms. A row is
-- deleted again when the inbox API rejected the post (it never used the cap), and rows older than the dedupe window
-- are pruned on the next reserve. Read and written only by lib/oculusInboxCapStore.js.
CREATE TABLE IF NOT EXISTS oculus_inbox_caps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oculus_inbox_caps_org_at ON oculus_inbox_caps (org_id, at);
CREATE INDEX IF NOT EXISTS idx_oculus_inbox_caps_org_kind_subject ON oculus_inbox_caps (org_id, kind, subject, at);
