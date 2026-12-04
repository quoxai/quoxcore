-- VULCAN #447 slice 2 (FND_01M72ZJTRVBP4JT5FRVKR8TYAV): durable single-use ledger for human decision tokens.
-- A service relaying a person's decision to POST /api/internal/orgs/:orgId/inbox/:itemId/resolve forwards an
-- auth-signed token in x-human-decision. Each token's nonce is recorded here when it is spent, so a captured
-- token can never record a second decision (PRIMARY KEY is the single-use guard, survives an auth restart).
CREATE TABLE IF NOT EXISTS human_decision_nonces (
    nonce        TEXT PRIMARY KEY,
    org_id       TEXT NOT NULL,
    item_id      TEXT NOT NULL,
    user_id      TEXT NOT NULL,
    expires_at   TEXT NOT NULL,
    consumed_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
