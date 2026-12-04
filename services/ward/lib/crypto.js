/**
 * WARD Cryptographic Primitives (SPEC §4)
 *
 * SHA-256 hashing, genesis hash, chain hash, and JSON canonicalization.
 * All per WARD SPEC v0.1.
 */

import { createHash } from 'crypto';

/**
 * SHA-256 hash, returned as lowercase hex (64 chars).
 * SPEC §4.1, §4.2
 */
export function sha256(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Genesis hash for a chain. SPEC §4.3
 * genesis_hash = SHA-256("WARD-GENESIS|" + chain_id)
 */
export function genesisHash(chainId) {
  return sha256(`WARD-GENESIS|${chainId}`);
}

/**
 * Chain hash linking an entry to its predecessor. SPEC §4.4
 *
 * chain_hash = SHA-256(prev_chain_hash + "|" + chain_id + "|" + seq + "|"
 *   + ward_entry_id + "|" + timestamp + "|" + source_kind + "|" + source_id
 *   + "|" + payload_hash)
 */
export function chainHash({ prevChainHash, chainId, seq, wardEntryId, timestamp, sourceKind, sourceId, payloadHash }) {
  const input = [
    prevChainHash,
    chainId,
    String(seq),
    wardEntryId,
    timestamp,
    sourceKind,
    sourceId,
    payloadHash
  ].join('|');
  return sha256(input);
}

/**
 * Canonical JSON for payload hash computation. SPEC §3.2
 * Keys sorted lexicographically at every nesting level, no whitespace,
 * UTF-8, no exponent notation.
 */
export function canonicalize(obj) {
  if (obj === null || obj === undefined) return 'null';
  if (typeof obj === 'boolean') return String(obj);
  if (typeof obj === 'number') return String(obj);
  if (typeof obj === 'string') return JSON.stringify(obj.normalize('NFC'));

  if (Array.isArray(obj)) {
    return '[' + obj.map(canonicalize).join(',') + ']';
  }

  const keys = Object.keys(obj).sort();
  const pairs = keys.map(k => JSON.stringify(k) + ':' + canonicalize(obj[k]));
  return '{' + pairs.join(',') + '}';
}

/**
 * Compute SHA-256 payload hash of an object using canonical JSON.
 */
export function payloadHash(obj) {
  return sha256(canonicalize(obj));
}

// ---------------------------------------------------------------------------
// TRUST-LAYER P1 (FND_01M7XWYZJ7D9KMXW679F8MHS61): WARD v0.2 chain hash.
// ---------------------------------------------------------------------------

/** The chain-hash versions this verifier knows. 0.1 = pipe form (Appendix A), 0.2 = ward-canon-1 body (SPEC 4.4). */
export const WARD_CHAIN_VERSIONS = Object.freeze(['0.1', '0.2']);

const WARD_CANON_MAX_SAFE = Number.MAX_SAFE_INTEGER;
const WARD_CANON_MAX_DEPTH = 128;

function isWellFormedNfc(s) {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (Number.isNaN(next) || next < 0xdc00 || next > 0xdfff) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return s.normalize('NFC') === s;
}

const compareUtf8Bytes = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

/**
 * Canonical JSON profile ward-canon-1 (SPEC 3.2), the ward-sdk canonicalize
 * (src/crypto.ts) ported verbatim plus the P1 depth cap (Addendum 2: 128):
 * UTF-8 byte-order keys, strings must already be well-formed NFC (rejected,
 * never repaired), integers within +/-(2^53 - 1), no exponent form, no
 * non-finite numbers, undefined members omitted, top-level undefined refused.
 * The legacy `canonicalize` above stays as it is: it produced every live
 * payload_hash.
 */
export function wardCanon1(value, depth = 0) {
  if (value === undefined) throw new Error('canonicalize: undefined is not serializable; omit the field instead');
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`canonicalize: non-finite number is not serializable: ${value}`);
    if (Number.isInteger(value)) {
      if (value > WARD_CANON_MAX_SAFE || value < -WARD_CANON_MAX_SAFE) {
        throw new Error(`canonicalize: integer ${value} is outside the WARD-CANON-1 range +/-(2^53 - 1)`);
      }
      return String(value);
    }
    const s = String(value);
    if (/[eE]/.test(s)) throw new Error(`canonicalize: number ${s} requires exponent notation, not canonical-safe`);
    return s;
  }
  if (typeof value === 'string') {
    if (!isWellFormedNfc(value)) {
      throw new Error(`canonicalize: string is not well-formed Unicode in NFC (WARD-CANON-1 rule 3 rejects, never repairs): ${JSON.stringify(value)}`);
    }
    return JSON.stringify(value);
  }
  if (depth + 1 > WARD_CANON_MAX_DEPTH) throw new Error(`canonicalize: nesting deeper than ${WARD_CANON_MAX_DEPTH} (DEPTH_EXCEEDED)`);
  if (Array.isArray(value)) return '[' + value.map((v) => wardCanon1(v, depth + 1)).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined);
  for (const k of keys) {
    if (!isWellFormedNfc(k)) throw new Error(`canonicalize: object key is not well-formed Unicode in NFC (WARD-CANON-1 rule 3): ${JSON.stringify(k)}`);
  }
  keys.sort(compareUtf8Bytes);
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + wardCanon1(value[k], depth + 1)).join(',') + '}';
}

/**
 * WARD v0.2 chain hash (SPEC 4.4): SHA-256(ward-canon-1(hash body)), the hash
 * body being the entry's 10 required fields minus chain_hash. Byte-identical
 * to ward-sdk chainHashV2. Every field must be present and non-null.
 */
export function chainHashV2({ wardVersion, wardEntryId, chainId, seq, witnessedAt, sourceKind, sourceId, payloadHash: ph, prevChainHash, issuerId }) {
  const body = {
    chain_id: chainId,
    issuer_id: issuerId,
    payload_hash: ph,
    prev_chain_hash: prevChainHash,
    seq,
    source_id: sourceId,
    source_kind: sourceKind,
    ward_entry_id: wardEntryId,
    ward_version: wardVersion,
    witnessed_at: witnessedAt,
  };
  for (const [field, v] of Object.entries(body)) {
    if (v === undefined || v === null) throw new Error(`chainHashV2: hash body field "${field}" is ${String(v)}, required (SPEC 4.4)`);
  }
  return sha256(wardCanon1(body));
}

/**
 * THE per-entry dispatch: the chain hash of a stored-row-shaped entry under
 * its own ward_version. Throws for a version this verifier does not know
 * (never guesses). Used by the writer, the group-commit re-link and every
 * verifier path, so all of them agree.
 */
export function chainHashForEntry(e) {
  const v = e && e.ward_version;
  if (v === '0.1') {
    return chainHash({
      prevChainHash: e.prev_chain_hash, chainId: e.chain_id, seq: e.seq, wardEntryId: e.ward_entry_id,
      timestamp: e.witnessed_at, sourceKind: e.source_kind, sourceId: e.source_id, payloadHash: e.payload_hash,
    });
  }
  if (v === '0.2') {
    return chainHashV2({
      wardVersion: '0.2', wardEntryId: e.ward_entry_id, chainId: e.chain_id, seq: e.seq, witnessedAt: e.witnessed_at,
      sourceKind: e.source_kind, sourceId: e.source_id, payloadHash: e.payload_hash, prevChainHash: e.prev_chain_hash, issuerId: e.issuer_id,
    });
  }
  throw new Error(`unsupported ward_version ${JSON.stringify(v)} (this verifier knows ${WARD_CHAIN_VERSIONS.join(', ')})`);
}

/** payload_hash shape (SPEC 6.1): exactly 64 lowercase hex. */
export const PAYLOAD_HASH_RE = /^[0-9a-f]{64}$/;
