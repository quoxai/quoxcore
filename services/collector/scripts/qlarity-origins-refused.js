#!/usr/bin/env node
'use strict';
/**
 * VULCAN FND_01M7AFXV75EASVKTG40YTTPPYX follow-up: org origins stored before normaliseOrigin refused loopback,
 * link-local, metadata and odd IP spellings are still in qlarity_org_allowlist. Dry run by default: lists each
 * stored origin the current rule refuses (org, origin, reason). --apply deletes exactly those rows in one
 * transaction (owner-approved cleanup only).
 * Run inside the collector container: node scripts/qlarity-origins-refused.js [--apply]
 */
const Database = require('better-sqlite3');
const { normaliseOrigin } = require('../lib/qlarityAllowlistStore.js');

function refusedOrigins(db) {
  return db.prepare('SELECT org_id, origin FROM qlarity_org_allowlist ORDER BY org_id, origin').all()
    .map((r) => ({ ...r, verdict: normaliseOrigin(r.origin) }))
    .filter((r) => !r.verdict.ok)
    .map((r) => ({ org_id: r.org_id, origin: r.origin, reason: r.verdict.reason }));
}

function deleteRefused(db, rows) {
  const del = db.prepare('DELETE FROM qlarity_org_allowlist WHERE org_id = ? AND origin = ?');
  db.transaction((list) => { for (const r of list) del.run(r.org_id, r.origin); })(rows);
}

if (require.main === module) {
  const apply = process.argv.includes('--apply');
  const db = new Database(process.env.AEE_DB_PATH || '/var/lib/quox/aee.db', apply ? {} : { readonly: true });
  const rows = refusedOrigins(db);
  if (apply && rows.length) deleteRefused(db, rows);
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', refused: rows.length, rows }, null, 2));
}

module.exports = { refusedOrigins, deleteRefused };
