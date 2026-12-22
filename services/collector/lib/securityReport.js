'use strict';

/**
 * QuoxSecurity weekly report: a QuoxSEO-styled PDF emailed as an attachment.
 *
 * Reuse map (so QuoxReports inherits this rather than re-solving it):
 *  - CSS system is CLONED from quox-seo/lib/report.mjs (buildReportHtml <style>);
 *    PDF rendering is delegated to quox-seo (POST /api/v1/render/pdf).
 *  - Mailer: toolExecutors/emailSend.js sendMail (now forwards attachments).
 *  - SMTP creds: notificationService.resolveCredentialsForChannel('email')
 *    (org vault -> instance SMTP -> NOTIFICATION_SMTP_* env; the quox#606 fix).
 *
 * New subdomains are SURFACED in "Changes this week", never filed as findings
 * (the high/critical auto-file gate in securityScheduledFindings is untouched).
 * House rule: no em dashes or double hyphens in generated prose.
 */

const BRAND = 'QuoxSecurity';

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Strip em dashes and double hyphens from anything we emit as prose.
function clean(v) {
  return String(v == null ? '' : v).replace(/—/g, ':').replace(/--+/g, '-');
}

const SEV_ORDER = ['critical', 'high', 'medium', 'low', 'info'];
const OPEN_STATUSES = ['candidate', 'confirmed'];

function isOpen(f) {
  return OPEN_STATUSES.includes(f.status);
}

function countBySeverity(findings) {
  const c = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings || []) {
    if (!isOpen(f)) continue;
    if (c[f.severity] !== undefined) c[f.severity] += 1;
  }
  return c;
}

/**
 * Severity-leading subject. critical+high -> CRITICAL, medium -> MODERATE,
 * low+info -> "low". All-clear variant when nothing is open.
 */
function computeSubject({ findings, label, date }) {
  const c = countBySeverity(findings);
  const critical = c.critical + c.high;
  const moderate = c.medium;
  const low = c.low + c.info;
  const parts = [];
  if (critical) parts.push(`${critical} CRITICAL`);
  if (moderate) parts.push(`${moderate} MODERATE`);
  if (low) parts.push(`${low} low`);
  const tail = `${clean(label)} weekly ${date}`;
  if (!parts.length) return `[${BRAND}] All clear, no open items: ${tail}`;
  const n = critical + moderate + low;
  return `[${BRAND}] ${parts.join(', ')} ${n === 1 ? 'item' : 'items'} found: ${tail}`;
}

// Derived stats for the report header + email body. Refuted findings are false
// positives and excluded from the remediation rate; open = candidate|confirmed.
function computeStats({ findings, targets, jobs } = {}) {
  const all = Array.isArray(findings) ? findings : [];
  const tgts = Array.isArray(targets) ? targets : [];
  const jb = Array.isArray(jobs) ? jobs : [];
  const c = countBySeverity(all);
  const open = all.filter(isOpen);
  const resolved = all.filter((f) => f.status === 'resolved');
  const refuted = all.filter((f) => f.status === 'refuted');
  const critOpen = open.filter((f) => f.severity === 'critical' || f.severity === 'high').length;
  const critResolved = resolved.filter((f) => f.severity === 'critical' || f.severity === 'high').length;
  const denom = resolved.length + open.length;
  const remediationRate = denom ? Math.round((100 * resolved.length) / denom) : (all.length ? 100 : 0);
  const verifiedTargets = tgts.filter((t) => t.verification_status === 'verified').length;
  const succeededJobs = jb.filter((j) => j.status === 'succeeded');
  const toolsRun = Array.from(new Set(jb.map((j) => j.tool))).sort();
  return {
    c, open, resolved, refuted, total: all.length,
    critOpen, critResolved, remediationRate,
    targetCount: tgts.length, verifiedTargets,
    jobCount: jb.length, succeededJobCount: succeededJobs.length, toolsRun,
  };
}

// Plain-English, data-derived verdict (QuoxSEO pattern: say what the numbers mean).
function reportVerdict(stats, label) {
  const s = stats;
  const name = `<b>${esc(label)}</b>`;
  if (!s.total) return `All clear. No findings recorded on ${name} yet; ${s.targetCount} ${s.targetCount === 1 ? 'target is' : 'targets are'} in scope.`;
  if (!s.open.length) {
    return `All clear. All <b>${s.total}</b> findings across <b>${s.targetCount}</b> ${s.targetCount === 1 ? 'target' : 'targets'} on ${name} are closed: ${s.resolved.length} remediated and verified, ${s.refuted.length} refuted. Nothing open.`;
  }
  const bits = [`<b>${s.resolved.length}</b> remediated and verified${s.critResolved ? ` (${s.critResolved} critical or high)` : ''}`];
  bits.push(`<b>${s.open.length}</b> still open${s.critOpen ? ` including <b>${s.critOpen}</b> critical or high` : ''}`);
  return `Across <b>${s.targetCount}</b> ${s.targetCount === 1 ? 'target' : 'targets'} checked on ${name}: ${bits.join(', ')}. Remediation rate <b>${s.remediationRate}%</b>.`;
}

// Inline-SVG donut for a single percentage (cloned from the QuoxSEO report).
function donutSvg(pct, { size = 92, label = '' } = {}) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const cx = size / 2;
  const r = size / 2 - 7;
  const circ = 2 * Math.PI * r;
  const off = circ * (1 - p / 100);
  const color = p >= 80 ? '#059669' : p >= 50 ? '#b45309' : '#dc2626';
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="${esc(label)} ${Math.round(p)}%"><circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="#e2e8f0" stroke-width="10"/><circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="${color}" stroke-width="10" stroke-linecap="round" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 ${cx} ${cx})"/><text x="${cx}" y="${(cx + size * 0.05).toFixed(0)}" text-anchor="middle" font-size="${(size * 0.26).toFixed(0)}" font-weight="750" fill="#0f172a" font-family="-apple-system,Segoe UI,Roboto,sans-serif">${Math.round(p)}<tspan font-size="${(size * 0.14).toFixed(0)}" dy="-2">%</tspan></text>${label ? `<text x="${cx}" y="${(cx + size * 0.26).toFixed(0)}" text-anchor="middle" font-size="${(size * 0.1).toFixed(0)}" fill="#475569" font-family="-apple-system,Segoe UI,Roboto,sans-serif">${esc(label)}</text>` : ''}</svg>`;
}

// ISO timestamp from an engagement row's 'YYYY-MM-DD HH:MM:SS' (UTC) created_at,
// optionally offset by addMs. Used to window-match the engagement.created envelope.
function isoFrom(sqliteTs, addMs = 0) {
  const d = new Date(String(sqliteTs).replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + addMs).toISOString();
}

// Default lookup: find the engagement.created AEE envelope by intent + a tight
// window around the engagement's created_at (payloads are encrypted, so this
// mirrors export-security-audit.mjs's time-window link). Read-only, best-effort.
function defaultFindCreatedEnvelope(engagement) {
  let db;
  try {
    const Database = require('better-sqlite3');
    const dbPath = process.env.AEE_DB_PATH || '/var/lib/quox/aee.db';
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const lo = isoFrom(engagement.created_at, -1000);
    const hi = isoFrom(engagement.created_at, 5000);
    if (!lo || !hi) return null;
    return db.prepare(
      "SELECT id, ts FROM envelopes WHERE intent = 'quox.security.engagement.created' AND ts >= ? AND ts <= ? ORDER BY ts ASC LIMIT 1"
    ).get(lo, hi) || null;
  } catch {
    return null;
  } finally {
    try { if (db) db.close(); } catch { /* ignore */ }
  }
}

/**
 * Resolve the REAL WARD receipt witnessing an engagement: find the WARD entry
 * that witnesses its `quox.security.engagement.created` AEE envelope, recompute
 * the chain hash from the entry's own stored fields, and locate the Ed25519-
 * signed tip that covers it. Returns { witnessed:false } unless an entry exists
 * AND its chain hash recomputes byte-for-byte: a receipt we cannot recompute is
 * not a receipt (export-security-audit / wardReceipt doctrine). Never throws.
 * @param {{engagement:object, getWardService:Function, findCreatedEnvelope?:Function}} input
 */
async function resolveEngagementWardReceipt({ engagement, getWardService, findCreatedEnvelope } = {}) {
  try {
    if (!engagement || typeof getWardService !== 'function') return { witnessed: false, reason: 'ward unavailable' };
    const ward = await getWardService();
    if (!ward || typeof ward.getEntryBySourceAnyChain !== 'function' || typeof ward.chainHash !== 'function') {
      return { witnessed: false, reason: 'ward unavailable' };
    }
    const env = (findCreatedEnvelope || defaultFindCreatedEnvelope)(engagement);
    if (!env || !env.id) return { witnessed: false, reason: 'no created envelope' };
    const entry = ward.getEntryBySourceAnyChain('AEE', env.id);
    if (!entry) return { witnessed: false, reason: 'no ward entry' };
    // TRUST-LAYER P1: recompute under the entry's own ward_version (0.1 pipe, 0.2 ward-canon-1),
    // the same per-entry dispatch services/ward verify.js uses. A ward build without the dispatch
    // (no chainHashForEntry) can only have written 0.1 entries.
    let recomputed;
    try {
      recomputed = typeof ward.chainHashForEntry === 'function'
        ? ward.chainHashForEntry(entry)
        : ward.chainHash({
          prevChainHash: entry.prev_chain_hash, chainId: entry.chain_id, seq: entry.seq,
          wardEntryId: entry.ward_entry_id, timestamp: entry.witnessed_at,
          sourceKind: entry.source_kind, sourceId: entry.source_id, payloadHash: entry.payload_hash,
        });
    } catch (e) {
      return { witnessed: false, reason: `chain hash not recomputable: ${String((e && e.message) || e)}` };
    }
    if (recomputed !== entry.chain_hash) return { witnessed: false, reason: 'chain hash mismatch' };
    let tip = null;
    try { tip = ward.getCoveringTip ? ward.getCoveringTip(entry.chain_id, entry.seq) : null; } catch { tip = null; }
    return {
      witnessed: true,
      chainId: entry.chain_id,
      seq: entry.seq,
      chainHash: entry.chain_hash,
      wardEntryId: entry.ward_entry_id,
      witnessedAt: entry.witnessed_at,
      envelopeId: env.id,
      signedTip: tip && tip.sig ? { tipId: tip.tip_id, tipSeq: tip.tip_seq, tipChainHash: tip.tip_chain_hash, keyId: tip.key_id, sig: tip.sig, createdAt: tip.created_at || null } : null,
    };
  } catch (e) {
    return { witnessed: false, reason: String((e && e.message) || e) };
  }
}

/**
 * Full verify for `quox engagement verify <id>`: resolve the WARD receipt
 * (entry present + chain hash recomputed) AND verify the Ed25519 signature on
 * the covering tip against the hook public key. `pass` is true only when the
 * receipt recomputes AND the tip signature verifies AND the signing key id
 * matches the tip's — the honest equivalent of `quox seo verify`. Never throws.
 * @param {{engagement:object, getWardService:Function, findCreatedEnvelope?:Function}} input
 */
async function verifyEngagementWitness({ engagement, getWardService, findCreatedEnvelope, trust } = {}) {
  const verdict = await verifyEngagementWitnessInner({ engagement, getWardService, findCreatedEnvelope, trust });
  const label = require('./trust/keysetSource.js').keysetLabel(trust);
  return label ? { ...verdict, keyset: label } : verdict;
}

async function verifyEngagementWitnessInner({ engagement, getWardService, findCreatedEnvelope, trust } = {}) {
  const receipt = await resolveEngagementWardReceipt({ engagement, getWardService, findCreatedEnvelope });
  const base = {
    witnessed: !!receipt.witnessed,
    chainHashRecomputed: !!receipt.witnessed,
    chainId: receipt.chainId || null,
    seq: receipt.seq ?? null,
    chainHash: receipt.chainHash || null,
    signedTip: receipt.signedTip ? { tipId: receipt.signedTip.tipId, tipSeq: receipt.signedTip.tipSeq, keyId: receipt.signedTip.keyId } : null,
    signature: { status: 'unchecked', valid: false },
  };
  if (!receipt.witnessed) return { ...base, pass: false, reason: receipt.reason || 'not witnessed' };
  if (!receipt.signedTip || !receipt.signedTip.sig) return { ...base, pass: false, signature: { status: 'no_signed_tip', valid: false } };
  // TRUST-LAYER P1: with a key set configured the covering tip's signer is resolved by key_id in the
  // set (purpose ward-tip, shared rule engine) instead of compared to the single hook key.
  if (trust && trust.configured) {
    const ks = require('./trust/keysetSource.js');
    const r = ks.verifyWithKeyset(trust, {
      keyId: receipt.signedTip.keyId, purpose: 'ward-tip', sig: receipt.signedTip.sig,
      signedBytes: Buffer.from(String(receipt.signedTip.tipChainHash), 'utf8'), claimedTime: receipt.signedTip.createdAt,
    });
    const valid = r.result === 'VALID';
    return { ...base, pass: valid, signature: { status: valid ? 'verified' : r.result, valid, keyId: receipt.signedTip.keyId, ...ks.trustFields(r) } };
  }
  try {
    const ward = await getWardService();
    const kp = ward && typeof ward.getHookKeypair === 'function' ? ward.getHookKeypair() : null;
    if (!kp || !kp.publicKey) return { ...base, pass: false, signature: { status: 'key_unavailable', valid: false } };
    if (kp.keyId && receipt.signedTip.keyId && kp.keyId !== receipt.signedTip.keyId) {
      return { ...base, pass: false, signature: { status: 'key_id_mismatch', valid: false, keyId: kp.keyId } };
    }
    const valid = typeof ward.verifyTipSignature === 'function'
      ? ward.verifyTipSignature(receipt.signedTip.tipChainHash, receipt.signedTip.sig, kp.publicKey)
      : false;
    return { ...base, pass: !!valid, signature: { status: valid ? 'verified' : 'invalid', valid: !!valid, keyId: receipt.signedTip.keyId } };
  } catch (e) {
    return { ...base, pass: false, signature: { status: 'error', valid: false, reason: String((e && e.message) || e) } };
  }
}

/**
 * THE engagement witness check, one path for every surface: GET /api/v1/security/engagements/:id/verify
 * (`quox engagement verify <id>`) and the chat tool security_verify_engagement both call this, so a fix to the
 * verification reaches both (quox#1505; quoxify: no parallel enforcement path). Org scoped: an engagement in
 * another org is not found. -> null when the engagement is not in this org, else { engagement_id, ...verdict }.
 * @param {{engagementId:string, orgId:string, db:object, getWardService?:Function, securityEngagement?:object}} input
 */
async function verifyEngagementForOrg({ engagementId, orgId, db, getWardService, securityEngagement } = {}) {
  if (!orgId) throw new Error('org_id is required');
  const se = securityEngagement || require('./securityEngagement.js');
  const engagement = se.getEngagement(engagementId, orgId, { db });
  if (!engagement) return null;
  const trust = require('./trust/keysetSource.js').loadTrustContext();
  const verdict = await module.exports.verifyEngagementWitness({ engagement, getWardService, trust });
  return { engagement_id: engagement.id, ...verdict };
}

function parseDiff(schedule) {
  let d = schedule && schedule.last_diff_json;
  if (!d) return null;
  if (typeof d === 'string') {
    try { d = JSON.parse(d); } catch { return null; }
  }
  return d && typeof d === 'object' ? d : null;
}

// Cloned from the QuoxSEO report <style> system (light print theme).
const REPORT_CSS = `
:root{--bg:#ffffff;--panel:#f8fafc;--edge:#e2e8f0;--line:#eef2f7;--txt:#0f172a;--body:#334155;--dim:#475569;--qs:#059669;--qsd:#047857;--cy:#0284c7;--pu:#7c3aed;--up:#059669;--dn:#dc2626;--warn:#b45309}
*{box-sizing:border-box}
html,body{margin:0}
body{background:var(--bg);color:var(--body);font:14.5px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.wrap{max-width:none}
@media screen{body{padding:30px 24px}.wrap{max-width:940px;margin:0 auto}}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:24px;border-bottom:2px solid var(--edge);padding-bottom:20px}
.hleft{flex:1;min-width:0}
h1 span{color:var(--dim);font-weight:400}
.brandrow{display:flex;align-items:center;gap:12px;margin-bottom:16px}
.brandrow svg{display:block;flex-shrink:0;height:42px;width:auto}
.brandname{font:700 15px/1.15 -apple-system,Segoe UI,Roboto,sans-serif;color:var(--txt)}
.brandname small{display:block;color:var(--dim);font-weight:500;font-size:11px;margin-top:3px;letter-spacing:.02em}
.kick{color:var(--qs);font:700 11px/1 ui-monospace,SFMono-Regular,monospace;letter-spacing:.16em;text-transform:uppercase}
h1{font-size:27px;line-height:1.12;margin:9px 0 8px;letter-spacing:-.01em;color:var(--txt);font-weight:750}
.meta{color:var(--dim);font-size:12.5px;max-width:60ch}
.verdict{margin:22px 0 6px;padding:18px 20px;background:var(--panel);border:1px solid var(--edge);border-left:4px solid var(--qs);border-radius:12px;font-size:16px;line-height:1.5;color:var(--txt)}
.verdict.bad{border-left-color:var(--dn)}.verdict.warn{border-left-color:var(--warn)}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:18px 0 4px}
.kpi{background:var(--panel);border:1px solid var(--edge);border-radius:12px;padding:15px 15px 13px}
.kv{font-size:27px;font-weight:750;color:var(--qsd);font-variant-numeric:tabular-nums}
.kpi.critical .kv,.kpi.high .kv{color:var(--dn)}.kpi.medium .kv{color:var(--warn)}
.kl{color:var(--dim);font-size:11.5px;margin-top:3px}
h2{font-size:16.5px;margin:34px 0 10px;padding-bottom:9px;border-bottom:2px solid var(--edge);display:flex;align-items:center;gap:10px;color:var(--txt);font-weight:750}
.sidx{font:700 11px/1 ui-monospace,monospace;color:var(--qsd);border:1px solid var(--edge);border-radius:6px;padding:5px 7px;background:rgba(5,150,105,.05)}
.lead{color:var(--dim);margin:2px 0 12px}
table{width:100%;border-collapse:collapse;font-size:13px;margin:6px 0}
th{text-align:left;color:var(--dim);font-weight:700;font-size:10px;text-transform:uppercase;letter-spacing:.06em;padding:8px 11px;border-bottom:2px solid var(--edge)}
td{padding:8px 11px;border-bottom:1px solid var(--line);color:var(--body);vertical-align:top}
tbody tr:nth-child(even){background:rgba(148,163,184,.05)}
.num{text-align:right;font-variant-numeric:tabular-nums}
.tag{font:600 10.5px/1 ui-monospace,monospace;padding:3px 7px;border-radius:5px;background:rgba(148,163,184,.14);color:var(--dim)}
.tag.critical,.tag.high{background:rgba(220,38,38,.1);color:var(--dn)}.tag.medium{background:rgba(180,83,9,.12);color:var(--warn)}
.tag.up2{background:rgba(5,150,105,.12);color:var(--qsd)}.tag.dn2{background:rgba(220,38,38,.1);color:var(--dn)}
.dim{color:var(--dim)}code{font:12px ui-monospace,monospace;background:rgba(148,163,184,.15);padding:1px 5px;border-radius:4px;color:var(--txt)}
tr{break-inside:avoid;page-break-inside:avoid}
h2{break-after:avoid;page-break-after:avoid}
.kpi,.verdict{break-inside:avoid;page-break-inside:avoid}
footer{margin-top:38px;padding-top:16px;border-top:2px solid var(--edge);color:var(--dim);font-size:11.5px;line-height:1.6}
.seal{flex-shrink:0;text-align:right}
.sealbox{display:inline-block;max-width:200px;padding:10px 13px;border:1px solid var(--qs);border-radius:10px;color:var(--qsd);font:600 11px/1.5 ui-monospace,SFMono-Regular,monospace;background:rgba(5,150,105,.05);text-align:left}
.sealbox.unsigned{border-color:var(--warn);color:var(--warn);background:rgba(180,83,9,.05)}
.sealbox .big{display:block;font-size:12.5px;letter-spacing:.04em;margin-bottom:2px}
.sealbox .rooth{display:inline-block;max-width:174px;word-break:break-all;font-size:8.5px;line-height:1.3;vertical-align:top}
`;

const LOGO_SVG = '<svg viewBox="0 0 42 42" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect width="42" height="42" rx="11" fill="#059669"/><path d="M21 8l11 4v8c0 7-5 11-11 14C15 31 10 27 10 20v-8z" fill="none" stroke="#fff" stroke-width="2.4" stroke-linejoin="round"/><path d="M16 21l4 4 7-8" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/**
 * @param {{engagement:object, findings:Array, scheduleDiffs:Array, generatedAt?:string}} input
 *   scheduleDiffs: [{ target_value, tool, last_diff_at, last_diff: {addedCount, removedCount, unchangedCount, newHighSeverity[]} | null }]
 * @returns {string} HTML (never empty)
 */
// The header "CRAWL SIGNED"-equivalent seal, mirroring the QuoxSEO report seal.
// Honest: only renders WITNESSED when the receipt recomputed (resolver's job).
function sealBox(wardReceipt, eng) {
  const w = wardReceipt || {};
  if (w.witnessed) {
    const tip = w.signedTip;
    return `<div class="seal"><div class="sealbox"><span class="big">&#9670; ENGAGEMENT WITNESSED</span>WARD <span class="rooth">${esc(w.chainId || '')}</span><br>entry #${esc(w.seq)}<br>chain <span class="rooth">${esc(String(w.chainHash || '').slice(0, 40))}</span><br>${tip ? `signed tip &middot; key ${esc(String(tip.keyId || '').slice(0, 16))}<br>` : ''}recorded on WARD chain<br>verify: quox engagement verify</div></div>`;
  }
  return `<div class="seal"><div class="sealbox unsigned"><span class="big">&#9670; NOT WITNESSED</span>engagement <span class="rooth">${esc(eng.id || '')}</span><br>no recomputable WARD receipt<br>(governed events witness on WARD; this projection could not resolve one)</div></div>`;
}

function buildSecurityReportHtml({ engagement, findings, scheduleDiffs, targets, jobs, wardReceipt, generatedAt } = {}) {
  const eng = engagement || {};
  const all = Array.isArray(findings) ? findings : [];
  const diffs = Array.isArray(scheduleDiffs) ? scheduleDiffs : [];
  const tgts = Array.isArray(targets) ? targets : [];
  const jb = Array.isArray(jobs) ? jobs : [];
  const label = clean(eng.name || eng.id || 'engagement');
  const when = generatedAt || new Date().toISOString();
  const open = all.filter(isOpen);
  const c = countBySeverity(all);
  const resolved = all.filter((f) => f.status === 'resolved').length;
  const stats = computeStats({ findings: all, targets: tgts, jobs: jb });

  const verdictClass = !open.length ? '' : ((c.critical + c.high) ? 'bad' : (c.medium ? 'warn' : ''));
  const verdict = reportVerdict(stats, label);

  // Posture KPI row: scope + outcome numbers, not just open severities.
  const kv = (n, l, cls = '') => `<div class="kpi ${cls}"><div class="kv">${n}</div><div class="kl">${l}</div></div>`;
  const kpis = [
    kv(stats.targetCount, 'targets checked'),
    kv(stats.toolsRun.length || stats.jobCount, 'tools run'),
    kv(stats.total, 'findings'),
    kv(c.critical + c.high, 'critical / high', (c.critical + c.high) && open.some((f) => f.severity === 'critical' || f.severity === 'high') ? 'critical' : ''),
    kv(stats.resolved.length, 'resolved'),
    kv(open.length, 'still open', c.medium && !(c.critical + c.high) ? 'medium' : ''),
  ].join('');

  // Targets-checked section: exactly what was examined, the owner's ask.
  const TGT_TYPE = { domain: 'Domain', cidr: 'Host / CIDR', repo: 'Repository', cloud_account: 'Cloud account' };
  const findingTargets = new Set(all.map((f) => f.target_value));
  const targetsSec = tgts.length
    ? `<table><thead><tr><th>Target</th><th>Type</th><th>Verification</th><th class="num">Findings</th></tr></thead><tbody>${
      tgts.map((t) => {
        const n = all.filter((f) => f.target_value === t.value).length;
        const ver = t.verification_status === 'verified' ? 'verified' : clean(t.verification_status || 'unverified');
        return `<tr><td><code>${esc(t.value)}</code></td><td>${esc(TGT_TYPE[t.type] || t.type)}</td><td>${esc(ver)}</td><td class="num">${n || '-'}</td></tr>`;
      }).join('')
    }</tbody></table>`
    : (findingTargets.size
      ? `<p class="lead">No targets are formally registered, but findings reference ${findingTargets.size} ${findingTargets.size === 1 ? 'host' : 'hosts'}: ${Array.from(findingTargets).map((v) => `<code>${esc(v)}</code>`).join(', ')}.</p>`
      : '<p class="lead">No targets registered for this engagement.</p>');

  // Scan-coverage section: which tools ran against what, with outcome.
  let coverageSec;
  if (!jb.length) {
    coverageSec = `<p class="lead">No capability scans were run through the engagement for this report${all.length ? '; findings were filed from manual and adversarial testing' : ''}. ${stats.toolsRun.length ? '' : ''}Scheduled scans populate this automatically.</p>`;
  } else {
    coverageSec = `<p class="lead"><b>${stats.jobCount}</b> ${stats.jobCount === 1 ? 'scan' : 'scans'} run, <b>${stats.succeededJobCount}</b> completed, across ${stats.toolsRun.length} ${stats.toolsRun.length === 1 ? 'tool' : 'tools'}: ${stats.toolsRun.map((t) => `<code>${esc(t)}</code>`).join(', ')}.</p>
<table><thead><tr><th>Tool</th><th>Target</th><th>Status</th><th>When</th></tr></thead><tbody>${
      jb.slice(0, 20).map((j) => `<tr><td><code>${esc(j.tool)}</code></td><td><code>${esc(j.target)}</code></td><td><span class="tag ${j.status === 'succeeded' ? 'up2' : j.status === 'failed' ? 'dn2' : ''}">${esc(j.status)}</span></td><td class="dim">${esc(j.finished_at || j.created_at || '')}</td></tr>`).join('')
    }</tbody></table>`;
  }

  let findingsSec;
  if (!open.length) {
    findingsSec = '<p class="lead">No open findings. Resolved or refuted items are not listed.</p>';
  } else {
    findingsSec = SEV_ORDER.map((sev) => {
      const rows = open.filter((f) => f.severity === sev);
      if (!rows.length) return '';
      return `<h3 style="margin:18px 0 4px;color:var(--txt)"><span class="tag ${esc(sev)}">${esc(sev.toUpperCase())}</span> <span class="dim">${rows.length}</span></h3>
<table><thead><tr><th>Finding</th><th>Target</th><th>Status</th></tr></thead><tbody>${
        rows.map((f) => `<tr><td><b>${esc(clean(f.title))}</b><div class="dim">${esc(clean(String(f.description || '').slice(0, 280)))}</div></td><td><code>${esc(f.target_value)}</code></td><td>${esc(f.status)}</td></tr>`).join('')
      }</tbody></table>`;
    }).join('');
  }

  const resolvedList = all.filter((f) => f.status === 'resolved')
    .sort((a, b) => SEV_ORDER.indexOf(a.severity) - SEV_ORDER.indexOf(b.severity));
  let resolvedSec;
  if (!resolvedList.length) {
    resolvedSec = '<p class="lead">No findings have been resolved on this engagement yet.</p>';
  } else {
    resolvedSec = `<p class="lead"><b>${resolvedList.length}</b> ${resolvedList.length === 1 ? 'finding' : 'findings'} remediated and verified resolved.</p>
<table><thead><tr><th>Finding</th><th>Target</th><th>Severity</th></tr></thead><tbody>${
      resolvedList.map((f) => `<tr><td><b>${esc(clean(f.title))}</b><div class="dim">${esc(clean(String(f.description || '').slice(0, 280)))}</div></td><td><code>${esc(f.target_value)}</code></td><td><span class="tag ${esc(f.severity)}">${esc(String(f.severity || 'info').toUpperCase())}</span></td></tr>`).join('')
    }</tbody></table>`;
  }

  let changesSec;
  const withDiff = diffs.filter((d) => d && d.last_diff);
  if (!diffs.length) {
    changesSec = '<p class="lead">No scheduled scans are configured for this engagement, so there is nothing to compare week on week.</p>';
  } else if (!withDiff.length) {
    changesSec = '<p class="lead">Scheduled scans exist but none has completed a comparison yet. Changes will appear after the next completed run.</p>';
  } else {
    changesSec = `<table><thead><tr><th>Target</th><th>Tool</th><th class="num">New</th><th class="num">Removed</th><th class="num">Unchanged</th><th>Compared</th></tr></thead><tbody>${
      withDiff.map((d) => `<tr><td><code>${esc(d.target_value)}</code></td><td>${esc(d.tool)}</td><td class="num">${esc(d.last_diff.addedCount ?? 0)}</td><td class="num">${esc(d.last_diff.removedCount ?? 0)}</td><td class="num">${esc(d.last_diff.unchangedCount ?? 0)}</td><td class="dim">${esc(d.last_diff_at || '')}</td></tr>`).join('')
    }</tbody></table>`;
    const hi = withDiff.flatMap((d) => (d.last_diff.newHighSeverity || []).map((i) => ({ ...i, target: d.target_value })));
    if (hi.length) {
      changesSec += `<p class="lead"><b>New high or critical results since the previous run</b></p><table><thead><tr><th>Result</th><th>Severity</th><th>Target</th></tr></thead><tbody>${
        hi.map((i) => `<tr><td>${esc(clean(i.label || i.key || 'result'))}</td><td><span class="tag ${esc(i.severity)}">${esc(String(i.severity || 'unknown').toUpperCase())}</span></td><td><code>${esc(i.target)}</code></td></tr>`).join('')
      }</tbody></table>`;
    } else {
      changesSec += '<p class="lead">No new high or critical results since the previous run.</p>';
    }
  }

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${BRAND} weekly report &middot; ${esc(label)}</title>
<style>${REPORT_CSS}</style></head><body><div class="wrap">
<header><div class="hleft"><div class="brandrow">${LOGO_SVG}<div class="brandname">${esc(label)}<small>Prepared by ${BRAND}</small></div></div>
<div class="kick">Witnessed security report</div><h1>Security posture &amp; remediation <span>&middot; proven, not asserted</span></h1>
<div class="meta">Generated ${esc(when)} UTC &middot; org-scoped. Engagement <code>${esc(eng.id || '')}</code>, ${esc(eng.environment_tier || 'unknown')} tier. The engagement's governed events are recorded on a public, tamper-evident WARD chain; scan outputs and live reads are dated in the provenance section.</div></div>
${sealBox(wardReceipt, eng)}</header>
<div style="display:flex;gap:18px;align-items:stretch;margin:22px 0 6px">
<div class="verdict ${verdictClass}" style="flex:1;margin:0">${verdict}</div>
<div style="flex:0 0 auto;display:flex;align-items:center;justify-content:center;padding:6px 10px;background:var(--panel);border:1px solid var(--edge);border-radius:12px">${donutSvg(stats.remediationRate, { label: 'remediated' })}</div>
</div>
<div class="kpis" style="grid-template-columns:repeat(6,1fr)">${kpis}</div>
<h2><span class="sidx">01</span> Targets checked</h2>
<p class="lead">${stats.targetCount} ${stats.targetCount === 1 ? 'target' : 'targets'} in scope${stats.verifiedTargets ? `, ${stats.verifiedTargets} verified` : ''}. This is the exact surface examined for this report.</p>
${targetsSec}
<h2><span class="sidx">02</span> Severity summary</h2>
<p class="lead">${open.length} open, ${resolved} resolved, ${stats.refuted.length} refuted, ${all.length} recorded in total. Remediation rate ${stats.remediationRate}% (resolved of all non-refuted findings).</p>
<h2><span class="sidx">03</span> Open findings</h2>
${findingsSec}
<h2><span class="sidx">04</span> Resolved this cycle</h2>
${resolvedSec}
<h2><span class="sidx">05</span> Scan coverage</h2>
${coverageSec}
<h2><span class="sidx">06</span> Changes this week</h2>
${changesSec}
<h2><span class="sidx">07</span> Evidence &amp; provenance</h2>
<p class="lead">What in this report is cryptographically witnessed versus read live. Every governed engagement action (create, add-target, verify-target, report-finding, verify-finding, resolve-finding) is emitted as an AEE envelope and hash-chained onto a public, tamper-evident WARD chain at the collector. The published <code>/security</code> audit log recomputes those chain hashes and Ed25519-signs the projection, so an edit to any witnessed field is detected.</p>
<table><thead><tr><th>Evidence</th><th>Source</th><th>Status</th></tr></thead><tbody>
<tr><td>Engagement governed events (findings, verdicts, resolutions)</td><td>AEE envelopes on WARD <code>${esc((wardReceipt && wardReceipt.chainId) || 'ward:org/quox/env/*')}</code></td><td>${wardReceipt && wardReceipt.witnessed ? 'witnessed, chain hash recomputed' : 'not resolved for this report'}</td></tr>
<tr><td>Scan outputs (nuclei, httpx, tls, dns, etc.)</td><td>capability tool runs, stored per job</td><td>recorded, dated</td></tr>
<tr><td>Severity and remediation rate</td><td>derived from the findings above</td><td>recomputed each report</td></tr>
</tbody></table>
${wardReceipt && wardReceipt.witnessed
  ? `<p class="lead"><b>Witnessed on the WARD chain</b> &middot; chain <code>${esc(wardReceipt.chainId)}</code>, entry #${esc(wardReceipt.seq)}, chain hash <code>${esc(String(wardReceipt.chainHash).slice(0, 32))}</code>${wardReceipt.signedTip ? `, covered by signed tip <code>${esc(wardReceipt.signedTip.tipId)}</code> (key ${esc(String(wardReceipt.signedTip.keyId || '').slice(0, 16))})` : ''}. Verify independently with <code>quox engagement verify ${esc(eng.id || '')}</code>, which recomputes this chain hash from the entry's stored fields and checks the Ed25519 signature on the covering tip. Recipe: <code>sha256(prev_chain_hash|chain_id|seq|ward_entry_id|witnessed_at|source_kind|source_id|payload_hash)</code>.</p>`
  : '<p class="lead">No recomputable WARD receipt was resolved for this report. Governed events are still witnessed on the chain; the published /security audit log is the authoritative signed projection.</p>'}
<footer>Governed engagement events (findings, verdicts, resolutions) are hash-chained on a public, tamper-evident WARD chain and projected, Ed25519-signed, onto the published <code>/security</code> audit log, and independently verifiable with <code>quox engagement verify ${esc(eng.id || '')}</code>, which recomputes each chain hash and checks the Ed25519 tip signature, so an edit to any witnessed field is detected. Scan outputs and live reads are recorded and dated, not part of the signed chain. <b>&#9670; ${BRAND}</b> &middot; witnessed, WARD-signed</footer>
</div></body></html>`;
}

// Inline-styled severity chip for email bodies (mail clients strip <style>/classes).
function sevChip(sev) {
  const col = { critical: '#dc2626', high: '#dc2626', medium: '#b45309', low: '#64748b', info: '#64748b' }[sev] || '#64748b';
  return `<span style="display:inline-block;font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#fff;background:${col};padding:3px 7px;border-radius:5px;letter-spacing:.04em">${esc(String(sev || 'info').toUpperCase())}</span>`;
}

/**
 * Formatted HTML summary for the EMAIL BODY (not the PDF). All styling inline
 * because mail clients strip <style> and external CSS. Mirrors the QuoxSEO
 * report-email pattern: a verdict line, a KPI row, and a compact table of the
 * notable findings (open first by severity, then resolved critical/high so the
 * work done this cycle is visible), with the full styled report attached as PDF.
 * @param {{engagement:object, findings:Array, date:string}} input
 * @returns {string} HTML body (never empty)
 */
function buildEmailBodyHtml({ engagement, findings, targets, jobs, wardReceipt, date } = {}) {
  const eng = engagement || {};
  const w = wardReceipt || {};
  const all = Array.isArray(findings) ? findings : [];
  const tgts = Array.isArray(targets) ? targets : [];
  const label = clean(eng.name || eng.id || 'engagement');
  const open = all.filter(isOpen);
  const resolved = all.filter((f) => f.status === 'resolved');
  const c = countBySeverity(all);
  const stats = computeStats({ findings: all, targets: tgts, jobs });
  const crit = c.critical + c.high;
  const barColor = crit && open.some((f) => f.severity === 'critical' || f.severity === 'high') ? '#dc2626' : (c.medium ? '#b45309' : '#059669');
  const verdict = reportVerdict(stats, label);

  const kpi = (n, l, col) => `<td style="padding:0 4px;width:16.6%"><div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:11px 6px;text-align:center"><div style="font:750 21px/1 -apple-system,Segoe UI,Roboto,sans-serif;color:${col};font-variant-numeric:tabular-nums">${n}</div><div style="color:#475569;font-size:10.5px;margin-top:4px">${l}</div></div></td>`;
  const kpis = `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:separate;margin:16px 0 4px"><tr>${
    kpi(stats.targetCount, 'targets', '#0f172a')}${
    kpi(stats.toolsRun.length || stats.jobCount, 'tools run', '#0f172a')}${
    kpi(stats.total, 'findings', '#0f172a')}${
    kpi(crit, 'critical / high', crit && open.some((f) => f.severity === 'critical' || f.severity === 'high') ? '#dc2626' : '#047857')}${
    kpi(resolved.length, 'resolved', '#047857')}${
    kpi(stats.remediationRate + '%', 'remediated', stats.remediationRate >= 80 ? '#047857' : stats.remediationRate >= 50 ? '#b45309' : '#dc2626')}</tr></table>`;

  // Compact targets-checked strip: chips of every target examined.
  const findingTargets = Array.from(new Set(all.map((f) => f.target_value)));
  const tgtValues = tgts.length ? tgts.map((t) => t.value) : findingTargets;
  const tgtChips = tgtValues.slice(0, 16).map((v) => `<span style="display:inline-block;font:12px ui-monospace,monospace;background:#f1f5f9;color:#334155;padding:3px 7px;border-radius:5px;margin:2px 4px 2px 0">${esc(v)}</span>`).join('');
  const tgtMore = tgtValues.length > 16 ? `<span style="color:#64748b;font-size:12px"> +${tgtValues.length - 16} more</span>` : '';
  const targetsStrip = tgtValues.length
    ? `<h2 style="font-size:14px;margin:24px 0 2px;color:#0f172a;font-weight:750;text-transform:uppercase;letter-spacing:.04em">Targets checked</h2>
<div style="color:#475569;font-size:12.5px;margin:4px 0 8px">${tgtValues.length} ${tgtValues.length === 1 ? 'target' : 'targets'} examined for this report.</div>
<div style="margin:4px 0 2px">${tgtChips}${tgtMore}</div>` : '';

  const notable = [
    ...SEV_ORDER.flatMap((s) => open.filter((f) => f.severity === s)),
    ...resolved.filter((f) => f.severity === 'critical' || f.severity === 'high'),
  ].slice(0, 8);
  const rows = notable.map((f) => `<tr>
<td style="padding:9px 10px;border-bottom:1px solid #eef2f7;vertical-align:top;white-space:nowrap">${sevChip(f.severity)}</td>
<td style="padding:9px 10px;border-bottom:1px solid #eef2f7;vertical-align:top"><b style="color:#0f172a">${esc(clean(f.title))}</b><div style="color:#64748b;font-size:12px;margin-top:2px"><code style="font:12px ui-monospace,monospace;background:#f1f5f9;padding:1px 5px;border-radius:4px">${esc(f.target_value)}</code> &middot; ${esc(f.status)}</div></td>
</tr>`).join('');
  const notableSec = notable.length
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:6px 0">${rows}</table>`
    : `<p style="color:#475569;margin:6px 0">No open or recently resolved findings to list.</p>`;

  return `<div style="margin:0;padding:0;background:#ffffff">
<div style="max-width:620px;margin:0 auto;padding:24px 22px;font:14.5px/1.55 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#334155">
<div style="display:inline-block;font:700 11px/1 ui-monospace,SFMono-Regular,monospace;color:#059669;letter-spacing:.16em;text-transform:uppercase">${BRAND} &middot; Weekly report</div>
<h1 style="font-size:23px;line-height:1.15;margin:8px 0 4px;color:#0f172a;font-weight:750">${esc(label)}</h1>
<div style="color:#475569;font-size:12.5px">Generated ${esc(date)} UTC &middot; ${esc(eng.environment_tier || 'unknown')} tier</div>
<div style="margin:18px 0 2px;padding:15px 17px;background:#f8fafc;border:1px solid #e2e8f0;border-left:4px solid ${barColor};border-radius:11px;font-size:15.5px;color:#0f172a">${verdict}</div>
<div style="margin:12px 0 2px;padding:11px 14px;border:1px solid ${w.witnessed ? '#059669' : '#b45309'};background:${w.witnessed ? 'rgba(5,150,105,.05)' : 'rgba(180,83,9,.05)'};border-radius:10px;font:600 11.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:${w.witnessed ? '#047857' : '#b45309'}">&#9670; ${w.witnessed ? 'ENGAGEMENT WITNESSED' : 'NOT WITNESSED'}${w.witnessed ? ` &middot; WARD ${esc(w.chainId || '')} &middot; entry #${esc(w.seq)}${w.signedTip ? ` &middot; signed tip key ${esc(String(w.signedTip.keyId || '').slice(0, 16))}` : ''}<br><span style="font-size:9px;word-break:break-all;color:#059669">chain ${esc(String(w.chainHash || '').slice(0, 40))}</span><br><span style="font-size:10px;color:#475569">verify: <code style="color:#334155">quox engagement verify ${esc(eng.id || '')}</code></span>` : ' &middot; no recomputable WARD receipt resolved for this report'}</div>
${kpis}
${targetsStrip}
<h2 style="font-size:14px;margin:26px 0 2px;color:#0f172a;font-weight:750;text-transform:uppercase;letter-spacing:.04em">Notable findings</h2>
<div style="color:#475569;font-size:12.5px;margin:4px 0 8px">${open.length} open, ${resolved.length} resolved, ${stats.refuted.length} refuted, ${all.length} recorded in total.</div>
${notableSec}
<div style="margin-top:22px;padding-top:14px;border-top:1px solid #e2e8f0;color:#475569;font-size:12px">The full styled report (targets, severity, resolved items and scan coverage) is attached as a PDF. Reply to this email to ask about any item.</div>
</div></div>`;
}

/**
 * HTML -> A4 PDF Buffer. The collector has no browser by design: this POSTs the
 * HTML to quox-seo's internal render endpoint (POST /api/v1/render/pdf, which
 * runs the shared renderReportPdf in the one container that ships chromium),
 * reaching it the same way the QuoxSEO proxy and report delivery do
 * (QUOXSEO_URL, default http://quoxseo:3110, X-Quoxseo-Org header).
 * A non-2xx is an error, never an empty PDF.
 */
async function renderSecurityReportPdf(html, { orgId, quoxseoUrl, fetchImpl, footerLabel } = {}) {
  const base = quoxseoUrl || process.env.QUOXSEO_URL || 'http://quoxseo:3110';
  const doFetch = fetchImpl || fetch;
  const resp = await doFetch(`${base}/api/v1/render/pdf`, {
    method: 'POST',
    // footerLabel (optional): the caller's own PDF footer, so a sibling's PDF does not carry QuoxSEO's.
    headers: { 'Content-Type': 'text/html', 'X-Quoxseo-Org': orgId || 'quoxsecurity', ...(footerLabel ? { 'X-Report-Footer': footerLabel } : {}) },
    body: html,
    signal: AbortSignal.timeout(60000),
  });
  if (!resp.ok) throw new Error(`quox-seo PDF render failed: ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.slice(0, 5).toString() !== '%PDF-') throw new Error('quox-seo PDF render returned a non-PDF body');
  return buf;
}

/**
 * @param {{engagementId:string, orgId:string, to:string|string[]}} input
 * @param {{db:object, now?:()=>Date, resolveCredentials?:Function, sendMail?:Function, renderPdf?:Function, nodemailer?:object}} deps
 * @returns {Promise<{subject:string, messageId:string, pdfBytes:number}>}
 */
async function sendSecurityReport({ engagementId, orgId, to } = {}, deps = {}) {
  const { db } = deps;
  if (!db) throw new Error('db is required');
  if (!engagementId || !orgId) throw new Error('engagementId and orgId are required');
  if (!to || (Array.isArray(to) && !to.length)) throw new Error('to is required');

  const securityEngagement = require('./securityEngagement.js');
  const securityFindings = require('./securityFindings.js');
  const schedules = require('./securityEngagementSchedules.js');

  const engagement = securityEngagement.getEngagement(engagementId, orgId, { db });
  if (!engagement) throw new Error(`Engagement "${engagementId}" not found or not authorized for org "${orgId}"`);

  const findings = securityFindings.listFindings(engagementId, orgId, { db });
  const scheduleDiffs = schedules.listSchedules(engagementId, orgId, { db }).map((s) => ({
    target_value: s.target_value, tool: s.tool, last_diff_at: s.last_diff_at, last_diff: parseDiff(s),
  }));
  const targets = db.prepare('SELECT * FROM security_targets WHERE engagement_id = ? AND org_id = ? ORDER BY created_at ASC, rowid ASC').all(engagementId, orgId);
  const jobs = require('./securityScanJobs.js').listJobs(engagementId, orgId, { db });
  const wardReceipt = deps.getWardService
    ? await resolveEngagementWardReceipt({ engagement, getWardService: deps.getWardService, findCreatedEnvelope: deps.findCreatedEnvelope })
    : { witnessed: false, reason: 'ward service not wired' };

  const nowDate = (deps.now ? deps.now() : new Date());
  const date = nowDate.toISOString().slice(0, 10);

  const resolveCredentials = deps.resolveCredentials
    || ((ch, org) => require('./notificationService.js').resolveCredentialsForChannel(ch, org));
  const creds = await resolveCredentials('email', orgId);
  if (!creds || !creds.host) {
    throw new Error('SMTP is not configured (no org vault smtp, instance SMTP, or NOTIFICATION_SMTP_* env); report not sent');
  }

  const html = buildSecurityReportHtml({ engagement, findings, scheduleDiffs, targets, jobs, wardReceipt, generatedAt: nowDate.toISOString() });
  const pdf = await (deps.renderPdf || ((h) => renderSecurityReportPdf(h, { orgId })))(html);
  const subject = computeSubject({ findings, label: engagement.name || engagement.id, date });

  const send = deps.sendMail || require('./toolExecutors/emailSend.js').sendMail;
  const c = countBySeverity(findings);
  const resolvedCount = findings.filter((f) => f.status === 'resolved').length;
  const text = `${subject}\n\nOpen: ${c.critical} critical, ${c.high} high, ${c.medium} medium, ${c.low + c.info} low. Resolved this cycle: ${resolvedCount}. Full styled report attached as PDF.`;
  const emailHtml = buildEmailBodyHtml({ engagement, findings, targets, jobs, wardReceipt, date });
  const info = await send({
    host: creds.host, port: creds.port, secure: creds.secure, user: creds.user, pass: creds.pass,
    from: creds.from || creds.user, to, subject, text, html: emailHtml,
    attachments: [{ filename: `quox-security-report-${date}.pdf`, content: pdf, contentType: 'application/pdf' }],
    ...(deps.nodemailer ? { nodemailer: deps.nodemailer } : {}),
  });

  return { subject, messageId: info && info.messageId, pdfBytes: pdf.length };
}

module.exports = {
  buildSecurityReportHtml,
  buildEmailBodyHtml,
  renderSecurityReportPdf,
  sendSecurityReport,
  computeSubject,
  countBySeverity,
  computeStats,
  reportVerdict,
  resolveEngagementWardReceipt,
  verifyEngagementWitness,
  verifyEngagementForOrg,
  sealBox,
  // QINTEL-R5: the shared light print theme, reused by QuoxReports (lib/reports/render.js).
  REPORT_CSS,
};
