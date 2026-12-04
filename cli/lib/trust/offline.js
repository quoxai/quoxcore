/**
 * TRUST-LAYER P1 for the CLI: offline key set verification and the operator build-set tool.
 *
 * The rule engine is cli/lib/trust/trustCore.cjs, a byte-identical copy of
 * services/shared/trust/trustCore.cjs (services/shared/trust/sync-trust-vectors.mjs keeps it in
 * step; a collector test fails on drift). Same result codes as every other verifier.
 *
 * Offline verifiers take a trust context from loadOfflineTrust({ keyset, root }):
 *   - neither given: { configured: false } (behaviour unchanged, results say keyset: not configured)
 *   - both given:    the file is verified against the root pinned on the command line, and the
 *                    signer is resolved by key_id in it (configured, ok | failed with its code)
 *   - one given:     a usage error (a key set without a pinned root proves nothing)
 */
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
export const trustCore = require('./trustCore.cjs');

export const NOT_CONFIGURED = Object.freeze({ configured: false, keyset: 'not configured', note: trustCore.KEYSET_NOT_CONFIGURED });

/** Raw 32-byte Ed25519 public key as base64url, from a PEM, a PEM/raw file path, base64 or base64url. Throws. */
export function parseRootPublicKey(value) {
  if (!value) throw new Error('a root public key is required');
  let text = String(value);
  try { if (!/BEGIN PUBLIC KEY/.test(text) && existsSync(text)) text = readFileSync(text, 'utf-8'); } catch { /* not a file */ }
  text = text.trim();
  if (/BEGIN PUBLIC KEY/.test(text)) {
    const k = createPublicKey(text);
    if (k.asymmetricKeyType !== 'ed25519') throw new Error('the root public key must be Ed25519');
    return trustCore.rawPublicKey(k).toString('base64url');
  }
  return trustCore.pinnedRootFromPublicKey(text).public_key;
}

/** @param {{keyset?: string, root?: string}} opts */
export function loadOfflineTrust({ keyset, root } = {}) {
  if (!keyset && !root) return NOT_CONFIGURED;
  if (!keyset || !root) throw new Error('--keyset <file> and --root <public key> go together: a key set proves nothing without a root pinned out of band');
  let rootB64u;
  try { rootB64u = parseRootPublicKey(root); } catch (e) {
    return { configured: true, ok: false, keyset: 'configured', code: 'KEYSET_INVALID', detail: `root public key: ${e.message}` };
  }
  const loaded = trustCore.loadKeysetFile(keyset, rootB64u);
  if (!loaded.ok) return { configured: true, ok: false, keyset: 'configured', code: loaded.code, detail: loaded.detail };
  return {
    configured: true, ok: true, keyset: 'configured', seq: loaded.seq, issuer: loaded.keyset.issuer,
    root_key_id: loaded.pinnedRoots[0].key_id, ctx: { keyset: loaded.keyset, pinnedRoots: loaded.pinnedRoots, lastSeenSeq: null },
  };
}

/** The shared rule engine on one legacy signature; null when no key set is configured. */
export function verifyWithKeyset(trust, artifact) {
  if (!trust || !trust.configured) return null;
  if (!trust.ok) return { result: trust.code, notes: [], warnings: [], detail: trust.detail };
  return trustCore.verifyLegacySignature(artifact, trust.ctx);
}

export function trustFields(r) {
  return {
    key_source: 'keyset',
    trust_result: r.result,
    trust_warnings: r.warnings ? r.warnings.slice() : [],
    ...(r.notes && r.notes.length ? { trust_notes: r.notes.slice() } : {}),
    ...(r.keyId ? { trust_key_id: r.keyId } : {}),
  };
}

export const keysetLabel = (trust) => (trust === undefined ? undefined : (trust && trust.configured ? 'configured' : 'not configured'));

/** One human line for verify output. */
export function keysetLine(result) {
  if (result.keyset === 'configured') {
    if (result.trust_result === 'VALID') {
      const warn = (result.trust_warnings || []).length ? ` (${result.trust_warnings.join(', ')})` : '';
      return `Key set: signer ${result.trust_key_id || '(key id)'} resolved in the key set and valid${warn}.`;
    }
    return `Key set: ${result.trust_result || result.reason}.`;
  }
  if (result.keyset === 'not configured') return `${trustCore.KEYSET_NOT_CONFIGURED} (pass --keyset <file> --root <public key> to resolve the signer by key id).`;
  return null;
}

// ---------------------------------------------------------------------------
// build-set (operator tool)
// ---------------------------------------------------------------------------

/**
 * Read one key descriptor per *.json file in keysDir:
 *   { "public_key": "<base64url|base64 raw 32>" | "public_key_pem": "<PEM>" | "public_key_file": "<path to PEM>",
 *     "purposes": [...], "not_before": "...", "not_after": null, "status": "active"|"retired"|"revoked",
 *     "revoked_at": null, "revocation_reason": null }
 * Purposes and not_before are required (no defaults: an operator states what each key may sign).
 */
export function readKeyDescriptors(keysDir) {
  const files = readdirSync(keysDir).filter((f) => f.endsWith('.json')).sort();
  if (!files.length) throw new Error(`no *.json key descriptors in ${keysDir}`);
  return files.map((f) => {
    let d;
    try { d = JSON.parse(readFileSync(join(keysDir, f), 'utf-8')); } catch (e) { throw new Error(`${f}: not valid JSON: ${e.message}`); }
    let raw;
    if (d.public_key_pem || d.public_key_file) {
      const pem = d.public_key_pem || readFileSync(join(keysDir, d.public_key_file), 'utf-8');
      if (/PRIVATE KEY/.test(pem)) throw new Error(`${f}: holds a PRIVATE key; key descriptors take public keys only`);
      const k = createPublicKey(pem);
      if (k.asymmetricKeyType !== 'ed25519') throw new Error(`${f}: public key must be Ed25519`);
      raw = trustCore.rawPublicKey(k);
    } else if (d.public_key) {
      const u = trustCore.toBase64Url(String(d.public_key));
      raw = u ? trustCore.decodeBase64Url(u) : null;
      if (!raw || raw.length !== 32) throw new Error(`${f}: public_key must be a raw 32 byte Ed25519 key (base64url or base64)`);
    } else {
      throw new Error(`${f}: needs public_key, public_key_pem or public_key_file`);
    }
    if (!Array.isArray(d.purposes) || !d.purposes.length || !d.purposes.every((p) => typeof p === 'string')) throw new Error(`${f}: purposes (a non-empty list) is required`);
    if (!d.not_before) throw new Error(`${f}: not_before is required`);
    return {
      file: f, publicKey: raw, purposes: d.purposes, notBefore: d.not_before,
      notAfter: d.not_after ?? null, status: d.status || 'active', revokedAt: d.revoked_at ?? null, revocationReason: d.revocation_reason ?? null,
    };
  });
}

/**
 * Build and sign a key set from public key descriptors and an OPERATOR-supplied root private key
 * (PEM file). The root key is read only to sign, never written or printed. The result is checked
 * against the root's own public key before it is written.
 */
export function buildKeysetFile({ keysDir, rootPrivFile, out, issuer, seq, issuedAt }) {
  const pem = readFileSync(rootPrivFile, 'utf-8');
  const rootPrivateKey = createPrivateKey(pem);
  if (rootPrivateKey.asymmetricKeyType !== 'ed25519') throw new Error('the root private key must be Ed25519');
  const keys = readKeyDescriptors(keysDir);
  const doc = trustCore.buildKeyset({ issuer, seq, issuedAt, keys, rootPrivateKey });
  const root = trustCore.pinnedRootFromPublicKey(trustCore.rawPublicKey(rootPrivateKey).toString('base64url'));
  trustCore.verifyKeyset(doc, { pinnedRoots: [root] });
  writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o644 });
  return { doc, root };
}
