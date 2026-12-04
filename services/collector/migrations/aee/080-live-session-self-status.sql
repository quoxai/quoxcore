-- QUOXIDENTITY AS-20 (owner 2026-11-19: "it's just hard to know when everything is tmux, not sure if busy etc."):
-- each live session keeps ONE small self-reported status on its own register row (quox sessions status set).
-- JSON { stage?, stream?, task?, blocker?, updated_at }, written only by setSessionStatus in lib/liveSessionsStore.js
-- (own row only: org, host, name and the row's pane pid; text bounded and made inert). Additive and nullable: the
-- report and heartbeat upserts name their columns, so a re-report keeps it; a session that ends takes it with it.
ALTER TABLE live_sessions ADD COLUMN self_status TEXT;
-- VULCAN CHANGE (AS-20 review): org+host+name+pid is not authentication (GET hands out the pid). registered_by is
-- the AUTHENTICATED principal that registered the row (user:<id> or agent:<id>), recorded server-side from the
-- credential at report/heartbeat time (never from the body, never overwritten by a later reporter). A status write
-- must come from that principal; rows with no recorded principal refuse every status write.
ALTER TABLE live_sessions ADD COLUMN registered_by TEXT;
