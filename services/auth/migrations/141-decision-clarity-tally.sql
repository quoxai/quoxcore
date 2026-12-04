-- READ-COLD (141; 139 is QUOXON auth-idle-24h on another branch, 140 is oauth-connect-states): a per-session clarity tally.
--
-- A person can hand a card a session or agent filed back as unclear ("returned", with a note) so the filer rewrites
-- it to read cold. This counts, per org and per filer (the session label the card records, else the agent name, else
-- agent:<user id>; lowercase), how many returnable cards it filed and how many came back. Additive only.

CREATE TABLE IF NOT EXISTS decision_clarity_tally (
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    filer TEXT NOT NULL,
    filed_count INTEGER NOT NULL DEFAULT 0,
    returned_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (org_id, filer)
);
