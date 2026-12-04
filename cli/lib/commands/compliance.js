/**
 * Compliance commands: scheduled compliance report jobs.
 *
 * `compliance jobs list` calls GET /compliance/jobs (services/collector/server.js),
 * the same route the compliance_list_jobs agent tool uses. Jobs can carry an
 * optional name (set via the compliance_schedule_job tool / POST body `name`).
 *
 * `compliance reports list|show` read GET /compliance/reports and /compliance/reports/:id, the
 * routes compliance_get_reports reads (org-scoped by the caller's session). The ORG column is
 * always shown: a row with no org (org_id null) is printed as `none`, never hidden.
 */

import { formatOutput, formatDetail } from '../core/output.js';
import { resolveOrgId } from './helpers.js';
import { resolveEndpoint } from '../api/endpoints.js';

export function registerComplianceCommands(program, ctx) {
  const { client, auth } = ctx;

  const compliance = program
    .command('compliance')
    .description('Compliance: generated reports and scheduled report jobs');

  const jobs = compliance
    .command('jobs')
    .description('Scheduled compliance report jobs');

  jobs
    .command('list')
    .description('List scheduled compliance report jobs (with NAME)')
    .option('--status <status>', 'filter by status (active|paused|error|retired)')
    .action(async (options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('compliance.jobs.list');
      const data = await client.get(ep.path, { service: ep.service, query: { org_id: orgId } });
      // A job the runner retired (unknown schedule interval: next_run NULL + that
      // last_error) still has status 'active' in the store. Show it as retired. The
      // server sends `retired`; derive it the same way for an older server.
      let rows = (data.jobs || []).map((j) => ({
        ...j,
        retired: typeof j.retired === 'boolean' ? j.retired
          : (j.next_run == null && typeof j.last_error === 'string' && j.last_error.startsWith('unknown schedule interval')),
      }));
      if (options.status === 'retired') rows = rows.filter((j) => j.retired);
      else if (options.status) rows = rows.filter((j) => j.status === options.status && !j.retired);
      const format = program.opts().output;
      formatOutput({
        columns: ['id', 'name', 'format', 'schedule_interval', 'status', 'next_run'],
        headers: ['ID', 'NAME', 'Format', 'Interval', 'Status', 'Next run'],
        rows: rows.map((j) => ({ ...j, name: j.name || '-', status: j.retired ? 'retired' : j.status })),
      }, { format, emptyMessage: 'No compliance jobs found.', raw: rows });
      if (format !== 'json' && format !== 'csv' && format !== 'quiet') {
        for (const j of rows.filter((r) => r.retired)) {
          console.log(`${j.id} retired: ${j.last_error}. Fix it with a valid interval (daily, weekly, monthly)`);
        }
      }
    });

  const reports = compliance
    .command('reports')
    .description('Generated compliance reports (read only)');

  const scoreOf = (r) => (r.summary && typeof r.summary === 'object' && r.summary.overallScore != null ? r.summary.overallScore : '-');

  reports
    .command('list')
    .description('List generated compliance reports: framework, period, score, sampled evidence, ORG')
    .option('--format <format>', 'only this framework (soc2, hipaa, gdpr, iso27001, euAiAct, iso42001, nistAiRmf)')
    .option('--limit <n>', 'max rows', '20')
    .action(async (options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('compliance.reports.list');
      const query = { org_id: orgId, limit: String(options.limit || 20) };
      if (options.format) query.format = options.format;
      const data = await client.get(ep.path, { service: ep.service, query });
      let rows = data.reports || [];
      // the route does not filter by format, so the flag is applied here too
      if (options.format) rows = rows.filter((r) => r.format === options.format);
      formatOutput({
        columns: ['id', 'format', 'generated_at', 'period_days', 'score', 'status', 'sample', 'org'],
        headers: ['ID', 'Format', 'Generated', 'Days', 'Score', 'Status', 'Evidence sample', 'ORG'],
        rows: rows.map((r) => ({
          ...r,
          period_days: r.period_days ?? '-',
          score: scoreOf(r),
          status: (r.summary && r.summary.overallStatus) || '-',
          sample: (r.summary && Array.isArray(r.summary.evidenceSample) && r.summary.evidenceSample.length) ? r.summary.evidenceSample.join(' ') : '-',
          org: r.org_id || 'none',
        })),
      }, { format: program.opts().output, emptyMessage: 'No compliance reports found.', raw: rows });
    });

  reports
    .command('show <id>')
    .description('Show one generated report: framework, period, score, per-control status, sampled evidence')
    .action(async (id) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('compliance.reports.get', { id });
      const data = await client.get(ep.path, { service: ep.service, query: { org_id: orgId } });
      const r = data.report || data;
      const fmt = program.opts().output;
      if (fmt && fmt !== 'table') { formatDetail(r, { format: fmt }); return; }
      const s = (r.summary && typeof r.summary === 'object') ? r.summary : {};
      const body = (r.report_data && typeof r.report_data === 'object') ? r.report_data : {};
      const lines = [
        `Report     ${r.id}`,
        `Framework  ${s.framework || body.framework || r.format}`,
        `Org        ${r.org_id || 'none'}`,
        `Period     ${r.period_start || '-'} .. ${r.period_end || '-'} (${r.period_days ?? '-'} days)`,
        `Score      ${s.overallScore ?? body.overallScore ?? '-'}  status ${s.overallStatus || body.overallStatus || '-'}`,
        `Evidence   ${Array.isArray(s.evidenceSample) && s.evidenceSample.length ? s.evidenceSample.join(' ') : '-'}`,
      ];
      const sections = body.sections && typeof body.sections === 'object' ? body.sections : {};
      for (const [key, sec] of Object.entries(sections)) {
        lines.push('', `${key}  ${sec && sec.name ? sec.name : ''}`.trimEnd());
        for (const c of (sec && Array.isArray(sec.controls) ? sec.controls : [])) lines.push(`  ${String(c.id || '-').padEnd(10)} ${String(c.status || '-').padEnd(16)} ${c.name || ''}`);
      }
      for (const l of lines) console.log(l);
    });
}
