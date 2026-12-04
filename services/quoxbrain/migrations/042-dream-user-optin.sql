-- 042-dream-user-optin.sql (QORTEX-VNEXT P7): QuoxDream for personal notes is opt-in, per user, default OFF.
--
-- consolidateOrg used to run a consolidation slice for every owner of user-scope notes in the org without asking them.
-- It now runs one only for a user with a row here whose enabled = 1. No row (never asked) and enabled = 0 (opted out)
-- both mean no personal slice. A person sets only their own row (PUT /brain/dream/personal, user and org from the
-- verified credential); an agent or service-key caller may read it but never set it.
CREATE TABLE IF NOT EXISTS dream_user_optin (
  org_id     TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
