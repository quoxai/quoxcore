#!/usr/bin/env node
'use strict';

/**
 * One-time COMMANDERQ P8 -> commitments.db migration (AQ-9H LADON Phase 1a, owner S7).
 *
 * DRY RUN BY DEFAULT: prints a JSON report (counts and ids, never promise text) and writes
 * nothing. Pass --apply to write. Idempotent: re-running inserts nothing already present.
 * Runs on the real org only in the owner's sitting (plan section 11); never by an agent.
 *
 * Usage (inside the collector container, where both DBs live):
 *   node scripts/commitments-migrate-p8.js \
 *     --volt /var/lib/quox/volt.db --aee /var/lib/quox/aee.db \
 *     --principal <org_id>=<owner_user_id> [--principal <org2>=<user2> ...] [--apply]
 *
 * --aee names aee.db; commitments.db is opened beside it (the same file the collector uses).
 * Rows of an org with no --principal are listed under missing_principal and skipped.
 * The volt DB is opened read-only.
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const store = require('../lib/commitments/store.js');
const { planP8Migration, applyP8Migration } = require('../lib/commitments/migrateP8.js');

function parseArgs(argv) {
  const out = { principals: {}, apply: false, volt: null, aee: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--volt') out.volt = argv[++i];
    else if (a === '--aee') out.aee = argv[++i];
    else if (a === '--principal') {
      const v = String(argv[++i] || '');
      const eq = v.indexOf('=');
      if (eq <= 0 || eq === v.length - 1) throw new Error(`--principal needs <org_id>=<user_id>, got "${v}"`);
      out.principals[v.slice(0, eq)] = v.slice(eq + 1);
    } else if (a === '-h' || a === '--help') { out.help = true; } else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (args.help || !args.volt || !args.aee) {
    console.error('usage: commitments-migrate-p8.js --volt <volt.db> --aee <aee.db> --principal <org>=<user> [...] [--apply]');
    process.exit(args.help ? 0 : 2);
  }
  const volt = new Database(path.resolve(args.volt), { readonly: true, fileMustExist: true });
  const target = path.join(path.dirname(path.resolve(args.aee)), 'commitments.db');
  if (args.apply) {
    store.openCommitmentsDb(Database, path.resolve(args.aee));
  } else if (fs.existsSync(target)) {
    // Dry run: read the existing store read-only (no schema run, no WAL switch, no write).
    store.useHandleReadOnly(new Database(target, { readonly: true, fileMustExist: true }));
  } else {
    // Dry run with no store yet: nothing can be present; never create the file.
    store._useTestDb(new Database(':memory:'));
  }
  const result = args.apply
    ? applyP8Migration(volt, { principals: args.principals })
    : planP8Migration(volt, { principals: args.principals });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!args.apply) console.error('dry run: nothing written. Re-run with --apply to write.');
}

if (require.main === module) main();

module.exports = { parseArgs };
