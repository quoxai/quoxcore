/**
 * Evidence commands (DEVFLEET EV-1): `quox evidence status` shows size, rows, time span, growth, archive and
 * backup for the AEE, WARD and VOLT stores. Read-only; the collector route is instance admin only.
 */

import chalk from 'chalk';
import { formatOutput } from '../core/output.js';
import { resolveEndpoint } from '../api/endpoints.js';
import fs from 'node:fs';
import { exportConversationBundle, newestConversationId } from '../evidence/bundleExport.js';
import { verifyEvidenceBundle } from '../evidence/bundleVerify.js';
import { loadOfflineTrust, keysetLine } from '../trust/offline.js';

const NA = 'n/a';

// verify_state from auth, said once: 'verified', 'never verified', 'verify failed', 'verify n/a'.
function verifyLabel(v) {
  if (v === null || v === undefined || v === '') return 'verify n/a';
  if (v === 'verified') return 'verified';
  if (v === 'failed') return 'verify failed';
  if (v === 'never_verified') return 'never verified';
  return `verify ${String(v).replace(/_/g, ' ')}`;
}

function bytes(n) {
  if (n === null || n === undefined) return NA;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n; let i = -1;
  do { v /= 1024; i++; } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(1)} ${units[i]}`;
}

const val = (v) => (v === null || v === undefined ? NA : String(v));
const day = (iso) => (iso ? String(iso).slice(0, 10) : NA);

function archiveCell(a) {
  if (a === null || a === undefined) return NA;
  if (typeof a === 'string') return a;
  return `${a.anchors} anchors${a.newest_archived_at ? `, newest ${day(a.newest_archived_at)}` : ''}`;
}

function diskCell(d) {
  if (!d) return NA;
  return `${bytes(d.free_bytes)} free of ${bytes(d.total_bytes)} (${d.mount})`;
}

export function registerEvidenceCommands(program, ctx) {
  const { client, auth } = ctx;

  const evidence = program
    .command('evidence')
    .description('Evidence stores: AEE, WARD, VOLT');

  evidence
    .command('status')
    .description('Evidence stores (AEE, WARD, VOLT): size, rows, time span, growth, archive and backup, read-only. Instance admin only')
    .addHelpText('after', '\nInstance admin only: an org owner or admin who is not an instance admin gets a 403 (exit 4).')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('evidence.status');
      const data = await client.get(ep.path, { service: ep.service });
      if (!data || !Array.isArray(data.stores)) {
        throw new Error(`Unexpected evidence status response${data && data.error ? `: ${data.error}` : ''}`);
      }
      const format = program.opts().output;
      if (format === 'json') { console.log(JSON.stringify(data, null, 2)); return; }

      const rows = data.stores.map((s) => ({
        store: s.name,
        size: bytes(s.bytes),
        wal: bytes(s.wal_bytes),
        rows: val(s.rows),
        oldest: day(s.oldest),
        newest: day(s.newest),
        last7d: s.per_day && s.per_day.last_7d ? `${s.per_day.last_7d.per_day}/day` : NA,
        archive: archiveCell(s.archive),
        disk: diskCell(s.disk),
      }));
      formatOutput({
        columns: ['store', 'size', 'wal', 'rows', 'oldest', 'newest', 'last7d', 'archive', 'disk'],
        headers: ['Store', 'Size', 'WAL', 'Rows', 'Oldest', 'Newest', 'Last 7d', 'Archive', 'Disk'],
        rows,
      }, { format, full: true });

      const b = data.backup || {};
      if (b.last) {
        const l = b.last;
        const when = l.ts ? `${String(l.ts).slice(0, 10)} ${String(l.ts).slice(11, 16)} UTC` : NA;
        const parts = [
          b.age_hours === null || b.age_hours === undefined ? 'age n/a' : `${b.age_hours} h ago`,
          l.count === null || l.count === undefined ? 'count n/a' : `${l.count} backups`,
          (b.scope && b.scope.ts) || 'all orgs',
        ];
        const line = `Last backup ${when} (${parts.join(', ')})${b.stale ? ' STALE' : ''}`;
        console.log(b.stale ? chalk.yellow(line) : line);
        // The newest backup can belong to any org; health and verify state are the caller's org only.
        console.log(`Backup health (${(b.scope && b.scope.health) || 'your org'}): ${val(l.status)}, ${verifyLabel(l.verified)}`);
        if (l.last_failed) console.log(`  last failure: ${val(l.last_failed.error)} (${l.last_failed.at ? String(l.last_failed.at).slice(0, 16).replace('T', ' ') + ' UTC' : NA})`);
        if (b.verify_error) console.log(`  ${b.verify_error}`);
      } else {
        console.log(`Backup: ${NA}`);
      }

      const errors = [];
      for (const s of data.stores) for (const e of s.errors || []) errors.push(`${s.name}: ${e}`);
      if (b.error) errors.push(`backup: ${b.error}`);
      if (errors.length) {
        console.log(chalk.yellow('Errors'));
        for (const e of errors) console.log(`  ${e}`);
      }
    });
  evidence
    .command('bundle')
    .description('Export a signed, offline-verifiable evidence bundle (zip) of every AEE envelope, WARD receipt and VOLT run for one conversation')
    .argument('[conversation]', 'conversation id (the corr); default: your newest chat conversation')
    .option('--out <file.zip>', 'where to write it (default ~/quox-evidence/<conversation>-<timestamp>.zip)')
    .option('--json', 'print the result as JSON')
    .action(async (conversation, options) => {
      auth.requireAuth();
      const corr = conversation || await newestConversationId(client);
      if (!corr) throw new Error('No conversation to export: pass a conversation id (`quox conversation list`).');
      const r = await exportConversationBundle({ client, corr, out: options.out });
      const failed = r.verify.checks.filter((c) => !c.ok);
      if (options.json || program.opts().output === 'json') {
        console.log(JSON.stringify({ path: r.path, conversation: r.corr, bytes: r.bytes, envelopes: r.envelopes, receipts: r.receipts, verified: r.verify.ok, failed_checks: failed }, null, 2));
      } else {
        console.log(`${r.verify.ok ? chalk.green('Evidence bundle written') : chalk.red('Evidence bundle written but FAILED verification')}: ${r.path}`);
        console.log(`  conversation ${r.corr} | ${r.envelopes} envelopes | ${r.receipts} WARD receipts | ${r.bytes} bytes`);
        console.log(`  verify offline: quox evidence verify ${r.path}`);
        for (const c of failed) console.log(chalk.red(`  FAILED ${c.name}: ${c.detail || ''}`));
      }
      if (!r.verify.ok) process.exitCode = 1;
    });

  evidence
    .command('verify')
    .description('Verify an evidence bundle zip offline: file hashes, envelope list hash, counts and the Ed25519 signature (no network)')
    .argument('<file.zip>', 'a bundle from `quox evidence bundle`')
    .option('--json', 'print the result as JSON')
    .option('--keyset <file>', 'a signed key set (quox-keyset JSON): the signer must resolve by key id in it (needs --root)')
    .option('--root <public key>', 'the key set root public key, pinned out of band (base64url, base64 or a PEM file)')
    .action(async (file, options) => {
      let bytes;
      try { bytes = fs.readFileSync(file); } catch (e) { throw new Error(`Cannot read ${file}: ${e.message}`); }
      const trust = loadOfflineTrust({ keyset: options.keyset, root: options.root });
      const v = await verifyEvidenceBundle(bytes, { trust });
      if (options.json || program.opts().output === 'json') {
        console.log(JSON.stringify({ file, verified: v.ok, checks: v.checks, counts: v.manifest?.counts || null, conversation: v.manifest?.corr || null, key_id: v.signature?.key_id || null, keyset: v.keyset }, null, 2));
      } else {
        for (const c of v.checks) console.log(`  ${c.ok ? chalk.green('PASS') : chalk.red('FAIL')} ${c.name}${c.detail ? ` (${c.detail})` : ''}`);
        const m = v.manifest;
        console.log(v.ok
          ? chalk.green(`VERIFIED: ${m.counts.envelopes} envelopes, ${m.counts.ward_receipts} WARD receipts, conversation ${m.corr}, signed by ${v.signature.key_id}`)
          : chalk.red('NOT VERIFIED: this bundle was altered or is not a Quox evidence bundle.'));
        if (v.keyset === 'not configured') console.log(keysetLine({ keyset: v.keyset }));
      }
      if (!v.ok) process.exitCode = 1;
    });
}
