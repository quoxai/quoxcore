/**
 * QuoxReports (QINTEL-R4): `quox reports`. One report schema (quox.report/v1), one table of kinds (below).
 *
 *   generate --kind investigation-briefing --subject <investigation id>
 *   generate --kind opportunity-portfolio            (your whole org; no subject)
 *   generate --kind proposals-summary [--since <date>] [--until <date>] [--producer <id>]
 *   generate --kind signal-digest [--source <id or label>] [--since <date>] [--until <date>]
 *   generate --kind plan-progress (--stream <id> | --roadmap <id>)
 *   list [--kind] [--subject]                        newest first
 *   show <id>                                        the report as written, each cite resolved at its revision
 *   render <id> [--pdf] [--out <file>]               the report as HTML (stdout or --out) or a PDF (--pdf needs --out)
 *   deliver <id> [--yes]                             email the report as a PDF to YOUR OWN account address (the
 *                                                    server picks the address from the token; no recipient is sent)
 *
 * A report RENDERS its sources at the revisions it cites; it is never the source of truth and never changes once
 * written. Generating again makes a NEW report linked to the previous one. Each verb maps 1:1 to a collector route
 * under /api/v1/reports (services/collector/lib/reports/routes.js). The server picks the org and the generator from
 * the token: nothing here sends org or identity. A refusal (403, 404, 422, 503) comes back as an error with its
 * status and is never printed as data.
 */

import { formatOutput, formatDetail } from '../core/output.js';
import { writeFileSync } from 'node:fs';
import { QuoxError, QuoxApiError } from '../core/errors.js';
import { confirmInteractive } from '../core/confirm.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { announce, announceFailure } from '../core/announce.js';
import { inertChars } from '../quoxon/hiddenChars.js';

// QINTEL R5: the CLI's ONE table of report kinds, mirroring the collector registry (lib/reports/kinds). Each kind
// says how its subject is given and refuses a bad one before any request; the server checks again.
//   subject 'id'      --subject <id> is required
//   subject 'none'    no subject (the org from the token)
//   subject 'fields'  an object subject built from the kind's own flags (fields); dates are checked here
const REPORT_KINDS = Object.freeze({
  'investigation-briefing': {
    subject: 'id',
    missingSubject: '--subject <investigation id> is required for an investigation briefing (list them with quox investigate list)',
  },
  'opportunity-portfolio': {
    subject: 'none',
    noSubject: 'an opportunity portfolio covers your whole org: it takes no subject',
  },
  'proposals-summary': {
    subject: 'fields',
    fields: ['since', 'until', 'producer'],
    noSubject: 'a proposals summary takes --since, --until and --producer, not --subject',
  },
  'signal-digest': {
    subject: 'fields',
    fields: ['source', 'since', 'until'],
    noSubject: 'a signal digest takes --source, --since and --until, not --subject',
  },
  'plan-progress': {
    subject: 'fields',
    fields: ['stream', 'roadmap'],
    exactlyOne: true,
    noSubject: 'a plan progress report takes --stream <id> or --roadmap <id>, not --subject',
    missing: 'give --stream <stream id> or --roadmap <roadmap id> (exactly one) for a plan progress report',
  },
});
const SUBJECT_FLAGS = [...new Set(Object.values(REPORT_KINDS).flatMap((k) => k.fields || []))];
const DATE_FLAGS = ['since', 'until'];
const KINDS = Object.keys(REPORT_KINDS);

/** The POST body for one kind from the generate options, or a QuoxError before any request. */
function generateBody(kind, options) {
  const spec = REPORT_KINDS[kind];
  const subject = str(options.subject);
  const given = SUBJECT_FLAGS.filter((f) => str(options[f]));
  const foreign = given.filter((f) => !(spec.fields || []).includes(f));
  if (spec.subject === 'fields') {
    if (subject) throw new QuoxError(spec.noSubject);
  }
  if (foreign.length) {
    const owners = KINDS.filter((k) => foreign.every((f) => (REPORT_KINDS[k].fields || []).includes(f)));
    throw new QuoxError(`--${foreign.join(', --')} only apply to --kind ${owners.length ? owners.join(', ') : KINDS.filter((k) => REPORT_KINDS[k].fields).join(', ')}`);
  }
  if (spec.subject === 'fields') {
    for (const f of DATE_FLAGS) {
      if (given.includes(f) && !Number.isFinite(Date.parse(str(options[f])))) throw new QuoxError(`--${f} must be a date (for example 2026-11-20 or 2026-11-20T09:00:00Z)`);
    }
    if (spec.exactlyOne && given.length !== 1) throw new QuoxError(spec.missing);
    if (!given.length) return { kind };
    return { kind, subject: Object.fromEntries(given.map((f) => [f, str(options[f])])) };
  }
  if (spec.subject === 'id') {
    if (!subject) throw new QuoxError(spec.missingSubject);
    return { kind, subject };
  }
  if (subject) throw new QuoxError(spec.noSubject);
  return { kind };
}

const isJson = (program) => program.opts().output === 'json' || program.opts().json === true;
const printJson = (data) => console.log(JSON.stringify(data, null, 2));
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const safe = (v) => inertChars(v == null ? '' : String(v));
const citeRef = (c) => `${safe(c.kind)} ${safe(c.id)}@${c.rev === null || c.rev === undefined ? 'none' : safe(c.rev)}`;
const subjectRef = (s) => (Array.isArray(s) ? s.map((x) => `${safe(x.kind)}:${safe(x.id)}`).join(', ') : '');

function resolutionNote(r) {
  if (!r) return '';
  if (r.resolvable === false) return 'no revision to resolve';
  if (r.found === null) return `cannot check now (${safe(r.error || 'unreadable')})`;
  if (r.found === false) return 'NOT FOUND at the cited revision';
  if (r.kind === 'opportunity') return r.changed_since ? `changed since: now ${safe(r.current_status)} at event ${safe(r.current_rev)}` : 'unchanged since';
  if (r.kind === 'proposal') return r.current_revision !== r.rev ? `changed since: now revision ${safe(r.current_revision)}, ${safe(r.current_state)}` : 'unchanged since';
  if (r.kind === 'signal_item') return r.changed_since ? `changed since: now updated ${safe(r.current_rev)}` : 'unchanged since';
  if (r.kind === 'stream') {
    const now = `${safe(r.current_status)}, phases ${safe(r.phases_done)}/${safe(r.phases_total)} done`;
    return r.changed_since ? `changed since: now event ${safe(r.current_rev)}, ${now}` : `unchanged since (${now})`;
  }
  return 'found';
}

function printReport(report, resolution) {
  formatDetail({
    id: report.id,
    kind: report.kind,
    subject: subjectRef(report.subject),
    generated_at: report.generated_at,
    generated_by: report.generated_by ? `${report.generated_by.kind} ${report.generated_by.id}` : '',
    previous_report: report.previous_report_id || 'none',
    visibility: report.visibility === 'private' ? `private (only ${safe(report.owner_id)} can read it: it cites a private ${report.kind === 'investigation-briefing' ? 'note' : 'source'})` : (report.visibility || ''),
    schema: `${report.schema} v${report.schema_version}`,
    body_hash: report.body_hash,
  }, { title: `Report ${report.id}` });
  // A subject of several parts (a proposals summary's org, window and producer) is listed in full: the detail row
  // above may be cut to the terminal width.
  if (Array.isArray(report.subject) && report.subject.length > 1) {
    console.log('\nSubject');
    for (const x of report.subject) console.log(`  - ${safe(x.kind)}: ${safe(x.id)}`);
  }
  for (const s of report.sections || []) {
    console.log(`\n${safe(s.title)}`);
    if (!(s.items || []).length) console.log('  (none)');
    for (const i of s.items || []) {
      const cites = (i.cites || []).map(citeRef).join(', ');
      console.log(`  - ${safe(i.text)}${cites ? `  [${cites}]` : ''}`);
    }
  }
  const unknowns = report.unknowns || [];
  console.log('\nUnknowns');
  if (!unknowns.length) console.log('  (none recorded)');
  for (const u of unknowns) console.log(`  - ${safe(u.text)}`);
  if (Array.isArray(resolution) && resolution.length) {
    console.log('\nCited sources, checked now');
    for (const r of resolution) console.log(`  ${citeRef(r)}  ${resolutionNote(r)}`);
  }
}

// Top-level helper with no default parameters, so the leaf-method scan (cli/scripts/export-leaf-methods.mjs) sees the
// POST. Announces once: success inline, failure here.
async function postGenerate(ctx, body) {
  const { client, auth } = ctx;
  auth.requireAuth();
  const ep = resolveEndpoint('reports.generate');
  try {
    return await client.post(ep.path, { service: ep.service, body });
  } catch (err) {
    announceFailure('quox', `generate ${body.kind} report`, err);
    throw err;
  }
}

// QINTEL 12-13: a PDF render on a cold renderer can take longer than the client's default 30 s (the owner's run needed a
// warm-up render first), so render --pdf and deliver wait up to 120 s. deliver never retries: a timed-out POST may
// still have mailed the PDF server-side, and a retry would send it twice.
const PDF_TIMEOUT_MS = 120000;

// QINTEL-R5: GET the rendered report. raw, so the status is checked BEFORE the body is read: a non-2xx is the
// server's error (its JSON message), never HTML or PDF bytes.
async function getRender(ctx, id, format) {
  const { client, auth } = ctx;
  auth.requireAuth();
  const ep = resolveEndpoint('reports.render', { id });
  const res = await client.get(ep.path, { service: ep.service, raw: true, query: { format }, timeout: format === 'pdf' ? PDF_TIMEOUT_MS : undefined });
  if (!res || !res.ok) {
    const status = res ? res.status : 0;
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    const code = (data && data.error) || 'render_failed';
    const err = new QuoxApiError(status, code, (data && data.message) || code || `render failed with status ${status}`, undefined, data || undefined);
    announceFailure('quox', `render report ${id}`, err);
    throw err;
  }
  return format === 'pdf' ? Buffer.from(await res.arrayBuffer()) : res.text();
}

// Top-level helper with no default parameters, so the leaf-method scan sees the POST. The body is ALWAYS empty: the
// server mails the caller's own verified address and refuses any field.
async function postDeliver(ctx, id) {
  const { client, auth } = ctx;
  auth.requireAuth();
  const ep = resolveEndpoint('reports.deliver', { id });
  try {
    return await client.post(ep.path, { service: ep.service, body: {}, timeout: PDF_TIMEOUT_MS, retries: 0 });
  } catch (err) {
    announceFailure('quox', `deliver report ${id}`, err);
    throw err;
  }
}

// ── QINTEL R5: the readable view of a report for the TUI (`/proposals report`) ──────────────────────────────────────

/** The same POST as `quox reports generate` (body checked by generateBody first), returning { report }. Throws on failure. */
export async function generateReport(client, body) {
  const kind = str(body && body.kind);
  if (!KINDS.includes(kind)) throw new QuoxError(`--kind must be one of ${KINDS.join(', ')}`);
  const ep = resolveEndpoint('reports.generate');
  return client.post(ep.path, { service: ep.service, body: generateBody(kind, (body && body.subject) || {}) });
}

const WAITING = ['pending', 'deferred', 'changes_requested'];
const DECIDED = ['approved', 'rejected'];
/** A proposals-summary report's headline numbers, read from its own Counts section (never estimated). */
export function proposalsSummaryCounts(report) {
  const counts = ((report && report.sections) || []).find((s) => s && s.title === 'Counts');
  const out = { waiting: 0, decided: 0, expiring: 0, total: 0 };
  for (const i of (counts && counts.items) || []) {
    const t = String((i && i.text) || '');
    let m = /^(\d+) expiring within\b/.exec(t);
    if (m) { out.expiring += Number(m[1]); continue; }
    m = /^(\d+) total$/.exec(t);
    if (m) { out.total = Number(m[1]); continue; }
    m = /^(\d+) ([a-z_]+)$/.exec(t);
    if (!m) continue;
    if (WAITING.includes(m[2])) out.waiting += Number(m[1]);
    else if (DECIDED.includes(m[2])) out.decided += Number(m[1]);
  }
  return out;
}

/** Word-wrap to width with the given indent; a word longer than a line is split, never allowed to overflow. */
function wrapTo(text, width, indent, first = indent) {
  const lines = [];
  let line = '';
  let lead = first;
  const room = () => Math.max(10, width - lead.length);
  const push = () => { lines.push(lead + line); line = ''; lead = indent; };
  for (let w of String(text).replace(/\s+/g, ' ').trim().split(' ')) {
    while ([...w].length > room()) {
      if (line) push();
      const cut = [...w];
      line = cut.slice(0, room()).join(''); w = cut.slice(room()).join('');
      push();
    }
    if (!w) continue;
    if (!line) line = w;
    else if ([...line].length + 1 + [...w].length <= room()) line += ` ${w}`;
    else { push(); line = w; }
  }
  if (line) push();
  return lines;
}

/**
 * A report as plain lines for a pane `width` wide: for a proposals summary the headline first (waiting for a decision,
 * decided, expiring soon), then who made it, each section and its unknowns. Every stored string through inertChars.
 */
export function reportReaderLines(report, { width = 80 } = {}) {
  const r = report || {};
  const out = [];
  if (r.kind === 'proposals-summary') {
    const c = proposalsSummaryCounts(r);
    out.push(...wrapTo(`Proposals report: ${c.waiting} waiting for a decision, ${c.decided} decided, ${c.expiring} expiring soon`, width, '  ', ''));
  } else {
    out.push(...wrapTo(`${safe(r.kind)} report`, width, '  ', ''));
  }
  const by = r.generated_by ? `${safe(r.generated_by.kind)} ${safe(r.generated_by.id)}` : 'unknown';
  out.push(...wrapTo(`Report ${safe(r.id)}, generated ${safe(r.generated_at)} by ${by}${r.visibility === 'private' ? ' (private to you)' : ''}`, width, '  ', ''));
  for (const s of r.sections || []) {
    out.push('');
    out.push(...wrapTo(safe(s.title), width, '  ', ''));
    if (!(s.items || []).length) out.push('  (none)');
    for (const i of s.items || []) out.push(...wrapTo(safe(i.text), width, '    ', '  - '));
  }
  const unknowns = r.unknowns || [];
  if (unknowns.length) {
    out.push('');
    out.push('Unknowns');
    for (const u of unknowns) out.push(...wrapTo(safe(u.text), width, '    ', '  - '));
  }
  out.push('');
  out.push(...wrapTo('Every line cites the record it was built from. To check each cite:', width, '  ', ''));
  out.push(...wrapTo(`quox reports show ${safe(r.id)}`, width, '  ', '  '));
  return out;
}

export function registerReportsCommands(program, ctx) {
  const { client, auth } = ctx;
  const vctx = { client, auth, program };

  const rep = program
    .command('reports')
    .description('QuoxReports: generate, list and show reports (investigation briefings, opportunity portfolios, proposals summaries, signal digests, plan progress). A report cites the exact revisions it was built from and never changes once written');

  rep
    .command('generate')
    .description('Generate a NEW report from the current state (a regenerate links to the previous one; nothing is overwritten)')
    .requiredOption('--kind <kind>', `report kind: ${KINDS.join(', ')}`)
    .option('--subject <id>', 'the investigation id (investigation-briefing only)')
    .option('--since <date>', 'proposals made, or signal items discovered, at or after this date (proposals-summary, signal-digest)')
    .option('--until <date>', 'proposals made, or signal items discovered, at or before this date (proposals-summary, signal-digest)')
    .option('--producer <id>', 'only proposals made by this producer, for example scout or praxis (proposals-summary only)')
    .option('--source <id>', 'only items from this QuoxSignal source, by id or label (signal-digest only)')
    .option('--stream <id>', 'the QuoxPlan stream to report progress on (plan-progress; or --roadmap)')
    .option('--roadmap <id>', 'the QuoxPlan roadmap to report progress on, every stream on it (plan-progress; or --stream)')
    .action(async (options) => {
      const kind = str(options.kind);
      if (!KINDS.includes(kind)) throw new QuoxError(`--kind must be one of ${KINDS.join(', ')}`);
      const data = await postGenerate(vctx, generateBody(kind, options));
      if (isJson(program)) return printJson(data);
      const r = (data && data.report) || {};
      announce('quox', `generate ${kind} report`, { result: `${r.id || '?'} · ${(r.source_revisions || []).length} sources · ${(r.unknowns || []).length} unknowns` });
      printReport(r, null);
      return undefined;
    });

  rep
    .command('list')
    .description('List reports in your org (newest first)')
    .option('--kind <kind>', `only this kind: ${KINDS.join(', ')}`)
    .option('--subject <id>', 'only reports about this subject (an investigation id, org for portfolios, stream=<id> or roadmap=<id> for plan progress)')
    .action(async (options) => {
      auth.requireAuth();
      if (options.kind && !KINDS.includes(options.kind)) throw new QuoxError(`--kind must be one of ${KINDS.join(', ')}`);
      const query = {};
      if (str(options.kind)) query.kind = str(options.kind);
      if (str(options.subject)) query.subject = str(options.subject);
      const ep = resolveEndpoint('reports.list');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJson(program)) return printJson(data);
      const rows = (data && data.reports) || [];
      formatOutput({
        columns: ['id', 'kind', 'subject', 'generated_at', 'by', 'sources', 'unknowns', 'previous'],
        headers: ['ID', 'Kind', 'Subject', 'Generated', 'By', 'Sources', 'Unknowns', 'Previous'],
        rows: rows.map((r) => ({ ...r, subject: subjectRef(r.subject), by: r.generated_by ? r.generated_by.kind : '', previous: r.previous_report_id || '' })),
      }, { raw: rows, quietColumn: 'id', emptyMessage: 'No reports yet. Generate one with `quox reports generate --kind opportunity-portfolio`.' });
      return undefined;
    });

  rep
    .command('show')
    .description('Show one report exactly as written, with each cited source checked at its cited revision')
    .argument('<id>', 'report id')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('reports.get', { id });
      const data = await client.get(ep.path, { service: ep.service });
      if (isJson(program)) return printJson(data);
      printReport((data && data.report) || {}, data && data.cite_resolution);
      return undefined;
    });

  rep
    .command('render')
    .description('Render one report in the QuoxReports print look: HTML to stdout (or --out), or a PDF with --pdf --out <file>')
    .argument('<id>', 'report id')
    .option('--pdf', 'render a PDF (needs --out)')
    .option('--out <file>', 'write to this file instead of stdout')
    .action(async (id, options) => {
      const out = str(options.out);
      if (options.pdf && !out) throw new QuoxError('--pdf needs --out <file>: a PDF is not printed to the terminal');
      const format = options.pdf ? 'pdf' : 'html';
      const body = await getRender(vctx, id, format);
      if (!out) { console.log(body); return undefined; }
      writeFileSync(out, body);
      const bytes = Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body);
      if (isJson(program)) return printJson({ report_id: id, format, path: out, bytes });
      announce('quox', `render report ${id}`, { result: `${format} · ${bytes} bytes` });
      console.log(`Wrote ${out} (${bytes} bytes)`);
      return undefined;
    });

  rep
    .command('deliver')
    .description('Email one report as a PDF to your own account email address (the only recipient allowed)')
    .argument('<id>', 'report id')
    .option('--yes', 'send without asking first')
    .action(async (id, options) => {
      if (!(options.yes === true || program.opts().yes === true)) {
        const ok = await confirmInteractive(`Email report ${safe(id)} as a PDF to your own account address?`, { flag: '--yes', purpose: 'send it' });
        if (!ok) { console.log('Not sent.'); return undefined; }
      }
      const data = await postDeliver(vctx, id);
      if (isJson(program)) return printJson(data);
      if (!data || data.delivered !== true) throw new QuoxError(`report ${safe(id)} was not delivered`);
      announce('quox', `deliver report ${safe(id)}`, { result: `${safe(data.recipient)} · ${safe(data.pdf_bytes)} bytes` });
      console.log(`Sent ${safe(data.report_id || id)} to ${safe(data.recipient)} (PDF ${safe(data.pdf_bytes)} bytes)`);
      return undefined;
    });
}
