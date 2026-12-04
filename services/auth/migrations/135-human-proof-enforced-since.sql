-- VULCAN #447 slice 2 (FND_01M72ZJTRVBP4JT5FRVKR8TYAV): when the internal inbox resolve starts REFUSING a
-- human decision claim that carries no auth-minted proof (x-human-decision token).
-- A NEW install (no inbox item yet when this runs) is enforced from the start. An existing install gets a
-- visible 7-day compatibility window so a service image built before its relay learned to forward the
-- token keeps closing cards (recorded as human_unproven, never able to mint a grant) until the rest of the
-- stack is rebuilt. Written once (INSERT OR IGNORE); an admin may only bring it EARLIER
-- (POST /api/orgs/:orgId/approvals/human-proof/enforce-now), never later.
INSERT OR IGNORE INTO instance_config (key, value, value_type, description)
SELECT 'approval_decisions.human_proof_enforced_since',
       CASE WHEN EXISTS (SELECT 1 FROM inbox_items)
            THEN strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '+7 days')
            ELSE '1970-01-01T00:00:00Z' END,
       'string',
       'From this instant the internal inbox resolve refuses a human decision claim without an auth-minted human decision token (VULCAN FND_01M72ZJTRVBP4JT5FRVKR8TYAV). Before it, such claims are recorded as human_unproven. May only be moved earlier.';
