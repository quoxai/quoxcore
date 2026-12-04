/**
 * WARD — Write-once Append-only Receipt Digests
 * Protocol v0.1 implementation for QuoxCORE
 *
 * Public API for the WARD witness service.
 */

export { sha256, genesisHash, chainHash, canonicalize, payloadHash, chainHashV2, chainHashForEntry, wardCanon1, WARD_CHAIN_VERSIONS } from './lib/crypto.js';
export { initWardStore, closeWardStore, getDb, createChain, getChain, getEntry, getEntryBySeq, getEntryBySource, getEntryBySourceAnyChain, getEntries, getEntriesRange, getStats, getEntryCountByOrg, getCoveringTip, getSourceBreakdown, sourceBreakdownReady, backfillSourceCountsStep, getSourceBackfillProgress, startSourceCountsBackfill, flushPendingEntries, getAppendQueueStats, updateTipOts } from './lib/store.js';
export { configure, enable, disable, isEnabled, getWitnessStats, resetWitnessStats, witness, witnessAEE, witnessAOCL, witnessVOLT, setChainHashVersionResolver, configuredChainHashVersion } from './lib/witness.js';
export { verifyChain, verifyReceipt, verifiedRangeOf } from './lib/verify.js';
export { createTip, buildTip, createTipViaSigner, signAndInsertTip, shouldCreateTip, autoTip, tipPayloadHash, witnessTipInMetaChain } from './lib/tips.js';
export { generateKeypair, signTipHash, verifyTipSignature, exportKeypair, loadKeypair, ensureKeypair } from './lib/signing.js';
export { publishTipToGitea, createAndPublishTip } from './lib/sinks.js';
export { initWardHooks, closeWardHooks, isWardActive, getHookKeypair, getHookMetaChainId, getHookChainId, wardHookAEE, wardHookAOCL, wardHookVOLT, wardHookApproval, getSignerMode, getSignerTipStats, startWardTipPublishBackfill } from './lib/hooks.js';
export { publishTipAndStore, runTipPublishBackfillTick, nextTipPublishBackfillDelay, tipRetryGapMs, setTipPublisher, startTipPublishBackfill, stopTipPublishBackfill, getTipPublishBackfillStatus, resetTipPublishBackfillState, TIP_PUBLISH_BACKFILL } from './lib/tipPublish.js';
export { runOtsAnchorBackfill, listOtsAnchors } from './lib/otsBackfill.js';
export { publish as otsPublish, buildOtsFile, resolveCalendars as otsCalendars } from './lib/sinks/ots.js';
