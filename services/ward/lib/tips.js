/**
 * WARD Tips — checkpoint creation, signing, and meta-chain support.
 * SPEC §8, §12, §13
 */

import { randomUUID } from 'crypto';
import { getChain, getChainHead, getEntryBySeq, insertTip, getLatestTip } from './store.js';
import { payloadHash } from './crypto.js';
import { signTipHash } from './signing.js';
import { witness } from './witness.js';

/**
 * Create a tip (checkpoint) for a chain at the current head.
 *
 * @param {string} chainId - The chain to checkpoint
 * @param {object} [opts]
 * @param {string} [opts.notes] - Human-readable annotation
 * @param {object} [opts.keypair] - { privateKey, keyId } for Ed25519 signing
 * @returns {object|null} The tip, or null if chain empty/not found
 */
export function createTip(chainId, opts = {}) {
  const tip = buildTip(chainId, opts);
  if (!tip) return null;

  // Sign the tip if a keypair is provided (SPEC §12.2)
  if (opts.keypair && opts.keypair.privateKey) {
    tip.sig = signTipHash(tip.tip_chain_hash, opts.keypair.privateKey);
    tip.key_id = opts.keypair.keyId || null;
  }

  insertTip(tip);
  return tip;
}

/**
 * The unsigned, unpersisted tip for a chain at its current head (createTip without the sign and insert).
 * @returns {object|null} null if the chain is empty or not found
 */
export function buildTip(chainId, opts = {}) {
  const chain = getChain(chainId);
  if (!chain || chain.head_seq === 0) return null;

  const headEntry = getEntryBySeq(chainId, chain.head_seq);
  if (!headEntry) return null;

  return {
    tip_id: randomUUID(),
    chain_id: chainId,
    tip_seq: chain.head_seq,
    tip_chain_hash: headEntry.chain_hash,
    entry_count: chain.entry_count,
    created_at: new Date().toISOString(),
    sig: null,
    key_id: null,
    sink_ref: null,
    notes: opts.notes || null
  };
}

/** TRUST-LAYER P2: the plain reason recorded on a tip the signer did not sign. */
export function unsignedNote(notes, err) {
  const why = String((err && (err.code || err.message)) || err || 'unknown').slice(0, 160);
  return `${notes ? `${notes} | ` : ''}unsigned: signer did not sign (${why})`;
}

/**
 * TRUST-LAYER P2 signer mode: sign a built tip through the signer boundary (typed ward-tip request), never a
 * local key. On any signer failure the tip stays unsigned with a plain reason in notes; nothing self-mints a
 * signature. Persists the tip either way. Never throws for a signer failure.
 *
 * @param {object} tip from buildTip()
 * @param {{signTip: function({chain_id,tip_seq,tip_chain_hash}): Promise<{sig:string,key_id:string}>}} signer
 * @returns {Promise<{tip: object, signed: boolean, error: string|null}>}
 */
export async function signAndInsertTip(tip, signer) {
  let error = null;
  try {
    if (!signer || typeof signer.signTip !== 'function') {
      const e = new Error('signer not configured'); e.code = 'signer_not_configured'; throw e;
    }
    const r = await signer.signTip({ chain_id: tip.chain_id, tip_seq: tip.tip_seq, tip_chain_hash: tip.tip_chain_hash });
    if (!r || typeof r.sig !== 'string' || !r.sig || typeof r.key_id !== 'string' || !r.key_id) {
      const e = new Error('signer answered without a signature'); e.code = 'signer_bad_response'; throw e;
    }
    tip.sig = r.sig;
    tip.key_id = r.key_id;
  } catch (err) {
    error = String((err && (err.code || err.message)) || err);
    tip.sig = null;
    tip.key_id = null;
    tip.notes = unsignedNote(tip.notes, err);
  }
  insertTip(tip);
  return { tip, signed: !!tip.sig, error };
}

/** TRUST-LAYER P2 signer mode: createTip through the signer (manual tip route). */
export async function createTipViaSigner(chainId, opts = {}) {
  const tip = buildTip(chainId, opts);
  if (!tip) return null;
  return (await signAndInsertTip(tip, opts.signer)).tip;
}

/**
 * Check if a tip should be created based on entry count since last tip.
 *
 * @param {string} chainId
 * @param {number} interval - Create tip every N entries (default 100)
 * @returns {boolean}
 */
export function shouldCreateTip(chainId, interval = 100) {
  // Head view without a flush: this runs after every hooked witness, and flushing here would
  // turn the group commit back into one commit per append. createTip() flushes (getChain).
  const chain = getChainHead(chainId);
  if (!chain || chain.head_seq === 0) return false;

  const lastTip = getLatestTip(chainId);
  const lastTipSeq = lastTip ? lastTip.tip_seq : 0;
  return (chain.head_seq - lastTipSeq) >= interval;
}

/**
 * Auto-create a tip if the interval has been reached.
 */
export function autoTip(chainId, interval = 100) {
  if (shouldCreateTip(chainId, interval)) {
    return createTip(chainId, { notes: `Auto-tip at interval ${interval}` });
  }
  return null;
}

/**
 * Compute payload hash for a tip (for meta-chain witnessing).
 */
export function tipPayloadHash(tip) {
  return payloadHash({
    tip_id: tip.tip_id,
    chain_id: tip.chain_id,
    tip_seq: tip.tip_seq,
    tip_chain_hash: tip.tip_chain_hash,
    entry_count: tip.entry_count,
    created_at: tip.created_at
  });
}

/**
 * Witness a tip in a meta-chain. SPEC §13
 *
 * Meta-chain source_id format: "<sub_chain_id>::<tip_seq>" (double colon separator).
 * source_kind = 'WARD', payload_hash = SHA-256 of canonical tip JSON.
 *
 * @param {string} metaChainId - The meta-chain ID (e.g. "ward:meta/quox-global")
 * @param {object} tip - The tip to witness
 * @returns {object|null} The meta-chain entry, or null
 */
export function witnessTipInMetaChain(metaChainId, tip, { durable = false } = {}) {
  const sourceId = `${tip.chain_id}::${tip.tip_seq}`;
  const hash = tipPayloadHash(tip);
  return witness({
    chainId: metaChainId,
    sourceKind: 'WARD',
    sourceId,
    payloadHash: hash,
    scope: `Meta-chain for ${metaChainId}`,
    durable
  });
}
