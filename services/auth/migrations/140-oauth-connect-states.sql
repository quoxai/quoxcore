-- VAULT-OAUTH P6 (140; 139 is QUOXON auth-idle-24h): the OAuth broker's state store, as a real migration (it was created lazily by
-- routes/oauth-connect.js, with the state in plain text and no PKCE). VULCAN FND_01M7JD2P3C88PGKMMYT00N3QF3.
--
-- A state row lives at most 10 minutes and is spent once, so rebuilding the table loses nothing a
-- person could not redo by starting the connect again.
--
--   state_hash            SHA-256 of the state the browser carries; the state itself is never stored
--   code_verifier_cipher  the PKCE (S256) verifier, master-key encrypted (config/encryptedStores.js)
--   callback_id           which callback path may spend it (/api/connect/<callback_id>/callback)
--   connect_ticket_id     the one-time connect ticket this consent finishes ("connect my Gmail"), if any
--   nonce_hash            SHA-256 of a random nonce set as an HttpOnly cookie in the browser that started the
--                         flow; the callback refuses another browser (VULCAN FND_01M7MTH9CK94VR9AZ1PBPKGE0C)
-- Single use: the callback spends it with a guarded UPDATE (consumed_at_ms IS NULL, unexpired) inside
-- one transaction (lib/oauthConnectState.js).

DROP TABLE IF EXISTS oauth_connect_states;

CREATE TABLE oauth_connect_states (
    id                   TEXT PRIMARY KEY,
    provider             TEXT NOT NULL,
    callback_id          TEXT NOT NULL,
    org_id               TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    state_hash           TEXT NOT NULL UNIQUE,
    code_verifier_cipher TEXT NOT NULL,
    connect_ticket_id    TEXT,
    nonce_hash           TEXT NOT NULL,
    redirect_to          TEXT,
    created_at_ms        INTEGER NOT NULL,
    expires_at_ms        INTEGER NOT NULL,
    consumed_at_ms       INTEGER
);

CREATE INDEX IF NOT EXISTS idx_oauth_connect_states_expires ON oauth_connect_states(expires_at_ms);
