/**
 * Signed, verifiable Wazuh security posture reports (WAZ P5).
 *
 * The sibling of uptimeKuma/kumaSlaReports.js and deliberately the same shape: same signer, same canonical form,
 * same offline-verifiable bundle, same org-scoped store, same AEE-through-the-audit-fn evidence.
 *
 * generate: call the existing reads in lib/wazuhReads.js (never a new query) -> build the report -> canonicalise +
 * sha256 -> sign -> store (wazuh_posture_reports, org_id on every row and every query) -> emit the AEE envelope
 * quox.wazuh.report.generated (WARD-witnessed at the storeAuditEnvelope choke point).
 *
 * Honesty: every section carries its source status. A read that fails makes its section
 * { status: 'unavailable', error } and the report still signs, saying so; a failed read is never a zero.
 * What the report cannot establish is listed in cannot_establish, and what it does not cover in not_included.
 *
 * Signer: REUSED. artifactStore.signArtifactMessage over the persistent WARD keypair (server.js injects
 * getHookKeypair via setSigner). No persistent key -> ephemeral key with warning "ephemeral_key_not_verifiable",
 * and verify() reports trust_anchored false.
 *
 * What is signed: { kind, report_id, org_id, scope, generated_at, report_sha256 } where
 * report_sha256 = sha256(canonicalize(report)). One changed byte in the report breaks the hash.
 */

'use strict';

const crypto = require('crypto');
const { canonicalize } = require('./bundleSigner');
const keysetSource = require('./trust/keysetSource.js');
const { signReportMessage } = require('./artifacts/artifactStore');

const KIND = 'quox.wazuh.posture.report';
const INTENT = 'quox.wazuh.report.generated';
const TOP_CVES = 20;
const TRIAGE = { since: '24h', level: 7, limit: 20 };
const COVERAGE_AGENT_LIMIT = 500; // wazuhCoverage reads the manager's agent list with limit 500

let _db = null;
let _audit = () => {};
let _getKeypair = () => null;
let _now = () => Date.now();

function setDb(db) { _db = db; }
function setAuditFn(fn) { if (typeof fn === 'function') _audit = fn; }
/** server.js injects wardHooks.getHookKeypair. */
function setSigner(fn) { _getKeypair = typeof fn === 'function' ? fn : () => null; }
function setClock(fn) { _now = typeof fn === 'function' ? fn : () => Date.now(); }

function initWazuhPostureStore(db) {
  _db = db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS wazuh_posture_reports (
      org_id TEXT NOT NULL,
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      report_json TEXT NOT NULL,
      report_sha256 TEXT NOT NULL,
      signature_json TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wazuh_posture_reports_org ON wazuh_posture_reports(org_id, created_at DESC);
  `);
}

function requireDb() {
  if (!_db) { const e = new Error('wazuh posture report store not initialised'); e.code = 'store_unavailable'; throw e; }
  return _db;
}

const sha256Hex = (s) => crypto.createHash('sha256').update(s, 'utf-8').digest('hex');
const failure = (code, message, extra = {}) => ({ success: false, error_code: code, error: message, ...extra });

// ---------------------------------------------------------------------------
// Signing + verification (same ladder as kumaSlaReports)
// ---------------------------------------------------------------------------

function signingMessage(reportId, report, reportSha) {
  return {
    kind: KIND,
    report_id: reportId,
    org_id: report.org_id,
    scope: report.scope,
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
 * Verify an export bundle { report_id, report, report_sha256, signature }. Pure apart from node:crypto.
 * @param {{pinnedPublicKey?:object}} [opts] a node KeyObject for the WARD key; preferred over the embedded one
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

  const expected = signingMessage(bundle.report_id, bundle.report, recomputed);
  out.binding_ok = canonicalize(expected) === canonicalize(sig.message);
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
// Sections: each one is built from ONE shared read, and records whether that read worked
// ---------------------------------------------------------------------------

const errText = (v, n = 300) => String(v == null ? '' : v).slice(0, n);

/** The failure reason of a wazuhReads result, or null when it is a usable 200. Wazuh errors inside a 200 count. */
function readError(r) {
  if (!r || typeof r !== 'object') return 'no result from the read';
  const b = r.body || {};
  if (r.status !== 200 || b.success === false) {
    const code = b.code || (typeof b.error === 'string' ? b.error : null);
    const msg = b.message || (typeof b.error === 'string' ? b.error : null);
    return errText(`HTTP ${r.status}${code ? ` ${code}` : ''}${msg && msg !== code ? `: ${msg}` : ''}`);
  }
  return null;
}

/** Manager-API reads arrive as { success, status, data: <Wazuh body> }: a Wazuh error inside a 200 is still a failure. */
function managerItems(r) {
  const e = readError(r);
  if (e) return { error: e };
  const b = r.body || {};
  const up = b.data;
  if ((typeof b.status === 'number' && b.status >= 400) || !up || typeof up !== 'object' || (up.error && up.error !== 0)) {
    const why = up && typeof up === 'object' ? [up.title, up.detail, up.message].filter(Boolean).join(': ') : '';
    return { error: errText(`Wazuh answered ${b.status || 'an error'}${why ? ` (${why})` : ''}`) };
  }
  const inner = up.data && typeof up.data === 'object' ? up.data : up;
  if (!Array.isArray(inner.affected_items)) return { error: 'Wazuh answer carried no affected_items' };
  return { items: inner.affected_items, total: inner.total_affected_items ?? inner.affected_items.length };
}

const unavailable = (error) => ({ status: 'unavailable', error: errText(error) });
const settle = async (fn) => { try { return await fn(); } catch (err) { return { status: 500, body: { success: false, error: 'read_threw', message: err && err.message } }; } };

async function managerSection(reads, orgId, deps) {
  const [st, sum, self] = await Promise.all([
    settle(() => reads.managerStatus(orgId, deps)),
    settle(() => reads.agentsSummaryStatus(orgId, deps)),
    settle(() => reads.getAgent(orgId, { agent_id: '000' }, deps)),
  ]);
  const s = managerItems(st);
  const name = managerItems(self);
  const managerName = name.items && name.items[0] && name.items[0].name ? String(name.items[0].name) : null;
  if (s.error) return { section: unavailable(s.error), managerName };
  const daemons = s.items[0] && typeof s.items[0] === 'object' ? s.items[0] : {};
  const names = Object.keys(daemons).sort();
  const section = {
    status: 'ok',
    daemons,
    running: names.filter((n) => daemons[n] === 'running').length,
    stopped: names.filter((n) => daemons[n] !== 'running'),
  };
  // Agent counts by connection state come from their own read; its failure is recorded, never a zero.
  const se = readError(sum);
  const sb = sum && sum.body && sum.body.data;
  const counts = !se && sb && typeof sb === 'object' && !(sb.error && sb.error !== 0) ? (sb.data && sb.data.connection) || sb.data || null : null;
  if (counts && typeof counts === 'object') section.agent_counts = counts;
  else { section.status = 'degraded'; section.agent_counts = null; section.agent_counts_error = errText(se || 'agents summary carried no counts'); }
  return { section, managerName, managerNameError: name.error || (managerName ? null : 'manager agent 000 had no name') };
}

async function coverageSection(reads, orgId, deps) {
  const r = await settle(() => reads.wazuhCoverage(orgId, deps));
  const e = readError(r);
  if (e) return unavailable(e);
  const b = r.body;
  const out = {
    status: b.fleet_error || b.vuln_error ? 'degraded' : 'ok',
    summary: b.summary,
    missing_agent: b.missing_agent || [],
    disconnected: b.disconnected || [],
    no_vuln_inventory: b.no_vuln_inventory || [],
  };
  if (b.fleet_error) out.fleet_error = errText(b.fleet_error);
  if (b.no_fleet_for_org) { out.no_fleet_for_org = true; out.fleet_note = errText(b.fleet_note || 'no Quox-managed servers are registered to this organisation'); }
  if (b.vuln_error) out.vuln_error = errText(b.vuln_error);
  return out;
}

async function vulnSection(reads, orgId, agent, deps) {
  const r = await settle(() => reads.vulnerabilityPriority(orgId, { ...(agent ? { agent_id: agent.id } : {}), limit: TOP_CVES }, deps));
  const e = readError(r);
  if (e) return unavailable(e);
  const b = r.body;
  const sm = b.summary || {};
  const cv = b.coverage || {};
  const notes = [];
  if (sm.kev_status && sm.kev_status !== 'ok') notes.push(`CISA KEV ${sm.kev_status}: KEV membership is unknown, not none`);
  if (sm.epss_status && sm.epss_status !== 'ok') notes.push(`EPSS ${sm.epss_status}: exploit probability is unknown`);
  if (cv.details && cv.details !== 'ok' && cv.details !== 'included') notes.push(`per-CVE detail ${cv.details}`);
  return {
    status: notes.length ? 'degraded' : 'ok',
    ...(notes.length ? { notes } : {}),
    summary: sm,
    coverage: cv,
    items: (b.items || []).slice(0, TOP_CVES).map((it) => ({
      cve: it.cve,
      severity: it.severity ?? null,
      cvss: it.cvss ?? null,
      epss: typeof it.epss === 'number' ? it.epss : null,
      kev: !!it.kev,
      kev_ransomware: !!(it.kev && it.kev.knownRansomwareCampaignUse === true),
      agents_affected: it.agents_affected ?? null,
    })),
  };
}

async function triageSection(reads, orgId, deps) {
  const r = await settle(() => reads.triageAlerts(orgId, TRIAGE, deps));
  const e = readError(r);
  if (e) return unavailable(e);
  const b = r.body;
  return {
    status: 'ok',
    window: b.window, min_level: b.min_level, total_alerts: b.total_alerts ?? null,
    groups: (b.groups || []).map((g) => ({
      rule_id: g.rule_id, description: g.description, level: g.level, count: g.count,
      agents: (g.agents || []).slice(0, 5), mitre_ids: (g.mitre && g.mitre.ids) || [],
    })),
  };
}

/** SCA for one agent (Wazuh has no fleet-wide SCA summary read here, so a fleet report leaves it out). */
async function scaSection(reads, orgId, agent, deps) {
  const r = await settle(() => reads.listSca(orgId, { agent_id: agent.id }, deps));
  const m = managerItems(r);
  if (m.error) return unavailable(m.error);
  return {
    status: 'ok',
    agent_id: agent.id,
    policies: m.items.map((p) => ({ policy_id: p.policy_id, name: p.name, pass: p.pass ?? null, fail: p.fail ?? null, invalid: p.invalid ?? null, score: p.score ?? null })),
  };
}

// ---------------------------------------------------------------------------
// Generate
// ---------------------------------------------------------------------------

/**
 * @param {string} orgId
 * @param {{agent?:string}} spec  agent: an agent id (digits, padded to 3) or exact name; omitted = fleet
 * @param {{userId?:string, requestedBy?:string, actorAddress?:string, agentId?:string}} ctx
 * @param {object} [deps] DI: reads (a wazuhReads-shaped object), now, plus deps passed through to the reads
 */
async function generateReport(orgId, spec = {}, ctx = {}, deps = {}) {
  if (!orgId) return failure('org_required', 'No organisation on this request');
  const reads = deps.reads || require('./wazuhReads.js');
  const now = (deps.now || _now)();
  const readDeps = { ...deps }; delete readDeps.reads; delete readDeps.now;

  // Scope: one agent, resolved through the existing agent read, or the whole fleet.
  let agent = null;
  const want = spec && spec.agent != null && spec.agent !== '' ? String(spec.agent).trim() : '';
  if (want) {
    const byId = /^\d{1,8}$/.test(want);
    const ar = await settle(() => reads.getAgent(orgId, byId ? { agent_id: want.padStart(3, '0') } : { name: want }, readDeps));
    const m = managerItems(ar);
    if (m.error) {
      const b = (ar && ar.body) || {};
      if (ar && ar.status === 400) return failure('invalid_input', b.message || 'bad agent');
      if (ar && (ar.status === 404 || ar.status === 403)) return failure(b.code || 'wazuh_not_configured', b.message || m.error);
      return failure('wazuh_unreachable', `could not resolve agent ${want}: ${m.error}`);
    }
    const hit = byId ? m.items[0] : m.items.find((a) => a.name === want);
    if (!hit) return failure('wazuh_agent_not_found', `No current Wazuh agent is ${byId ? 'id' : 'named'} ${want}.`);
    agent = { id: String(hit.id), name: hit.name || null };
  }

  const [mgr, coverage, vulnerabilities, triage, sca] = await Promise.all([
    managerSection(reads, orgId, readDeps),
    coverageSection(reads, orgId, readDeps),
    vulnSection(reads, orgId, agent, readDeps),
    triageSection(reads, orgId, readDeps),
    agent ? scaSection(reads, orgId, agent, readDeps) : Promise.resolve(null),
  ]);

  const sections = { manager: mgr.section, coverage, vulnerabilities, alert_triage: triage };
  // No Wazuh connection at all: a signed report of nothing proves nothing, so refuse it.
  const core = [sections.manager, coverage, vulnerabilities, triage];
  if (core.every((s) => s && s.status === 'unavailable' && /wazuh_not_configured/.test(String(s.error || '')))) {
    return failure('wazuh_not_configured', 'Wazuh is not connected for this organisation (quox wazuh connect), so there is nothing to report');
  }
  const notIncluded = [];
  if (sca) sections.sca = sca;
  else notIncluded.push({ section: 'sca', reason: 'no fleet-wide SCA summary read exists; generate with --agent to include SCA for one agent' });

  const cannot = [
    'indexer sync health: whether the Wazuh indexer is current with the manager is not checked',
    `coverage compares at most the first ${COVERAGE_AGENT_LIMIT} agents the manager returns; agents beyond that are not counted`,
    'alert triage and coverage are fleet-wide even when the report is scoped to one agent',
  ];
  if (vulnerabilities.coverage && vulnerabilities.coverage.truncated) {
    cannot.push(`vulnerability ranking covered ${vulnerabilities.coverage.cves_ranked} of ${vulnerabilities.coverage.cves_total ?? 'more'} CVEs (top by CVSS${vulnerabilities.coverage.kev_sweep === 'ok' ? ' plus every CISA KEV CVE' : ''})`);
  }
  if (coverage.no_fleet_for_org) cannot.push('which of your servers lack a Wazuh agent: no Quox-managed servers are registered to this organisation on this instance, so there is no server inventory to compare against');
  if (!mgr.managerName) cannot.push(`manager name: ${mgr.managerNameError || 'not read'}`);
  for (const [k, v] of Object.entries(sections)) if (v.status === 'unavailable') cannot.push(`${k}: source unavailable (${v.error})`);

  const unavailableSections = Object.entries(sections).filter(([, v]) => v.status === 'unavailable').map(([k]) => k);
  const report = {
    schema: 'quox.wazuh.posture.report/1',
    org_id: orgId,
    generated_at: new Date(now).toISOString(),
    scope: agent ? `agent:${agent.id}` : 'fleet',
    ...(agent ? { agent } : {}),
    wazuh_manager: mgr.managerName,
    sections,
    sections_unavailable: unavailableSections,
    not_included: notIncluded,
    cannot_establish: cannot,
  };

  const reportId = `WPR_${now.toString(36).toUpperCase()}_${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const reportSha = sha256Hex(canonicalize(report));
  // TRUST-LAYER P2: local mode signs exactly as before; signer mode sends the typed report request.
  const signature = await signReportMessage({ kind: KIND, reportId, report, message: signingMessage(reportId, report, reportSha) }, _getKeypair);
  const createdAt = new Date(now).toISOString();
  const createdBy = ctx.requestedBy || ctx.userId || (ctx.agentId ? `agent.${ctx.agentId}` : null);

  try {
    requireDb().prepare('INSERT INTO wazuh_posture_reports (org_id, id, scope, report_json, report_sha256, signature_json, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(orgId, reportId, report.scope, canonicalize(report), reportSha, JSON.stringify(signature), createdBy, createdAt);
  } catch (err) {
    return failure('store_unavailable', `could not store the report: ${String(err && err.message).slice(0, 120)}`);
  }

  try {
    _audit({
      v: '1', ts: createdAt, type: 'event',
      from: ctx.actorAddress || `agent.${ctx.agentId || 'argus'}`,
      to: 'audit.wazuh', intent: INTENT, corr: reportId, reply_to: null,
      payload: {
        org_id: orgId, report_id: reportId, report_sha256: reportSha, scope: report.scope,
        sections_unavailable: unavailableSections,
        cves: vulnerabilities.summary ? vulnerabilities.summary.cves ?? null : null,
        in_kev: vulnerabilities.summary ? vulnerabilities.summary.in_kev ?? null : null,
        key_id: signature.key_id, sig_type: signature.sig_type, trust_anchored: !signature.warning, requested_by: createdBy,
      },
      priority: 'normal', org_id: orgId,
    });
  } catch (err) {
    console.warn('[wazuh] posture report evidence emit failed (non-fatal, the report is stored and signed):', err && err.message);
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
  const row = requireDb().prepare('SELECT * FROM wazuh_posture_reports WHERE org_id = ? AND id = ?').get(orgId, String(id));
  return row ? rowToBundle(row) : null;
}

function listReports(orgId, { limit } = {}) {
  if (!orgId) return [];
  const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  return requireDb().prepare('SELECT id, scope, report_sha256, created_by, created_at FROM wazuh_posture_reports WHERE org_id = ? ORDER BY created_at DESC LIMIT ?').all(orgId, lim)
    .map((r) => ({ report_id: r.id, scope: r.scope, report_sha256: r.report_sha256, created_by: r.created_by, created_at: r.created_at }));
}

function verifyStored(orgId, id) {
  const bundle = getReport(orgId, id);
  if (!bundle) return null;
  return { report_id: id, ...verifyBundle(bundle, { pinnedPublicKey: pinnedKey() || undefined, trust: keysetSource.loadTrustContext() }) };
}

// ---------------------------------------------------------------------------
// Trusted verdict for chat (wazuh_report_verify). VULCAN's conditions, 2026-11-12: the id is shape-checked before any
// store call; the org comes from the caller's context only and another org's id reads exactly like a missing one; the
// signature is checked against this instance's WARD key only (never a key inside the bundle, never a caller's key); the
// answer is VERIFIED / BROKEN / UNKNOWN with the reason, and anything that could not be checked is UNKNOWN.
// ---------------------------------------------------------------------------

const REPORT_ID_RE = /^WPR_[A-Z0-9_]+$/;
const isReportId = (id) => typeof id === 'string' && id.length <= 64 && REPORT_ID_RE.test(id);
// Integrity failures: the stored report or its signature no longer matches what was signed.
const BROKEN_REASONS = new Set(['malformed_bundle', 'missing_signature', 'report_hash_mismatch', 'signature_not_bound_to_report', 'signature_mismatch']);
// TRUST-LAYER P1: key set rule-engine results that mean the signature or its key fails (not "could not check").
const KEYSET_BROKEN_CODES = new Set(['SIGNATURE_INVALID', 'UNKNOWN_KEY', 'KEY_PURPOSE', 'EMBEDDED_KEY_MISMATCH', 'KEY_REVOKED', 'KEY_OUTSIDE_WINDOW', 'KEY_ID_MISMATCH', 'UNSUPPORTED_ALG', 'ARTIFACT_INVALID']);
const unknown = (code, message, extra = {}) => ({ verdict: 'UNKNOWN', ...failure(code, message, extra), reason: code });

/**
 * @param {string} orgId  from the caller's context, never from input
 * @param {string} [id]   a WPR_ id; omitted = the org's newest report
 */
function verifyStoredTrusted(orgId, id) {
  if (!orgId) return unknown('org_required', 'No organisation on this request, so no report was checked.');
  if (id !== undefined && id !== null && !isReportId(id)) return unknown('invalid_report_id', 'A report id looks like WPR_ followed by capital letters, digits and underscores; nothing was checked.');
  let bundle;
  let reportId = id;
  try {
    if (!reportId) {
      const newest = listReports(orgId, { limit: 1 })[0];
      if (!newest) return unknown('no_reports', 'This organisation has no stored Wazuh posture reports, so there is nothing to verify.');
      reportId = newest.report_id;
    }
    bundle = getReport(orgId, reportId);
  } catch (err) {
    return unknown('store_unavailable', `The posture report store could not be read (${String(err && err.message).slice(0, 120)}), so the report was NOT checked.`, { report_id: reportId || null });
  }
  if (!bundle) return unknown('report_not_found', `No posture report ${reportId} exists in this organisation.`, { report_id: reportId });

  const sig = bundle.signature && typeof bundle.signature === 'object' ? bundle.signature : {};
  const base = { report_id: reportId, report_sha256: bundle.report_sha256 || null, created_at: bundle.created_at || null, signed_key_id: sig.key_id || null };
  // TRUST-LAYER P1: with a key set configured, the signer is resolved by key_id in the set (this instance's
  // governed key set, still never a key inside the bundle or a caller's key). A rule-engine failure on the
  // signature or key (revoked, unknown, outside its window, embedded key mismatch) is BROKEN; a key set that
  // could not be verified is UNKNOWN.
  const trust = keysetSource.loadTrustContext();
  if (trust.configured) {
    base.keyset = 'configured';
    if (sig.signature && sig.message && (sig.warning || sig.sig_type !== 'ed25519')) {
      return unknown('not_signed_with_trusted_key', 'This report was signed with a temporary key, not a key in this instance\'s key set, so who signed it cannot be proven.', base);
    }
    const v = verifyBundle(bundle, { trust });
    const checks = { hash_ok: v.hash_ok, binding_ok: v.binding_ok, signature_ok: v.signature_ok, key_source: v.key_source, trust_result: v.trust_result || null };
    if (v.valid && v.key_source === 'keyset' && v.trust_anchored) {
      return { success: true, verdict: 'VERIFIED', reason: 'verified', ...base, key_id: v.trust_key_id || sig.key_id || null, trust_anchored: true, trust_warnings: v.trust_warnings || [], checks };
    }
    if (BROKEN_REASONS.has(v.reason) || KEYSET_BROKEN_CODES.has(v.reason)) return { success: true, verdict: 'BROKEN', reason: v.reason, ...base, trust_anchored: false, checks };
    return unknown(v.reason || 'unverifiable', `The report could not be checked (${v.reason || 'unknown reason'}).`, { ...base, checks });
  }
  base.keyset = 'not configured';
  const trusted = (() => { try { return _getKeypair() || null; } catch { return null; } })();
  if (!trusted || !trusted.publicKey) return unknown('no_trusted_key', 'This instance has no persistent WARD signing key to check against, so who signed the report cannot be proven.', base);
  base.key_id = trusted.keyId || null;
  // Signed with a throwaway key when there was no WARD key: integrity could be checked, the signer never can.
  if (sig.signature && sig.message && (sig.warning || sig.sig_type !== 'ed25519')) {
    return unknown('not_signed_with_trusted_key', 'This report was signed with a temporary key, not the WARD key, so who signed it cannot be proven.', base);
  }

  const v = verifyBundle(bundle, { pinnedPublicKey: trusted.publicKey });
  const checks = { hash_ok: v.hash_ok, binding_ok: v.binding_ok, signature_ok: v.signature_ok, key_source: v.key_source };
  if (v.valid && v.key_source === 'pinned' && v.trust_anchored) {
    return { success: true, verdict: 'VERIFIED', reason: 'verified', ...base, trust_anchored: true, checks };
  }
  if (BROKEN_REASONS.has(v.reason)) return { success: true, verdict: 'BROKEN', reason: v.reason, ...base, trust_anchored: false, checks };
  return unknown(v.reason || 'unverifiable', `The report could not be checked (${v.reason || 'unknown reason'}).`, { ...base, checks });
}

// ---------------------------------------------------------------------------
// Routes (mounted by server.js under /api/v1/wazuh/reports behind requireServiceOrUserAuth + requireWazuhOrg)
// ---------------------------------------------------------------------------

const GEN_STATUS = { org_required: 403, invalid_input: 400, wazuh_agent_not_found: 404, wazuh_not_configured: 404, wazuh_lease_blocked: 403, wazuh_unreachable: 502, store_unavailable: 503 };

function createWazuhReportsRouter(deps = {}) {
  const express = require('express');
  const router = express.Router();
  const orgOf = (req) => (req.user && (req.user.org_id || req.user.orgId)) || null;
  const guarded = (fn) => (req, res) => {
    try { return fn(req, res); } catch (err) {
      console.error('[wazuh] posture report read failed:', err && err.message);
      return res.status(503).json({ error: 'posture report store unavailable', error_code: 'store_unavailable' });
    }
  };

  router.post('/', async (req, res) => {
    const orgId = orgOf(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const ctx = {
      userId: req.user && req.user.id ? String(req.user.id) : undefined,
      requestedBy: req.user && req.user.id ? `human.${req.user.id}` : undefined,
      actorAddress: req.user && req.user.id ? `human.${req.user.id}` : undefined,
    };
    try {
      const out = await (deps.generate || generateReport)(orgId, { agent: typeof body.agent === 'string' ? body.agent : undefined }, ctx, deps.readDeps || {});
      if (!out.success) return res.status(GEN_STATUS[out.error_code] || 502).json({ error: out.error, error_code: out.error_code });
      return res.status(201).json({ report_id: out.report_id, report_sha256: out.report_sha256, trust_anchored: out.trust_anchored, report: out.report, signature: out.signature, created_at: out.created_at });
    } catch (err) {
      console.error('[wazuh] posture report generate failed:', err && err.message);
      return res.status(503).json({ error: 'posture report unavailable', error_code: 'store_unavailable' });
    }
  });

  router.get('/', guarded((req, res) => res.json({ reports: listReports(orgOf(req), { limit: req.query.limit }) })));

  router.get('/:id', guarded((req, res) => {
    const b = getReport(orgOf(req), req.params.id);
    if (!b) return res.status(404).json({ error: 'report not found', error_code: 'not_found' });
    return res.json(b);
  }));

  router.get('/:id/verify', guarded((req, res) => {
    const v = verifyStored(orgOf(req), req.params.id);
    if (!v) return res.status(404).json({ error: 'report not found', error_code: 'not_found' });
    return res.json(v);
  }));

  return router;
}

module.exports = {
  KIND, INTENT, setDb, setAuditFn, setSigner, setClock, initWazuhPostureStore,
  generateReport, getReport, listReports, verifyStored, verifyStoredTrusted, isReportId, verifyBundle, signingMessage, createWazuhReportsRouter,
};
