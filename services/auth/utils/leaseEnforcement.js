/**
 * VAULT-P5.F — Org-scoped lease enforcement mode (STREAM_VAULT_AUDIT_PLAN_v2.md
 * §4 "AI-native dynamic leasing", STREAM_VAULT_AUDIT_PLAN.md §4.4 F4).
 *
 * A 3-state flag `vault.lease_enforcement` = off | advisory | enforced,
 * stored inside the org's existing `settings_json` blob (the same
 * generic-JSON org-settings pattern routes/orgs.js PATCH /:orgId already
 * uses — no new table). An org that has never set the flag (or set it to
 * something unrecognised) resolves by its creation time: `enforced` when it
 * was created at or after the instance cutoff `vault.lease_enforced_since`,
 * `advisory` when it existed before (BROWSERQ-SEC, owner card
 * 01K7M20EP5ZZA4FQ0W4A26V1F7 a). The platform never rewrites an org's
 * stored setting; an explicit setting always wins.
 *
 *   off       — lease system fully bypassed for this org, no gating, no audit.
 *   advisory  — release proceeds even without an active lease, but a
 *               `secret.access.lease_missing` audit event is written.
 *   enforced  — release is refused (403 `lease_required`) without an active
 *               lease, and a `secret.access.lease_denied` audit event is written.
 */

import { getDb } from '../db/index.js';

export const LEASE_ENFORCEMENT_MODES = Object.freeze(['off', 'advisory', 'enforced']);
export const DEFAULT_LEASE_ENFORCEMENT_MODE = 'advisory';

// BROWSERQ-SEC (FND_01M7P1YVFN5GRG9A5C7W70YNNT, owner card 01K7M20EP5ZZA4FQ0W4A26V1F7 option a):
// NEW orgs enforce leases; existing orgs keep any explicit setting; orgs that were already on the
// implicit default keep running advisory. Resolved HERE, in one place, so no org-creation path
// (signup, admin create, first-run setup, seed, restore) can be missed: an org with NO explicit
// setting resolves to 'enforced' when its created_at is at or after the instance_config anchor
// 'vault.lease_enforced_since', else 'advisory'. The anchor is written once when auth starts
// (server.js), lazily here as a fallback, INSERT OR IGNORE, never moved after. An unreadable
// anchor fails closed (every implicit org reads 'enforced'). DEFAULT_LEASE_ENFORCEMENT_MODE stays
// 'advisory': it is the pre-cutoff implicit mode only (no org, unknown org and DB error enforce).
export const LEASE_ENFORCED_SINCE_KEY = 'vault.lease_enforced_since';

function leaseEnforcedSinceMs(db) {
    const read = () => db.prepare('SELECT value FROM instance_config WHERE key = ?').get(LEASE_ENFORCED_SINCE_KEY);
    let row = read();
    if (!row) {
        const since = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
        db.prepare(`INSERT OR IGNORE INTO instance_config (key, value, value_type, description) VALUES (?, ?, 'string', ?)`)
            .run(LEASE_ENFORCED_SINCE_KEY, since, 'When new-org vault lease enforcement began: an org created at or after this with no explicit vault.lease_enforcement resolves enforced (FND_01M7P1YVFN5GRG9A5C7W70YNNT). Written once, never moved.');
        row = read();
    }
    const ms = row ? Date.parse(row.value) : NaN;
    return Number.isFinite(ms) ? ms : -Infinity;
}

/**
 * Write the new-org lease cutoff if absent (auth start). An existing anchor never moves.
 * @param {import('better-sqlite3').Database} [db]
 * @returns {number} the anchor in ms (-Infinity when unreadable: fail closed)
 */
export function anchorLeaseEnforcedSince(db = getDb()) { return leaseEnforcedSinceMs(db); }

// orgs.created_at is SQLite datetime('now'): 'YYYY-MM-DD HH:MM:SS' in UTC with no zone marker.
export function parseOrgCreatedAtMs(value) {
    if (typeof value !== 'string' || !value) return NaN;
    let v = value.trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(v)) v = v.replace(' ', 'T') + 'Z';
    return Date.parse(v);
}

/** The explicit, recognised setting on a settings_json blob, or null. */
export function explicitLeaseEnforcementMode(settingsJson) {
    if (!settingsJson) return null;
    try {
        const mode = JSON.parse(settingsJson)?.vault?.lease_enforcement;
        return LEASE_ENFORCEMENT_MODES.includes(mode) ? mode : null;
    } catch {
        return null;
    }
}

/**
 * @param {string|null|undefined} orgId
 * @returns {'off'|'advisory'|'enforced'}
 */
export function getLeaseEnforcementMode(orgId) {
    // VULCAN review: no fail-open spot. No org, an unknown org and an unreadable org all resolve
    // 'enforced', so a credential is never released without a lease when we cannot tell.
    if (!orgId) return 'enforced';
    try {
        const db = getDb();
        const row = db.prepare('SELECT settings_json, created_at FROM orgs WHERE id = ?').get(orgId);
        if (!row) return 'enforced';
        const explicit = explicitLeaseEnforcementMode(row.settings_json);
        if (explicit) return explicit;
        // Implicit (missing, malformed or unrecognised setting): new orgs enforce.
        const createdMs = parseOrgCreatedAtMs(row.created_at);
        const sinceMs = leaseEnforcedSinceMs(db);
        if (!Number.isFinite(createdMs) || createdMs >= sinceMs) return 'enforced';
        return DEFAULT_LEASE_ENFORCEMENT_MODE;
    } catch {
        // DB error: fail closed. A release we cannot judge needs a lease (never 'off', never advisory).
        return 'enforced';
    }
}

/**
 * The effective mode plus where it comes from, for the read route (`quox vault lease-enforcement show`).
 * mode is ALWAYS getLeaseEnforcementMode(orgId), so this can never disagree with what the gate enforces.
 *   explicit  the org stored a recognised vault.lease_enforcement
 *   cutoff    implicit, resolved 'enforced' (created at/after vault.lease_enforced_since, or fail closed)
 *   default   implicit, resolved 'advisory' (an org that existed before the cutoff)
 * @param {string} orgId
 * @returns {{mode:'off'|'advisory'|'enforced', explicit:boolean, source:'explicit'|'cutoff'|'default'}}
 */
export function getLeaseEnforcementState(orgId) {
    const mode = getLeaseEnforcementMode(orgId);
    let explicit = false;
    try {
        const row = orgId ? getDb().prepare('SELECT settings_json FROM orgs WHERE id = ?').get(orgId) : null;
        explicit = Boolean(row && explicitLeaseEnforcementMode(row.settings_json) === mode);
    } catch {
        explicit = false;
    }
    const source = explicit ? 'explicit' : (mode === 'enforced' ? 'cutoff' : 'default');
    return { mode, explicit, source };
}

/**
 * @param {string} orgId
 * @param {'off'|'advisory'|'enforced'} mode
 * @returns {'off'|'advisory'|'enforced'}
 */
export function setLeaseEnforcementMode(orgId, mode) {
    if (!orgId) throw new Error('orgId is required');
    if (!LEASE_ENFORCEMENT_MODES.includes(mode)) {
        throw new Error(`invalid lease_enforcement mode: ${mode} (must be one of ${LEASE_ENFORCEMENT_MODES.join('|')})`);
    }
    const db = getDb();
    const row = db.prepare('SELECT settings_json FROM orgs WHERE id = ?').get(orgId);
    if (!row) throw new Error('org not found');
    let settings = {};
    try {
        settings = row.settings_json ? JSON.parse(row.settings_json) : {};
    } catch {
        settings = {};
    }
    settings.vault = { ...(settings.vault || {}), lease_enforcement: mode };
    db.prepare('UPDATE orgs SET settings_json = ? WHERE id = ?').run(JSON.stringify(settings), orgId);
    return mode;
}

export default {
    LEASE_ENFORCEMENT_MODES,
    DEFAULT_LEASE_ENFORCEMENT_MODE,
    LEASE_ENFORCED_SINCE_KEY,
    anchorLeaseEnforcedSince,
    getLeaseEnforcementMode,
    setLeaseEnforcementMode,
};
