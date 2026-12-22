/**
 * AUDIT-REAL #3: Real RFC 3161 timestamp receipt (TSR) verification for WARD.
 *
 * ESM twin of services/collector/lib/tsrVerifier.cjs. The logic is
 * deliberately duplicated rather than imported cross-service: WARD is a
 * standalone ESM package (own package.json/node_modules, also consumed
 * directly by the auth service via lib/wardAdapter.js) and is bind-mounted
 * into the collector container at a different path than its source tree
 * (see docker-compose.yml `./services/ward:/app/ward:ro` vs. the collector
 * root at `/app`), so a relative import from here to the collector's lib/
 * would resolve to different files on host-run tests vs. in-container
 * execution. Keep the two files in sync if the verification algorithm
 * changes — see the collector file's header comment for the full design
 * rationale (why pkijs's TSTInfo-specific `SignedData.verify()` branch is
 * bypassed via a content-type spoof for check #3/#4).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as pkijs from 'pkijs';
import * as asn1js from 'asn1js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// AUDIT-REAL #3: vendored locally under services/ward/config/tsa/ (a
// duplicate of services/collector/config/tsa/freetsa-cacert.crt) rather
// than referenced cross-service — WARD is bind-mounted into the collector
// container at a different relative path than its source-tree layout (see
// docker-compose.yml), so a "../../collector/..." path would resolve
// correctly on host but not inside the container. Same file, same CA,
// vendored twice deliberately. Keep both in sync if FreeTSA rotates its CA.
const DEFAULT_CA_PATH = join(__dirname, '..', 'config', 'tsa', 'freetsa-cacert.crt');

const HASH_ALG_OIDS = {
  sha256: '2.16.840.1.101.3.4.2.1',
  sha384: '2.16.840.1.101.3.4.2.2',
  sha512: '2.16.840.1.101.3.4.2.3',
  sha1: '1.3.14.3.2.26',
};

function parseCertsFromPem(pem) {
  const certs = [];
  const re = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/g;
  let m;
  while ((m = re.exec(pem)) !== null) {
    const b64 = m[1].replace(/[^A-Za-z0-9+/=]/g, '');
    const der = Buffer.from(b64, 'base64');
    const asn1 = asn1js.fromBER(new Uint8Array(der).buffer);
    if (asn1.offset === -1) continue;
    certs.push(new pkijs.Certificate({ schema: asn1.result }));
  }
  return certs;
}

/**
 * Load the trust-anchor CA certs. Defaults to the collector's vendored
 * FreeTSA root (same CA used by both requestRFC3161Timestamp() in
 * server.js and services/ward/lib/sinks/tsa.js — both default to
 * https://freetsa.org/tsr). Override with TSA_CA_CERT_PATH.
 */
function loadTrustedCerts(caCertsPem) {
  if (caCertsPem) return parseCertsFromPem(caCertsPem);
  const caPath = process.env.TSA_CA_CERT_PATH || DEFAULT_CA_PATH;
  const pem = readFileSync(caPath, 'utf8');
  return parseCertsFromPem(pem);
}

function toDerBuffer(tsrBase64OrDer) {
  if (Buffer.isBuffer(tsrBase64OrDer)) return tsrBase64OrDer;
  if (tsrBase64OrDer instanceof Uint8Array) return Buffer.from(tsrBase64OrDer);
  if (typeof tsrBase64OrDer === 'string') return Buffer.from(tsrBase64OrDer, 'base64');
  throw new Error('tsrBase64OrDer must be a base64 string, Buffer, or Uint8Array');
}

/**
 * See tsrVerifier.cjs (collector twin) for the full rationale — pkijs's own
 * TSTInfo class throws on some real-world TSA responses, so we extract the
 * five mandatory leading fields (version/policy/messageImprint/
 * serialNumber/genTime) by fixed position instead.
 */
function extractTstInfoFields(tstInfoDer) {
  const asn1 = asn1js.fromBER(tstInfoDer);
  if (asn1.offset === -1) throw new Error('TSTInfo is not valid ASN.1 (parse offset -1)');

  const seq = asn1.result;
  const kids = seq.valueBlock && seq.valueBlock.value;
  if (!Array.isArray(kids) || kids.length < 5) {
    throw new Error(`TSTInfo sequence has ${kids ? kids.length : 0} elements, expected >= 5`);
  }

  const messageImprintSeq = kids[2];
  const miKids = messageImprintSeq.valueBlock && messageImprintSeq.valueBlock.value;
  if (!Array.isArray(miKids) || miKids.length < 2) {
    throw new Error('TSTInfo.messageImprint is malformed');
  }

  const hashAlgSeq = miKids[0];
  const hashOid = hashAlgSeq.valueBlock.value[0].valueBlock.toString();
  const hashedMessageNode = miKids[1];
  const imprintHex = Buffer.from(hashedMessageNode.valueBlock.valueHexView).toString('hex');

  const genTimeNode = kids[4];
  const genTime = typeof genTimeNode.toDate === 'function' ? genTimeNode.toDate() : null;

  return { hashOid, imprintHex, genTime };
}

// RFC 3161 PKIStatus and PKIFailureInfo (bit positions, bit 0 = most significant bit of the first byte).
const PKI_STATUS_NAMES = ['granted', 'grantedWithMods', 'rejection', 'waiting', 'revocationWarning', 'revocationNotification'];
const PKI_FAIL_INFO_BITS = { 0: 'badAlg', 2: 'badRequest', 5: 'badDataFormat', 14: 'timeNotAvailable', 15: 'unacceptedPolicy', 16: 'unacceptedExtension', 17: 'addInfoNotAvailable', 25: 'systemFailure' };

/**
 * TRUST-LAYER (FND_01M98N2X2H33XYVWVTVG0SDXSK): the TimeStampResp's PKIStatusInfo, decoded, so a rejection can be
 * named (status, statusString, failInfo) instead of only "not granted".
 * @returns {{status:number|null, status_name:string|null, status_string:string[], fail_info:string[]}}
 */
function decodeStatusInfo(statusInfo) {
  const status = statusInfo && Number.isInteger(statusInfo.status) ? statusInfo.status : null;
  const strings = Array.isArray(statusInfo && statusInfo.statusStrings) ? statusInfo.statusStrings : [];
  const status_string = strings.map((s) => (s && s.valueBlock && typeof s.valueBlock.value === 'string' ? s.valueBlock.value : String(s))).filter(Boolean);
  const fail_info = [];
  const bits = statusInfo && statusInfo.failInfo && statusInfo.failInfo.valueBlock;
  if (bits && bits.valueHexView) {
    const bytes = bits.valueHexView;
    const total = bytes.length * 8 - (bits.unusedBits || 0);
    for (let i = 0; i < total; i++) {
      if (bytes[i >> 3] & (0x80 >> (i & 7))) fail_info.push(PKI_FAIL_INFO_BITS[i] || `bit${i}`);
    }
  }
  return { status, status_name: status === null ? null : (PKI_STATUS_NAMES[status] || `status${status}`), status_string, fail_info };
}

/**
 * The parse + PKIStatus + imprint half of verification (checks 1 and 2), synchronous and with no CMS or CA
 * work. Shared by verifyTimestampReceipt() and inspectTimestampReceipt().
 */
function parseAndMatch({ tsrBase64OrDer, expectedHashHex, hashAlgorithm = 'sha256' } = {}) {
  const checks = {
    parses: false,
    imprint_matches: false,
    cms_signature_valid: false,
    signer_chains_to_ca: false,
    genTime: null,
  };
  const errors = [];
  let status = null; // the decoded PKIStatusInfo, once the TimeStampResp parses

  if (!tsrBase64OrDer) {
    errors.push('tsrBase64OrDer is required');
    return { checks, errors, status, signedData: null };
  }
  if (!expectedHashHex || typeof expectedHashHex !== 'string') {
    errors.push('expectedHashHex is required');
    return { checks, errors, status, signedData: null };
  }

  let derBuf, asn1, tsResp, signedData, tstInfoBuf, fields;
  try {
    derBuf = toDerBuffer(tsrBase64OrDer);
    asn1 = asn1js.fromBER(new Uint8Array(derBuf).buffer);
    if (asn1.offset === -1) throw new Error('DER parse failed (offset -1) — truncated or corrupt TSR');

    tsResp = new pkijs.TimeStampResp({ schema: asn1.result });

    status = decodeStatusInfo(tsResp.status);
    if (status.status !== 0 && status.status !== 1) {
      throw new Error(`TSA response status not granted (status=${status.status})`);
    }
    if (!tsResp.timeStampToken) {
      throw new Error('TSA response has no timeStampToken');
    }

    signedData = new pkijs.SignedData({ schema: tsResp.timeStampToken.content });

    const eContent = signedData.encapContentInfo.eContent;
    if (!eContent) throw new Error('SignedData.encapContentInfo has no eContent (detached TSTInfo unsupported)');

    const raw = eContent.valueBlock.valueHexView;
    tstInfoBuf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);

    fields = extractTstInfoFields(tstInfoBuf);
    checks.genTime = fields.genTime ? fields.genTime.toISOString() : null;
    checks.parses = true;
  } catch (err) {
    errors.push(`parses: ${err.message}`);
    return { checks, errors, status, signedData: null };
  }

  const expectedOid = HASH_ALG_OIDS[hashAlgorithm.toLowerCase()];
  if (!expectedOid) {
    errors.push(`imprint_matches: unsupported hashAlgorithm "${hashAlgorithm}"`);
  } else if (fields.hashOid !== expectedOid) {
    errors.push(`imprint_matches: TSR uses hash algorithm OID ${fields.hashOid}, expected ${expectedOid} (${hashAlgorithm})`);
  } else if (fields.imprintHex.toLowerCase() !== expectedHashHex.toLowerCase()) {
    errors.push(`imprint_matches: TSR message imprint ${fields.imprintHex} does not match expected hash ${expectedHashHex}`);
  } else {
    checks.imprint_matches = true;
  }
  return { checks, errors, status, signedData };
}

/**
 * FND_01M98N2X2H33XYVWVTVG0SDXSK: the cheap half only (parses as granted with a token, imprint equals the hash),
 * for scanning many stored receipts. `anchors` is that pair; it says nothing about the CMS signature or CA chain.
 * @returns {{anchors: boolean, checks: object, errors: string[], status: object|null}}
 */
export function inspectTimestampReceipt({ tsrBase64OrDer, expectedHashHex, hashAlgorithm = 'sha256' } = {}) {
  const { checks, errors, status } = parseAndMatch({ tsrBase64OrDer, expectedHashHex, hashAlgorithm });
  return { anchors: checks.parses && checks.imprint_matches, checks, errors, status };
}

/**
 * Verify an RFC 3161 timestamp receipt against an expected hash.
 * See tsrVerifier.cjs for full JSDoc — identical contract.
 */
export async function verifyTimestampReceipt({ tsrBase64OrDer, expectedHashHex, hashAlgorithm = 'sha256', caCertsPem } = {}) {
  const { checks, errors, status, signedData } = parseAndMatch({ tsrBase64OrDer, expectedHashHex, hashAlgorithm });
  if (!checks.parses) return { valid: false, checks, errors, status };

  try {
    const realEContentType = signedData.encapContentInfo.eContentType;
    signedData.encapContentInfo.eContentType = pkijs.SignedData.ID_DATA;
    const sigResult = await signedData.verify({ signer: 0, checkChain: false, extendedMode: true });
    signedData.encapContentInfo.eContentType = realEContentType;
    checks.cms_signature_valid = sigResult.signatureVerified === true;
    if (!checks.cms_signature_valid) {
      errors.push(`cms_signature_valid: ${sigResult.message || 'signature did not verify'}`);
    }
  } catch (err) {
    errors.push(`cms_signature_valid: ${err.message}`);
  }

  try {
    const trustedCerts = loadTrustedCerts(caCertsPem);
    if (trustedCerts.length === 0) throw new Error('no trusted CA certificates loaded');
    const realEContentType = signedData.encapContentInfo.eContentType;
    signedData.encapContentInfo.eContentType = pkijs.SignedData.ID_DATA;
    const chainResult = await signedData.verify({ signer: 0, checkChain: true, trustedCerts, extendedMode: true });
    signedData.encapContentInfo.eContentType = realEContentType;
    checks.signer_chains_to_ca = chainResult.signerCertificateVerified === true;
    if (!checks.signer_chains_to_ca) {
      errors.push(`signer_chains_to_ca: ${chainResult.message || 'certificate chain did not validate'}`);
    }
  } catch (err) {
    errors.push(`signer_chains_to_ca: ${err.message}`);
  }

  const valid = checks.parses && checks.imprint_matches && checks.cms_signature_valid && checks.signer_chains_to_ca;
  return { valid, checks, errors, status };
}

export { parseCertsFromPem, decodeStatusInfo, loadTrustedCerts, DEFAULT_CA_PATH };
