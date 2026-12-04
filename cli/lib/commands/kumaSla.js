/**
 * quox kuma sla ... : signed, verifiable uptime reports (NQ-KUMA-7).
 *
 * quox kuma sla [--month YYYY-MM | --from <iso> --to <iso>] [--out <file>] [--json]   generate + sign + store
 * quox kuma sla list                                                                   this org's stored reports
 * quox kuma sla verify <id|file> [--public-key <base64>]                               recompute the hash, check the signature
 *
 * `verify <id>` asks the collector, which checks against its pinned WARD key (trust anchored).
 * `verify <file>` is fully OFFLINE: it recomputes sha256 over the canonical report and checks the Ed25519
 * signature with node:crypto. Against the key embedded in the file this proves integrity only (anyone can
 * mint a keypair); pass --public-key <raw 32 byte base64 WARD key> to pin the signer yourself.
 *
 * Exit codes: 0 ok / verified, 1 error, 2 verification FAILED.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { resolveEndpoint } from '../api/endpoints.js';
import { loadOfflineTrust, verifyWithKeyset, trustFields, keysetLabel, keysetLine } from '../trust/offline.js';
import { line as glyphLine } from '../core/quoxglyph.js';

// Same canonical form as services/collector/lib/bundleSigner.js canonicalize (sorted keys, no whitespace).
export function canonicalize(val) {
  if (val === null || val === undefined) return JSON.stringify(val);
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((v) => canonicalize(v)).join(',')}]`;
  const keys = Object.keys(val).filter((k) => val[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(val[k])}`).join(',')}}`;
}

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const keyFromRaw = (b64) => {
  try {
    const raw = Buffer.from(String(b64 || ''), 'base64');
    if (raw.length !== 32) return null;
    return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
  } catch { return null; }
};

/** Offline verification of an export bundle. Mirrors kumaSlaReports.verifyBundle. */
export function verifyBundleOffline(bundle, { publicKey, trust } = {}) {
  const r = verifyBundleOfflineInner(bundle, { publicKey, trust });
  const label = keysetLabel(trust);
  return label && !r.keyset ? { ...r, keyset: label } : r;
}

function verifyBundleOfflineInner(bundle, { publicKey, trust } = {}) {
  const out = { valid: false, hash_ok: false, binding_ok: false, signature_ok: false, key_source: 'none', trust_anchored: false };
  if (!bundle || typeof bundle !== 'object' || !bundle.report || typeof bundle.report !== 'object') return { ...out, reason: 'malformed_bundle' };
  const sig = bundle.signature;
  if (!sig || !sig.signature || !sig.message) return { ...out, reason: 'missing_signature' };
  const recomputed = createHash('sha256').update(canonicalize(bundle.report), 'utf-8').digest('hex');
  out.recomputed_sha256 = recomputed;
  out.hash_ok = recomputed === bundle.report_sha256;
  if (!out.hash_ok) return { ...out, reason: 'report_hash_mismatch' };
  const r = bundle.report;
  const expected = r.period ? {
    kind: 'quox.kuma.sla.report', report_id: bundle.report_id, org_id: r.org_id,
    period_from: r.period.from, period_to: r.period.to, generated_at: r.generated_at, report_sha256: recomputed,
  } : null;
  out.binding_ok = !!expected && canonicalize(expected) === canonicalize(sig.message);
  if (!out.binding_ok) return { ...out, reason: 'signature_not_bound_to_report' };
  if (sig.sig_type !== 'ed25519') return { ...out, reason: `unverifiable_sig_type:${sig.sig_type}` };
  // TRUST-LAYER P1: --keyset <file> --root <public key>: the signer is resolved by key_id in the key set
  // (purpose report, the shared rule engine, same codes as the collector).
  if (trust && trust.configured) {
    const v = verifyWithKeyset(trust, {
      keyId: sig.key_id, purpose: 'report', sig: sig.signature,
      signedBytes: Buffer.from(canonicalize(sig.message), 'utf-8'), claimedTime: sig.signed_ts, embeddedPublicKey: sig.public_key,
    });
    Object.assign(out, trustFields(v), { keyset: 'configured' });
    out.signature_ok = v.result === 'VALID';
    if (!out.signature_ok) return { ...out, reason: v.result, ...(sig.warning ? { warning: sig.warning } : {}) };
    out.valid = true;
    out.trust_anchored = !sig.warning;
    if (sig.warning) out.warning = sig.warning;
    return out;
  }
  let key = null; let source = 'none';
  if (publicKey) { key = keyFromRaw(publicKey); source = 'pinned'; if (!key) return { ...out, reason: 'bad_public_key' }; }
  else { key = keyFromRaw(sig.public_key); source = 'embedded'; }
  if (!key) return { ...out, reason: 'no_verification_key' };
  out.key_source = source;
  try {
    out.signature_ok = cryptoVerify(null, Buffer.from(canonicalize(sig.message), 'utf-8'), key, Buffer.from(String(sig.signature), 'base64'));
  } catch (err) { return { ...out, reason: `verify_error:${err.message}` }; }
  if (!out.signature_ok) return { ...out, reason: 'signature_mismatch' };
  // FND_01M7XVFHRZ73H2DX2QTEBZVK76: the key inside the file proves integrity only; anyone can mint one.
  if (source !== 'pinned') return { ...out, reason: 'untrusted_embedded_key', ...(sig.warning ? { warning: sig.warning } : {}) };
  out.valid = true;
  out.trust_anchored = source === 'pinned' && !sig.warning;
  if (sig.warning) out.warning = sig.warning;
  return out;
}

const dur = (s) => {
  if (s === null || s === undefined) return '-';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

export function registerKumaSla(kuma, { client, auth, jsonOut, guard, KumaFail, pad }) {
  // TRUST-LAYER P1: --keyset/--root build the offline key set context (both or neither).
  const offlineTrust = (options) => {
    try { return loadOfflineTrust({ keyset: options.keyset, root: options.root }); } catch (err) { throw new KumaFail(`quox kuma sla verify: ${err.message}`); }
  };
  const slaFail = (verb, ep, err) => {
    const status = err && (err.status ?? err.statusCode);
    const msg = (err && err.message) || String(err);
    const head = `quox kuma ${verb}: ${ep.method} ${ep.path} failed${status ? ` with HTTP ${status}` : ''}`;
    if (status === 422) return new KumaFail(`${head}: Uptime Kuma is not configured for this org (add the uptime_kuma credential in the vault).`);
    if (status === 404) return new KumaFail(`${head}: not found in this org.`);
    return new KumaFail(`${head}: ${msg}`);
  };

  const sla = kuma
    .command('sla')
    .description('Signed, verifiable uptime (SLA) report from Kuma heartbeats; `sla verify <id|file>` checks one')
    .option('--month <YYYY-MM>', 'calendar month (UTC), e.g. 2026-09')
    .option('--from <iso>', 'range start (with --to)')
    .option('--to <iso>', 'range end, exclusive')
    .option('--out <file>', 'also write the signed bundle here for offline verification')
    .addHelpText('after', '\nExit codes: 0 ok, 1 error, 2 `sla verify` found the report does NOT verify.')
    .action(guard('sla', async (options) => {
      auth.requireAuth();
      if (!options.month && !(options.from && options.to)) throw new KumaFail('quox kuma sla: give --month YYYY-MM, or both --from and --to.');
      const ep = resolveEndpoint('mon.kuma.sla.create');
      const body = options.month ? { month: options.month } : { from: options.from, to: options.to };
      let data;
      try { data = await client.post(ep.path, { service: ep.service, body }); } catch (err) { throw slaFail('sla', ep, err); }
      if (!data || data.success === false || data.error || !data.report || !data.signature) {
        throw new KumaFail(`quox kuma sla: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'response had no report'}`);
      }
      if (options.out) {
        writeFileSync(options.out, `${JSON.stringify({ report_id: data.report_id, report: data.report, report_sha256: data.report_sha256, signature: data.signature }, null, 2)}\n`);
      }
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      const r = data.report; const ro = r.rollup;
      console.log(glyphLine('kuma', 'sla', { result: `${r.period.label} · ${ro.uptime_pct === null ? 'no data' : `${ro.uptime_pct}%`}`, status: ro.uptime_pct === null ? 'warn' : 'ok' }));
      console.log(`Report ${data.report_id}   sha256 ${data.report_sha256}`);
      console.log(`Period ${r.period.from} to ${r.period.effective_to}${r.period.partial ? '  (partial: the period has not ended)' : ''}`);
      const rows = [['MONITOR', 'UPTIME', 'OUTAGES', 'DOWNTIME', 'LONGEST', 'MTTR', 'MAINT', 'GAPS']];
      for (const m of r.monitors) {
        rows.push([m.name || m.monitor_id, m.status === 'no_data' ? 'no data' : `${m.uptime_pct}%`, m.outages.count, dur(m.outages.total_downtime_seconds), dur(m.outages.longest_seconds), dur(m.outages.mttr_seconds), m.beats.maintenance, m.coverage.gaps.length]);
      }
      console.log(`\n${pad(rows).join('\n')}`);
      console.log(`\nOrg: ${ro.uptime_pct === null ? 'no data' : `${ro.uptime_pct}%`} over ${ro.monitors_with_data}/${ro.monitors_total} monitors with data; ${ro.outages.count} ${ro.outages.count === 1 ? 'outage' : 'outages'}, ${dur(ro.outages.total_downtime_seconds)} down, MTTR ${dur(ro.outages.mttr_seconds)}.`);
      if (ro.monitors_no_data) console.log(`${ro.monitors_no_data} ${ro.monitors_no_data === 1 ? 'monitor has' : 'monitors have'} no heartbeats in the period: reported as no data, not as 100%.`);
      console.log(data.trust_anchored ? 'Signed with the WARD key and witnessed.' : 'WARNING: signed with an ephemeral key (no persistent WARD key on this collector): integrity only, not trust anchored.');
      console.log(`Verify:  quox kuma sla verify ${options.out || data.report_id}`);
    }));

  sla
    .command('list')
    .description('This org\'s stored SLA reports')
    .action(guard('sla list', async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.kuma.sla.list');
      let data;
      try { data = await client.get(ep.path, { service: ep.service }); } catch (err) { throw slaFail('sla list', ep, err); }
      if (!data || data.success === false || data.error || !Array.isArray(data.reports)) {
        throw new KumaFail(`quox kuma sla list: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'response had no reports array'}`);
      }
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('kuma', 'sla list', { result: `${data.reports.length} ${data.reports.length === 1 ? 'report' : 'reports'}`, status: 'ok' }));
      if (!data.reports.length) { console.log('No reports yet. Generate one: quox kuma sla --month YYYY-MM'); return; }
      const rows = [['REPORT', 'PERIOD', 'CREATED', 'SHA256']];
      for (const r of data.reports) rows.push([r.report_id, r.period, r.created_at, String(r.report_sha256).slice(0, 16)]);
      console.log(pad(rows).join('\n'));
    }));

  sla
    .command('verify')
    .description('Recompute the report hash and check the signature (id: via the collector, pinned WARD key; file: fully offline)')
    .argument('<id|file>', 'a report id from `quox kuma sla list`, or a bundle file written by `sla --out`')
    .option('--public-key <base64>', 'offline: pin this raw 32 byte Ed25519 WARD public key instead of trusting the key in the file')
    .option('--keyset <file>', 'offline: a signed key set (quox-keyset JSON); the signer is resolved by key id in it (needs --root)')
    .option('--root <public key>', 'offline: the key set root public key, pinned out of band (base64url, base64 or a PEM file)')
    .action(guard('sla verify', async (target, options) => {
      let result;
      if (existsSync(target)) {
        let bundle;
        try { bundle = JSON.parse(readFileSync(target, 'utf-8')); } catch (err) { throw new KumaFail(`quox kuma sla verify: ${target} is not valid JSON: ${err.message}`); }
        result = { report_id: bundle && bundle.report_id, mode: 'offline', ...verifyBundleOffline(bundle, { publicKey: options.publicKey, trust: offlineTrust(options) }) };
      } else {
        auth.requireAuth();
        const ep = resolveEndpoint('mon.kuma.sla.verify', { id: target });
        let data;
        try { data = await client.get(ep.path, { service: ep.service }); } catch (err) { throw slaFail('sla verify', ep, err); }
        if (!data || data.success === false || data.error || typeof data.valid !== 'boolean') {
          throw new KumaFail(`quox kuma sla verify: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'response had no verdict'}`);
        }
        result = { mode: 'collector', ...data };
      }
      if (jsonOut()) { console.log(JSON.stringify(result, null, 2)); } else {
        console.log(glyphLine('kuma', 'sla verify', { result: result.valid ? `verified (${result.mode})` : `NOT verified: ${result.reason}`, status: result.valid ? 'ok' : 'error' }));
        console.log(`hash ${result.hash_ok ? 'matches' : 'DOES NOT match'}   binding ${result.binding_ok ? 'ok' : 'FAILED'}   signature ${result.signature_ok ? 'valid' : 'INVALID'}   key ${result.key_source}${result.trust_anchored ? ' (trust anchored)' : ' (not trust anchored)'}`);
        if (result.reason === 'untrusted_embedded_key') console.log('Integrity holds (hash, binding and signature match the key inside the file), but who signed it is unproven: anyone can mint that key. Pin the WARD key with --public-key, or verify by id through the collector.');
        else if (result.valid && !result.trust_anchored) console.log('Integrity holds, but the signer was not checked against the WARD key. Pin it with --public-key, or verify by id through the collector.');
        if (result.warning) console.log(`Warning: ${result.warning}`);
        const ksLine = keysetLine(result);
        if (ksLine) console.log(ksLine);
      }
      if (!result.valid) process.exitCode = 2;
    }));
}
