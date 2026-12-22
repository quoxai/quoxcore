/**
 * WARD-EXT-1: RFC 3161 TSA Sink
 *
 * Publishes signed tip hashes to an RFC 3161 Time Stamping Authority.
 * Zero-config default: uses FreeTSA.org (same as VOLT certification).
 *
 * The timestamp receipt (tsr_base64) proves the tip hash existed at a
 * specific time, independently verifiable with `openssl ts -verify`.
 *
 * sink_ref format: tsa:<tsa_host>#<tip_seq>
 */

const TSA_URL = process.env.WARD_TSA_URL || process.env.VOLT_TSA_URL || 'https://freetsa.org/tsr';
const SHA256_OID = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01];

/**
 * Request an RFC 3161 timestamp for a hex hash.
 * Builds DER-encoded TimeStampReq, POSTs to TSA, returns timestamp record.
 *
 * @param {string} hexHash - SHA-256 hash to timestamp (hex string)
 * @param {string} [tsaUrl] - TSA endpoint URL (default: FreeTSA)
 * @returns {Promise<{tsr_base64: string, tsa_url: string, requested_at: string} | null>}
 */
async function requestTimestamp(hexHash, tsaUrl) {
  const url = tsaUrl || TSA_URL;

  function derLength(len) {
    if (len < 0x80) return [len];
    if (len < 0x100) return [0x81, len];
    return [0x82, (len >> 8) & 0xff, len & 0xff];
  }
  function derSeq(items) {
    const body = Buffer.concat(items.map(i => Buffer.from(i)));
    return Buffer.from([0x30, ...derLength(body.length), ...body]);
  }

  if (!hexHash || !/^[0-9a-fA-F]{64}$/.test(hexHash)) {
    throw new Error(`Invalid SHA-256 hex hash: expected 64 hex chars, got ${hexHash?.length || 0}`);
  }
  const hashBytes = Buffer.from(hexHash, 'hex');
  const algId = derSeq([Buffer.from([0x06, SHA256_OID.length, ...SHA256_OID])]);
  const msgImprint = derSeq([algId, Buffer.from([0x04, ...derLength(hashBytes.length), ...hashBytes])]);
  const version = Buffer.from([0x02, 0x01, 0x01]);
  const certReq = Buffer.from([0x01, 0x01, 0xff]);
  const tsReq = derSeq([version, msgImprint, certReq]);

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/timestamp-query' },
    body: tsReq,
    signal: AbortSignal.timeout(10000),
  });

  if (!resp.ok) throw new Error(`TSA HTTP ${resp.status}`);

  const tsrBuffer = await resp.arrayBuffer();
  const tsr_base64 = Buffer.from(tsrBuffer).toString('base64');

  return { tsr_base64, tsa_url: url, requested_at: new Date().toISOString() };
}

/**
 * Judge a TSA reply before it counts as an anchor (tsrVerify.js, the same checks `quox trust audit` runs).
 * Hard requirements: it parses as a granted (0) or grantedWithMods (1) TimeStampResp with a token, and the
 * token's message imprint equals `expectedHashHex` (sha256), and its CMS signature verifies (a token whose
 * signature fails was not signed by the TSA). The CA chain is hard too when a CA bundle is configured; only when
 * no bundle can be loaded (missing or empty TSA_CA_CERT_PATH file) is a chain failure kept with a warning that
 * says so. The request sends no nonce (certReq only, as FreeTSA documents), so there is none to match.
 *
 * @returns {Promise<{ok: boolean, error?: string, warning?: string|null}>}
 */
async function judgeReceipt(tsrBase64, expectedHashHex) {
  const { verifyTimestampReceipt, loadTrustedCerts } = await import('../tsrVerify.js');
  const v = await verifyTimestampReceipt({ tsrBase64OrDer: tsrBase64, expectedHashHex, hashAlgorithm: 'sha256' });
  const errs = Array.isArray(v.errors) ? v.errors : [];
  if (!v.checks || !v.checks.parses) {
    const st = v.status;
    if (st && st.status !== null && st.status !== 0 && st.status !== 1) {
      const parts = [`TSA rejected the request: PKIStatus ${st.status} (${st.status_name})`];
      if (st.status_string.length) parts.push(`statusString ${JSON.stringify(st.status_string.join(' '))}`);
      if (st.fail_info.length) parts.push(`failInfo ${st.fail_info.join(',')}`);
      return { ok: false, error: parts.join('; ') };
    }
    return { ok: false, error: `TSA reply is not a usable timestamp: ${errs.join('; ') || 'does not parse'}` };
  }
  if (!v.checks.imprint_matches) {
    return { ok: false, error: `TSA token does not stamp this tip: ${errs.filter((e) => e.startsWith('imprint_matches')).join('; ') || 'imprint does not match'}` };
  }
  if (!v.checks.cms_signature_valid) {
    return { ok: false, error: `TSA token signature does not verify (not signed by the TSA): ${errs.filter((e) => e.startsWith('cms_signature_valid')).join('; ') || 'cms_signature_valid false'}` };
  }
  if (!v.checks.signer_chains_to_ca) {
    const chainErr = errs.filter((e) => e.startsWith('signer_chains_to_ca')).join('; ') || 'signer_chains_to_ca false';
    let bundle = false;
    try { bundle = loadTrustedCerts().length > 0; } catch { bundle = false; }
    if (bundle) return { ok: false, error: `TSA token signer does not chain to the configured CA bundle: ${chainErr}` };
    return { ok: true, warning: `${chainErr} (no CA bundle is configured, so the signer chain was not checked; token kept)` };
  }
  return { ok: true, warning: null };
}

/**
 * Publish a WARD tip to an RFC 3161 TSA.
 *
 * @param {object} tip - Signed WARD tip
 * @param {object} [config] - { tsa_url }
 * @returns {Promise<{success: boolean, sink_ref: string|null, tsr_base64: string|null, error: string|null, warning?: string}>}
 */
async function publish(tip, config = {}) {
  try {
    const hash = tip.tip_chain_hash;
    if (!hash) return { success: false, sink_ref: null, tsr_base64: null, error: 'No tip_chain_hash' };

    const tsaUrl = config.tsa_url || TSA_URL;
    const result = await requestTimestamp(hash, tsaUrl);

    if (!result?.tsr_base64) {
      return { success: false, sink_ref: null, tsr_base64: null, error: 'TSA returned empty response' };
    }

    // FND_01M98N2X2H33XYVWVTVG0SDXSK (live 2026-12-07): an HTTP 200 is not a timestamp. FreeTSA answered with
    // PKIStatus 2 (rejection) and that body was stored as the tip's receipt and logged "published". The body
    // must parse as a granted TimeStampResp carrying a token whose imprint is this tip's hash.
    const judged = await judgeReceipt(result.tsr_base64, hash);
    if (!judged.ok) {
      return { success: false, sink_ref: null, tsr_base64: null, error: judged.error };
    }

    const host = new URL(tsaUrl).host;
    const sinkRef = `tsa:${host}#${tip.tip_seq}`;
    if (judged.warning) console.warn(`[WARD] Tip ${tip.tip_seq} TSA token kept with a warning: ${judged.warning}`);

    return {
      success: true,
      sink_ref: sinkRef,
      tsr_base64: result.tsr_base64,
      error: null,
      ...(judged.warning ? { warning: judged.warning } : {}),
    };
  } catch (err) {
    return { success: false, sink_ref: null, tsr_base64: null, error: err.message };
  }
}

/**
 * AUDIT-REAL #3: real RFC 3161 cryptographic verification of a published
 * TSA tip receipt.
 *
 * `sink_ref` alone (`tsa:<host>#<tip_seq>`) is not enough to fetch the
 * stored receipt — it carries the TSA host and the tip's chain-relative
 * sequence number, not its primary key. Real verification therefore takes
 * the `tip_id` (the store's primary key, as returned by createTip()/
 * insertTip()) so the actual persisted `tsr` (base64 DER, see
 * store.js updateTipReceipt()) and `tip_chain_hash` can be loaded and
 * checked with tsrVerify.js's verifyTimestampReceipt() — the same four
 * checks as the collector's tsrVerifier.cjs twin (parses, imprint_matches,
 * cms_signature_valid, signer_chains_to_ca).
 *
 * Structural-only checking on a bare sink_ref string previously stood in
 * for "verified" — this replaces that with a genuine cryptographic result.
 *
 * @param {string} tipId - ward_tips.tip_id whose receipt should be verified
 * @returns {Promise<{valid: boolean, checks: object, errors: string[]}>}
 */
async function verify(tipId) {
  if (!tipId || typeof tipId !== 'string') {
    return { valid: false, checks: {}, errors: ['tipId is required'] };
  }

  // Lazy import to avoid a hard dependency cycle for callers that only need publish().
  const { getTipById } = await import('../store.js');
  const { verifyTimestampReceipt } = await import('../tsrVerify.js');

  const tip = getTipById(tipId);
  if (!tip) {
    return { valid: false, checks: {}, errors: [`Tip not found: ${tipId}`] };
  }
  if (!tip.tsr) {
    return { valid: false, checks: {}, errors: [`No TSA receipt (tsr) stored for tip ${tipId}`] };
  }
  if (!tip.tip_chain_hash) {
    return { valid: false, checks: {}, errors: [`Tip ${tipId} has no tip_chain_hash`] };
  }

  return verifyTimestampReceipt({
    tsrBase64OrDer: tip.tsr,
    expectedHashHex: tip.tip_chain_hash,
    hashAlgorithm: 'sha256',
  });
}

export { publish, verify, requestTimestamp };
export const type = 'tsa';
