/**
 * The intelligence model (QINTEL-R3): `quox intel`. One durable model per watch target (a competitor, supplier,
 * market or other thing your org keeps an eye on): what you track about it, what you believe, what you expect.
 *
 *   targets [--kind]                                   the org's watch targets, newest first
 *   show <target>                                      the whole model: each variable's state history, each hypothesis
 *                                                      with the evidence for and against it and its history, predictions
 *   add-target --kind --name [--why]                   start watching something
 *   observe <target> <variable> <value> [--at] [--evidence kind:ref ...]
 *                                                      append an observed state (earlier states are never edited)
 *   hypothesis add <target> "<statement>" [--confidence] [--falsifier] [--review-trigger]
 *   hypothesis reassess <hypothesis> [--status] [--confidence] --why
 *                                                      a reanalysis: the evidence and the history are kept
 *   evidence add <hypothesis> --supports|--contradicts --ref kind:ref [--excerpt]
 *                                                      contradicting evidence lowers confidence a band; nothing is deleted
 *   predict <target> "<statement>" --due <iso> [--hypothesis <id>]
 *   resolve <prediction> --outcome right|wrong|cannot_determine --why
 *   withdraw <kind> <id> --why                         undo an add (kind: target, state, hypothesis, evidence,
 *                                                      prediction): the record is kept and marked withdrawn, and no
 *                                                      longer shows or counts. Only whoever added it, or an org owner
 *                                                      or admin. targets and show take --include-withdrawn.
 *
 * Evidence refs point at rows that already exist (research_read, aee_envelope, note, opportunity, finding) or a
 * public url: `quox intel` keeps refs, it is not a second evidence store. Each verb maps 1:1 to a collector route
 * under /api/v1/intel (services/collector/lib/intel/routes.js). The server picks the org and the actor from the
 * token. A refusal (400, 403, 404, 409, 422) comes back as an error with its status and is never printed as data.
 */

import { formatOutput, formatDetail } from '../core/output.js';
import { QuoxError } from '../core/errors.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { announce, announceFailure } from '../core/announce.js';

const KINDS = ['competitor', 'supplier', 'market', 'other'];
const BANDS = ['low', 'medium', 'high'];
const STATUSES = ['open', 'supported', 'contradicted', 'retired'];
const OUTCOMES = ['right', 'wrong', 'cannot_determine'];
const REF_KINDS = ['research_read', 'aee_envelope', 'note', 'opportunity', 'finding', 'url'];
const WITHDRAW_ENDPOINTS = {
  target: 'intel.withdrawTarget', state: 'intel.withdrawState', hypothesis: 'intel.withdrawHypothesis',
  evidence: 'intel.withdrawEvidence', prediction: 'intel.withdrawPrediction',
};
const WITHDRAW_KINDS = Object.keys(WITHDRAW_ENDPOINTS);

const isJson = (program) => program.opts().output === 'json';
const printJson = (data) => console.log(JSON.stringify(data, null, 2));
const day = (iso) => (iso ? String(iso).slice(0, 16).replace('T', ' ') : '');
const collect = (v, prev) => [...(prev || []), v];

function need(value, flag, what) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) throw new QuoxError(`${flag} is required: ${what}`);
  return v;
}
function band(value, flag, allowed) {
  if (value === undefined) return undefined;
  if (!allowed.includes(value)) throw new QuoxError(`${flag} must be one of ${allowed.join(', ')}`);
  return value;
}
function isoTime(value, flag) {
  if (!Number.isFinite(Date.parse(String(value)))) throw new QuoxError(`${flag} must be an ISO time, e.g. 2026-12-01T09:00:00Z`);
  return String(value);
}
/** "kind:ref" -> { kind, ref }. A url ref keeps its own colon ("url:https://..."). */
export function parseRef(raw, flag) {
  const s = String(raw || '').trim();
  const i = s.indexOf(':');
  const kind = i > 0 ? s.slice(0, i) : '';
  const ref = i > 0 ? s.slice(i + 1).trim() : '';
  if (!REF_KINDS.includes(kind) || !ref) throw new QuoxError(`${flag} must be kind:ref with kind one of ${REF_KINDS.join(', ')} (e.g. research_read:rr_1 or url:https://...)`);
  return { kind, ref };
}

// Top-level helper with no default parameters, so the leaf-method scan (cli/scripts/export-leaf-methods.mjs) sees the
// POST. Announces failure once; the caller prints success.
async function postTo(ctx, key, id, body, label) {
  const { client, auth } = ctx;
  auth.requireAuth();
  const ep = resolveEndpoint(key, id ? { id } : {});
  try {
    return await client.post(ep.path, { service: ep.service, body });
  } catch (err) {
    announceFailure('quox', label, err);
    throw err;
  }
}

// A withdrawn item (only present with --include-withdrawn): who took it back, when and why.
const withdrawnNote = (w) => (w ? `  [withdrawn by ${w.by_kind} ${w.by} ${day(w.at)}: "${w.reason}"]` : '');

function printModel(m) {
  const t = m.target || {};
  formatDetail({ id: t.id, kind: t.kind, name: t.name, why_watched: t.why_watched || '', created: day(t.created_at) }, { title: 'Watch target' });
  if (t.withdrawn) console.log(`This watch target is withdrawn.${withdrawnNote(t.withdrawn)}`);
  console.log('\nVariables:');
  if (!(m.variables || []).length) console.log('  (none observed yet)');
  for (const v of m.variables || []) {
    console.log(`  ${v.name}: ${v.current ?? ''}`);
    for (const s of v.states || []) {
      const refs = (s.evidence || []).map((e) => `${e.kind}:${e.ref}`).join(', ');
      console.log(`    ${s.id ? `${s.id}  ` : ''}${day(s.observed_at)}  ${s.value}${refs ? `  [${refs}]` : ''}${withdrawnNote(s.withdrawn)}`);
    }
  }
  console.log('\nHypotheses:');
  if (!(m.hypotheses || []).length) console.log('  (none yet)');
  for (const h of m.hypotheses || []) {
    const ev = h.evidence || [];
    const live = ev.filter((e) => !e.withdrawn);
    const sup = live.filter((e) => e.stance === 'supports').length;
    const con = live.filter((e) => e.stance === 'contradicts').length;
    console.log(`  ${h.id}  ${h.status}, confidence ${h.confidence}  (${sup} supports, ${con} contradicts)${withdrawnNote(h.withdrawn)}`);
    console.log(`    ${h.statement}`);
    if (h.confidence_moved_by_withdrawn_evidence) console.log('    note: confidence was moved by evidence since withdrawn; reassess it if that changes your view');
    if (h.falsifier) console.log(`    would be wrong if: ${h.falsifier}`);
    if (h.review_trigger) console.log(`    review when: ${h.review_trigger}`);
    for (const e of ev) console.log(`    ${e.stance}  ${e.kind}:${e.ref}${e.excerpt ? `  "${e.excerpt}"` : ''}${e.id ? `  (${e.id})` : ''}${withdrawnNote(e.withdrawn)}`);
    for (const e of h.events || []) {
      const conf = e.from_confidence && e.from_confidence !== e.to_confidence ? `${e.from_confidence} -> ${e.to_confidence}` : e.to_confidence;
      const st = e.from_status && e.from_status !== e.to_status ? `${e.from_status} -> ${e.to_status}` : e.to_status;
      console.log(`    history ${day(e.at)}  ${e.verb}  ${st}, ${conf}  by ${e.actor_kind} ${e.actor_id}${e.reason ? `  "${e.reason}"` : ''}`);
    }
  }
  console.log('\nPredictions:');
  if (!(m.predictions || []).length) console.log('  (none yet)');
  for (const p of m.predictions || []) {
    console.log(`  ${p.id}  due ${day(p.due_at)}  ${p.outcome}  ${p.statement}${p.resolved_reason ? `  ("${p.resolved_reason}")` : ''}${withdrawnNote(p.withdrawn)}`);
  }
}

export function registerIntelCommands(program, ctx) {
  const { client, auth } = ctx;
  const vctx = { client, auth };

  const intel = program
    .command('intel')
    .description('The intelligence model of what your org watches (competitors, suppliers, markets): tracked variables, hypotheses with evidence for and against, predictions');

  intel
    .command('targets')
    .description('List your org\'s watch targets (newest first)')
    .option('--kind <kind>', `only this kind: ${KINDS.join(', ')}`)
    .option('--include-withdrawn', 'also list targets someone withdrew, marked as withdrawn')
    .action(async (options) => {
      auth.requireAuth();
      band(options.kind, '--kind', KINDS);
      const ep = resolveEndpoint('intel.targets');
      const query = { ...(options.kind ? { kind: options.kind } : {}), ...(options.includeWithdrawn ? { include_withdrawn: 'true' } : {}) };
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJson(program)) return printJson(data);
      const rows = (data && data.targets) || [];
      const extra = options.includeWithdrawn ? { columns: ['withdrawn_note'], headers: ['Withdrawn'] } : { columns: [], headers: [] };
      formatOutput({
        columns: ['id', 'kind', 'name', 'variables', 'hypotheses', 'pending_predictions', 'created', ...extra.columns],
        headers: ['ID', 'Kind', 'Name', 'Variables', 'Hypotheses', 'Pending predictions', 'Created', ...extra.headers],
        rows: rows.map((r) => ({ ...r, created: day(r.created_at), withdrawn_note: r.withdrawn ? `withdrawn ${day(r.withdrawn.at)}: ${r.withdrawn.reason}` : '' })),
      }, { raw: rows, quietColumn: 'id' });
      return undefined;
    });

  intel
    .command('show')
    .description('Show one watch target\'s model: variable history, hypotheses with evidence for and against and their history, predictions')
    .argument('<target>', 'watch target id')
    .option('--include-withdrawn', 'also show items someone withdrew, with who, when and why')
    .action(async (id, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('intel.show', { id });
      const data = await client.get(ep.path, { service: ep.service, ...(options.includeWithdrawn ? { query: { include_withdrawn: 'true' } } : {}) });
      if (isJson(program)) return printJson(data);
      printModel(data || {});
      return undefined;
    });

  intel
    .command('add-target')
    .description('Start watching a competitor, supplier, market or other target')
    .option('--kind <kind>', KINDS.join(', '))
    .option('--name <name>', 'what it is called')
    .option('--why <text>', 'why your org watches it')
    .action(async (options) => {
      const kind = band(options.kind, '--kind', KINDS);
      if (!kind) throw new QuoxError(`--kind is required: one of ${KINDS.join(', ')}`);
      const name = need(options.name, '--name', 'what the target is called');
      const body = { kind, name, ...(typeof options.why === 'string' && options.why.trim() ? { why_watched: options.why.trim() } : {}) };
      const data = await postTo(vctx, 'intel.addTarget', null, body, 'add watch target');
      if (isJson(program)) return printJson(data);
      const t = (data && data.target) || {};
      announce('quox', `watch target ${t.id || '?'} added`, { result: `${t.kind || kind} · ${t.name || name}` });
      console.log(`Watching ${t.name || name} (${t.kind || kind}) as ${t.id || '?'}.`);
      return undefined;
    });

  intel
    .command('observe')
    .description('Record an observed value of a variable on a target (appended; earlier values are kept)')
    .argument('<target>', 'watch target id')
    .argument('<variable>', 'the variable name, e.g. list_price (created on first use)')
    .argument('<value>', 'the observed value')
    .option('--at <iso>', 'when it was observed (default now)')
    .option('--evidence <kind:ref>', `where it was seen, repeatable: ${REF_KINDS.join(', ')}`, collect)
    .action(async (id, variable, value, options) => {
      const body = { variable, value };
      if (options.at !== undefined) body.observed_at = isoTime(options.at, '--at');
      if (options.evidence) body.evidence = options.evidence.map((r) => parseRef(r, '--evidence'));
      const data = await postTo(vctx, 'intel.observe', id, body, `observe ${variable} on ${id}`);
      if (isJson(program)) return printJson(data);
      const s = (data && data.state) || {};
      announce('quox', `observed ${s.variable || variable} on ${id}`, { result: String(s.value ?? value) });
      console.log(`Recorded ${s.variable || variable} = ${s.value ?? value} (${s.id || '?'}).`);
      return undefined;
    });

  const hyp = intel.command('hypothesis').description('Hypotheses about a target: add one, or reassess one');
  hyp
    .command('add')
    .description('Add a hypothesis about a target, with a confidence band and what would prove it wrong')
    .argument('<target>', 'watch target id')
    .argument('<statement>', 'what you believe')
    .option('--confidence <band>', `${BANDS.join(', ')} (default low)`)
    .option('--falsifier <text>', 'what would show it is wrong')
    .option('--review-trigger <text>', 'what should make you look at it again')
    .action(async (id, statement, options) => {
      const body = { statement };
      const c = band(options.confidence, '--confidence', BANDS);
      if (c) body.confidence = c;
      if (typeof options.falsifier === 'string' && options.falsifier.trim()) body.falsifier = options.falsifier.trim();
      if (typeof options.reviewTrigger === 'string' && options.reviewTrigger.trim()) body.review_trigger = options.reviewTrigger.trim();
      const data = await postTo(vctx, 'intel.hypothesisAdd', id, body, `add hypothesis on ${id}`);
      if (isJson(program)) return printJson(data);
      const h = (data && data.hypothesis) || {};
      announce('quox', `hypothesis ${h.id || '?'} added`, { result: `${h.status || 'open'} · ${h.confidence || '?'}` });
      console.log(`Hypothesis ${h.id || '?'} is ${h.status || 'open'}, confidence ${h.confidence || '?'}.`);
      return undefined;
    });
  hyp
    .command('reassess')
    .description('Reassess a hypothesis: set its status or confidence with a reason (evidence and history are kept)')
    .argument('<hypothesis>', 'hypothesis id')
    .option('--status <status>', STATUSES.join(', '))
    .option('--confidence <band>', BANDS.join(', '))
    .option('--why <text>', 'the reason, kept in the history')
    .action(async (id, options) => {
      const status = band(options.status, '--status', STATUSES);
      const confidence = band(options.confidence, '--confidence', BANDS);
      if (!status && !confidence) throw new QuoxError('reassess needs --status or --confidence');
      const reason = need(options.why, '--why', 'it is kept in the hypothesis history');
      const data = await postTo(vctx, 'intel.hypothesisReassess', id, { ...(status ? { status } : {}), ...(confidence ? { confidence } : {}), reason }, `reassess hypothesis ${id}`);
      if (isJson(program)) return printJson(data);
      const h = (data && data.hypothesis) || {};
      announce('quox', `hypothesis ${id} reassessed`, { result: `${h.status || '?'} · ${h.confidence || '?'}` });
      console.log(`Hypothesis ${id} is now ${h.status || '?'}, confidence ${h.confidence || '?'}.`);
      return undefined;
    });

  const ev = intel.command('evidence').description('Evidence for or against a hypothesis');
  ev
    .command('add')
    .description('Add evidence for or against a hypothesis. Contradicting evidence lowers confidence a band; nothing is deleted')
    .argument('<hypothesis>', 'hypothesis id')
    .option('--supports', 'the evidence supports the hypothesis')
    .option('--contradicts', 'the evidence contradicts the hypothesis')
    .option('--ref <kind:ref>', `the evidence: ${REF_KINDS.join(', ')} (e.g. research_read:rr_1, url:https://...)`)
    .option('--excerpt <text>', 'the quoted passage from the source')
    .action(async (id, options) => {
      if (!!options.supports === !!options.contradicts) throw new QuoxError('evidence add needs exactly one of --supports or --contradicts');
      const ref = parseRef(need(options.ref, '--ref', 'the evidence as kind:ref'), '--ref');
      const body = { ...ref, stance: options.supports ? 'supports' : 'contradicts' };
      if (typeof options.excerpt === 'string' && options.excerpt.trim()) body.excerpt = options.excerpt;
      const data = await postTo(vctx, 'intel.evidenceAdd', id, body, `add evidence to ${id}`);
      if (isJson(program)) return printJson(data);
      const h = (data && data.hypothesis) || {};
      announce('quox', `evidence ${body.stance} ${id}`, { result: `${h.status || '?'} · ${h.confidence || '?'}` });
      console.log(`Evidence added. Hypothesis ${id} is ${h.status || '?'}, confidence ${h.confidence || '?'}.`);
      return undefined;
    });

  intel
    .command('predict')
    .description('Record a prediction about a target with a due time, to score later with resolve')
    .argument('<target>', 'watch target id')
    .argument('<statement>', 'what you expect to happen')
    .option('--due <iso>', 'when it should have happened by')
    .option('--hypothesis <id>', 'the hypothesis it tests')
    .action(async (id, statement, options) => {
      const due = isoTime(need(options.due, '--due', 'when it should have happened by (ISO time)'), '--due');
      const body = { statement, due_at: due, ...(options.hypothesis ? { hypothesis_id: String(options.hypothesis) } : {}) };
      const data = await postTo(vctx, 'intel.predict', id, body, `predict on ${id}`);
      if (isJson(program)) return printJson(data);
      const p = (data && data.prediction) || {};
      announce('quox', `prediction ${p.id || '?'} recorded`, { result: `due ${day(p.due_at) || due}` });
      console.log(`Prediction ${p.id || '?'} recorded, due ${day(p.due_at) || due}.`);
      return undefined;
    });

  intel
    .command('resolve')
    .description('Score a prediction once: right, wrong or cannot_determine')
    .argument('<prediction>', 'prediction id')
    .option('--outcome <outcome>', OUTCOMES.join(', '))
    .option('--why <text>', 'the reason, kept with the prediction')
    .action(async (id, options) => {
      const outcome = band(options.outcome, '--outcome', OUTCOMES);
      if (!outcome) throw new QuoxError(`--outcome is required: one of ${OUTCOMES.join(', ')}`);
      const reason = need(options.why, '--why', 'it is kept with the prediction');
      const data = await postTo(vctx, 'intel.resolve', id, { outcome, reason }, `resolve prediction ${id}`);
      if (isJson(program)) return printJson(data);
      const p = (data && data.prediction) || {};
      announce('quox', `prediction ${id} resolved`, { result: p.outcome || outcome });
      console.log(`Prediction ${id} resolved: ${p.outcome || outcome}.`);
      return undefined;
    });

  intel
    .command('withdraw')
    .description('Undo an intel add: withdraw a target, state, hypothesis, evidence or prediction. The record is kept and marked withdrawn with your reason, and no longer shows or counts. Only whoever added it, or an org owner or admin, can withdraw it')
    .argument('<kind>', WITHDRAW_KINDS.join(', '))
    .argument('<id>', 'the id of the record to withdraw (shown by quox intel show)')
    .option('--why <text>', 'why you are taking it back, kept with the withdrawal')
    .action(async (kind, id, options) => {
      if (!WITHDRAW_KINDS.includes(kind)) throw new QuoxError(`kind must be one of ${WITHDRAW_KINDS.join(', ')}`);
      const reason = need(options.why, '--why', 'it is kept with the withdrawal');
      const data = await postTo(vctx, WITHDRAW_ENDPOINTS[kind], id, { reason }, `withdraw ${kind} ${id}`);
      if (isJson(program)) return printJson(data);
      const w = (data && data.withdrawal) || {};
      announce('quox', `${kind} ${id} withdrawn`, { result: w.id || '?' });
      console.log(`Withdrew ${kind} ${id} (${w.id || '?'}). It is kept, marked withdrawn, and no longer shows or counts.`);
      return undefined;
    });
}
