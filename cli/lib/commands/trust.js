/**
 * quox trust audit ... : the trust-layer self-audit (TRUST-LAYER AUDITUS-A).
 *
 * quox trust audit [--json]                     run every trust-layer check now, score it, store it, witness it
 *                                               (at most once a minute per org: inside that, the latest run is reused)
 * quox trust audit history [--limit N] [--json] this org's past runs
 *
 * Backend: services/collector/lib/trustAudit/ (POST /api/trust/audit, GET /api/trust/audit/runs). The org is the
 * signed-in org, derived server-side. Each run is stored org-scoped and WARD-witnessed (quox.trust.audit).
 *
 * Statuses: pass, pinned (covered by a named regression test, not probed live; counts as a pass), fail, error
 * (could not check: never counted as a pass), not_built (a later phase builds it; excluded from the score).
 * Exit code 2 when any scored check failed or errored.
 *
 * TRUST-LAYER P1 (same group):
 *   quox trust ward-format show | set <0.1|0.2>          ward.chain_hash_version (set: human instance admin)
 *   quox trust keys list [--root <pub>] [--file <f>]     verify the served (or a local) key set against a pinned root; list keys
 *   quox trust keys config show | set --path --root      instance admin: the collector key set config
 *   quox trust keys build-set --keys --root-priv --out   LOCAL operator tool: build and sign a key set
 * Exit code 2 when a key set did not verify.
 *
 * TRUST-LAYER P2 (same group, instance admin):
 *   quox trust signer mode show | set <local|signer>     trust.signer_mode (set: human instance admin; signer is refused
 *                                                        unless a verified key set and a ready signer key per purpose exist)
 *   quox trust signer status                             trust.signer_mode, signer reachability, key ids per purpose,
 *                                                        last sign per purpose, refusals in 24h, sign log vs WARD tips
 *   quox trust signer log [--purpose] [--since] [--limit]  the signer's append-only sign log (signed and refused)
 * Exit code 2 on a forgery alarm, an unreachable signer in signer mode, or a log that cannot be read.
 *
 * TRUST-LAYER-PQC (same group): OpenTimestamps anchors, hash-only (SHA-256 + Bitcoin proof of work, no signature)
 *   quox trust anchors [--json]                          per chain: latest tip seq, whether it holds an OTS proof, totals
 *   quox trust anchor-export <tip_id> [--out <file>]     write the tip's stored (pending) .ots proof and print the
 *                                                        reference-client recipe: ots upgrade, then ots verify -d <hash>
 *   quox trust anchor-backfill [--json]                  instance admin, one-off: anchor the latest tip of every chain
 *                                                        that has no proof yet; exit 2 when any chain failed
 */

import { resolveEndpoint } from '../api/endpoints.js';
import { formatOutput } from '../core/output.js';
import { line as glyphLine } from '../core/quoxglyph.js';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { trustCore, parseRootPublicKey, buildKeysetFile } from '../trust/offline.js';

const GLYPH = { pass: '✔', pinned: '✔', fail: '✖', error: '⚠', not_built: '○' };

function tally(counts = {}) {
  const passed = (counts.pass || 0) + (counts.pinned || 0);
  const scored = passed + (counts.fail || 0) + (counts.error || 0);
  return { passed, scored, notBuilt: counts.not_built || 0, failed: (counts.fail || 0) + (counts.error || 0) };
}

/** `Ⓠ TRUST │ audit │ N/M pass · K not built ✔|✖` */
export function announceLine(run) {
  const t = tally(run.counts);
  return glyphLine('trust', 'audit', {
    result: `${t.passed}/${t.scored} pass · ${t.notBuilt} not built`,
    status: t.failed === 0 && t.scored > 0 ? 'ok' : 'fail',
  });
}

const pad = (s, n) => String(s).padEnd(n);

export function formatAuditRun(run) {
  const results = Array.isArray(run.results) ? run.results : [];
  const idW = Math.max(5, ...results.map((r) => String(r.id).length));
  const lines = [];
  for (const r of results) {
    const tag = r.scope === 'engine' ? ' (engine, throwaway keys, not scored)' : r.status === 'pinned' ? ' (pinned)' : '';
    lines.push(`${GLYPH[r.status] || '?'} ${pad(r.id, idW)}  ${pad(r.phase || '', 4)} ${r.detail || ''}${tag}`);
  }
  const c = run.counts || {};
  const t = tally(c);
  lines.push('');
  const scoreText = run.score === null || run.score === undefined || t.scored === 0
    ? 'Score: no checks scored'
    : `Score: ${t.passed}/${t.scored} (${Math.round(run.score * 100)}%)`;
  lines.push(`${scoreText} · ${c.fail || 0} fail · ${c.error || 0} error · ${c.pinned || 0} pinned · ${t.notBuilt} not built (excluded)`);
  if (run.ward_entry_id) {
    lines.push(`Run ${run.run_id} · WARD entry ${run.ward_entry_id}`);
  } else {
    const why = run.evidence && run.evidence.reason ? run.evidence.reason : 'no WARD entry';
    lines.push(`Run ${run.run_id} · NOT witnessed in WARD (${why})`);
  }
  return lines;
}

export function registerTrustCommands(program, ctx) {
  const { client, auth } = ctx;
  const wantsJson = (opts) => Boolean(opts.json || program.opts().json || program.opts().output === 'json');

  const trust = program
    .command('trust')
    .description('Trust layer: self-audit (audit), WARD chain hash format (ward-format), the signed key set (keys), OpenTimestamps anchors (anchors)');

  registerTrustKeysAndFormat(trust, program, ctx);
  registerTrustSigner(trust, program, ctx);
  registerTrustAnchors(trust, program, ctx);

  const audit = trust
    .command('audit')
    .description('Run every trust-layer check now (stored for your org, WARD-witnessed)')
    .option('--json', 'print the run as JSON')
    .action(async (opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('trust.audit.run');
      const data = await client.post(ep.path, { service: ep.service, body: {} });
      const run = data.run || data;
      if (wantsJson(opts)) {
        console.log(JSON.stringify(run, null, 2));
      } else {
        for (const l of formatAuditRun(run)) console.log(l);
        if (data.reused) {
          // Per-org cooldown: the collector answered its latest stored run; nothing new was stored or witnessed.
          console.log(`latest run from ${data.age_seconds} s ago reused; next run allowed at ${data.next_allowed_at}`);
        }
        console.log(announceLine(run));
      }
      if (tally(run.counts).failed > 0) process.exitCode = 2;
    });

  audit
    .command('history')
    .description('List this org\'s past trust audit runs')
    .option('--limit <n>', 'how many runs (default 20, max 100)')
    .option('--json', 'print the runs as JSON')
    .action(async (opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('trust.audit.runs');
      const query = opts.limit ? { limit: opts.limit } : undefined;
      const data = await client.get(ep.path, { service: ep.service, ...(query ? { query } : {}) });
      const runs = data.runs || [];
      if (wantsJson(opts)) {
        console.log(JSON.stringify(runs, null, 2));
        return;
      }
      const rows = runs.map((r) => {
        const t = tally(r.counts);
        return {
          run_id: r.run_id,
          started_at: r.started_at,
          pass: `${t.passed}/${t.scored}`,
          fail: (r.counts && r.counts.fail) || 0,
          error: (r.counts && r.counts.error) || 0,
          not_built: t.notBuilt,
          ward_entry_id: r.ward_entry_id || 'not witnessed',
        };
      });
      formatOutput({
        columns: ['run_id', 'started_at', 'pass', 'fail', 'error', 'not_built', 'ward_entry_id'],
        headers: ['Run', 'Started', 'Pass', 'Fail', 'Error', 'Not built', 'WARD entry'],
        rows,
      }, { format: 'table', emptyMessage: 'No trust audit runs yet. Run: quox trust audit' });
    });
}

// ---------------------------------------------------------------------------
// TRUST-LAYER P1: ward-format and keys
// ---------------------------------------------------------------------------

class TrustFail extends Error {}

const padRows = (rows) => {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows.map((r) => r.map((c, i) => String(c).padEnd(w[i])).join('  ').trimEnd());
};

/**
 * TRUST-LAYER P1 verbs on the shared `quox trust` group: ward-format show|set, keys list|config show|config set|build-set.
 * ward-format and keys config are plain groups (no action of their own), so every runnable verb is a leaf the chat
 * policy covers by row.
 */
function registerTrustKeysAndFormat(trust, program, ctx) {
  const { client, auth } = ctx;
  const jsonOut = () => program.opts().output === 'json';
  const fail = (verb, ep, err) => {
    const status = err && (err.status ?? err.statusCode);
    const body = err && (err.body || err.data);
    const detail = (body && (body.error || body.detail)) || (err && err.message) || String(err);
    return new TrustFail(`quox trust ${verb}: ${ep.method} ${ep.path} failed${status ? ` with HTTP ${status}` : ''}: ${detail}`);
  };

  // ---- ward-format --------------------------------------------------------
  const wardFormat = trust
    .command('ward-format')
    .description('The WARD chain hash format new entries are written in (ward.chain_hash_version): show, set')
    .addHelpText('after', '\nExample:  quox trust ward-format show\n          quox trust ward-format set 0.2');

  async function showWardFormat() {
    auth.requireAuth();
    const ep = resolveEndpoint('trust.wardformat.get');
    let data;
    try { data = await client.get(ep.path, { service: ep.service }); } catch (err) { throw fail('ward-format', ep, err); }
    if (!data || data.success === false || typeof data.value !== 'string') {
      throw new TrustFail(`quox trust ward-format: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'no value'}`);
    }
    if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
    // A collector that reports the chain (effective_version present, even null) is the truth; an older one only has the setting.
    if ('effective_version' in data) {
      const eff = data.effective_version || 'unknown';
      console.log(glyphLine('quox', 'trust ward-format', { result: `${data.value} (${data.source}) · effective ${eff}`, status: data.setting_has_effect === false || !data.effective_version ? 'warn' : 'ok' }));
      console.log(`ward.chain_hash_version = ${data.value} (${data.source})`);
      console.log(data.effective_version
        ? `effective: ${data.effective_version} on chain ${data.chain_id}${data.chain_has_v02 ? ' (it already holds a v0.2 entry)' : ''}`
        : 'effective: unknown (the WARD chain could not be read)');
      if (data.setting_has_effect === false) {
        console.log(`New WARD entries are written as v0.2. The setting ${data.value} has no effect on a chain that already holds v0.2: a chain never goes back to 0.1.`);
      } else if (data.effective_version === '0.2') {
        console.log('New WARD entries use the SPEC v0.2 canonical JSON chain hash. Older v0.1 entries keep verifying; a chain never goes back to 0.1.');
      } else if (data.effective_version === '0.1') {
        console.log('New WARD entries use the v0.1 pipe chain hash. An instance admin moves to v0.2 with: quox trust ward-format set 0.2');
      } else if (data.note) {
        console.log(data.note);
      }
      return;
    }
    console.log(glyphLine('quox', 'trust ward-format', { result: `${data.value} (${data.source})`, status: 'ok' }));
    console.log(`ward.chain_hash_version = ${data.value} (${data.source})`);
    console.log(data.value === '0.2'
      ? 'New WARD entries use the SPEC v0.2 canonical JSON chain hash. Older v0.1 entries keep verifying; a chain never goes back to 0.1.'
      : 'New WARD entries use the v0.1 pipe chain hash. An instance admin moves to v0.2 with: quox trust ward-format set 0.2');
  }

  wardFormat
    .command('show')
    .description('Show ward.chain_hash_version and where the value comes from')
    .addHelpText('after', '\nExample:  quox trust ward-format show')
    .action(async () => showWardFormat());

  wardFormat
    .command('set')
    .description('Set ward.chain_hash_version (human instance admin). 0.2 closes the v0.1 delimiter-injection gap; existing entries are never rehashed')
    .argument('<version>', '0.1 or 0.2')
    .addHelpText('after', '\nExample:  quox trust ward-format set 0.2')
    .action(async (version) => {
      if (version !== '0.1' && version !== '0.2') throw new TrustFail('quox trust ward-format set: the version must be 0.1 or 0.2');
      auth.requireAuth();
      const ep = resolveEndpoint('trust.wardformat.set');
      let data;
      try { data = await client.put(ep.path, { service: ep.service, body: { version } }); } catch (err) { throw fail('ward-format set', ep, err); }
      if (!data || data.success === false) {
        throw new TrustFail(`quox trust ward-format set: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'no body'}`);
      }
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('quox', 'trust ward-format set', { result: `${data.old_value || 'default'} -> ${data.value}`, status: 'ok' }));
      if (data.note) console.log(data.note);
    });

  // ---- keys ---------------------------------------------------------------
  const keys = trust
    .command('keys')
    .description('The signed key set: list (and verify) it, configure it on the collector, or build one locally');

  keys
    .command('list')
    .description('Fetch the served key set (or read --file), verify its signature against --root, and list each key: id, purposes, window, status')
    .option('--root <public key>', 'the root public key pinned out of band (base64url, base64 or a PEM file). Without it the set signature is NOT checked')
    .option('--file <keyset.json>', 'read a local key set file instead of the collector\'s /.well-known/quox-keyset.json')
    .addHelpText('after', '\nExample:  quox trust keys list --root root.pub.pem')
    .action(async (options) => {
      let doc;
      let source;
      if (options.file) {
        try { doc = trustCore.parseJcsJson(readFileSync(options.file, 'utf-8')); } catch (err) { throw new TrustFail(`quox trust keys list: ${options.file} is not a strict JSON key set: ${err.message}`); }
        source = options.file;
      } else {
        const ep = resolveEndpoint('trust.keyset.get');
        try { doc = await client.get(ep.path, { service: ep.service }); } catch (err) {
          const status = err && (err.status ?? err.statusCode);
          if (status === 404) {
            // No key set served is a normal state, not a failure (matches `keys config show`).
            const guidance = 'an instance admin sets one with: quox trust keys config set --path <file> --root <public key>';
            if (jsonOut()) {
              console.log(JSON.stringify({ configured: false, keys: [], source: ep.path, detail: trustCore.KEYSET_NOT_CONFIGURED, guidance }, null, 2));
              return;
            }
            console.log(glyphLine('quox', 'trust keys list', { result: 'not configured', status: 'warn' }));
            console.log(`${trustCore.KEYSET_NOT_CONFIGURED}: ${ep.method} ${ep.path} returned HTTP 404 on this instance (${guidance}).`);
            return;
          }
          throw fail('keys list', ep, err);
        }
        source = ep.path;
      }
      let verified = null; // null = not checked
      let root = null;
      let ks;
      try {
        ks = trustCore.parseKeyset(doc);
        if (options.root) {
          root = trustCore.pinnedRootFromPublicKey(parseRootPublicKey(options.root));
          trustCore.verifyKeyset(doc, { pinnedRoots: [root] });
          verified = true;
        }
      } catch (err) {
        verified = false;
        const code = err && err.code ? err.code : 'KEYSET_INVALID';
        if (jsonOut()) console.log(JSON.stringify({ source, verified: false, code, detail: err.message }, null, 2));
        else {
          console.log(glyphLine('quox', 'trust keys list', { result: code, status: 'error' }));
          console.log(`set signature: FAILED (${code}): ${err.message}`);
        }
        process.exitCode = 2;
        return;
      }
      const rows = trustCore.describeKeys(ks);
      if (jsonOut()) {
        console.log(JSON.stringify({ source, verified, root_key_id: root ? root.key_id : null, issuer: ks.issuer, seq: ks.seq, issued_at: ks.issued_at, keys: rows }, null, 2));
        return;
      }
      console.log(glyphLine('quox', 'trust keys list', { result: `${rows.length} ${rows.length === 1 ? 'key' : 'keys'} · seq ${ks.seq}`, status: verified ? 'ok' : 'warn' }));
      console.log(verified
        ? `set signature: VERIFIED against root ${root.key_id}`
        : 'set signature: NOT VERIFIED (no --root given). Pin the root out of band and pass --root <public key>; until then these keys are a claim, not a trust anchor.');
      console.log(`issuer ${ks.issuer}   seq ${ks.seq}   issued ${ks.issued_at}   source ${source}`);
      const table = [['KEY ID', 'PURPOSES', 'NOT BEFORE', 'NOT AFTER', 'STATUS']];
      for (const k of rows) table.push([k.key_id, k.purposes.join(','), k.not_before, k.not_after || '-', k.status === 'revoked' ? `revoked ${k.revoked_at}${k.revocation_reason ? ` (${k.revocation_reason})` : ''}` : k.status]);
      console.log(padRows(table).join('\n'));
    });

  const config = keys
    .command('config')
    .description('Instance admin: the collector key set config (trust.keyset_path + trust.root_public_key): show, set');

  async function showConfig() {
    auth.requireAuth();
    const ep = resolveEndpoint('trust.keysetconfig.get');
    let data;
    try { data = await client.get(ep.path, { service: ep.service }); } catch (err) { throw fail('keys config', ep, err); }
    if (!data || data.success === false) throw new TrustFail(`quox trust keys config: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'no body'}`);
    if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
    if (data.keyset !== 'configured') {
      console.log(glyphLine('quox', 'trust keys config', { result: 'not configured', status: 'warn' }));
      console.log(`${trustCore.KEYSET_NOT_CONFIGURED}: every verifier uses the single pinned WARD key.`);
      return;
    }
    console.log(glyphLine('quox', 'trust keys config', { result: data.ok ? `configured · seq ${data.seq}` : `configured but ${data.code}`, status: data.ok ? 'ok' : 'error' }));
    console.log(`path ${data.path}`);
    console.log(data.ok ? `verified against root ${data.root_key_id}, issuer ${data.issuer}, seq ${data.seq}` : `does NOT verify: ${data.code}: ${data.detail || ''}. Signed artifacts fail with this code until it is fixed.`);
    if (!data.ok) process.exitCode = 2;
  }

  config
    .command('show')
    .description('Instance admin: is a key set configured on the collector, and did it verify')
    .addHelpText('after', '\nExample:  quox trust keys config show')
    .action(async () => showConfig());

  config
    .command('set')
    .description('Instance admin: point the collector at a signed key set file (refused unless it verifies against --root now)')
    .requiredOption('--path <file>', 'the key set file path INSIDE the collector')
    .requiredOption('--root <public key>', 'the root public key (base64url, base64 or a PEM file)')
    .addHelpText('after', '\nExample:  quox trust keys config set --path /var/lib/quox/trust/keyset.json --root root.pub.pem')
    .action(async (options) => {
      let root;
      try { root = parseRootPublicKey(options.root); } catch (err) { throw new TrustFail(`quox trust keys config set: --root: ${err.message}`); }
      auth.requireAuth();
      const ep = resolveEndpoint('trust.keysetconfig.set');
      let data;
      try { data = await client.put(ep.path, { service: ep.service, body: { path: options.path, root_public_key: root } }); } catch (err) { throw fail('keys config set', ep, err); }
      if (!data || data.success === false) throw new TrustFail(`quox trust keys config set: ${ep.method} ${ep.path} returned an error body: ${(data && (data.error || data.detail)) || 'no body'}`);
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('quox', 'trust keys config set', { result: `seq ${data.seq} · root ${data.root_key_id}`, status: 'ok' }));
      console.log(`Every verifier on this collector now resolves key ids in ${data.path} (${(data.keys || []).length} keys).`);
    });

  keys
    .command('build-set')
    .description('LOCAL operator tool: build and sign a key set from public key descriptors (*.json in --keys) and a root private key you supply. Nothing is sent anywhere')
    .requiredOption('--keys <dir>', 'directory of key descriptors: {public_key|public_key_pem|public_key_file, purposes, not_before, not_after, status, revoked_at, revocation_reason}')
    .requiredOption('--root-priv <file>', 'the ROOT private key (Ed25519 PEM). Read only to sign; never written, printed or sent')
    .requiredOption('--out <file>', 'where to write the signed key set')
    .option('--issuer <id>', 'issuer, e.g. quox:org/<org>', 'quox:org/quox')
    .option('--seq <n>', 'set sequence number; must be higher than any set verifiers have seen', '1')
    .option('--issued-at <time>', 'RFC 3339 UTC issue time (default now)')
    .addHelpText('after', '\nExample:  quox trust keys build-set --keys ./keys --root-priv /secure/root.pem --out keyset.json --seq 2')
    .action(async (options) => {
      const seq = Number(options.seq);
      if (!Number.isSafeInteger(seq) || seq < 0) throw new TrustFail('quox trust keys build-set: --seq must be a non-negative integer');
      if (!existsSync(options.rootPriv)) throw new TrustFail(`quox trust keys build-set: --root-priv ${options.rootPriv} does not exist`);
      const issuedAt = options.issuedAt || new Date().toISOString();
      let built;
      try {
        built = buildKeysetFile({ keysDir: options.keys, rootPrivFile: options.rootPriv, out: options.out, issuer: options.issuer, seq, issuedAt });
      } catch (err) {
        throw new TrustFail(`quox trust keys build-set: ${err.message}`);
      }
      const { doc, root } = built;
      if (jsonOut()) { console.log(JSON.stringify({ out: options.out, root_key_id: root.key_id, root_public_key: root.public_key, seq: doc.seq, keys: trustCore.describeKeys(doc) }, null, 2)); return; }
      console.log(glyphLine('quox', 'trust keys build-set', { result: `${doc.keys.length} keys · seq ${doc.seq}`, status: 'ok' }));
      console.log(`Wrote ${options.out}, signed by root ${root.key_id} (verified before writing).`);
      console.log(`Root public key (pin this out of band): ${root.public_key}`);
      for (const k of trustCore.describeKeys(doc)) console.log(`  ${k.key_id}  ${k.status}  ${k.purposes.join(',')}`);
    });
}

// ---------------------------------------------------------------------------
// TRUST-LAYER P2: signer status and log
// ---------------------------------------------------------------------------

const SIGNER_STATE_GLYPH = { ok: 'ok', not_configured: 'warn', degraded: 'warn', unreachable: 'error', log_unreadable: 'error', forgery_alarm: 'error' };

/** Human lines for `quox trust signer status`. Pure (tested). */
export function formatSignerStatus(d) {
  const lines = [];
  lines.push(`trust.signer_mode = ${d.mode} (${d.source})`);
  lines.push(d.detail || '');
  if (d.mode !== 'signer') {
    lines.push('The boundary is off: an instance admin turns it on by setting trust.signer_mode to signer once quox-signer holds the keys.');
    return lines;
  }
  lines.push(`signer ${d.signer_url || '?'} · ${d.reachable ? 'reachable' : 'NOT reachable'} · service key ${d.service_key_configured ? 'set' : 'NOT set'}`);
  if (d.purposes) {
    const table = [['PURPOSE', 'STATE', 'KEY ID', 'LAST SIGN']];
    for (const [p, v] of Object.entries(d.purposes)) table.push([p, v.state, v.key_id || '-', (d.last_sign && d.last_sign[p]) || '-']);
    for (const p of d.reserved || []) table.push([p, 'reserved', '-', '-']);
    lines.push(...padRows(table));
  }
  if (d.refusals_24h) {
    const reasons = Object.entries(d.refusals_24h.by_reason || {}).map(([k, v]) => `${k} ${v}`).join(', ');
    lines.push(`refusals in 24h: ${d.refusals_24h.total}${reasons ? ` (${reasons})` : ''}`);
  }
  const c = d.consistency;
  if (c && c.state === 'unavailable') lines.push(`log vs tips: not checked (${c.detail})`);
  else if (c) {
    lines.push(`log vs tips since ${c.window_from}: ${c.state} · ${c.checked} checked · ${c.matched} matched · ${c.unlogged_total} with no log line · ${c.other_key} other key · ${c.unsigned} unsigned`);
    for (const u of c.unlogged || []) lines.push(`  NO LOG LINE: tip seq ${u.tip_seq} key ${u.key_id} at ${u.created_at}`);
  }
  if (d.tips) lines.push(`tips via the signer since boot: ${d.tips.signed} signed, ${d.tips.unsigned} left unsigned, ${d.tips.pending} pending${d.tips.lastError ? ` (last error: ${d.tips.lastError})` : ''}`);
  return lines;
}

function registerTrustSigner(trust, program, ctx) {
  const { client, auth } = ctx;
  const jsonOut = () => Boolean(program.opts().json || program.opts().output === 'json');
  const fail = (verb, ep, err) => {
    const status = err && (err.status ?? err.statusCode);
    const body = err && (err.body || err.data);
    const detail = (body && (body.detail || body.error)) || (err && err.message) || String(err);
    return new TrustFail(`quox trust ${verb}: ${ep.method} ${ep.path} failed${status ? ` with HTTP ${status}` : ''}: ${detail}`);
  };

  const signer = trust
    .command('signer')
    .description('Instance admin: the signer boundary (trust.signer_mode, quox-signer): mode, status, log');

  // ---- mode (plain group: every runnable verb is a leaf with its own policy row) ----
  const mode = signer
    .command('mode')
    .description('Where signatures are made (trust.signer_mode): show, set')
    .addHelpText('after', '\nExample:  quox trust signer mode show\n          quox trust signer mode set signer');

  mode
    .command('show')
    .description('Show trust.signer_mode (local or signer) and where the value comes from')
    .addHelpText('after', '\nExample:  quox trust signer mode show')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('trust.signermode.get');
      let data;
      try { data = await client.get(ep.path, { service: ep.service }); } catch (err) { throw fail('signer mode', ep, err); }
      if (!data || data.success === false || typeof data.value !== 'string') {
        throw new TrustFail(`quox trust signer mode: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'no value'}`);
      }
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('quox', 'trust signer mode', { result: `${data.value} (${data.source})`, status: 'ok' }));
      console.log(`trust.signer_mode = ${data.value} (${data.source})`);
      console.log(data.value === 'signer'
        ? 'The collector holds no private key: tips, VOLT bundles and reports are signed by quox-signer, or left unsigned with the reason.'
        : 'The collector signs with its own key file (as before P2). An instance admin turns the boundary on with: quox trust signer mode set signer');
    });

  mode
    .command('set')
    .description('Set trust.signer_mode (human instance admin). signer is refused unless a verified key set and a ready signer key per purpose exist; local always works')
    .argument('<mode>', 'local or signer')
    .addHelpText('after', '\nExample:  quox trust signer mode set signer')
    .action(async (value) => {
      if (value !== 'local' && value !== 'signer') throw new TrustFail('quox trust signer mode set: the mode must be local or signer');
      auth.requireAuth();
      const ep = resolveEndpoint('trust.signermode.set');
      let data;
      try { data = await client.put(ep.path, { service: ep.service, body: { mode: value } }); } catch (err) { process.exitCode = 2; throw fail('signer mode set', ep, err); }
      if (!data || data.success === false) {
        process.exitCode = 2;
        throw new TrustFail(`quox trust signer mode set: ${ep.method} ${ep.path} refused: ${(data && (data.detail || data.error)) || 'no body'}`);
      }
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('quox', 'trust signer mode set', { result: `${data.old_value || 'default'} -> ${data.value}`, status: 'ok' }));
      if (data.note) console.log(data.note);
    });

  signer
    .command('status')
    .description('Instance admin: signer mode, whether quox-signer answers, key ids per purpose, last sign, refusals in 24h, and its sign log checked against WARD tips')
    .option('--json', 'print the status as JSON')
    .addHelpText('after', '\nExample:  quox trust signer status')
    .action(async (opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('trust.signer.status');
      let data;
      try { data = await client.get(ep.path, { service: ep.service }); } catch (err) { throw fail('signer status', ep, err); }
      if (!data || data.success === false || typeof data.state !== 'string') {
        throw new TrustFail(`quox trust signer status: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'no state'}`);
      }
      if (opts.json || jsonOut()) console.log(JSON.stringify(data, null, 2));
      else {
        console.log(glyphLine('quox', 'trust signer status', { result: `${data.mode} · ${data.state}`, status: SIGNER_STATE_GLYPH[data.state] || 'warn' }));
        for (const l of formatSignerStatus(data)) console.log(l);
      }
      if (['forgery_alarm', 'unreachable', 'log_unreadable'].includes(data.state)) process.exitCode = 2;
    });

  signer
    .command('log')
    .description('Instance admin: read the signer\'s append-only sign log (every request, signed or refused: digest, purpose, caller, key id, result)')
    .option('--purpose <purpose>', 'only this purpose (ward-tip, volt-bundle, report, approval)')
    .option('--since <time>', 'only lines at or after this RFC 3339 time')
    .option('--limit <n>', 'how many of the newest lines (default 200, max 1000)')
    .option('--json', 'print the lines as JSON')
    .addHelpText('after', '\nExample:  quox trust signer log --purpose ward-tip --since 2026-11-21T00:00:00Z')
    .action(async (opts) => {
      if (opts.since && !Number.isFinite(Date.parse(opts.since))) throw new TrustFail('quox trust signer log: --since must be an RFC 3339 time');
      auth.requireAuth();
      const ep = resolveEndpoint('trust.signer.log');
      const query = {};
      if (opts.purpose) query.purpose = opts.purpose;
      if (opts.since) query.since = opts.since;
      if (opts.limit) query.limit = opts.limit;
      let data;
      try { data = await client.get(ep.path, { service: ep.service, ...(Object.keys(query).length ? { query } : {}) }); } catch (err) {
        // The boundary switched off (trust.signer_mode local, no signer key) is a normal state with
        // no sign log, not a failure (matches `signer status`). Only that exact 503 is mapped: the
        // same code in signer mode is a real fault and still exits 2.
        const status = err && (err.status ?? err.statusCode);
        const body = err && (err.body || err.data);
        if (status === 503 && body && body.error === 'signer_not_configured' && body.mode === 'local') {
          const note = 'trust.signer_mode is local: the collector signs with its own key file, as before P2. The signer boundary is not in use, so there is no sign log.';
          const guidance = 'An instance admin turns it on by setting trust.signer_mode to signer once quox-signer holds the keys: quox trust signer mode set signer';
          if (opts.json || jsonOut()) {
            console.log(JSON.stringify({ success: true, boundary: 'off', signer_mode: 'local', entries: [], note, guidance, server: body }, null, 2));
            return;
          }
          console.log(glyphLine('quox', 'trust signer log', { result: 'boundary off', status: 'warn' }));
          console.log(note);
          console.log(guidance);
          return;
        }
        process.exitCode = 2;
        throw fail('signer log', ep, err);
      }
      if (!data || data.success === false || !Array.isArray(data.entries)) {
        process.exitCode = 2;
        throw new TrustFail(`quox trust signer log: ${ep.method} ${ep.path} returned an error body: ${(data && (data.detail || data.error)) || 'no entries'}`);
      }
      if (opts.json || jsonOut()) { console.log(JSON.stringify(data.entries, null, 2)); return; }
      const signed = data.entries.filter((e) => e.result === 'signed').length;
      console.log(glyphLine('quox', 'trust signer log', { result: `${data.entries.length} lines · ${signed} signed · ${data.entries.length - signed} refused`, status: 'ok' }));
      formatOutput({
        columns: ['ts', 'purpose', 'caller', 'result', 'reason', 'key_id', 'digest'],
        headers: ['Time', 'Purpose', 'Caller', 'Result', 'Reason', 'Key id', 'Digest'],
        rows: data.entries.map((e) => ({ ...e, caller: e.caller || '-', reason: e.reason || '-', key_id: e.key_id || '-', digest: e.digest ? e.digest.slice(0, 16) : '-' })),
      }, { format: 'table', emptyMessage: 'The sign log has no lines for that filter.' });
      if (data.truncated) console.log('(older lines are outside the read window)');
    });
}

// ---------------------------------------------------------------------------
// TRUST-LAYER-PQC: OpenTimestamps anchors
// ---------------------------------------------------------------------------

// Standard .ots header: magic, major version 1, sha256 file-hash op; the 32-byte digest follows.
const OTS_HEADER = Buffer.concat([
  Buffer.from('004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294', 'hex'),
  Buffer.from([0x01, 0x08]),
]);

/** True when the .ots bytes start with the standard header followed by exactly this digest (no parsing beyond that). */
export function otsCommitsTo(bytes, hexHash) {
  if (!Buffer.isBuffer(bytes) || typeof hexHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hexHash)) return false;
  const want = Buffer.concat([OTS_HEADER, Buffer.from(hexHash, 'hex')]);
  return bytes.length > want.length && bytes.subarray(0, want.length).equals(want);
}

/**
 * anchors, anchor-export, anchor-backfill: leaves directly on `quox trust` so each is one policy row.
 */
function registerTrustAnchors(trust, program, ctx) {
  const { client, auth } = ctx;
  const jsonOut = () => Boolean(program.opts().json || program.opts().output === 'json');
  const fail = (verb, ep, err) => {
    const status = err && (err.status ?? err.statusCode);
    const body = err && (err.body || err.data);
    const detail = (body && (body.error || body.detail)) || (err && err.message) || String(err);
    return new TrustFail(`quox trust ${verb}: ${ep.method} ${ep.path} failed${status ? ` with HTTP ${status}` : ''}: ${detail}`);
  };

  trust
    .command('anchors')
    .description('OpenTimestamps anchors (hash-only, Bitcoin proof of work): per WARD chain, the latest tip and whether it holds a proof')
    .option('--json', 'print the chains and totals as JSON')
    .addHelpText('after', '\nExample:  quox trust anchors')
    .action(async (opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('trust.anchors.list');
      let data;
      try { data = await client.get(ep.path, { service: ep.service }); } catch (err) { throw fail('anchors', ep, err); }
      if (!data || data.ok === false || !Array.isArray(data.chains)) {
        throw new TrustFail(`quox trust anchors: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'no chains'}`);
      }
      if (opts.json || jsonOut()) { console.log(JSON.stringify({ chains: data.chains, totals: data.totals }, null, 2)); return; }
      const t = data.totals || {};
      const anchored = t.with_ots ?? data.chains.filter((c) => c.has_ots).length;
      const total = t.chains ?? data.chains.length;
      // quox#2106: a newest tip whose sinks are still running reads 'publishing' (proof seconds away), not 'no'.
      const publishing = t.publishing ?? data.chains.filter((c) => c.state === 'publishing').length;
      const pubNote = publishing > 0 ? `, ${publishing} publishing` : '';
      console.log(glyphLine('quox', 'trust anchors', { result: `${anchored} of ${total} chains anchored${pubNote}`, status: anchored === total ? 'ok' : 'warn' }));
      formatOutput({
        columns: ['chain_id', 'tip_seq', 'ots', 'anchored_seq', 'tip_id'],
        headers: ['Chain', 'Latest tip', 'OTS', 'Last anchored', 'Tip id'],
        rows: data.chains.map((c) => ({
          chain_id: c.chain_id,
          tip_seq: c.tip_seq ?? '-',
          ots: c.has_ots ? 'yes' : (c.state === 'publishing' ? 'publishing' : 'no'),
          anchored_seq: c.latest_anchored ? c.latest_anchored.tip_seq : (c.has_ots ? c.tip_seq : '-'),
          tip_id: c.tip_id || '-',
        })),
      }, { format: 'table', emptyMessage: 'No WARD chains visible to this login.' });
      console.log(`${anchored} of ${total} chains anchored${pubNote} (the latest tip's hash commits to its whole chain).`);
      if (publishing > 0) console.log('publishing = the newest tip was just written and its proof is seconds away; Last anchored is the newest tip that already holds one.');
      if (anchored + publishing < total) console.log('An instance admin anchors the rest with: quox trust anchor-backfill');
    });

  trust
    .command('anchor-export')
    .description('Write a WARD tip\'s stored OpenTimestamps proof (.ots, pending) to a file and print how to upgrade and verify it with the reference client')
    .argument('<tip_id>', 'the WARD tip id (see quox trust anchors)')
    .option('--out <file>', 'where to write the .ots file (default ward-tip-<tip_id>.ots)')
    .option('--json', 'print the result as JSON')
    .addHelpText('after', '\nExample:  quox trust anchor-export tip_01ABC --out tip.ots')
    .action(async (tipId, opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('trust.anchors.export', { tipId });
      let data;
      try { data = await client.get(ep.path, { service: ep.service }); } catch (err) { process.exitCode = 2; throw fail('anchor-export', ep, err); }
      if (!data || data.ok === false || typeof data.ots !== 'string' || !data.tip_chain_hash) {
        process.exitCode = 2;
        throw new TrustFail(`quox trust anchor-export: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'no proof'}`);
      }
      const bytes = Buffer.from(data.ots, 'base64');
      if (!otsCommitsTo(bytes, data.tip_chain_hash)) {
        process.exitCode = 2;
        throw new TrustFail(`quox trust anchor-export: the stored proof for ${tipId} does not commit to its tip hash ${data.tip_chain_hash}; nothing written`);
      }
      const file = opts.out || `ward-tip-${tipId}.ots`;
      writeFileSync(file, bytes);
      if (opts.json || jsonOut()) {
        console.log(JSON.stringify({ file, tip_id: data.tip_id || tipId, chain_id: data.chain_id || null, tip_seq: data.tip_seq ?? null, tip_chain_hash: data.tip_chain_hash, bytes: bytes.length, status: 'pending' }, null, 2));
        return;
      }
      console.log(glyphLine('quox', 'trust anchor-export', { result: `${file} · ${bytes.length} bytes · pending`, status: 'ok' }));
      console.log(`Wrote the OpenTimestamps proof of tip ${data.tip_id || tipId}${data.tip_seq != null ? ` (seq ${data.tip_seq})` : ''} to ${file}.`);
      console.log('Quox stores the PENDING proof. The Bitcoin attestation is fetched at verify time by the reference client (opentimestamps-client):');
      console.log(`  ots upgrade ${file}`);
      console.log(`  ots verify -d ${data.tip_chain_hash} ${file}`);
      console.log('The proof shows this hash existed by the Bitcoin block it lands in. It carries no signature, so it says nothing about who made it.');
    });

  trust
    .command('anchor-backfill')
    .description('Instance admin, one-off: anchor the latest tip of every WARD chain that has no OpenTimestamps proof yet (only the 32-byte tip hash is sent to the calendars)')
    .option('--json', 'print the counts as JSON')
    .addHelpText('after', '\nExample:  quox trust anchor-backfill')
    .action(async (opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('trust.anchors.backfill');
      let data;
      try { data = await client.post(ep.path, { service: ep.service, body: {}, timeout: 600000 }); } catch (err) { process.exitCode = 2; throw fail('anchor-backfill', ep, err); }
      if (!data || data.ok === false || typeof data.stamped !== 'number') {
        process.exitCode = 2;
        throw new TrustFail(`quox trust anchor-backfill: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'no counts'}`);
      }
      const errors = Array.isArray(data.errors) ? data.errors : [];
      if (opts.json || jsonOut()) console.log(JSON.stringify({ chains: data.chains, stamped: data.stamped, skipped: data.skipped, failed: data.failed, errors }, null, 2));
      else {
        const counts = `${data.chains} chains · ${data.stamped} stamped · ${data.skipped} skipped · ${data.failed} failed`;
        console.log(glyphLine('quox', 'trust anchor-backfill', { result: counts, status: data.failed > 0 ? 'fail' : 'ok' }));
        console.log(counts);
        for (const e of errors) console.log(`✖ ${e.chain_id} (tip ${e.tip_id}): ${e.error}`);
        if (data.failed > errors.length) console.log(`(${data.failed - errors.length} more failures not listed)`);
      }
      if (data.failed > 0) process.exitCode = 2;
    });
}
