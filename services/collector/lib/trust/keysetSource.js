'use strict';
/**
 * TRUST-LAYER P1: the key set every collector-side verifier resolves key ids against.
 *
 * Source: the signed key set file at the governed setting trust.keyset_path
 * (TRUST_SIGNER_SET_PATH), verified against the pinned root trust.root_public_key
 * (TRUST_ROOT_ANCHOR). See lib/trust/trustSettings.js.
 *
 * loadTrustContext() answers one of three things, and every verifier passes it on honestly:
 *   - { configured: false, keyset: 'not configured' }: neither setting is stored. Verifiers
 *     behave EXACTLY as before (single pinned WARD key) and say "keyset: not configured".
 *   - { configured: true, ok: true, ctx }: the set verified; ctx is the rule-engine context
 *     ({ keyset, pinnedRoots, lastSeenSeq }) verifiers hand to trustCore.verifyLegacySignature.
 *   - { configured: true, ok: false, code, detail }: configured but the file is missing, not
 *     strict JSON, badly signed or rolled back. Verifiers FAIL with that code; they never fall
 *     back to the single pinned key (that would let a broken key set silently downgrade).
 *
 * Rollback: the highest seq accepted is stored PER ISSUER in the collector DB (table
 * trust_keyset_seq, setSeqStore(voltDb) at boot), so a restart cannot roll the set back; a read
 * with a lower seq than the stored floor is KEYSET_ROLLBACK. Only a set whose root signature
 * verified ever raises the floor. With no DB wired (tests, a store that will not open) the floor is
 * kept in memory for this process only.
 */

const fs = require('fs');
const trust = require('./core.js');
const { keysetConfig } = require('./trustSettings.js');

const DEFAULT_TTL_MS = 30000;
let _cache = null; // { at, path, root, result }
const _memFloor = new Map(); // issuer -> highest seq, used when no DB is wired
let _seqDb = null;

/** Wire the durable per-issuer floor (the collector's voltDb). Creates the table if needed. */
function setSeqStore(db) {
  _seqDb = null;
  if (!db) return;
  db.exec(`CREATE TABLE IF NOT EXISTS trust_keyset_seq (
    issuer TEXT PRIMARY KEY,
    highest_seq INTEGER NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  _seqDb = db;
}

/** The highest seq accepted for an issuer (durable when a DB is wired), or null. */
function highestSeenSeq(issuer) {
  if (_seqDb) {
    const row = _seqDb.prepare('SELECT highest_seq FROM trust_keyset_seq WHERE issuer = ?').get(issuer);
    return row ? row.highest_seq : null;
  }
  return _memFloor.has(issuer) ? _memFloor.get(issuer) : null;
}

function raiseFloor(issuer, seq) {
  if (_seqDb) {
    _seqDb.prepare(`INSERT INTO trust_keyset_seq (issuer, highest_seq, updated_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(issuer) DO UPDATE SET highest_seq = excluded.highest_seq, updated_at = excluded.updated_at
      WHERE excluded.highest_seq > trust_keyset_seq.highest_seq`).run(issuer, seq);
    return;
  }
  const cur = _memFloor.get(issuer);
  if (cur === undefined || seq > cur) _memFloor.set(issuer, seq);
}

const NOT_CONFIGURED = Object.freeze({ configured: false, keyset: 'not configured', note: trust.KEYSET_NOT_CONFIGURED });

/**
 * @param {object} [deps] { resolver, readFile, ttlMs, now }
 */
function loadTrustContext({ resolver, readFile = fs.readFileSync, ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
  const cfg = keysetConfig({ resolver });
  if (!cfg.configured) return NOT_CONFIGURED;
  const t = now();
  if (_cache && _cache.path === cfg.path && _cache.root === cfg.rootPublicKey && t - _cache.at < ttlMs) return _cache.result;

  // Signature first (no seq floor yet: the issuer is only known once the set parses), then the
  // per-issuer floor. Only a set that verified raises the floor.
  let loaded = trust.loadKeysetFile(cfg.path, cfg.rootPublicKey, { readFile });
  let floor = null;
  if (loaded.ok) {
    try {
      floor = highestSeenSeq(loaded.keyset.issuer);
    } catch (e) {
      loaded = { ok: false, code: 'KEYSET_INVALID', detail: `key set seq floor unreadable: ${e && e.message}` };
    }
  }
  if (loaded.ok && floor !== null && loaded.seq < floor) {
    loaded = { ok: false, code: 'KEYSET_ROLLBACK', detail: `seq ${loaded.seq} is lower than the highest seq ${floor} accepted for ${loaded.keyset.issuer}` };
  }
  let result;
  if (loaded.ok) {
    try { raiseFloor(loaded.keyset.issuer, loaded.seq); } catch (e) { console.warn('[trust] could not store the key set seq floor:', e && e.message); }
    result = {
      configured: true,
      ok: true,
      keyset: 'configured',
      seq: loaded.seq,
      issuer: loaded.keyset.issuer,
      path: cfg.path,
      root_key_id: loaded.pinnedRoots[0].key_id,
      ctx: { keyset: loaded.keyset, pinnedRoots: loaded.pinnedRoots, lastSeenSeq: floor },
    };
  } else {
    result = { configured: true, ok: false, keyset: 'configured', code: loaded.code, detail: loaded.detail, path: cfg.path };
  }
  _cache = { at: t, path: cfg.path, root: cfg.rootPublicKey, result };
  return result;
}

/**
 * Verify one legacy dashboard signature through the key set. Returns null when no key set is
 * configured (the caller keeps its pre-P1 path), else a shared trust result
 * { result, notes, warnings, keyId?, detail? }.
 */
function verifyWithKeyset(trustCtx, artifact) {
  if (!trustCtx || !trustCtx.configured) return null;
  if (!trustCtx.ok) return { result: trustCtx.code, notes: [], warnings: [], detail: trustCtx.detail };
  return trust.verifyLegacySignature(artifact, trustCtx.ctx);
}

/** The fields a verifier adds to its result after the rule engine ran (shared shape across verifiers). */
function trustFields(r) {
  return {
    key_source: 'keyset',
    trust_result: r.result,
    trust_warnings: r.warnings ? r.warnings.slice() : [],
    ...(r.notes && r.notes.length ? { trust_notes: r.notes.slice() } : {}),
    ...(r.keyId ? { trust_key_id: r.keyId } : {}),
  };
}

/** 'configured' | 'not configured' for a trust context the caller passed; undefined when none was passed. */
function keysetLabel(trustCtx) {
  if (trustCtx === undefined) return undefined;
  return trustCtx && trustCtx.configured ? 'configured' : 'not configured';
}

/** A plain summary for API results: never the key material, only what was decided against. */
function describeTrustContext(trustCtx) {
  if (!trustCtx || !trustCtx.configured) return { keyset: 'not configured', note: trust.KEYSET_NOT_CONFIGURED };
  if (!trustCtx.ok) return { keyset: 'configured', ok: false, code: trustCtx.code, detail: trustCtx.detail };
  return { keyset: 'configured', ok: true, seq: trustCtx.seq, issuer: trustCtx.issuer, root_key_id: trustCtx.root_key_id };
}

/** The serialisable context for a worker thread (services/ward verifyWorker): ctx only, or null. */
function workerTrust(trustCtx) {
  if (!trustCtx || !trustCtx.configured) return null;
  if (!trustCtx.ok) return { failed: { code: trustCtx.code, detail: trustCtx.detail } };
  return { ctx: trustCtx.ctx };
}

/** Drop the cached set (called when an admin stores a new key set config). The seq floor stays. */
function invalidate() {
  _cache = null;
}

/** Test-only: also forget the in-memory floor and the wired DB. */
function _resetForTest() {
  _cache = null;
  _memFloor.clear();
  _seqDb = null;
}

module.exports = { loadTrustContext, verifyWithKeyset, trustFields, keysetLabel, describeTrustContext, workerTrust, NOT_CONFIGURED, invalidate, setSeqStore, highestSeenSeq, _resetForTest };
