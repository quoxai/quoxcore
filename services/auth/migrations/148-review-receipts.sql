-- TRUST-LAYER DI-1: review receipts. One row per signed review of one patch (a base..head patch digest), so
-- "this exact candidate had an independent signed review" is a checkable property. Append-only: a re-review is
-- a NEW row, never an edit; there is no UPDATE or DELETE route, and the triggers below hard-fail both.
--
-- statement_b64 + signature are the attestation (base64url(JSON) "." Ed25519 signature, signed with the auth
-- WARD key, the same key and shape as the LOOSEN-GUARD loosening attestation), verifiable offline with
-- scripts/guards/loosening-attestation-key.json. reviewer_user_id / reviewer_actor_type come from the
-- authenticated token; asserted_json holds the caller-asserted fields (reviewer session, author session,
-- provider, model) which the server does NOT verify.
CREATE TABLE IF NOT EXISTS review_receipts (
    id                  TEXT PRIMARY KEY,              -- RVW_<ULID>, also the statement's receipt_id
    org_id              TEXT NOT NULL,                 -- no FK cascade: an append-only row must not block or be erased by an org delete
    repo                TEXT,
    base_sha            TEXT NOT NULL,
    head_sha            TEXT NOT NULL,
    patch_digest        TEXT NOT NULL,
    verdict             TEXT NOT NULL CHECK (verdict IN ('pass', 'fail')),
    findings_json       TEXT NOT NULL DEFAULT '[]',
    note                TEXT,
    reviewer_user_id    TEXT NOT NULL,
    reviewer_actor_type TEXT NOT NULL,
    reviewer_session    TEXT NOT NULL,                 -- caller-asserted, stored lower-case for counting
    asserted_json       TEXT NOT NULL DEFAULT '{}',    -- { session, author_session, provider, model }, caller-asserted
    statement_b64       TEXT NOT NULL,
    signature           TEXT NOT NULL,
    key_id              TEXT,
    created_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_review_receipts_org_head ON review_receipts(org_id, head_sha);
CREATE INDEX IF NOT EXISTS idx_review_receipts_org_digest ON review_receipts(org_id, patch_digest);

CREATE TRIGGER IF NOT EXISTS trg_review_receipts_no_update
BEFORE UPDATE ON review_receipts
BEGIN
    SELECT RAISE(ABORT, 'review_receipts is append-only: UPDATE is not permitted');
END;

CREATE TRIGGER IF NOT EXISTS trg_review_receipts_no_delete
BEFORE DELETE ON review_receipts
BEGIN
    SELECT RAISE(ABORT, 'review_receipts is append-only: DELETE is not permitted');
END;

-- Best-effort WARD witness outcome for a receipt (witnessing never blocks the attest response, so the outcome
-- lands here afterwards). Append-only as well: a later successful retry is a new row.
CREATE TABLE IF NOT EXISTS review_receipt_witness (
    id            TEXT PRIMARY KEY,
    receipt_id    TEXT NOT NULL,
    org_id        TEXT NOT NULL,
    witnessed     INTEGER NOT NULL CHECK (witnessed IN (0, 1)),
    ward_entry_id TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_review_receipt_witness_receipt ON review_receipt_witness(receipt_id);

CREATE TRIGGER IF NOT EXISTS trg_review_receipt_witness_no_update
BEFORE UPDATE ON review_receipt_witness
BEGIN
    SELECT RAISE(ABORT, 'review_receipt_witness is append-only: UPDATE is not permitted');
END;

CREATE TRIGGER IF NOT EXISTS trg_review_receipt_witness_no_delete
BEFORE DELETE ON review_receipt_witness
BEGIN
    SELECT RAISE(ABORT, 'review_receipt_witness is append-only: DELETE is not permitted');
END;
