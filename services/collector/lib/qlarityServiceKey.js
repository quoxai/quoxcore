/**
 * BROWSERQ P0: the governed Qlarity service key.
 *
 * Qlarity honours an org's allowlist only when the request carries
 * X-Qlarity-Service-Key equal to its key. That key used to exist only as an
 * env var nobody set, so per-org allowlists were silently ignored. Now the
 * collector MINTS it (32 random bytes, hex) into the `qlarity-key` named
 * volume at boot, which is mounted in exactly two containers: here (rw) and
 * qlarity (ro). Rotation is an install-admin + step-up action
 * (lib/qlarityKeyRoutes.js). QLARITY_SERVICE_KEY env, if set, still wins.
 *
 * Qlarity runs as a different uid (pwuser, 1000:1000) from the collector
 * (quox, 1001, member of group node = 1000). The file is therefore written
 * 0640 in the shared group 1000, never world-readable. Writes are atomic:
 * tmp file in the same dir, fsync, rename, fsync the dir.
 *
 * The key never reaches a log line, an error body or an AEE payload. Only
 * its fingerprint (first 8 hex of sha256) and the rotation time are shown.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const KEY_DIR = '/var/lib/qlarity-key';
const KEY_FILE_NAME = 'service.key';
const ROTATED_AT_FILE_NAME = 'rotated_at';
// Group `node` in the collector image == pwuser's primary group in qlarity's.
const SHARED_GID = 1000;
const MAX_KEY_BYTES = 4096;

function fingerprint(key) {
  return key ? crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 8) : null;
}

function writeAtomic(dir, name, content, { gid = SHARED_GID, mode = 0o640 } = {}) {
  const final = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.fchmodSync(fd, mode); // umask may have narrowed the open mode
    try { fs.fchownSync(fd, -1, gid); } catch (err) {
      // Without the shared group qlarity cannot read the key; say so by code.
      console.warn(`[QLarity] service key file group could not be set (${err.code || 'error'}); qlarity may not be able to read it`);
    }
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmp, final);
  try {
    const dfd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch { /* directory fsync is best effort on filesystems that refuse it */ }
}

function readKeyFile(dir = KEY_DIR) {
  let raw;
  try { raw = fs.readFileSync(path.join(dir, KEY_FILE_NAME), 'utf8'); } catch { return null; }
  if (Buffer.byteLength(raw) > MAX_KEY_BYTES) return null;
  return raw.trim() || null;
}

function readRotatedAt(dir = KEY_DIR) {
  try {
    const v = fs.readFileSync(path.join(dir, ROTATED_AT_FILE_NAME), 'utf8').trim();
    return v && !Number.isNaN(Date.parse(v)) ? v : null;
  } catch { return null; }
}

const mint = () => crypto.randomBytes(32).toString('hex');

/** Boot: mint a key if none exists. Never overwrites. -> { minted, fingerprint } */
function ensureKey({ dir = KEY_DIR, gid = SHARED_GID } = {}) {
  const existing = readKeyFile(dir);
  if (existing) return { minted: false, fingerprint: fingerprint(existing) };
  const key = mint();
  writeAtomic(dir, KEY_FILE_NAME, `${key}\n`, { gid });
  return { minted: true, fingerprint: fingerprint(key) };
}

/** Replace the key. -> { old_fingerprint, new_fingerprint, rotated_at } (no key material). */
function rotateKey({ dir = KEY_DIR, gid = SHARED_GID, now = () => new Date() } = {}) {
  const oldKey = readKeyFile(dir);
  const key = mint();
  const rotatedAt = now().toISOString();
  writeAtomic(dir, KEY_FILE_NAME, `${key}\n`, { gid });
  writeAtomic(dir, ROTATED_AT_FILE_NAME, `${rotatedAt}\n`, { gid });
  return { old_fingerprint: fingerprint(oldKey), new_fingerprint: fingerprint(key), rotated_at: rotatedAt };
}

/**
 * What the proxy sends: env QLARITY_SERVICE_KEY if set (back-compat), else
 * the minted file. Read per call, so a rotation needs no restart.
 */
function createKeySource({ dir = KEY_DIR, env = process.env } = {}) {
  const envKey = () => String(env.QLARITY_SERVICE_KEY || '').trim() || null;
  function current() { return envKey() || readKeyFile(dir); }
  function status() {
    const e = envKey();
    const f = readKeyFile(dir);
    const k = e || f;
    const out = { fingerprint: fingerprint(k), rotated_at: readRotatedAt(dir), source: e ? 'env' : (f ? 'file' : null) };
    if (e && f && e !== f) out.env_override_active = true;
    return out;
  }
  return { current, status };
}

/**
 * Enforced only when the collector holds a key AND qlarity reports it holds
 * the SAME one (fingerprints match). Unreachable qlarity = not enforced.
 *
 * A FAILED /health (throw or timeout, up to 3s) is remembered as "not
 * enforced" for HEALTH_FAIL_CACHE_MS per health fetcher, so a down qlarity
 * does not cost every allowlist GET a 3s wait (VULCAN). A success is never
 * cached: a stale TRUE could claim enforcement qlarity no longer has.
 */
const HEALTH_FAIL_CACHE_MS = 10_000;
const healthFailedAt = new WeakMap();

async function enforcementStatus({ keySource, fetchQlarityHealth, now = Date.now }) {
  const s = keySource.status();
  let enforced = false;
  if (s.fingerprint) {
    const failedAt = healthFailedAt.get(fetchQlarityHealth);
    if (failedAt === undefined || now() - failedAt >= HEALTH_FAIL_CACHE_MS) {
      try {
        const h = await fetchQlarityHealth();
        healthFailedAt.delete(fetchQlarityHealth);
        enforced = Boolean(h && h.org_allowlists === 'enforced' && h.key_fingerprint === s.fingerprint);
      } catch {
        healthFailedAt.set(fetchQlarityHealth, now());
        enforced = false;
      }
    }
  }
  return { enforced, fingerprint: s.fingerprint, rotated_at: s.rotated_at };
}

module.exports = {
  KEY_DIR, KEY_FILE_NAME, SHARED_GID, HEALTH_FAIL_CACHE_MS,
  fingerprint, ensureKey, rotateKey, readRotatedAt, readKeyFile, createKeySource, enforcementStatus,
};
