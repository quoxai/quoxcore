'use strict';

// CRP-BE-5: one scheduled compliance job run, extracted from startComplianceJobRunner
// (server.js) so it is testable with injected deps. The setInterval loop in server.js
// still owns scheduling; this owns the per-job work.

const MAX_ENVELOPES = 10000;

// VULCAN FND_01M84GHRE1E9C9QYAMHWE709F4: the job runner used to read envelopes with the
// UNSCOPED aeeStatements.query and take totalConversations from the instance-wide
// aeeStatements.stats.get(), so every org's scheduled report carried every tenant's
// evidence. It now reads through the same org-scoped SQL builder GET /aee/query uses
// (statusProbeSql.buildQueryOrgScoped: strict `org_id = $orgId`), and conversations are
// counted from that org's own envelopes in the period.
const { buildQueryOrgScoped, buildCountOrgScoped } = require('./statusProbeSql.js');

// Same exclusion aeeStatements.stats applies to conversation counting.
const isCountedConversation = (corr) => typeof corr === 'string' && corr !== ''
  && !corr.startsWith('FLEET_') && !corr.startsWith('AUDIT_');

// VULCAN FND_01M84H4N24B1K26V9ANHMPJA7C: periodFor and calculateComplianceNextRun only
// know these three. Any other interval got a zero-length period and a next_run of
// "now", so the 60 s scheduler re-ran the job every tick forever.
const { ALLOWED_SCHEDULE_INTERVALS, RETIRED_ERROR_PREFIX } = require('./complianceSchedule.js');
const KNOWN_INTERVALS = new Set(ALLOWED_SCHEDULE_INTERVALS);

// The scheduler's due check. A retired job (next_run NULL) is never due.
function isComplianceJobDue(job, nowIso) {
  return Boolean(job && job.next_run) && job.next_run <= nowIso;
}

function periodFor(interval, nowDate) {
  const end = new Date(nowDate.getTime());
  const start = new Date(nowDate.getTime());
  switch (interval) {
    case 'daily': start.setDate(start.getDate() - 1); break;
    case 'weekly': start.setDate(start.getDate() - 7); break;
    case 'monthly': start.setMonth(start.getMonth() - 1); break;
  }
  return { start, end };
}

/**
 * @param {object} job   compliance_jobs row
 * @param {object} deps  { dbAll(sql, params), decryptEnvelopeRow(row), insertReport(...args),
 *                         updateJob(lastRun, nextRun, lastError, jobId), calculateNextRun(job),
 *                         counters?, log?, errorLog?, nowDate? }
 */
async function runScheduledComplianceJob(job, deps) {
  const nowDate = deps.nowDate ? deps.nowDate() : new Date();
  const now = nowDate.toISOString();
  const log = deps.log || (() => {});
  const errorLog = deps.errorLog || (() => {});
  const counters = deps.counters || {};

  // Refused before any query, counted distinctly, and RETIRED: next_run is set to NULL,
  // which isComplianceJobDue (the scheduler's skip) already honours. A PATCH with a
  // valid schedule recalculates next_run and re-arms the job.
  if (!KNOWN_INTERVALS.has(job.schedule_interval)) {
    // Control characters (ANSI escapes, newlines) become '?' before clipping, so the
    // stored last_error is safe for every reader, terminals included.
    // eslint-disable-next-line no-control-regex
    const shown = String(job.schedule_interval ?? '').replace(/[\x00-\x1f\x7f]/g, '?').slice(0, 40);
    const message = `${RETIRED_ERROR_PREFIX} ${shown}`;
    counters.invalidInterval = (counters.invalidInterval || 0) + 1;
    errorLog(`[Compliance] Job ${job.id} retired:`, message);
    deps.updateJob(now, null, message, job.id);
    return { ok: false, error: message, retired: true };
  }

  try {
    const { start, end } = periodFor(job.schedule_interval, nowDate);

    // A job with no org is refused: a report is one org's own evidence, and there is no
    // honest org to scope this one to. Never an instance-wide report.
    if (!job.org_id) {
      throw new Error('no org_id on this job: a scheduled compliance report is built from one org\'s own evidence, refusing to build an instance-wide report');
    }

    const filter = {
      orgId: job.org_id,
      after: start.toISOString(),
      before: end.toISOString(),
    };
    const q = buildQueryOrgScoped({ ...filter, limit: MAX_ENVELOPES });
    const rawRows = await deps.dbAll(q.sql, q.params);

    // VULCAN FND_01M84H4NZ641Q0W1VKT08D66ZK: the read is capped at MAX_ENVELOPES. A read
    // that returns exactly the cap is truncated, and the report says so rather than
    // presenting the capped count as the total. The true total comes from the same
    // strict org_id = $orgId filter as a COUNT; if that count fails it is reported as
    // null and logged, never guessed.
    const truncated = rawRows.length >= MAX_ENVELOPES;
    let totalTracesAvailable;
    if (truncated) {
      try {
        const c = buildCountOrgScoped(filter);
        const countRows = await deps.dbAll(c.sql, c.params);
        const total = Number(countRows?.[0]?.total);
        totalTracesAvailable = Number.isFinite(total) ? total : null;
      } catch (countErr) {
        totalTracesAvailable = null;
        counters.countFailed = (counters.countFailed || 0) + 1;
        errorLog(`[Compliance] Job ${job.id} envelope count failed:`, countErr.message);
      }
    }

    const envelopes = rawRows
      .map((row) => deps.decryptEnvelopeRow(row))
      .filter((e) => e !== null)
      // Defence in depth: the SQL is org-scoped; drop any row that says it belongs elsewhere.
      .filter((e) => e.org_id == null || e.org_id === job.org_id);

    const periodDays = Math.ceil((end - start) / (1000 * 60 * 60 * 24));

    const summary = {
      totalTraces: envelopes.length,
      totalConversations: new Set(envelopes.map((e) => e.corr).filter(isCountedConversation)).size,
      totalLayerEvents: envelopes.filter((e) => e.intent?.startsWith('aocl.')).length,
      uniqueAgents: [...new Set(envelopes.map((e) => e.to).filter(Boolean))].length,
      truncated,
      envelopeLimit: MAX_ENVELOPES,
    };
    if (truncated) summary.totalTracesAvailable = totalTracesAvailable;

    const reportId = `RPT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    deps.insertReport(
      reportId, job.id, job.format,
      start.toISOString(), end.toISOString(), periodDays,
      JSON.stringify(summary),
      JSON.stringify({ format: job.format, period: { start: start.toISOString(), end: end.toISOString(), days: periodDays }, summary }),
      job.org_id
    );

    const nextRun = deps.calculateNextRun(job);
    deps.updateJob(now, nextRun, null, job.id);
    counters.completed = (counters.completed || 0) + 1;
    log(`[Compliance] Job ${job.id} completed — report ${reportId}, next run ${nextRun}`);
    return { ok: true, reportId };
  } catch (err) {
    counters.failed = (counters.failed || 0) + 1;
    errorLog(`[Compliance] Job ${job.id} failed:`, err.message);
    const nextRun = deps.calculateNextRun(job);
    deps.updateJob(now, nextRun, err.message, job.id);
    return { ok: false, error: err.message };
  }
}

module.exports = { runScheduledComplianceJob, isComplianceJobDue, MAX_ENVELOPES, KNOWN_INTERVALS };
