-- QUOXIDENTITY AS-13 (owner order + VULCAN design): a PERSON asks a running governed session to attach as an agent,
-- as a typed slot message (source 'attach'), never by typing into the session. attach_agent is the agent asked for and
-- is set ONLY by the say route's attach_request field (never by text or a caller-chosen source);
-- attach_requester_user_id is the person who filed it (server-derived); attach_takeover is 1 only when that person
-- asked the session to take the agent over from any session holding it now (VULCAN: typed, never the session's call). The request is single use: the lease mint
-- consumes it (attach_consumed_at/by) atomically. All NULL on every other message.
ALTER TABLE dev_slot_messages ADD COLUMN attach_agent TEXT;
ALTER TABLE dev_slot_messages ADD COLUMN attach_requester_user_id TEXT;
ALTER TABLE dev_slot_messages ADD COLUMN attach_consumed_at TEXT;
ALTER TABLE dev_slot_messages ADD COLUMN attach_consumed_by TEXT;
ALTER TABLE dev_slot_messages ADD COLUMN attach_takeover INTEGER;
