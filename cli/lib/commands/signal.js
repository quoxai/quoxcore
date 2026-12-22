/**
 * `quox signal`: QuoxSignal from the terminal (QINTEL-SIGNAL-CLI).
 *
 * Rung 1 of the ladder for QuoxSignal: sources, items (with lens scores), ideas, stats and settings.
 * The writes are `sources add` (follow a source, quox#2043: POST /api/v1/signal/sources) and `sources remove`
 * (stop following one: DELETE /api/v1/signal/sources/:id). Both are classed `write` in the quox_cli leaf
 * policy, so chat reaches them only through an approval. Deciding or handing off an idea is not a CLI verb yet.
 *
 * Every call goes through the collector proxy /api/v1/signal/* (services/collector/server.js), the
 * governed boundary that resolves the caller's org, forces it onto the upstream request and enforces
 * the 'quoxsignal' licence gate. There is no direct-to-:3108 path, deliberately.
 *
 * Signal's "proposals" are ideas drawn from an item, not the platform's decision proposals
 * (`quox proposals`), so human output calls them ideas and `signal ideas` is an alias.
 *
 * A non-2xx is never data: the client throws QuoxApiError with the status, and a 403 licence refusal
 * is reworded to say the plugin is not licensed for this org rather than looking like an empty feed.
 */

import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxApiError, QuoxError, QuoxUserError } from '../core/errors.js';
import { confirmInteractive } from '../core/confirm.js';

// The filters GET /api/v1/items actually honours (quox-signal server/src/api/items.js). It has no
// `status`; an item's progress is its `stage`.
const STAGES = ['discovered', 'transcribed', 'analysed'];
// GET /api/v1/proposals honours ?status= (quox-signal server/src/api/proposals.js VALID_STATUSES).
const IDEA_STATUSES = ['pending', 'approved', 'rejected'];
// POST /api/v1/sources (quox-signal server/src/api/sources.js VALID_KINDS / VALID_AUTONOMY). Upstream also
// accepts kind 'json', but a json source needs a field map (json_map) this verb does not take, so it is refused here.
const SOURCE_KINDS = ['account', 'feed', 'file'];
const AUTONOMY_LEVELS = ['manual', 'auto-transcribe', 'auto-extract', 'auto-lens', 'auto-propose'];
// DELETE /api/v1/sources/:id?purge= (quox-signal server/src/api/sources.js): 'discovered' deletes the source's items
// still at stage discovered, 'all' deletes every item of it. Items with an idea (proposal) are never deleted.
const PURGE_SCOPES = ['discovered', 'all'];

const isJson = (program) => program.opts().output === 'json' || program.opts().json === true;
const printJson = (data) => console.log(JSON.stringify(data, null, 2));
const cell = (v, n) => {
  const s = v === null || v === undefined || v === '' ? '-' : String(v).replace(/\s+/g, ' ');
  return s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n);
};
const scoreOf = (o) => {
  if (!o || typeof o !== 'object') return '-';
  if (typeof o.score === 'number') return String(o.score);
  if (typeof o.relevant === 'boolean') return o.relevant ? 'relevant' : 'not relevant';
  return '-';
};

function licenceAware(err) {
  if (err instanceof QuoxApiError && err.status === 403 && /licen[cs]|entitle/i.test(`${err.message} ${JSON.stringify(err.body || {})}`)) {
    throw new QuoxUserError('The QuoxSignal plugin is not licensed for this org, so the collector refused the read (HTTP 403).', {
      next: 'an org owner or admin can check the plugin licence with `quox setup license status`.',
      exitCode: err.exitCode || 4,
      code: 'not_licensed',
      status: 403,
      body: err.body,
    });
  }
  throw err;
}

async function get(client, name, params) {
  const ep = resolveEndpoint(name, params);
  try {
    return await client.get(ep.path, { service: ep.service });
  } catch (err) {
    return licenceAware(err);
  }
}

async function del(client, name, params) {
  const ep = resolveEndpoint(name, params);
  try {
    return await client.delete(ep.path, { service: ep.service });
  } catch (err) {
    return licenceAware(err);
  }
}

async function post(client, name, body, params) {
  const ep = resolveEndpoint(name, params);
  try {
    return await client.post(ep.path, { service: ep.service, body });
  } catch (err) {
    return licenceAware(err);
  }
}

function query(pairs) {
  const qs = new URLSearchParams();
  for (const [k, v] of pairs) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  const s = qs.toString();
  return s ? `?${s}` : '';
}

function printSourceRows(sources) {
  console.log(`${cell('ID', 18)} ${cell('LABEL', 26)} ${cell('PLATFORM', 10)} ${cell('KIND', 8)} ${cell('AUTONOMY', 14)} ${cell('HEALTH', 8)} LAST POLLED`);
  for (const s of sources) {
    console.log(`${cell(s.id, 18)} ${cell(s.label, 26)} ${cell(s.platform, 10)} ${cell(s.kind, 8)} ${cell(s.autonomy_level, 14)} ${cell(s.health, 8)} ${s.last_polled || '-'}`);
  }
}

export function registerSignalCommands(program, ctx) {
  const { client, auth } = ctx;
  const read = (fn) => async (...args) => {
    auth?.requireAuth?.();
    return fn(...args);
  };

  const signal = program
    .command('signal')
    .description('QuoxSignal: followed sources (follow or unfollow one), incoming items with lens scores, the ideas drawn from them, stats and settings');

  // ---- sources ----
  const sources = signal.command('sources').description('The sources QuoxSignal follows for this org');

  sources
    .command('list')
    .description('List followed sources: platform, kind, autonomy, health and last poll')
    .action(read(async () => {
      const data = await get(client, 'signal.sources.list');
      if (isJson(program)) return printJson(data);
      const list = (data && data.sources) || [];
      if (!list.length) { console.log('QuoxSignal follows no sources for this org yet.'); return undefined; }
      printSourceRows(list);
      console.log(`${list.length} source${list.length === 1 ? '' : 's'}`);
      return undefined;
    }));

  // The one write: follow a source. The collector proxy forces the caller's org onto the request and
  // emits the AEE intent 'signal.source.followed'.
  sources
    .command('add')
    .description('Follow a source: QuoxSignal starts polling it for items (a write, so chat needs an approval)')
    .argument('<url>', 'the source URL (channel, account, feed or file)')
    .requiredOption('--on <platform>', 'the platform it lives on, e.g. youtube, web, x, reddit')
    .option('--kind <kind>', `what the URL is: ${SOURCE_KINDS.join(', ')} (json sources need a field map, not supported here)`, 'account')
    .option('--label <text>', 'a display name for the source')
    .option('--autonomy <level>', `how far QuoxSignal goes on its own: ${AUTONOMY_LEVELS.join(', ')}`, 'manual')
    .option('--tag <tag>', 'tag the source (repeatable)', (v, prev) => [...(prev || []), v])
    // Not wrapped in read(): the handler body stays visible to cli/scripts/export-leaf-methods.mjs, so the
    // leaf's POST is recorded as evidence, not only inferred from the verb name.
    .action(async (url, options) => {
      auth?.requireAuth?.();
      if (options.kind === 'json') {
        throw new QuoxError('--kind json is not supported by `quox signal sources add`: a json source needs a field map (json_map) this verb does not take. Follow it from the QuoxSignal dashboard instead.');
      }
      if (!SOURCE_KINDS.includes(options.kind)) {
        throw new QuoxError(`--kind must be one of ${SOURCE_KINDS.join(', ')} (got "${options.kind}")`);
      }
      if (!AUTONOMY_LEVELS.includes(options.autonomy)) {
        throw new QuoxError(`--autonomy must be one of ${AUTONOMY_LEVELS.join(', ')} (got "${options.autonomy}")`);
      }
      const body = { url, platform: options.on, kind: options.kind, autonomy_level: options.autonomy };
      if (options.label !== undefined) body.label = options.label;
      if (options.tag && options.tag.length) body.tags = options.tag;
      let data;
      try {
        data = await post(client, 'signal.sources.add', body);
      } catch (err) {
        if (err instanceof QuoxApiError && err.status === 409) {
          throw new QuoxError(`QuoxSignal already followed ${url} for this org (HTTP 409); nothing changed. quox signal sources list shows it.`, err.exitCode || 1);
        }
        throw err;
      }
      if (isJson(program)) return printJson(data);
      const s = data || {};
      console.log(`QuoxSignal now follows ${s.label || s.url || url} (${s.platform || options.on}, ${s.kind || options.kind}, autonomy ${s.autonomy_level || options.autonomy})${s.id ? `, id ${s.id}` : ''}`);
      return undefined;
    });

  // Stop following a source. Upstream deletes the source row and its credibility score in one transaction;
  // without --purge every item it found is KEPT, only detached from the source (its source_id cleared). The
  // collector proxy emits the AEE intent 'signal.source.unfollowed'.
  sources
    .command('remove')
    .description('Stop following a source: QuoxSignal stops polling it. Its items are kept (detached) unless --purge; items with an idea are never deleted (a write, so chat needs an approval)')
    .argument('<id>', 'source id (quox signal sources list shows them)')
    .option('--purge <scope>', `also delete the source's items: discovered (only those not yet transcribed or analysed) or all. Items with an idea are always kept`)
    .option('--yes', 'skip the y/N confirmation (needed in a non-interactive shell)')
    // Not wrapped in read(): the handler body stays visible to cli/scripts/export-leaf-methods.mjs, so the
    // leaf's DELETE is recorded as evidence, not only inferred from the verb name.
    .action(async (id, options) => {
      auth?.requireAuth?.();
      if (options.purge !== undefined && !PURGE_SCOPES.includes(options.purge)) {
        throw new QuoxError(`--purge must be one of ${PURGE_SCOPES.join(', ')} (got "${options.purge}")`);
      }
      if (!(options.yes || (program.opts && program.opts().yes))) {
        const what = options.purge
          ? `and delete its ${options.purge === 'all' ? '' : 'discovered '}items (items with an idea are kept)`
          : '(its items are kept, detached from the source)';
        const ok = await confirmInteractive(`Stop following QuoxSignal source ${id} ${what}?`, { flag: '--yes', purpose: 'confirm' });
        if (!ok) { console.log('Cancelled. Nothing was removed.'); return undefined; }
      }
      let data;
      try {
        data = await del(client, 'signal.sources.remove', { id, purge: options.purge });
      } catch (err) {
        if (err instanceof QuoxApiError && err.status === 404) {
          throw new QuoxError(`QuoxSignal source ${id} is not followed by this org (HTTP 404); nothing changed. quox signal sources list shows the followed ones.`, err.exitCode || 1);
        }
        throw err;
      }
      if (isJson(program)) return printJson(data);
      const n = (k) => (data && typeof data[k] === 'number' ? data[k] : null);
      const items = (c) => `${c} item${c === 1 ? '' : 's'}`;
      console.log(`QuoxSignal no longer follows source ${id}.`);
      if (options.purge && n('items_purged') !== null) {
        const kept = n('items_detached');
        console.log(`${items(n('items_purged'))} purged (--purge ${options.purge}); ${kept === null ? 'the rest' : items(kept)} kept, detached from the source. Items with an idea are never purged.`);
      } else {
        console.log('Its items were kept, detached from the source. Re-run with --purge discovered or --purge all to delete them.');
      }
      return undefined;
    });

  // QuoxSignal has no single-source read route (only /sources/:id/credibility and /sources/:id/avatar),
  // so show reads the org's list and picks the one id client-side.
  sources
    .command('show')
    .description('Show one followed source (read from the source list)')
    .argument('<id>', 'source id (quox signal sources list shows them)')
    .action(read(async (id) => {
      const data = await get(client, 'signal.sources.list');
      const found = ((data && data.sources) || []).find((s) => s.id === id);
      if (!found) throw new QuoxError(`source ${id} not found in this org's QuoxSignal sources (quox signal sources list shows them)`, 5);
      if (isJson(program)) return printJson(found);
      for (const k of ['id', 'label', 'platform', 'kind', 'url', 'handle', 'autonomy_level', 'health', 'health_hint', 'last_polled', 'added_at']) {
        if (found[k] !== undefined && found[k] !== null) console.log(`${k.padEnd(15)} ${found[k]}`);
      }
      if (Array.isArray(found.tags) && found.tags.length) console.log(`${'tags'.padEnd(15)} ${found.tags.join(', ')}`);
      return undefined;
    }));

  // ---- items ----
  const items = signal.command('items').description('Items QuoxSignal discovered from its sources');

  items
    .command('list')
    .description('List items, newest first (dismissed items are left out)')
    .option('--limit <n>', 'at most this many items')
    .option('--stage <stage>', `only items at this stage: ${STAGES.join(', ')}`)
    .option('--source <id-or-label>', 'only items from this source')
    .option('--dismissed', 'show only dismissed items (the discarded view) instead')
    .action(read(async (options) => {
      if (options.limit !== undefined && (!/^\d+$/.test(String(options.limit)) || Number(options.limit) < 1)) {
        throw new QuoxError(`--limit must be a positive whole number (got "${options.limit}")`);
      }
      if (options.stage !== undefined && !STAGES.includes(options.stage)) {
        throw new QuoxError(`--stage must be one of ${STAGES.join(', ')} (got "${options.stage}")`);
      }
      const q = query([['limit', options.limit], ['stage', options.stage], ['source', options.source], ['dismissed', options.dismissed ? '1' : undefined]]);
      const data = await get(client, 'signal.items.list', { query: q });
      if (isJson(program)) return printJson(data);
      const list = (data && data.items) || [];
      if (!list.length) { console.log('No items match.'); return undefined; }
      console.log(`${cell('ID', 22)} ${cell('STAGE', 11)} ${cell('SCORE', 12)} ${cell('SOURCE', 20)} ${cell('PUBLISHED', 20)} TITLE`);
      for (const it of list) {
        console.log(`${cell(it.id, 22)} ${cell(it.stage, 11)} ${cell(scoreOf(it.triage), 12)} ${cell(it.source_label, 20)} ${cell(it.published_at || it.discovered_at, 20)} ${it.title || '-'}`);
      }
      console.log(`${list.length} item${list.length === 1 ? '' : 's'}`);
      return undefined;
    }));

  items
    .command('show')
    .description('Show one item and its lens scores')
    .argument('<id>', 'item id (quox signal items list shows them)')
    .action(read(async (id) => {
      const item = await get(client, 'signal.items.get', { id });
      const lensData = await get(client, 'signal.items.lenses', { id });
      const lenses = (lensData && lensData.lenses) || [];
      if (isJson(program)) return printJson({ item, lenses });
      for (const k of ['id', 'title', 'source_label', 'platform', 'author', 'stage', 'published_at', 'url']) {
        if (item && item[k] !== undefined && item[k] !== null) console.log(`${k.padEnd(13)} ${item[k]}`);
      }
      const t = item && item.triage;
      if (t) {
        console.log(`${'triage'.padEnd(13)} ${scoreOf(t)}${Array.isArray(t.topics) && t.topics.length ? ` · ${t.topics.join(', ')}` : ''}`);
      }
      if (!lenses.length) { console.log('No lens has scored this item yet.'); return undefined; }
      console.log('Lens scores:');
      for (const l of lenses) {
        console.log(`  ${cell(l.lens_id, 22)} v${l.version ?? '?'}  ${cell(scoreOf(l.verdict), 12)} ${l.provider || '-'}  ${l.created_at || ''}`);
      }
      return undefined;
    }));

  // ---- ideas (Signal's proposals) ----
  const ideas = signal
    .command('proposals')
    .alias('ideas')
    .description("QuoxSignal's ideas drawn from items (not the platform's decision proposals: see quox proposals)");

  ideas
    .command('list')
    .description('List ideas, newest first')
    .option('--status <status>', `only ideas with this status: ${IDEA_STATUSES.join(', ')}`)
    .action(read(async (options) => {
      if (options.status !== undefined && !IDEA_STATUSES.includes(options.status)) {
        throw new QuoxError(`--status must be one of ${IDEA_STATUSES.join(', ')} (got "${options.status}")`);
      }
      const data = await get(client, 'signal.proposals.list', { query: query([['status', options.status]]) });
      if (isJson(program)) return printJson(data);
      const list = (data && data.proposals) || [];
      if (!list.length) { console.log('No ideas match.'); return undefined; }
      console.log(`${cell('IDEA', 24)} ${cell('STATUS', 9)} ${cell('HANDOFF', 10)} ${cell('ITEM', 22)} SUMMARY`);
      for (const p of list) {
        console.log(`${cell(p.id, 24)} ${cell(p.status, 9)} ${cell(p.handoff_state, 10)} ${cell(p.item_id, 22)} ${p.summary || '-'}`);
      }
      console.log(`${list.length} idea${list.length === 1 ? '' : 's'}`);
      return undefined;
    }));

  ideas
    .command('show')
    .description('Show one idea and what it proposes')
    .argument('<id>', 'idea id (quox signal ideas list shows them)')
    .action(read(async (id) => {
      const p = await get(client, 'signal.proposals.get', { id });
      if (isJson(program)) return printJson(p);
      console.log(`Idea ${p.id || id}`);
      for (const k of ['status', 'handoff_state', 'item_id', 'url', 'author', 'summary', 'novel', 'novel_why', 'decided_by', 'decided_at', 'created_at']) {
        if (p[k] !== undefined && p[k] !== null && p[k] !== '') console.log(`  ${k.padEnd(13)} ${p[k]}`);
      }
      const drawn = Array.isArray(p.proposals) ? p.proposals : [];
      if (drawn.length) {
        console.log('  Proposes:');
        for (const d of drawn) console.log(`    - ${(d && (d.title || d.summary)) || JSON.stringify(d)}`);
      }
      return undefined;
    }));

  // ---- stats / settings ----
  signal
    .command('stats')
    .description('Counts of items by stage and ideas by status')
    .action(read(async () => {
      const data = await get(client, 'signal.stats');
      if (isJson(program)) return printJson(data);
      const it = (data && data.items) || {};
      const pr = (data && data.proposals) || {};
      console.log(`Items: discovered ${it.discovered ?? '-'} · transcribed ${it.transcribed ?? '-'} · analysed ${it.analysed ?? '-'} · dismissed ${it.dismissed ?? '-'}`);
      console.log(`Ideas: pending ${pr.pending ?? '-'} · approved ${pr.approved ?? '-'} · rejected ${pr.rejected ?? '-'} · handed off ${pr.handed_off ?? '-'} · awaiting deepen ${pr.awaiting_deepen ?? '-'} · awaiting discussion ${pr.awaiting_discussion ?? '-'}`);
      return undefined;
    }));

  signal
    .command('settings')
    .description('Show QuoxSignal settings and who last set each (changing them is not a CLI verb yet)')
    .action(read(async () => {
      const data = await get(client, 'signal.settings');
      if (isJson(program)) return printJson(data);
      const list = (data && data.settings) || [];
      if (!list.length) { console.log('No QuoxSignal settings are stored.'); return undefined; }
      console.log(`${cell('KEY', 24)} ${cell('VALUE', 30)} ${cell('UPDATED BY', 16)} UPDATED AT`);
      for (const s of list) console.log(`${cell(s.key, 24)} ${cell(s.value, 30)} ${cell(s.updated_by, 16)} ${s.updated_at || '-'}`);
      return undefined;
    }));
}
