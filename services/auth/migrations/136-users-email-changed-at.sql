-- AQ-1C VULCAN 1c re-review: when a user's primary_email last changed (SCIM PUT/PATCH stamps it).
-- NULL = never changed since this column existed. A mailbox / calendar claim needs the new owner's
-- email verified AND unchanged for 7 days, so a SCIM email rewrite cannot be used to claim a mailbox.
ALTER TABLE users ADD COLUMN email_changed_at TEXT;
