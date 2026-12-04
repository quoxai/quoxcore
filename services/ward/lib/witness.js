/**
 * WARD Witness Service — core witnessing logic.
 *
 * Receives source event references (kind, id, payload_hash) and appends
 * ward entries to the appropriate chain. Fire-and-forget — failures are
 * logged but never propagate to callers.
 *
 * SPEC §10, §11, INTEGRATION.md §1
 */

import { randomUUID } from 'crypto';
import { chainHashForEntry, PAYLOAD_HASH_RE } from './crypto.js';
import { getChainHead, getChainHeadWardVersion, enqueueEntry, flushPendingEntries, isEntryPending } from './store.js';

const VALID_KINDS = new Set(['AEE', 'AOCL', 'VOLT', 'WARD', 'EXTERNAL']);
// TRUST-LAYER P1 (FND_01M7XWYZJ7D9KMXW679F8MHS61): the chain-hash version new
// entries are written under. 0.1 (pipe form) stays the default so nothing
// changes on deploy; 0.2 (ward-canon-1 body, SPEC 4.4) is written only when the
// governed instance setting WARD_CHAIN_HASH_VERSION resolves to '0.2'
// (`quox trust ward-format set 0.2`, human instance admin). The collector
// injects the resolver (initWardHooks opts.chainHashVersion); with none
// injected, or one that throws or answers anything else, the writer uses 0.1.
const DEFAULT_WARD_VERSION = '0.1';
let _versionResolver = null;

/** Inject (or clear, with null) the resolver for the configured chain-hash version. */
export function setChainHashVersionResolver(fn) {
  _versionResolver = typeof fn === 'function' ? fn : null;
}

/** The version the setting asks for: '0.2' only on an exact '0.2', anything else '0.1'. Never throws. */
export function configuredChainHashVersion() {
  if (!_versionResolver) return DEFAULT_WARD_VERSION;
  try {
    return _versionResolver() === '0.2' ? '0.2' : DEFAULT_WARD_VERSION;
  } catch {
    return DEFAULT_WARD_VERSION;
  }
}

let issuerId = 'ward:default';
let enabled = false;

// Counters for observability
const counters = {
  witnessed: 0,
  duplicates: 0,
  errors: 0,
  lastWitnessedAt: null
};

/**
 * Configure the witness service.
 * @param {object} opts
 * @param {string} opts.issuerId - Identifier for this WARD instance
 */
export function configure(opts = {}) {
  if (opts.issuerId) issuerId = opts.issuerId;
}

export function enable() { enabled = true; }
export function disable() { enabled = false; }
export function isEnabled() { return enabled; }
export function getWitnessStats() { return { enabled, issuerId, ...counters }; }
export function resetWitnessStats() { counters.witnessed = 0; counters.duplicates = 0; counters.errors = 0; counters.lastWitnessedAt = null; }

/**
 * Witness a source event. Fire-and-forget.
 *
 * @param {object} params
 * @param {string} params.chainId - Target chain ID
 * @param {string} params.sourceKind - AEE | AOCL | VOLT | WARD | EXTERNAL
 * @param {string} params.sourceId - Identifier of the source event
 * @param {string} params.payloadHash - SHA-256 hex of source event canonical content
 * @param {string} [params.sourceTs] - ISO 8601 timestamp from the source event
 * @param {string[]} [params.tags] - Optional tags for filtering
 * @param {string} [params.scope] - Scope description (used if chain auto-created)
 * @param {string} [params.orgId] - ORG-VIEW-SCOPE: nullable row attribute/tag
 *   for scoping the DISPLAYED witness count to an org. Never affects chain
 *   selection, seq assignment, or hash linkage — the chain stays global.
 *   Null means genuinely unknown — never fabricated.
 * @param {boolean} [params.durable] - Group commit: the caller hands out a receipt (seq / hash /
 *   ward_entry_id), so the queue (this entry included) is committed before returning. A durable
 *   witness whose row could not be committed returns null (no receipt); the row stays queued and
 *   a later flush writes it. Fire-and-forget callers leave this off and are committed per tick.
 * @returns {object|null} The ward entry, or null if duplicate/error
 */
export function witness({ chainId, sourceKind, sourceId, payloadHash, sourceTs, tags, scope, orgId, durable = false }) {
  if (!enabled) return null;

  if (!VALID_KINDS.has(sourceKind)) {
    counters.errors++;
    console.warn(`[WARD] rejected unknown source_kind: ${sourceKind}`);
    return null;
  }

  // SPEC 6.1: payload_hash is exactly 64 lowercase hex. Anything else (a pipe,
  // a prefix, uppercase) is refused: an unchecked payload_hash is what let the
  // v0.1 delimiter-injection pair collide (vectors/trust ward-pipe-v0.1.json).
  if (typeof payloadHash !== 'string' || !PAYLOAD_HASH_RE.test(payloadHash)) {
    counters.errors++;
    console.warn(`[WARD] rejected payload_hash for ${sourceKind}/${sourceId}: not 64 lowercase hex`);
    return null;
  }

  try {
    // Get or auto-create chain. getChainHead is the in-memory head when entries for this chain
    // are queued for the next group commit (store.js), so seq/prev are assigned in call order.
    const chain = getChainHead(chainId, { autoCreate: true, scope: scope || chainId });
    if (!chain) {
      counters.errors++;
      return null;
    }

    if (chain.status === 'sealed') {
      counters.errors++;
      console.warn(`[WARD] chain ${chainId} is sealed — cannot append`);
      return null;
    }

    // Compute entry fields
    const seq = chain.head_seq + 1;
    const prevHash = chain.head_chain_hash; // genesis_hash for seq=1
    const wardEntryId = randomUUID();
    const witnessedAt = new Date().toISOString();

    // A chain moves 0.1 -> 0.2 once and never back: once its head is 0.2 it
    // stays 0.2 even if the setting is flipped back.
    const wardVersion = configuredChainHashVersion() === '0.2' || getChainHeadWardVersion(chainId) === '0.2' ? '0.2' : '0.1';

    const entry = {
      ward_entry_id: wardEntryId,
      chain_id: chainId,
      seq,
      witnessed_at: witnessedAt,
      source_kind: sourceKind,
      source_id: sourceId,
      payload_hash: payloadHash,
      prev_chain_hash: prevHash,
      chain_hash: null,
      issuer_id: issuerId,
      ward_version: wardVersion,
      source_ts: sourceTs || null,
      tags: tags || null,
      sig: null,
      org_id: orgId || null
    };

    entry.chain_hash = chainHashForEntry(entry);

    // Group commit: the row is written in one transaction with the rest of this tick's appends.
    const result = enqueueEntry(entry);
    if (result === null) {
      // Duplicate — expected on retry, not an error. A durable caller then looks the row up, so
      // commit a queued twin first.
      if (durable) flushPendingEntries({ force: true });
      counters.duplicates++;
      return null;
    }
    if (durable) {
      // The returned seq / hash are read AFTER this flush, so a re-link onto a head another
      // connection advanced is already reflected in the entry handed back.
      flushPendingEntries({ force: true });
      if (isEntryPending(entry)) {
        counters.errors++;
        console.error(`[WARD] durable witness ${sourceKind}/${sourceId} not committed; no receipt returned (kept queued)`);
        return null;
      }
    }

    counters.witnessed++;
    counters.lastWitnessedAt = witnessedAt;
    return entry;
  } catch (err) {
    counters.errors++;
    console.error(`[WARD] witness error:`, err.message);
    return null;
  }
}

/**
 * Witness an AEE envelope. Convenience wrapper.
 * @param {string} [orgId] - ORG-VIEW-SCOPE: optional, additive. Trailing
 *   param so existing callers (fewer args) are unaffected.
 * @param {object} [tags] - QUOXTRUST T1/D1: optional, additive, TRAILING (after
 *   orgId so every existing caller is unaffected). wardHookAEE passes a
 *   per-field content-hash breakdown of the canonical action here (mirroring
 *   the AOCL path's `_field_hashes`) so a reconciliation pass can name exactly
 *   which action field diverged. Tags are stored verbatim and do NOT enter the
 *   payload/chain hash — the action commitment itself is bound via the
 *   envelope payload's canonical_action (covered by payload_commit), so the
 *   witness recipe is unchanged and pre-D1 receipts remain byte-comparable.
 */
export function witnessAEE(chainId, envelopeId, envelopePayloadHash, sourceTs, orgId, tags, { durable = false } = {}) {
  return witness({
    durable,
    chainId,
    sourceKind: 'AEE',
    sourceId: envelopeId,
    payloadHash: envelopePayloadHash,
    sourceTs,
    tags,
    orgId
  });
}

/**
 * Witness an AOCL decision. Convenience wrapper.
 *
 * @param {string[]|object} [tags] - Optional, additive. VAULT-P6.I passes a
 *   per-field content-hash breakdown here (see wardHookAOCL) so a later
 *   reconciliation pass can name exactly which source column diverged —
 *   `witness()` already accepts arbitrary JSON-serializable tags and stores
 *   them verbatim; this param was simply never threaded through before.
 * @param {string} [orgId] - ORG-VIEW-SCOPE: optional, additive. Trailing
 *   param so existing callers (fewer args) are unaffected.
 */
export function witnessAOCL(chainId, decisionId, decisionPayloadHash, sourceTs, tags, orgId, { durable = false } = {}) {
  return witness({
    durable,
    chainId,
    sourceKind: 'AOCL',
    sourceId: decisionId,
    payloadHash: decisionPayloadHash,
    sourceTs,
    tags,
    orgId
  });
}

/**
 * Witness a VOLT bundle commitment. Convenience wrapper.
 * @param {string} [orgId] - ORG-VIEW-SCOPE: optional, additive. Trailing
 *   param so existing callers (fewer args) are unaffected.
 */
export function witnessVOLT(chainId, bundleOrEventId, commitmentHash, sourceTs, orgId) {
  return witness({
    chainId,
    sourceKind: 'VOLT',
    sourceId: bundleOrEventId,
    payloadHash: commitmentHash,
    sourceTs,
    orgId
  });
}
