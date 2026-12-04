-- QUOX-VOICE-OUTBOUND P6 S1: single-use tickets that let a PIN-verified phone call answer ONE `quox ask` decision card.
--
-- A ticket is minted for one card in one org. Its secret is returned once to the voice bridge and only its sha256 is
-- stored here. The phone PIN (the org's Twilio vault telephony_pin) is never stored: only the attempt count and the
-- time it was verified. Three wrong PINs set dead_at; an answer sets used_at in the same transaction that resolves the
-- card, so a ticket answers at most once. Tickets live 20 minutes. Additive only.

CREATE TABLE IF NOT EXISTS phone_answer_tickets (
    id              TEXT PRIMARY KEY,
    org_id          TEXT NOT NULL,
    item_id         TEXT NOT NULL,
    secret_hash     TEXT NOT NULL,
    call_sid        TEXT,
    created_at      TEXT NOT NULL,
    expires_at      TEXT NOT NULL,
    pin_attempts    INTEGER NOT NULL DEFAULT 0,
    pin_verified_at TEXT,
    dead_at         TEXT,
    used_at         TEXT
);
CREATE INDEX IF NOT EXISTS idx_phone_answer_tickets_item ON phone_answer_tickets(org_id, item_id);
