/**
 * QUOXON 2026-11-06: server-side compliance report generation for compliance_generate_report.
 *
 * The tool used to POST {format, period_days, ...} to /compliance/reports, which only STORES the
 * {period, summary, report_data} it is given, so every chat-generated report was an empty row
 * (summary null, period null, no sections). This builds the real report the dashboard exporter
 * builds, from the same shared core (src/services/compliance/reportCore.js), reading ONLY the
 * caller org's AEE envelopes for the period, then stores it with its period, score and sections.
 *
 * Honest limits, stated in the report itself: VOLT bundle verification is not run here (the
 * browser exporter verifies VOLT bundles client-side), so VOLT-backed controls read as not measured.
 */

const path = require('path');
const { pathToFileURL } = require('url');

let corePromise = null;
// Repo:      services/collector/lib/ -> ../../../src/services/compliance/reportCore.js
// Container: /app/lib/               -> ../src/services/compliance/reportCore.js (Dockerfile COPY)
function loadReportCore() {
  if (!corePromise) {
    const url = (rel) => pathToFileURL(path.join(__dirname, rel)).href;
    corePromise = import(url('../../../src/services/compliance/reportCore.js'))
      .catch(() => import(url('../src/services/compliance/reportCore.js')))
      .catch((err) => { corePromise = null; throw err; });
  }
  return corePromise;
}

const FRAMEWORK_FORMATS = ['soc2', 'hipaa', 'gdpr', 'iso27001', 'euAiAct', 'iso42001', 'nistAiRmf', 'json'];
const MAX_ENVELOPES = 10000;
const MAX_PERIOD_DAYS = 366;

function clampDays(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 30;
  return Math.min(Math.round(n), MAX_PERIOD_DAYS);
}

// Every control across the report's sections, flattened to what a reader needs.
function flattenControls(report) {
  const out = [];
  const sections = report && typeof report.sections === 'object' && report.sections ? report.sections : {};
  for (const [sectionKey, section] of Object.entries(sections)) {
    for (const c of (section && Array.isArray(section.controls) ? section.controls : [])) {
      out.push({ section: sectionKey, id: c.id || null, name: c.name || null, status: c.status || null });
    }
  }
  return out;
}

/**
 * @param {object} input  tool input {format, period_days, include_evidence, sample_size}
 * @param {string} orgId  caller org (required)
 * @param {object} io     { collectorGet(path, orgId), collectorPost(path, body, orgId) }
 */
async function generateComplianceReportServer(input, orgId, io) {
  const format = input && input.format;
  if (!FRAMEWORK_FORMATS.includes(format)) {
    return { success: false, error: `unknown format ${JSON.stringify(format)}; one of ${FRAMEWORK_FORMATS.join(', ')}` };
  }
  if (!orgId) {
    return { success: false, error: 'org context required: a compliance report is built from one org\'s own evidence, and none was resolved for this caller' };
  }
  const days = clampDays(input.period_days);
  const sampleSize = Math.min(Math.max(Number(input.sample_size) || 50, 1), 200);
  const includeEvidence = input.include_evidence !== false;

  const end = new Date();
  const start = new Date(end.getTime() - days * 86400000);
  const period = { start: start.toISOString(), end: end.toISOString(), days };

  // The caller org's own envelopes for the period. A failed read fails the report: an empty
  // report built from a read that did not happen would claim "no activity" falsely.
  const params = new URLSearchParams({ after: period.start, before: period.end, limit: String(MAX_ENVELOPES) });
  const aee = await io.collectorGet(`/aee/query?${params}`, orgId);
  const raw = Array.isArray(aee && aee.envelopes) ? aee.envelopes : [];
  // Defence in depth: the route is already org-scoped; drop any row that says it belongs elsewhere.
  const own = raw.filter((e) => !e || e.org_id == null || e.org_id === orgId);

  const core = await loadReportCore();
  const corrs = [...new Set(own.filter((e) => e && core.isComplianceRelevant(e)).map((e) => e.corr).filter(Boolean))];
  const conversations = corrs.map((id) => ({ id }));
  const traceData = core.buildTraceData(own, { conversations, stats: {}, voltEvidence: null, sampleSize });
  traceData.stats = { totalEnvelopes: traceData.envelopes.length, totalConversations: conversations.length };

  const baseReport = {
    format,
    version: '2025.1',
    generatedAt: end.toISOString(),
    generatedBy: 'AOCL Compliance Suite (server, compliance_generate_report)',
    org_id: orgId,
    period,
    summary: {
      totalTraces: traceData.stats.totalEnvelopes,
      totalConversations: traceData.stats.totalConversations,
      totalLayerEvents: traceData.layerEvents.length,
      uniqueAgents: [...new Set(traceData.envelopes.map((e) => e.to).filter(Boolean))].length,
    },
    limits: [
      'Built from this organisation\'s own AEE audit envelopes for the period only.',
      'VOLT bundle verification is not run in the server-side report; VOLT-backed controls read as not measured.',
      'A readiness assessment from system evidence, not an audit opinion or certification.',
    ],
  };

  const report = core.formatComplianceReport(format, traceData, period, baseReport);
  if (includeEvidence && format !== 'json') {
    report.evidence = {
      sampleTraces: traceData.sampleTraces,
      layerSamples: traceData.layerSamples,
      policyDecisions: traceData.policyDecisions,
    };
  }

  const controls = flattenControls(report);
  const evidenceSample = (includeEvidence ? traceData.sampleTraces : []).map((e) => e.id).filter(Boolean).slice(0, 5);
  const summary = {
    ...baseReport.summary,
    framework: report.framework || format,
    overallScore: typeof report.overallScore === 'number' ? report.overallScore : null,
    overallStatus: report.overallStatus || null,
    controlsTotal: controls.length,
    controlsByStatus: controls.reduce((m, c) => { m[c.status] = (m[c.status] || 0) + 1; return m; }, {}),
    // the sampled envelope ids ride the summary too, so the report LIST (compliance_get_reports) names them
    evidenceSample,
  };

  const stored = await io.collectorPost('/compliance/reports', { format, period, summary, report_data: report }, orgId);

  return {
    success: true,
    report_id: stored && stored.report_id,
    framework: summary.framework,
    format,
    org_id: orgId,
    period,
    overall_score: summary.overallScore,
    overall_status: summary.overallStatus,
    score_note: report.overallScoreNote || null,
    traces_analyzed: summary.totalTraces,
    conversations: summary.totalConversations,
    controls_by_status: summary.controlsByStatus,
    controls: controls.slice(0, 60),
    evidence_sample: evidenceSample,
    evidence_sample_note: evidenceSample.length
      ? 'AEE envelope ids sampled into this report; check any one with ward_verify (quox governance ward verify --envelope <id>).'
      : 'no task/result envelopes in the period to sample',
    limits: baseReport.limits,
  };
}

module.exports = { generateComplianceReportServer, loadReportCore, FRAMEWORK_FORMATS };
