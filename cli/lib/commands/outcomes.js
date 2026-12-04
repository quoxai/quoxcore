/**
 * OutcomeMeasurement (QINTEL-R4): `quox outcomes`. Did an approved action do what it was supposed to?
 *
 *   list [--subject proposal:<id>|opportunity:<id>] [--status] [--verdict]
 *   show <id>                       the definition, the subject as it stands now, the readings and the verdict
 *   define --proposal <id> [--revision n] | --opportunity <id> --success "<text>" --due <iso>
 *          [--metric] [--baseline <v> --baseline-source <ref>] [--source <data source>] [--predict <v> | --predict-low <n> --predict-high <n>]
 *   record <id> --value <v> --observed <iso> --source <ref>     append-only; agents may record
 *   resolve <id> --verdict achieved|not_achieved|partial|cannot_determine --why "<rationale>"
 *                                   a person with an owner or admin role, once. Without a reading only cannot_determine.
 *
 * An approval receipt is not an outcome, and a QuoxPlan handoff that succeeded is DELIVERY, not a business outcome:
 * `show` prints it as delivery. Each verb maps 1:1 to a collector route under /api/v1/outcomes
 * (services/collector/lib/outcomes/routes.js). The server picks the org and the actor from the token: nothing here
 * sends org, identity or status. A refusal (403, 404, 409 already resolved, 422 reading_required, 503) comes back as
 * an error with its status and is never printed as data.
 */

import { formatOutput, formatDetail } from '../core/output.js';
import { QuoxError } from '../core/errors.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { announce, announceFailure } from '../core/announce.js';

const STATUSES = ['awaiting_reading', 'measuring', 'overdue', 'resolved'];
const VERDICTS = ['achieved', 'not_achieved', 'partial', 'cannot_determine'];

const isJson = (program) => program.opts().output === 'json';
const printJson = (data) => console.log(JSON.stringify(data, null, 2));
const when = (ms) => (ms ? new Date(Number(ms)).toISOString() : '');
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');

// A value as typed: a number when it reads as one, otherwise the text.
function valueArg(v) {
  const s = str(v);
  if (!s) return undefined;
  const n = Number(s);
  return Number.isFinite(n) && /^-?\d+(\.\d+)?$/.test(s) ? n : s;
}
function isoArg(v, flag) {
  const s = str(v);
  if (!s) throw new QuoxError(`${flag} <iso time> is required, e.g. 2026-12-17T09:00:00Z`);
  if (!Number.isFinite(Date.parse(s))) throw new QuoxError(`${flag} must be an ISO time, e.g. 2026-12-17T09:00:00Z`);
  return s;
}
function predictedOf(o) {
  const single = o.predict !== undefined;
  const band = o.predictLow !== undefined || o.predictHigh !== undefined;
  if (single && band) throw new QuoxError('use --predict <value> or --predict-low with --predict-high, not both');
  if (single) return valueArg(o.predict);
  if (!band) return undefined;
  const low = Number(o.predictLow); const high = Number(o.predictHigh);
  if (!Number.isFinite(low) || !Number.isFinite(high) || low > high) throw new QuoxError('--predict-low and --predict-high must both be numbers, low <= high');
  return { low, high };
}
function shownValue(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object' && 'low' in v) return `${v.low} to ${v.high}`;
  if (typeof v === 'object' && 'value' in v) return String(v.value);
  return String(v);
}

// Top-level helper with no default parameters, so the leaf-method scan (cli/scripts/export-leaf-methods.mjs) sees
// the POST. Announces once: success inline, failure here.
async function postOutcome(ctx, key, id, body, what) {
  const { client, auth } = ctx;
  auth.requireAuth();
  const ep = resolveEndpoint(`outcomes.${key}`, id ? { id } : {});
  try {
    return await client.post(ep.path, { service: ep.service, body });
  } catch (err) {
    announceFailure('quox', what, err);
    throw err;
  }
}

export function registerOutcomesCommands(program, ctx) {
  const { client, auth } = ctx;
  const vctx = { client, auth, program };

  const out = program
    .command('outcomes')
    .description('Outcome measurement: did an approved action do what it was supposed to. Define success up front, record readings, resolve a verdict once');

  out
    .command('list')
    .description('List outcome measurements in your org (newest first)')
    .option('--subject <ref>', 'only this subject: proposal:<id> or opportunity:<id>')
    .option('--status <status>', `only this status: ${STATUSES.join(', ')}`)
    .option('--verdict <verdict>', `only this verdict: ${VERDICTS.join(', ')}`)
    .action(async (options) => {
      auth.requireAuth();
      if (options.status && !STATUSES.includes(options.status)) throw new QuoxError(`--status must be one of ${STATUSES.join(', ')}`);
      if (options.verdict && !VERDICTS.includes(options.verdict)) throw new QuoxError(`--verdict must be one of ${VERDICTS.join(', ')}`);
      if (options.subject && !/^(proposal|opportunity):\S+$/.test(options.subject)) throw new QuoxError('--subject must be proposal:<id> or opportunity:<id>');
      const query = {};
      for (const k of ['subject', 'status', 'verdict']) if (options[k]) query[k] = options[k];
      const ep = resolveEndpoint('outcomes.list');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJson(program)) return printJson(data);
      const rows = (data && data.outcomes) || [];
      formatOutput({
        columns: ['id', 'subject_ref', 'status', 'verdict', 'success_definition', 'due'],
        headers: ['ID', 'Subject', 'Status', 'Verdict', 'Success means', 'Due'],
        rows: rows.map((r) => ({ ...r, subject_ref: r.subject ? `${r.subject.type}:${r.subject.id}` : '', verdict: r.verdict || '', due: when(r.due_at) })),
      }, { raw: rows, quietColumn: 'id' });
      return undefined;
    });

  out
    .command('show')
    .description('Show one outcome: what success means, the subject as it stands now, the readings and the verdict')
    .argument('<id>', 'outcome id')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('outcomes.get', { id });
      const data = await client.get(ep.path, { service: ep.service });
      if (isJson(program)) return printJson(data);
      const o = (data && data.outcome) || {};
      const s = o.subject || {};
      formatDetail({
        id: o.id,
        subject: `${s.type || '?'}:${s.id || '?'}${s.revision ? ` revision ${s.revision}` : ''}${s.state ? ` (${s.state})` : ''}${s.readable === false ? ' (could not be read just now)' : ''}`,
        success_means: o.success_definition,
        metric: o.metric || '',
        baseline: o.baseline ? `${shownValue(o.baseline.value)} from ${o.baseline.source_ref}` : '',
        data_source: o.data_source || '',
        predicted: shownValue(o.predicted),
        due: when(o.due_at),
        status: o.status,
        verdict: o.verdict ? `${o.verdict} by ${o.verdict_by_kind} ${o.verdict_by} at ${when(o.verdict_at)}` : 'no verdict yet',
        ...(o.verdict ? { rationale: o.verdict_rationale || '' } : {}),
      }, { title: 'Outcome' });
      if (s.delivery) console.log(`Delivery: the approved action was handed off (${s.delivery.kind}, ${s.delivery.state}${s.delivery.ref ? `, ${s.delivery.ref}` : ''}). Delivery is not the outcome.`);
      const readings = (data && data.readings) || [];
      console.log(readings.length ? 'Readings:' : 'Readings: none yet');
      for (const r of readings) console.log(`  ${when(r.observed_at)}  ${shownValue(r.value)}  from ${r.source_ref}  by ${r.recorded_by_kind} ${r.recorded_by}`);
      for (const e of (data && data.subject_events) || []) {
        console.log(`Feedback: ${e.verb} ${e.verdict} on ${e.subject_type}:${e.subject_id}${e.delivered_to_subject ? '' : ' (kept here; not yet in the subject history)'}`);
      }
      return undefined;
    });

  out
    .command('define')
    .description('Define how an approved proposal or an opportunity will be judged: what success means, by when, from what data')
    .option('--proposal <id>', 'the proposal this measures')
    .option('--revision <n>', 'the proposal revision (default: its current revision)')
    .option('--opportunity <id>', 'the opportunity this measures')
    .option('--success <text>', 'what success means, in words, fixed before the result is known')
    .option('--metric <text>', 'what is measured')
    .option('--baseline <value>', 'the value before the action')
    .option('--baseline-source <ref>', 'where the baseline came from (required with --baseline)')
    .option('--source <text>', 'where readings will come from')
    .option('--due <iso>', 'when the verdict is due')
    .option('--predict <value>', 'the predicted value')
    .option('--predict-low <n>', 'the low end of the predicted band')
    .option('--predict-high <n>', 'the high end of the predicted band')
    .action(async (options) => {
      const p = str(options.proposal); const opp = str(options.opportunity);
      if (!p && !opp) throw new QuoxError('name what this measures: --proposal <id> or --opportunity <id>');
      if (p && opp) throw new QuoxError('name one of --proposal or --opportunity, not both');
      if (options.revision !== undefined && (!p || !/^\d+$/.test(String(options.revision)) || Number(options.revision) < 1)) throw new QuoxError('--revision must be a positive whole number, with --proposal');
      const success = str(options.success);
      if (!success) throw new QuoxError('--success "<what success means>" is required');
      const due = isoArg(options.due, '--due');
      const baseline = valueArg(options.baseline);
      const baselineSource = str(options.baselineSource);
      if (baseline !== undefined && !baselineSource) throw new QuoxError('--baseline needs --baseline-source <ref>: where the number came from');
      if (baseline === undefined && baselineSource) throw new QuoxError('--baseline-source needs --baseline <value>');
      const predicted = predictedOf(options);
      const body = {
        subject_type: p ? 'proposal' : 'opportunity',
        subject_id: p || opp,
        ...(options.revision !== undefined ? { subject_revision: Number(options.revision) } : {}),
        success_definition: success,
        ...(str(options.metric) ? { metric: str(options.metric) } : {}),
        ...(baseline !== undefined ? { baseline_value: baseline, baseline_source_ref: baselineSource } : {}),
        ...(str(options.source) ? { data_source: str(options.source) } : {}),
        due_at: due,
        ...(predicted !== undefined ? { predicted } : {}),
      };
      const data = await postOutcome(vctx, 'define', null, body, `define outcome for ${body.subject_type} ${body.subject_id}`);
      if (isJson(program)) return printJson(data);
      const o = (data && data.outcome) || {};
      announce('quox', `outcome defined for ${body.subject_type} ${body.subject_id}`, { result: o.id || '?' });
      console.log(`Outcome ${o.id || '?'} defined: due ${when(o.due_at) || due}. Record readings with quox outcomes record ${o.id || '<id>'}.`);
      return undefined;
    });

  out
    .command('record')
    .description('Record a reading of the metric (append-only; agents may record, never resolve)')
    .argument('<id>', 'outcome id')
    .option('--value <value>', 'the reading (a number or short text)')
    .option('--observed <iso>', 'when it was observed')
    .option('--source <ref>', 'where the reading came from')
    .action(async (id, options) => {
      const value = valueArg(options.value);
      if (value === undefined) throw new QuoxError('--value <value> is required');
      const observed = isoArg(options.observed, '--observed');
      const source = str(options.source);
      if (!source) throw new QuoxError('--source <ref> is required: a reading without a source is a claim');
      const data = await postOutcome(vctx, 'record', id, { value, observed_at: observed, source_ref: source }, `record reading on outcome ${id}`);
      if (isJson(program)) return printJson(data);
      const o = (data && data.outcome) || {};
      announce('quox', `reading recorded on outcome ${id}`, { result: `${o.readings ?? '?'} readings · ${o.status || '?'}` });
      console.log(`Reading recorded on ${id}: ${shownValue(value)} from ${source}. ${o.readings ?? '?'} readings so far.`);
      return undefined;
    });

  out
    .command('resolve')
    .description('Resolve the verdict, once (a person with an owner or admin role). Without a reading only cannot_determine')
    .argument('<id>', 'outcome id')
    .option('--verdict <verdict>', VERDICTS.join(', '))
    .option('--why <text>', 'the rationale, kept with the verdict')
    .action(async (id, options) => {
      if (!VERDICTS.includes(options.verdict)) throw new QuoxError(`--verdict must be one of ${VERDICTS.join(', ')}`);
      const why = str(options.why);
      if (!why) throw new QuoxError('--why "<rationale>" is required: it is kept with the verdict');
      const data = await postOutcome(vctx, 'resolve', id, { verdict: options.verdict, rationale: why }, `resolve outcome ${id}`);
      if (isJson(program)) return printJson(data);
      const o = (data && data.outcome) || {};
      announce('quox', `outcome ${id} resolved`, { result: o.verdict || '?' });
      console.log(`Outcome ${id} resolved as ${o.verdict || '?'}. A verdict resolves once.`);
      return undefined;
    });
}
