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
 *   variables                                          the org's variable catalogue (name, type, unit, currency)
 *   variable define <name> --type number|money|text|bool [--unit] [--currency]
 *                                                      define a variable once for every target (never edited)
 *   compare [--kind <kind>] [--vars a,b] [--json]      the matrix: rows = targets (your self row first), cols =
 *                                                      variables, each cell the newest value with last-seen and source
 *   source add <target> <url> --var <name> [--near <text>]
 *                                                      watch a public page for one variable (the host must be on the
 *                                                      org's trusted research list: quox research domains add <host>)
 *   source list [--target <id>]                        the watched sources, with the last saved copy
 *   source remove <source> --why                       stop watching (kept, marked removed)
 *   refresh <target>                                   read every watched source now through the governed web reader:
 *                                                      each value is recorded citing the research read, the page text
 *                                                      is kept as a saved copy, a changed value is a change event
 *   snapshot <id>                                      one saved copy: the page text that was read
 *   changes [--target <id>]                            change events, newest first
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

// `self` is your own org (one per org), so compare has an "us" row.
const KINDS = ['competitor', 'supplier', 'market', 'other', 'self'];
const VALUE_TYPES = ['number', 'money', 'text', 'bool'];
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

// One matrix cell for the table: the value, and for numbers and money the difference from your own row.
function cellText(c, v) {
  if (!c) return '-';
  let t = c.value === null || c.value === undefined ? String(c.raw ?? '') : (typeof c.value === 'boolean' ? (c.value ? 'yes' : 'no') : String(c.value));
  if (typeof c.delta_vs_self === 'number' && (v.type === 'number' || v.type === 'money')) t += ` (${c.delta_vs_self > 0 ? '+' : ''}${c.delta_vs_self} vs us)`;
  return t;
}
const varHeader = (v) => {
  const what = [v.currency, v.unit].filter(Boolean).join(' ');
  return what ? `${v.name} (${what})` : v.name;
};

export function printMatrix(data) {
  const vars = data.variables || [];
  const rows = data.rows || [];
  if (!rows.length) { console.log('No watch targets to compare. Add one with quox intel add-target (use --kind self for your own org).'); return; }
  if (!vars.length) { console.log('Nothing observed yet. Define a variable with quox intel variable define, then record values with quox intel observe.'); return; }
  const keys = vars.map((_, i) => `v${i}`);
  formatOutput({
    columns: ['target', ...keys],
    headers: ['Target', ...vars.map(varHeader)],
    rows: rows.map((r) => {
      const out = { target: `${r.target.name}${r.target.kind === 'self' ? ' (us)' : ''}` };
      vars.forEach((v, i) => { out[keys[i]] = cellText(r.cells[v.name], v); });
      return out;
    }),
  }, { raw: data });
  if (!data.self_target_id) console.log('\nNo self row yet: add your own org with quox intel add-target --kind self --name <your name> to see differences.');
  console.log('\nLast seen and source per cell:');
  for (const r of rows) {
    for (const v of vars) {
      const c = r.cells[v.name];
      if (!c) continue;
      const src = (c.sources || []).map((e) => `${e.kind}:${e.ref}`).join(', ') || 'no source given';
      console.log(`  ${r.target.name} · ${v.name}: ${cellText(c, v)}  seen ${day(c.observed_at)}  [${src}]`);
    }
  }
}

export function registerIntelCommands(program, ctx) {
  const { client, auth } = ctx;
  const vctx = { client, auth };

  const intel = program
    .command('intel')
    .alias('rivals')
    .description('QuoxRivals (also `quox rivals`): the intelligence model of what your org watches (competitors, suppliers, markets): tracked variables, hypotheses with evidence for and against, predictions');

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
    .command('variables')
    .description('List your org\'s variable catalogue: each variable\'s type (number, money, text, bool), unit and currency')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('intel.variables');
      const data = await client.get(ep.path, { service: ep.service });
      if (isJson(program)) return printJson(data);
      const rows = (data && data.variables) || [];
      formatOutput({
        columns: ['id', 'name', 'type', 'unit', 'currency', 'created'],
        headers: ['ID', 'Name', 'Type', 'Unit', 'Currency', 'Created'],
        rows: rows.map((r) => ({ ...r, unit: r.unit || '', currency: r.currency || '', created: day(r.created_at) })),
      }, { raw: rows, quietColumn: 'name', emptyMessage: 'No variables defined yet. Untyped observations compare as text; define one with quox intel variable define.' });
      return undefined;
    });

  const variable = intel.command('variable').description('The org\'s variable catalogue: define a typed variable shared by every target');
  variable
    .command('define')
    .description('Define a variable once for every target, with its type (number, money, text, bool), unit and, for money, currency. A definition is never edited')
    .argument('<name>', 'the variable name, e.g. monthly_price')
    .option('--type <type>', VALUE_TYPES.join(', '))
    .option('--unit <unit>', 'what it counts or per what, e.g. devices or per month')
    .option('--currency <code>', 'for money: a three-letter ISO code, e.g. USD')
    .action(async (name, options) => {
      const type = band(options.type, '--type', VALUE_TYPES);
      if (!type) throw new QuoxError(`--type is required: one of ${VALUE_TYPES.join(', ')}`);
      if (type === 'money' && !(typeof options.currency === 'string' && options.currency.trim())) throw new QuoxError('--currency is required for a money variable (e.g. USD)');
      const body = { name, type };
      if (typeof options.unit === 'string' && options.unit.trim()) body.unit = options.unit.trim();
      if (typeof options.currency === 'string' && options.currency.trim()) body.currency = options.currency.trim().toUpperCase();
      const data = await postTo(vctx, 'intel.variableDefine', null, body, `define variable ${name}`);
      if (isJson(program)) return printJson(data);
      const v = (data && data.variable) || {};
      announce('quox', `variable ${v.name || name} defined`, { result: [v.type || type, v.currency, v.unit].filter(Boolean).join(' · ') });
      console.log(`Defined ${v.name || name} as ${v.type || type}${v.currency ? ` in ${v.currency}` : ''}${v.unit ? ` (${v.unit})` : ''}.`);
      return undefined;
    });

  intel
    .command('compare')
    .description('Compare your watch targets side by side: rows are targets (your own self row first), columns are variables, each cell the newest value with when it was last seen and its source')
    .option('--kind <kind>', `only targets of this kind (your self row is always included): ${KINDS.join(', ')}`)
    .option('--vars <names>', 'only these variables, comma separated, in this order')
    .option('--json', 'print the matrix as JSON')
    .action(async (options) => {
      auth.requireAuth();
      band(options.kind, '--kind', KINDS);
      const query = {};
      if (options.kind) query.kind = options.kind;
      if (typeof options.vars === 'string') {
        const names = options.vars.split(',').map((v) => v.trim()).filter(Boolean);
        if (!names.length) throw new QuoxError('--vars needs at least one variable name');
        query.vars = names.join(',');
      }
      const ep = resolveEndpoint('intel.compare');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (options.json || isJson(program)) return printJson(data);
      printMatrix(data || {});
      return undefined;
    });

  const source = intel.command('source').description('Watched sources: public pages a target\'s value is read from on refresh');
  source
    .command('add')
    .description('Watch a public page for one catalogued variable of a target. The host must be on your org\'s trusted research list (quox research domains add <host>)')
    .argument('<target>', 'watch target id')
    .argument('<url>', 'the public http(s) page, e.g. a pricing page')
    .option('--var <name>', 'the catalogued variable the page gives (quox intel variables)')
    .option('--near <text>', 'text on the page the value follows, e.g. "Monthly plan"')
    .action(async (id, url, options) => {
      const variable = need(options.var, '--var', 'the catalogued variable this page gives');
      if (!/^https?:\/\//i.test(String(url || '').trim())) throw new QuoxError('<url> must be an http(s) url');
      const body = { url: String(url).trim(), variable };
      if (typeof options.near === 'string' && options.near.trim()) body.anchor = options.near.trim();
      const data = await postTo(vctx, 'intel.sourceAdd', id, body, `watch ${body.url} on ${id}`);
      if (isJson(program)) return printJson(data);
      const s = (data && data.source) || {};
      announce('quox', `source ${s.id || '?'} added`, { result: `${s.variable || variable} · ${s.url || body.url}` });
      console.log(`Watching ${s.url || body.url} for ${s.variable || variable} on ${id} as ${s.id || '?'}. Read it now with quox intel refresh ${id}.`);
      return undefined;
    });
  source
    .command('list')
    .description('List watched sources (all, or one target\'s), with when each was last read')
    .option('--target <id>', 'only this watch target')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('intel.sources');
      const data = await client.get(ep.path, { service: ep.service, query: options.target ? { target: String(options.target) } : {} });
      if (isJson(program)) return printJson(data);
      const rows = (data && data.sources) || [];
      formatOutput({
        columns: ['id', 'target_id', 'variable', 'url', 'anchor', 'last_read'],
        headers: ['ID', 'Target', 'Variable', 'URL', 'Near', 'Last read'],
        rows: rows.map((r) => ({ ...r, anchor: r.anchor || '', last_read: r.last_snapshot ? `${day(r.last_snapshot.fetched_at)} (${r.last_snapshot.id})` : 'never' })),
      }, { raw: rows, quietColumn: 'id', emptyMessage: 'No watched sources. Add one with quox intel source add <target> <url> --var <name>.' });
      return undefined;
    });
  source
    .command('remove')
    .description('Stop watching a source. It is kept, marked removed with your reason; its saved copies and values stay. Only whoever added it, or an org owner or admin')
    .argument('<source>', 'source id (quox intel source list)')
    .option('--why <text>', 'why you are removing it, kept with the removal')
    .action(async (id, options) => {
      const reason = need(options.why, '--why', 'it is kept with the removal');
      const data = await postTo(vctx, 'intel.sourceRemove', id, { reason }, `remove source ${id}`);
      if (isJson(program)) return printJson(data);
      const r = (data && data.removal) || {};
      announce('quox', `source ${id} removed`, { result: r.id || '?' });
      console.log(`Stopped watching ${id} (${r.id || '?'}).`);
      return undefined;
    });

  intel
    .command('refresh')
    .description('Read every watched source of a target now through the governed web reader: each value is recorded citing the research read, the page text is kept as a saved copy, and a changed value is recorded as a change event')
    .argument('<target>', 'watch target id')
    .action(async (id) => {
      const data = await postTo(vctx, 'intel.refresh', id, {}, `refresh ${id}`);
      if (isJson(program)) return printJson(data);
      const results = (data && data.results) || [];
      const c = (data && data.counts) || {};
      if (!results.length) {
        console.log(`No watched sources on ${id}, so nothing was read. Add one with quox intel source add ${id} <url> --var <name>.`);
        return undefined;
      }
      for (const r of results) {
        const where = `${r.variable} from ${r.url}`;
        if (r.status === 'changed') console.log(`  changed    ${where}: ${r.previous_value} -> ${r.value}  [research_read:${r.research_read_id}, copy ${r.snapshot_id}, change ${r.change_id}]`);
        else if (r.status === 'recorded' || r.status === 'unchanged') console.log(`  ${r.status.padEnd(10)} ${where}: ${r.value}  [research_read:${r.research_read_id}, copy ${r.snapshot_id}]`);
        else if (r.status === 'not_found') console.log(`  not found  ${where}: ${r.reason} (page saved as ${r.snapshot_id})`);
        else console.log(`  ${r.status.padEnd(10)} ${where}: ${r.reason || r.error}`);
      }
      const bad = (c.refused || 0) + (c.failed || 0);
      const summary = ['recorded', 'unchanged', 'changed', 'not_found', 'refused', 'failed'].filter((k) => c[k]).map((k) => `${c[k]} ${k.replace('_', ' ')}`).join(', ');
      if (bad) {
        announceFailure('quox', `refresh ${id}`, new QuoxError(summary));
        process.exitCode = 1;
      } else {
        announce('quox', `refreshed ${id}`, { result: summary });
      }
      return undefined;
    });

  intel
    .command('snapshot')
    .description('Show one saved copy: the page text the governed web reader returned for a refresh, with its research read and content hash')
    .argument('<id>', 'snapshot id (from quox intel refresh or source list)')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('intel.snapshot', { id });
      const data = await client.get(ep.path, { service: ep.service });
      if (isJson(program)) return printJson(data);
      const s = (data && data.snapshot) || {};
      formatDetail({ id: s.id, url: s.url, final_url: s.final_url || '', title: s.title || '', fetched: day(s.fetched_at), research_read: s.research_read_id, content_hash: s.content_hash, truncated: s.truncated ? 'yes' : 'no' }, { title: 'Saved copy' });
      console.log('');
      if (s.content_pruned) {
        console.log(`This copy's text was pruned: only the newest ${s.copies_kept || 'few'} versions of a source's page keep their text. The research read and content hash above still cite what was read.`);
      } else console.log(s.content || '');
      return undefined;
    });

  intel
    .command('changes')
    .description('List recorded value changes (a refresh that read a different value than before), newest first')
    .option('--target <id>', 'only this watch target')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('intel.changes');
      const data = await client.get(ep.path, { service: ep.service, query: options.target ? { target: String(options.target) } : {} });
      if (isJson(program)) return printJson(data);
      const rows = (data && data.changes) || [];
      formatOutput({
        columns: ['at', 'target_id', 'variable', 'from_value', 'to_value', 'snapshot_id'],
        headers: ['When', 'Target', 'Variable', 'From', 'To', 'Saved copy'],
        rows: rows.map((r) => ({ ...r, at: day(r.at), snapshot_id: r.snapshot_id || '' })),
      }, { raw: rows, quietColumn: 'at', emptyMessage: 'No changes recorded yet.' });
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
