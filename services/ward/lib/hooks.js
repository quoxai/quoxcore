/**
 * WARD Integration Hooks — fire-and-forget witnessing for AEE/AOCL/VOLT.
 * SPEC §10, INTEGRATION.md §1
 *
 * These hooks are called from persistence points in the collector and
 * frontend bridges. They MUST NOT block or throw — all errors are
 * logged and swallowed per SPEC §2.2.
 *
 * Usage:
 *   import { initWardHooks, wardHookAEE, wardHookAOCL, wardHookVOLT } from './hooks.js'
 *   initWardHooks({ dbPath, chainId, issuerId })
 *   // Then call wardHookAEE(envelope) after each AEE persistence
 */

import { dirname } from 'path';
import { payloadHash } from './crypto.js';
import { initWardStore, closeWardStore, flushPendingEntries, discardPendingEntries, getAppendQueueStats } from './store.js';
import { configure, enable, disable, isEnabled, witness, witnessAEE, witnessAOCL, witnessVOLT, setChainHashVersionResolver } from './witness.js';
import { createTip, buildTip, signAndInsertTip, shouldCreateTip, witnessTipInMetaChain } from './tips.js';
import { voltBundleDigest } from './voltDigest.js';
import { ensureKeypair } from './signing.js';
import { ensureKeyDir } from './keyDir.js';
import { getDb } from './store.js';
import { publishTipAndStore, stopTipPublishBackfill, startTipPublishBackfill, getTipPublishBackfillStatus } from './tipPublish.js';

let hookChainId = null;
let metaChainId = null;
let tipInterval = 100;
let keypair = null;
let initialized = false;
// COLLECTOR-RES P1c: whether THIS process arms WARD's background writers (the tip publish backfill, lib/tipPublish.js,
// and the source-counts rollup backfill, lib/store.js). The collector passes armsBackgroundJobs(role): the api role
// initialises WARD for request-path witnesses (a receipt route commits its own durable entry) but arms neither, so
// ward.db has one background writer, the worker. Default true: a single process ('all') and the worker run them.
let backgroundWriters = true;
// QUOXTRUST FND_..SQJP: count runtime witness FAILURES (the catch blocks below) so a witnessing
// subsystem that is up but silently failing individual witness writes is VISIBLE on /health,
// instead of the "catch that returns null and only console.warns" swallowing it. Surfaced via
// getWitnessErrorCount() -> wardHooksStatus() -> /health. (The whole-subsystem-down case is
// covered separately by isWardActive() now gating wardHooksStatus().ready.)
let witnessErrors = 0;
// TRUST-LAYER P2 signer mode. signerModeResolver returns 'local' (default, today's behaviour) or 'signer' (the
// governed trust.signer_mode). In signer mode this process holds NO private key: getHookKeypair() returns the
// injected signer facade ({ mode:'signer', publicKey, keyId, signTip, ... }, no privateKey), tips are signed by
// the signer OFF the append path (queued, signed, then persisted), and no local or ephemeral key ever signs.
let signerModeResolver = null;
let signerFacade = null;
let keyPaths = null;          // the local key file paths from init (TRUST-LAYER P2: reloaded after a signer-mode flip)
let localKeyPaths = null;     // set when the local key is not in memory because of signer mode (load on next local use)
const pendingSignerTips = new Set(); // chain ids with a tip waiting on the signer
const signerTipStats = { queued: 0, signed: 0, unsigned: 0, lastError: null };
export function getWitnessErrorCount() { return witnessErrors; }
export function isSigningEnabled() {
  if (isSignerMode()) return !!(signerFacade && signerFacade.keyId);
  return keypair !== null;
}

/** 'signer' when the governed trust.signer_mode says so; 'local' otherwise (and whenever it cannot be read). */
export function getSignerMode() {
  if (typeof signerModeResolver !== 'function') return 'local';
  try { return signerModeResolver() === 'signer' ? 'signer' : 'local'; } catch { return 'local'; }
}
function isSignerMode() { return getSignerMode() === 'signer'; }
/** Signer mode: forget the in-memory local key (reloaded from its file on the next local-mode use). */
function dropLocalKey() {
  if (keypair) { keypair = null; localKeyPaths = keyPaths; }
}

/** Signer-mode tip accounting for /health and `quox trust signer status`. */
export function getSignerTipStats() {
  return { mode: getSignerMode(), pending: pendingSignerTips.size, ...signerTipStats };
}
/** Group commit: queue depth + flush failures (store.js), for /health. Null before init. */
export function getAppendQueueStatus() { return initialized ? getAppendQueueStats() : null; }

/**
 * Initialise WARD hooks. Call once at service startup.
 *
 * @param {object} opts
 * @param {string} opts.dbPath - Path to WARD SQLite database
 * @param {string} opts.chainId - Chain ID for this deployment (e.g. "ward:org/quox/env/production")
 * @param {string} [opts.issuerId] - Issuer ID (default: "ward:collector")
 * @param {number} [opts.tipInterval] - Auto-tip every N entries (default: 100)
 * @param {string} [opts.keyPubPath] - Path to Ed25519 public key PEM (enables signed tips)
 * @param {string} [opts.keyPrivPath] - Path to Ed25519 private key PEM
 * @param {string} [opts.metaChainId] - Meta-chain ID for cross-chain witnessing (e.g. "ward:meta/quox-global")
 * @param {function} [opts.chainHashVersion] - TRUST-LAYER P1: returns the configured chain-hash
 *   version ('0.1' | '0.2', the governed instance setting WARD_CHAIN_HASH_VERSION). Absent = 0.1.
 * @param {function} [opts.signerMode] - TRUST-LAYER P2: returns 'local' | 'signer' (trust.signer_mode). Absent = local.
 * @param {object} [opts.signer] - TRUST-LAYER P2: the signer facade used in signer mode (collector lib/trust/signerClient.js).
 */
export function initWardHooks(opts) {
  if (initialized) return;

  try {
    backgroundWriters = opts.backgroundWriters !== false;
    initWardStore(opts.dbPath, { autoBackfill: backgroundWriters });
    configure({ issuerId: opts.issuerId || 'ward:collector' });
    setChainHashVersionResolver(typeof opts.chainHashVersion === 'function' ? opts.chainHashVersion : null);
    hookChainId = opts.chainId;
    tipInterval = opts.tipInterval || 100;
    metaChainId = opts.metaChainId || null;
    signerModeResolver = typeof opts.signerMode === 'function' ? opts.signerMode : null;
    signerFacade = opts.signer || null;
    keyPaths = opts.keyPubPath && opts.keyPrivPath ? { pub: opts.keyPubPath, priv: opts.keyPrivPath } : null;

    // TRUST-LAYER P2: in signer mode the private key is never loaded into this process.
    if (opts.keyPubPath && opts.keyPrivPath && isSignerMode()) {
      localKeyPaths = keyPaths;
      console.log('[WARD] trust.signer_mode=signer: no local signing key loaded; tips are signed by quox-signer');
    } else if (opts.keyPubPath && opts.keyPrivPath) {
      // Load or generate signing keypair if paths provided
      try {
        // Ensure key directory exists
        ensureKeyDir(dirname(opts.keyPubPath)); // never recursive mkdir: it can spin (FND_01M9AC70EB5T7968J8H6DRJ4N4)
        keypair = ensureKeypair(opts.keyPubPath, opts.keyPrivPath);
        console.log(`[WARD] Signing keypair loaded — keyId=${keypair.keyId}`);
      } catch (err) {
        console.warn('[WARD] Keypair load failed (tips will be unsigned):', err.message);
        keypair = null;
      }
    }

    enable();
    initialized = true;
    console.log(`[WARD] Hooks initialised — chain=${hookChainId}${metaChainId ? ` meta=${metaChainId}` : ''}${keypair ? ' signing=enabled' : ''}${backgroundWriters ? '' : ' background-writers=off'}`);
  } catch (err) {
    console.error('[WARD] Failed to initialise hooks:', err.message);
  }
}

/**
 * Shut down WARD hooks gracefully.
 */
export function closeWardHooks() {
  if (!initialized) return;
  try {
    stopTipPublishBackfill();
    disable();
    closeWardStore();
    setChainHashVersionResolver(null);
    initialized = false;
    backgroundWriters = true;
    keypair = null;
    metaChainId = null;
    hookChainId = null;
    signerModeResolver = null;
    signerFacade = null;
    keyPaths = null;
    localKeyPaths = null;
    pendingSignerTips.clear();
    Object.assign(signerTipStats, { queued: 0, signed: 0, unsigned: 0, lastError: null });
  } catch (err) {
    console.error('[WARD] Failed to close hooks:', err.message);
  }
}

/**
 * FND_01M85RQW698NNFTKPZFB4V3TRC: start the tip publish backfill (lib/tipPublish.js) once the store is open.
 * The collector calls this after initWardHooks with a post-boot settle as firstDelayMs. null when not initialised.
 */
export function startWardTipPublishBackfill(opts = {}) {
  if (!initialized) return null;
  if (!backgroundWriters) {
    console.log('[WARD] tip publish backfill not armed: this process does not run WARD background writers (COLLECTOR-RES P1c, api role)');
    return null;
  }
  return startTipPublishBackfill(opts);
}
/** COLLECTOR-RES P1c: true when this process arms WARD's background writers (false before init and in the api role). */
export function armsBackgroundWriters() {
  return initialized && backgroundWriters;
}
export { getTipPublishBackfillStatus };
// FND_01M98N2X2H33XYVWVTVG0SDXSK: the tsa sink activation state (a SET but invalid TSA_CA_CERT_PATH disables it).
export { getTsaSinkStatus } from './sinks.js';

/**
 * Check if WARD hooks are active.
 */
export function isWardActive() {
  return initialized && isEnabled();
}

/**
 * Get the current signing keypair (for API use). Returns null if not configured.
 * TRUST-LAYER P2: in signer mode returns the signer facade (publicKey, keyId, signTip, signer typed calls) and
 * NEVER a private key; any local key already in memory is dropped. Back in local mode a key that init skipped
 * (because it booted in signer mode) is loaded on first use, exactly as init would have.
 */
export function getHookKeypair() {
  if (isSignerMode()) {
    dropLocalKey();
    return signerFacade;
  }
  if (!keypair && localKeyPaths) {
    const paths = localKeyPaths;
    localKeyPaths = null;
    try {
      ensureKeyDir(dirname(paths.pub));
      keypair = ensureKeypair(paths.pub, paths.priv);
      console.log(`[WARD] trust.signer_mode=local: signing keypair loaded, keyId=${keypair.keyId}`);
    } catch (err) {
      console.warn('[WARD] Keypair load failed (tips will be unsigned):', err.message);
      keypair = null;
    }
  }
  return keypair;
}

/**
 * Get the configured meta-chain ID. Returns null if not configured.
 */
export function getHookMetaChainId() {
  return metaChainId;
}

/**
 * Get the configured chain ID for this hook instance.
 */
export function getHookChainId() {
  return hookChainId;
}

/**
 * Check if an auto-tip should be created (entry count threshold reached).
 */
function shouldAutoTip() {
  return shouldCreateTip(hookChainId, tipInterval);
}

/**
 * Auto-tip with optional signing, meta-chain witnessing, and external publication.
 * Called after each successful witness when shouldAutoTip() returns true.
 */
function signedAutoTip(chainId) {
  if (isSignerMode()) { dropLocalKey(); return queueSignerTip(chainId); }
  try {
    const opts = { notes: `Auto-tip at interval ${tipInterval}` };
    if (keypair) opts.keypair = keypair;
    const tip = createTip(chainId, opts);

    if (tip && metaChainId) {
      witnessTipInMetaChain(metaChainId, tip);
    }

    // WARD-EXT: publish to external sinks (non-blocking, async fire-and-forget)
    if (tip) {
      publishTipToSinks(tip);
    }
  } catch (err) {
    console.warn('[WARD] Auto-tip error (non-fatal):', err.message);
  }
}

/**
 * TRUST-LAYER P2 signer mode: queue the tip, ask the signer, then persist (signed, or unsigned with the reason).
 * Never awaited by the append path: the witness call that triggered it has already returned. One tip per chain
 * in flight; appends meanwhile skip the auto-tip until it lands.
 */
function queueSignerTip(chainId) {
  if (pendingSignerTips.has(chainId)) return;
  let tip;
  try {
    tip = buildTip(chainId, { notes: `Auto-tip at interval ${tipInterval}` });
  } catch (err) {
    console.warn('[WARD] Auto-tip error (non-fatal):', err.message);
    return;
  }
  if (!tip) return;
  pendingSignerTips.add(chainId);
  signerTipStats.queued += 1;
  const facade = signerFacade;
  const meta = metaChainId;
  Promise.resolve()
    .then(() => signAndInsertTip(tip, facade))
    .then((r) => {
      if (r.signed) signerTipStats.signed += 1;
      else { signerTipStats.unsigned += 1; signerTipStats.lastError = r.error; console.warn(`[WARD] tip ${chainId}::${tip.tip_seq} left unsigned: ${r.error}`); }
      if (!initialized) return;
      if (meta) witnessTipInMetaChain(meta, r.tip);
      publishTipToSinks(r.tip);
    })
    .catch((err) => {
      witnessErrors++;
      signerTipStats.lastError = String((err && err.message) || err);
      console.warn('[WARD] Signer tip error (non-fatal):', err && err.message);
    })
    .finally(() => { pendingSignerTips.delete(chainId); });
}

/**
 * WARD-EXT: Publish a tip to all configured external sinks.
 * Async fire-and-forget: errors are logged, never thrown. The publish-and-store (sink_ref + the TSA receipt,
 * and on failure the per-tip attempt accounting the backfill retries from) is lib/tipPublish.js, shared with
 * the backfill and POST /ward/tips/publish-all.
 */
async function publishTipToSinks(tip) {
  try {
    await publishTipAndStore(tip);
  } catch (err) {
    console.warn('[WARD] Sink publish error (non-fatal):', err.message);
  }
}

/**
 * Witness an AEE envelope. Fire-and-forget.
 *
 * Called after storeAuditEnvelope() in collector.
 * Computes payload hash from envelope canonical JSON (excluding raw/encrypted fields).
 *
 * @param {object} envelope - The AEE envelope (id, type, from, to, intent, corr, payload)
 * @returns {object|null} The ward entry, or null
 */
/**
 * Run a burst of witness calls (a sync batch) in ONE ward.db transaction instead of one commit
 * per entry. Same calls, same order, so the same chain. fn must only make witness calls (they
 * are idempotent: the (chain, source) uniqueness check never witnesses twice). If fn itself
 * throws, the batch rolls back and the error is re-raised. If only the COMMIT fails, the batch
 * is re-run item by item so no witness is lost. Speed audit 2026-10-10.
 */
export function wardBatch(fn) {
  if (!initialized) return fn();
  // Group commit (store.js): witness calls queue their rows. getDb() flushes anything queued
  // before the batch, so inside the transaction the queue holds only this batch's entries and a
  // rollback can drop exactly those. If that pre-flush failed (queue still held, backing off),
  // run fn unwrapped: its entries join the queue in order and the retry writes them.
  const d = getDb();
  if (getAppendQueueStats().pending > 0) return fn();
  let fnErr = null;
  try {
    return d.transaction(() => {
      let out;
      try { out = fn(); } catch (e) { fnErr = e; throw e; }
      flushPendingEntries({ force: true, throwOnError: true });
      return out;
    })();
  } catch (err) {
    // Rolled back: rows flushed inside the batch are undone by SQLite; drop the batch's queued
    // rows and the in-memory heads with them (heads re-seed from ward_chains).
    discardPendingEntries();
    if (fnErr) throw fnErr;
    console.warn('[WARD] batch commit failed, witnessing item by item:', err.message);
    return fn();
  }
}

export function wardHookAEE(envelope, opts = {}) {
  if (!initialized) return null;

  try {
    const envelopeId = envelope.id;
    if (!envelopeId) return null;

    // Compute payload hash from the canonical envelope fields (content-free per SPEC §2.1).
    // QUOXTRUST T1 (codex worthiness audit 2026-09-25, #1 cited reason): the witness MUST bind
    // the effective action, not just metadata. Previously this hash omitted `payload`, so two
    // different commands to two different hosts produced identical INTACT witnesses — the receipt
    // could not prove what ran or where. We now fold a CONTENT COMMITMENT (a digest of the
    // canonical payload) into the witness. This preserves content-free (a digest, never the
    // plaintext) while making the action tamper-evident. Envelopes with no payload commit to null.
    // Pre-fix AEE receipts are metadata-only and remain explicitly limited — they are NOT
    // retroactively payload-bound (a payload-aware recompute will not match them, which is correct).
    const hash = payloadHash({
      id: envelope.id,
      v: envelope.v || '1',
      ts: envelope.ts,
      type: envelope.type,
      from: envelope.from,
      to: envelope.to,
      intent: envelope.intent,
      corr: envelope.corr,
      reply_to: envelope.reply_to || null,
      // VULCAN 2026-11-16: commit to the payload AS STORED (JSON), not the in-memory object. canonicalize() keeps an
      // undefined value as "key":null and a Date as {}, while the stored envelope drops undefined keys and holds an
      // ISO string, so ~20% of receipts could never verify from source. A plain JSON payload hashes exactly as before.
      // A top-level payload with no JSON form (a function) stringifies to undefined and is not stored at all, so it
      // commits null like a missing payload (QORTEX LOW on 971331eb2).
      payload_commit: (() => { const j = envelope.payload != null ? JSON.stringify(envelope.payload) : undefined; return j === undefined ? null : payloadHash(JSON.parse(j)); })(),
      // QUOXTRUST F10 (re-scoped from the HITL premise — HITL/AOCL data lives in
      // envelope.payload and is already covered by payload_commit): bind org_id
      // into the content commitment. org_id is otherwise a BARE ward_entries
      // column (witness.js) that the store TRUSTS for tenant visibility
      // (store.js getEntryCountByOrg / list scoping: `org_id = ? OR org_id IS
      // NULL`), yet it was in NO hash — a rewritten org_id (or org_id -> NULL,
      // visible to every org) re-attributed evidence while verification stayed
      // green. Binding it here makes an org_id rewrite tamper-EVIDENT on a
      // source recompute, exactly as payload_commit did for the action. Pre-fix
      // AEE receipts remain metadata-limited (same versioning stance as above).
      org_id: envelope.org_id || null
    });

    // QUOXTRUST T1/D1: when the AEE payload carries a canonical action (the
    // content-free commitment emitToolEvidence / the gold path stamp in — see
    // services/collector/lib/canonicalAction.js), persist its per-field hash
    // breakdown into WARD's `tags` column, exactly as the AOCL path does with
    // `_field_hashes`. This lets a reconciliation pass name WHICH action field
    // diverged (recipient vs subject vs command), not just "something changed".
    // Purely ADDITIVE: the action digest is already bound via `payload_commit`
    // above (it is inside envelope.payload), so this does not alter the hash;
    // envelopes without a canonical_action get `tags: undefined`, unchanged.
    const ca = envelope.payload && envelope.payload.canonical_action;
    // WP4/D1 (gauge-A finding 2026-09-28): also lift the qtei-1 effect_id into
    // the tags so the durable-intent row (execution_intents.action_digest =
    // effect_id) JOINS to the witnessed receipt on an EXTERNALLY-readable
    // surface — before this, the join existed only behind the collector's
    // encrypted payload (intent digest never matched the qtca-1 tag digest by
    // design; a skeptic could not verify intent↔receipt without decrypting).
    // Additive like the rest of tags: covered against tamper via payload_commit
    // (effect_id is inside envelope.payload.canonical_action).
    // QUOXHAT P5: lift the turn-authority digests of a quoxhat.manifest.resolved
    // receipt into WARD's externally-readable tags column, exactly as effect_id
    // is lifted above — before this, the digests sat only behind the collector's
    // encrypted payload, so a skeptic could not join "which manifest did this
    // turn wear" to the witnessed entry without decrypting. Additive: the
    // digests are already tamper-bound via payload_commit (they are inside
    // envelope.payload); envelopes of any other intent are untouched.
    const qh = (envelope.intent === 'quoxhat.manifest.resolved' && envelope.payload)
      ? envelope.payload
      : null;
    const tags = (ca && ca.field_hashes)
      ? {
          _kind: 'tool_action_v1',
          version: ca.version,
          action_digest: ca.digest,
          fields: ca.field_hashes,
          ...(ca.effect_id ? { effect_id: ca.effect_id, effect_id_version: ca.effect_id_version } : {}),
        }
      : qh
        ? {
            _kind: 'quoxhat_manifest_v1',
            hat_key: qh.hat_key || null,
            hat_revision: qh.hat_revision ?? null,
            // T0 re-drive lesson (2026-10-02): a collector rebuild erased the
            // only record that a turn's hat came from auto_agent_match (it
            // lived in the in-memory stats + docker logs). Selection
            // provenance is part of the authority story — lift it too.
            hat_source: qh.hat_source || null,
            agent: qh.agent || null,
            definition_digest: qh.definition_digest || null,
            manifest_digest: qh.manifest_digest || null,
            manifest_size: qh.manifest_size ?? null,
            enforced: qh.enforced === true,
          }
        : undefined;

    // ORG-VIEW-SCOPE: tag the row with the source envelope's org_id (set by
    // the collector's deriveEnvelopeOrgId()/req.user.org_id choke point) —
    // additive, never fabricated; null when the caller has none.
    // opts.durable: a receipt caller (store.js group commit) gets a committed row.
    const entry = witnessAEE(hookChainId, envelopeId, hash, envelope.ts, envelope.org_id || null, tags, { durable: !!opts.durable });

    // Auto-tip check (signed if keypair configured, meta-chain witnessed if configured)
    if (entry && shouldAutoTip()) {
      signedAutoTip(hookChainId);
    }

    return entry;
  } catch (err) {
    witnessErrors++;
    console.warn('[WARD] AEE hook error (non-fatal):', err.message);
    return null;
  }
}

/**
 * Witness an AOCL layer event. Fire-and-forget.
 *
 * Called when an AOCL layer event envelope is stored.
 * Filters to only witness layer completion/rejection events (not starts).
 *
 * @param {object} envelope - The AOCL layer event envelope
 * @returns {object|null} The ward entry, or null
 */
export function wardHookAOCL(envelope, opts = {}) {
  if (!initialized) return null;

  try {
    const intent = envelope.intent || '';
    // Only witness completed layer decisions, not starts
    if (intent === 'aocl.layer.start' || intent === 'aocl.run.start') return null;
    // BUG 9 (quoxflow#9): other aocl.* intents (e.g. aocl.verify.passed) are
    // not layer decisions but ARE stored AEE envelopes; they were silently
    // dropped here, so `ward verify --envelope` said SOURCE_NOT_FOUND. Witness
    // them as AEE (keyed by envelope id) like every sibling envelope.
    if (!intent.startsWith('aocl.layer.') && !intent.startsWith('aocl.run.')) {
      return wardHookAEE(envelope, opts);
    }

    const decisionId = envelope.id;
    if (!decisionId) return null;

    // VAULT-P6.I FINDING (fixed here): this hash previously used only
    // envelope-level fields (id/intent/ts/corr/layer/status/allowed) — it
    // silently ignored `envelope.payload._payload_hash`, the richer
    // content hash wardAdapter.js's `_buildAuditPayloadHash()` computes
    // over the actual audit_events row (actor_id, target_id, org_id,
    // action, status, created_at). That hash was built and attached to
    // every payload but never actually fed the value durably stored as
    // `ward_entries.payload_hash` — so an attacker who rewrote
    // actor_id/target_id directly in audit_events (never touching
    // ward.db) produced a row whose recomputed content hash still
    // matched what was stored, because the stored hash never depended on
    // those columns in the first place. Folding `_payload_hash` in here
    // (additive: null for every other AOCL envelope kind, which never set
    // it) closes that gap for every witness going forward. Existing
    // entries remain verifiable under whatever inputs were true when they
    // were witnessed — this only changes the hash formula for NEW writes.
    const hash = payloadHash({
      id: envelope.id,
      intent: envelope.intent,
      ts: envelope.ts,
      corr: envelope.corr,
      layer: envelope.payload?.layer || null,
      status: envelope.payload?.status || null,
      allowed: envelope.payload?.allowed ?? null,
      content_hash: envelope.payload?._payload_hash || null
    });

    // VAULT-P6.I: when the caller attaches a per-field hash breakdown
    // (`_field_hashes`, see wardAdapter.js witnessAuthAudit), persist it in
    // WARD's own `tags` column (unused for AOCL entries until now) so a
    // later reconciliation pass can name exactly which source column
    // diverged, not just "something changed". Purely additive — entries
    // without `_field_hashes` get `tags: undefined`, unchanged from before.
    const tags = envelope.payload?._field_hashes
      ? { _kind: 'auth_audit_v1', fields: envelope.payload._field_hashes }
      : undefined;

    // ORG-VIEW-SCOPE: same source as wardHookAEE above — additive, null-safe.
    const entry = witnessAOCL(hookChainId, decisionId, hash, envelope.ts, tags, envelope.org_id || null, { durable: !!opts.durable });

    if (entry && shouldAutoTip()) {
      signedAutoTip(hookChainId);
    }

    return entry;
  } catch (err) {
    witnessErrors++;
    console.warn('[WARD] AOCL hook error (non-fatal):', err.message);
    return null;
  }
}

/**
 * Witness a VOLT event or bundle. Fire-and-forget.
 *
 * @param {object} event - A VOLT event (event_id, hash, run_id, event_type)
 *                         OR a VOLT bundle manifest (bundle_id, first_event_hash, last_event_hash)
 * @returns {object|null} The ward entry, or null
 */
export function wardHookVOLT(event) {
  if (!initialized) return null;

  try {
    // Bundle finalization
    if (event.bundle_id) {
      // LL-9i4: the hash recipe now lives in the shared voltBundleDigest() so
      // the local witness and the Quox Verified countersignature attest the
      // exact same digest (byte-identical to the previous inline recipe).
      const hash = voltBundleDigest(event);

      const entry = witnessVOLT(hookChainId, event.bundle_id, hash, event.created_ts, event.org_id || null);
      if (entry && shouldAutoTip()) signedAutoTip(hookChainId);
      return entry;
    }

    // Individual VOLT event
    if (event.event_id && event.hash) {
      const entry = witnessVOLT(hookChainId, event.event_id, event.hash, event.ts, event.org_id || null);
      if (entry && shouldAutoTip()) signedAutoTip(hookChainId);
      return entry;
    }

    return null;
  } catch (err) {
    witnessErrors++;
    console.warn('[WARD] VOLT hook error (non-fatal):', err.message);
    return null;
  }
}

/**
 * Witness an approval lifecycle event (AUDIT-REAL-1). Fire-and-forget.
 *
 * Approval events are additionally recorded in a dedicated hash-chained,
 * signed table (services/auth/lib/approvalEvents.js) which is the primary
 * durable record — this witnesses the SAME event into WARD's own meta-chain
 * as cross-system corroborating evidence.
 *
 * Uses source_kind 'EXTERNAL' (tagged 'approval') rather than introducing a
 * new 'APPROVAL' source_kind, because the ward_entries table's source_kind
 * CHECK constraint is baked into the live production ward.db schema
 * (696k+ rows) and SQLite cannot ALTER a CHECK constraint without a full
 * table rebuild — 'EXTERNAL' is WARD's existing, intended escape valve for
 * exactly this case (see VALID_KINDS in witness.js).
 *
 * @param {object} params
 * @param {string} params.eventId - approval_events.id (WARD source_id)
 * @param {string} params.eventHash - approval_events.event_hash (WARD payload_hash)
 * @param {string} [params.ts] - ISO timestamp
 * @returns {object|null} The ward entry, or null
 */
export function wardHookApproval({ eventId, eventHash, ts } = {}, opts = {}) {
  if (!initialized) return null;
  if (!eventId || !eventHash) return null;

  try {
    const entry = witness({
      chainId: hookChainId,
      sourceKind: 'EXTERNAL',
      sourceId: eventId,
      payloadHash: eventHash,
      sourceTs: ts,
      tags: ['approval'],
      durable: !!opts.durable,
    });

    if (entry && shouldAutoTip()) signedAutoTip(hookChainId);
    return entry;
  } catch (err) {
    witnessErrors++;
    console.warn('[WARD] Approval hook error (non-fatal):', err.message);
    return null;
  }
}
