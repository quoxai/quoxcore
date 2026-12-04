#!/usr/bin/env node
/**
 * BROWSERQ-SEC (FND_01M7P1YVFN5GRG9A5C7W70YNNT, owner card 01K7M20EP5ZZA4FQ0W4A26V1F7 option a):
 * READ-ONLY listing of the orgs that run vault lease enforcement 'advisory' IMPLICITLY: live orgs
 * with no explicit vault.lease_enforcement, created before the instance cutoff
 * 'vault.lease_enforced_since' (utils/leaseEnforcement.js). The owner decides on these by hand;
 * this script changes nothing.
 *
 * Prints org id, slug and created_at for each, plus counts per effective mode. Never prints any
 * other org setting.
 *
 * Usage: node services/auth/scripts/list-lease-default-orgs.js [--json]
 *   (AUTH_DB_PATH overrides the default services/auth/data/auth.db; opened readonly)
 */

import Database from 'better-sqlite3';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';
import {
    LEASE_ENFORCED_SINCE_KEY,
    explicitLeaseEnforcementMode,
    parseOrgCreatedAtMs,
} from '../utils/leaseEnforcement.js';

/**
 * @param {import('better-sqlite3').Database} db
 * @returns {{ cutoff: string|null, implicitAdvisory: Array<{id:string,slug:string,created_at:string}>,
 *             counts: Record<string, number> }}
 */
export function listLeaseDefaultOrgs(db) {
    let cutoff = null;
    try {
        cutoff = db.prepare('SELECT value FROM instance_config WHERE key = ?').get(LEASE_ENFORCED_SINCE_KEY)?.value ?? null;
    } catch { cutoff = null; }
    // No anchor yet (auth never started on this build): every existing org is pre-cutoff.
    const parsed = cutoff == null ? Infinity : Date.parse(cutoff);
    const sinceMs = Number.isFinite(parsed) || parsed === Infinity ? parsed : -Infinity;

    const counts = {
        explicit_off: 0, explicit_advisory: 0, explicit_enforced: 0,
        implicit_advisory: 0, implicit_enforced: 0,
    };
    const implicitAdvisory = [];
    const rows = db.prepare('SELECT id, slug, created_at, settings_json FROM orgs WHERE deleted_at IS NULL ORDER BY created_at ASC').all();
    for (const row of rows) {
        const explicit = explicitLeaseEnforcementMode(row.settings_json);
        if (explicit) { counts[`explicit_${explicit}`]++; continue; }
        const createdMs = parseOrgCreatedAtMs(row.created_at);
        if (!Number.isFinite(createdMs) || createdMs >= sinceMs) { counts.implicit_enforced++; continue; }
        counts.implicit_advisory++;
        implicitAdvisory.push({ id: row.id, slug: row.slug, created_at: row.created_at });
    }
    return { cutoff, implicitAdvisory, counts };
}

function main() {
    const here = dirname(fileURLToPath(import.meta.url));
    const dbPath = process.env.AUTH_DB_PATH || join(here, '..', 'data', 'auth.db');
    if (!existsSync(dbPath)) {
        console.error(`auth db not found: ${dbPath}`);
        process.exit(1);
    }
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
        const out = listLeaseDefaultOrgs(db);
        if (process.argv.includes('--json')) {
            console.log(JSON.stringify(out, null, 2));
            return;
        }
        console.log(`cutoff (${LEASE_ENFORCED_SINCE_KEY}): ${out.cutoff ?? '(not written yet; all existing orgs are pre-cutoff)'}`);
        console.log(`orgs on the implicit advisory default: ${out.implicitAdvisory.length}`);
        for (const o of out.implicitAdvisory) console.log(`  ${o.id}  ${o.slug}  ${o.created_at}`);
        console.log('counts per mode:');
        for (const [k, v] of Object.entries(out.counts)) console.log(`  ${k}: ${v}`);
    } finally {
        db.close();
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
