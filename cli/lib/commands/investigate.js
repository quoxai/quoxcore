/**
 * `quox investigate`: QINTEL Phase 4a, Investigation v1. No new table: CLI glue over governed verbs.
 *
 *   quox investigate open "<question>" [--context <text> | --context-file <path>] [--rounds N]
 *   quox investigate list | show <id>
 *   quox investigate add <id> --stage research|evaluate|plan|critique|revise (--file <md|-> | --text <t>)
 *   quox investigate research <id> "<question>"           (the `quox research ask` route, saved into the collection)
 *   quox investigate critique <id> [--lens <lensId>]      (the `quox lens apply` route on the latest plan/revise note)
 *   quox investigate decide <id> "<what>" --why <w> [--rejected <alt>...]   (the `quox brain decide` route)
 *   quox investigate close <id> --outcome no-action|stream --reason <r> [--stream-id <S>]
 *   quox investigate handoff <id> --roadmap <r> --stream-id <S> --name <n> [--no-phases]
 *                                                      (`quox plan add` + `plan --file` + `phase add` per plan phase + `note`)
 *   quox investigate handoff <id> --roadmap <r> --stream-id <S> --name <n> --propose
 *                                                      (QINTEL Q6: ONE QuoxProposals proposal with a quoxplan_handoff action,
 *                                                      `quox proposals create` route; a person decides it and the collector
 *                                                      creates the stream only: plan doc and phases are added afterwards by hand.
 *                                                      An agent actor (--as/QUOX_AS) must use --propose: agents propose, humans decide)
 *
 * Storage, all on existing routes:
 *   - the investigation IS an objective (tasks service) with metadata.kind = "investigation", created not started
 *     and with require_approval_before_start so an accidental `quox objective start` stops at a human gate;
 *   - its notes live in one NotesQ collection, inv-<last 8 of the objective id, lower case>;
 *   - the objective PATCH route cannot change metadata (it only takes title/description/budgets/team, and only
 *     while pending), so objective metadata is the BIRTH record and the live state (stage, round, decisions,
 *     outcome, stream) is held as properties on the investigation's state note ("Investigation: <question>"),
 *     which is revisioned like every NotesQ write;
 *   - closing cancels the objective: DELETE /api/objectives/:id (status "cancelled") is the only terminal state
 *     the objectives API lets a client set. The real outcome (no-action or stream) is on the state note.
 */

import { readFileSync } from 'node:fs';
import { resolveEndpoint } from '../api/endpoints.js';
import { resolveActing } from '../core/actingAs.js';
import { QuoxApiError, QuoxError } from '../core/errors.js';
import { formatOutput } from '../core/output.js';
import { line as glyphLine } from '../core/quoxglyph.js';
import { sendOneShot } from './chat.js';
import { RESEARCH_AGENT, extractSources, noteMarkdown as researchNoteMarkdown } from './research.js';
import { artifactIdFor } from './lens.js';
import { decisionProvenance, decisionMarkdown, titleOverlap, oppositePolarity, isDecisionNote, DECIDE_DUPE_THRESHOLD } from './brain.js';

export const STAGES = ['research', 'evaluate', 'plan', 'critique', 'revise'];
const OUTCOMES = ['no-action', 'stream'];
const DEFAULT_ROUNDS = 3;
const MAX_ROUNDS = 10;
const DEFAULT_LENS = 'honesty-and-claims';
const LENS_WAIT_MS = 5.5 * 60 * 1000;
const NOTES_LIMIT = 200;
const HANDOFF_SUMMARY_MAX = 2000; // the collector's cap on content/stream summary (services/collector/lib/proposals/store.js)
const HANDOFF_TAGS = ['qintel-investigation'];

/** Cap a string at `max` characters, ending in an ellipsis when cut. */
function capText(str, max) {
  const t = String(str ?? '');
  return t.length <= max ? t : `${t.slice(0, max - 1)}\u2026`;
}

/** The investigation's NotesQ collection: metadata.collection if set, else inv-<last 8 of the id, lower case>. */
export function collectionFor(objective) {
  const m = objective && objective.metadata;
  if (m && typeof m.collection === 'string' && m.collection) return m.collection;
  return `inv-${String(objective.id).slice(-8).toLowerCase()}`;
}

/** A revise closes a round: the next stage note after a revise opens round N+1. */
export function nextRound(state, _stage) {
  return state.lastStage === 'revise' ? state.round + 1 : state.round;
}

const isJson = (program) => program.opts().output === 'json' || program.opts().json === true;
const printJson = (d) => console.log(JSON.stringify(d, null, 2));
const say = (program, verb, result) => { if (!isJson(program)) console.log(`  ${glyphLine('quox', verb, { result })}`); };

/** First heading, else first non-empty line, squashed and cut to 80 chars. */
function summaryOf(md) {
  const text = String(md || '');
  const h = /^\s*#\s+(.+)$/m.exec(text);
  const first = h && text.trimStart().startsWith('#') ? h[1] : (text.split('\n').find((l) => l.trim()) || '');
  const s = first.replace(/\s+/g, ' ').trim();
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
}

/** Body without a leading "# heading" line (the stage title replaces it). */
function withoutLeadingHeading(md) {
  const text = String(md || '');
  return text.trimStart().startsWith('# ') ? text.trimStart().replace(/^#\s+.*(\r?\n)?/, '').replace(/^\s*\n/, '') : text;
}

const PHASE_TITLE_MAX = 200;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const ITEM_RE = /^(\s*)\d+[.)]\s+(.*)$/;

/**
 * The phases of a plan doc, in order: the top-level numbered list under the first heading that
 * contains "Phase" ("## Phases", "## Phases and acceptance") and has one. The section ends at the
 * next heading of the same or a higher level. An item's title is its text up to "Acceptance:"
 * (continuation lines included, bold markers and a trailing full stop dropped, capped at 200 chars);
 * the acceptance text stays in the plan doc only. No such section gives [].
 */
export function parsePlanPhases(md) {
  const lines = String(md || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const h = HEADING_RE.exec(lines[i]);
    if (!h || !/phase/i.test(h[2])) continue;
    const level = h[1].length;
    const items = [];
    let indent = null;
    for (let j = i + 1; j < lines.length; j += 1) {
      const nh = HEADING_RE.exec(lines[j]);
      if (nh && nh[1].length <= level) break;
      const it = ITEM_RE.exec(lines[j]);
      if (it && (indent === null || it[1].length <= indent)) {
        indent = it[1].length;
        items.push(it[2]);
      } else if (items.length && lines[j].trim() && !it && /^\s/.test(lines[j])) {
        items[items.length - 1] += ` ${lines[j].trim()}`;
      }
    }
    const titles = items
      .map((t) => t.split(/\bAcceptance\s*:/i)[0].replace(/\*\*/g, '').replace(/\s+/g, ' ').trim().replace(/[.;:,]+$/, '').trim())
      .filter(Boolean)
      .map((t) => (t.length > PHASE_TITLE_MAX ? t.slice(0, PHASE_TITLE_MAX) : t));
    if (titles.length) return titles;
  }
  return [];
}

/** Double-quoted for a POSIX shell, so a reported command can be pasted as is. */
function shq(s) {
  return `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c))).toString('utf8');
}

function readFileOrThrow(path, what) {
  try { return readFileSync(path, 'utf8'); } catch (e) { throw new QuoxError(`Cannot read ${what} ${path}: ${e.code || e.message}`, 2); }
}

export function registerInvestigateCommands(program, ctx) {
  const { client, auth } = ctx;
  const requireAuth = () => { if (auth && typeof auth.requireAuth === 'function') auth.requireAuth(); };

  /**
   * The agent this command acts as, or null for a person: the SAME resolution the client uses to pick the attach
   * token (core/client.js -> resolveActing): --as/QUOX_AS, else an explicit profile, else this session's sole attach.
   * So the refusal below and the bearer on the request can never disagree. ctx.resolveAttach is a test seam only.
   */
  async function actingAgent() {
    const r = await resolveActing({ explicitProfile: Boolean(ctx.config && ctx.config._explicitProfile), ...(ctx.resolveAttach ? { resolveAttach: ctx.resolveAttach } : {}) });
    return r && r.name ? r.name : null;
  }

  // ── store access, every call through an existing endpoint ───────────────

  const ep = (name, params) => resolveEndpoint(name, params);

  async function getObjective(id) {
    const e = ep('objectives.get', { id });
    try {
      return await client.get(e.path, { service: e.service });
    } catch (err) {
      if (err instanceof QuoxApiError && err.status === 404) throw new QuoxError(`No investigation ${id}: there is no objective with that id in this org. List them with \`quox investigate list\`.`, 1);
      if (err instanceof QuoxApiError && err.status === 403) throw new QuoxError(`No investigation ${id} in this org (the objectives route answered 403).`, 1);
      throw err;
    }
  }

  async function listCollection(collection) {
    const e = ep('notesq.notes.list');
    const data = await client.get(e.path, { service: e.service, query: { collection, limit: NOTES_LIMIT, archived: 'include' } });
    return data.notes || [];
  }

  async function getNote(id) {
    const e = ep('notesq.notes.get', { id });
    return (await client.get(e.path, { service: e.service })).note || {};
  }

  async function createNote(markdown, properties) {
    const e = ep('notesq.notes.create');
    const data = await client.post(e.path, { service: e.service, body: { scope: 'org', markdown, properties } });
    const note = data && data.note;
    if (!note || !note.id) throw new QuoxError('NotesQ returned no note id: nothing was saved.', 1);
    return note;
  }

  async function putNote(id, body) {
    const e = ep('notesq.notes.update', { id });
    try {
      return await client.put(e.path, { service: e.service, body });
    } catch (err) {
      if (err instanceof QuoxApiError && err.status === 409) throw new QuoxError(`Edit conflict: the investigation's state note ${id} changed while this ran. Nothing was written to it; re-run the command.`, 1);
      throw err;
    }
  }

  /** Load an investigation: objective (must be kind "investigation"), its notes, its live state. */
  async function load(id) {
    const objective = await getObjective(id);
    const meta = objective.metadata || {};
    if (meta.kind !== 'investigation') {
      throw new QuoxError(`Objective ${id} is not an investigation (metadata.kind is ${meta.kind ? `"${meta.kind}"` : 'not set'}). Open one with \`quox investigate open "<question>"\`.`, 1);
    }
    const collection = collectionFor(objective);
    const notes = (await listCollection(collection)).filter((n) => (n.properties || {}).inv_objective === objective.id);
    const stateNote = notes.find((n) => n.properties.inv_role === 'state') || null;
    const sp = (stateNote && stateNote.properties) || {};
    const stages = notes.filter((n) => n.properties.inv_role === 'stage')
      .sort((a, b) => (Number(a.properties.inv_seq) || 0) - (Number(b.properties.inv_seq) || 0));
    const state = {
      stage: sp.inv_stage || meta.stage || 'open',
      round: Number(sp.inv_round || meta.round || 1),
      rounds_cap: Number(sp.inv_rounds_cap || meta.rounds_cap || DEFAULT_ROUNDS),
      outcome: sp.inv_outcome || null,
      reason: sp.inv_reason || null,
      stream: sp.inv_stream || null,
      decisions: Array.isArray(sp.inv_decisions) ? sp.inv_decisions : [],
      world_decisions: Array.isArray(sp.inv_world_decisions) ? sp.inv_world_decisions : [],
      handoff_proposal: sp.inv_handoff_proposal || null,
    };
    return { objective, meta, collection, stateNote, stages, state };
  }

  function requireOpen(inv) {
    if (inv.state.outcome) {
      throw new QuoxError(`Investigation ${inv.objective.id} is already closed (outcome ${inv.state.outcome}${inv.state.stream ? `, stream ${inv.state.stream}` : ''}). Nothing was written.`, 1);
    }
    if (!inv.stateNote) {
      throw new QuoxError(`Investigation ${inv.objective.id} has no state note in collection ${inv.collection}, so its stage and round cannot be recorded. Nothing was written.`, 1);
    }
  }

  /** The round a new stage note lands in; refuses a round past the cap before anything is written. */
  function roundFor(inv, stage) {
    const round = nextRound({ round: inv.state.round, lastStage: inv.state.stage }, stage);
    if (round > inv.state.rounds_cap) {
      throw new QuoxError(
        `Refused: a ${stage} note now would open round ${round}, past this investigation's round cap of ${inv.state.rounds_cap}. Nothing was written. ` +
        `Wrap it up instead: \`quox investigate decide ${inv.objective.id} "<what>" --why "<why>"\`, then \`close ${inv.objective.id} --outcome no-action --reason "<why>"\` or \`handoff ${inv.objective.id} --roadmap <r> --stream-id <S> --name "<name>"\`.`,
        1,
      );
    }
    return round;
  }

  /** Merge properties into the state note and append one log line (optimistic concurrency, never retried). */
  async function updateState(inv, patch, logLine) {
    const cur = await getNote(inv.stateNote.id);
    const properties = { ...(cur.properties || {}) };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null) delete properties[k];
      else properties[k] = v;
    }
    const markdown = `${String(cur.markdown ?? '').replace(/\s+$/, '')}\n- ${new Date().toISOString()} ${logLine}\n`;
    return putNote(inv.stateNote.id, { markdown, properties, base_hash: cur.content_hash });
  }

  async function writeStage(inv, stage, round, title, body, extraProps = {}) {
    const properties = {
      collection: inv.collection,
      tags: ['investigation', stage],
      inv_role: 'stage',
      inv_objective: inv.objective.id,
      inv_stage: stage,
      inv_round: round,
      inv_seq: inv.stages.length + 1,
      ...extraProps,
    };
    const note = await createNote(`# ${title}\n\n${String(body).replace(/\s+$/, '')}\n`, properties);
    const rev = await updateState(inv, { inv_stage: stage, inv_round: round }, `${title} (note ${note.id})`);
    return { note, title, round, stage, state_revision: rev && rev.revision ? rev.revision.rev : null };
  }

  function latestPlanNote(inv) {
    const plans = inv.stages.filter((n) => ['plan', 'revise'].includes(n.properties.inv_stage));
    if (!plans.length) {
      throw new QuoxError(`Investigation ${inv.objective.id} has no plan or revise note yet. Add one first: \`quox investigate add ${inv.objective.id} --stage plan --file plan.md\`. Nothing was written.`, 1);
    }
    return plans[plans.length - 1];
  }

  async function cancelObjective(id) {
    const e = ep('objectives.cancel', { id });
    const data = await client.delete(e.path, { service: e.service });
    return (data && data.status) || 'cancelled';
  }

  function printStageResult(r, inv) {
    if (isJson(program)) return printJson({ objective_id: inv.objective.id, collection: inv.collection, stage: r.stage, round: r.round, rounds_cap: inv.state.rounds_cap, note_id: r.note.id, title: r.title, state_revision: r.state_revision });
    console.log(`Added ${r.title}`);
    console.log(`  note ${r.note.id} in collection ${inv.collection} · round ${r.round} of ${inv.state.rounds_cap}${r.state_revision != null ? ` · state note rev ${r.state_revision}` : ''}`);
    say(program, `investigate ${r.stage}`, `note ${r.note.id}`);
  }

  const inv = program
    .command('investigate')
    .description('Investigations: a question taken through optional research, plan, critique and revise rounds to a decision, ending in no action or a QuoxPlan stream (objective + NotesQ collection + brain decisions)');

  // ── open ─────────────────────────────────────────────────────────────

  inv
    .command('open <question>')
    .description('Open an investigation: a not-started objective (metadata.kind investigation) plus its state note in a new NotesQ collection')
    .option('--context <text>', 'background for the investigation, inline')
    .option('--context-file <path>', 'read the background from a file instead (terminal only: chat cannot read server files)')
    .option('--rounds <n>', `round cap, 1 to ${MAX_ROUNDS} (a revise closes a round)`, String(DEFAULT_ROUNDS))
    .action(async (question, options) => {
      requireAuth();
      const q = String(question || '').trim();
      if (!q) throw new QuoxError('Give the question: quox investigate open "<question>"', 2);
      const cap = Number(options.rounds);
      if (!/^\d+$/.test(String(options.rounds).trim()) || cap < 1 || cap > MAX_ROUNDS) {
        throw new QuoxError(`--rounds must be a whole number from 1 to ${MAX_ROUNDS}, got "${options.rounds}".`, 2);
      }
      // QINTEL 4a: the file read is its own option so chat's filesystem guard can refuse it by name (validate.js
      // FS_LEAF_REVIEWED); --context never touches the disk. The old "@file" form is refused, not silently stored.
      if (options.context !== undefined && options.contextFile !== undefined) throw new QuoxError('Give --context or --context-file, not both.', 2);
      if (typeof options.context === 'string' && /^@\S/.test(options.context)) {
        throw new QuoxError(`--context takes the text itself. To read it from a file use --context-file ${options.context.slice(1)}`, 2);
      }
      let context = options.contextFile !== undefined ? readFileOrThrow(options.contextFile, 'context file') : options.context;
      context = context ? String(context).trim() : '';

      const metadata = { kind: 'investigation', question: q, rounds_cap: cap, round: 1, stage: 'open', outcome: null };
      const body = { title: `Investigation: ${q}`.slice(0, 200), require_approval_before_start: true, metadata };
      if (context) body.description = context.slice(0, 5000);
      const ce = ep('objectives.create');
      const objective = await client.post(ce.path, { service: ce.service, body });
      if (!objective || !objective.id) throw new QuoxError('The objectives route returned no id: nothing was opened.', 1);
      const collection = collectionFor(objective);

      const md = [
        `# Investigation: ${q}`, '',
        `**Question:** ${q}`, '',
        `**Objective:** ${objective.id} (not started)`, '',
        `**Collection:** ${collection}`, '',
        `**Round cap:** ${cap}`, '',
        '## Context', '', context || '_None given._', '',
        '## Log', '',
        `- ${new Date().toISOString()} opened`,
      ].join('\n');
      let stateNote;
      try {
        stateNote = await createNote(`${md}\n`, {
          collection,
          tags: ['investigation', 'state'],
          inv_role: 'state',
          inv_objective: objective.id,
          inv_stage: 'open',
          inv_round: 1,
          inv_rounds_cap: cap,
        });
      } catch (err) {
        throw new QuoxError(`Objective ${objective.id} was created but its state note was not saved (${err.message}). Cancel it with \`quox objective cancel ${objective.id}\` and open again.`, 1);
      }

      const out = { objective_id: objective.id, status: objective.status || 'pending', corr_id: objective.corr_id || null, collection, state_note_id: stateNote.id, rounds_cap: cap, question: q };
      if (isJson(program)) return printJson(out);
      const id = objective.id;
      console.log(`Investigation opened: ${id}`);
      console.log(`  objective ${id} (${out.status}, not started${out.corr_id ? `; evidence corr ${out.corr_id}` : ''})`);
      console.log(`  collection ${collection} · state note ${stateNote.id} · round 1 of ${cap}`);
      console.log('Next (every stage is optional):');
      console.log(`  quox investigate research ${id} "<sub-question>"`);
      console.log(`  quox investigate add ${id} --stage plan --file plan.md`);
      console.log(`  quox investigate critique ${id}`);
      console.log(`  quox investigate decide ${id} "<what>" --why "<why>"`);
      console.log(`  quox investigate close ${id} --outcome no-action --reason "<why>"`);
      console.log(`  quox investigate handoff ${id} --roadmap <roadmap> --stream-id <ID> --name "<name>"`);
      say(program, 'investigate open', `objective ${id}`);
    });

  // ── list / show ──────────────────────────────────────────────────────

  inv
    .command('list')
    .description('List investigations (objectives whose metadata.kind is investigation) with stage, round and outcome')
    .option('--limit <n>', 'objectives to scan (newest first)', '200')
    .action(async (options) => {
      requireAuth();
      const le = ep('objectives.list');
      const data = await client.get(le.path, { service: le.service, query: { limit: options.limit } });
      const objectives = (data.objectives || data || []).filter((o) => o && o.metadata && o.metadata.kind === 'investigation');
      const ne = ep('notesq.notes.list');
      const states = objectives.length
        ? ((await client.get(ne.path, { service: ne.service, query: { tag: 'investigation', limit: NOTES_LIMIT, archived: 'include' } })).notes || [])
          .filter((n) => n.properties && n.properties.inv_role === 'state')
        : [];
      const rows = objectives.map((o) => {
        const sp = (states.find((n) => n.properties.inv_objective === o.id) || {}).properties || {};
        return {
          id: o.id,
          question: o.metadata.question || o.title,
          status: o.status,
          stage: sp.inv_stage || o.metadata.stage || 'open',
          round: Number(sp.inv_round || o.metadata.round || 1),
          rounds_cap: Number(sp.inv_rounds_cap || o.metadata.rounds_cap || DEFAULT_ROUNDS),
          outcome: sp.inv_outcome || null,
          stream: sp.inv_stream || null,
          created_at: o.created_at || null,
        };
      });
      if (isJson(program)) return printJson(rows);
      formatOutput({
        columns: ['id', 'question', 'stage', 'round', 'outcome', 'status', 'created_at'],
        headers: ['ID', 'Question', 'Stage', 'Round', 'Outcome', 'Objective', 'Created'],
        rows: rows.map((r) => ({ ...r, round: `${r.round}/${r.rounds_cap}`, outcome: r.outcome ? `${r.outcome}${r.stream ? ` ${r.stream}` : ''}` : '-' })),
      }, { format: program.opts().output, emptyMessage: 'No investigations. Open one with `quox investigate open "<question>"`.' });
    });

  inv
    .command('show <id>')
    .description('Show an investigation: question, state, notes by stage, decisions, outcome')
    .action(async (id) => {
      requireAuth();
      const i = await load(id);
      const byStage = {};
      for (const s of STAGES) byStage[s] = [];
      for (const n of i.stages) {
        const s = n.properties.inv_stage;
        (byStage[s] || (byStage[s] = [])).push({ id: n.id, title: n.title, round: n.properties.inv_round, updated_at: n.updated_at || null });
      }
      const result = {
        objective: { id: i.objective.id, title: i.objective.title, status: i.objective.status, corr_id: i.objective.corr_id || null, created_at: i.objective.created_at || null },
        question: i.meta.question || i.objective.title,
        collection: i.collection,
        state_note_id: i.stateNote ? i.stateNote.id : null,
        state: i.state,
        stages: byStage,
      };
      if (isJson(program)) return printJson(result);
      console.log(`Investigation ${i.objective.id}: ${result.question}`);
      console.log(`  objective ${i.objective.status}${result.objective.corr_id ? ` · corr ${result.objective.corr_id}` : ''}`);
      console.log(`  collection ${i.collection} · state note ${result.state_note_id || '(missing)'}`);
      console.log(`  stage ${i.state.stage} · round ${i.state.round} of ${i.state.rounds_cap}`);
      console.log(`  outcome ${i.state.outcome ? `${i.state.outcome}${i.state.stream ? ` (stream ${i.state.stream})` : ''}${i.state.reason ? `: ${i.state.reason}` : ''}` : 'open'}`);
      for (const s of STAGES) {
        if (!byStage[s].length) continue;
        console.log(`\n${s}:`);
        for (const n of byStage[s]) console.log(`  ${n.title}  (note ${n.id})`);
      }
      console.log(`\ndecisions: ${i.state.decisions.length ? i.state.decisions.join(', ') : 'none recorded'}`);
    });

  // ── add ──────────────────────────────────────────────────────────────

  inv
    .command('add <id>')
    .description('Add a stage note (research, evaluate, plan, critique, revise) to the investigation\'s collection')
    .requiredOption('--stage <stage>', STAGES.join('|'))
    .option('--file <path>', "markdown from a file ('-' reads stdin)")
    .option('--text <text>', 'the note text inline')
    .action(async (id, options) => {
      requireAuth();
      if (!STAGES.includes(options.stage)) throw new QuoxError(`--stage must be one of: ${STAGES.join(', ')}`, 2);
      if (options.file !== undefined && options.text !== undefined) throw new QuoxError('Use --file or --text, not both.', 2);
      let body;
      if (options.file !== undefined) body = options.file === '-' ? await readStdin() : readFileOrThrow(options.file, 'file');
      else if (options.text !== undefined) body = options.text;
      else throw new QuoxError('add needs the note body: --file <md|-> or --text "<text>".', 2);
      if (!String(body).trim()) throw new QuoxError('The note body is empty. Nothing was written.', 2);

      const i = await load(id);
      requireOpen(i);
      const round = roundFor(i, options.stage);
      const title = `${options.stage} r${round}: ${summaryOf(body)}`;
      const r = await writeStage(i, options.stage, round, title, withoutLeadingHeading(body));
      printStageResult(r, i);
    });

  // ── research ─────────────────────────────────────────────────────────

  inv
    .command('research <id> <question>')
    .description('Ask the research agent (the `quox research ask` route) and save the answer as a research note in the investigation')
    .action(async (id, question, options) => {
      requireAuth();
      const q = String(question || '').trim();
      if (!q) throw new QuoxError('Give the research question: quox investigate research <id> "<question>"', 2);
      const i = await load(id);
      requireOpen(i);
      const round = roundFor(i, 'research');

      const { data, sessionId } = await sendOneShot(client, { message: q, agent: RESEARCH_AGENT });
      const raw = data && (data.result ?? data.response ?? data.text);
      const answer = typeof raw === 'string' ? raw : '';
      if (!answer.trim()) throw new QuoxError(`The research agent returned no answer${data && data.error ? ` (${data.error})` : ''}. Nothing was saved.`, 1);
      const toolsUsed = Array.isArray(data.tools_used) ? [...new Set(data.tools_used.map((t) => (typeof t === 'string' ? t : t && (t.name || t.tool))).filter(Boolean))] : [];
      const agent = data.agent_used || RESEARCH_AGENT;
      const sources = extractSources(answer);
      const title = `research r${round}: ${summaryOf(q)}`;
      const body = withoutLeadingHeading(researchNoteMarkdown({ question: q, answer, sources, toolsUsed, agent }));
      const r = await writeStage(i, 'research', round, title, body, sessionId ? { inv_conversation: sessionId } : {});
      if (isJson(program)) return printJson({ objective_id: i.objective.id, collection: i.collection, stage: 'research', round, note_id: r.note.id, title, agent, sources, tools_used: toolsUsed, conversation_id: sessionId || null, answer });
      console.log(answer.trim());
      console.log('');
      console.log(sources.length ? `Sources: ${sources.length} URL(s) cited in the answer (the route does not report which pages were read).` : 'Sources: none. The agent cited no URL in its answer.');
      console.log(`Tools called: ${toolsUsed.length ? toolsUsed.join(', ') : 'none'}`);
      printStageResult(r, i);
    });

  // ── critique ─────────────────────────────────────────────────────────

  inv
    .command('critique <id>')
    .description('Apply a QuoxLens lens (the `quox lens apply` route) to the latest plan or revise note and save its findings as a critique note')
    .option('--lens <lensId>', 'lens id (see `quox lens list`)', DEFAULT_LENS)
    .action(async (id, options) => {
      requireAuth();
      const i = await load(id);
      requireOpen(i);
      const round = roundFor(i, 'critique');
      const target = latestPlanNote(i);
      const full = await getNote(target.id);
      const content = String(full.markdown ?? '');
      if (!content.trim()) throw new QuoxError(`The latest plan note ${target.id} is empty: nothing to critique. Nothing was written.`, 1);
      const artifact = { kind: 'text', id: artifactIdFor(content), content, title: target.title };
      const le = ep('lens.apply');
      const data = await client.post(le.path, { service: le.service, body: { lens_id: options.lens, mode: 'single', artifact }, timeout: LENS_WAIT_MS, retries: 0 });
      if (!data || typeof data !== 'object' || !data.verdict) throw new QuoxError('QuoxLens returned no verdict. Nothing was saved.', 1);

      const v = data.verdict || {};
      const a = data.applied || {};
      const findings = Array.isArray(data.findings) ? data.findings : [];
      const lines = [
        `**Lens:** ${a.lens_id || options.lens}${a.version ? ` v${a.version}` : ''}${a.unproven ? ' (unproven: no measured lift)' : ''}`, '',
        `**Target:** note ${target.id} (${target.title})`, '',
        `**Disposition:** ${v.disposition || '-'} · **Confidence:** ${v.confidence ?? '-'}${a.model ? ` · **Model:** ${a.model}` : ''}`, '',
      ];
      if (v.summary) lines.push(v.summary, '');
      lines.push(`## Findings (${findings.length})`, '');
      if (!findings.length) lines.push('_The lens returned no findings._');
      for (const f of findings) {
        lines.push(`- [${f.severity || '-'}] ${f.class || '-'}: ${f.claim || ''}`);
        for (const e of Array.isArray(f.evidence) ? f.evidence : []) if (e && e.quote) lines.push(`  - "${e.quote}"${e.at ? ` (${e.at})` : ''}`);
      }
      if (Array.isArray(a.blind_spots) && a.blind_spots.length) lines.push('', `**Blind spots:** ${a.blind_spots.join(', ')}`);
      if (data.evidence && data.evidence.corr) lines.push('', `**Evidence:** ${data.evidence.corr}`);
      const lensId = a.lens_id || options.lens;
      const title = `critique r${round}: ${lensId} on ${String(target.title || target.id).replace(/:.*$/, '')}`;
      const r = await writeStage(i, 'critique', round, title, lines.join('\n'), { inv_lens: lensId, inv_target: target.id });
      if (isJson(program)) return printJson({ objective_id: i.objective.id, collection: i.collection, stage: 'critique', round, note_id: r.note.id, title, target_note_id: target.id, lens: lensId, verdict: v, findings, evidence: data.evidence || null });
      console.log(`disposition: ${v.disposition || '-'} · confidence ${v.confidence ?? '-'} · findings ${findings.length}${data.evidence && data.evidence.corr ? ` · evidence ${data.evidence.corr}` : ''}`);
      printStageResult(r, i);
    });

  // ── decide ───────────────────────────────────────────────────────────

  inv
    .command('decide <id> <what>')
    .description('Record a decision (the `quox brain decide` route) with provenance naming the investigation')
    .requiredOption('--why <reason>', 'why it was decided')
    .option('--rejected <alt>', 'alternative considered and rejected (repeatable)', (v, acc) => acc.concat(v), [])
    .option('--scope <scope>', 'org (default, like the investigation notes) or private', 'org')
    .option('--force', 'save even when a strong existing match is found')
    .option('--link', 'when the same decision is already saved, link that note to this investigation instead of saving a second one')
    .option('--no-world', 'do not record it in your LUCID World Model')
    .action(async (id, what, options) => {
      requireAuth();
      if (options.link && options.force) throw new QuoxError('Give --link or --force, not both.', 2);
      if (!['private', 'org'].includes(options.scope)) throw new QuoxError('--scope must be private or org.', 2);
      const i = await load(id);
      requireOpen(i);
      const prov = { ...decisionProvenance(), investigation: i.objective.id, collection: i.collection };
      const title = `Decision: ${what}`.slice(0, 200);
      let markdown = decisionMarkdown({ what, why: options.why, rejected: options.rejected, prov });

      const se = ep('brain.search.list');
      const found = await client.post(se.path, { service: se.service, body: { query: what, limit: 5 } });
      const insufficient = found.insufficient === true || (found.relevance && found.relevance.insufficient === true);
      const bare = (r) => String(r.title || '').replace(/^Decision:\s*/i, '');
      const matches = insufficient ? [] : (found.results || []).filter((r) => isDecisionNote(r) && titleOverlap(what, bare(r)) >= DECIDE_DUPE_THRESHOLD);
      const dupe = matches.find((r) => !oppositePolarity(what, bare(r)));
      const reversed = dupe ? null : matches[0];
      if (reversed && (reversed.noteId || reversed.title)) {
        markdown = decisionMarkdown({ what, why: options.why, rejected: options.rejected, prov: { ...prov, supersedes: reversed.noteId || reversed.title } });
      }
      // QINTEL #5532 (2026-11-12 chat drive): the same decision already saved for an earlier investigation is LINKED with
      // --link (no second note), instead of the only way past the dedupe being --force (a duplicate).
      if (options.link && !(dupe && dupe.noteId)) throw new QuoxError('Nothing to --link: no saved decision matches this one. Run decide without --link to save it.', 2);
      if (dupe && !options.force && !options.link) {
        if (isJson(program)) printJson({ saved: false, reason: 'existing_match', match: { noteId: dupe.noteId, title: dupe.title, kind: dupe.kind } });
        else {
          console.log(`Not saved: an existing decision matches: ${dupe.title || 'untitled'} (note ${dupe.noteId || '?'}).`);
          console.log('Re-run with --link to attach that decision to this investigation, or --force to save a second one anyway.');
        }
        process.exitCode = 1;
        return;
      }
      let data;
      if (options.link) {
        data = { noteId: dupe.noteId, status: 'linked' };
      } else {
        const ce = ep('brain.capture.create');
        data = await client.post(ce.path, { service: ce.service, body: { title, text: markdown.replace(/^# .*\n\n/, ''), tags: ['decision', 'investigation'], scope: options.scope === 'org' ? 'org' : 'user' } });
        if (!data || !data.noteId) throw new QuoxError('The brain returned no note id for the decision, so it is not linked to the investigation.', 1);
      }
      // QINTEL 4a: the decision also lands in the LUCID World Model so LUCID ranks what matters against it. The store sets
      // the standing from the credential: a person running this lands confirmed, an agent (attached session) lands
      // proposed until a person confirms it (`quox lucid goals confirm`). A failed write is reported, never hidden; the
      // brain decision above is already saved either way.
      let world = null;
      if (options.world !== false) {
        // The same resolution the client uses for the bearer: an implicit attach is the agent, never a person.
        const agent = await actingAgent();
        const we = ep('lucid.world.create');
        try {
          const wd = await client.post(we.path, { service: we.service, body: {
            kind: 'decision', status: 'decided', question: String(i.meta.question || i.objective.title || what).slice(0, 500),
            choice: what, rationale: options.why, decided_by: agent ? `agent.${agent}` : 'person (quox investigate decide)',
            scope: 'user', source_ref: `investigation:${i.objective.id}`,
          } });
          const e = wd && wd.entity;
          world = e && e.id ? { id: e.id, standing: (e.provenance && e.provenance.inference_status) || null } : { error: 'no entity id returned' };
        } catch (err) {
          world = { error: err && err.message ? err.message : String(err) };
        }
      }
      const decisions = [...i.state.decisions, String(data.noteId)];
      const statePatch = { inv_decisions: decisions };
      if (world && world.id) statePatch.inv_world_decisions = [...i.state.world_decisions, world.id];
      const rev = await updateState(i, statePatch, `decision ${data.noteId}: ${what}`);
      const out = { objective_id: i.objective.id, decision_note_id: data.noteId, status: data.status || null, decisions, state_revision: rev && rev.revision ? rev.revision.rev : null, ...(data.evidence ? { evidence: data.evidence } : {}), ...(reversed ? { reverses: { noteId: reversed.noteId, title: reversed.title } } : {}), ...(world ? { world } : {}) };
      if (isJson(program)) return printJson(out);
      console.log(options.link ? `Existing decision linked: note ${data.noteId} is now this investigation's decision (${i.objective.id}); no second note saved.` : `Decision recorded: note ${data.noteId} (${data.status || 'saved'}), linked to investigation ${i.objective.id}.`);
      if (reversed) console.log(`  reverses ${reversed.title || 'untitled'} (note ${reversed.noteId || '?'})`);
      if (world && world.id) console.log(`  World Model: ${world.id} (${world.standing === 'proposed' ? 'proposed: confirm it with `quox lucid goals confirm ' + world.id + '`' : world.standing || 'recorded'})`);
      else if (world) console.log(`  World Model: not recorded (${world.error}). The decision note is saved; add it with \`quox lucid goals add --as decision\`.`);
      say(program, 'investigate decide', `note ${data.noteId}`);
    });

  // ── close ────────────────────────────────────────────────────────────

  inv
    .command('close <id>')
    .description('Close an investigation: no-action, or stream (linking an existing QuoxPlan stream). Cancels the objective; the outcome is recorded on the state note')
    .requiredOption('--outcome <outcome>', OUTCOMES.join('|'))
    .requiredOption('--reason <reason>', 'why it ends this way')
    .option('--stream-id <id>', 'with --outcome stream: the existing QuoxPlan stream it became (to create one, use `handoff`)')
    .action(async (id, options) => {
      requireAuth();
      if (!OUTCOMES.includes(options.outcome)) throw new QuoxError(`--outcome must be one of: ${OUTCOMES.join(', ')}`, 2);
      if (options.outcome === 'stream' && !options.streamId) {
        throw new QuoxError('--outcome stream needs --stream-id <existing stream>. To create the stream from the investigation\'s plan, use `quox investigate handoff`.', 2);
      }
      const i = await load(id);
      requireOpen(i);
      // QINTEL Q6: a proposed handoff is decided by a person and carried out by the collector. Closing as "stream"
      // before that handoff is submitted (the stream exists and was read back) would record an outcome that may never happen.
      if (options.outcome === 'stream' && i.state.stage === 'awaiting-decision' && i.state.handoff_proposal) {
        const pid = i.state.handoff_proposal;
        const ge = ep('proposals.get', { id: pid });
        const shown = await client.get(ge.path, { service: ge.service });
        const p = (shown && shown.proposal) || {};
        const hs = p.handoff && p.handoff.state ? p.handoff.state : null;
        if (hs !== 'submitted') {
          throw new QuoxError(`Refused: investigation ${i.objective.id} is awaiting a decision on handoff proposal ${pid}, and its handoff is ${hs ? `"${hs}"` : `not available (proposal state ${p.effective_state || p.state || 'unknown'})`}, not "submitted". Nothing was written. Check it with \`quox proposals show ${pid}\`; close as stream once the stream exists, or close --outcome no-action if it was rejected.`, 1);
        }
      }
      let planNoteId = null;
      if (options.outcome === 'stream') {
        const ge = ep('quoxplan.stream.get', { id: options.streamId });
        try {
          await client.get(ge.path, { service: ge.service });
        } catch (err) {
          if (err instanceof QuoxApiError && err.status === 404) throw new QuoxError(`QuoxPlan stream not found: ${options.streamId}. Nothing was written.`, 1);
          throw err;
        }
        const ne = ep('quoxplan.stream.notes.create', { id: options.streamId });
        const note = await client.post(ne.path, { service: ne.service, body: { body: linkText(i, null, options.reason), actor: 'quox-cli' } });
        planNoteId = note && note.id != null ? note.id : null;
      }
      const objectiveStatus = await cancelObjective(i.objective.id);
      const rev = await updateState(i, { inv_outcome: options.outcome, inv_reason: options.reason, inv_stage: 'closed', inv_stream: options.outcome === 'stream' ? options.streamId : undefined }, `closed: ${options.outcome}${options.streamId ? ` (stream ${options.streamId})` : ''}: ${options.reason}`);
      const out = { objective_id: i.objective.id, outcome: options.outcome, reason: options.reason, objective_status: objectiveStatus, stream_id: options.outcome === 'stream' ? options.streamId : null, quoxplan_note_id: planNoteId, state_revision: rev && rev.revision ? rev.revision.rev : null };
      if (isJson(program)) return printJson(out);
      console.log(`Investigation ${i.objective.id} closed: ${options.outcome}${out.stream_id ? ` (stream ${out.stream_id}, QuoxPlan note #${planNoteId})` : ''}.`);
      console.log(`  objective ${objectiveStatus} (the only terminal status the objectives API offers; the outcome is on state note ${i.stateNote.id})`);
      say(program, 'investigate close', options.outcome);
    });

  function linkText(i, planNote, reason) {
    const q = i.meta.question || i.objective.title;
    return [
      `From investigation ${i.objective.id}: "${q}".`,
      `Stage notes: NotesQ collection ${i.collection} (quox investigate show ${i.objective.id}).`,
      planNote ? `Plan doc taken from note ${planNote.id} (${planNote.title}).` : null,
      i.state.decisions.length ? `Decisions: ${i.state.decisions.join(', ')}.` : null,
      reason ? `Reason: ${reason}` : null,
    ].filter(Boolean).join(' ');
  }

  // ── handoff --propose (QINTEL Q6) ───────────────────────────────────

  /** The proposal summary: the latest plan/revise note excerpt plus the decisions, capped at the collector's 2000. */
  function handoffSummary(i, planNote, planBody) {
    const decisions = i.state.decisions.length ? `\n\nDecisions: ${i.state.decisions.join(', ')}.` : '';
    const head = `Plan (note ${planNote.id}): `;
    const room = HANDOFF_SUMMARY_MAX - head.length - decisions.length;
    const excerpt = withoutLeadingHeading(planBody).trim();
    if (room < 50) return capText(`${head}${excerpt}${decisions}`, HANDOFF_SUMMARY_MAX);
    return `${head}${capText(excerpt, room)}${decisions}`;
  }

  async function proposeHandoff(id, options, agent) {
    const i = await load(id);
    requireOpen(i);
    const planNote = latestPlanNote(i);
    const full = await getNote(planNote.id);
    const planBody = String(full.markdown ?? '').replace(/^#\s+(?:plan|revise)\s+r\d+:\s*/i, '# ');
    if (!planBody.trim()) throw new QuoxError(`The latest plan note ${planNote.id} is empty, so there is nothing to propose. Nothing was written.`, 1);
    const question = i.meta.question || i.objective.title;
    const summary = handoffSummary(i, planNote, planBody);
    const body = {
      content: { title: capText(`Hand off investigation: ${question}`, 500), summary, investigation: { objective_id: i.objective.id, collection: i.collection } },
      action: { quoxplan_handoff: { roadmap_id: options.roadmap, stream: { id: options.streamId, name: options.name, summary, tags: [...HANDOFF_TAGS] } } },
      risk: 'low',
      sources: [{ type: 'finding', ref: `investigation:${i.objective.id}` }],
    };
    // Deterministic key: a re-run (or a retry after a timeout) replays the same proposal instead of making a second one.
    const key = `investigate-handoff:${i.objective.id}:${options.streamId}`;
    const pe = ep('proposals.create');
    const data = await client.post(pe.path, { service: pe.service, headers: { 'Idempotency-Key': key }, body });
    const p = (data && data.proposal) || {};
    if (!p.id) throw new QuoxError('QuoxProposals returned no proposal id: nothing is waiting on a decision. Nothing was written to the investigation.', 1);
    const replay = Boolean(data && data.replay);
    let stateRevision = null;
    if (i.state.handoff_proposal !== p.id || i.state.stage !== 'awaiting-decision') {
      const rev = await updateState(i, { inv_handoff_proposal: p.id, inv_stage: 'awaiting-decision' }, `handoff proposed: proposal ${p.id} for stream ${options.streamId} on ${options.roadmap}${agent ? ` (by agent ${agent})` : ''}`);
      stateRevision = rev && rev.revision ? rev.revision.rev : null;
    }
    const rev1 = p.current_revision ?? 1;
    const round1 = p.current_round ?? 1;
    const phaseTitles = options.phases !== false ? parsePlanPhases(planBody) : [];
    const followUp = [
      `quox plan plan ${options.streamId} --file <plan.md>`,
      ...phaseTitles.map((t) => `quox plan phase ${options.streamId} add ${shq(t)}`),
      `quox investigate close ${i.objective.id} --outcome stream --stream-id ${options.streamId} --reason "<why>"`,
    ];
    const out = {
      objective_id: i.objective.id, proposal_id: p.id, replay, idempotency_key: key, stage: 'awaiting-decision',
      roadmap: options.roadmap, stream_id: options.streamId, plan_note_id: planNote.id, state_revision: stateRevision,
      next: [`quox proposals show ${p.id}`, `quox proposals decide ${p.id} --approve --rev ${rev1} --round ${round1}`],
      after_approval: followUp,
    };
    if (isJson(program)) return printJson(out);
    console.log(replay
      ? `Handoff already proposed: proposal ${p.id} (same key ${key}; no second proposal).`
      : `Handoff proposed: proposal ${p.id} (stream ${options.streamId} on ${options.roadmap}), waiting on a person's decision.`);
    console.log(`  investigation ${i.objective.id} is at stage awaiting-decision (state note ${i.stateNote.id}); QuoxPlan was not touched`);
    console.log(`  next: quox proposals show ${p.id}`);
    console.log(`  a person (org owner or admin) decides: quox proposals decide ${p.id} --approve --rev ${rev1} --round ${round1}`);
    console.log('  on approval the collector creates the stream only: the plan doc and phases are NOT added by the proposal. Once the stream exists:');
    for (const c of followUp) console.log(`    ${c}`);
    say(program, 'investigate handoff', `proposal ${p.id}`);
    return undefined;
  }

  // ── handoff ──────────────────────────────────────────────────────────

  inv
    .command('handoff <id>')
    .description('Hand off to QuoxPlan: create the stream, write the latest plan note as its plan doc, add a phase per item of its Phases section, link the investigation, close it with outcome stream. With --propose: create one QuoxProposals proposal instead, for a person to decide (required when acting as an agent)')
    .requiredOption('--roadmap <roadmap>', 'roadmap id')
    .requiredOption('--stream-id <id>', 'new stream id')
    .requiredOption('--name <name>', 'stream name')
    .option('--no-phases', 'do not create phases from the plan doc\'s Phases section')
    .option('--propose', 'propose the handoff (quox proposals) instead of writing QuoxPlan; on approval the collector creates the stream only, the plan doc and phases are not added (the follow-up commands are printed). Required for an agent actor')
    .action(async (id, options) => {
      requireAuth();
      // Agents propose, humans decide: an attached agent (--as/QUOX_AS, not "self") never writes QuoxPlan directly.
      const agent = await actingAgent();
      if (options.propose) return proposeHandoff(id, options, agent);
      if (agent) {
        throw new QuoxError(`Refused: acting as agent "${agent}", so the handoff is not written to QuoxPlan directly (agents propose, a person decides). Nothing was sent. Re-run with --propose: \`quox investigate handoff ${id} --roadmap ${shq(options.roadmap)} --stream-id ${shq(options.streamId)} --name ${shq(options.name)} --propose\`.`, 2);
      }
      const i = await load(id);
      requireOpen(i);
      const planNote = latestPlanNote(i);
      const full = await getNote(planNote.id);
      // The note's own heading carries the stage label ("# plan r1: X"); the stream's plan doc is the plan, so it gets "# X".
      const planBody = String(full.markdown ?? '').replace(/^#\s+(?:plan|revise)\s+r\d+:\s*/i, '# ');
      if (!planBody.trim()) throw new QuoxError(`The latest plan note ${planNote.id} is empty, so there is no plan doc to hand off. Nothing was written.`, 1);

      const wantPhases = options.phases !== false;
      const phaseTitles = wantPhases ? parsePlanPhases(planBody) : [];
      const phasesAdded = [];
      let phaseError = null;

      const ce = ep('quoxplan.roadmap.streams.create', { roadmapId: options.roadmap });
      const created = await client.post(ce.path, { service: ce.service, body: { id: options.streamId, name: options.name, actor: 'quox-cli' } });
      const stream = (created && created.stream) || { id: options.streamId };
      const done = { stream_id: stream.id };
      try {
        const pe = ep('quoxplan.stream.plan.put', { id: stream.id });
        const plan = await client.put(pe.path, { service: pe.service, body: { body: planBody, actor: 'quox-cli' } });
        done.plan_version = plan && plan.version != null ? plan.version : null;
        // Phases: one governed phase add per plan item, in order (the `quox plan phase <S> add` route).
        // A failed add stops the loop and is reported with the exact commands for the rest; never retried.
        if (wantPhases) {
          const fe = ep('quoxplan.stream.phases.create', { id: stream.id });
          for (const title of phaseTitles) {
            try {
              await client.post(fe.path, { service: fe.service, body: { title, actor: 'quox-cli' } });
              phasesAdded.push(title);
            } catch (perr) {
              phaseError = perr.message || String(perr);
              break;
            }
          }
        }
        done.phases_added = phasesAdded;
        const ne = ep('quoxplan.stream.notes.create', { id: stream.id });
        const note = await client.post(ne.path, { service: ne.service, body: { body: linkText(i, planNote, null), actor: 'quox-cli' } });
        done.quoxplan_note_id = note && note.id != null ? note.id : null;
        done.objective_status = await cancelObjective(i.objective.id);
        const rev = await updateState(i, { inv_outcome: 'stream', inv_stream: stream.id, inv_stage: 'closed', inv_reason: `handed off to ${options.roadmap}/${stream.id}` }, `handed off: stream ${stream.id} on ${options.roadmap} (plan v${done.plan_version ?? '?'})`);
        done.state_revision = rev && rev.revision ? rev.revision.rev : null;
      } catch (err) {
        throw new QuoxError(`Stream ${stream.id} was created on ${options.roadmap}, but the handoff stopped part way (${err.message}). Done so far: ${JSON.stringify(done)}. Finish by hand: \`quox plan plan ${stream.id} --file <plan.md>\`, ${phaseTitles.slice(phasesAdded.length).map((t) => `\`quox plan phase ${stream.id} add ${shq(t)}\`, `).join('')}\`quox plan note ${stream.id} ...\`, then \`quox investigate close ${i.objective.id} --outcome stream --stream-id ${stream.id} --reason "<why>"\`.`, 1);
      }
      const phasesSource = !wantPhases ? 'skipped' : (phaseTitles.length ? 'plan' : 'none');
      const phasesRemaining = phaseTitles.slice(phasesAdded.length);
      const restCommands = phaseError ? phasesRemaining.map((t) => `quox plan phase ${stream.id} add ${shq(t)}`) : [];
      if (phaseError) process.exitCode = 1;
      const out = { objective_id: i.objective.id, outcome: 'stream', roadmap: options.roadmap, stream_id: stream.id, priority: stream.priority ?? null, plan_note_id: planNote.id, ...done, phases_source: phasesSource, phases_added: phasesAdded, ...(phaseError ? { phases_error: phaseError, phases_not_added: phasesRemaining, phases_add_commands: restCommands } : {}) };
      if (isJson(program)) return printJson(out);
      console.log(`Handed off investigation ${i.objective.id} to stream ${stream.id} on ${options.roadmap}${stream.priority != null ? ` at priority #${stream.priority}` : ''}.`);
      console.log(`  plan doc v${done.plan_version ?? '?'} from note ${planNote.id} (${planNote.title})`);
      if (phasesSource === 'skipped') {
        console.log('  phases skipped (--no-phases)');
      } else if (phasesSource === 'none') {
        console.log(`  no phases: the plan doc has no Phases section (a heading containing "Phase" over a numbered list). Add them with \`quox plan phase ${stream.id} add "<title>"\`.`);
      } else if (phaseError) {
        console.log(`  ${phasesAdded.length} of ${phaseTitles.length} phases added, then a phase add failed (${phaseError}); not retried.`);
        if (phasesAdded.length) console.log(`  added: ${phasesAdded.map((t) => `"${t}"`).join(', ')}`);
        console.log('  add the rest by hand, in order:');
        for (const c of restCommands) console.log(`    ${c}`);
      } else {
        console.log(`  ${phasesAdded.length} phases added from the plan doc: ${phasesAdded.map((t) => `"${t}"`).join(', ')}`);
      }
      console.log(`  QuoxPlan note #${done.quoxplan_note_id ?? '?'} links the investigation and collection ${i.collection}`);
      console.log(`  objective ${done.objective_status} (the only terminal status the objectives API offers; outcome "stream" is on state note ${i.stateNote.id})`);
      say(program, 'investigate handoff', `stream ${stream.id}`);
    });
}
