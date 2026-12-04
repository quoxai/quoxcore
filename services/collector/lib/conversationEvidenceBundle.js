/**
 * EVIDENCE (2026-10-23): the signed, offline-verifiable evidence bundle for ONE conversation.
 *
 * Every AEE envelope, every WARD receipt found for those envelopes, and the VOLT run, as a zip:
 *   envelopes.json  envelopes.csv  ward-receipts.json  volt.json  manifest.json  signature.json
 * manifest.json lists the sha256 of every other file plus the counts; signature.json is an Ed25519 signature over the
 * canonical manifest, made with the persistent WARD hook keypair (the same trust anchor as WARD tips). An outsider
 * needs only the zip: `quox evidence verify <file.zip>` recomputes the file hashes, the envelope list hash and the
 * signature offline. Same envelope canonical form and hash as GET /aee/conversation/:corr/bundle (JSON), so the two agree.
 */
const crypto = require('crypto');
const JSZip = require('jszip');
const { canonicalize } = require('./bundleSigner.js');

const BUNDLE_VERSION = 'conversation-evidence/1';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** The envelope list hash both bundle formats share (absent fields serialize as null). */
function envelopesCanonicalHash(envelopes) {
  return sha256(Buffer.from(JSON.stringify(
    envelopes.map((e) => ({ id: e.id ?? null, ts: e.ts ?? null, intent: e.intent ?? null, corr: e.corr ?? null, reply_to: e.reply_to ?? null, from: e.from ?? null, to: e.to ?? null })),
  ), 'utf8'));
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function envelopesCsv(envelopes) {
  const head = ['id', 'ts', 'intent', 'type', 'corr', 'from', 'to', 'tool_name', 'success'];
  const rows = envelopes.map((e) => [e.id, e.ts, e.intent, e.type, e.corr, e.from, e.to, e.payload && e.payload.tool_name, e.payload && e.payload.success].map(csvCell).join(','));
  return `${head.join(',')}\n${rows.join('\n')}${rows.length ? '\n' : ''}`;
}

/**
 * @param {object} p
 * @param {string} p.corr  @param {string} p.orgId  @param {string} [p.exportedBy]
 * @param {object[]} p.envelopes  the org-scoped envelopes (caller already refused anything else)
 * @param {object[]} [p.wardReceipts]  [{ envelope_id, seq, chain_id, payload_hash, chain_hash, ... }]
 * @param {object|null} [p.volt]  { run, events, bundle } or null
 * @param {{publicKey:object, privateKey:object, keyId:string}} p.signer  persistent Ed25519 keypair (required)
 * @returns {Promise<{ zip: Buffer, manifest: object }>}
 */
async function buildConversationEvidenceZip({ corr, orgId, exportedBy = null, envelopes, wardReceipts = [], volt = null, signer, now = () => new Date() }) {
  if (!signer || !signer.privateKey || !signer.publicKey || !signer.keyId) throw new Error('signing key unavailable');
  const files = {
    'envelopes.json': Buffer.from(JSON.stringify(envelopes, null, 2), 'utf8'),
    'envelopes.csv': Buffer.from(envelopesCsv(envelopes), 'utf8'),
    'ward-receipts.json': Buffer.from(JSON.stringify(wardReceipts, null, 2), 'utf8'),
    'volt.json': Buffer.from(JSON.stringify(volt, null, 2), 'utf8'),
  };
  const exportedAt = now().toISOString();
  const manifest = {
    bundle_version: BUNDLE_VERSION,
    corr,
    org_id: orgId,
    exported_at: exportedAt,
    exported_by: exportedBy,
    counts: {
      envelopes: envelopes.length,
      ward_receipts: wardReceipts.length,
      volt_events: volt && Array.isArray(volt.events) ? volt.events.length : 0,
      volt_run: volt && volt.run ? 1 : 0,
    },
    first_ts: envelopes.length ? envelopes[0].ts || null : null,
    last_ts: envelopes.length ? envelopes[envelopes.length - 1].ts || null : null,
    envelopes_sha256: envelopesCanonicalHash(envelopes),
    files: Object.fromEntries(Object.entries(files).map(([name, buf]) => [name, sha256(buf)])),
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  const signedBytes = Buffer.from(canonicalize(manifest), 'utf8');
  const rawPub = signer.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const signature = {
    alg: 'ed25519',
    key_id: signer.keyId,
    signer_id: 'quox-collector',
    signed_at: exportedAt,
    scope: 'conversation-evidence-manifest',
    manifest_sha256: sha256(signedBytes),
    public_key: rawPub.toString('base64'),
    signature: crypto.sign(null, signedBytes, signer.privateKey).toString('base64'),
    trust_note: 'public_key is the collector WARD hook key; compare key_id / public_key with the WARD signer key to pin the trust anchor.',
  };
  const zip = new JSZip();
  for (const [name, buf] of Object.entries(files)) zip.file(name, buf);
  zip.file('manifest.json', manifestBuf);
  zip.file('signature.json', JSON.stringify(signature, null, 2));
  const out = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return { zip: out, manifest };
}

module.exports = { buildConversationEvidenceZip, envelopesCanonicalHash, envelopesCsv, BUNDLE_VERSION };
