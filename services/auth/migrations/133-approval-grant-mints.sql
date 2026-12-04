-- VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: durable single-use ledger for approval-grant mints.
-- One row per (approved inbox item, consumed scope slot). scope_key names the grant_scope entry and the
-- command (or tool) it covered plus an occurrence index, so a command the card lists once mints once.
-- The PRIMARY KEY is the single-use guard: a second mint for the same slot is refused (409 grant_already_used).
CREATE TABLE IF NOT EXISTS approval_grant_mints (
    item_id    TEXT NOT NULL,
    scope_key  TEXT NOT NULL,
    grant_id   TEXT,
    org_id     TEXT,
    minted_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (item_id, scope_key)
);
