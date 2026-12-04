-- QUOXIDENTITY AS-20 live defect (2026-11-20): `quox sessions status set` was refused for every ATTACHED session,
-- because the host's resident login reports first and so is the row's registered_by, while the attached session's
-- CLI speaks with its agent's attach token. VULCAN-approved delegation, both columns recorded server-side from the
-- AUTHENTICATED credential at report/heartbeat time, never from the body:
-- registered_resident_host: the resident_host claim of the login that registered the row, when that login is a
--   resident (agent_id equal to its own user id). Opens the attached-agent path (credential agent_id equals the
--   row's agent, attach lease active on auth, pane pid matches). Set only by the registering principal.
-- holder_user_id: the person whose own login reported or heartbeat the row (a direct human login only). Opens the
--   person path (credential user id equals it, pane pid matches). First person wins, never overwritten.
-- Additive and nullable (081 is reserved by another branch).
ALTER TABLE live_sessions ADD COLUMN registered_resident_host TEXT;
ALTER TABLE live_sessions ADD COLUMN holder_user_id TEXT;
