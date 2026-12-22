'use strict';
/**
 * TRUST-LAYER P3: key rotation + revocation drill.
 *
 * Makes throwaway Ed25519 keys (two roots, three WARD keys), builds key sets v1..v5 with them and runs WARD tips
 * through the shared rule engine every verifier uses (trustCore.verifyLegacySignature, purpose ward-tip, signed
 * bytes = the tip_chain_hash string, standard base64 signatures exactly as signing.js writes them). Each step names
 * the result the key set spec (ward KEYSET.md) requires, so a change to the engine that breaks rotation turns the
 * drill red: old tips failing after a rotation, a revoked key still verifying, a rolled-back or tampered set accepted,
 * a root rotation that strands verifiers pinned to either root.
 *
 * The keys live only for the run and are never returned; the instance's real key set is NOT rotated. Rotating the
 * real WARD key waits on the owner's key custody decision (TRUST-LAYER P2).
 *
 * Revocation is strict by design: a revoked key's old tips keep verifying only with a time proof earlier than
 * revoked_at. WARD tips carry no such proof to the rule engine today, so revoking a key rejects its old tips too
 * (step revoked_key_old_tip_without_time_proof). Rotation (retire) is the path that keeps old tips valid.
 */

const crypto = require('node:crypto');

const HOUR = 3600 * 1000;
const ISSUER = 'quox:org/quox/rotation-drill';

/** Every step, in order, with the result the spec requires. */
const DRILL_STEPS = Object.freeze([
  ['before_rotation_old_tip_valid', 'VALID', 'key set v1: a tip signed by key A verifies'],
  ['after_rotation_old_tip_still_valid', 'VALID', 'key set v2 (A retired, B active): the same old A tip still verifies'],
  ['after_rotation_new_key_valid', 'VALID', 'key set v2: a tip signed by the new key B verifies'],
  ['retired_key_signing_after_its_window', 'KEY_OUTSIDE_WINDOW', 'key set v2: A signing after its not_after is refused'],
  ['revoked_key_new_signature_rejected', 'KEY_REVOKED', 'key set v3 (A revoked): a tip A signed after revocation is refused'],
  ['revoked_key_old_tip_without_time_proof', 'KEY_REVOKED', 'key set v3: an old A tip with no time proof is refused too (revocation is strict)'],
  ['after_revocation_new_key_unaffected', 'VALID', 'key set v3: B tips still verify'],
  ['rolled_back_key_set_refused', 'KEYSET_ROLLBACK', 'v2 presented after v3 was seen is refused'],
  ['unknown_key_refused', 'UNKNOWN_KEY', 'a tip signed by a key not in the set is refused'],
  ['tampered_key_set_refused', 'KEYSET_SIGNATURE_INVALID', 'v3 edited after the root signed it is refused'],
  ['root_rotation_old_root_accepts_dual_signed_set', 'VALID', 'v4 signed by the old AND new root verifies for a verifier pinned to the old root'],
  ['root_rotation_new_root_accepts_dual_signed_set', 'VALID', 'v4 verifies for a verifier pinned to the new root'],
  ['root_rotation_new_root_only_set_refused_by_old_root', 'KEYSET_SIGNATURE_INVALID', 'v5 signed by the new root only is refused by a verifier still pinned to the old root'],
].map(([id, expect, what]) => Object.freeze({ id, expect, what })));

function newKey(core) {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = core.rawPublicKey(privateKey);
  return { privateKey, raw, keyId: core.keyIdFromRawPublicKey(raw) };
}

/** A WARD tip as signing.js makes one: Ed25519 over the tip_chain_hash string, standard base64. */
function signTip(key, createdAt) {
  const tipChainHash = crypto.randomBytes(32).toString('hex');
  const sig = crypto.sign(null, Buffer.from(tipChainHash, 'utf8'), key.privateKey).toString('base64');
  return { tip_chain_hash: tipChainHash, sig, key_id: key.keyId, created_at: createdAt };
}

/** A second root's set signature over the same bytes (KEYSET.md: a root rotation set is signed by both roots). */
function addRootSignature(core, doc, root) {
  const sig = crypto.sign(null, core.keysetSignedBytes(doc), root.privateKey).toString('base64url');
  return { ...doc, set_signatures: [...doc.set_signatures, { key_id: root.keyId, alg: 'Ed25519', sig }] };
}

/**
 * @param {{now?: () => number, core?: object}} [opts] core defaults to the shared trust core (lib/trust/core.js);
 *   tests inject a wrapped one to prove a broken engine fails the drill.
 * @returns {{ok:boolean, steps:object[], key_ids:object, keyset_seqs:number[], ran_at:string}}
 */
function runRotationDrill({ now = Date.now, core = require('./core.js') } = {}) {
  const t0 = now() - 4 * HOUR;
  const at = (h) => new Date(t0 + h * HOUR).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const purposes = [core.PURPOSES.WARD_TIP];

  const root1 = newKey(core);
  const root2 = newKey(core);
  const a = newKey(core);
  const b = newKey(core);
  const stranger = newKey(core);
  const pin = (root) => [core.pinnedRootFromPublicKey(root.raw.toString('base64url'))];

  const keyEntry = (key, extra) => ({ publicKey: key.raw, purposes, ...extra });
  const build = (seq, keys, root = root1) => core.buildKeyset({ issuer: ISSUER, seq, issuedAt: at(seq), keys, rootPrivateKey: root.privateKey });

  // v1: A active. v2: A retired at +1h, B active from +1h. v3: A revoked at +2h. v4: v3's keys, dual-signed. v5: new root only.
  const v1 = build(1, [keyEntry(a, { notBefore: at(0) })]);
  const v2Keys = [
    keyEntry(a, { notBefore: at(0), notAfter: at(1), status: 'retired' }),
    keyEntry(b, { notBefore: at(1) }),
  ];
  const v2 = build(2, v2Keys);
  const v3Keys = [
    keyEntry(a, { notBefore: at(0), notAfter: at(1), status: 'revoked', revokedAt: at(2), revocationReason: 'rotation drill' }),
    keyEntry(b, { notBefore: at(1) }),
  ];
  const v3 = build(3, v3Keys);
  const v3Tampered = { ...v3, keys: v3.keys.map((k) => (k.key_id === a.keyId ? { ...k, status: 'active', revoked_at: null, revocation_reason: null } : k)) };
  const v4 = addRootSignature(core, build(4, v3Keys), root2);
  const v5 = build(5, v3Keys, root2);

  const oldA = signTip(a, at(0.5));
  const lateA = signTip(a, at(1.5));
  const afterRevokeA = signTip(a, at(2.5));
  const newB = signTip(b, at(1.5));
  const strangerTip = signTip(stranger, at(1.5));

  const verify = (tip, keyset, roots = pin(root1), lastSeenSeq = null) => core.verifyLegacySignature({
    keyId: tip.key_id, purpose: core.PURPOSES.WARD_TIP, sig: tip.sig,
    signedBytes: Buffer.from(tip.tip_chain_hash, 'utf8'), claimedTime: tip.created_at,
  }, { keyset, pinnedRoots: roots, lastSeenSeq });

  const runs = {
    before_rotation_old_tip_valid: () => verify(oldA, v1),
    after_rotation_old_tip_still_valid: () => verify(oldA, v2, pin(root1), 1),
    after_rotation_new_key_valid: () => verify(newB, v2, pin(root1), 1),
    retired_key_signing_after_its_window: () => verify(lateA, v2, pin(root1), 1),
    revoked_key_new_signature_rejected: () => verify(afterRevokeA, v3, pin(root1), 2),
    revoked_key_old_tip_without_time_proof: () => verify(oldA, v3, pin(root1), 2),
    after_revocation_new_key_unaffected: () => verify(newB, v3, pin(root1), 2),
    rolled_back_key_set_refused: () => verify(newB, v2, pin(root1), 3),
    unknown_key_refused: () => verify(strangerTip, v3, pin(root1), 3),
    tampered_key_set_refused: () => verify(afterRevokeA, v3Tampered, pin(root1), 3),
    root_rotation_old_root_accepts_dual_signed_set: () => verify(newB, v4, pin(root1), 3),
    root_rotation_new_root_accepts_dual_signed_set: () => verify(newB, v4, pin(root2), 3),
    root_rotation_new_root_only_set_refused_by_old_root: () => verify(newB, v5, pin(root1), 4),
  };

  const steps = DRILL_STEPS.map((s) => {
    let r;
    try { r = runs[s.id](); } catch (e) { r = { result: 'DRILL_ERROR', detail: e && e.message }; }
    return {
      id: s.id, what: s.what, expect: s.expect, got: r.result, ok: r.result === s.expect,
      warnings: Array.isArray(r.warnings) ? r.warnings.slice() : [], notes: Array.isArray(r.notes) ? r.notes.slice() : [],
      ...(r.detail ? { detail: String(r.detail) } : {}),
    };
  });

  return {
    ok: steps.every((s) => s.ok),
    steps,
    key_ids: { root_old: root1.keyId, root_new: root2.keyId, ward_a: a.keyId, ward_b: b.keyId, stranger: stranger.keyId },
    keyset_seqs: [v1.seq, v2.seq, v3.seq, v4.seq, v5.seq],
    ran_at: new Date(now()).toISOString(),
  };
}

module.exports = { runRotationDrill, DRILL_STEPS };
