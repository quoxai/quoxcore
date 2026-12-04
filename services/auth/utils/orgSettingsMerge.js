/**
 * BROWSERQ P0-B follow-up: how PATCH /api/orgs/:orgId applies a `settings` body.
 *
 * It used to replace settings_json wholesale, so a client saving one unrelated key wiped
 * governance keys stored in the same blob (browserq.act_site_policy, vault.lease_enforcement).
 *
 *   - top-level keys MERGE: keys the request does not name are kept;
 *   - a nested `vault` object merges, so lease_enforcement is kept unless explicitly sent;
 *   - vault.lease_enforcement can only be STRENGTHENED here (FND_01M7TZYBYHEN2H8SFWHDV18VD1).
 *     A value weaker than the org's current EFFECTIVE mode (opts.currentLeaseMode, from
 *     getLeaseEnforcementMode, so the implicit post-cutoff 'enforced' counts), an unrecognised
 *     value, or dropping the stored value is ignored and reported. Weakening has its own route
 *     (PUT /api/orgs/:orgId/vault/lease-enforcement): a person with a step-up PIN, audited.
 *   - browserq.act_site_policy is NEVER changed here: its own route
 *     (PUT /api/orgs/:orgId/browserq/site-policy) needs a human settings admin and a step-up PIN to
 *     widen. An attempt is reported back as ignored rather than silently dropped.
 */

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const LEASE_MODE_RANK = Object.freeze({ off: 0, advisory: 1, enforced: 2 });

export function mergeOrgSettings(existing, incoming, opts = {}) {
    const base = isObj(existing) ? existing : {};
    const inc = isObj(incoming) ? incoming : {};
    const merged = { ...base, ...inc };
    const ignored = [];

    if ('vault' in inc && isObj(inc.vault) && isObj(base.vault)) {
        merged.vault = { ...base.vault, ...inc.vault };
    }

    // The lease switch: only a strengthening (or no-op) passes. No current mode given: fail closed.
    const currentLeaseMode = LEASE_MODE_RANK[opts.currentLeaseMode] !== undefined ? opts.currentLeaseMode : 'enforced';
    const baseLease = isObj(base.vault) ? base.vault.lease_enforcement : undefined;
    const nextLease = isObj(merged.vault) ? merged.vault.lease_enforcement : undefined;
    if ('vault' in inc && nextLease !== baseLease) {
        const nextRank = LEASE_MODE_RANK[nextLease];
        if (nextRank === undefined || nextRank < LEASE_MODE_RANK[currentLeaseMode]) {
            ignored.push('vault.lease_enforcement');
            const kept = isObj(merged.vault) ? { ...merged.vault } : (isObj(base.vault) ? { ...base.vault } : {});
            if (baseLease !== undefined) kept.lease_enforcement = baseLease;
            else delete kept.lease_enforcement;
            if (Object.keys(kept).length || isObj(base.vault)) merged.vault = kept;
            else if ('vault' in base) merged.vault = base.vault;
            else delete merged.vault;
        }
    }

    if ('browserq' in inc) {
        const incB = isObj(inc.browserq) ? inc.browserq : {};
        const baseB = isObj(base.browserq) ? base.browserq : {};
        const next = { ...baseB, ...incB };
        if ('act_site_policy' in incB && incB.act_site_policy !== baseB.act_site_policy) ignored.push('browserq.act_site_policy');
        if ('act_site_policy' in baseB) next.act_site_policy = baseB.act_site_policy;
        else delete next.act_site_policy;
        merged.browserq = next;
    }

    return { merged, ignored };
}

export default { mergeOrgSettings };
