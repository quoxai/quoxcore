/**
 * ContentQ commands (stream CO, P3; plugin `contentq`, drafting also needs a `brandq` brand).
 *
 *   quox content draft [--brand b] --format x|linkedin|blog|newsletter --brief "..." [--ingredient "..."]
 *                      [--audience a] [--channel c] [--thread] [--json]
 *   quox content draft --brief-id <id> [--format f] [--brief "extra direction"] ...   (CO-P3b: from a stored brief)
 *   quox content brief <topic> [--brand b] [--format f] [--channel c] [--audience a] [--ingredient "..."]
 *                      [--keywords k1,k2] [--length short|medium|long] [--cta "..."] [--json]   (CO-P3b; no model call)
 *   quox content briefs [--limit n] [--json]
 *   quox content drafts [--brand b] [--format f] [--limit n] [--json]
 *   quox content show <draftId> [--json]     (body, then the receipt summary)
 *   quox content edit <draftId> --file <path>|- [--title t] --reason "..."
 *   quox content discard <draftId>
 *
 * CO-P4 (docs/CONTENTQ_P4_CONTRACT.md), the governed queue:
 *   quox content queue <draftId> --channel x|blog [--pillar p] [--at <ISO|HH:MM|+2h|"tomorrow 9am">]
 *   quox content slots [--status s] [--json]
 *   quox content approve <slotId>              (your own direct approval: no card)
 *   quox content schedule <slotId> --at <time>
 *   quox content cancel <slotId>
 *   quox content grants list | grant --brand b --channel c --pillar p | revoke <grantId>   (owner/admin)
 *
 * Everything is server-side and org-scoped on the collector (/api/v1/content/drafts); the
 * server owns the licence checks, the model call, the brand check and the receipt. The client
 * checks only what it can before a request so a typo never costs a model call.
 *
 * Not-slop rule: a draft with no human ingredient is still made, but the CLI says so and asks
 * for one (a story, a number or an opinion only the person has).
 *
 * Contract: docs/CONTENTQ_P3_CONTRACT.md. Endpoints: cli/lib/api/endpoints/content.js.
 */

import chalk from 'chalk';
import { readFileSync } from 'node:fs';
import { formatOutput } from '../core/output.js';
import { announce, announceOnFail } from '../core/announce.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { parseSendAt, AT_FORMS } from '../core/sendAt.js';

export const FORMATS = ['x', 'linkedin', 'blog', 'newsletter'];

// CO-P3b: a brief's length within its format.
export const LENGTHS = ['short', 'medium', 'long'];

export const SLOT_CHANNELS = ['x', 'blog'];
export const SLOT_STATUSES = ['queued', 'approved', 'scheduled', 'publishing', 'published', 'submitted', 'failed', 'cancelled'];

const MAX_CONTENT_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
const TOMORROW_RE = /^tomorrow\s+(\d{1,2})(?::([0-5]\d))?\s*(am|pm)?$/i;

/** --at for the queue: the slot-say forms (ISO, HH:MM, +2h) plus "tomorrow 9am" / "tomorrow 14:30". -> { ok, iso } | { ok:false, error } */
export function parseContentAt(input, now = new Date()) {
  const s = String(input == null ? '' : input).trim();
  const m = TOMORROW_RE.exec(s);
  if (m) {
    let h = Number(m[1]);
    const mi = Number(m[2] || 0);
    const ap = (m[3] || '').toLowerCase();
    if (ap && (h < 1 || h > 12)) return { ok: false, error: `--at ${s} is not a valid time` };
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (h > 23) return { ok: false, error: `--at ${s} is not a valid time` };
    const d = new Date(now instanceof Date ? now.getTime() : Number(now));
    d.setDate(d.getDate() + 1);
    d.setHours(h, mi, 0, 0);
    return { ok: true, iso: d.toISOString() };
  }
  // A content calendar plans further ahead than a slot message: an explicit ISO time may be up to a year out.
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) {
    const nowMs = now instanceof Date ? now.getTime() : Number(now);
    const ms = Date.parse(s.replace(' ', 'T'));
    if (!Number.isFinite(ms)) return { ok: false, error: `--at ${s} is not a valid time` };
    if (ms <= nowMs) return { ok: false, error: `--at ${s} is in the past` };
    if (ms - nowMs > MAX_CONTENT_AHEAD_MS) return { ok: false, error: `--at ${s} is more than a year ahead` };
    return { ok: true, iso: new Date(ms).toISOString() };
  }
  const r = parseSendAt(s, now);
  if (!r.ok && /takes/.test(r.error)) return { ok: false, error: `--at takes ${AT_FORMS}, or "tomorrow 9am"` };
  return r;
}

function slotLines(sl) {
  const out = [];
  out.push(`${sl.id}  ${sl.channel}${sl.pillar ? `  pillar ${sl.pillar}` : ''}  ${chalk.bold(sl.status)}${sl.due_at ? `  due ${sl.due_at}` : ''}`);
  out.push(chalk.dim(`draft ${sl.draft_id}  payload ${String(sl.payload_sha256 || '').slice(0, 16)}...`));
  if (sl.approved_by) out.push(`Approved by ${sl.approved_by} (${sl.approval_basis || '?'})`);
  if (sl.external_url) out.push(`Link: ${sl.external_url}`);
  if (sl.last_error) out.push(chalk.yellow(`Last error: ${sl.last_error}`));
  return out;
}

export const INGREDIENT_NUDGE = 'No human ingredient: add a story, a number or an opinion only you have, then redraft with --ingredient "..."';

async function readText(source) {
  if (source === '-') {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    return Buffer.concat(chunks).toString('utf8');
  }
  try {
    return readFileSync(source, 'utf8');
  } catch (e) {
    throw new Error(`Cannot read ${source}: ${e.code || e.message}`);
  }
}

/** The draft from a route body ({ draft } or the draft itself), with its receipt parsed. */
function draftOf(data) {
  const d = data?.draft || data || {};
  let receipt = d.receipt;
  if (!receipt && typeof d.receipt_json === 'string') {
    try { receipt = JSON.parse(d.receipt_json); } catch { receipt = null; }
  }
  return { ...d, receipt: receipt || null };
}

function costLine(m) {
  if (!m || typeof m !== 'object') return null;
  const micro = Number(m.cost_usd_micro);
  const cost = Number.isFinite(micro) ? `$${(micro / 1e6).toFixed(4)}` : 'cost unknown';
  const tokens = (m.input_tokens !== undefined || m.output_tokens !== undefined)
    ? `  (${m.input_tokens ?? '?'} in, ${m.output_tokens ?? '?'} out)` : '';
  return `Model: ${[m.provider, m.model].filter(Boolean).join(' ') || 'unknown'}  ${cost}${tokens}`;
}

/** Plain-words receipt summary: brand + revision, pass/fail per failed rule, ingredient, model + cost. */
export function receiptLines(receipt) {
  if (!receipt || typeof receipt !== 'object') return [chalk.yellow('No brand receipt on this draft.')];
  const out = [];
  const b = receipt.brand || {};
  const layers = receipt.layers || {};
  const layerBits = [layers.audience && `audience ${layers.audience}`, layers.channel && `channel ${layers.channel}`].filter(Boolean);
  out.push(`Brand: ${b.slug || b.id || '?'} revision ${b.revision ?? '?'}${b.digest ? `  ${chalk.dim(b.digest)}` : ''}${layerBits.length ? `  (${layerBits.join(', ')})` : ''}`);

  const check = receipt.check || {};
  if (check.status === 'not_checked' || typeof check.pass !== 'boolean') {
    out.push(`${chalk.yellow('NOT CHECKED')}  ${check.reason || 'the brand check did not run'}`);
  } else {
    const verdict = check.pass ? chalk.green('PASS') : chalk.red('FAIL');
    out.push(`${verdict}  ${Number(check.hardFails) || 0} hard, ${Number(check.softFails) || 0} soft${receipt.revised ? '  (revised once after a hard fail)' : ''}`);
    for (const r of (Array.isArray(check.results) ? check.results : []).filter((x) => x.status === 'fail')) {
      out.push(`  ${r.severity === 'hard' ? 'hard' : 'soft'}  ${r.ruleId}  ${r.message || ''}`);
    }
  }

  out.push(`Ingredient: ${receipt.ingredient_present ? 'yes' : 'no'}`);
  if (!receipt.ingredient_present) out.push(chalk.yellow(INGREDIENT_NUDGE));
  const c = costLine(receipt.model);
  if (c) out.push(c);
  return out;
}

function draftLines(d) {
  const out = [];
  out.push(chalk.dim(`${d.id || '?'}  ${d.format || '?'}  ${d.status || 'draft'}`));
  if (d.title) out.push(chalk.bold(d.title));
  out.push('');
  out.push(String(d.body ?? ''));
  out.push('');
  out.push(...receiptLines(d.receipt));
  return out;
}

/** CO-P3b: a stored brief in plain lines. */
function briefLines(b) {
  const out = [chalk.dim(`${b.id || '?'}  brief`), chalk.bold(String(b.topic ?? ''))];
  const bits = [
    b.brand && `Brand: ${b.brand}`, b.format && `Format: ${b.format}`, b.channel && `Channel: ${b.channel}`,
    b.audience && `Audience: ${b.audience}`, b.length && `Length: ${b.length}`,
  ].filter(Boolean);
  if (bits.length) out.push(bits.join('  '));
  if (Array.isArray(b.keywords) && b.keywords.length) out.push(`Keywords: ${b.keywords.join(', ')}`);
  if (b.cta) out.push(`Call to action: ${b.cta}`);
  out.push(`Ingredient: ${b.ingredient ? b.ingredient : 'none'}`);
  return out;
}

export function registerContentCommands(program, ctx) {
  const { client, auth } = ctx;
  const isJson = (opts) => Boolean(opts?.json) || Boolean(program.opts().json) || program.opts().output === 'json';
  const printJson = (data) => console.log(JSON.stringify(data, null, 2));

  const content = program
    .command('content')
    .description('ContentQ: on-brand drafts for X, LinkedIn, blog and newsletter, each with a brand receipt');

  // ── content draft ───────────────────────────────────────────────────────────
  content
    .command('draft')
    .description('Draft on-brand copy from a brief (and your human ingredient); saved with a brand receipt')
    .option('--brand <brand>', 'brand id or slug (default: the org default brand)')
    .option('--format <format>', `one of ${FORMATS.join(', ')}`)
    .option('--brief <text>', 'what you want written')
    .option('--ingredient <text>', 'the human ingredient: a story, number or opinion only you have')
    .option('--audience <id>', 'apply this brand audience layer')
    .option('--channel <id>', 'apply this brand channel layer')
    .option('--thread', 'for --format x: a thread of up to 6 posts')
    .option('--brief-id <id>', 'draft from a stored brief (quox content brief); --format and --brief then become optional overrides')
    .option('--json', 'print the API body')
    .action(announceOnFail('quox', (o) => `content draft ${o?.format || (o?.briefId ? `from ${o.briefId}` : '')}`.trim(), async (options) => {
      auth.requireAuth();
      const briefId = options.briefId && String(options.briefId).trim() ? String(options.briefId).trim() : null;
      if ((!briefId || options.format !== undefined) && !FORMATS.includes(options.format)) throw new Error(`--format must be one of ${FORMATS.join(', ')} (got '${options.format ?? ''}')`);
      const hasBrief = Boolean(options.brief && String(options.brief).trim());
      if (!briefId && !hasBrief) throw new Error('--brief is required (what you want written), or name a stored brief with --brief-id');
      const body = {};
      if (briefId) body.brief_id = briefId;
      if (options.brand) body.brand = options.brand;
      if (options.format !== undefined) body.format = options.format;
      if (hasBrief) body.brief = options.brief;
      if (options.ingredient && String(options.ingredient).trim()) body.ingredient = options.ingredient;
      if (options.audience) body.audience = options.audience;
      if (options.channel) body.channel = options.channel;
      if (options.thread) body.length = 'thread';
      const ep = resolveEndpoint('content.draft', {});
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJson(options)) { printJson(data); return; }
      const d = draftOf(data);
      console.log(draftLines(d).join('\n'));
      const check = d.receipt?.check;
      const verdict = typeof check?.pass === 'boolean' && check.status !== 'not_checked' ? (check.pass ? 'pass' : 'fail') : 'not checked';
      announce('quox', `content draft ${options.format || d.format || ''}`.trim(), { result: `${d.id || 'saved'} · check ${verdict}` });
    }));

  // ── content brief (CO-P3b) ──────────────────────────────────────────────────
  content
    .command('brief <topic>')
    .description('Store a structured brief (topic, brand, format, channel, audience, ingredient, keywords, length, call to action); no model call')
    .option('--brand <brand>', 'brand id or slug (default: the org default brand)')
    .option('--format <format>', `one of ${FORMATS.join(', ')}`)
    .option('--channel <id>', 'a brand channel layer (a format name here also sets the format when drafting)')
    .option('--audience <id>', 'a brand audience layer')
    .option('--ingredient <text>', 'the human ingredient: a story, number or opinion only you have')
    .option('--keywords <list>', 'comma-separated keywords to work in')
    .option('--length <length>', `one of ${LENGTHS.join(', ')}`)
    .option('--cta <text>', 'the call to action')
    .option('--json', 'print the API body')
    .action(announceOnFail('quox', () => 'content brief', async (topic, options) => {
      auth.requireAuth();
      if (!topic || !String(topic).trim()) throw new Error('A topic is required: quox content brief "what the piece is about"');
      if (options.format !== undefined && !FORMATS.includes(options.format)) throw new Error(`--format must be one of ${FORMATS.join(', ')} (got '${options.format}')`);
      if (options.length !== undefined && !LENGTHS.includes(options.length)) throw new Error(`--length must be one of ${LENGTHS.join(', ')} (got '${options.length}')`);
      const body = { topic: String(topic).trim() };
      for (const k of ['brand', 'format', 'channel', 'audience', 'ingredient', 'length', 'cta']) {
        if (options[k] !== undefined && String(options[k]).trim()) body[k] = options[k];
      }
      if (options.keywords !== undefined) {
        const kw = String(options.keywords).split(',').map((k) => k.trim()).filter(Boolean);
        if (kw.length) body.keywords = kw;
      }
      const ep = resolveEndpoint('content.brief', {});
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJson(options)) { printJson(data); return; }
      const b = data?.brief || {};
      console.log(briefLines(b).join('\n'));
      if (!b.ingredient) console.log(chalk.yellow('No human ingredient: add a story, a number or an opinion only you have (--ingredient "...") before drafting.'));
      if (b.id) console.log(`Draft it: quox content draft --brief-id ${b.id}${b.format || FORMATS.includes(b.channel) ? '' : ' --format <x|linkedin|blog|newsletter>'}`);
      announce('quox', 'content brief', { result: b.id || 'saved' });
    }));

  // ── content briefs (CO-P3b) ─────────────────────────────────────────────────
  content
    .command('briefs')
    .description('List the org briefs, newest first')
    .option('--limit <n>', 'at most n briefs')
    .option('--json', 'print the API body')
    .action(async (options) => {
      auth.requireAuth();
      const query = {};
      if (options.limit !== undefined) {
        const n = Number(options.limit);
        if (!Number.isInteger(n) || n < 1) throw new Error(`--limit must be a positive integer (got '${options.limit}')`);
        query.limit = n;
      }
      const ep = resolveEndpoint('content.briefs', {});
      const data = await client.get(ep.path, { service: ep.service, ...(Object.keys(query).length ? { query } : {}) });
      if (isJson(options)) { printJson(data); return; }
      const briefs = Array.isArray(data?.briefs) ? data.briefs : [];
      formatOutput({
        rows: briefs.map((b) => ({
          id: b.id,
          format: b.format || '-',
          ingredient: b.ingredient ? 'yes' : 'no',
          created: b.created_at || '-',
          topic: String(b.topic || '').replace(/\s+/g, ' ').slice(0, 60),
        })),
        columns: ['id', 'format', 'ingredient', 'created', 'topic'],
        headers: ['ID', 'Format', 'Ingredient', 'Created', 'Topic'],
      }, { format: program.opts().output, emptyMessage: 'No briefs. Make one with: quox content brief "what the piece is about" --ingredient "..."' });
    });

  // ── content drafts ──────────────────────────────────────────────────────────
  content
    .command('drafts')
    .description('List the org drafts, newest first')
    .option('--brand <brand>', 'only this brand (id or slug)')
    .option('--format <format>', `only this format (${FORMATS.join(', ')})`)
    .option('--limit <n>', 'at most n drafts')
    .option('--json', 'print the API body')
    .action(async (options) => {
      auth.requireAuth();
      const query = {};
      if (options.brand) query.brand = options.brand;
      if (options.format) {
        if (!FORMATS.includes(options.format)) throw new Error(`--format must be one of ${FORMATS.join(', ')} (got '${options.format}')`);
        query.format = options.format;
      }
      if (options.limit !== undefined) {
        const n = Number(options.limit);
        if (!Number.isInteger(n) || n < 1) throw new Error(`--limit must be a positive integer (got '${options.limit}')`);
        query.limit = n;
      }
      const ep = resolveEndpoint('content.drafts', {});
      const data = await client.get(ep.path, { service: ep.service, ...(Object.keys(query).length ? { query } : {}) });
      if (isJson(options)) { printJson(data); return; }
      const drafts = (Array.isArray(data?.drafts) ? data.drafts : []).map((x) => draftOf(x));
      formatOutput({
        rows: drafts.map((d) => {
          const c = d.receipt?.check;
          return {
            id: d.id,
            format: d.format || '-',
            status: d.status || '-',
            check: typeof c?.pass === 'boolean' && c.status !== 'not_checked' ? (c.pass ? 'pass' : 'fail') : 'not checked',
            ingredient: d.receipt ? (d.receipt.ingredient_present ? 'yes' : 'no') : '-',
            updated: d.updated_at || d.created_at || '-',
            preview: String(d.title || d.body || '').replace(/\s+/g, ' ').slice(0, 60),
          };
        }),
        columns: ['id', 'format', 'status', 'check', 'ingredient', 'updated', 'preview'],
        headers: ['ID', 'Format', 'Status', 'Check', 'Ingredient', 'Updated', 'Preview'],
      }, { format: program.opts().output, emptyMessage: 'No drafts. Make one with: quox content draft --format linkedin --brief "..." --ingredient "..."' });
    });

  // ── content show ────────────────────────────────────────────────────────────
  content
    .command('show <draftId>')
    .description('Show a draft: the body, then its brand receipt (brand revision, failed rules, ingredient, cost)')
    .option('--json', 'print the API body')
    .action(async (draftId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('content.show', { draftId });
      const data = await client.get(ep.path, { service: ep.service });
      if (isJson(options)) { printJson(data); return; }
      console.log(draftLines(draftOf(data)).join('\n'));
    });

  // ── content edit ────────────────────────────────────────────────────────────
  content
    .command('edit <draftId>')
    .description('Replace a draft body from a file (or - for stdin); a new revision, the brand check re-runs')
    .option('--file <path>', 'the new body (- for stdin)')
    .option('--title <title>', 'a new title (blog, newsletter)')
    .option('--reason <text>', 'why you changed it (required; kept with the revision)')
    .action(announceOnFail('quox', (id) => `content edit ${id}`, async (draftId, options) => {
      auth.requireAuth();
      if (!options.file) throw new Error('--file is required (a path, or - for stdin)');
      if (!options.reason || !String(options.reason).trim()) throw new Error('--reason is required (why you changed it)');
      const text = await readText(options.file);
      const body = { body: text };
      if (options.title !== undefined) body.title = options.title;
      body.change_reason = options.reason;
      const ep = resolveEndpoint('content.edit', { draftId });
      const data = await client.patch(ep.path, { service: ep.service, body });
      if (isJson(options)) { printJson(data); return; }
      const d = draftOf(data);
      console.log(receiptLines(d.receipt).join('\n'));
      announce('quox', `content edit ${draftId}`, { result: `revision ${d.revision ?? '?'}` });
    }));

  // ── content discard ─────────────────────────────────────────────────────────
  content
    .command('discard <draftId>')
    .description('Discard a draft (kept for the record, status discarded)')
    .action(announceOnFail('quox', (id) => `content discard ${id}`, async (draftId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('content.discard', { draftId });
      const data = await client.post(ep.path, { service: ep.service });
      if (isJson()) { printJson(data); return; }
      const d = draftOf(data);
      console.log(`${draftId} ${d.status || 'discarded'}`);
      announce('quox', `content discard ${draftId}`, { result: d.status || 'discarded' });
    }));

  // ── CO-P4: content queue ────────────────────────────────────────────────────
  content
    .command('queue <draftId>')
    .description('Queue a draft to publish on X or as a blog post (a website PR); approve it next (quox content approve)')
    .option('--channel <channel>', `one of ${SLOT_CHANNELS.join(', ')}`)
    .option('--pillar <pillar>', 'the content pillar it belongs to')
    .option('--at <time>', `when to publish: ${AT_FORMS}, or "tomorrow 9am"`)
    .option('--json', 'print the API body')
    .action(announceOnFail('quox', (id) => `content queue ${id}`, async (draftId, options) => {
      auth.requireAuth();
      if (!SLOT_CHANNELS.includes(options.channel)) throw new Error(`--channel must be one of ${SLOT_CHANNELS.join(', ')} (got '${options.channel ?? ''}')`);
      const body = { draft_id: draftId, channel: options.channel };
      if (options.pillar) body.pillar = options.pillar;
      if (options.at !== undefined) {
        const at = parseContentAt(options.at);
        if (!at.ok) throw new Error(at.error);
        body.at = at.iso;
      }
      const ep = resolveEndpoint('content.queue', {});
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJson(options)) { printJson(data); return; }
      const sl = data?.slot || {};
      console.log(slotLines(sl).join('\n'));
      console.log(`Queued, not approved. Approve it yourself with: quox content approve ${sl.id || '<slotId>'}`);
      announce('quox', `content queue ${draftId}`, { result: `${sl.id || 'queued'} · ${sl.status || 'queued'}` });
    }));

  content
    .command('slots')
    .description('List the publish queue: each slot, its status, time, approver and link')
    .option('--status <status>', `only this status (${SLOT_STATUSES.join(', ')})`)
    .option('--limit <n>', 'at most n slots')
    .option('--json', 'print the API body')
    .action(async (options) => {
      auth.requireAuth();
      const query = {};
      if (options.status) {
        if (!SLOT_STATUSES.includes(options.status)) throw new Error(`--status must be one of ${SLOT_STATUSES.join(', ')} (got '${options.status}')`);
        query.status = options.status;
      }
      if (options.limit !== undefined) {
        const n = Number(options.limit);
        if (!Number.isInteger(n) || n < 1) throw new Error(`--limit must be a positive integer (got '${options.limit}')`);
        query.limit = n;
      }
      const ep = resolveEndpoint('content.slots', {});
      const data = await client.get(ep.path, { service: ep.service, ...(Object.keys(query).length ? { query } : {}) });
      if (isJson(options)) { printJson(data); return; }
      const rows = (Array.isArray(data?.slots) ? data.slots : []).map((sl) => ({
        id: sl.id, channel: sl.channel, pillar: sl.pillar || '-', status: sl.status, due: sl.due_at || '-',
        approved: sl.approved_by ? `${sl.approved_by} (${sl.approval_basis})` : '-', link: sl.external_url || '-',
      }));
      formatOutput({
        rows,
        columns: ['id', 'channel', 'pillar', 'status', 'due', 'approved', 'link'],
        headers: ['ID', 'Channel', 'Pillar', 'Status', 'Due', 'Approved', 'Link'],
      }, { format: program.opts().output, emptyMessage: 'Nothing queued. Queue a draft with: quox content queue <draftId> --channel x' });
    });

  content
    .command('approve <slotId>')
    .description('Approve a queued slot yourself (your own direct approval; freezes the exact text)')
    .option('--json', 'print the API body')
    .action(announceOnFail('quox', (id) => `content approve ${id}`, async (slotId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('content.approve', { slotId });
      const data = await client.post(ep.path, { service: ep.service });
      if (isJson(options)) { printJson(data); return; }
      const sl = data?.slot || {};
      console.log(slotLines(sl).join('\n'));
      if (sl.status === 'approved') console.log(`Approved, not scheduled. Schedule it with: quox content schedule ${slotId} --at <time>`);
      announce('quox', `content approve ${slotId}`, { result: sl.status || 'approved' });
    }));

  content
    .command('schedule <slotId>')
    .description('Schedule (or reschedule) an approved slot')
    .option('--at <time>', `when to publish: ${AT_FORMS}, or "tomorrow 9am"`)
    .option('--json', 'print the API body')
    .action(announceOnFail('quox', (id) => `content schedule ${id}`, async (slotId, options) => {
      auth.requireAuth();
      if (options.at === undefined) throw new Error('--at is required (when to publish)');
      const at = parseContentAt(options.at);
      if (!at.ok) throw new Error(at.error);
      const ep = resolveEndpoint('content.schedule', { slotId });
      const data = await client.post(ep.path, { service: ep.service, body: { at: at.iso } });
      if (isJson(options)) { printJson(data); return; }
      const sl = data?.slot || {};
      console.log(slotLines(sl).join('\n'));
      announce('quox', `content schedule ${slotId}`, { result: `${sl.status || 'scheduled'} ${sl.due_at || ''}`.trim() });
    }));

  content
    .command('cancel <slotId>')
    .description('Cancel a queued, approved or scheduled slot')
    .option('--json', 'print the API body')
    .action(announceOnFail('quox', (id) => `content cancel ${id}`, async (slotId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('content.cancel', { slotId });
      const data = await client.post(ep.path, { service: ep.service });
      if (isJson(options)) { printJson(data); return; }
      console.log(`${slotId} ${data?.slot?.status || 'cancelled'}`);
      announce('quox', `content cancel ${slotId}`, { result: data?.slot?.status || 'cancelled' });
    }));

  const grantsCmd = content
    .command('grants')
    .description('Standing grants: publish without a card for one brand + channel + pillar (owner/admin)');

  grantsCmd
    .command('list')
    .description('List the live standing grants')
    .option('--all', 'include revoked grants')
    .option('--json', 'print the API body')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('content.grants.list', {});
      const data = await client.get(ep.path, { service: ep.service, ...(options.all ? { query: { all: 'true' } } : {}) });
      if (isJson(options)) { printJson(data); return; }
      formatOutput({
        rows: (Array.isArray(data?.grants) ? data.grants : []).map((g) => ({
          id: g.id, brand: g.brand_id, channel: g.channel, pillar: g.pillar, by: g.created_by, created: g.created_at, revoked: g.revoked_at || '-',
        })),
        columns: ['id', 'brand', 'channel', 'pillar', 'by', 'created', 'revoked'],
        headers: ['ID', 'Brand', 'Channel', 'Pillar', 'By', 'Created', 'Revoked'],
      }, { format: program.opts().output, emptyMessage: 'No standing grants: every agent publish asks for approval.' });
    });

  grantsCmd
    .command('grant')
    .description('Create a standing grant (owner/admin): agent publishes for this brand + channel + pillar skip the card, except prices, claims, failed checks and first posts')
    .option('--brand <brand>', 'brand id or slug')
    .option('--channel <channel>', `one of ${SLOT_CHANNELS.join(', ')}`)
    .option('--pillar <pillar>', 'the one pillar it covers')
    .option('--json', 'print the API body')
    .action(announceOnFail('quox', () => 'content grants grant', async (options) => {
      auth.requireAuth();
      if (!options.brand) throw new Error('--brand is required');
      if (!SLOT_CHANNELS.includes(options.channel)) throw new Error(`--channel must be one of ${SLOT_CHANNELS.join(', ')} (got '${options.channel ?? ''}')`);
      if (!options.pillar) throw new Error('--pillar is required (a grant covers exactly one pillar)');
      const ep = resolveEndpoint('content.grants.grant', {});
      const data = await client.post(ep.path, { service: ep.service, body: { brand: options.brand, channel: options.channel, pillar: options.pillar } });
      if (isJson(options)) { printJson(data); return; }
      const g = data?.grant || {};
      console.log(`${g.id || '?'}  ${g.brand_id || options.brand}  ${g.channel || options.channel}  pillar ${g.pillar || options.pillar}`);
      announce('quox', 'content grants grant', { result: g.id || 'granted' });
    }));

  grantsCmd
    .command('revoke <grantId>')
    .description('Revoke a standing grant (owner/admin)')
    .action(announceOnFail('quox', (id) => `content grants revoke ${id}`, async (grantId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('content.grants.revoke', { grantId });
      const data = await client.post(ep.path, { service: ep.service });
      if (isJson()) { printJson(data); return; }
      console.log(`${grantId} revoked ${data?.grant?.revoked_at || ''}`.trim());
      announce('quox', `content grants revoke ${grantId}`, { result: 'revoked' });
    }));
}
