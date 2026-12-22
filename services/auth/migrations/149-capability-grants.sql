-- GAP-CLOSE: create capability_grants on every migrated auth DB.
--
-- Why: the guest invite flows (utils/guestInvite.js acceptGuestInvite and routes/guestInvite.js signup-and-accept)
-- write an 'assistant.use' grant scoped to the invite's target scope, inside the same transaction that creates the
-- membership and accepts the invite. The only definition of this table was db/schema-enterprise.sql, which no code
-- path applies (see 000-baseline.sql), so on a real migrated DB the insert threw "no such table: capability_grants"
-- and every guest accept and guest signup-and-accept rolled back with a 400/500.
--
-- Proven how: a read-only check of the live quox-auth DB on 2026-12-13 found no capability_grants table, and
-- tests/guest-grant-real-migrations.test.js (which builds the DB with the real runMigrations()) failed 0/3 with
-- "no such table: capability_grants" before this file and passes 3/3 after. The older guest tests stayed green
-- only because each creates its own capability_grants in its fixture.
--
-- Shape: identical columns, constraints and indexes to db/schema-enterprise.sql, so the two cannot disagree.
-- IF NOT EXISTS throughout: a DB that already applied schema-enterprise.sql by hand is left as it is. Additive only.

CREATE TABLE IF NOT EXISTS capability_grants (
    id TEXT PRIMARY KEY,                    -- ULID
    org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,

    -- Principal receiving the grant
    principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'team', 'service_account')),
    principal_id TEXT NOT NULL,

    -- The capability being granted, domain.action (e.g. 'assistant.use')
    capability TEXT NOT NULL,

    -- Scope restriction (null = org-wide)
    scope_id TEXT REFERENCES scopes(id),

    -- Grant metadata
    granted_by TEXT REFERENCES users(id),
    granted_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT,
    revoked_at TEXT,
    revoked_by TEXT REFERENCES users(id),

    -- Audit metadata
    reason TEXT,

    UNIQUE(org_id, principal_type, principal_id, capability, scope_id)
);

CREATE INDEX IF NOT EXISTS idx_capability_grants_org ON capability_grants(org_id);
CREATE INDEX IF NOT EXISTS idx_capability_grants_principal ON capability_grants(org_id, principal_type, principal_id);
CREATE INDEX IF NOT EXISTS idx_capability_grants_capability ON capability_grants(org_id, capability);
CREATE INDEX IF NOT EXISTS idx_capability_grants_scope ON capability_grants(scope_id);
CREATE INDEX IF NOT EXISTS idx_capability_grants_active ON capability_grants(org_id, principal_type, principal_id, revoked_at);
