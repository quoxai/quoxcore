'use strict';
/**
 * TRUST-LAYER P1 trust core for the dashboard (collector, ward, cli).
 *
 * A CommonJS port of the TypeScript reference in ward-sdk (src/jcs.ts,
 * src/keyset.ts, src/verify-artifact.ts, src/cose.ts). It implements:
 *   - `jcs-rfc8785` (RFC 8785 JCS plus the P1 producer rule: refuse non-NFC),
 *     the strict JSON parser (duplicate keys refused, depth 128),
 *   - `quox-sortkeys-v1`, the FROZEN legacy canonicaliser of
 *     services/collector/lib/bundleSigner.js, byte-for-byte (verify only),
 *   - key set documents (structure, root signature, seq rollback, key_id
 *     resolution) and the shared rule engine (draft section 4), with the SAME
 *     result codes as every other language,
 *   - the JSON and COSE_Sign1 envelopes (draft section 5),
 *   - an adapter for the legacy signatures the dashboard already writes
 *     (standard base64 sig and public key, quox-sortkeys-v1 or raw-string
 *     signed bytes), so every existing verifier can resolve by key_id,
 *   - operator helpers: load and verify a key set file, build and sign a key
 *     set from public keys plus a root private key the OPERATOR supplies.
 *
 * Every rule order and code is pinned by the shared trust vectors
 * (services/shared/trust/vectors, synced from the WARD spec repo by
 * scripts/sync-trust-vectors.mjs; tests in services/collector/test).
 *
 * Zero dependencies (node:crypto, node:fs only). cli/lib/trust/trustCore.cjs is
 * a byte-identical copy (the CLI ships as its own package); the sync script's
 * --check and a collector test fail on any drift.
 */

const crypto = require('crypto');
const fs = require('fs');

// ---------------------------------------------------------------------------
// jcs-rfc8785
// ---------------------------------------------------------------------------

const JCS_MAX_DEPTH = 128;

class JcsError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'JcsError';
    this.code = code;
  }
}

const tooDeep = () => {
  throw new JcsError('DEPTH_EXCEEDED', `nesting deeper than ${JCS_MAX_DEPTH}`);
};

function isWellFormedUtf16(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function serializeString(s, producer) {
  if (!isWellFormedUtf16(s)) throw new JcsError('LONE_SURROGATE', 'string contains an unpaired surrogate');
  if (producer && s.normalize('NFC') !== s) {
    throw new JcsError('NON_NFC', `string is not NFC (refused, never repaired): ${JSON.stringify(s)}`);
  }
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += '\\\\';
    else if (c === 0x08) out += '\\b';
    else if (c === 0x09) out += '\\t';
    else if (c === 0x0a) out += '\\n';
    else if (c === 0x0c) out += '\\f';
    else if (c === 0x0d) out += '\\r';
    else if (c < 0x20) out += '\\u' + c.toString(16).padStart(4, '0');
    else out += s[i];
  }
  return out + '"';
}

/** RFC 8785 3.2.3: member names compared as arrays of UTF-16 code units. */
function compareUtf16(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = a.charCodeAt(i) - b.charCodeAt(i);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

function serialize(v, producer, depth) {
  if (v !== null && typeof v === 'object' && depth + 1 > JCS_MAX_DEPTH) tooDeep();
  if (v === null) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new JcsError('NON_FINITE', `number ${v} is not permitted`);
    if (Object.is(v, -0)) return '0';
    return String(v);
  }
  if (typeof v === 'string') return serializeString(v, producer);
  if (Array.isArray(v)) return '[' + v.map((e) => serialize(e, producer, depth + 1)).join(',') + ']';
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    for (const k of keys) {
      if (v[k] === undefined) throw new JcsError('UNSUPPORTED_VALUE', `member ${JSON.stringify(k)} is undefined; omit it`);
    }
    const parts = keys.map((k) => [k, serializeString(k, producer)]);
    parts.sort((a, b) => compareUtf16(a[0], b[0]));
    return '{' + parts.map(([k, ks]) => ks + ':' + serialize(v[k], producer, depth + 1)).join(',') + '}';
  }
  throw new JcsError('UNSUPPORTED_VALUE', `type ${typeof v} is not JSON`);
}

/** Canonical JSON text under `jcs-rfc8785`. producerRules defaults to true; verifiers pass false. */
function jcsCanonicalize(value, options = {}) {
  return serialize(value, options.producerRules === undefined ? true : !!options.producerRules, 0);
}

function jcsBytes(value, options = {}) {
  return Buffer.from(jcsCanonicalize(value, options), 'utf8');
}

/**
 * Strict JSON parser for JCS inputs: RFC 8259 grammar, duplicate member names
 * refused (DUPLICATE_KEY) after unescaping, escaped lone surrogates preserved,
 * prototype-free objects, nesting deeper than 128 refused (DEPTH_EXCEEDED).
 */
function parseJcsJson(text) {
  let i = 0;
  const n = text.length;
  const fail = (m) => {
    throw new JcsError('PARSE_ERROR', `${m} at offset ${i}`);
  };
  const ws = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
  };
  const str = () => {
    i++;
    let out = '';
    for (;;) {
      if (i >= n) fail('unterminated string');
      const c = text[i++];
      if (c === '"') return out;
      if (c === '\\') {
        const e = text[i++];
        if (e === '"' || e === '\\' || e === '/') out += e;
        else if (e === 'b') out += '\b';
        else if (e === 'f') out += '\f';
        else if (e === 'n') out += '\n';
        else if (e === 'r') out += '\r';
        else if (e === 't') out += '\t';
        else if (e === 'u') {
          const h = text.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(h)) fail('invalid \\u escape');
          out += String.fromCharCode(parseInt(h, 16));
          i += 4;
        } else fail('invalid escape');
      } else if (c.charCodeAt(0) < 0x20) fail('unescaped control character');
      else out += c;
    }
  };
  const value = (depth) => {
    ws();
    const c = text[i];
    if ((c === '{' || c === '[') && depth + 1 > JCS_MAX_DEPTH) tooDeep();
    if (c === '{') {
      i++;
      const o = Object.create(null);
      const seen = new Set();
      ws();
      if (text[i] === '}') {
        i++;
        return o;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail('expected member name');
        const k = str();
        if (seen.has(k)) throw new JcsError('DUPLICATE_KEY', `duplicate member name ${JSON.stringify(k)}`);
        seen.add(k);
        ws();
        if (text[i++] !== ':') fail('expected ":"');
        o[k] = value(depth + 1);
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return o;
        }
        fail('expected "," or "}"');
      }
    }
    if (c === '[') {
      i++;
      const a = [];
      ws();
      if (text[i] === ']') {
        i++;
        return a;
      }
      for (;;) {
        a.push(value(depth + 1));
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return a;
        }
        fail('expected "," or "]"');
      }
    }
    if (c === '"') return str();
    if (text.startsWith('true', i)) {
      i += 4;
      return true;
    }
    if (text.startsWith('false', i)) {
      i += 5;
      return false;
    }
    if (text.startsWith('null', i)) {
      i += 4;
      return null;
    }
    const m = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (!m) return fail('unexpected token');
    i += m[0].length;
    return Number(m[0]);
  };
  const v = value(0);
  ws();
  if (i !== n) fail('trailing data');
  return v;
}

// ---------------------------------------------------------------------------
// quox-sortkeys-v1 (FROZEN, verify only): bundleSigner.js canonicalize, verbatim
// ---------------------------------------------------------------------------

function sortkeysV1(val) {
  if (val === null || val === undefined) return JSON.stringify(val);
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map((v) => sortkeysV1(v)).join(',') + ']';
  const sorted = Object.keys(val).filter((k) => val[k] !== undefined).sort();
  return '{' + sorted.map((k) => JSON.stringify(k) + ':' + sortkeysV1(val[k])).join(',') + '}';
}

const CANON_PROFILES = ['ward-pipe-v0.1', 'ward-canon-1', 'quox-sortkeys-v1', 'jcs-rfc8785'];

// ---------------------------------------------------------------------------
// Key sets (draft sections 2 and 3)
// ---------------------------------------------------------------------------

class KeysetError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'KeysetError';
    this.code = code;
  }
}

const B64URL = /^[A-Za-z0-9_-]*$/;
const HEX16 = /^[0-9a-f]{16}$/;
const RFC3339_UTC = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?Z$/;
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** Strict base64url (no padding) decode; null on anything malformed or non-canonical. */
function decodeBase64Url(s) {
  if (typeof s !== 'string' || !B64URL.test(s) || s.length % 4 === 1) return null;
  const b = Buffer.from(s, 'base64url');
  return b.toString('base64url') === s ? b : null;
}

/**
 * Strict standard base64 (RFC 4648 section 4, padded) decode: the encoding the
 * dashboard's legacy signatures and embedded keys use. Null unless it
 * re-encodes to exactly the input (no malleable alternative encodings).
 */
function decodeBase64Std(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  const b = Buffer.from(s, 'base64');
  return b.toString('base64') === s ? b : null;
}

/** Legacy (standard base64) or base64url to base64url; null if neither decodes strictly. */
function toBase64Url(s) {
  const u = decodeBase64Url(s);
  if (u) return s;
  const std = decodeBase64Std(s);
  return std ? std.toString('base64url') : null;
}

function daysFromCivil(y, m, d) {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * ((m + 9) % 12) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** Strict RFC 3339 UTC profile (Addendum 2 rule 1) to epoch nanoseconds (bigint), or null. */
function parseUtcTime(s) {
  if (typeof s !== 'string') return null;
  const m = RFC3339_UTC.exec(s);
  if (!m) return null;
  const [y, mo, d, hh, mi, ss] = m.slice(1, 7).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || hh > 23 || mi > 59 || ss > 59) return null;
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (d > dim) return null;
  const secs = ((daysFromCivil(y, mo, d) * 24 + hh) * 60 + mi) * 60 + ss;
  const nanos = m[7] ? BigInt(m[7].padEnd(9, '0')) : BigInt(0);
  return BigInt(secs) * BigInt(1000000000) + nanos;
}

/** key_id = hex(raw_public_key[0:8]) (draft section 2). */
function keyIdFromRawPublicKey(raw) {
  return Buffer.from(raw).subarray(0, 8).toString('hex');
}

function ed25519PublicKeyFromRaw(raw) {
  if (!raw || raw.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(raw)]), format: 'der', type: 'spki' });
}

/** Raw 32-byte public key of an Ed25519 KeyObject (public or private). */
function rawPublicKey(key) {
  const pub = key.type === 'public' ? key : crypto.createPublicKey(key);
  return pub.export({ format: 'der', type: 'spki' }).subarray(-32);
}

/** Ed25519 private KeyObject from a 32-byte seed (TEST keys in tests; operator keys in build-set). */
function ed25519PrivateKeyFromSeed(seed) {
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seed)]), format: 'der', type: 'pkcs8' });
}

function verifyEd25519(rawPub, bytes, sigB64u) {
  const sig = decodeBase64Url(sigB64u);
  if (!sig || sig.length !== 64 || !rawPub || rawPub.length !== 32) return false;
  try {
    return crypto.verify(null, Buffer.from(bytes), ed25519PublicKeyFromRaw(rawPub), sig);
  } catch {
    return false;
  }
}

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const nullableTime = (v) => v === null || parseUtcTime(v) !== null;
const REQUIRED_NULLABLE = ['not_after', 'revoked_at', 'revocation_reason'];
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Structural validation. Throws KeysetError('KEYSET_INVALID'). Does NOT check signatures. */
function parseKeyset(doc) {
  const bad = (m) => {
    throw new KeysetError('KEYSET_INVALID', m);
  };
  if (!isObj(doc)) return bad('not an object');
  if (doc.type !== 'quox-keyset') bad('type must be "quox-keyset"');
  if (doc.version !== 1) bad('version must be 1');
  if (typeof doc.issuer !== 'string' || !doc.issuer) bad('issuer required');
  if (typeof doc.seq !== 'number' || !Number.isSafeInteger(doc.seq) || doc.seq < 0) bad('seq must be a non-negative integer');
  if (parseUtcTime(doc.issued_at) === null) bad('issued_at must be RFC 3339 UTC');
  if (!Array.isArray(doc.keys)) bad('keys must be an array');
  for (const e of doc.keys) {
    if (!isObj(e)) bad('key entry must be an object');
    if (typeof e.key_id !== 'string' || !HEX16.test(e.key_id)) bad('key_id must be 16 lowercase hex');
    if (e.alg !== 'Ed25519') bad(`unsupported key alg ${String(e.alg)}`);
    const pub = decodeBase64Url(e.public_key);
    if (!pub || pub.length !== 32) bad('public_key must be base64url of 32 bytes');
    if (!Array.isArray(e.purposes) || !e.purposes.every((p) => typeof p === 'string')) bad('purposes must be strings');
    for (const f of REQUIRED_NULLABLE) if (!has(e, f)) bad(`${f} must be present (null when unset)`);
    if (parseUtcTime(e.not_before) === null) bad('not_before must be RFC 3339 UTC');
    if (!nullableTime(e.not_after)) bad('not_after must be RFC 3339 UTC or null');
    if (e.status !== 'active' && e.status !== 'retired' && e.status !== 'revoked') bad('status must be active|retired|revoked');
    if (!nullableTime(e.revoked_at)) bad('revoked_at must be RFC 3339 UTC or null');
    if (e.status === 'revoked' && e.revoked_at === null) bad('revoked key needs revoked_at');
    if (e.revocation_reason !== null && typeof e.revocation_reason !== 'string') bad('revocation_reason must be a string or null');
  }
  if (!Array.isArray(doc.set_signatures) || doc.set_signatures.length === 0) bad('set_signatures required');
  for (const s of doc.set_signatures) {
    if (!isObj(s) || typeof s.key_id !== 'string' || s.alg !== 'Ed25519' || typeof s.sig !== 'string') bad('malformed set signature');
  }
  return doc;
}

/** The exact bytes a key set's root signs: jcs-rfc8785(document minus set_signatures). */
function keysetSignedBytes(doc) {
  const body = {};
  for (const k of Object.keys(doc)) if (k !== 'set_signatures') body[k] = doc[k];
  return jcsBytes(body, { producerRules: false });
}

/** Structure, a valid set signature by EVERY pinned root (each re-deriving to its key_id), seq monotonicity. Throws KeysetError. */
function verifyKeyset(doc, opts = {}) {
  const ks = parseKeyset(doc);
  let bytes;
  try {
    bytes = keysetSignedBytes(ks);
  } catch (e) {
    throw new KeysetError('KEYSET_INVALID', `not canonicalisable: ${e.message}`);
  }
  const roots = Array.isArray(opts.pinnedRoots) ? opts.pinnedRoots : [];
  if (roots.length === 0) throw new KeysetError('KEYSET_SIGNATURE_INVALID', 'no set signature verifies against a pinned root');
  // EVERY pinned root must have a valid set signature (KEYSET.md: a rotation set is signed by the old
  // root AND the new root). Signatures by keys that are not pinned are ignored.
  for (const root of roots) {
    const raw = root && root.alg === 'Ed25519' ? decodeBase64Url(root.public_key) : null;
    const usable = !!raw && raw.length === 32 && keyIdFromRawPublicKey(raw) === root.key_id;
    const signed = usable && ks.set_signatures.some((s) => s.key_id === root.key_id && verifyEd25519(raw, bytes, s.sig));
    if (!signed) {
      const kid = root && typeof root.key_id === 'string' ? root.key_id : String(root && root.key_id);
      throw new KeysetError('KEYSET_SIGNATURE_INVALID', `pinned root ${kid} has no valid set signature`);
    }
  }
  if (opts.lastSeenSeq !== undefined && opts.lastSeenSeq !== null && ks.seq < opts.lastSeenSeq) {
    throw new KeysetError('KEYSET_ROLLBACK', `seq ${ks.seq} is lower than last seen ${opts.lastSeenSeq}`);
  }
  return ks;
}

/** Every entry listed under key_id whose public key re-derives to it. */
function resolveKey(ks, keyId) {
  const listed = ks.keys.filter((k) => k.key_id === keyId);
  if (listed.length === 0) return { status: 'UNKNOWN_KEY' };
  const candidates = listed
    .map((key) => ({ key, raw: decodeBase64Url(key.public_key) }))
    .filter((c) => keyIdFromRawPublicKey(c.raw) === keyId);
  if (candidates.length === 0) return { status: 'KEY_ID_MISMATCH' };
  return { status: 'found', candidates };
}

// ---------------------------------------------------------------------------
// Rule engine (draft section 4)
// ---------------------------------------------------------------------------

const res = (result, extra = {}) => ({ result, notes: [], warnings: [], ...extra });

function checkTimeProof(proof, signedBytes, tsas) {
  if (typeof proof !== 'object' || proof === null) return null;
  const p = proof;
  if (p.type !== 'test-time-statement-v0' || !p.statement || typeof p.statement !== 'object') return null;
  const tsa = tsas.find((t) => t && t.alg === 'Ed25519' && t.key_id === p.tsa_key_id);
  const raw = tsa ? decodeBase64Url(tsa.public_key) : null;
  if (!tsa || !raw || raw.length !== 32 || keyIdFromRawPublicKey(raw) !== tsa.key_id) return null;
  const st = p.statement;
  if (st.digest_alg !== 'sha-256') return null;
  if (st.digest !== crypto.createHash('sha256').update(Buffer.from(signedBytes)).digest('hex')) return null;
  const t = parseUtcTime(st.time);
  if (t === null) return null;
  let stBytes;
  try {
    stBytes = jcsBytes(st, { producerRules: false });
  } catch {
    return null;
  }
  return verifyEd25519(raw, stBytes, p.sig) ? t : null;
}

function evaluateCandidate(key, raw, a, tsas) {
  const base = { keyId: key.key_id };
  if (!key.purposes.includes(a.purpose)) return res('KEY_PURPOSE', { ...base, detail: `purpose ${a.purpose} not in [${key.purposes.join(', ')}]` });
  if (a.embeddedPublicKey !== undefined) {
    const emb = decodeBase64Url(a.embeddedPublicKey);
    if (!emb || !emb.equals(raw)) return res('EMBEDDED_KEY_MISMATCH', base);
  }
  if (!verifyEd25519(raw, a.signedBytes, a.sig)) return res('SIGNATURE_INVALID', base);

  const warnings = [];
  const notes = [];
  let proven = null;
  if (a.timeProof !== undefined && a.timeProof !== null) {
    proven = checkTimeProof(a.timeProof, a.signedBytes, tsas);
    if (proven === null) warnings.push('TIME_PROOF_INVALID');
  }

  if (key.status === 'revoked') {
    const revokedAt = parseUtcTime(key.revoked_at);
    if (proven === null || revokedAt === null || !(proven < revokedAt)) {
      return res('KEY_REVOKED', { ...base, warnings });
    }
    notes.push('SIGNED_BEFORE_REVOCATION');
  }

  const t = proven !== null ? proven : parseUtcTime(a.claimedTime);
  const nb = parseUtcTime(key.not_before);
  const na = key.not_after === null ? null : parseUtcTime(key.not_after);
  if (t === null || nb === null || t < nb || (na !== null && t > na)) {
    return res('KEY_OUTSIDE_WINDOW', { ...base, warnings, notes });
  }
  if (key.status === 'retired' && proven === null) warnings.push('TIME_UNCORROBORATED');
  return res('VALID', { ...base, warnings, notes });
}

/**
 * Apply the draft section 4 rules to one artifact signature. Never throws.
 * a: { alg, keyId, purpose, sig (base64url), signedBytes, claimedTime, embeddedPublicKey?, timeProof? }
 * ctx: { keyset | null, pinnedRoots, lastSeenSeq?, trustedTimeAuthorities? }
 */
function verifyArtifact(a, ctx = {}) {
  if (a.alg !== 'Ed25519') return res('UNSUPPORTED_ALG', { detail: `alg ${a.alg}` });
  if (parseUtcTime(a.claimedTime) === null) {
    return res('ARTIFACT_INVALID', { detail: `claimed time ${JSON.stringify(a.claimedTime)} is not strict RFC 3339 UTC` });
  }

  if (ctx.keyset === null || ctx.keyset === undefined) {
    if (a.embeddedPublicKey === undefined) return res('UNKNOWN_KEY', { detail: 'no key set and no embedded key' });
    const emb = decodeBase64Url(a.embeddedPublicKey);
    if (!emb || emb.length !== 32) return res('SIGNATURE_INVALID', { detail: 'malformed embedded key' });
    return verifyEd25519(emb, a.signedBytes, a.sig)
      ? res('INTEGRITY_ONLY', { detail: 'embedded key only: integrity, not identity' })
      : res('SIGNATURE_INVALID');
  }

  let ks;
  try {
    ks = verifyKeyset(ctx.keyset, { pinnedRoots: ctx.pinnedRoots, lastSeenSeq: ctx.lastSeenSeq });
  } catch (e) {
    if (e instanceof KeysetError) return res(e.code, { detail: e.message });
    throw e;
  }

  const r = resolveKey(ks, a.keyId);
  if (r.status !== 'found') return res(r.status);
  const tsas = ctx.trustedTimeAuthorities || [];
  const results = r.candidates.map((c) => evaluateCandidate(c.key, c.raw, a, tsas));
  return results.find((x) => x.result === 'VALID') || results[0];
}

/** True for the results that count as a trusted signature (VALID, with or without notes/warnings). */
function isTrusted(r) {
  return !!r && r.result === 'VALID';
}

// ---------------------------------------------------------------------------
// JSON envelope: { message, signature: {canon, alg, key_id, sig} }
// ---------------------------------------------------------------------------

function signJsonEnvelope(message, { keyId, privateKey }) {
  if (keyIdFromRawPublicKey(rawPublicKey(privateKey)) !== keyId) throw new Error('keyId does not match the private key');
  const sig = crypto.sign(null, jcsBytes(message), privateKey).toString('base64url');
  return { message, signature: { canon: 'jcs-rfc8785', alg: 'Ed25519', key_id: keyId, sig } };
}

function verifyJsonEnvelope(env, opts) {
  const s = env && env.signature;
  if (!s || typeof s !== 'object') return res('SIGNATURE_INVALID', { detail: 'no signature object' });
  if (s.canon !== 'jcs-rfc8785') return res('CANON_UNKNOWN', { detail: `canon ${String(s.canon)}` });
  let bytes;
  try {
    bytes = jcsBytes(env.message, { producerRules: false });
  } catch (e) {
    if (e instanceof JcsError) return res('CANON_MISMATCH', { detail: e.message });
    throw e;
  }
  return verifyArtifact(
    {
      alg: s.alg,
      keyId: s.key_id,
      purpose: opts.purpose,
      sig: s.sig,
      signedBytes: bytes,
      claimedTime: opts.claimedTime,
      embeddedPublicKey: opts.embeddedPublicKey,
      timeProof: opts.timeProof,
    },
    opts,
  );
}

// ---------------------------------------------------------------------------
// CBOR + COSE_Sign1 (RFC 9052), Ed25519 only
// ---------------------------------------------------------------------------

class CborTag {
  constructor(tag, value) {
    this.tag = tag;
    this.value = value;
  }
}
class CborError extends Error {}

function cborHead(major, n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`cbor: bad length/value ${n}`);
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
  if (n < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  }
  if (n < 0x100000000) {
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(n, 1);
    return b;
  }
  const b = Buffer.alloc(9);
  b[0] = (major << 5) | 27;
  b.writeBigUInt64BE(BigInt(n), 1);
  return b;
}

function cborEncode(v) {
  if (v === false) return Buffer.from([0xf4]);
  if (v === true) return Buffer.from([0xf5]);
  if (v === null) return Buffer.from([0xf6]);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('cbor: only safe integers are supported');
    return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  }
  if (typeof v === 'string') {
    const b = Buffer.from(v, 'utf8');
    return Buffer.concat([cborHead(3, b.length), b]);
  }
  if (Buffer.isBuffer(v)) return Buffer.concat([cborHead(2, v.length), v]);
  if (Array.isArray(v)) return Buffer.concat([cborHead(4, v.length), ...v.map(cborEncode)]);
  if (v instanceof Map) {
    const pairs = [...v].map(([k, val]) => [cborEncode(k), cborEncode(val)]);
    pairs.sort((a, b) => Buffer.compare(a[0], b[0]));
    return Buffer.concat([cborHead(5, v.size), ...pairs.flat()]);
  }
  if (v instanceof CborTag) return Buffer.concat([cborHead(6, v.tag), cborEncode(v.value)]);
  throw new Error('cbor: unsupported value');
}

// Addendum 2 rule 4: invalid UTF-8 rejected, a leading U+FEFF KEPT.
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function cborDecode(bytes) {
  const buf = Buffer.from(bytes);
  let i = 0;
  const fail = (m) => {
    throw new CborError(`cbor: ${m} at ${i}`);
  };
  const need = (n) => {
    if (i + n > buf.length) fail('truncated');
  };
  const arg = (info) => {
    if (info < 24) return info;
    if (info === 24) {
      need(1);
      return buf[i++];
    }
    if (info === 25) {
      need(2);
      const v = buf.readUInt16BE(i);
      i += 2;
      return v;
    }
    if (info === 26) {
      need(4);
      const v = buf.readUInt32BE(i);
      i += 4;
      return v;
    }
    if (info === 27) {
      need(8);
      const v = buf.readBigUInt64BE(i);
      i += 8;
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) fail('integer too large');
      return Number(v);
    }
    return fail('indefinite or reserved length');
  };
  const item = (depth) => {
    if (depth > 16) fail('nesting too deep');
    need(1);
    const ib = buf[i++];
    const major = ib >> 5;
    const info = ib & 0x1f;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      return fail('unsupported simple/float');
    }
    const n = arg(info);
    switch (major) {
      case 0:
        return n;
      case 1:
        return -1 - n;
      case 2:
        need(n);
        i += n;
        return Buffer.from(buf.subarray(i - n, i));
      case 3: {
        need(n);
        i += n;
        try {
          return STRICT_UTF8.decode(buf.subarray(i - n, i));
        } catch {
          return fail('invalid UTF-8 text string');
        }
      }
      case 4: {
        const a = [];
        for (let k = 0; k < n; k++) a.push(item(depth + 1));
        return a;
      }
      case 5: {
        const m = new Map();
        for (let k = 0; k < n; k++) {
          const key = item(depth + 1);
          if (typeof key !== 'number' && typeof key !== 'string') fail('map key must be int or text');
          if (m.has(key)) fail('duplicate map key');
          m.set(key, item(depth + 1));
        }
        return m;
      }
      case 6:
        return new CborTag(n, item(depth + 1));
      default:
        return fail('unsupported major type');
    }
  };
  const v = item(0);
  if (i !== buf.length) fail('trailing bytes');
  return v;
}

const COSE_SIGN1_TAG = 18;
const H_ALG = 1;
const H_CONTENT_TYPE = 3;
const H_KID = 4;
const H_CANON = 'canon';
const ALG_EDDSA = -8;

function sigStructure(protectedBytes, payload) {
  return cborEncode(['Signature1', protectedBytes, Buffer.alloc(0), payload]);
}

function signCoseSign1({ message, keyId, privateKey, contentType }) {
  if (!/^[0-9a-f]{16}$/.test(keyId)) throw new Error('keyId must be 16 lowercase hex');
  if (keyIdFromRawPublicKey(rawPublicKey(privateKey)) !== keyId) throw new Error('keyId does not match the private key');
  const payload = jcsBytes(message);
  const prot = cborEncode(new Map([
    [H_ALG, ALG_EDDSA],
    [H_CONTENT_TYPE, contentType],
    [H_KID, Buffer.from(keyId, 'hex')],
    [H_CANON, 'jcs-rfc8785'],
  ]));
  const sig = crypto.sign(null, sigStructure(prot, payload), privateKey);
  return cborEncode(new CborTag(COSE_SIGN1_TAG, [prot, new Map(), payload, sig]));
}

const coseFail = (result, detail) => ({ result, notes: [], warnings: [], detail });

function verifyCoseSign1(bytes, opts) {
  let outer;
  try {
    outer = cborDecode(bytes);
  } catch (e) {
    return coseFail('COSE_MALFORMED', e.message);
  }
  if (!(outer instanceof CborTag) || outer.tag !== COSE_SIGN1_TAG || !Array.isArray(outer.value) || outer.value.length !== 4) {
    return coseFail('COSE_MALFORMED', 'not a tagged COSE_Sign1 array of four');
  }
  const [protBytes, unprot, payload, signature] = outer.value;
  if (!Buffer.isBuffer(protBytes) || !(unprot instanceof Map) || !Buffer.isBuffer(payload) || !Buffer.isBuffer(signature)) {
    return coseFail('COSE_MALFORMED', 'element types');
  }
  let prot;
  try {
    prot = protBytes.length === 0 ? new Map() : cborDecode(protBytes);
  } catch (e) {
    return coseFail('COSE_MALFORMED', `protected header: ${e.message}`);
  }
  if (!(prot instanceof Map)) return coseFail('COSE_MALFORMED', 'protected header is not a map');

  if (prot.get(H_ALG) !== ALG_EDDSA) return coseFail('UNSUPPORTED_ALG', `protected alg ${String(prot.get(H_ALG))}`);
  if (unprot.has(H_ALG) || unprot.has(H_KID)) return coseFail('COSE_HEADER_INVALID', 'alg/kid in the unprotected header');
  const kid = prot.get(H_KID);
  if (!Buffer.isBuffer(kid) || kid.length !== 8) return coseFail('COSE_HEADER_INVALID', 'protected kid (8 bytes) required');
  if (prot.get(H_CANON) !== 'jcs-rfc8785') return coseFail('CANON_UNKNOWN', `canon ${String(prot.get(H_CANON))}`);

  try {
    const text = STRICT_UTF8.decode(payload);
    if (!jcsBytes(parseJcsJson(text), { producerRules: false }).equals(payload)) {
      return coseFail('CANON_MISMATCH', 'payload is not its own JCS form');
    }
  } catch (e) {
    if (e instanceof JcsError || e instanceof TypeError) return coseFail('CANON_MISMATCH', e.message);
    throw e;
  }

  return verifyArtifact(
    {
      alg: 'Ed25519',
      keyId: kid.toString('hex'),
      purpose: opts.purpose,
      sig: signature.toString('base64url'),
      signedBytes: sigStructure(protBytes, payload),
      claimedTime: opts.claimedTime,
      embeddedPublicKey: opts.embeddedPublicKey,
      timeProof: opts.timeProof,
    },
    opts,
  );
}

// ---------------------------------------------------------------------------
// Dashboard adapter: the legacy signatures already in production
// ---------------------------------------------------------------------------

/** Purposes (draft section 3). */
const PURPOSES = Object.freeze({ WARD_TIP: 'ward-tip', VOLT_BUNDLE: 'volt-bundle', REPORT: 'report', FACTS: 'facts', APPROVAL: 'approval' });

/** The honest line every verifier result carries when no key set is configured. */
const KEYSET_NOT_CONFIGURED = 'keyset: not configured';

/**
 * Verify one legacy dashboard signature by key_id against a configured key set.
 * sig and embeddedPublicKey may be standard base64 (what the dashboard writes)
 * or base64url. signedBytes is the exact byte string the signer signed (the
 * caller canonicalises under the artifact's own profile, e.g. quox-sortkeys-v1
 * for reports, the raw tip_chain_hash string for WARD tips). Never throws.
 *
 * @param {{alg?:string, keyId:string, purpose:string, sig:string, signedBytes:Buffer|Uint8Array|string,
 *          claimedTime:string, embeddedPublicKey?:string|null, timeProof?:object}} a
 * @param {{keyset:object|null, pinnedRoots:object[], lastSeenSeq?:number|null, trustedTimeAuthorities?:object[]}} ctx
 */
function verifyLegacySignature(a, ctx) {
  try {
    const sig = toBase64Url(a.sig);
    if (!sig) return res('SIGNATURE_INVALID', { detail: 'signature is not strict base64 or base64url' });
    let embedded;
    if (a.embeddedPublicKey !== undefined && a.embeddedPublicKey !== null && a.embeddedPublicKey !== '') {
      embedded = toBase64Url(a.embeddedPublicKey);
      if (!embedded) return res('EMBEDDED_KEY_MISMATCH', { detail: 'embedded public key is not strict base64' });
    }
    const signedBytes = typeof a.signedBytes === 'string' ? Buffer.from(a.signedBytes, 'utf8') : a.signedBytes;
    return verifyArtifact(
      {
        alg: a.alg === undefined || a.alg === null || String(a.alg).toLowerCase() === 'ed25519' ? 'Ed25519' : String(a.alg),
        keyId: a.keyId,
        purpose: a.purpose,
        sig,
        signedBytes,
        claimedTime: a.claimedTime,
        embeddedPublicKey: embedded,
        timeProof: a.timeProof,
      },
      ctx,
    );
  } catch (e) {
    return res('SIGNATURE_INVALID', { detail: `verify error: ${e && e.message}` });
  }
}

/** A pinned root entry {key_id, alg, public_key} from a base64url (or base64) raw 32-byte public key. */
function pinnedRootFromPublicKey(publicKey) {
  const u = toBase64Url(String(publicKey || '').trim());
  const raw = u ? decodeBase64Url(u) : null;
  if (!raw || raw.length !== 32) throw new KeysetError('KEYSET_INVALID', 'root public key must be base64url of a raw 32-byte Ed25519 key');
  return { key_id: keyIdFromRawPublicKey(raw), alg: 'Ed25519', public_key: raw.toString('base64url') };
}

/**
 * Read and verify a key set file. Never throws.
 * -> { ok:true, keyset, pinnedRoots, seq } | { ok:false, code, detail }
 */
function loadKeysetFile(path, rootPublicKey, { lastSeenSeq = null, readFile = fs.readFileSync } = {}) {
  let pinnedRoots;
  try {
    pinnedRoots = [pinnedRootFromPublicKey(rootPublicKey)];
  } catch (e) {
    return { ok: false, code: 'KEYSET_INVALID', detail: e.message };
  }
  let doc;
  try {
    doc = parseJcsJson(String(readFile(path, 'utf8')));
  } catch (e) {
    return { ok: false, code: 'KEYSET_INVALID', detail: `key set file ${path} could not be read as strict JSON: ${e.message}` };
  }
  try {
    const ks = verifyKeyset(doc, { pinnedRoots, lastSeenSeq });
    return { ok: true, keyset: ks, pinnedRoots, seq: ks.seq };
  } catch (e) {
    if (e instanceof KeysetError) return { ok: false, code: e.code, detail: e.message };
    return { ok: false, code: 'KEYSET_INVALID', detail: e.message };
  }
}

/** One row per key for `quox trust keys list`. */
function describeKeys(ks) {
  return ks.keys.map((k) => ({
    key_id: k.key_id,
    purposes: k.purposes.slice(),
    not_before: k.not_before,
    not_after: k.not_after,
    status: k.status,
    revoked_at: k.revoked_at,
    revocation_reason: k.revocation_reason,
  }));
}

/**
 * Build and sign a key set (operator tool). Keys are PUBLIC keys; the root
 * private key is supplied by the operator and never stored. Returns the
 * signed document; it verifies against pinnedRootFromPublicKey(root).
 *
 * @param {{issuer:string, seq:number, issuedAt:string,
 *          keys:Array<{publicKey:Buffer|Uint8Array, purposes:string[], notBefore:string, notAfter?:string|null,
 *                      status?:'active'|'retired'|'revoked', revokedAt?:string|null, revocationReason?:string|null}>,
 *          rootPrivateKey: import('crypto').KeyObject}} input
 */
function buildKeyset({ issuer, seq, issuedAt, keys, rootPrivateKey }) {
  const doc = {
    type: 'quox-keyset',
    version: 1,
    issuer,
    seq,
    issued_at: issuedAt,
    keys: keys.map((k) => {
      const raw = Buffer.from(k.publicKey);
      if (raw.length !== 32) throw new KeysetError('KEYSET_INVALID', 'every key must be a raw 32-byte Ed25519 public key');
      return {
        key_id: keyIdFromRawPublicKey(raw),
        alg: 'Ed25519',
        public_key: raw.toString('base64url'),
        purposes: k.purposes.slice(),
        not_before: k.notBefore,
        not_after: k.notAfter === undefined ? null : k.notAfter,
        status: k.status || 'active',
        revoked_at: k.revokedAt === undefined ? null : k.revokedAt,
        revocation_reason: k.revocationReason === undefined ? null : k.revocationReason,
      };
    }),
  };
  const rootRaw = rawPublicKey(rootPrivateKey);
  if (doc.keys.some((k) => k.key_id === keyIdFromRawPublicKey(rootRaw))) {
    throw new KeysetError('KEYSET_INVALID', 'the root key never signs artifacts, so it must not be listed in the set');
  }
  // Producer rules ON: refuse a non-NFC string rather than sign it.
  const sig = crypto.sign(null, jcsBytes(doc), rootPrivateKey).toString('base64url');
  const signed = { ...doc, set_signatures: [{ key_id: keyIdFromRawPublicKey(rootRaw), alg: 'Ed25519', sig }] };
  parseKeyset(signed);
  return signed;
}

module.exports = {
  // jcs / profiles
  JCS_MAX_DEPTH,
  JcsError,
  jcsCanonicalize,
  jcsBytes,
  parseJcsJson,
  sortkeysV1,
  CANON_PROFILES,
  // key sets
  KeysetError,
  decodeBase64Url,
  decodeBase64Std,
  toBase64Url,
  parseUtcTime,
  keyIdFromRawPublicKey,
  ed25519PublicKeyFromRaw,
  ed25519PrivateKeyFromSeed,
  rawPublicKey,
  verifyEd25519,
  parseKeyset,
  keysetSignedBytes,
  verifyKeyset,
  resolveKey,
  // rules + envelopes
  verifyArtifact,
  isTrusted,
  signJsonEnvelope,
  verifyJsonEnvelope,
  CborTag,
  CborError,
  cborEncode,
  cborDecode,
  signCoseSign1,
  verifyCoseSign1,
  // dashboard adapter + operator tools
  PURPOSES,
  KEYSET_NOT_CONFIGURED,
  verifyLegacySignature,
  pinnedRootFromPublicKey,
  loadKeysetFile,
  describeKeys,
  buildKeyset,
};
