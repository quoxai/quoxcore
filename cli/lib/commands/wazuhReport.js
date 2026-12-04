/**
 * quox wazuh report ... : signed, offline-verifiable Wazuh security posture reports (WAZ P5).
 * The sibling of `quox kuma sla` (kumaSla.js): same canonical form, same signer, same bundle shape.
 *
 * quox wazuh report generate [--agent <id|name>] [--out <file>]   build + sign + store a posture report
 * quox wazuh report list                                         this org's stored reports
 * quox wazuh report show <id> [--out <file>]                     one stored report (and its signed bundle)
 * quox wazuh report verify <id|file> [--public-key <pem|base64|file>]
 *
 * `verify <id>` asks the collector, which checks against its pinned WARD key (trust anchored).
 * `verify <file>` is fully OFFLINE: it recomputes sha256 over the canonical report and checks the Ed25519
 * signature with node:crypto. Against the key embedded in the file this proves integrity only (anyone can
 * mint a keypair); pass --public-key (a PEM, a PEM file, or the raw 32 byte base64 WARD key) to pin the signer.
 *
 * Exit codes: 0 ok / verified, 1 error, 2 verification FAILED.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { resolveEndpoint } from '../api/endpoints.js';
import { loadOfflineTrust, verifyWithKeyset, trustFields, keysetLabel, keysetLine } from '../trust/offline.js';
import { canonicalize } from './kumaSla.js';

const KIND = 'quox.wazuh.posture.report';
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** A public key from a PEM string, a path to a PEM file, or a raw 32 byte base64 Ed25519 key. null if none of those. */
export function parsePublicKey(value) {
  if (!value) return null;
  let text = String(value);
  try { if (!/BEGIN PUBLIC KEY/.test(text) && existsSync(text)) text = readFileSync(text, 'utf-8'); } catch { /* not a file */ }
  try {
    if (/BEGIN PUBLIC KEY/.test(text)) {
      const k = createPublicKey(text);
      return k.asymmetricKeyType === 'ed25519' ? k : null;
    }
    const raw = Buffer.from(text.trim(), 'base64');
    if (raw.length !== 32) return null;
    return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
  } catch { return null; }
}

/** Offline verification of an export bundle. Mirrors services/collector/lib/wazuhPostureReports.js verifyBundle. */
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
  const expected = { kind: KIND, report_id: bundle.report_id, org_id: r.org_id, scope: r.scope, generated_at: r.generated_at, report_sha256: recomputed };
  out.binding_ok = canonicalize(expected) === canonicalize(sig.message);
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
  if (publicKey) { key = parsePublicKey(publicKey); source = 'pinned'; if (!key) return { ...out, reason: 'bad_public_key' }; }
  else { key = parsePublicKey(sig.public_key); source = 'embedded'; }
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

const bundleOf = (d) => ({ report_id: d.report_id, report: d.report, report_sha256: d.report_sha256, signature: d.signature });

/** Human summary of a report: one line per section with its source status. Unavailable is said, never shown as zero. */
function printReport(d, pad) {
  const r = d.report || {};
  const s = r.sections || {};
  console.log(`Report ${d.report_id}   sha256 ${d.report_sha256}`);
  console.log(`Org ${r.org_id}   scope ${r.scope}   manager ${r.wazuh_manager || 'unknown'}   generated ${r.generated_at}`);
  const st = (x) => (x ? x.status : 'missing');
  const rows = [['SECTION', 'SOURCE', 'SUMMARY']];
  const m = s.manager;
  if (m) rows.push(['manager', st(m), m.status === 'unavailable' ? m.error : `${m.running} daemons running${m.stopped && m.stopped.length ? `, stopped: ${m.stopped.join(', ')}` : ''}; agents ${m.agent_counts ? `${m.agent_counts.active ?? '?'} active of ${m.agent_counts.total ?? '?'}` : 'unknown'}`]);
  const c = s.coverage;
  if (c) rows.push(['coverage', st(c), c.status === 'unavailable' ? c.error : `${c.summary.covered ?? 'unknown'} of ${c.summary.fleet_hosts ?? 'unknown'} fleet hosts covered, ${c.summary.missing_agent ?? 'unknown'} missing an agent, ${c.summary.disconnected} disconnected`]);
  const v = s.vulnerabilities;
  if (v) rows.push(['vulnerabilities', st(v), v.status === 'unavailable' ? v.error : `${v.summary.cves} CVEs, ${v.summary.in_kev} in CISA KEV, top ${v.items.length} listed`]);
  const t = s.alert_triage;
  if (t) rows.push(['alert triage', st(t), t.status === 'unavailable' ? t.error : `${t.total_alerts} alerts level ${t.min_level}+ in ${t.window}, ${t.groups.length} rule groups`]);
  const sca = s.sca;
  if (sca) rows.push(['sca', st(sca), sca.status === 'unavailable' ? sca.error : `${sca.policies.length} policies on agent ${sca.agent_id}`]);
  console.log(`\n${pad(rows).join('\n')}`);
  if (v && v.status !== 'unavailable' && v.items.length) {
    const vr = [['CVE', 'KEV', 'EPSS', 'CVSS', 'HOSTS']];
    for (const it of v.items) vr.push([it.cve, it.kev ? (it.kev_ransomware ? 'yes (ransomware)' : 'yes') : 'no', typeof it.epss === 'number' ? `${(it.epss * 100).toFixed(1)}%` : '-', it.cvss ?? '-', it.agents_affected ?? '-']);
    console.log(`\nTop CVEs\n${pad(vr).join('\n')}`);
  }
  if (Array.isArray(r.not_included) && r.not_included.length) console.log(`\nNot included: ${r.not_included.map((n) => `${n.section} (${n.reason})`).join('; ')}`);
  if (Array.isArray(r.cannot_establish) && r.cannot_establish.length) console.log(`Cannot establish:\n${r.cannot_establish.map((x) => `  - ${x}`).join('\n')}`);
}

export function registerWazuhReport(wazuh, { client, auth, jsonOut, guard, WazFail, pad, head, failFrom, example }) {
  // TRUST-LAYER P1: --keyset/--root build the offline key set context (both or neither).
  const offlineTrust = (options) => {
    try { return loadOfflineTrust({ keyset: options.keyset, root: options.root }); } catch (err) { throw new WazFail(`quox wazuh report verify: ${err.message}`); }
  };
  const call = async (verb, key, params, fn) => {
    const ep = resolveEndpoint(key, params);
    try { return { ep, data: await fn(ep) }; } catch (err) { throw failFrom(verb, ep.method, ep.path, err); }
  };
  const writeOut = (file, d) => writeFileSync(file, `${JSON.stringify(bundleOf(d), null, 2)}\n`);

  const report = wazuh.command('report')
    .description('Signed, offline-verifiable Wazuh security posture report: generate, list, show, verify')
    .addHelpText('after', '\nExit codes: 0 ok, 1 error, 2 `report verify` found the report does NOT verify.');

  example(report.command('generate')
    .description('Build, sign and store a posture report (manager, coverage, CVE priority, 24h alert triage; SCA with --agent)')
    .option('--agent <id|name>', 'scope the vulnerabilities (and add SCA) to one agent')
    .option('--out <file>', 'also write the signed bundle here for offline verification')
    .action(guard(async (options) => {
      auth.requireAuth();
      const body = {};
      if (options.agent) body.agent = String(options.agent);
      const { ep, data } = await call('report generate', 'mon.wazuh.reports.create', {}, (e) => client.post(e.path, { service: e.service, body, timeout: 180000, retries: 0 }));
      if (!data || data.success === false || data.error || !data.report || !data.signature) {
        throw new WazFail(`quox wazuh report generate: ${ep.method} ${ep.path} returned an error body: ${(data && (data.error || data.message)) || 'response had no report'}`);
      }
      if (options.out) writeOut(options.out, data);
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      const un = data.report.sections_unavailable || [];
      head('report generate', `${data.report.scope}${un.length ? ` · ${un.length} section${un.length === 1 ? '' : 's'} unavailable` : ''}`, un.length || !data.trust_anchored ? 'warn' : 'ok');
      printReport(data, pad);
      console.log(data.trust_anchored ? '\nSigned with the WARD key and witnessed.' : '\nWARNING: signed with an ephemeral key (no persistent WARD key on this collector): integrity only, not trust anchored.');
      console.log(`Verify:  quox wazuh report verify ${options.out || data.report_id}`);
    })), 'quox wazuh report generate --out posture.json');

  example(report.command('list')
    .description('This org\'s stored posture reports')
    .action(guard(async () => {
      auth.requireAuth();
      const { ep, data } = await call('report list', 'mon.wazuh.reports.list', {}, (e) => client.get(e.path, { service: e.service }));
      if (!data || data.success === false || data.error || !Array.isArray(data.reports)) {
        throw new WazFail(`quox wazuh report list: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'response had no reports array'}`);
      }
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      head('report list', `${data.reports.length} ${data.reports.length === 1 ? 'report' : 'reports'}`);
      if (!data.reports.length) { console.log('No reports yet. Generate one: quox wazuh report generate'); return; }
      const rows = [['REPORT', 'SCOPE', 'CREATED', 'SHA256']];
      for (const r of data.reports) rows.push([r.report_id, r.scope, r.created_at, String(r.report_sha256).slice(0, 16)]);
      console.log(pad(rows).join('\n'));
    })), 'quox wazuh report list');

  example(report.command('show')
    .description('One stored posture report')
    .argument('<id>', 'a report id from `quox wazuh report list`')
    .option('--out <file>', 'write the signed bundle here for offline verification')
    .action(guard(async (id, options) => {
      auth.requireAuth();
      const { ep, data } = await call('report show', 'mon.wazuh.reports.get', { id }, (e) => client.get(e.path, { service: e.service }));
      if (!data || data.success === false || data.error || !data.report || !data.signature) {
        throw new WazFail(`quox wazuh report show: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'response had no report'}`);
      }
      if (options.out) writeOut(options.out, data);
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      head('report show', data.report.scope);
      printReport(data, pad);
    })), 'quox wazuh report show WPR_ABC --out posture.json');

  example(report.command('verify')
    .description('Recompute the report hash and check the signature (id: via the collector, pinned WARD key; file: fully offline)')
    .argument('<id|file>', 'a report id, or a bundle file written by `report generate --out` / `report show --out`')
    .option('--public-key <pem|base64|file>', 'offline: pin this Ed25519 WARD public key (PEM, PEM file, or raw 32 byte base64) instead of trusting the key in the file')
    .option('--keyset <file>', 'offline: a signed key set (quox-keyset JSON); the signer is resolved by key id in it (needs --root)')
    .option('--root <public key>', 'offline: the key set root public key, pinned out of band (base64url, base64 or a PEM file)')
    .action(guard(async (target, options) => {
      let result;
      if (existsSync(target)) {
        let bundle;
        try { bundle = JSON.parse(readFileSync(target, 'utf-8')); } catch (err) { throw new WazFail(`quox wazuh report verify: ${target} is not valid JSON: ${err.message}`); }
        result = { report_id: bundle && bundle.report_id, mode: 'offline', ...verifyBundleOffline(bundle, { publicKey: options.publicKey, trust: offlineTrust(options) }) };
      } else {
        auth.requireAuth();
        const { ep, data } = await call('report verify', 'mon.wazuh.reports.verify', { id: target }, (e) => client.get(e.path, { service: e.service }));
        if (!data || data.success === false || data.error || typeof data.valid !== 'boolean') {
          throw new WazFail(`quox wazuh report verify: ${ep.method} ${ep.path} returned an error body: ${(data && data.error) || 'response had no verdict'}`);
        }
        result = { mode: 'collector', ...data };
      }
      if (jsonOut()) { console.log(JSON.stringify(result, null, 2)); } else {
        head('report verify', result.valid ? `verified (${result.mode})` : `NOT verified: ${result.reason}`, result.valid ? 'ok' : 'fail');
        console.log(`hash ${result.hash_ok ? 'matches' : 'DOES NOT match'}   binding ${result.binding_ok ? 'ok' : 'FAILED'}   signature ${result.signature_ok ? 'valid' : 'INVALID'}   key ${result.key_source}${result.trust_anchored ? ' (trust anchored)' : ' (not trust anchored)'}`);
        if (result.reason === 'untrusted_embedded_key') console.log('Integrity holds (hash, binding and signature match the key inside the file), but who signed it is unproven: anyone can mint that key. Pin the WARD key with --public-key, or verify by id through the collector.');
        else if (result.valid && !result.trust_anchored) console.log('Integrity holds, but the signer was not checked against the WARD key. Pin it with --public-key, or verify by id through the collector.');
        if (result.warning) console.log(`Warning: ${result.warning}`);
        const ksLine = keysetLine(result);
        if (ksLine) console.log(ksLine);
      }
      if (!result.valid) process.exitCode = 2;
    })), 'quox wazuh report verify posture.json --public-key ward-pub.pem');
}
