/**
 * QuoxProposals opportunities (QINTEL-R2): `quox opportunities` (alias `quox opp`).
 *
 *   list [--status]            the org's opportunities, newest first
 *   show <id>                  one opportunity, its assessment and its full history
 *   score <id> --confidence ... --why   assessment bands (low|medium|high; horizon now|next|later), each independent
 *   qualify | investigate | reject | reassess <id> --why
 *   defer <id> [--until] --why
 *   merge <id> --into <id> --why        the duplicate is kept as merged; the target gains its provenance
 *   promote <id> --why                  a person with an owner or admin role only; records the selection and
 *                                       creates NO proposal
 *   mine [--source signal|seo|investigations] [--dry-run]
 *                                       QINTEL-R2 slice 2: turn producer observations into `discovered` candidates only
 *                                       (owner or admin). Same source is never filed twice; a look-alike gets its own
 *                                       row plus a merge suggestion; weak evidence is skipped. Never scores or proposes
 *
 * Each verb maps 1:1 to a collector route under /api/v1/opportunities (services/collector/lib/proposals/routes.js).
 * The server picks the org and the actor from the token: nothing here sends status, identity or org. A refusal (409
 * illegal transition, 422 needs_evidence / needs_research, 403, 404) comes back as an error with its status and is
 * never printed as data.
 */

import { formatOutput, formatDetail } from '../core/output.js';
import { QuoxError } from '../core/errors.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { announce, announceFailure } from '../core/announce.js';

const STATUSES = ['discovered', 'qualifying', 'qualified', 'investigate', 'deferred', 'rejected', 'merged', 'promoted', 'archived'];
const BANDS = ['low', 'medium', 'high'];
const HORIZONS = ['now', 'next', 'later'];
// CLI flag -> the server's dimension name, and the bands it accepts.
const SCORE_FLAGS = [
  ['confidence', 'confidence', BANDS, 'how strong the evidence is'],
  ['value', 'potential_value', BANDS, 'how much it is worth if true'],
  ['fit', 'strategic_fit', BANDS, 'how well it fits where we are going'],
  ['effort', 'effort', BANDS, 'how much work it takes'],
  ['cost', 'cost', BANDS, 'how much it costs'],
  ['risk', 'risk', BANDS, 'how much could go wrong'],
  ['urgency', 'urgency', BANDS, 'how soon it matters'],
  ['reversibility', 'reversibility', BANDS, 'how easily it can be undone'],
  ['horizon', 'horizon', HORIZONS, 'when it belongs'],
];

const isJson = (program) => program.opts().output === 'json';
const printJson = (data) => console.log(JSON.stringify(data, null, 2));
const when = (ms) => (ms ? new Date(Number(ms)).toISOString() : '');

function whyOf(options) {
  const why = typeof options.why === 'string' ? options.why.trim() : '';
  if (!why) throw new QuoxError('--why "<reason>" is required: it is kept in the opportunity history');
  return why;
}

// Top-level helper with no default parameters, so the leaf-method scan (cli/scripts/export-leaf-methods.mjs) sees the
// POST. Announces once: success inline, failure here.
async function postVerb(ctx, id, verb, body) {
  const { client, auth, program } = ctx;
  auth.requireAuth();
  const ep = resolveEndpoint(`opportunities.${verb}`, { id });
  let data;
  try {
    data = await client.post(ep.path, { service: ep.service, body });
  } catch (err) {
    announceFailure('quox', `${verb} opportunity ${id}`, err);
    throw err;
  }
  if (isJson(program)) return printJson(data);
  const o = (data && data.opportunity) || {};
  announce('quox', `opportunity ${id} ${verb}`, { result: `${o.status || '?'}${o.merged_into ? ` · into ${o.merged_into}` : ''}` });
  console.log(`Opportunity ${o.id || id} is now ${o.status || '?'}${o.merged_into ? `, merged into ${o.merged_into}` : ''}.`);
  if (verb === 'promote') console.log('Promote records the selection only. No proposal was created; file one with quox proposals create if it should be decided.');
  return undefined;
}

const MINE_SOURCES = ['signal', 'seo', 'investigations'];

// Top-level for the leaf-method scan, like postVerb. A non-2xx (403, 502 sources_unavailable) is thrown, never printed
// as counts; a source that failed inside a 200 is named, distinct from a source that was empty.
async function postMine(ctx, body) {
  const { client, auth, program } = ctx;
  auth.requireAuth();
  const ep = resolveEndpoint('opportunities.mine');
  let data;
  try {
    data = await client.post(ep.path, { service: ep.service, body });
  } catch (err) {
    announceFailure('quox', 'mine opportunities', err);
    throw err;
  }
  if (isJson(program)) return printJson(data);
  const c = (data && data.counts) || {};
  const dry = !!(data && data.dry_run);
  announce('quox', dry ? 'mine opportunities (dry run)' : 'mine opportunities', { result: `${c.created ?? 0} new · ${c.duplicate ?? 0} already known · ${c.skipped_weak_evidence ?? 0} weak` });
  console.log(`${dry ? 'Dry run, nothing written. Would create' : 'Created'} ${c.created ?? 0} discovered candidate(s) from ${c.scanned ?? 0} observation(s).`);
  console.log(`  already known (same source): ${c.duplicate ?? 0}`);
  console.log(`  look like another one (merge suggested, not merged): ${c.merge_suggested ?? 0}`);
  console.log(`  skipped for weak evidence: ${c.skipped_weak_evidence ?? 0}`);
  if (c.invalid) console.log(`  unreadable observations: ${c.invalid}`);
  if (c.failed) console.log(`  failed to write: ${c.failed}`);
  for (const [name, s] of Object.entries((data && data.sources) || {})) {
    console.log(s && s.ok ? `  ${name}: read, ${s.scanned} observation(s)` : `  ${name}: COULD NOT BE READ (${(s && s.error) || 'unknown error'}); nothing from it was mined`);
  }
  if (!dry && c.created) console.log('Candidates are discovered only: score them with quox opportunities score, and a person promotes.');
  return undefined;
}

export function registerOpportunitiesCommands(program, ctx) {
  const { client, auth } = ctx;
  const vctx = { client, auth, program };

  const opp = program
    .command('opportunities')
    .alias('opp')
    .description('Opportunities found by agents and people: list, show with history, score, qualify, investigate, defer, reject, reassess, merge and promote');

  opp
    .command('list')
    .description('List opportunities in your org (newest first)')
    .option('--status <status>', `only this status: ${STATUSES.join(', ')}`)
    .action(async (options) => {
      auth.requireAuth();
      if (options.status && !STATUSES.includes(options.status)) throw new QuoxError(`--status must be one of ${STATUSES.join(', ')}`);
      const ep = resolveEndpoint('opportunities.list');
      const data = await client.get(ep.path, { service: ep.service, query: options.status ? { status: options.status } : {} });
      if (isJson(program)) return printJson(data);
      const rows = (data && data.opportunities) || [];
      formatOutput({
        columns: ['id', 'status', 'summary', 'confidence', 'value', 'source_ref', 'created'],
        headers: ['ID', 'Status', 'What', 'Confidence', 'Value', 'Source', 'Created'],
        rows: rows.map((r) => {
          const d = (r.assessment && r.assessment.dimensions) || {};
          return { ...r, confidence: d.confidence || '', value: d.potential_value || '', source_ref: r.source_ref || '', created: when(r.created_at) };
        }),
      }, { raw: rows, quietColumn: 'id' });
      return undefined;
    });

  opp
    .command('show')
    .description('Show one opportunity: its status, assessment, evidence and full history')
    .argument('<id>', 'opportunity id')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('opportunities.get', { id });
      const data = await client.get(ep.path, { service: ep.service });
      if (isJson(program)) return printJson(data);
      const o = (data && data.opportunity) || {};
      const a = o.assessment || {};
      formatDetail({
        id: o.id,
        status: o.status,
        summary: o.summary,
        source_ref: o.source_ref || '',
        ...(o.merged_into ? { merged_into: o.merged_into } : {}),
        ...(o.defer_until ? { deferred_until: when(o.defer_until) } : {}),
        ...Object.fromEntries(SCORE_FLAGS.map(([, dim]) => [dim, (a.dimensions && a.dimensions[dim]) || 'unset'])),
        rationale: a.rationale || '',
      }, { title: 'Opportunity' });
      if (o.evidence) console.log(`Evidence: ${JSON.stringify(o.evidence)}`);
      // quox#1959: the store's own promote rule, the same check chat reads, so the CLI says it too.
      const pc = data && data.promote_check;
      if (pc && typeof pc.would_go_through === 'boolean') {
        console.log(`Promote: ${pc.would_go_through ? 'would go through' : 'would not go through'}${pc.reason ? ` (${pc.reason})` : ''}`);
      }
      const events = (data && data.events) || [];
      console.log('History:');
      for (const e of events) {
        const p = e.payload || {};
        const why = p.reason || p.rationale || '';
        const moved = e.from_status === e.to_status ? (e.to_status || '') : `${e.from_status || '-'} -> ${e.to_status || '-'}`;
        console.log(`  ${when(e.created_at)}  ${e.verb}  ${moved}  by ${e.actor_kind} ${e.actor_user_id}${why ? `  "${why}"` : ''}`);
      }
      return undefined;
    });

  const score = opp
    .command('score')
    .description('Set assessment bands (low, medium or high; horizon now, next or later). Each dimension is independent')
    .argument('<id>', 'opportunity id');
  for (const [flag, , allowed, help] of SCORE_FLAGS) score.option(`--${flag} <band>`, `${help}: ${allowed.join(', ')}`);
  score
    .option('--why <text>', 'the rationale, kept in the history')
    .action((id, options) => {
      const dimensions = {};
      for (const [flag, dim, allowed] of SCORE_FLAGS) {
        if (options[flag] === undefined) continue;
        if (!allowed.includes(options[flag])) throw new QuoxError(`--${flag} must be one of ${allowed.join(', ')} (bands, not numbers)`);
        dimensions[dim] = options[flag];
      }
      const rationale = typeof options.why === 'string' ? options.why.trim() : '';
      if (!Object.keys(dimensions).length && !rationale) throw new QuoxError('score needs at least one band (e.g. --confidence medium) or --why');
      return postVerb(vctx, id, 'score', { dimensions, ...(rationale ? { rationale } : {}) });
    });

  const simple = [
    ['qualify', 'Mark it qualified (refused when it has no evidence and no source)'],
    ['investigate', 'Mark it for investigation (for a low-confidence, high-upside opportunity); records the reason, opens no research itself'],
    ['reject', 'Reject it'],
    ['reassess', 'Send a qualified, deferred or investigated opportunity back to qualifying'],
    ['promote', 'Select it (a person with an owner or admin role only; needs medium or high confidence). Creates no proposal'],
  ];
  for (const [verb, description] of simple) {
    opp
      .command(verb)
      .description(description)
      .argument('<id>', 'opportunity id')
      .option('--why <text>', 'the reason, kept in the history')
      .action((id, options) => postVerb(vctx, id, verb, { reason: whyOf(options) }));
  }

  opp
    .command('defer')
    .description('Put it aside, optionally until a time')
    .argument('<id>', 'opportunity id')
    .option('--until <iso>', 'when to look at it again (ISO time)')
    .option('--why <text>', 'the reason, kept in the history')
    .action((id, options) => {
      if (options.until !== undefined && !Number.isFinite(Date.parse(String(options.until)))) {
        throw new QuoxError('--until must be an ISO time, e.g. 2026-12-01T09:00:00Z');
      }
      const reason = whyOf(options);
      return postVerb(vctx, id, 'defer', { ...(options.until !== undefined ? { until: String(options.until) } : {}), reason });
    });

  opp
    .command('merge')
    .description('Merge a duplicate into another opportunity: both are kept, the target gains its evidence as provenance')
    .argument('<id>', 'the duplicate opportunity id')
    .option('--into <id>', 'the opportunity it merges into')
    .option('--why <text>', 'the reason, kept in the history')
    .action((id, options) => {
      const into = typeof options.into === 'string' ? options.into.trim() : '';
      if (!into) throw new QuoxError('--into <id> is required: the opportunity this one merges into');
      return postVerb(vctx, id, 'merge', { into, reason: whyOf(options) });
    });

  opp
    .command('mine')
    .description('Mine QuoxSignal items, QuoxSEO issues and investigations into discovered candidates (owner or admin). Never scores, promotes or proposes')
    .option('--source <source>', `only this source: ${MINE_SOURCES.join(', ')}`)
    .option('--dry-run', 'report what would be created, write nothing')
    .action((options) => {
      if (options.source !== undefined && !MINE_SOURCES.includes(options.source)) throw new QuoxError(`--source must be one of ${MINE_SOURCES.join(', ')}`);
      return postMine(vctx, { ...(options.source ? { source: options.source } : {}), ...(options.dryRun ? { dry_run: true } : {}) });
    });
}
