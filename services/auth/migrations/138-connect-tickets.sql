-- VAULT-OAUTH P1 (138; 137 is browser-q P2-s7): one-time, person-only connect tickets ("connect my Gmail" by chat).
--
-- Chat hands a person a link. Opening it (signed in as that same person) swaps the ticket
-- for a form token so the ticket leaves the URL; submitting the form spends it once, inside
-- one guarded transaction that re-checks the person. The secret typed into the form never
-- touches this table: it goes straight to the vault.
--
-- Hash at rest, 10 minute expiry, single-use, bound to org + user + provider + kind.
-- Shape follows login_link_tickets (120).

CREATE TABLE IF NOT EXISTS connect_tickets (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('secret_form', 'oauth')),
    -- Only SHA-256 hashes. The ticket and the form token are each returned once and never stored.
    ticket_hash TEXT NOT NULL UNIQUE,
    form_token_hash TEXT UNIQUE,
    -- Who asked for the link (e.g. agent:quox) and the chat turn it came from, for the audit trail.
    requested_by TEXT,
    corr TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'opened', 'submitted', 'connected', 'failed')),
    -- Plain words only ("Fastmail connected, 3 folders"); never a secret.
    summary TEXT,
    credential_id TEXT,
    expires_at TEXT NOT NULL,
    opened_at TEXT,
    consumed_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_connect_tickets_user_created ON connect_tickets(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_connect_tickets_expires ON connect_tickets(expires_at);
