'use strict';
/**
 * TRUST-LAYER AUDITUS-A: every trust-layer check that exists today, plus the ones later phases build.
 *
 * Each live check is dependency-injected through ctx so it unit-tests against fakes:
 *   ctx.fetch                    WHATWG fetch (outbound HTTP, and the collector's own public route)
 *   ctx.collectorBaseUrl         e.g. http://127.0.0.1:9848
 *   ctx.getWard()                the in-process WARD service (getDb, getHookChainId, getHookKeypair, getChain)
 *   ctx.verifyTimestampReceipt   lib/tsrVerifier.cjs verifyTimestampReceipt (RFC 3161, pinned FreeTSA CA)
 *   ctx.readPinnedTest()         the text of the regression test that pins public verify failing closed
 *   ctx.signerStatus()           TRUST-LAYER P2: lib/trust/signerStatus.js signerStatus() (mode, reachability, log vs tips)
 *   ctx.trustCore                TRUST-LAYER P3: optional shared trust core override for rotation_drill (tests only)
 *   ctx.now()                    ms clock
 *
 * A check returns { status, detail, evidence }. Anything it cannot establish (WARD not loaded, a non-2xx, a
 * network error) is THROWN so the engine records `error`, never pass and never fail-by-guess.
 */

const crypto = require('node:crypto');

// Named thresholds.
const TSA_MAX_ANCHOR_AGE_MS = 24 * 60 * 60 * 1000; // the last TSA-anchored tip must be younger than this
const TIP_PUBLISH_GRACE_MS = 10 * 60 * 1000;      // a tip younger than this may still be publishing to its sinks
const PUBLIC_VERIFY_WINDOW = 5000;                 // the public verify route walks at most this many entries
// PARTIAL reasons that mean "a head window verified, the chain is just bigger than one walk" (services/ward/lib/verify.js).
const HEAD_WINDOW_REASONS = new Set(['WINDOWED', 'BOUNDED_LARGE_CHAIN']);
const TSA_SCAN_TIPS = 500;                          // how many of the newest tips the TSA check looks back through
const FETCH_TIMEOUT_MS = 15_000;
const FACTS_RECEIPT_URL = 'https://quox.ai/facts.receipt.json';
const FACTS_URL = 'https://quox.ai/facts.json';

// The regression test that pins "public verify fails closed when the key is missing". It cannot be probed
// live without removing the server key, so it is reported as `pinned` only when this build carries the test.
const FAIL_CLOSED_PIN = Object.freeze({
  test_file: 'services/ward/test/ward-verify-sig.test.js',
  describe: 'WARD public verify route: no silent signature downgrade',
});

const NOT_BUILT = Object.freeze([
  ['keyset_signed', 'Signed WARD keyset published', 'P1'],
  ['canon_profile', 'Canonicalisation profile pinned', 'P1'],
  ['rotation_drill', 'Key rotation drill', 'P3'],
  ['second_tsa', 'Second independent TSA', 'P4'],
  ['npm_provenance', 'npm provenance on published SDKs', 'P5'],
  ['tlog_consistency', 'Transparency log consistency proofs', 'P6'],
  ['witness_cosign', 'Independent witness cosignatures', 'P7'],
  ['web_verifier_hash', 'Web verifier pinned by hash', 'P8'],
  ['four_language_vectors', 'Test vectors pass in four languages', 'P9'],
  ['release_board', 'Release board sign-off', 'P10'],
].map(([id, title, phase]) => Object.freeze({ id, title, phase, notBuilt: true })));

/** WARD key_id: the first 8 raw Ed25519 public key bytes, hex (services/ward/lib/signing.js). */
function keyIdFromPublicKey(publicKey) {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return der.subarray(-32).toString('hex').slice(0, 16);
}

function verifyEd25519(message, sigB64, publicKey) {
  try {
    return crypto.verify(null, Buffer.from(String(message), 'utf8'), publicKey, Buffer.from(String(sigB64 || ''), 'base64'));
  } catch {
    return false;
  }
}

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function httpError(url, status) {
  const e = new Error(`GET ${url} answered HTTP ${status}`);
  e.httpStatus = status;
  e.url = url;
  return e;
}

async function fetchOk(ctx, url) {
  const opts = { headers: { accept: 'application/json' } };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') opts.signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const res = await ctx.fetch(url, opts);
  if (!res || !res.ok) throw httpError(url, res ? res.status : 'no response');
  return res;
}
const fetchJson = async (ctx, url) => (await fetchOk(ctx, url)).json();
const fetchBytes = async (ctx, url) => Buffer.from(await (await fetchOk(ctx, url)).arrayBuffer());

async function requireWard(ctx) {
  const ward = ctx.getWard ? await ctx.getWard() : null;
  if (!ward || typeof ward.getDb !== 'function') throw new Error('WARD service is not loaded in this collector');
  const chainId = typeof ward.getHookChainId === 'function' ? ward.getHookChainId() : null;
  if (!chainId) throw new Error('WARD hook chain is not initialised');
  return { ward, chainId };
}

const pass = (detail, evidence) => ({ status: 'pass', detail, evidence });
const fail = (detail, evidence) => ({ status: 'fail', detail, evidence });

// 1. The public verify route, exactly as a skeptic calls it, over the head window of the deployment chain.
const wardPublicVerify = {
  id: 'ward_public_verify',
  title: 'Public WARD verify reports the chain INTACT, or its head window verified, with signatures checked',
  phase: 'P0',
  async run(ctx) {
    const { ward, chainId } = await requireWard(ctx);
    const chain = typeof ward.getChain === 'function' ? ward.getChain(chainId) : null;
    if (!chain) throw new Error(`WARD chain ${chainId} not found`);
    const headSeq = Number(chain.head_seq) || 0;
    const fromSeq = Math.max(1, headSeq - PUBLIC_VERIFY_WINDOW + 1);
    const url = `${ctx.collectorBaseUrl}/public/verify/ward?chain=${encodeURIComponent(chainId)}&from_seq=${fromSeq}`;
    const body = await fetchJson(ctx, url);
    const sigWarnings = (Array.isArray(body.warnings) ? body.warnings : []).filter((w) => /signature|public key/i.test(String(w)));
    const range = body.verified_range && typeof body.verified_range === 'object' ? body.verified_range : null;
    const verifyHead = Number(body.head_seq) || 0;
    const evidence = {
      url: `/public/verify/ward?chain=${encodeURIComponent(chainId)}&from_seq=${fromSeq}`,
      chain_id: chainId, from_seq: fromSeq, head_seq: headSeq, status: body.status, reason: body.reason || null,
      verified_range: range ? { from: range.from ?? null, to: range.to ?? null, genesis: range.genesis ?? null } : null,
      verify_head_seq: body.head_seq ?? null,
      tips_verified: body.tips_verified ?? null, signatures_verified: body.signatures_verified ?? null,
      head_chain_hash: body.head_chain_hash || null, signature_warnings: sigWarnings.length,
    };
    const scope = `the deployment chain that carries this org's witnesses (entries ${fromSeq} to ${headSeq})`;
    // A chain bigger than the window can only ever verify as PARTIAL (WINDOWED, or BOUNDED_LARGE_CHAIN): verify.js
    // answers INTACT for a full walk from entry 1 only. A head window is an honest pass when it really ends at the
    // head (as verify saw it, never behind the head this audit read) and checked at least one tip signature.
    const windowed = body.status === 'PARTIAL' && HEAD_WINDOW_REASONS.has(body.reason);
    if (body.status !== 'INTACT' && !windowed) return fail(`Public verify of ${scope} reports ${body.status}${body.reason ? ` (${body.reason})` : ''}, not INTACT or a windowed head verify.`, evidence);
    const verdict = windowed ? `PARTIAL (${body.reason}), a windowed verify of the head window,` : 'INTACT';
    if (windowed) {
      const to = range ? Number(range.to) : NaN;
      if (!(Number.isFinite(to) && to === verifyHead && verifyHead >= headSeq)) {
        return fail(`Public verify of ${scope} is ${verdict} but its verified window ends at ${range && range.to != null ? range.to : 'an unreported entry'}, not at the chain head (${Math.max(verifyHead, headSeq)}).`, evidence);
      }
    }
    if (!(Number(body.signatures_verified) > 0)) return fail(`Public verify of ${scope} is ${verdict} but checked no tip signature.`, evidence);
    if (sigWarnings.length) return fail(`Public verify of ${scope} is ${verdict} but warns that ${sigWarnings.length} signature(s) were not verified.`, evidence);
    if (windowed) return pass(`Public verify of ${scope} is windowed, not a full-chain walk: the head window (entries ${range.from} to ${range.to}) verifies with ${body.signatures_verified} tip signature(s) checked (${body.reason}).`, evidence);
    return pass(`Public verify of ${scope} is INTACT with ${body.signatures_verified} tip signature(s) checked.`, evidence);
  },
};

// 2. The key /ward/keypair serves derives the key_id on the latest tip, and verifies that tip's signature.
const wardKeyServed = {
  id: 'ward_key_served',
  title: 'Served WARD key matches and verifies the latest tip',
  phase: 'P0',
  async run(ctx) {
    const { ward, chainId } = await requireWard(ctx);
    const kp = typeof ward.getHookKeypair === 'function' ? ward.getHookKeypair() : null;
    if (!kp || !kp.publicKey) return fail('No WARD signing key is loaded, so /ward/keypair serves no key and new tips are unsigned.', { chain_id: chainId });
    const derived = keyIdFromPublicKey(kp.publicKey);
    const tip = ward.getDb().prepare('SELECT tip_id, tip_seq, tip_chain_hash, sig, key_id, created_at FROM ward_tips WHERE chain_id = ? ORDER BY tip_seq DESC LIMIT 1').get(chainId);
    const evidence = { chain_id: chainId, key_id: derived, served_key_id: kp.keyId || null, tip_id: tip ? tip.tip_id : null, tip_seq: tip ? tip.tip_seq : null, tip_key_id: tip ? tip.key_id : null };
    if (kp.keyId && kp.keyId !== derived) return fail(`The served key_id ${kp.keyId} is not the one its public key derives (${derived}).`, evidence);
    if (!tip) return fail('The chain has no tips yet, so there is no signed tip to match the key against.', evidence);
    if (!tip.sig || !tip.key_id) return fail(`The latest tip (seq ${tip.tip_seq}) is unsigned.`, evidence);
    if (tip.key_id !== derived) return fail(`The latest tip (seq ${tip.tip_seq}) carries key_id ${tip.key_id}, but the served key derives ${derived}.`, evidence);
    if (!verifyEd25519(tip.tip_chain_hash, tip.sig, kp.publicKey)) return fail(`The latest tip (seq ${tip.tip_seq}) names key ${derived} but its signature does not verify with it.`, evidence);
    return pass(`The served key ${derived} matches the latest tip (seq ${tip.tip_seq}) and verifies its signature.`, evidence);
  },
};

function stuckReleased(ward, now) {
  if (typeof ward.getTipPublishEventStats !== 'function') return null;
  try { return ward.getTipPublishEventStats({ now }); } catch (err) { return { error: String((err && err.message) || err) }; }
}

// 3. Tips are anchored at an RFC 3161 TSA, the newest receipt verifies, and the anchor is recent.
const wardTipTsa = {
  id: 'ward_tip_tsa',
  title: 'Latest tips are anchored at an RFC 3161 TSA within 24h',
  phase: 'P0',
  async run(ctx) {
    const { ward, chainId } = await requireWard(ctx);
    const db = ward.getDb();
    const now = ctx.now();
    const cutoff = new Date(now - TIP_PUBLISH_GRACE_MS).toISOString();
    const settled = db.prepare('SELECT tip_id, tip_seq, created_at, sink_ref FROM ward_tips WHERE chain_id = ? AND created_at <= ? ORDER BY tip_seq DESC LIMIT 1').get(chainId, cutoff);
    // Bounded: walk only the newest TSA_SCAN_TIPS tips through the (chain_id, tip_seq) index, never the whole table.
    // The receipt blob is read for the one anchored tip only.
    const recent = db.prepare('SELECT tip_id, tip_seq, tip_chain_hash, created_at, sink_ref FROM ward_tips WHERE chain_id = ? ORDER BY tip_seq DESC LIMIT ?').all(chainId, TSA_SCAN_TIPS);
    const anchored = recent.find((t) => /(^|,)tsa:/.test(t.sink_ref || '')) || null;
    if (anchored) anchored.tsr = (db.prepare('SELECT tsr FROM ward_tips WHERE tip_id = ?').get(anchored.tip_id) || {}).tsr || null;
    const ageMs = anchored ? now - Date.parse(anchored.created_at) : null;
    const evidence = {
      chain_id: chainId,
      latest_settled_tip_seq: settled ? settled.tip_seq : null,
      last_anchored_tip_id: anchored ? anchored.tip_id : null,
      last_anchored_tip_seq: anchored ? anchored.tip_seq : null,
      last_anchored_at: anchored ? anchored.created_at : null,
      anchor_age_seconds: ageMs === null ? null : Math.round(ageMs / 1000),
      max_age_hours: TSA_MAX_ANCHOR_AGE_MS / 3600000,
      tsa_sink_ref: anchored ? (anchored.sink_ref.split(',').find((r) => r.startsWith('tsa:')) || null) : null,
      // FND_01M8Q0PCFS3WCRQWM2W0BCR06A: durable stuck in-flight publish releases (ward.db, survive restarts), so a
      // reader can see whether the 7-day zero-release window holds. Evidence only; it never changes the verdict.
      stuck_released: stuckReleased(ward, now),
    };
    if (!settled && !anchored) return fail('The chain has no tips old enough to have been published, so nothing is TSA-anchored.', evidence);
    if (!anchored) return fail(`None of the newest ${TSA_SCAN_TIPS} tips carries a tsa sink_ref: nothing recent is anchored at an RFC 3161 TSA.`, evidence);
    if (settled && !/(^|,)tsa:/.test(settled.sink_ref || '')) {
      return fail(`The latest settled tip (seq ${settled.tip_seq}) carries no tsa sink_ref; the last anchored tip is seq ${anchored.tip_seq}.`, evidence);
    }
    if (ageMs > TSA_MAX_ANCHOR_AGE_MS) {
      return fail(`The last TSA-anchored tip (seq ${anchored.tip_seq}) is ${Math.round(ageMs / 3600000)}h old, past the 24h limit.`, evidence);
    }
    if (!anchored.tsr) return fail(`Tip seq ${anchored.tip_seq} names a TSA but no RFC 3161 receipt was stored for it.`, evidence);
    const v = await ctx.verifyTimestampReceipt({ tsrBase64OrDer: anchored.tsr, expectedHashHex: anchored.tip_chain_hash, hashAlgorithm: 'sha256' });
    evidence.tsr_checks = v && v.checks ? v.checks : null;
    if (!v || !v.valid) return fail(`The RFC 3161 receipt for tip seq ${anchored.tip_seq} does not verify: ${(v && v.errors || []).join('; ') || 'no result'}.`, evidence);
    return pass(`The latest settled tip is TSA-anchored; the receipt for tip seq ${anchored.tip_seq} verifies (imprint, CMS signature, FreeTSA CA) and is ${Math.round(ageMs / 60000)} min old.`, evidence);
  },
};

// 4. The public facts receipt on quox.ai verifies end to end.
const factsReceiptPublic = {
  id: 'facts_receipt_public',
  title: 'Public facts receipt on quox.ai verifies',
  phase: 'P0',
  async run(ctx) {
    const rc = await fetchJson(ctx, FACTS_RECEIPT_URL);
    const factsBytes = await fetchBytes(ctx, FACTS_URL);
    const factsSha = sha256Hex(factsBytes);
    const entry = rc && rc.ward_entry || {};
    const tip = rc && rc.ward_tip || {};
    const tsaW = (Array.isArray(rc && rc.witnesses) ? rc.witnesses : []).find((w) => w && w.type === 'rfc3161-tsa');
    const evidence = { receipt_url: FACTS_RECEIPT_URL, facts_url: FACTS_URL, facts_sha256: factsSha, tip_seq: tip.tip_seq ?? null, key_id: null, tsa: tsaW ? tsaW.tsa || null : null, tsa_time: tsaW ? tsaW.tsa_time || null : null };
    if (rc.facts_sha256 !== factsSha) return fail(`The live facts.json hashes to ${factsSha}, but the receipt witnesses ${rc.facts_sha256}.`, evidence);
    if (entry.payload_hash !== factsSha) return fail('The receipt\'s WARD entry payload_hash does not equal the facts.json hash.', evidence);
    if (!tip.tip_chain_hash || tip.tip_chain_hash !== entry.chain_hash) return fail('The receipt\'s tip does not commit to its WARD entry chain hash.', evidence);
    let pub;
    try { pub = crypto.createPublicKey(String(rc.public_key || '')); } catch { return fail('The receipt carries no usable Ed25519 public key.', evidence); }
    const derived = keyIdFromPublicKey(pub);
    evidence.key_id = derived;
    if (tip.key_id !== derived) return fail(`The tip key_id ${tip.key_id} is not the one the embedded key derives (${derived}).`, evidence);
    if (!verifyEd25519(tip.tip_chain_hash, tip.sig, pub)) return fail('The tip signature does not verify with the embedded key.', evidence);
    if (!tsaW || !tsaW.token_b64 || typeof tsaW.statement !== 'string') return fail('The receipt carries no RFC 3161 timestamp witness.', evidence);
    if (!tsaW.statement.includes(`chain_hash=${tip.tip_chain_hash}`)) return fail('The RFC 3161 statement does not name the tip chain hash.', evidence);
    // The token stamps the statement line plus one newline (the receipt's own openssl recipe).
    const v = await ctx.verifyTimestampReceipt({ tsrBase64OrDer: tsaW.token_b64, expectedHashHex: sha256Hex(Buffer.from(`${tsaW.statement}\n`, 'utf8')), hashAlgorithm: 'sha256' });
    evidence.tsr_checks = v && v.checks ? v.checks : null;
    if (!v || !v.valid) return fail(`The RFC 3161 token on the facts receipt does not verify: ${(v && v.errors || []).join('; ') || 'no result'}.`, evidence);
    return pass(`facts.json matches its receipt (tip seq ${tip.tip_seq}); the tip signature verifies and the RFC 3161 token verifies against the FreeTSA CA. The signing key is embedded in the receipt only (trust on first use) until P1 publishes a signed keyset.`, evidence);
  },
};

// 5. Public verify fails closed without the key: pinned by a named regression test, never probed live.
const wardPublicFailClosed = {
  id: 'ward_public_fail_closed',
  title: 'Public WARD verify fails closed when the key is missing',
  phase: 'P0',
  async run(ctx) {
    const text = String(ctx.readPinnedTest());
    const evidence = { test_file: FAIL_CLOSED_PIN.test_file, describe: FAIL_CLOSED_PIN.describe };
    if (!text.includes(FAIL_CLOSED_PIN.describe)) {
      return fail(`This build carries no regression test pinning public verify failing closed (expected "${FAIL_CLOSED_PIN.describe}" in ${FAIL_CLOSED_PIN.test_file}).`, evidence);
    }
    return { status: 'pinned', detail: `Not probed live (that needs the server key removed). Covered by the regression test "${FAIL_CLOSED_PIN.describe}" in ${FAIL_CLOSED_PIN.test_file}, present in this build.`, evidence };
  },
};

// 6. TRUST-LAYER P2: signing happens behind the signer boundary, and the signer's log accounts for every signed tip.
const signerBoundary = {
  id: 'signer_boundary',
  title: 'Signer runs behind a process boundary',
  phase: 'P2',
  async run(ctx) {
    if (typeof ctx.signerStatus !== 'function') throw new Error('signer status is not wired into this collector');
    const s = await ctx.signerStatus();
    if (!s || typeof s.state !== 'string') throw new Error('signer status returned no state');
    const c = s.consistency || {};
    const evidence = {
      setting: s.setting || 'trust.signer_mode', mode: s.mode, state: s.state, reachable: s.reachable ?? null,
      ward_tip_key_id: s.purposes && s.purposes['ward-tip'] ? s.purposes['ward-tip'].key_id : null,
      tips_checked: c.checked ?? null, tips_matched: c.matched ?? null, tips_unlogged: c.unlogged_total ?? null,
      tips_other_key: c.other_key ?? null, window_from: c.window_from ?? null,
      refusals_24h: s.refusals_24h ? s.refusals_24h.total : null,
    };
    // Said plainly on every signer-mode verdict: these artifact kinds have no typed signer request yet.
    const NOT_BUILT_NOTE = ' Not built yet: in signer mode general artifacts and PDF manifests are left unsigned (no typed signer request for them).';
    if (s.state === 'not_configured') {
      return fail('not_configured: trust.signer_mode is local, so the collector still holds the signing key and signs in process. No signer boundary is in use yet.', evidence);
    }
    if (s.state === 'unreachable') return fail(`trust.signer_mode is signer but quox-signer does not answer (${s.error || 'no answer'}); new tips, bundles and reports are left unsigned.${NOT_BUILT_NOTE}`, evidence);
    if (s.state === 'log_unreadable') throw new Error(`the signer answers but its sign log cannot be read (${s.error || 'unknown'})`);
    if (c.state === 'unavailable') throw new Error('WARD is not loaded, so tips cannot be compared with the sign log');
    if (s.state === 'forgery_alarm') return fail(`Forgery alarm: ${c.unlogged_total} signed tip(s) carry the signer's ward-tip key but have no signed line in its log.${NOT_BUILT_NOTE}`, evidence);
    if (s.state === 'degraded') return fail(`quox-signer answers but has no ready ward-tip key, so new tips are left unsigned.${NOT_BUILT_NOTE}`, evidence);
    if (s.state !== 'ok') throw new Error(`unexpected signer state ${s.state}`);
    if (c.other_key > 0) return fail(`${c.other_key} tip(s) in the window are signed by a key other than the signer's ward-tip key while signer mode is on.${NOT_BUILT_NOTE}`, evidence);
    evidence.not_built = 'general artifacts and PDF manifests are unsigned in signer mode';
    return pass((c.state === 'consistent'
      ? `Signing runs in quox-signer; each of the ${c.matched} signed tip(s) since ${c.window_from} matches a signed line in its log.`
      : `Signing runs in quox-signer and it answers; no signed tips since ${c.window_from} to compare with its log yet.`) + NOT_BUILT_NOTE, evidence);
  },
};

// TRUST-LAYER P3, ENGINE check (not scored): the rotation + revocation rules, run with throwaway keys through the same
// rule engine every verifier uses (lib/trust/rotationDrill.js). It proves the engine, not this deployment's key set, so
// it is reported beside the audit and never moves its score. The scored rotation_drill (a drill on the real key set)
// stays not_built until key custody is decided.
const ENGINE_SCOPE_NOTE = 'engine check with throwaway keys, not scored; the real key set is not rotated';
const rotationRulesEngine = {
  id: 'rotation_rules_engine',
  title: 'Key rotation + revocation rules (engine, throwaway keys)',
  phase: 'P3',
  scope: 'engine',
  run(ctx) {
    const { runRotationDrill } = require('../trust/rotationDrill.js');
    const r = runRotationDrill({ now: typeof ctx.now === 'function' ? ctx.now : Date.now, ...(ctx.trustCore ? { core: ctx.trustCore } : {}) });
    const evidence = {
      steps: r.steps.map((s) => ({ id: s.id, expect: s.expect, got: s.got, ok: s.ok, ...(s.warnings.length ? { warnings: s.warnings } : {}) })),
      key_ids: r.key_ids, keyset_seqs: r.keyset_seqs, ran_at: r.ran_at,
    };
    const failed = r.steps.filter((s) => !s.ok);
    if (failed.length) {
      return fail(`Rotation rules (${ENGINE_SCOPE_NOTE}): ${failed.length} of ${r.steps.length} step(s) answered differently from the key set spec: ${failed.map((s) => `${s.id} expected ${s.expect}, got ${s.got}`).join('; ')}.`, evidence);
    }
    return pass(`Rotation rules (${ENGINE_SCOPE_NOTE}): all ${r.steps.length} steps match the key set spec. Old tips still verify after a rotation; a revoked key, a rolled-back or tampered key set and an unknown key are refused; a root rotation signed by both roots verifies for either pinned root. Limit: key windows are judged on the tip's own created_at, which the signer writes, so retiring a key does not stop whoever still holds it from backdating a tip. Only revocation stops a holder of the key.`, evidence);
  },
};

/** Engine checks: reported beside the audit, never scored (lib/trustAudit/engine.js runAudit opts.engineChecks). */
function buildEngineChecks() {
  return [rotationRulesEngine];
}

function buildChecks() {
  return [wardPublicVerify, wardKeyServed, wardTipTsa, factsReceiptPublic, wardPublicFailClosed, signerBoundary, ...NOT_BUILT];
}

module.exports = {
  buildChecks,
  buildEngineChecks,
  keyIdFromPublicKey,
  NOT_BUILT,
  TSA_MAX_ANCHOR_AGE_MS,
  TIP_PUBLISH_GRACE_MS,
  PUBLIC_VERIFY_WINDOW,
  TSA_SCAN_TIPS,
  FETCH_TIMEOUT_MS,
  FACTS_RECEIPT_URL,
  FACTS_URL,
  FAIL_CLOSED_PIN,
};
