/**
 * BROWSERQ P0-B (owner decision 2026-11-13, card 01K7AMB4M6YW6QWXB2MQ79QHC9, option b): which sites
 * the Browser-Q ACT plane (navigate, click, fill, login...) may reach for an org.
 *
 *   deny_by_default  only origins on the org's allowlist (the Qlarity per-org allowlist, collector
 *                    migration aee/016, is the ONE list). NEW orgs get this.
 *   allow_public     any public site. Orgs that EXISTED when migration 136 ran get this so nothing
 *                    they already do breaks; they can switch at any time.
 *
 * Private / internal addresses are ALWAYS denied by the egress network guard regardless of policy.
 *
 * Stored in the org's existing settings_json blob as `browserq.act_site_policy` (same pattern as
 * vault.lease_enforcement in utils/leaseEnforcement.js). A missing or unrecognised value reads as
 * deny_by_default: the fail-safe direction. No env switch.
 */

import { getDb } from '../db/index.js';

export const ACT_SITE_POLICIES = Object.freeze(['deny_by_default', 'allow_public']);
export const DEFAULT_ACT_SITE_POLICY = 'deny_by_default';

/** Migration 136's cutover instant ('YYYY-MM-DD HH:MM:SS', same format as orgs.created_at), or null. */
function cutover(db) {
    try {
        const row = db.prepare("SELECT value FROM instance_config WHERE key = 'browserq.act_site_policy_cutover'").get();
        return row?.value || null;
    } catch {
        return null;
    }
}

/**
 * A stored valid value wins. A MISSING or unrecognised value is read explicitly:
 *   org created before migration 136's cutover -> allow_public, source 'legacy_default'
 *     (owner option b: existing orgs keep public sites; the GET route shows a notice so it is never
 *     a silent state, and saving the setting makes it explicit);
 *   otherwise -> deny_by_default, source 'default'.
 * @param {string|null|undefined} orgId
 * @returns {{ policy: 'deny_by_default'|'allow_public', source: 'org_setting'|'legacy_default'|'default' }}
 */
export function getActSitePolicy(orgId) {
    if (!orgId) return { policy: DEFAULT_ACT_SITE_POLICY, source: 'default' };
    try {
        const db = getDb();
        const row = db.prepare('SELECT settings_json, created_at FROM orgs WHERE id = ?').get(orgId);
        if (!row) return { policy: DEFAULT_ACT_SITE_POLICY, source: 'default' };
        let v;
        try { v = row.settings_json ? JSON.parse(row.settings_json)?.browserq?.act_site_policy : undefined; } catch { v = undefined; }
        if (ACT_SITE_POLICIES.includes(v)) return { policy: v, source: 'org_setting' };
        const cut = cutover(db);
        if (cut && row.created_at && String(row.created_at) < String(cut)) {
            return { policy: 'allow_public', source: 'legacy_default' };
        }
        return { policy: DEFAULT_ACT_SITE_POLICY, source: 'default' };
    } catch {
        return { policy: DEFAULT_ACT_SITE_POLICY, source: 'default' };
    }
}

/**
 * @param {string} orgId
 * @param {'deny_by_default'|'allow_public'} policy
 */
export function setActSitePolicy(orgId, policy) {
    if (!orgId) throw new Error('orgId is required');
    if (!ACT_SITE_POLICIES.includes(policy)) {
        const err = new Error(`invalid act_site_policy: ${policy} (must be one of ${ACT_SITE_POLICIES.join('|')})`);
        err.code = 'invalid_policy';
        throw err;
    }
    const db = getDb();
    const row = db.prepare('SELECT settings_json FROM orgs WHERE id = ?').get(orgId);
    if (!row) throw new Error('org not found');
    let settings = {};
    try { settings = row.settings_json ? JSON.parse(row.settings_json) : {}; } catch { settings = {}; }
    settings.browserq = { ...(settings.browserq || {}), act_site_policy: policy };
    db.prepare('UPDATE orgs SET settings_json = ? WHERE id = ?').run(JSON.stringify(settings), orgId);
    return policy;
}

export default { ACT_SITE_POLICIES, DEFAULT_ACT_SITE_POLICY, getActSitePolicy, setActSitePolicy };
