/**
 * Offline verifier for a conversation evidence bundle (collector lib/conversationEvidenceBundle.js).
 * Needs nothing but the zip: file hashes against manifest.json, the envelope list hash, the Ed25519 signature
 * over the canonical manifest, and the counts. Never reaches the network. The collector builds; this only checks.
 */
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { verifyWithKeyset, keysetLabel } from '../trust/offline.js';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// Same canonical form as services/collector/lib/bundleSigner.js (sorted keys at every level, no whitespace).
export function canonicalize(val) {
  if (val === null || val === undefined) return JSON.stringify(val);
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((v) => canonicalize(v)).join(',')}]`;
  const keys = Object.keys(val).filter((k) => val[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(val[k])}`).join(',')}}`;
}

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function envelopesHash(envelopes) {
  return sha256(Buffer.from(JSON.stringify(
    envelopes.map((e) => ({ id: e.id ?? null, ts: e.ts ?? null, intent: e.intent ?? null, corr: e.corr ?? null, reply_to: e.reply_to ?? null, from: e.from ?? null, to: e.to ?? null })),
  ), 'utf8'));
}

/**
 * @param {Buffer|Uint8Array} zipBytes
 * @returns {Promise<{ ok: boolean, checks: {name:string, ok:boolean, detail?:string}[], manifest: object|null, signature: object|null }>}
 */
export async function verifyEvidenceBundle(zipBytes, { trust } = {}) {
  const r = await verifyEvidenceBundleInner(zipBytes, { trust });
  const label = keysetLabel(trust);
  return label ? { ...r, keyset: label } : r;
}

async function verifyEvidenceBundleInner(zipBytes, { trust } = {}) {
  const checks = [];
  const add = (name, ok, detail) => { checks.push({ name, ok: !!ok, ...(detail ? { detail } : {}) }); return !!ok; };
  let zip;
  try { zip = await JSZip.loadAsync(zipBytes); } catch (e) {
    add('zip readable', false, e.message);
    return { ok: false, checks, manifest: null, signature: null };
  }
  const read = async (name) => { const f = zip.file(name); return f ? Buffer.from(await f.async('nodebuffer')) : null; };
  const manifestBuf = await read('manifest.json');
  const sigBuf = await read('signature.json');
  if (!add('manifest.json present', manifestBuf)) return { ok: false, checks, manifest: null, signature: null };
  if (!add('signature.json present', sigBuf)) return { ok: false, checks, manifest: null, signature: null };
  let manifest; let signature;
  try { manifest = JSON.parse(manifestBuf.toString('utf8')); signature = JSON.parse(sigBuf.toString('utf8')); } catch (e) {
    add('manifest and signature parse', false, e.message);
    return { ok: false, checks, manifest: null, signature: null };
  }

  // 1. signature over the canonical manifest
  try {
    const signed = Buffer.from(canonicalize(manifest), 'utf8');
    const pub = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(signature.public_key, 'base64')]), format: 'der', type: 'spki' });
    const sigOk = signature.alg === 'ed25519' && crypto.verify(null, signed, pub, Buffer.from(signature.signature, 'base64'));
    add('signature (Ed25519 over the manifest)', sigOk, sigOk ? `key ${signature.key_id}` : 'signature does not match the manifest');
    add('signed manifest hash', signature.manifest_sha256 === sha256(signed), signature.manifest_sha256 === sha256(signed) ? undefined : 'manifest_sha256 differs');
    // TRUST-LAYER P1: with --keyset/--root the signer must resolve by key_id in the key set (purpose
    // report, shared rule engine); the embedded key alone then proves nothing, it must equal the listed key.
    if (trust && trust.configured) {
      const v = verifyWithKeyset(trust, {
        keyId: signature.key_id, purpose: 'report', sig: signature.signature, signedBytes: signed,
        claimedTime: signature.signed_at, embeddedPublicKey: signature.public_key,
      });
      const warn = v.warnings && v.warnings.length ? ` (${v.warnings.join(', ')})` : '';
      add('signer resolved in the key set', v.result === 'VALID', v.result === 'VALID' ? `key ${signature.key_id}${warn}` : `${v.result}${v.detail ? `: ${v.detail}` : ''}`);
    }
  } catch (e) { add('signature (Ed25519 over the manifest)', false, e.message); }

  // 2. every listed file hashes to what the (signed) manifest says
  const bufs = {};
  for (const [name, want] of Object.entries(manifest.files || {})) {
    const b = await read(name);
    bufs[name] = b;
    add(`file ${name}`, b && sha256(b) === want, !b ? 'missing from the zip' : (sha256(b) === want ? undefined : 'hash differs from the manifest'));
  }

  // 3. envelope list hash + counts
  let envelopes = [];
  try { envelopes = JSON.parse((bufs['envelopes.json'] || Buffer.from('[]')).toString('utf8')); } catch { envelopes = []; }
  add('envelope list hash', envelopesHash(envelopes) === manifest.envelopes_sha256, envelopesHash(envelopes) === manifest.envelopes_sha256 ? undefined : 'recomputed hash differs');
  add('envelope count', envelopes.length === manifest.counts?.envelopes, `${envelopes.length} in envelopes.json, ${manifest.counts?.envelopes} in the manifest`);
  let receipts = [];
  try { receipts = JSON.parse((bufs['ward-receipts.json'] || Buffer.from('[]')).toString('utf8')); } catch { receipts = []; }
  add('receipt count', receipts.length === manifest.counts?.ward_receipts, `${receipts.length} in ward-receipts.json, ${manifest.counts?.ward_receipts} in the manifest`);
  return { ok: checks.every((c) => c.ok), checks, manifest, signature, receipts };
}
