/**
 * Signed, verifiable Uptime Kuma SLA reports (NQ-KUMA P7).
 *
 * generate: resolve the org's Kuma credential (vault, JIT, no fallbacks; same resolveClient the other
 * Kuma paths use) -> list monitors -> pull heartbeats (one admin session) -> read kuma_incidents ->
 * kumaSla.buildReport (pure) -> canonicalise + sha256 -> sign -> store (kuma_sla_reports, org_id first)
 * -> emit the AEE envelope quox.kuma.sla.report (WARD-witnessed at the storeAuditEnvelope choke point).
 *
 * Signer: REUSED, not invented. artifactStore.signArtifactMessage is the house Ed25519 ladder over the
 * persistent WARD keypair (the same trust anchor VOLT bundles and signed artifacts use). server.js injects
 * getHookKeypair via setSigner. If no persistent key is available the ladder falls back to an ephemeral
 * key and the signature carries warning "ephemeral_key_not_verifiable": verify() then reports
 * trust_anchored false. A report is only "authentic" when trust_anchored is true.
 *
 * What is signed: a small message binding report_id + org + period + generated_at + report_sha256, where
 * report_sha256 = sha256(canonicalize(report)). Tamper with one byte of the report and the recomputed hash
 * no longer matches the signed one.
 *
 * Verification works offline: the export bundle { report_id, report, report_sha256, signature } carries
 * the public key, and verifyBundle needs nothing but node:crypto. Against the live collector the pinned
 * WARD key is preferred over the embedded one.
 */

'use strict';

const crypto = require('crypto');
const sla = require('./kumaSla');
const { canonicalize } = require('../bundleSigner');
const keysetSource = require('../trust/keysetSource.js');
const { signReportMessage } = require('../artifacts/artifactStore');

const KIND = 'quox.kuma.sla.report';
const INTENT = 'quox.kuma.sla.report';
const MAX_MONITORS = 200;

let _db = null;
let _audit = () => {};
let _getKeypair = () => null;
let _now = () => Date.now();
let _resolver = null;

function setDb(db) { _db = db; }
function setAuditFn(fn) { if (typeof fn === 'function') _audit = fn; }
/** server.js injects wardHooks.getHookKeypair. */
function setSigner(fn) { _getKeypair = typeof fn === 'function' ? fn : () => null; }
/** Override how the Kuma client is resolved (tests, and any caller that must not touch the vault). */
function setClientResolver(fn) { _resolver = typeof fn === 'function' ? fn : null; }
function setClock(fn) { _now = typeof fn === 'function' ? fn : () => Date.now(); }
function now() { return _now(); }

function initKumaSlaStore(db) {
  _db = db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS kuma_sla_reports (
      org_id TEXT NOT NULL,
      id TEXT PRIMARY KEY,
      period_label TEXT NOT NULL,
      period_from TEXT NOT NULL,
      period_to TEXT NOT NULL,
      report_json TEXT NOT NULL,
      report_sha256 TEXT NOT NULL,
      signature_json TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_kuma_sla_reports_org ON kuma_sla_reports(org_id, created_at DESC);
  `);
}

function requireDb() {
  if (!_db) { const e = new Error('kuma sla store not initialised'); e.code = 'store_unavailable'; throw e; }
  return _db;
}

const sha256Hex = (s) => crypto.createHash('sha256').update(s, 'utf-8').digest('hex');
const failure = (code, message, extra = {}) => ({ success: false, error_code: code, error: message, ...extra });

// ---------------------------------------------------------------------------
// Signing + verification
// ---------------------------------------------------------------------------

function signingMessage(reportId, report, reportSha) {
  return {
    kind: KIND,
    report_id: reportId,
    org_id: report.org_id,
    period_from: report.period.from,
    period_to: report.period.to,
    generated_at: report.generated_at,
    report_sha256: reportSha,
  };
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
function embeddedKey(rawB64) {
  try {
    const raw = Buffer.from(String(rawB64 || ''), 'base64');
    if (raw.length !== 32) return null;
    return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
  } catch { return null; }
}

/**
 * Verify an export bundle. Pure apart from node:crypto.
 * @param {{report_id:string, report:object, report_sha256:string, signature:object}} bundle
 * @param {{pinnedPublicKey?:object}} [opts] a node KeyObject for the WARD key; preferred over the embedded one
 * @returns {{valid:boolean, hash_ok:boolean, binding_ok:boolean, signature_ok:boolean, key_source:string, trust_anchored:boolean, reason?:string, warning?:string, recomputed_sha256?:string}}
 */
function verifyBundle(bundle, opts = {}) {
  const r = verifyBundleInner(bundle, opts);
  const label = keysetSource.keysetLabel(opts.trust);
  return label && !r.keyset ? { ...r, keyset: label } : r;
}

function verifyBundleInner(bundle, opts = {}) {
  const out = { valid: false, hash_ok: false, binding_ok: false, signature_ok: false, key_source: 'none', trust_anchored: false };
  if (!bundle || typeof bundle !== 'object' || !bundle.report || typeof bundle.report !== 'object') return { ...out, reason: 'malformed_bundle' };
  const sig = bundle.signature;
  if (!sig || typeof sig !== 'object' || !sig.signature || !sig.message) return { ...out, reason: 'missing_signature' };

  const recomputed = sha256Hex(canonicalize(bundle.report));
  out.recomputed_sha256 = recomputed;
  out.hash_ok = recomputed === bundle.report_sha256;
  if (!out.hash_ok) return { ...out, reason: 'report_hash_mismatch' };

  const r = bundle.report;
  const expected = r && r.period ? signingMessage(bundle.report_id, r, recomputed) : null;
  out.binding_ok = !!expected && canonicalize(expected) === canonicalize(sig.message);
  if (!out.binding_ok) return { ...out, reason: 'signature_not_bound_to_report' };

  if (sig.sig_type !== 'ed25519') return { ...out, reason: `unverifiable_sig_type:${sig.sig_type}`, ...(sig.warning ? { warning: sig.warning } : {}) };

  // TRUST-LAYER P1: with a key set configured the signer is resolved by key_id in the set
  // (purpose report, shared rule engine). A configured but failing set never falls back.
  if (opts.trust && opts.trust.configured) {
    const r = keysetSource.verifyWithKeyset(opts.trust, {
      keyId: sig.key_id, purpose: 'report', sig: sig.signature,
      signedBytes: Buffer.from(canonicalize(sig.message), 'utf-8'), claimedTime: sig.signed_ts, embeddedPublicKey: sig.public_key,
    });
    Object.assign(out, keysetSource.trustFields(r), { keyset: 'configured' });
    out.signature_ok = r.result === 'VALID';
    if (!out.signature_ok) return { ...out, reason: r.result, ...(sig.warning ? { warning: sig.warning } : {}) };
    out.trust_anchored = !sig.warning;
    out.valid = true;
    if (sig.warning) out.warning = sig.warning;
    return out;
  }

  let key = null; let keySource = 'none';
  if (opts.pinnedPublicKey) { key = opts.pinnedPublicKey; keySource = 'pinned'; }
  else { key = embeddedKey(sig.public_key); if (key) keySource = 'embedded'; }
  if (!key) return { ...out, reason: 'no_verification_key' };
  out.key_source = keySource;
  try {
    out.signature_ok = crypto.verify(null, Buffer.from(canonicalize(sig.message), 'utf-8'), key, Buffer.from(String(sig.signature), 'base64'));
  } catch (err) {
    return { ...out, reason: `verify_error:${err && err.message}` };
  }
  if (!out.signature_ok) return { ...out, reason: 'signature_mismatch' };
  // Only a pinned key proves ORIGIN; an embedded key proves integrity (anyone can mint a keypair).
  // FND_01M7XVFHRZ73H2DX2QTEBZVK76: so embedded-only is intact but NOT valid.
  if (keySource !== 'pinned') return { ...out, reason: 'untrusted_embedded_key', ...(sig.warning ? { warning: sig.warning } : {}) };
  out.trust_anchored = keySource === 'pinned' && !sig.warning;
  out.valid = true;
  if (sig.warning) out.warning = sig.warning;
  return out;
}

function pinnedKey() {
  try { const kp = _getKeypair(); return kp && kp.publicKey ? kp.publicKey : null; } catch { return null; }
}

// ---------------------------------------------------------------------------
// Generate
// ---------------------------------------------------------------------------

function incidentsForOrg(orgId, period) {
  const rows = requireDb().prepare(
    'SELECT id, monitor_id, opened_at, closed_at FROM kuma_incidents WHERE org_id = ? AND opened_at < ? AND (closed_at IS NULL OR closed_at > ?) ORDER BY opened_at ASC'
  ).all(orgId, new Date(period.effectiveToMs).toISOString(), period.from);
  const by = new Map();
  for (const r of rows) { const k = String(r.monitor_id); if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
  return by;
}

/**
 * @param {string} orgId
 * @param {{month?:string, from?:string, to?:string, monitorIds?:Array}} spec
 * @param {{userId?:string, requestedBy?:string, actorAddress?:string, agentId?:string}} ctx
 * @param {object} [deps] DI: resolveClient, now
 */
async function generateReport(orgId, spec, ctx = {}, deps = {}) {
  if (!orgId) return failure('org_required', 'No organisation on this request');
  const now = (deps.now || _now)();
  let period;
  try { period = sla.resolvePeriod(spec, now); } catch (err) {
    if (err instanceof sla.SlaInputError) return failure('invalid_input', err.message);
    throw err;
  }
  const resolve = deps.resolveClient || _resolver || require('./kumaMonitors').resolveClient;
  const r = await resolve({ orgId, agentId: ctx.agentId }, deps);
  if (r.error) return r.error;

  let monitors; let beatsById;
  try {
    monitors = await r.client.listMonitors();
    if (Array.isArray(spec.monitorIds) && spec.monitorIds.length) {
      const want = new Set(spec.monitorIds.map(String));
      monitors = monitors.filter((m) => want.has(String(m.id)));
    }
    if (monitors.length > MAX_MONITORS) return failure('invalid_input', `too many monitors (${monitors.length}); limit is ${MAX_MONITORS}, narrow with monitor ids`);
    const hours = Math.ceil((now - period.fromMs) / 3600000) + 1;
    beatsById = monitors.length ? await r.client.getMonitorsBeats(monitors.map((m) => m.id), hours) : {};
  } catch (err) {
    const code = (err && err.code) || 'kuma_error';
    return failure(code, code === 'kuma_error' || !err.message ? 'Uptime Kuma operation failed' : err.message);
  }
  if (!monitors.length) return failure('no_monitors', 'The Uptime Kuma instance has no monitors to report on');

  let incMap;
  try { incMap = incidentsForOrg(orgId, period); } catch { incMap = new Map(); }
  const report = sla.buildReport({
    orgId, period, now,
    monitors: monitors.map((m) => ({
      monitorId: m.id, name: m.name, intervalSec: m.interval,
      beats: beatsById[m.id] || [], incidents: incMap.get(String(m.id)) || [],
    })),
  });

  const reportId = `KSLA_${now.toString(36).toUpperCase()}_${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const reportSha = sha256Hex(canonicalize(report));
  // TRUST-LAYER P2: local mode signs exactly as before; signer mode sends the typed report request.
  const signature = await signReportMessage({ kind: KIND, reportId, report, message: signingMessage(reportId, report, reportSha) }, _getKeypair);
  const createdAt = new Date(now).toISOString();
  const createdBy = ctx.requestedBy || ctx.userId || (ctx.agentId ? `agent.${ctx.agentId}` : null);

  try {
    requireDb().prepare('INSERT INTO kuma_sla_reports (org_id, id, period_label, period_from, period_to, report_json, report_sha256, signature_json, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(orgId, reportId, report.period.label, report.period.from, report.period.to, canonicalize(report), reportSha, JSON.stringify(signature), createdBy, createdAt);
  } catch (err) {
    return failure('store_unavailable', `could not store the report: ${String(err && err.message).slice(0, 120)}`);
  }

  try {
    _audit({
      v: '1', ts: createdAt, type: 'event',
      from: ctx.actorAddress || `agent.${ctx.agentId || 'beacon'}`,
      to: 'audit.kuma', intent: INTENT, corr: reportId, reply_to: null,
      payload: {
        org_id: orgId, report_id: reportId, report_sha256: reportSha,
        period: { label: report.period.label, from: report.period.from, to: report.period.to, partial: report.period.partial },
        monitors: report.rollup.monitors_total, monitors_no_data: report.rollup.monitors_no_data,
        uptime_pct: report.rollup.uptime_pct, outages: report.rollup.outages.count,
        key_id: signature.key_id, sig_type: signature.sig_type, trust_anchored: !signature.warning, requested_by: createdBy,
      },
      priority: 'normal', org_id: orgId,
    });
  } catch (err) {
    console.warn('[kuma] sla evidence emit failed (non-fatal, the report is stored and signed):', err && err.message);
  }

  return { success: true, report_id: reportId, report_sha256: reportSha, report, signature, trust_anchored: !signature.warning, created_at: createdAt };
}

// ---------------------------------------------------------------------------
// Read + verify stored
// ---------------------------------------------------------------------------

function rowToBundle(row) {
  return { report_id: row.id, report: JSON.parse(row.report_json), report_sha256: row.report_sha256, signature: JSON.parse(row.signature_json), created_at: row.created_at, created_by: row.created_by };
}

/** One stored report, ALWAYS scoped to the org (another org's id is simply not found). */
function getReport(orgId, id) {
  if (!orgId || !id) return null;
  const row = requireDb().prepare('SELECT * FROM kuma_sla_reports WHERE org_id = ? AND id = ?').get(orgId, String(id));
  return row ? rowToBundle(row) : null;
}

function listReports(orgId, { limit } = {}) {
  const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  return requireDb().prepare('SELECT id, period_label, period_from, period_to, report_sha256, created_by, created_at FROM kuma_sla_reports WHERE org_id = ? ORDER BY created_at DESC LIMIT ?').all(orgId, lim)
    .map((r) => ({ report_id: r.id, period: r.period_label, from: r.period_from, to: r.period_to, report_sha256: r.report_sha256, created_by: r.created_by, created_at: r.created_at }));
}

/** The org's true report total and its shortest/longest report across ALL rows (never just a listed page). */
function reportStats(orgId) {
  const db = requireDb();
  const total = db.prepare('SELECT COUNT(*) AS n FROM kuma_sla_reports WHERE org_id = ?').get(orgId).n;
  const span = "(julianday(period_to) - julianday(period_from))";
  const pick = (dir) => db.prepare(`SELECT id, period_from, period_to, ${span} AS d FROM kuma_sla_reports WHERE org_id = ? AND ${span} IS NOT NULL ORDER BY d ${dir}, created_at DESC LIMIT 1`).get(orgId);
  const brief = (r) => (r ? { report_id: r.id, from: r.period_from, to: r.period_to, days: Math.round(r.d * 10) / 10 } : null);
  return { total, shortest: brief(pick('ASC')), longest: brief(pick('DESC')) };
}

function verifyStored(orgId, id) {
  const bundle = getReport(orgId, id);
  if (!bundle) return null;
  return { report_id: id, ...verifyBundle(bundle, { pinnedPublicKey: pinnedKey() || undefined, trust: keysetSource.loadTrustContext() }) };
}

module.exports = {
  KIND, INTENT, setDb, setAuditFn, setSigner, setClock, now, setClientResolver, initKumaSlaStore,
  generateReport, getReport, listReports, reportStats, verifyStored, verifyBundle, signingMessage,
};
