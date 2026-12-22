/**
 * Brain commands: search, status, vaults, notes (Quox Qortex)
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { execFileSync } from 'child_process';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { Option } from 'commander';
import { buildBatchArchive } from './notesBatch.js';
import { parseChatExport, batchConversations, summarizeConversations, AI_HISTORY_SOURCES, AI_HISTORY_SCOPES, AI_HISTORY_BATCH_MAX } from './aiChatImport.js';
import { formatOutput, formatDetail, printSuccess } from '../core/output.js';
import { QuoxApiError, QuoxError } from '../core/errors.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { line as glyphLine, brandName } from '../core/quoxglyph.js';
import { resolveOrgId } from './helpers.js';

// Which surface a hit came from, in words a person recognises.
function recallSource(r) {
  if (r.kind === 'transcript_session') return 'past session';
  if (r.kind === 'quoxplan_note' || r.kind === 'quoxplan_stream') return 'QuoxPlan';
  if (r.kind === 'commit') return 'git history';
  if (r.kind === 'code') return 'codebase';
  if (r.kind === 'memory') return 'QuoxMemory';
  if (r.kind === 'tasks_execution_wisdom') return 'execution wisdom';
  if ((r.relPath || '').startsWith('memory/')) return 'saved memory';
  return r.kind === 'note' ? 'knowledge brain' : (r.kind || 'knowledge brain');
}

// A readable one-line snippet: strip FTS highlight brackets, YAML
// frontmatter scaffolding, and a leading echo of the title.
function recallSnippet(r) {
  let s = (r.snippet || '').replace(/\[([^\]]*)\]/g, '$1');
  const desc = s.match(/description:\s*(.+)/);
  if (desc) s = desc[1];
  else {
    s = s.replace(/^---$|^name:.*$/gm, ' ');
    if (r.title && s.startsWith(r.title)) s = s.slice(r.title.length);
  }
  s = s.replace(/\s+/g, ' ').trim().replace(/"/g, "'");
  return s.length > 110 ? `${s.slice(0, 107)}...` : (s || r.title || '');
}

const slug = (t) => String(t || 'untitled').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'untitled';

const words = (t) => new Set(String(t || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
/** Share of the smaller word set found in the other (0..1); the decide dedupe score. */
export function titleOverlap(a, b) {
  const x = words(a); const y = words(b);
  if (!x.size || !y.size) return 0;
  let hit = 0;
  for (const w of x) if (y.has(w)) hit++;
  return hit / Math.min(x.size, y.size);
}
const NEGATIVE_WORDS = new Set(['disable', 'disabled', 'disabling', 'off', 'deny', 'denied', 'block', 'blocked', 'stop', 'stopped', 'remove', 'removed', 'drop', 'dropped', 'abandon', 'abandoned', 'reject', 'rejected', 'exclude', 'excluded', 'not', 'never', 'no', 'dont', 'cannot', 'cant', 'wont', 'without', 'revoke', 'revoked']);
/** Odd count of negating words = negative polarity ("not", "stop", "disable", "reject", ...). */
function negativeParity(t) {
  const toks = String(t || '').toLowerCase().replace(/['\u2019]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  let n = 0;
  for (const w of toks) if (NEGATIVE_WORDS.has(w)) n++;
  return n % 2;
}
/** True when two decision titles read as opposites (enable/disable, on/off, stop X, no longer X...). */
export function oppositePolarity(a, b) {
  return negativeParity(a) !== negativeParity(b);
}
/** Only a saved decision ("Decision: ..." title) can be duplicated or reversed by a new one (#1706: an
 *  investigation state note or any other similarly worded note is not a prior decision). */
export function isDecisionNote(r) {
  return /^\s*Decision:/i.test(String((r && r.title) || ''));
}
export const DECIDE_DUPE_THRESHOLD = 0.6;
export const DISTILL_CAP = 50;

function gitOut(args) {
  try { return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

/** Where and when a decision was made: time, repo + commit, stream, held slot. */
export function decisionProvenance(now = new Date()) {
  const prov = { at: now.toISOString() };
  const top = gitOut(['rev-parse', '--show-toplevel']);
  if (top) {
    prov.repo = top.split('/').pop();
    const sha = gitOut(['rev-parse', '--short', 'HEAD']);
    if (sha) prov.commit = sha;
  }
  if (process.env.QUOX_STREAM) prov.stream = process.env.QUOX_STREAM;
  try {
    const f = join(homedir(), '.quox', 'held-slots.json');
    if (existsSync(f)) {
      const held = JSON.parse(readFileSync(f, 'utf8'));
      const sess = process.env.QUOX_SESSION_ID;
      const me = Object.keys(held).find((k) => sess && held[k]?.session === sess);
      if (me) prov.slot = me;
    }
  } catch { /* no slot file: leave it out */ }
  return prov;
}

export function decisionMarkdown({ what, why, rejected = [], prov }) {
  const lines = [`# Decision: ${what}`, '', 'Kind: decision', '', '## What', what, '', '## Why', why || 'Not recorded.', '', '## Rejected alternatives'];
  if (rejected.length) for (const r of rejected) lines.push(`- ${r}`); else lines.push('None recorded.');
  lines.push('', '## Provenance');
  for (const [k, v] of Object.entries(prov)) lines.push(`- ${k}: ${v}`);
  return `${lines.join('\n')}\n`;
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

const OUTPUT_HELP = 'Output: add -o json (global flag) for machine-readable output; note ids from search are full ids usable with quox brain note <id>.';

/**
 * ONE-BRAIN CX5: score judgements against search responses (pure, unit-tested).
 * judgements: [{query, note_id, verdict}]; searches: {query: searchResponse};
 * a search response abstains when insufficient is true (top-level or in relevance).
 * Rank = position of the first relevant note in the top k (1-based); MRR uses
 * that rank. A query abstaining counts as a miss for relevant-judged queries.
 */
export function scoreRetrievalEval(judgements, searches, k = 8) {
  const idOf = (r) => r.noteId || r.note_id || r.id;
  const byQuery = new Map();
  for (const j of judgements) {
    if (!byQuery.has(j.query)) byQuery.set(j.query, { relevant: new Set(), irrelevant: new Set(), abstain: false });
    const e = byQuery.get(j.query);
    if (j.verdict === 'relevant') e.relevant.add(j.note_id);
    else if (j.verdict === 'irrelevant') e.irrelevant.add(j.note_id);
    else if (j.verdict === 'should_abstain') e.abstain = true;
  }
  let relQ = 0, h1 = 0, h3 = 0, hk = 0, rr = 0, irrTop3 = 0, absQ = 0, absOk = 0;
  for (const [q, e] of byQuery) {
    const data = searches[q] || {};
    const insufficient = data.insufficient === true || data.relevance?.insufficient === true;
    const ids = (data.results || []).slice(0, k).map(idOf);
    if (e.relevant.size) {
      relQ++;
      const idx = insufficient ? -1 : ids.findIndex((id) => e.relevant.has(id));
      if (idx >= 0) { const rank = idx + 1; if (rank <= 1) h1++; if (rank <= 3) h3++; hk++; rr += 1 / rank; }
    }
    if (e.irrelevant.size && !insufficient) irrTop3 += ids.slice(0, 3).filter((id) => e.irrelevant.has(id)).length;
    if (e.abstain) { absQ++; if (insufficient) absOk++; }
  }
  const frac = (n) => (relQ ? n / relQ : null);
  return {
    k,
    queries: byQuery.size,
    judgements: judgements.length,
    relevant: { queries: relQ, hitAt1: frac(h1), hitAt3: frac(h3), hitAtK: frac(hk), mrr: relQ ? rr / relQ : null },
    irrelevantInTop3: irrTop3,
    abstain: { queries: absQ, abstained: absOk, rate: absQ ? absOk / absQ : null },
  };
}

// Degraded codes from /brain/search meaning the keyword (FTS) leg did not fully answer.
const KEYWORD_DEGRADED_CODES = new Set(['sparse_timeout', 'sparse_busy', 'snippets_timeout', 'snippets_busy']);

export function registerBrainCommands(program, ctx) {
  const { client, auth } = ctx;

  // quox#934: read/history/related go through the NotesQ API, which only knows
  // editable NotesQ notes. A feed note (git_commit, email, ...) that `brain note`
  // resolves came back as a bare 404. On a NotesQ 404, ask the brain itself;
  // rethrow the original error when the brain does not know the note either.
  const brainNoteOn404 = async (noteId, err) => {
    if (!(err instanceof QuoxApiError) || err.status !== 404) throw err;
    let note;
    try {
      const ep = resolveEndpoint('brain.note.get', { id: noteId });
      note = await client.get(ep.path, { service: ep.service });
    } catch {
      throw err;
    }
    if (!note || !note.id) throw err;
    return note;
  };
  const feedReason = (n, what) => `${n.id} is a ${n.kind || 'feed'} note${n.source_type ? ` from the ${n.source_type} source` : ''}, not an editable NotesQ note, so it has no ${what}.`;

  const brain = program
    .command('brain')
    .description('Query Quox Qortex (vaults, notes, semantic search)')
    .addHelpText('after', `\n${OUTPUT_HELP}`);

  brain
    .command('search')
    .description('Search the brain')
    .addHelpText('after', `\n${OUTPUT_HELP}`)
    .argument('<query>', 'search query')
    .option('--limit <n>', 'max results', '10')
    .option('--since <date>', 'only notes dated on or after this ISO date/datetime (e.g. 2026-10-05)')
    .option('--until <date>', 'only notes dated on or before this ISO date/datetime (a date alone means the whole day)')
    .option('--brief', 'announce + one recall line per hit (what was found, from where); for sessions')
    .action(async (query, options) => {
      auth.requireAuth();
      const body = { query, limit: Number(options.limit) };
      if (options.since) body.since = options.since;
      if (options.until) body.until = options.until;
      const data = await client.post(resolveEndpoint('brain.search.list').path, { service: resolveEndpoint('brain.search.list').service, body });
      // BRAIN2-W5 141: Qortex flags weak matches `insufficient` (top-level or in
      // `relevance`). Never present them as successful recall.
      const insufficient = data.insufficient === true || data.relevance?.insufficient === true;
      if (program.opts().output === 'json') {
        // Keep the full relevance envelope; scripts must be able to see the abstention.
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      // quox#853: a keyword-only fallback fooled both the product and a
      // verifier ("0 hits" read as "does not exist"). Say it in words.
      // QORTEX-VNEXT: the keyword leg runs on a read pool with a deadline; when it
      // stalls or is refused the answer is partial on ANY retrieval mode.
      const keywordDegraded = KEYWORD_DEGRADED_CODES.has(data.degraded);
      const degradedNote = keywordDegraded
        ? '⚠ Keyword results were unavailable (busy or timed out); this is partial, a missing result does not prove absence, retry shortly.'
        : data.retrieval === 'fts' && data.degraded
          ? '⚠ Semantic search was unavailable for this query, so this is keyword-only: a missing or zero result does not prove the note is absent. Retry shortly.'
          : '';
      if (insufficient && keywordDegraded) {
        // Not a relevance verdict: the keyword leg never answered, so do not say "no relevant notes".
        const legLabel = data.retrieval ? ` · ${data.retrieval}` : '';
        console.log(glyphLine('brain2', `search "${query.slice(0, 40)}"`, { result: `partial${legLabel}`, ms: data.tookMs ?? '?' }));
        console.log(degradedNote);
        return;
      }
      if (insufficient) {
        const legLabel = data.retrieval ? ` · ${data.retrieval}` : '';
        console.log(glyphLine('brain2', `search "${query.slice(0, 40)}"`, { result: `0 relevant hits${legLabel}`, ms: data.tookMs ?? '?' }));
        console.log('⚠ Qortex judged the matches for this query insufficient (no relevant notes). The weak hits are withheld; use -o json to see them with the relevance details.');
        if (degradedNote) console.log(degradedNote);
        return;
      }
      // BRAIN2-AUDIT: sessions must SEE what Qortex recalled, not just a hit
      // count, in a few cheap lines they can cite (note id prefix included).
      if (options.brief && program.opts().output !== 'json') {
        const results = data.results || [];
        const legLabel = data.retrieval ? ` · ${data.retrieval}` : '';
        console.log(glyphLine('brain2', `search "${query.slice(0, 40)}"`, { result: `${results.length} hits${legLabel}`, ms: data.tookMs ?? '?' }));
        if (degradedNote) console.log(degradedNote);
        if (results.length === 0) {
          console.log(glyphLine('brain2', 'recall', { result: keywordDegraded ? 'no results returned (partial, see above)' : 'nothing on record for this query' }));
          return;
        }
        for (const r of results) {
          const miss = Array.isArray(r.missingEntities) && r.missingEntities.length ? ` · does not mention ${r.missingEntities.join(', ')}` : '';
          console.log(`${brandName('🌌 QORTEX')} recall │ "${recallSnippet(r)}" · ${recallSource(r)} · ${r.title || 'untitled'} · note ${r.noteId || '?'}${miss}`);
        }
        return;
      }
      // BRAIN2-SEMANTIC: the endpoint reports which retrieval path actually
      // served (hybrid = dense+sparse fused, fts = keyword-only fallback) —
      // announce it so a degraded search is visible, never silent.
      if (program.opts().output !== 'json') {
        const legLabel = data.retrieval ? ` · ${data.retrieval}` : '';
        console.log(glyphLine('brain2', `search "${query.slice(0, 40)}"`, { result: `${(data.results || []).length} hits${legLabel}`, ms: data.tookMs ?? '?' }));
        if (degradedNote) console.log(degradedNote);
      }
      formatOutput({
        columns: ['title', 'kind', 'snippet', 'score'],
        headers: ['Title', 'Kind', 'Snippet', 'Score'],
        rows: (data.results || []).map(r => ({
          ...r,
          snippet: (r.snippet || '').slice(0, 80),
          score: r.score != null ? r.score.toFixed(2) : '-',
        })),
      }, { format: program.opts().output });
    });

  // BRAIN2-AUDIT: "I can never think of anything to ask it." Questions are
  // generated server-side from the org's own corpus (no LLM), so each line is
  // something the brain can actually answer.
  brain
    .command('suggest')
    .description('Suggest questions to ask the brain, generated from your own notes')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.suggestions.list');
      const data = await client.get(ep.path, { service: ep.service });
      const suggestions = data.suggestions || [];
      if (program.opts().output === 'json') {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      console.log(glyphLine('brain2', 'suggest', { result: `${suggestions.length} questions` }));
      if (suggestions.length === 0) {
        console.log(data.message || 'Nothing in your brain to suggest from yet.');
        return;
      }
      for (const s of suggestions) {
        console.log(`  ${s.question}  (${s.source})`);
      }
    });

  // BRAIN2-V3 B3: what entered the brain since T. Deterministic, scoped like search.
  brain
    .command('brief')
    .description('What is new in your brain (counts by source, top new notes, open questions)')
    .option('--since <window>', 'time window, e.g. 24h, 7d, 90m', '24h')
    .option('--stream <id>', 'narrow to one roadmap stream (QuoxPlan stream id, e.g. AQ-9F)')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.brief.get');
      const qs = `since=${encodeURIComponent(options.since)}${options.stream ? `&stream=${encodeURIComponent(options.stream)}` : ''}`;
      const data = await client.get(`${ep.path}?${qs}`, { service: ep.service });
      if (program.opts().output === 'json') {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      console.log(glyphLine('brain2', `brief${options.stream ? ` ${options.stream}` : ''} since ${options.since}`, { result: `${data.total || 0} new` }));
      console.log(data.summary || 'Nothing new entered your brain in this window.');
      for (const n of data.topNotes || []) console.log(`  ${n.title}  (${n.source})`);
      if ((data.openQuestions || []).length) {
        console.log('Open questions:');
        for (const q of data.openQuestions) console.log(`  ${q.question}`);
      }
    });

  // BRAIN2-V3 A2: capture everywhere. Text, or a URL to clip (HTML/PDF), lands
  // as an editable NotesQ note, searchable immediately.
  brain
    .command('add')
    .description('Save text (or clip a URL) into your brain as a note')
    .argument('[text]', 'text to save (omit with --url to clip the page)')
    .option('--title <title>', 'note title')
    .option('--url <url>', 'source URL (clipped server-side if no text is given)')
    .option('--tag <tag>', 'tag (repeatable)', (v, acc) => acc.concat(v), [])
    .action(async (text, options) => {
      auth.requireAuth();
      if (!text && !options.url) {
        console.error('Give some text, or --url <url> to clip a page.');
        process.exitCode = 1;
        return;
      }
      const body = {};
      if (text) body.text = text;
      if (options.title) body.title = options.title;
      if (options.url) body.url = options.url;
      if (options.tag && options.tag.length) body.tags = options.tag;
      const ep = resolveEndpoint('brain.capture.create');
      const data = await client.post(ep.path, { service: ep.service, body });
      if (program.opts().output === 'json') {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      const verb = data.status === 'created' ? 'saved' : data.status === 'unchanged' ? 'already saved' : 'updated';
      console.log(glyphLine('brain2', 'capture', { result: `${verb} · note ${String(data.noteId || '?').slice(0, 8)}` }));
    });

  // ONE-BRAIN CX3: session-native verbs. `decide` reuses /brain/capture;
  // `distill` reuses the NotesQ batch import (keys = idempotency, batch id = undo).
  brain
    .command('decide')
    .description('Record a decision (what, why, rejected alternatives, provenance). Checks the brain for an existing match first')
    .argument('<what>', 'what was decided')
    .requiredOption('--why <reason>', 'why it was decided')
    .option('--rejected <alt>', 'alternative considered and rejected (repeatable)', (v, acc) => acc.concat(v), [])
    .option('--scope <scope>', 'private (default) or org', 'private')
    .option('--tags <a,b>', 'comma-separated extra tags')
    .option('--force', 'save even when a strong existing match is found')
    .option('--dry-run', 'print the decision note and save nothing')
    .action(async (what, options) => {
      auth.requireAuth();
      if (!['private', 'org'].includes(options.scope)) throw new QuoxError('--scope must be private or org.', 2);
      const prov = decisionProvenance();
      const title = `Decision: ${what}`.slice(0, 200);
      let markdown = decisionMarkdown({ what, why: options.why, rejected: options.rejected, prov });
      const tags = ['decision', ...String(options.tags || '').split(',').map((t) => t.trim()).filter(Boolean)];
      const json = program.opts().output === 'json';
      if (options.dryRun) {
        if (json) console.log(JSON.stringify({ dry_run: true, title, scope: options.scope, tags, markdown }, null, 2));
        else { console.log(markdown); console.log(glyphLine('brain2', 'decide', { result: 'dry run, nothing saved' })); }
        return;
      }
      const sp = resolveEndpoint('brain.search.list');
      const found = await client.post(sp.path, { service: sp.service, body: { query: what, limit: 5 } });
      const insufficient = found.insufficient === true || found.relevance?.insufficient === true;
      const bare = (r) => String(r.title || '').replace(/^Decision:\s*/i, '');
      const matches = insufficient ? [] : (found.results || []).filter((r) => isDecisionNote(r) && titleOverlap(what, bare(r)) >= DECIDE_DUPE_THRESHOLD);
      // An opposite-polarity match is a reversal of the earlier decision, never a duplicate of it.
      const dupe = matches.find((r) => !oppositePolarity(what, bare(r)));
      const reversed = dupe ? null : matches[0];
      if (reversed) {
        const ref = reversed.noteId || reversed.title;
        if (ref) markdown = decisionMarkdown({ what, why: options.why, rejected: options.rejected, prov: { ...prov, supersedes: ref } });
      }
      if (dupe && !options.force) {
        if (json) console.log(JSON.stringify({ saved: false, reason: 'existing_match', match: { noteId: dupe.noteId, title: dupe.title, kind: dupe.kind } }, null, 2));
        else {
          console.log(glyphLine('brain2', 'decide', { result: 'existing match, not saved' }));
          console.log(`  ${dupe.title || 'untitled'}  (${dupe.kind || 'note'}) note ${dupe.noteId || '?'}`);
          console.log('Re-run with --force to record it anyway.');
        }
        process.exitCode = 1;
        return;
      }
      const ep = resolveEndpoint('brain.capture.create');
      const data = await client.post(ep.path, { service: ep.service, body: { title, text: markdown.replace(/^# .*\n\n/, ''), tags, scope: options.scope === 'org' ? 'org' : 'user' } });
      if (json) { console.log(JSON.stringify(reversed ? { ...data, reverses: { noteId: reversed.noteId, title: reversed.title } } : data, null, 2)); return; }
      const verb = data.status === 'created' ? 'saved' : data.status === 'unchanged' ? 'already saved' : 'updated';
      console.log(glyphLine('brain2', 'decide', { result: `${verb} · note ${String(data.noteId || '?').slice(0, 8)}` }));
      if (reversed) console.log(`  reverses ${reversed.title || 'untitled'}  (note ${reversed.noteId || '?'})`);
    });

  brain
    .command('distill')
    .description(`Write session learnings as notes from JSONL ({key,title,text,tags?} per line, max ${DISTILL_CAP}). Re-running skips existing keys; --undo removes a batch`)
    .argument('[file]', 'JSONL file, or - for stdin')
    .option('--undo <batchId>', 'soft-delete every note a previous distill batch created')
    .option('--dry-run', 'validate and count; write nothing')
    .option('--scope <scope>', 'org|user (default user, i.e. private)', 'user')
    .addOption(new Option('--poll-ms <n>', 'job poll interval').default('1000').hideHelp())
    .action(async (file, options) => {
      auth.requireAuth();
      const json = program.opts().output === 'json';
      if (options.undo) {
        if (!/^[0-9a-f-]{36}$/i.test(options.undo)) throw new QuoxError('Pass the full batch id (36 characters) printed by quox brain distill.', 2);
        const ep = resolveEndpoint('notesq.batch.undo', { batchId: options.undo });
        const r = await client.post(ep.path, { service: ep.service, body: {} });
        if (json) { console.log(JSON.stringify(r, null, 2)); return; }
        console.log(glyphLine('brain2', 'distill undo', { result: `${r.deleted} deleted, ${r.failed} failed of ${r.found}` }));
        if (r.failed > 0) process.exitCode = 1;
        return;
      }
      if (!file) throw new QuoxError('Give a JSONL file (or - for stdin), or --undo <batchId>.', 2);
      if (!['org', 'user'].includes(options.scope)) throw new QuoxError('--scope must be org or user.', 2);
      let text;
      if (file === '-') { const chunks = []; for await (const c of process.stdin) chunks.push(c); text = Buffer.concat(chunks).toString('utf8'); }
      else { try { text = readFileSync(file, 'utf8'); } catch (e) { throw new QuoxError(`Cannot read ${file}: ${e.message}`, 2); } }
      const items = [];
      text.split(/\r?\n/).forEach((l, i) => {
        if (!l.trim()) return;
        let o;
        try { o = JSON.parse(l); } catch (e) { throw new QuoxError(`Line ${i + 1} is not valid JSON: ${e.message}`, 2); }
        for (const f of ['key', 'title', 'text']) if (typeof o[f] !== 'string' || !o[f].trim()) throw new QuoxError(`Line ${i + 1} needs a non-empty "${f}".`, 2);
        if (o.tags !== undefined && !Array.isArray(o.tags)) throw new QuoxError(`Line ${i + 1}: tags must be an array.`, 2);
        items.push({ key: `distill:${o.key.trim()}`, title: o.title.trim(), markdown: `# ${o.title.trim()}\n\n${o.text.trim()}\n`, tags: ['distilled', ...o.tags || []] });
      });
      if (!items.length) throw new QuoxError('No learnings in the input.', 2);
      if (items.length > DISTILL_CAP) throw new QuoxError(`distill takes at most ${DISTILL_CAP} learnings per call (got ${items.length}). Split the file.`, 2);
      if (new Set(items.map((i) => i.key)).size !== items.length) throw new QuoxError('Duplicate keys in the input; each learning needs a unique key.', 2);
      const archive = await buildBatchArchive({ items, name: 'distill' });
      const query = { format: 'batch', scope: options.scope };
      const session = process.env.QUOX_SESSION_ID;
      if (session && /^[\w.:@-]{1,80}$/.test(session)) query.session = session;
      if (options.dryRun) query.dry_run = 'true';
      const form = new FormData();
      form.append('file', new Blob([archive.bytes]), archive.filename);
      const ep = resolveEndpoint('notesq.import');
      const data = await client.post(ep.path, { service: ep.service, body: form, query, timeout: 300000, retries: 0 });
      if (options.dryRun) {
        if (json) { console.log(JSON.stringify({ dry_run: true, ...data }, null, 2)); return; }
        console.log(glyphLine('brain2', 'distill', { result: `dry run, ${data.notes ?? items.length} learnings, nothing written` }));
        return;
      }
      if (!data.batch_id) throw new QuoxError('Distill did not return a batch id.', 1);
      const sp = resolveEndpoint('notesq.import.status', { jobId: data.batch_id });
      let st;
      for (;;) {
        st = await client.get(sp.path, { service: sp.service });
        if (st.status !== 'running') break;
        await sleepMs(Math.max(Number(options.pollMs) || 1000, 0));
      }
      if (json) console.log(JSON.stringify({ batch_id: data.batch_id, ...st }, null, 2));
      else {
        console.log(glyphLine('brain2', 'distill', { result: `${st.created} created, ${st.skipped} skipped, ${st.failed} failed` }));
        console.log(`batch: ${data.batch_id}`);
        console.log(`undo: quox brain distill --undo ${data.batch_id}`);
      }
      if (st.status === 'failed' || st.failed > 0) process.exitCode = 1;
    });

  brain
    .command('status')
    .description('Show brain status: how many notes, the sources (notebooks) holding them with a count for each, semantic search state and the milestone')
    .action(async () => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('brain.status.list').path, { service: resolveEndpoint('brain.status.list').service });
      // BRAIN2-SEMANTIC: surface the semantic-search state (ready | indexing
      // | no_provider | unknown) + pending count alongside the base stats.
      const emb = data.embeddings;
      const detail = {
        ...(data.stats || data),
        ...(emb && !emb.byOrg ? {
          semantic_search: emb.state || 'unknown',
          semantic_provider: emb.provider || 'none',
          embedded_chunks: `${emb.embedded ?? '?'} / ${emb.total ?? '?'}`,
          ...(emb.pending ? { embedding_pending: emb.pending } : {}),
          ...(emb.paused ? { embedding_paused: `${emb.paused.reason}${emb.paused.retryAfterS ? ` (retrying every ${emb.paused.retryAfterS}s)` : ''}, since ${emb.paused.since}` } : {}),
        } : {}),
      };
      formatDetail(detail, {
        format: program.opts().output,
        title: 'Brain Status',
      });
    });

  // BRAIN2-AUDIT: the usage ledger, so "is the brain actually being used?"
  // is a number in the terminal rather than a guess. Counts are org-scoped
  // server-side; surfaces are fixed (search/context/note_read/graph) so a
  // zero row still prints instead of silently vanishing.
  // BRAIN2-W13 A 118: what did the agent cite, and was it supported? Rows are
  // persisted server-side per finalized turn (org+user scoped).
  brain
    .command('citations')
    .description('Show persisted agent citations (what was cited, and whether it was supported)')
    .option('--session <id>', 'only this session / turn id')
    .option('--limit <n>', 'max rows (default 50, cap 200)', '50')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.citations.list');
      const query = { limit: Number(options.limit) };
      if (options.session) query.session = options.session;
      const data = await client.get(ep.path, { service: ep.service, query });
      const format = program.opts().output;
      if (format === 'json') {
        formatDetail(data, { format });
        return;
      }
      const verdict = (r) => (r.fabricated || r.support_method === 'fabricated' ? 'fabricated' : r.support_method === 'unchecked' ? 'unchecked' : r.contradicted ? 'contradicted' : r.supported === true ? 'supported' : r.support_method === 'overlap' ? 'overlap' : r.supported === false ? 'unsupported' : 'not measured');
      formatOutput({
        columns: ['session', 'handle', 'note', 'span', 'rev', 'verdict', 'at'],
        headers: ['Session', 'Handle', 'Note', 'Span', 'Rev', 'Verdict', 'At'],
        rows: (data.records || []).map((r) => ({
          session: r.session || '-',
          handle: r.handle || '-',
          note: r.note_id || '-',
          span: r.char_start != null && r.char_end != null ? `${r.char_start}-${r.char_end}` : '-',
          rev: r.note_hash ? String(r.note_hash).slice(0, 8) : '-',
          verdict: verdict(r),
          at: r.created_at,
        })),
      }, { format, emptyMessage: 'No citations recorded yet.' });
    });

  brain
    .command('usage')
    .description('Show brain usage (queries per surface, this week and total)')
    .action(async () => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('brain.usage.list').path, { service: resolveEndpoint('brain.usage.list').service });
      const format = program.opts().output;
      // Scripts want the ledger's own shape in one blob, not the three
      // human tables below.
      if (format === 'json') {
        formatDetail(data, { format });
        return;
      }

      const week = data.week || {};
      const total = data.total || {};
      const SURFACES = ['search', 'context', 'note_read', 'graph'];
      formatOutput({
        columns: ['surface', 'week', 'total'],
        headers: ['Surface', 'Week', 'Total'],
        rows: SURFACES.map(s => ({ surface: s, week: week[s] ?? 0, total: total[s] ?? 0 })),
      }, { format });

      const weekSources = week.byExternalSource || {};
      const totalSources = total.byExternalSource || {};
      const sources = [...new Set([...Object.keys(weekSources), ...Object.keys(totalSources)])].sort();
      formatOutput({
        columns: ['source', 'week', 'total'],
        headers: ['Source', 'Week', 'Total'],
        rows: sources.map(s => ({ source: s, week: weekSources[s] ?? 0, total: totalSources[s] ?? 0 })),
      }, { format, emptyMessage: 'No usage recorded yet.' });

      // BRAIN2-V2-1: agent grounding — answers that followed a brain search,
      // and how many actually cited a retrieved note. Absent-tolerant: older
      // servers without the citations aggregate just skip the block.
      const cites = data.citations;
      if (cites && (cites.week || cites.total)) {
        const cw = cites.week || {};
        const ct = cites.total || {};
        if ((ct.answers ?? 0) === 0) {
          formatDetail({ grounding: 'No brain-grounded answers recorded yet.' }, { format, title: 'Agent grounding' });
        } else {
          const pct = (g, a) => (a > 0 ? `${Math.round((g / a) * 100)}%` : '-');
          formatOutput({
            columns: ['metric', 'week', 'total'],
            headers: ['Grounding', 'Week', 'Total'],
            rows: [
              { metric: 'answers after brain search', week: cw.answers ?? 0, total: ct.answers ?? 0 },
              { metric: 'answers citing a note', week: `${cw.grounded ?? 0} (${pct(cw.grounded ?? 0, cw.answers ?? 0)})`, total: `${ct.grounded ?? 0} (${pct(ct.grounded ?? 0, ct.answers ?? 0)})` },
              ...((cw.supportMeasured ?? 0) + (ct.supportMeasured ?? 0) > 0
                ? [{ metric: 'answers with supported citations (entailment)', week: `${cw.supportedAnswers ?? 0} (${pct(cw.supportedAnswers ?? 0, cw.supportMeasured ?? 0)})`, total: `${ct.supportedAnswers ?? 0} (${pct(ct.supportedAnswers ?? 0, ct.supportMeasured ?? 0)})` },
                   { metric: 'answers with overlap only (not checked for meaning)', week: `${cw.overlapAnswers ?? 0}`, total: `${ct.overlapAnswers ?? 0}` }]
                : []),
              { metric: 'notes cited / retrieved', week: `${cw.citedNotes ?? 0}/${cw.retrievedNotes ?? 0}`, total: `${ct.citedNotes ?? 0}/${ct.retrievedNotes ?? 0}` },
            ],
          }, { format });
        }
      }

      formatDetail({
        last_agent_query: data.lastAgentQueryAt || 'never',
        last_search: data.lastSearchAt || 'never',
        last_grounded: cites?.lastGroundedAt || 'never',
      }, { format, title: 'Recency' });
    });

  const vaults = brain
    .command('vaults')
    .description('List brain vaults (with their layer: knowledge or systems)')
    .action(async () => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('brain.vaults.list').path, { service: resolveEndpoint('brain.vaults.list').service });
      formatOutput({
        columns: ['id', 'name', 'source_type', 'layer', 'status', 'note_count'],
        headers: ['ID', 'Name', 'Source', 'Layer', 'Status', 'Notes'],
        rows: (data.vaults || data).map((v) => ({ ...v, layer: v.layer || 'knowledge' })),
      }, { format: program.opts().output });
    });

  // QORTEX-VNEXT P2: systems vaults (code, git history, QuoxPlan) are hidden
  // from the brain graph by default; search and agents still read them.
  vaults
    .command('layer')
    .description('Move a vault between the knowledge and systems layers (org admin for an org vault, or the vault owner)')
    .argument('<vaultId>', 'vault id from `quox brain vaults`')
    .argument('<layer>', 'knowledge or systems')
    .action(async (vaultId, layer) => {
      auth.requireAuth();
      if (layer !== 'knowledge' && layer !== 'systems') throw new Error(`Layer must be knowledge or systems, got "${layer}"`);
      const ep = resolveEndpoint('brain.vaults.layer.set', { id: vaultId });
      const data = await client.put(ep.path, { service: ep.service, body: { layer } });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('brain2', `vault layer ${data.name || vaultId}`, { result: `${data.previous || '?'} -> ${data.layer}` }));
    });

  // QORTEX-VNEXT P2: typed edges. `similar` edges are inferred from the stored
  // note embeddings (centroid cosine, top 8 per note above the org floor);
  // `link` edges are the explicit links written in the notes.
  // QORTEX-VNEXT P7: QuoxDream on the CLI. The on/off switch is the org setting QUOXDREAM_ENABLED (Settings > memory);
  // the server decides who may change it (a human org admin). Which orgs the instance runs it for at all is the operator
  // setting QUOXDREAM_ORGS; status reports only whether THIS org is listed (never the list). No "run now": a run spends a
  // model pass and stays on the scheduler.
  const dream = brain
    .command('dream')
    .description('QuoxDream, the offline memory consolidation: status, enable, disable');
  const DREAM_KEY = 'QUOXDREAM_ENABLED';
  const personalLine = (on) => `Your personal notes: ${on ? 'in' : 'not in'} QuoxDream${on ? '' : ' (turn on with: quox brain dream personal on)'}`;
  const dreamSource = (s) => (s === 'org' ? 'org setting' : s === 'env' ? 'instance default' : s ? s : 'built-in default');
  dream
    .command('status')
    .description('Is QuoxDream on for this org, where that comes from, and how far it has read')
    .action(async () => {
      auth.requireAuth();
      const fl = resolveEndpoint('v1.settings.list');
      const flags = (await client.get(fl.path, { service: fl.service }))?.flags || [];
      const f = flags.find((x) => x.key === DREAM_KEY) || {};
      const ds = resolveEndpoint('brain.dream.status');
      const cov = await client.get(ds.path, { service: ds.service });
      const out = { enabled: f.on === true, value: f.value ?? null, source: f.source || null, coverage: cov, listed_for_this_org: cov?.listed_for_this_org ?? null, runs_effectively: cov?.listed_for_this_org === true ? f.on === true : (cov?.listed_for_this_org === false ? false : null), personal_opt_in: typeof cov?.personal_opt_in === 'boolean' ? cov.personal_opt_in : null };
      if (program.opts().output === 'json') { console.log(JSON.stringify(out, null, 2)); return; }
      console.log(`QuoxDream: ${out.enabled ? 'on' : 'off'} for this org (${dreamSource(out.source)})`);
      const c = cov || {};
      console.log(`Read so far: ${c.notesCovered ?? 0} of ${c.notesTotal ?? 0} notes${c.coveragePct != null ? ` (${c.coveragePct}%)` : ''}`);
      console.log(`Last run: ${c.lastRunAt || 'never'}${c.lastRunFinishedAt ? `, finished ${c.lastRunFinishedAt}` : ''}; runs in the last ${c.throughputWindowDays ?? '?'} days: ${c.recentRuns ?? 0}`);
      if (c.estFullPassDays != null) console.log(`At the recent pace a full pass takes about ${c.estFullPassDays} days.`);
      // The server returns only this org's yes/no on the operator list (never the list itself); older servers omit it.
      if (c.listed_for_this_org === true) {
        console.log(`Listed by the operator (QUOXDREAM_ORGS): yes, so it runs${out.enabled ? '' : ' once switched on'}.`);
      } else if (c.listed_for_this_org === false) {
        console.log('Not listed by the operator (QUOXDREAM_ORGS), so it will not run here even when switched on; ask your instance operator.');
      } else {
        console.log('It runs only for orgs the instance operator has listed in QUOXDREAM_ORGS; this server does not report whether this org is listed.');
      }
      // QORTEX-VNEXT P7: the caller's own personal-notes opt-in (default off); older servers omit it.
      if (typeof c.personal_opt_in === 'boolean') console.log(personalLine(c.personal_opt_in));
    });
  const setDream = async (value) => {
    auth.requireAuth();
    const ep = resolveEndpoint('v1.settings.set', { key: DREAM_KEY });
    const data = await client.patch(ep.path, { service: ep.service, body: { value } });
    if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
    printSuccess(`QuoxDream ${value === 'true' ? 'on' : 'off'} for this org (was ${data?.old_value ?? 'unset'}).`);
  };
  dream.command('enable').description('Turn QuoxDream on for this org (human org admin)').action(() => setDream('true'));
  dream.command('disable').description('Turn QuoxDream off for this org (human org admin)').action(() => setDream('false'));
  // QORTEX-VNEXT P7: the caller's own opt-in for their personal (user-scope) notes, default off. User and org come from
  // the login; the server refuses an agent or a service key, so only the person can switch it.
  // QORTEX 2026-11-18: bare `personal` only reads (policy read, so chat may ask); `on` / `off` are their own write
  // leaves, so the read is never classed as a change (proof chatgen19-brain-dream-personal ev_mwmq47x4_805e37).
  const showPersonal = (data) => {
    if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
    console.log(personalLine(data?.enabled === true));
  };
  const setPersonal = async (enabled) => {
    auth.requireAuth();
    const ep = resolveEndpoint('brain.dream.personal.set');
    showPersonal(await client.put(ep.path, { service: ep.service, body: { enabled } }));
  };
  const personal = dream
    .command('personal')
    .description('Are your personal notes in QuoxDream (default no); "on" or "off" to change it (you only)')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.dream.personal.get');
      showPersonal(await client.get(ep.path, { service: ep.service }));
    });
  personal.command('on').description('Include your personal notes in QuoxDream (you only)').action(() => setPersonal(true));
  personal.command('off').description('Leave your personal notes out of QuoxDream (you only)').action(() => setPersonal(false));

  // QORTEX-VNEXT P2 (migration 041): which notes mention a person, organisation or place (exact name, as written).
  brain
    .command('mentions')
    .description('Which notes mention an entity (a person, organisation or place), by name or id, with the text as written')
    .argument('<entity>', 'entity name (exact, any case) or id')
    .option('--limit <n>', 'notes to list (default 50)')
    .action(async (entity, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.mentions.get');
      const query = { entity };
      if (options.limit !== undefined) query.limit = options.limit;
      const data = await client.get(ep.path, { service: ep.service, query });
      const format = program.opts().output;
      if (format === 'json') { formatDetail(data, { format }); return; }
      formatOutput({
        columns: ['note', 'title', 'entity', 'matched'],
        headers: ['Note', 'Title', 'Entity', 'As written'],
        rows: (data.mentions || []).map((m) => ({ note: m.noteId, title: m.title || '', entity: `${m.entityName} (${m.entityType})`, matched: m.matchedText })),
      }, { format, emptyMessage: `No notes mention "${entity}" yet (mentions are recorded by the edge job; only your own and org-wide entities are shown).` });
    });

  const edges = brain
    .command('edges')
    .description('Show a note\'s edges: similar, co_cited and entity (inferred) and link (explicit)')
    .argument('<noteId>', 'note id (from quox brain search or quox brain note)')
    .option('--type <type>', 'similar, link or co_cited, or entity (default all)')
    .action(async (noteId, options) => {
      auth.requireAuth();
      if (options.type !== undefined && !['similar', 'link', 'co_cited', 'entity'].includes(options.type)) {
        throw new Error(`--type must be similar, link or co_cited, or entity, got "${options.type}"`);
      }
      const ep = resolveEndpoint('brain.edges.get');
      const query = { note: noteId };
      if (options.type) query.type = options.type;
      const data = await client.get(ep.path, { service: ep.service, query });
      const format = program.opts().output;
      if (format === 'json') { formatDetail(data, { format }); return; }
      formatOutput({
        columns: ['type', 'note', 'title', 'score', 'direction'],
        headers: ['Type', 'Note', 'Title', 'Score', 'Direction'],
        rows: (data.edges || []).map((e) => ({
          type: e.type === 'similar' ? 'similar (inferred)' : e.type === 'co_cited' ? 'co-cited (inferred)' : e.type === 'entity' ? 'shared entity (inferred)' : e.type,
          note: e.noteId,
          title: e.title || '',
          // co_cited scores are how many answers cited both notes, not a similarity.
          score: e.type === 'co_cited' && typeof e.score === 'number' ? `${e.score} answer${e.score === 1 ? '' : 's'}` : e.type === 'entity' && typeof e.score === 'number' ? `${e.score} shared entit${e.score === 1 ? 'y' : 'ies'}` : typeof e.score === 'number' ? e.score.toFixed(3) : '-',
          direction: e.direction || '',
        })),
      }, { format, emptyMessage: 'No edges for this note yet (similar edges appear after the edge job runs; see quox brain edges status).' });
    });

  // VULCAN follow-up to FND_01M851JT322QSGR4JH6T0KZGK1: a failed floor lookup in plain words, never "null (lookup_failed)".
  const floorLookupFailedWords = (lastApplied) => (lastApplied === null || lastApplied === undefined
    ? 'the floor lookup failed; no floor applied yet, edge runs are skipped'
    : `the floor lookup failed; keeping ${lastApplied}`);

  edges
    .command('status')
    .description('Similar-edge counts, the floor in force, and the edge job state')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.edges.status');
      const data = await client.get(ep.path, { service: ep.service });
      const format = program.opts().output;
      if (format === 'json') { formatDetail(data, { format }); return; }
      const job = data.job || {};
      const last = job.lastStats || {};
      formatDetail({
        similar_edges: data.counts?.similarEdges ?? 0,
        notes_with_similar: data.counts?.notesWithSimilar ?? 0,
        co_cited_edges: data.counts?.coCitedEdges ?? 0,
        floor: data.floor?.lookupFailed
          ? floorLookupFailedWords(data.floor.lastAppliedFloor ?? data.floor.value)
          : `${data.floor?.value} (${Math.round(Number(data.floor?.value) * 100)}% similarity, ${data.floor?.source})`,
        method: data.method || 'similar edges are computed from note embeddings (cosine similarity at or above the floor)',
        last_run: job.lastRunAt ? `${job.lastStatus} at ${job.lastRunAt}${last.mode ? ` (${last.mode})` : ''}` : 'never',
        ...(last.candidates !== undefined ? { notes_in_layout: last.candidates, embedded: last.embedded ?? 0, pending_embedding: last.pendingEmbedding ?? 0 } : {}),
        ...(job.consecutiveFailures ? { failures_in_a_row: job.consecutiveFailures, last_error: job.lastError } : {}),
        ...(job.busyTotal ? { sqlite_busy_hits: job.busyTotal } : {}),
        ...(job.nextAttemptAt ? { next_attempt: job.nextAttemptAt } : {}),
        ...(job.retiredAt ? { retired: `${job.retiredAt}, run quox brain edges rebuild` } : {}),
      }, { format, title: 'Qortex similar edges', ...(data.floor?.lookupFailed ? { full: true } : {}) });
    });

  edges
    .command('rebuild')
    .description('Rebuild the org\'s similar edges from scratch in the background (org admin)')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.edges.rebuild');
      const data = await client.post(ep.path, { service: ep.service, body: {} });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('brain2', 'edges rebuild', { result: 'requested, running in the background; check quox brain edges status' }));
    });

  edges
    .command('threshold')
    .description('Show or set the similar-edge floor (0 to 1, org setting BRAIN_SIMILAR_EDGE_FLOOR; setting needs an org admin)')
    .argument('[value]', 'new floor between 0 and 1')
    .action(async (value) => {
      auth.requireAuth();
      const format = program.opts().output;
      if (value === undefined) {
        const ep = resolveEndpoint('brain.edges.threshold.get');
        const data = await client.get(ep.path, { service: ep.service });
        if (format === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
        console.log(glyphLine('brain2', 'edges threshold', data.lookupFailed
          ? { result: floorLookupFailedWords(data.lastAppliedFloor), max: 80 }
          : { result: `${data.value} (${data.source})` }));
        return;
      }
      const n = Number(value);
      if (String(value).trim() === '' || !Number.isFinite(n) || n < 0 || n > 1) throw new Error(`The floor must be a number between 0 and 1, got "${value}"`);
      const ep = resolveEndpoint('v1.settings.set', { key: 'BRAIN_SIMILAR_EDGE_FLOOR' });
      const data = await client.patch(ep.path, { service: ep.service, body: { value: String(value) } });
      if (format === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('brain2', 'edges threshold', { result: `${data.old_value ?? '(unset)'} -> ${data.new_value}; the next edge run rebuilds in full` }));
    });

  // QORTEX-VNEXT P2 step 3: the semantic layout (3D positions + clusters of
  // the org's knowledge notes, built from the similar-edge neighbours).
  const layout = brain
    .command('layout')
    .description('The semantic layout of the brain: status, or a fresh rebuild (org admin)');

  layout
    .command('status')
    .description('Layout version, placed notes, clusters and the layout job state')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.layout.status');
      const data = await client.get(ep.path, { service: ep.service });
      const format = program.opts().output;
      if (format === 'json') { formatDetail(data, { format }); return; }
      const job = data.job || {};
      const last = job.lastStats || {};
      formatDetail({
        version: data.version === null || data.version === undefined ? 'none yet (built after the similar-edge job has run)' : `${data.version}${data.builtAt ? ` (built ${data.builtAt})` : ''}`,
        placed_notes: data.counts?.placed ?? 0,
        placed_since_build: data.counts?.knnPlaced ?? 0,
        clusters: data.counts?.clusters ?? 0,
        last_run: job.lastRunAt ? `${job.lastStatus} at ${job.lastRunAt}${last.mode ? ` (${last.mode})` : ''}` : 'never',
        ...(last.unplaced ? { not_placed_yet: last.unplaced } : {}),
        ...(job.consecutiveFailures ? { failures_in_a_row: job.consecutiveFailures, last_error: job.lastError } : {}),
        ...(job.busyTotal ? { sqlite_busy_hits: job.busyTotal } : {}),
        ...(job.nextAttemptAt ? { next_attempt: job.nextAttemptAt } : {}),
        ...(job.retiredAt ? { retired: `${job.retiredAt}, run quox brain layout rebuild` } : {}),
      }, { format, title: 'Qortex semantic layout' });
    });

  layout
    .command('rebuild')
    .description('Lay the org\'s knowledge notes out afresh in the background (org admin); the current layout stays until the new one is complete')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.layout.rebuild');
      const data = await client.post(ep.path, { service: ep.service, body: {} });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('brain2', 'layout rebuild', { result: 'requested, running in the background; check quox brain layout status' }));
    });

  // QORTEX-VNEXT P2 step 4: the brain map. Counters always print: nothing on
  // the map is a number the server did not count.
  const mapCounters = (c = {}) => {
    const e = c.edges || {};
    return `${c.totalNotes ?? 0} notes (${c.knowledgeNotes ?? 0} knowledge, ${c.systemsNotes ?? 0} systems); ${c.rendered ?? 0} shown, ` +
      `${c.filtered ?? 0} filtered out by layer, ${c.pendingEmbedding ?? 0} waiting for embeddings, ${c.pendingLayout ?? 0} waiting for the layout; ` +
      `edges: ${e.link ?? 0} link, ${e.similar ?? 0} similar (inferred)`;
  };
  brain
    .command('map')
    .description('The brain map: topic clusters of your knowledge notes, or one cluster\'s notes, with honest counts (notes, notes waiting for embeddings, and links of each kind)')
    .option('--cluster <id>', 'show the notes of one cluster (id from quox brain map)')
    .option('--limit <n>', 'at most this many clusters or notes')
    .option('--layers <list>', 'knowledge (default) or knowledge,systems')
    .action(async (options) => {
      auth.requireAuth();
      if (options.cluster !== undefined && !/^\d+$/.test(String(options.cluster))) {
        throw new Error(`--cluster must be a cluster id (a whole number), got "${options.cluster}"`);
      }
      const ep = resolveEndpoint('brain.map.get');
      const query = { lod: options.cluster !== undefined ? 'notes' : 'clusters' };
      if (options.cluster !== undefined) query.cluster = options.cluster;
      if (options.limit !== undefined) query.limit = options.limit;
      if (options.layers !== undefined) query.layers = options.layers;
      const data = await client.get(ep.path, { service: ep.service, query });
      const format = program.opts().output;
      if (format === 'json') { formatDetail(data, { format }); return; }
      if (!data.layout) {
        console.log(glyphLine('brain2', 'map', { result: 'no layout yet (it is built after the similar-edge job runs; see quox brain layout status)' }));
        console.log(mapCounters(data.counters));
        return;
      }
      if (data.lod === 'notes') {
        const edges = data.edges || [];
        const links = edges.filter((e) => e.type === 'link').length;
        formatOutput({
          columns: ['id', 'title', 'placed'],
          headers: ['Note', 'Title', 'Placed by'],
          rows: (data.notes || []).map((n) => ({ id: n.id, title: n.title || '', placed: n.placedBy === 'knn' ? 'neighbours (since the build)' : 'layout' })),
        }, { format, emptyMessage: 'No notes in this cluster for you.' });
        console.log(`${(data.notes || []).length} of ${data.available ?? 0} notes in cluster ${data.cluster ?? 'all'}; edges among them: ${links} link, ${edges.length - links} similar (inferred)`);
        console.log(mapCounters(data.counters));
        return;
      }
      formatOutput({
        columns: ['id', 'label', 'size', 'top'],
        headers: ['Cluster', 'Topic', 'Notes', 'Central notes'],
        rows: (data.clusters || []).map((c) => ({ id: c.id, label: c.label, size: c.size, top: (c.topNotes || []).slice(0, 3).map((t) => t.title).join('; ') })),
      }, { format, emptyMessage: 'No clusters visible to you yet.' });
      console.log(mapCounters(data.counters));
    });

  // QORTEX-VNEXT P2 step 5: the brain timeline (when notes happened, when they arrived).
  const counts = (o = {}) => Object.entries(o).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(', ');
  brain
    .command('timeline')
    .description('When your notes happened (and when they arrived), per day, week or month, by source and kind; also how many notes have a date and how many do not')
    .option('--bucket <size>', 'day, week or month (default month)')
    .option('--layers <list>', 'knowledge (default) or knowledge,systems')
    .action(async (options) => {
      auth.requireAuth();
      if (options.bucket !== undefined && !['day', 'week', 'month'].includes(options.bucket)) {
        throw new Error(`--bucket must be day, week or month, got "${options.bucket}"`);
      }
      const ep = resolveEndpoint('brain.timeline.get');
      const query = { bucket: options.bucket || 'month' };
      if (options.layers !== undefined) query.layers = options.layers;
      const data = await client.get(ep.path, { service: ep.service, query });
      const format = program.opts().output;
      if (format === 'json') { formatDetail(data, { format }); return; }
      formatOutput({
        columns: ['start', 'total', 'sources', 'kinds'],
        headers: [`${data.bucket || query.bucket} from`, 'Notes', 'By source', 'By kind'],
        rows: (data.buckets || []).map((b) => ({ start: b.start, total: b.total, sources: counts(b.bySource), kinds: counts(b.byKind) })),
      }, { format, emptyMessage: 'No dated notes yet.' });
      const unknown = data.unknownTime || {};
      if (unknown.total) console.log(`${unknown.total} notes have no usable time (not counted in any ${data.bucket || query.bucket}): ${counts(unknown.bySource)}`);
      const ing = data.ingested || {};
      if ((ing.buckets || []).length) console.log(`Arrived: ${ing.buckets.map((b) => `${b.start}: ${b.total}`).join(', ')}`);
      const t = data.totals || {};
      console.log(`${t.notes ?? 0} notes (${t.withTime ?? 0} dated, ${t.unknownTime ?? 0} without a time)`);
    });

  // QORTEX-VNEXT P3: when a person first said something (dated human passages only; never an assistant's words).
  brain
    .command('first')
    .description('When an idea was first said by a person (from chat imports that kept who said what); --by me: only your own notes')
    .argument('<idea>', 'the idea, in a few words')
    .option('--by <who>', 'me: only your own personal notes')
    .option('--limit <n>', 'mentions to list (default 5)')
    .action(async (idea, options) => {
      auth.requireAuth();
      if (options.by !== undefined && options.by !== 'me') throw new Error(`--by takes only "me", got "${options.by}"`);
      const ep = resolveEndpoint('brain.first.get');
      const query = { q: idea };
      if (options.by) query.by = 'me';
      if (options.limit !== undefined) query.limit = options.limit;
      const data = await client.get(ep.path, { service: ep.service, query });
      const format = program.opts().output;
      if (format === 'json') { formatDetail(data, { format }); return; }
      if (data.abstained) { console.log(`Cannot tell who said it first: ${data.reason}`); return; }
      if (!data.first) { console.log(`No dated passage a person wrote mentions "${idea}"${data.by === 'me' ? ' in your own notes' : ''}.`); return; }
      console.log(`First said ${String(data.first.said_at).slice(0, 10)} in "${data.first.title}": ${String(data.first.text).slice(0, 200)}`);
      formatOutput({
        columns: ['said_at', 'title', 'text'],
        headers: ['Said', 'Note', 'Passage'],
        rows: (data.mentions || []).map((m) => ({ said_at: String(m.said_at).slice(0, 10), title: m.title, text: String(m.text).replace(/\s+/g, ' ').slice(0, 100) })),
      }, { format });
      if (data.unknown_role_matches) console.log(`${data.unknown_role_matches} more matching passage(s) have no known speaker and were not counted.`);
    });
  // QORTEX-VNEXT P7: the contradiction lens. Beliefs QuoxDream found disagreeing (the older or reversed one retired),
  // with their source notes. Read only; org beliefs plus your own, never another person's private ones.
  brain
    .command('contradictions')
    .description('Which of your notes disagree with each other: the beliefs QuoxDream found contradicting, which one replaced which, when, and the source notes')
    .option('--limit <n>', 'pairs to list, 1 to 50 (default 20)')
    .action(async (options) => {
      if (options.limit !== undefined && (!/^\d+$/.test(String(options.limit)) || Number(options.limit) < 1 || Number(options.limit) > 50)) {
        throw new Error(`--limit must be a whole number from 1 to 50, got "${options.limit}"`);
      }
      auth.requireAuth();
      const ep = resolveEndpoint('brain.contradictions.list');
      const query = {};
      if (options.limit !== undefined) query.limit = String(options.limit);
      const data = await client.get(ep.path, { service: ep.service, query });
      const format = program.opts().output;
      if (format === 'json') { formatDetail(data, { format }); return; }
      const items = data.contradictions || [];
      console.log(glyphLine('brain2', 'contradictions', { result: `${items.length} pair${items.length === 1 ? '' : 's'}` }));
      if (!items.length) { console.log(data.message || 'No contradictions found.'); return; }
      const said = (s) => `${String(s.content || '').replace(/\s+/g, ' ').slice(0, 160)}${s.title ? `  (note: ${s.title})` : ''}`;
      items.forEach((c, i) => {
        console.log(`${i + 1}. ${String(c.detected_at || '').slice(0, 10)} [${c.scope}]${c.via ? ` found by ${c.via}` : ''}`);
        console.log(`   Now:      ${said(c.superseding || {})}`);
        console.log(`   Replaced: ${said(c.superseded || {})}${c.newer_id && c.newer_id === c.superseded?.id ? '  (the replaced one is dated later)' : ''}`);
      });
      if (data.truncated) console.log(`Only the newest ${data.scanned} retired beliefs were checked; older contradictions may exist.`);
    });
  // QORTEX-VNEXT P3: import an AI chat export from the terminal, keeping who said what and when (what `brain first` reads).
  brain
    .command('import-chat')
    .description('Import an AI chat export into your brain, keeping who said what and when. Formats (detected): ChatGPT conversations.json, Claude data export, Google Takeout Gemini Apps MyActivity.json (grouped by day), Perplexity thread exported as Markdown; a plain {messages:[...]} list needs --source. Attached files are kept as "[attachment: name]" lines, never fetched')
    .argument('<file>', 'the export file, e.g. conversations.json, MyActivity.json or a Perplexity thread .md')
    .option('--source <source>', `which AI the chats are from: ${AI_HISTORY_SOURCES.join('|')} (default: detected from the file)`)
    .option('--scope <scope>', 'user (private to you, the default) or org (shared with the org)')
    .option('--dry-run', 'parse and count only; nothing is sent')
    .action(async (file, options) => {
      if (options.source !== undefined && !AI_HISTORY_SOURCES.includes(options.source)) throw new Error(`--source takes ${AI_HISTORY_SOURCES.join(', ')}, got "${options.source}"`);
      if (options.scope !== undefined && !AI_HISTORY_SCOPES.includes(options.scope)) throw new Error(`--scope takes user or org, got "${options.scope}"`);
      let text;
      try {
        text = readFileSync(file, 'utf8');
      } catch (e) {
        throw new Error(`Cannot read ${file}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`);
      }
      const parsed = parseChatExport(text);
      const source = options.source || parsed.source;
      if (!source) throw new Error(`Cannot tell which AI these chats are from (${parsed.format} format); pass --source ${AI_HISTORY_SOURCES.join('|')}.`);
      const scope = options.scope || 'user';
      const sum = summarizeConversations(parsed.conversations);
      const batches = batchConversations(parsed.conversations, AI_HISTORY_BATCH_MAX);
      const format = program.opts().output;
      const roleText = Object.entries(sum.roles).map(([r, n]) => `${r} ${n}`).join(', ') || 'none';
      const span = sum.first ? `, ${sum.first.slice(0, 10)} to ${sum.last.slice(0, 10)}` : '';
      const counts = `${sum.conversations} conversations, ${sum.messages} messages (${roleText}), ${sum.dated} with a time${span}`
        + (parsed.empty ? `, ${parsed.empty} empty skipped` : '');
      if (options.dryRun) {
        if (format === 'json') { formatDetail({ dryRun: true, file, format: parsed.format, source, scope, ...sum, empty: parsed.empty, batches: batches.length }, { format }); return; }
        console.log(glyphLine('brain2', 'import-chat dry run', { result: 'nothing sent' }));
        console.log(`${file}: ${source} export (${parsed.format}), ${counts}.`);
        console.log(`Would send ${batches.length} batch(es) of at most ${AI_HISTORY_BATCH_MAX} to scope ${scope}. Dry run, nothing sent.`);
        return;
      }
      auth.requireAuth();
      if (batches.length === 0) throw new Error(`${file} has no conversations with any user or assistant text; nothing to import.`);
      const ep = resolveEndpoint('brain.import.chat');
      const totals = { pushed: 0, skipped: 0, redacted: 0 };
      for (let i = 0; i < batches.length; i++) {
        let data;
        try {
          data = await client.post(ep.path, { service: ep.service, body: { conversations: batches[i], source, scope } });
        } catch (err) {
          if (!(err instanceof QuoxApiError)) throw err;
          const body = err.body !== undefined ? JSON.stringify(err.body) : err.message;
          console.error(`Batch ${i + 1} of ${batches.length} was refused: HTTP ${err.status}: ${body}`);
          if (i > 0) console.error(`Batches before it were accepted: ${totals.pushed} pushed, ${totals.skipped} skipped, ${totals.redacted} redacted.`);
          process.exitCode = 1;
          return;
        }
        if (!data || typeof data.pushed !== 'number') {
          console.error(`Batch ${i + 1} of ${batches.length} got an answer without counts: ${JSON.stringify(data)}`);
          process.exitCode = 1;
          return;
        }
        totals.pushed += data.pushed;
        totals.skipped += Number(data.skipped) || 0;
        totals.redacted += Number(data.redacted) || 0;
      }
      if (format === 'json') { formatDetail({ file, format: parsed.format, source, scope, ...sum, batches: batches.length, ...totals }, { format }); return; }
      console.log(glyphLine('brain2', `import-chat ${source}`, { result: `${totals.pushed} pushed · ${totals.skipped} skipped · ${totals.redacted} redacted` }));
      console.log(`Read ${counts}; sent in ${batches.length} batch(es) to scope ${scope}.`);
      console.log(`${totals.pushed} pushed, ${totals.skipped} skipped, ${totals.redacted} redacted. They become searchable once the brain has indexed them; then try \`quox brain first "<idea>"\`.`);
    });
  // QORTEX-VNEXT P5: steer what the brain view shows (display only, nothing here changes a note).
  const view = brain
    .command('view')
    .description('What your brain view shows: highlights, selection, filters, time window and camera (display only)');
  const viewOut = (data) => {
    const format = program.opts().output;
    if (format === 'json') { formatDetail(data, { format }); return; }
    const st = data.state || {};
    const f = st.filters || {};
    const tr = st.timeRange ? `${st.timeRange.from || '...'} to ${st.timeRange.to || 'now'}` : 'all time';
    console.log(`View "${data.session}" v${data.version}${data.updatedBy ? ` (last changed by ${data.updatedBy})` : ''}`);
    console.log(`Mode ${st.mode}, layout ${st.layout}, lens ${st.lens}, camera ${st.cameraPreset || 'as is'}, time ${tr}`);
    console.log(`Layers ${(f.layers || []).join(', ') || '-'}${(f.sources || []).length ? `; sources ${f.sources.join(', ')}` : ''}${(f.tags || []).length ? `; tags ${f.tags.join(', ')}` : ''}`);
    if (st.query) console.log(`Query: ${st.query}`);
    console.log(`Highlighted: ${(st.highlight || []).length} note(s)${(st.highlight || []).length ? ` (${st.highlight.slice(0, 10).join(', ')}${st.highlight.length > 10 ? ', ...' : ''})` : ''}`);
    if (st.selection) console.log(`Selected: ${st.selection}`);
    if (data.matched !== undefined) console.log(`${data.matched} note(s) matched.`);
    if (data.dropped) console.log(`${data.dropped} id(s) left out (not found or not visible to you).`);
  };
  const putView = async (body, session) => {
    auth.requireAuth();
    const ep = resolveEndpoint('brain.view.put');
    const data = await client.put(ep.path, { service: ep.service, body: { ...(session ? { session } : {}), ...body } });
    viewOut(data);
  };
  const sessionOpt = (c) => c.option('--session <key>', 'a named view (default: your main view)');
  sessionOpt(view.command('show').description('Show what your brain view is set to'))
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.view.get');
      viewOut(await client.get(ep.path, { service: ep.service, query: options.session ? { session: options.session } : {} }));
    });
  sessionOpt(view.command('set').description('Set view fields (only the ones you pass change)'))
    .option('--mode <mode>', 'brain, graph, list or timeline')
    .option('--layout <layout>', 'anatomy, galaxy or chronology')
    .option('--lens <lens>', 'all, recent, cited, stale or contradictions')
    .option('--layers <list>', 'knowledge, systems or knowledge,systems')
    .option('--sources <list>', 'comma-separated sources to show')
    .option('--tags <list>', 'comma-separated tags to show')
    .option('--from <date>', 'time window start (ISO date)')
    .option('--to <date>', 'time window end (ISO date)')
    .option('--camera <preset>', 'reset, fit, front, top or side')
    .action(async (options) => {
      const state = {};
      for (const k of ['mode', 'layout', 'lens']) if (options[k] !== undefined) state[k] = options[k];
      if (options.camera !== undefined) state.cameraPreset = options.camera;
      const filters = {};
      for (const k of ['layers', 'sources', 'tags']) if (options[k] !== undefined) filters[k] = options[k].split(',').map((x) => x.trim()).filter(Boolean);
      if (Object.keys(filters).length) state.filters = filters;
      if (options.from !== undefined || options.to !== undefined) state.timeRange = { from: options.from || null, to: options.to || null };
      if (!Object.keys(state).length) throw new QuoxError('Pass at least one field to set (see quox brain view set --help).');
      await putView({ state }, options.session);
    });
  sessionOpt(view.command('highlight').description('Highlight notes: the ones matching words (--search) or by id'))
    .argument('[noteIds...]', 'note ids to highlight')
    .option('--search <words>', 'highlight your notes that match these words')
    .action(async (noteIds, options) => {
      if (options.search) return putView({ highlightQuery: options.search }, options.session);
      if (!noteIds.length) throw new QuoxError('Pass note ids or --search <words>.');
      await putView({ state: { highlight: noteIds } }, options.session);
    });
  sessionOpt(view.command('focus').description('Select one note and highlight it'))
    .argument('<noteId>', 'the note to focus on')
    .action(async (noteId, options) => putView({ state: { selection: noteId, highlight: [noteId], cameraPreset: 'fit' } }, options.session));
  sessionOpt(view.command('at').description('Show the brain as of a date (notes up to that day)'))
    .argument('<date>', 'ISO date, e.g. 2026-06-30')
    .action(async (date, options) => putView({ state: { timeRange: { from: null, to: date } } }, options.session));
  sessionOpt(view.command('clear').description('Reset the view to its defaults'))
    .action(async (options) => putView({ state: {}, replace: true }, options.session));

  brain
    .command('note')
    .description('Get note details')
    .argument('<id>', 'note ID')
    .action(async (id) => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('brain.note.get', { id }).path, { service: resolveEndpoint('brain.note.get', { id }).service });
      formatDetail(data.note || data, { format: program.opts().output });
    });

  // BRAIN2-W8: external-agent / portability contract, same routes the Cortex
  // brain_read / brain_update / brain_delete tools use (collector /api/v1/notesq
  // -> quoxbrain /notesq/notes/:id). Edits honour base_hash: a stale hash is a
  // 409 and nothing is written.
  brain
    .command('read')
    .description('Read one note in full (markdown + content hash for a later update)')
    .argument('<noteId>', 'note id (full id)')
    .option('--raw', 'print only the markdown body')
    .action(async (noteId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('notesq.notes.get', { id: noteId });
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service });
      } catch (e) {
        const bn = await brainNoteOn404(noteId, e);
        data = { note: bn, source: 'brain', editable: false };
      }
      const n = data.note || data;
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      if (options.raw) { console.log(n.body ?? n.markdown ?? ''); return; }
      // QORTEX-VNEXT P3: when the note arrived, when its source last changed it, and where it came from (- when unknown).
      formatDetail({ id: n.id, title: n.title, scope: n.scope, content_hash: n.content_hash, updated_at: n.updated_at,
        ingested_at: n.ingested_at ?? '-', revised_at: n.revised_at ?? '-', source_url: n.source_url ?? '-' }, { format: program.opts().output });
      console.log('');
      console.log(n.markdown ?? n.body ?? '');
    });

  brain
    .command('update')
    .description('Replace a note\'s markdown from a file. A stale --base-hash is a conflict (409), nothing is written.')
    .argument('<noteId>', 'note id')
    .requiredOption('--file <path>', 'file holding the full new markdown')
    .option('--base-hash <hash>', 'content_hash you read (see `quox brain read`); omit to use the current one')
    .action(async (noteId, options) => {
      auth.requireAuth();
      const markdown = readFileSync(options.file, 'utf8');
      let baseHash = options.baseHash;
      if (!baseHash) {
        const gep = resolveEndpoint('notesq.notes.get', { id: noteId });
        baseHash = ((await client.get(gep.path, { service: gep.service })).note || {}).content_hash;
      }
      const ep = resolveEndpoint('notesq.notes.update', { id: noteId });
      let data;
      try {
        data = await client.put(ep.path, { service: ep.service, body: { markdown, base_hash: baseHash } });
      } catch (e) {
        if (e instanceof QuoxApiError && e.status === 409) {
          const h = e.body && e.body.current_hash;
          throw new QuoxError(`Conflict (409): note ${noteId} changed since hash ${baseHash} (current_hash ${h || 'unknown'}). Nothing was written. Re-run \`quox brain read ${noteId}\`, merge, and update again.`, 1);
        }
        throw e;
      }
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      printSuccess(data.unchanged ? `Note ${noteId} unchanged.` : `Updated note ${noteId} (rev ${data.revision?.rev ?? '?'}).`);
    });

  brain
    .command('delete')
    .description('Delete a note (recorded as a revision, restorable in NotesQ). Requires --yes.')
    .argument('<noteId>', 'note id')
    .option('--yes', 'confirm deletion')
    .option('--expected-hash <hash>', "the note's content_hash you read (see `quox brain read`); a stale value is a conflict (409) and nothing is deleted")
    .action(async (noteId, options) => {
      auth.requireAuth();
      if (!options.yes) throw new QuoxError(`Refusing to delete ${noteId} without --yes.`, 2);
      if (!options.expectedHash) throw new QuoxError(`Refusing to delete ${noteId} without --expected-hash (the content_hash from \`quox brain read ${noteId}\`), so a concurrent edit is never deleted.`, 2);
      const ep = resolveEndpoint('notesq.notes.delete', { id: noteId });
      let data;
      try {
        data = await client.delete(ep.path, { service: ep.service, query: { expected_hash: options.expectedHash } });
      } catch (e) {
        if (e instanceof QuoxApiError && e.status === 409) {
          const h = e.body && (e.body.currentHash || e.body.current_hash);
          throw new QuoxError(`Conflict (409): note ${noteId} changed since hash ${options.expectedHash} (current_hash ${h || 'unknown'}). Nothing was deleted. Re-run \`quox brain read ${noteId}\` and retry.`, 1);
        }
        throw e;
      }
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      printSuccess(`Deleted note ${noteId}.`);
    });

  // ONE-BRAIN CX2: same routes the Cortex brain_related / brain_history /
  // brain_restore tools use.
  brain
    .command('related')
    .description('Notes related to one note (by similarity)')
    .argument('<noteId>', 'note id (full id)')
    .option('--limit <n>', 'how many (default 8, max 20)', '8')
    .action(async (noteId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('notesq.notes.related', { id: noteId });
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service, query: { limit: Math.min(Math.max(parseInt(options.limit, 10) || 8, 1), 20) } });
      } catch (e) {
        const bn = await brainNoteOn404(noteId, e);
        data = { related: [], editable: false, reason: `${feedReason(bn, 'similarity links')} Use \`quox brain neighbours ${noteId}\` for its graph links.` };
        if (program.opts().output !== 'json') console.log(data.reason);
      }
      const related = data.related || [];
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('brain2', `related ${noteId.slice(0, 8)}`, { result: `${related.length} notes` }));
      formatOutput({ columns: ['id', 'title', 'scope', 'score'], headers: ['ID', 'Title', 'Scope', 'Score'], rows: related }, { format: program.opts().output });
    });

  // ONE-BRAIN CX2: same data the Cortex brain_neighbours tool returns
  // (quoxbrain GET /notes/:id outlinks + backlinks, scope-checked server-side).
  brain
    .command('neighbours')
    .alias('neighbors')
    .description('Notes this note links to and notes that link to it (graph neighbours)')
    .argument('<noteId>', 'note id (full id)')
    .action(async (noteId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.note.get', { id: noteId });
      const data = await client.get(ep.path, { service: ep.service });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      const outlinks = Array.isArray(data.outlinks) ? data.outlinks : [];
      const backlinks = Array.isArray(data.backlinks) ? data.backlinks : [];
      const rows = [
        ...outlinks.map((l) => (l.resolved && l.id
          ? { direction: 'out', id: l.id, title: l.title || '' }
          : { direction: 'out (dangling)', id: '', title: l.targetRaw || '' })),
        ...backlinks.map((l) => ({ direction: 'in', id: l.id, title: l.title || '' })),
      ];
      console.log(glyphLine('brain2', `neighbours ${noteId.slice(0, 8)}`, { result: `${outlinks.length} out, ${backlinks.length} in` }));
      formatOutput({ columns: ['direction', 'id', 'title'], headers: ['Direction', 'ID', 'Title'], rows }, { format: program.opts().output });
    });

  brain
    .command('context')
    .description('Token-budgeted pack of the most relevant cited passages on a topic (what the Cortex brain_context tool returns)')
    .argument('<query>', 'topic or task')
    .option('--budget <n>', 'approximate token budget (200-4000)', '1200')
    .option('--since <date>', 'only notes dated on or after this ISO date/datetime (e.g. 2026-10-05)')
    .option('--until <date>', 'only notes dated on or before this ISO date/datetime (a date alone means the whole day)')
    .action(async (query, options) => {
      auth.requireAuth();
      const tokenBudget = Math.min(Math.max(parseInt(options.budget, 10) || 1200, 200), 4000);
      const ep = resolveEndpoint('brain.context.pack');
      const data = await client.post(ep.path, { service: ep.service, body: { query, tokenBudget, ...(options.since ? { since: options.since } : {}), ...(options.until ? { until: options.until } : {}) } });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      const passages = data.passages || [];
      const insufficient = data.insufficient === true || data.relevance?.insufficient === true || passages.length === 0;
      if (insufficient) {
        console.log(glyphLine('brain2', `context "${query.slice(0, 40)}"`, { result: '0 relevant passages' }));
        console.log('Nothing relevant was found in the brain for this topic.');
        return;
      }
      console.log(glyphLine('brain2', `context "${query.slice(0, 40)}"`, { result: `${passages.length} passages · ${data.tokensUsed ?? '?'} tokens` }));
      passages.forEach((p, i) => {
        const c = p.citation || {};
        console.log(`${i + 1}. ${c.title || 'Untitled'}  (${p.noteId || c.noteId}${Number.isFinite(c.charStart) ? `, chars ${c.charStart}-${c.charEnd}` : ''})`);
        console.log(`   ${String(p.text || '').replace(/\s+/g, ' ').trim().slice(0, 600)}`);
      });
    });

  // ONE-BRAIN CX4: the Cortex brain_check tool, via the governed tool endpoint
  // (same path as `quox linkedin`): verdict + evidence for a claim.
  brain
    .command('check')
    .description('Check whether the knowledge brain supports, contradicts or says nothing about a claim (what the Cortex brain_check tool returns)')
    .argument('<claim>', 'the statement to check (max 500 characters)')
    .action(async (claim) => {
      auth.requireAuth();
      if (claim.length > 500) throw new QuoxError(`The claim is ${claim.length} characters; the limit is 500.`, 2);
      const ep = resolveEndpoint('v1.tools.execute');
      const data = await client.post(ep.path, { service: ep.service, body: { tool_name: 'brain_check', input: { claim }, org_id: resolveOrgId(auth, program) } });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      if (!data || data.success === false) {
        throw new QuoxError(`brain_check failed: ${(data && (data.error || data.output)) || 'unknown error'}`, 1);
      }
      const mark = { supported: '✔', contradicted: '✖', overlap: '◐', unknown: '◐' }[data.verdict] || '';
      console.log(glyphLine('brain2', `check "${claim.slice(0, 40)}"`, { result: `${data.verdict} ${mark}`.trim() }));
      const ev = data.evidence || [];
      for (const e of ev) {
        console.log(`  ${e.verdict.padEnd(12)} ${e.title || 'Untitled'}  (${e.noteId || ''}${e.relPath ? `, ${e.relPath}` : ''})${e.conditionDropped ? '  [condition dropped]' : ''}`);
      }
      if (data.output) console.log(data.output);
    });

  // ONE-BRAIN CX6: the Cortex brain_why tool, via the governed tool endpoint:
  // why a note ranked where it did for a query, or why it is missing.
  brain
    .command('why')
    .description('Two modes. `why <target>`: the commits, dev sessions and decisions behind a commit sha or file path. `why "<query>" <noteId>`: why a note ranked where it did, or why it is missing (Cortex brain_why tool)')
    .argument('<queryOrTarget>', 'a commit sha / file path (one argument), or the search query (with <noteId>)')
    .argument('[noteId]', 'the full note id to explain (ranking mode)')
    .action(async (first, noteId) => {
      auth.requireAuth();
      const provenance = noteId === undefined;
      const input = provenance ? { target: first } : { query: first, noteId };
      const ep = resolveEndpoint('v1.tools.execute');
      const data = await client.post(ep.path, { service: ep.service, body: { tool_name: 'brain_why', input, org_id: resolveOrgId(auth, program) } });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      if (!data || data.success === false) {
        throw new QuoxError(`brain_why failed: ${(data && (data.error || data.output)) || 'unknown error'}`, 1);
      }
      if (provenance) {
        const n = (data.commits || []).length + (data.sessions || []).length + (data.decisions || []).length;
        console.log(glyphLine('brain2', `why ${first.slice(0, 40)}`, { result: `${n} sources` }));
        if (data.output) console.log(data.output);
        return;
      }
      const inResults = data.target?.status === 'in_results';
      console.log(glyphLine('brain2', `why ${noteId.slice(0, 8)} for "${first.slice(0, 40)}"`, { result: inResults ? `rank ${data.target.rank} ✔` : 'not returned ⚠' }));
      if (data.output) console.log(data.output);
    });

  brain
    .command('history')
    .description("A note's revision history, or with --rev the text of that revision")
    .argument('<noteId>', 'note id (full id)')
    .option('--rev <n>', "show this revision's markdown")
    .action(async (noteId, options) => {
      auth.requireAuth();
      if (options.rev !== undefined) {
        const rev = Number(options.rev);
        if (!Number.isInteger(rev) || rev < 1) throw new QuoxError('--rev must be a positive whole number.', 2);
        const ep = resolveEndpoint('notesq.notes.revision', { id: noteId, rev });
        const data = await client.get(ep.path, { service: ep.service });
        if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
        formatDetail({ rev: data.rev, action: data.action, author_kind: data.author_kind, created_at: data.created_at }, { format: program.opts().output });
        console.log('');
        console.log(data.markdown ?? '');
        return;
      }
      const ep = resolveEndpoint('notesq.notes.revisions', { id: noteId });
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service });
      } catch (e) {
        const bn = await brainNoteOn404(noteId, e);
        data = { revisions: [], editable: false, reason: feedReason(bn, 'revision history') };
        if (program.opts().output !== 'json') { console.log(data.reason); return; }
      }
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      formatOutput({ columns: ['rev', 'action', 'author_kind', 'created_at', 'content_hash'], headers: ['Rev', 'Action', 'Author', 'When', 'Hash'], rows: data.revisions || [] }, { format: program.opts().output });
    });

  brain
    .command('restore')
    .description("Restore a note to an earlier revision (recorded as a new revision). --expected-hash must be the note's current content_hash (see `quox brain read`).")
    .argument('<noteId>', 'note id')
    .argument('<rev>', 'revision number to restore (see `quox brain history`)')
    .requiredOption('--expected-hash <hash>', 'content_hash you read; a stale value is a conflict and nothing is restored')
    .action(async (noteId, revArg, options) => {
      auth.requireAuth();
      const rev = Number(revArg);
      if (!Number.isInteger(rev) || rev < 1) throw new QuoxError('<rev> must be a positive whole number.', 2);
      const gep = resolveEndpoint('notesq.notes.get', { id: noteId });
      // A soft-deleted note 404s on the live read; skip the fast-fail pre-check then, the service checks
      // expected_hash against the delete revision's hash atomically with the restore (409 below).
      let current;
      try {
        current = ((await client.get(gep.path, { service: gep.service })).note || {}).content_hash;
      } catch (e) {
        if (!(e instanceof QuoxApiError && e.status === 404)) throw e;
        current = options.expectedHash;
      }
      if (current !== options.expectedHash) {
        throw new QuoxError(`Conflict: note ${noteId} changed since hash ${options.expectedHash} (current_hash ${current || 'unknown'}). Nothing was restored. Re-run \`quox brain read ${noteId}\` and try again.`, 1);
      }
      const ep = resolveEndpoint('notesq.notes.restore', { id: noteId });
      let data;
      try {
        data = await client.post(ep.path, { service: ep.service, body: { rev, expected_hash: options.expectedHash } });
      } catch (e) {
        if (e instanceof QuoxApiError && e.status === 409) {
          const h = e.body && (e.body.currentHash || e.body.current_hash);
          throw new QuoxError(`Conflict (409): note ${noteId} changed since hash ${options.expectedHash} (current_hash ${h || 'unknown'}). Nothing was restored. Re-run \`quox brain read ${noteId}\` and try again.`, 1);
        }
        throw e;
      }
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      printSuccess(data.unchanged ? `Note ${noteId} already matches revision ${rev}.` : `Restored note ${noteId} to revision ${rev} (new rev ${data.revision?.rev ?? '?'}).`);
    });

  // ONE-BRAIN CX5: turn real usage into a labelled retrieval eval set.
  brain
    .command('judge')
    .description('Label a query: a note is relevant/irrelevant for it, or the query should abstain')
    .argument('<query>', 'the search query being judged')
    .argument('[noteId]', 'the note being judged (not needed with --should-abstain)')
    .option('--relevant', 'this note is a correct answer for the query')
    .option('--irrelevant', 'this note should not surface for the query')
    .option('--should-abstain', 'nothing in the brain should answer this query')
    .action(async (query, noteId, options) => {
      auth.requireAuth();
      const picked = ['relevant', 'irrelevant', 'shouldAbstain'].filter((k) => options[k]);
      if (picked.length !== 1) throw new QuoxError('Pick exactly one of --relevant, --irrelevant, --should-abstain.', 2);
      const verdict = options.shouldAbstain ? 'should_abstain' : options.relevant ? 'relevant' : 'irrelevant';
      if (verdict === 'should_abstain' && noteId) throw new QuoxError('--should-abstain judges the query, drop the note id.', 2);
      if (verdict !== 'should_abstain' && !noteId) throw new QuoxError(`--${verdict} needs a <noteId>.`, 2);
      const ep = resolveEndpoint('brain.judgements.create');
      const body = { query, verdict, source: 'cli' };
      if (noteId) body.noteId = noteId;
      const data = await client.post(ep.path, { service: ep.service, body });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('brain2', `judge "${query.slice(0, 40)}"`, { result: `${verdict}${noteId ? ` · note ${noteId}` : ''}${data.created === false ? ' · already recorded' : ''}` }));
    });

  brain
    .command('judgements')
    .description('List your relevance judgements (the eval set)')
    .option('--limit <n>', 'max rows (default 200, cap 1000)', '200')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.judgements.list');
      const data = await client.get(ep.path, { service: ep.service, query: { limit: Number(options.limit) } });
      const format = program.opts().output;
      if (format === 'json') { formatDetail(data, { format }); return; }
      formatOutput({
        columns: ['verdict', 'query', 'note', 'at'],
        headers: ['Verdict', 'Query', 'Note', 'At'],
        rows: (data.judgements || []).map((j) => ({ verdict: j.verdict, query: j.query, note: j.note_id || '-', at: j.created_at })),
      }, { format, emptyMessage: 'No judgements yet. Label some with `quox brain judge`.' });
    });

  // ONE-BRAIN CX6: topic subscriptions. A scheduler on the collector searches
  // each topic as you and posts new notes to your slot.
  brain
    .command('subscribe')
    .description('Tell a slot when new notes about a topic land in your brain')
    .argument('<topic>', 'the topic (a search query)')
    .requiredOption('--slot <name>', 'slot to notify')
    .action(async (topic, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.subscriptions.create');
      const data = await client.post(ep.path, { service: ep.service, body: { query: topic, slot: options.slot } });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      const sub = data.subscription || {};
      console.log(glyphLine('brain2', `subscribe "${topic.slice(0, 40)}"`, { result: `slot ${options.slot} · ${data.created === false ? (data.revived ? 'revived' : 'already subscribed') : 'subscribed'} · id ${sub.id || '?'}` }));
    });

  brain
    .command('subscriptions')
    .description('List your topic subscriptions')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.subscriptions.list');
      const data = await client.get(ep.path, { service: ep.service });
      const format = program.opts().output;
      if (format === 'json') { formatDetail(data, { format }); return; }
      formatOutput({
        columns: ['id', 'topic', 'slot', 'state', 'checked'],
        headers: ['ID', 'Topic', 'Slot', 'State', 'Last checked'],
        rows: (data.subscriptions || []).map((s) => ({
          id: s.id, topic: s.query, slot: s.slot,
          state: s.disabledAt ? `disabled: ${s.disabledReason || 'unknown'}` : (s.consecutiveFailures ? `failing (${s.consecutiveFailures})` : 'active'),
          checked: s.lastCheckedAt || 'not yet',
        })),
      }, { format, emptyMessage: 'No subscriptions. Add one with `quox brain subscribe "<topic>" --slot <name>`.' });
    });

  brain
    .command('unsubscribe')
    .description('Remove a topic subscription')
    .argument('<id>', 'subscription id from `quox brain subscriptions`')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.subscriptions.delete', { id });
      const data = await client.delete(ep.path, { service: ep.service });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('brain2', 'unsubscribe', { result: `removed ${id}` }));
    });

  brain
    .command('sources')
    .description('List the Feed connectors that can fill your brain, connected or not (state and last sync); the notebooks already holding notes are in brain status')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('brain.sources.list');
      const data = await client.get(ep.path, { service: ep.service });
      const format = program.opts().output;
      if (format === 'json') { formatDetail(data, { format }); return; }
      formatOutput({
        columns: ['type', 'state', 'scope', 'last'],
        headers: ['Type', 'State', 'Scope', 'Last sync'],
        rows: (data.sources || []).map((s) => ({
          type: s.sourceType,
          state: !s.connected ? s.status : (s.enabled ? 'on' : 'off'),
          scope: s.scope || '',
          last: s.last_status ? `${s.last_status}${s.last_count ? ` (${s.last_count})` : ''}` : 'never',
        })),
      }, { format, emptyMessage: 'No sources.' });
    });

  brain
    .command('source')
    .description('Turn a Feed source on or off and set its config (host paths need an org admin and the instance allow-list)')
    .argument('<type>', 'source type from `quox brain sources`, e.g. git, folder, transcript')
    .option('--enable', 'turn the source on')
    .option('--disable', 'turn the source off')
    .option('--scope <scope>', 'org or user')
    .option('--path <path>', 'set config.path')
    .option('--roots <paths>', 'set config.roots (comma-separated absolute paths)')
    .option('--config <json>', 'merge a JSON object into the config')
    .action(async (type, options) => {
      auth.requireAuth();
      if (options.enable && options.disable) throw new Error('Pass --enable or --disable, not both');
      let config;
      if (options.config !== undefined) {
        let parsed;
        try { parsed = JSON.parse(options.config); } catch { parsed = null; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('--config must be a JSON object');
        config = { ...parsed };
      }
      if (options.path) config = { ...(config || {}), path: options.path };
      if (options.roots) config = { ...(config || {}), roots: options.roots.split(',').map((r) => r.trim()).filter(Boolean) };
      const body = {};
      if (options.enable) body.enabled = true;
      if (options.disable) body.enabled = false;
      if (options.scope) body.scope = options.scope;
      if (config) body.config = config;
      if (Object.keys(body).length === 0) throw new Error('Nothing to change: pass --enable, --disable, --scope, --path, --roots or --config');
      const ep = resolveEndpoint('brain.sources.update', { type });
      const data = await client.put(ep.path, { service: ep.service, body });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      const src = data.source || {};
      console.log(glyphLine('brain2', `source ${type}`, { result: `${src.enabled ? 'on' : 'off'}${src.config ? ` · config ${JSON.stringify(src.config).slice(0, 80)}` : ''}` }));
    });

  brain
    .command('eval')
    .description('Score search on the searches you marked right or wrong: whether the right note came first and whether it held back when it should not answer (hit@1/3/k, MRR)')
    .option('--limit <n>', 'max judgements to score (1 to 200)', '200')
    .option('--k <n>', 'results fetched per query', '8')
    .action(async (options) => {
      auth.requireAuth();
      const k = Math.min(Math.max(parseInt(options.k, 10) || 8, 1), 50);
      const jep = resolveEndpoint('brain.judgements.list');
      // VULCAN on qortex-eval-read: a read chat can run with no card, and each distinct judged query is a search
      // (embedding spend and load), so the set is clamped and a cut set is reported, never scored silently partial.
      const limit = Math.min(Math.max(parseInt(options.limit, 10) || 200, 1), 200);
      const jdata = await client.get(jep.path, { service: jep.service, query: { limit } });
      const judgements = jdata.judgements || [];
      const available = Number.isFinite(Number(jdata.total)) ? Number(jdata.total) : null;
      const partial = available != null ? available > judgements.length : judgements.length >= limit;
      const sep = resolveEndpoint('brain.search.list');
      const searches = {};
      for (const q of [...new Set(judgements.map((j) => j.query))]) {
        searches[q] = await client.post(sep.path, { service: sep.service, body: { query: q, limit: k } });
      }
      const report = { ...scoreRetrievalEval(judgements, searches, k), judgementsEvaluated: judgements.length, judgementsAvailable: available, partial };
      if (program.opts().output === 'json') { console.log(JSON.stringify(report, null, 2)); return; }
      const scored = partial ? `${judgements.length} of ${available != null ? available : `at least ${judgements.length}`} judgements (limit ${limit})` : `${report.judgements} judgements`;
      console.log(glyphLine('brain2', 'eval', { result: `${report.queries} queries · ${scored}` }));
      const pct = (v) => (v == null ? 'n/a' : `${(v * 100).toFixed(0)}%`);
      formatOutput({
        columns: ['metric', 'value'],
        headers: ['Metric', 'Value'],
        rows: [
          { metric: `relevant-judged queries`, value: String(report.relevant.queries) },
          { metric: 'hit@1', value: pct(report.relevant.hitAt1) },
          { metric: 'hit@3', value: pct(report.relevant.hitAt3) },
          { metric: `hit@${k}`, value: pct(report.relevant.hitAtK) },
          { metric: 'MRR', value: report.relevant.mrr == null ? 'n/a' : report.relevant.mrr.toFixed(3) },
          { metric: 'irrelevant notes in top 3 (precision problems)', value: String(report.irrelevantInTop3) },
          { metric: 'should-abstain queries', value: String(report.abstain.queries) },
          { metric: 'abstained correctly', value: pct(report.abstain.rate) },
        ],
      }, { format: 'table' });
    });

  // BRAIN2-W8: portable export. Server streams every note visible to you (same
  // scope rule as search, vault exclusions respected). jsonl: one note per line
  // to stdout or --out <file> (-o is the global --output flag). markdown:
  // one .md file with YAML front matter per note, written under --out <dir>.
  brain
    .command('export')
    .description('Export your visible notes (jsonl to stdout/--out file, or markdown files into --out dir)')
    .option('--out <path>', 'file (jsonl) or directory (markdown); default stdout for jsonl')
    .option('--format <fmt>', 'jsonl or markdown', 'jsonl')
    .option('--scope <scope>', 'org | user | shared (default: all visible)')
    .action(async (options) => {
      auth.requireAuth();
      if (!['jsonl', 'markdown'].includes(options.format)) throw new QuoxError('--format must be jsonl or markdown.', 2);
      if (options.format === 'markdown' && !options.out) throw new QuoxError('--format markdown needs --out <directory>.', 2);
      const ep = resolveEndpoint('brain.export.get');
      const query = { format: 'jsonl' };
      if (options.scope) query.scope = options.scope;
      const data = await client.get(ep.path, { service: ep.service, query });
      const text = typeof data.text === 'string' ? data.text : '';
      const recs = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      if (options.format === 'jsonl') {
        if (options.out) writeFileSync(options.out, text);
        else process.stdout.write(text);
      } else {
        for (const r of recs) {
          const fm = { id: r.id, title: r.title, scope: r.scope, source: r.source, created_at: r.created_at, updated_at: r.updated_at, tags: r.tags, links: r.links, revision_count: r.revision_count };
          const file = join(options.out, r.scope || 'note', `${slug(r.title)}-${String(r.id).slice(0, 8)}.md`);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n${r.body || ''}\n`);
        }
      }
      if (options.out || program.opts().output !== 'json') {
        console.error(glyphLine('brain2', 'export', { result: `${recs.length} notes${options.out ? ` -> ${options.out}` : ''}` }));
      }
    });
}
