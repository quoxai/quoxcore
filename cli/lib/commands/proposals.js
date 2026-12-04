/**
 * QuoxProposals commands (QUOXPROPOSALS P0): `quox proposals list | show | decide | receipts`.
 * P1 adds `quox proposals dispatches`, a read-only view of approved operations handed to QuoxFlow.
 *
 * Each verb maps 1:1 to a collector route under /api/v1/proposals
 * (services/collector/lib/proposals/routes.js). Producers (agents, services) create proposals;
 * this CLI only reads them and lets a PERSON decide one. Only an org owner or admin with a human
 * login can decide (the server refuses anyone else), and the server picks the org and identity
 * from the token: nothing here sends state, identity or org.
 *
 * decide is bound to exactly what you reviewed: the revision and round you name, plus the
 * action_hash read from a fresh show. If the proposal moved on, decide refuses locally and the
 * server would refuse too (409 stale_revision / action_changed). Every decide carries an
 * Idempotency-Key, so a retry with the same key returns the same receipt instead of a second one.
 * A high or critical risk approve asks for your step-up PIN.
 *
 * P5 status verbs, through the same route and the same --rev/--round/--key handling: --defer --until <iso>
 * (still pending, shown deferred until then), --delegate --to <userId> (an owner or admin of your org decides
 * it instead), --modify --comment <text> (asks the producer for a new revision). They authorise nothing,
 * so they only ask for a PIN in the QINTEL-R1 case: a solo owner deciding a proposal an agent drafted for them,
 * where the server asks for a step-up on every verb.
 */

import crypto from 'crypto';
import { readFileSync } from 'fs';
import { formatOutput, formatDetail, getOutputFormat } from '../core/output.js';
import { QuoxError, QuoxApiError, QuoxNetworkError, QuoxUserError } from '../core/errors.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { announce, announceFailure } from '../core/announce.js';
import { withStepUp } from '../core/stepUpPrompt.js';
import { NUMBER_RE, fileLastList, buildLastList, pickFromLastList } from '../core/proposalsLastList.js';
import { createRequire } from 'module';

// QINTEL (owner, 2026-11-27): the people-first reader (handles, source/risk/state in words, the list text) is ONE
// module the chat tools load too (services/collector/lib/proposalsReadTools.js), so chat reads like this list.
const reader = createRequire(import.meta.url)('../proposals/reader.cjs');
const {
  ID_PREFIX, HANDLE_FLOOR, idBody, readerListItems, readerItemLines, isDecidable, dayWords,
  shortHandles, wrap, riskWords,
} = reader;
// The TUI (quoxon/app.js) imports these from here; they live in the shared reader.
export { readerListItems, readerItemLines, isDecidable, dayWords };

/**
 * QINTEL: the people-first lines of `quox proposals list`, wrapped to width, NUMBERED: the CLI and the Quox TUI keep a
 * saved list a number resolves through. Chat (no saved list) calls the shared reader unnumbered.
 */
export function readerListLines(rows, opts = {}) {
  return reader.readerListLines(rows, { ...opts, numbered: true });
}

const RISKS = ['low', 'medium', 'high', 'critical'];
const STATES = ['pending', 'approved', 'rejected', 'superseded', 'expired', 'deferred', 'changes_requested'];
const DECIDE_VERBS = ['approve', 'reject', 'defer', 'delegate', 'modify'];
const DISPATCH_STATUSES = ['pending', 'claimed', 'acked', 'failed', 'retired'];

const isJson = (program) => program.opts().output === 'json';
const printJson = (data) => console.log(JSON.stringify(data, null, 2));
const when = (ms) => (ms ? new Date(Number(ms)).toISOString() : '');

// SCOUT-PROPOSALS: list pages through every proposal; a cap keeps a misbehaving server from looping forever.
const LIST_MAX_PAGES = 100;
export async function listAllPages(client, ep, baseQuery) {
  const pages = [];
  let offset = 0;
  for (let i = 0; i < LIST_MAX_PAGES; i++) {
    const data = await client.get(ep.path, { service: ep.service, query: offset ? { ...baseQuery, offset } : baseQuery });
    pages.push(data);
    const got = (data && Array.isArray(data.proposals)) ? data.proposals.length : 0;
    // An older collector sends no has_more: its one page is all there is to read.
    if (!data || data.has_more !== true || got === 0) break;
    offset += got;
  }
  return pages;
}

// SCOUT-PROPOSALS: the body a proposal's producer wrote, for show. Producer text: printed, never acted on.
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
function printBody(p) {
  const c = (p && p.content && typeof p.content === 'object' && !Array.isArray(p.content)) ? p.content : {};
  const summary = str(c.summary);
  const why = str(c.why) || str(c.rationale);
  const evidence = Array.isArray(c.evidence) ? c.evidence.filter((e) => e && typeof e === 'object' && str(e.quote)) : [];
  const source = (c.signal && typeof c.signal === 'object' && str(c.signal.url)) || str(c.url) || str(c.source_url);
  const rec = typeof c.recommendation === 'string' ? str(c.recommendation)
    : (c.recommendation && typeof c.recommendation === 'object' ? str(c.recommendation.text) || str(c.recommendation.summary) : '');
  console.log('');
  // PRAXIS 2026-11-21: a title-only handoff proposal keeps its reasoning in the stream it would create; print that,
  // labelled as the stream's text, rather than "no summary" above an action that holds the whole body.
  const h = p && p.action && typeof p.action === 'object' ? p.action.quoxplan_handoff : null;
  const streamSummary = h && h.stream && typeof h.stream === 'object' ? str(h.stream.summary) : '';
  if (summary) console.log(`Summary: ${summary}`);
  else if (streamSummary) console.log(`Summary (from the stream it would create): ${streamSummary}`);
  else console.log('Summary: (no summary: the producer wrote only a title, so there is no body to show)');
  if (why) console.log(`Why: ${why}`);
  if (evidence.length) {
    console.log('Evidence:');
    for (const e of evidence) {
      const at = [str(String(e.t ?? '')), str(e.url)].filter(Boolean).join(' · ');
      console.log(`  "${str(e.quote)}"${at ? ` (${at})` : ''}`);
    }
  }
  if (source) console.log(`Source: ${source}`);
  if (rec) console.log(`Recommendation: ${rec}`);
  console.log('');
}

// QINTEL (owner request, 2026-11-24): the short handle a person types instead of a whole prp_ id. It is a unique
// prefix of the id after prp_ (like a git short sha), never a list position: a position can point at a different
// proposal by the time someone acts. A full prp_ id is used exactly as given; a bare handle is looked up across
// every proposal in the org, and an unknown or ambiguous one is refused with the matches named. Nothing is guessed.
// QINTEL (owner 2026-11-27): the list's NUMBERS are a separate pick, never a handle. A number resolves only through
// the snapshot of the list the person was just shown (core/proposalsLastList.js: fresh, same org, same profile), and
// decide stays bound to the revision and round that list showed, so a changed proposal refuses as stale.
async function resolveProposalId(client, given) {
  const s = String(given ?? '').trim();
  // A full id, or anything that is not handle-shaped, goes to the route exactly as given (the server answers for it).
  if (s.startsWith(ID_PREFIX) || !/^[0-9a-z]+$/i.test(s)) return s;
  if (s.length < HANDLE_FLOOR) throw new QuoxError(`a proposal handle needs at least ${HANDLE_FLOOR} characters (got "${s}"); quox proposals list prints the handles`);
  const h = s.toLowerCase();
  const pages = await listAllPages(client, resolveEndpoint('proposals.list'), {});
  const rows = pages.flatMap((d) => (d && Array.isArray(d.proposals) ? d.proposals : []));
  const seen = new Set();
  const matches = rows.filter((r) => r && typeof r.id === 'string' && idBody(r.id).toLowerCase().startsWith(h) && !seen.has(r.id) && seen.add(r.id));
  if (matches.length === 1) return matches[0].id;
  if (matches.length === 0) throw new QuoxError(`no proposal id starts with "${s}" in your org; quox proposals list prints the handles`);
  const named = matches.slice(0, 10).map((r) => `  ${r.id}  ${r.title || ''}`.trimEnd()).join('\n');
  throw new QuoxError(`"${s}" matches more than one proposal, so nothing was done. Use more characters, or the full id:\n${named}${matches.length > 10 ? `\n  (and ${matches.length - 10} more)` : ''}`);
}

/**
 * A list number (1 to 999) through the last-list snapshot, else a handle or id as before.
 * -> { id } | { id, n, rev, round, fromList: true }. A number with no fresh, same-org snapshot throws "list again".
 */
async function resolveTarget(tctx, given) {
  const s = String(given ?? '').trim();
  if (!NUMBER_RE.test(s)) return { id: await resolveProposalId(tctx.client, s) };
  const store = tctx.lastList;
  let snap = null;
  try { snap = store && typeof store.read === 'function' ? store.read() : null; } catch { snap = null; }
  const hit = pickFromLastList(snap, Number(s), { orgId: tctx.orgNow(), profile: (store && store.profile) || null, now: tctx.now() });
  if (!hit.ok) throw new QuoxError(hit.message);
  return { ...hit.item, fromList: true };
}

/** The reader list keeps what it numbered (best effort: with no store, numbers simply refuse). */
function rememberList(tctx, rows, state) {
  const store = tctx.lastList;
  if (!store || typeof store.write !== 'function') return;
  try { store.write(buildLastList(readerListItems(rows, { state }), { orgId: tctx.orgNow(), profile: store.profile || null, now: tctx.now() })); } catch { /* numbers then refuse */ }
}

// ── the reader view of list (no -o, no --json) ─────────────────────────────
/** Whether this is a person's default view: no -o, --json or -q. Chat runs the CLI this way too. */
function wantsReaderView(program) {
  const o = program.opts();
  const src = typeof program.getOptionValueSource === 'function' ? program.getOptionValueSource('output') : 'default';
  return (o.output || 'table') === 'table' && src === 'default' && !o.json && !o.quiet && getOutputFormat() === 'table';
}

/**
 * The width the reader view wraps to: the terminal's, else COLUMNS (the Quox TUI sets it for the ! and /<verb>
 * runs it pipes, which have no terminal of their own), else 80. Never under 40.
 */
function readerWidth() {
  return Math.max(40, Number(process.stdout.columns) || Number(process.env.COLUMNS) || 80);
}

/** Every proposal (all pages), as list reads them: { rows, total, first, last, pages }. The TUI reads it too. */
export async function fetchProposalList(client, query = {}) {
  const pages = await listAllPages(client, resolveEndpoint('proposals.list'), query);
  const rows = pages.flatMap((d) => (d && Array.isArray(d.proposals) ? d.proposals : []));
  const last = pages[pages.length - 1] || {};
  const first = pages[0] || {};
  const total = Number.isInteger(first.total) ? first.total : rows.length;
  return { rows, total, first, last, pages };
}

function printReaderList(rows, opts) {
  for (const l of readerListLines(rows, { ...opts, width: readerWidth() })) console.log(l);
}

// ── QINTEL piece 2: `quox proposals draft`, the twin of the proposals_draft chat tool ─────────
const DRAFT_RISKS = ['low', 'medium', 'high']; // a drafter never files critical (the server refuses it too)
const DRAFT_STREAM_ID_RE = /^[A-Z0-9][A-Z0-9-]{1,63}$/; // the store's STREAM_ID_RE

/** A stream id from a stream name: upper case letters, digits and hyphens. '' when nothing usable is left. */
export function streamIdFromName(name) {
  return String(name || '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/, '');
}

async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The people-first block for a proposal a person just drafted: title, why, what approving does, risk in words, and the
 * read and approve commands by short handle. -> lines, none wider than width.
 */
export function draftedLines(p, { replay = false, width = 80 } = {}) {
  width = Math.max(40, Number(width) || 80);
  const handle = shortHandles([p.id || '']).get(p.id || '') || p.id || '<id>';
  const c = (p.content && typeof p.content === 'object') ? p.content : {};
  const h = p.action && typeof p.action === 'object' ? p.action.quoxplan_handoff : null;
  const st = h && h.stream && typeof h.stream === 'object' ? h.stream : {};
  const out = [];
  out.push(...wrap(replay ? `Already filed with this key: this is the same proposal, not a new one (handle ${handle}).` : `Drafted, pending a decision (handle ${handle}).`, width, ''));
  out.push(...wrap(str(p.title) || str(c.title) || '(no title)', width, '  '));
  if (str(c.summary)) out.push(...wrap(`Why: ${str(c.summary)}`, width, '  '));
  if (h) out.push(...wrap(`Approving it adds stream ${str(st.name) || '?'} (${str(st.id) || '?'}) on roadmap ${h.roadmap_id}.`, width, '  '));
  out.push(...wrap(`${riskWords(p)} A person who may decide it (an org owner or admin, not you: the author cannot decide it) approves or rejects it.`, width, '  '));
  out.push(...wrap(`Read it: quox proposals show ${handle}`, width, '  '));
  out.push(...wrap(`Approve: quox proposals decide ${handle} --approve --rev ${p.current_revision ?? 1} --round ${p.current_round ?? 1}`, width, '  '));
  return out;
}

function positiveInt(v, flag) {
  const s = String(v ?? '').trim();
  if (!/^\d+$/.test(s) || Number(s) < 1) throw new QuoxError(`${flag} must be a positive whole number (got "${v ?? ''}")`);
  return Number(s);
}

// Each decide announces exactly once: success inline, failure here. Top-level helpers with no default parameters, so the
// leaf-method scan (cli/scripts/export-leaf-methods.mjs, which brace-matches from the first `{`) sees the POST.
async function decide(ctx, id, options) {
  try { return await postDecision(ctx, id, options); } catch (err) {
    if (!err || !err.quoxAnnounced) announceFailure('quox', `decide proposal ${id}`, err);
    throw err;
  }
}

async function postDecision(ctx, given, options) {
  const { client, auth, program, stepUpIO } = ctx;
  auth.requireAuth();
  const chosen = DECIDE_VERBS.filter((v) => options[v]);
  if (chosen.length !== 1) throw new QuoxError('say --approve or --reject, or --defer, --delegate or --modify (exactly one)');
  const verb = chosen[0];
  if (verb === 'defer' && (options.until === undefined || !Number.isFinite(Date.parse(String(options.until))))) {
    throw new QuoxError('--defer needs --until <iso time>, e.g. --until 2026-11-20T09:00:00Z');
  }
  if (verb === 'delegate' && (typeof options.to !== 'string' || !options.to.trim())) {
    throw new QuoxError('--delegate needs --to <userId> (an owner or admin of your org)');
  }
  if (verb === 'modify' && (typeof options.comment !== 'string' || !options.comment.trim())) {
    throw new QuoxError('--modify needs --comment "<what to change>"');
  }
  // A list number is bound to the revision and round that list showed; a --rev/--round that differs is refused.
  const target = NUMBER_RE.test(String(given ?? '').trim()) ? await resolveTarget(ctx, given) : null;
  if (target) {
    const differs = (v, want) => v !== undefined && positiveInt(v, 'it') !== want;
    if (differs(options.rev, target.rev) || differs(options.round, target.round)) {
      throw new QuoxError(`Number ${target.n} was revision ${target.rev} round ${target.round} in the list you were shown, not the --rev/--round you gave. Nothing was decided. List again: quox proposals list`);
    }
  }
  const revision = target ? target.rev : positiveInt(options.rev, '--rev');
  const round = target ? target.round : positiveInt(options.round, '--round');
  // A reason is a short code (the server's reason_code); plain words go in --comment. Refused here so a sentence
  // never reaches the server and comes back as a code-format error (scratch drive, 2026-11-12).
  if (options.reason !== undefined && !/^[A-Za-z0-9_.:-]{1,64}$/.test(String(options.reason))) {
    throw new QuoxError(`--reason takes a short code like later_window (letters, digits, _ . : -). Put plain words in --comment "${options.reason}"`);
  }
  // A short handle from list becomes exactly one full id, or the decision is refused (never guessed).
  const id = target ? target.id : await resolveProposalId(client, given);

  // A fresh read: the action_hash you are binding the decision to.
  const getEp = resolveEndpoint('proposals.get', { id });
  const shown = await client.get(getEp.path, { service: getEp.service });
  const p = (shown && shown.proposal) || {};
  if (target && (p.current_revision !== revision || p.current_round !== round)) {
    throw new QuoxError(`proposal ${id} (number ${target.n} of your last list) changed since that list: it is now at revision ${p.current_revision} round ${p.current_round}, not revision ${revision} round ${round}. Nothing was decided. List again: quox proposals list, and read it before you decide.`);
  }
  if (p.current_revision !== revision || p.current_round !== round) {
    throw new QuoxError(`proposal ${id} is now at revision ${p.current_revision} round ${p.current_round}, not revision ${revision} round ${round}. Read it again: quox proposals show ${id}`);
  }
  if (!p.action_hash) throw new QuoxError(`proposal ${id} came back without an action_hash; nothing was decided`);

  const key = options.key ? String(options.key) : crypto.randomUUID();
  const body = { verb, revision, round, action_hash: p.action_hash };
  if (verb === 'defer') body.until = String(options.until);
  if (verb === 'delegate') body.to_user_id = options.to.trim();
  if (options.reason) body.reason_code = options.reason;
  if (options.comment) body.comment = options.comment;
  const ep = resolveEndpoint('proposals.decide', { id });
  const send = (extra) => client.post(ep.path, { service: ep.service, headers: { 'Idempotency-Key': key, ...extra }, body });
  // Every verb reacts to the server's 403 step_up_required the same way: a high-risk approve asks for one, and so does
  // any verb a solo owner takes on a proposal an agent drafted for them (QINTEL-R1). No 403, no PIN prompt.
  const what = verb === 'approve' ? 'Approving this proposal' : 'Deciding this proposal';
  // The PIN is minted for THIS decision only (proposal, revision, verb); the server refuses it for anything else.
  const subject = `proposal:${id}:r${revision}:${verb}`;
  const data = await withStepUp(send, { client, orgId: auth.getOrgId?.(program.opts().org) || null, io: stepUpIO, what, subject });
  if (isJson(program)) return printJson({ ...data, idempotency_key: key });
  const r = (data && data.receipt) || {};
  announce('quox', `proposal ${id} ${verb}`, { result: `${r.receipt_id || '?'}${data && data.operation_id ? ` · ${data.operation_id}` : ''}` });
  formatDetail(r, { title: 'Decision receipt' });
  console.log(`Idempotency key: ${key} (reuse it with --key to retry safely)`);
  return undefined;
}

export function registerProposalsCommands(program, ctx) {
  const { client, auth, config } = ctx;
  const readStdin = ctx.readStdin; // tests pass their own; otherwise the real stdin
  // QINTEL (owner 2026-11-27): the last numbered list, per profile (tests pass their own store, or null for none).
  const lastList = ctx.proposalsLastList !== undefined ? ctx.proposalsLastList
    : (config && typeof config.getActiveProfileName === 'function' ? fileLastList(config.getActiveProfileName()) : null);
  const tctx = {
    client, auth, program, stepUpIO: ctx.stepUpIO, lastList,
    now: typeof ctx.now === 'function' ? ctx.now : Date.now,
    orgNow: () => (typeof auth.getOrgId === 'function' ? auth.getOrgId(program.opts().org) : null) || null,
  };

  const proposals = program
    .command('proposals')
    .description('Proposals waiting on a person: list, show, decide (approve, reject, defer, delegate or modify) and read their receipts');

  // QUOXPROPOSALS P0 (2026-11-12): the producer route had no CLI verb, so a proposal could only be made through the
  // raw API. A producer supplies content only; state, decider, actor and org are set by the platform.
  proposals
    .command('create')
    .description('Propose an action for a person to decide (you supply the content; the platform sets state and who decides)')
    .requiredOption('--title <title>', 'what is proposed, in one line')
    .option('--summary <text>', 'a short plain account of what is proposed and why (the card body; its first sentence is the list summary)')
    .option('--content <json>', 'more of the card body as a JSON object, e.g. {"why":"...","evidence":[{"quote":"...","t":"00:01:02","url":"..."}],"recommendation":"..."} (--title and --summary win over the same keys)')
    .requiredOption('--action <json>', 'the exact operation to authorise, as JSON (its hash is what the decider approves)')
    .requiredOption('--risk <risk>', `one of ${RISKS.join(', ')}`)
    .option('--source <type:ref>', 'what it came from, e.g. finding:FND_9 or opportunity:opp_1 (repeatable)', (v, acc) => acc.concat(v), [])
    .option('--expires <iso>', 'when the proposal stops being decidable (ISO date or time)')
    .option('--key <key>', 'Idempotency-Key; one is generated and printed if you leave it out (re-run with it to retry safely)')
    .action(async (options) => {
      auth.requireAuth();
      let action;
      try { action = JSON.parse(options.action); } catch { throw new QuoxError('--action must be JSON, e.g. \'{"op":"rotate","target":"vault/x"}\''); }
      if (!action || typeof action !== 'object' || Array.isArray(action)) throw new QuoxError('--action must be a JSON object');
      if (!RISKS.includes(options.risk)) throw new QuoxError(`--risk must be one of ${RISKS.join(', ')}`);
      let extra = {};
      if (options.content !== undefined) {
        try { extra = JSON.parse(options.content); } catch { throw new QuoxError('--content must be a JSON object, e.g. \'{"why":"slow CI"}\''); }
        if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new QuoxError('--content must be a JSON object');
      }
      const content = { ...extra, title: options.title, ...(options.summary !== undefined ? { summary: String(options.summary) } : {}) };
      const sources = options.source.map((s) => {
        const m = /^(finding|opportunity):(\S+)$/.exec(String(s));
        if (!m) throw new QuoxError(`--source must look like finding:<id> or opportunity:<id> (got ${s})`);
        return { type: m[1], ref: m[2] };
      });
      const body = { content, action, risk: options.risk, ...(sources.length ? { sources } : {}), ...(options.expires ? { expires_at: options.expires } : {}) };
      // quoxai/quox#1787: every create carries an Idempotency-Key, so a create that timed out but landed is not
      // duplicated by a retry: the server replays the original for the same key and body.
      const key = options.key ? String(options.key) : crypto.randomUUID();
      const ep = resolveEndpoint('proposals.create');
      let data;
      try {
        data = await client.post(ep.path, { service: ep.service, headers: { 'Idempotency-Key': key }, body });
      } catch (err) {
        if (err instanceof QuoxNetworkError && /timed out/i.test(String(err.message || ''))) {
          throw new QuoxUserError('The server did not answer in time, and it may still have created the proposal.', {
            next: `re-run the same quox proposals create command with --key ${key} (a plain retry would create a second proposal; the same key returns the first one).`,
            exitCode: err.exitCode || 7,
            code: 'create_timeout',
          });
        }
        throw err;
      }
      const p = (data && data.proposal) || {};
      if (isJson(program)) return printJson({ ...data, idempotency_key: key });
      announce('quox', data && data.replay ? 'proposal already created (same key)' : 'proposal created', { result: `${p.id || '?'} · rev ${p.current_revision ?? '?'} · ${p.risk || options.risk}` });
      console.log(`Proposal ${p.id || '?'} is pending a decision by an org owner or admin (not you: the author cannot decide it).`);
      console.log(`  Next: quox proposals show ${p.id || '<id>'}`);
      console.log(`Idempotency key: ${key} (reuse it with --key to retry safely)`);
      return undefined;
    });

  // QINTEL piece 2 (owner 2026-11-27, "the ability to actually propose"): a person drafts a proposal for a new QuoxPlan
  // stream, the CLI twin of the proposals_draft chat tool. POST /api/v1/proposals/drafts runs the tool's own validators
  // and store function; the org and the creator come from your login, never from here. It never decides anything.
  proposals
    .command('draft')
    .description('Draft a proposal for a new QuoxPlan stream, for a person to decide (the twin of asking Quox to draft one)')
    .requiredOption('--title <title>', 'what a person is being asked to decide, in one line')
    .option('--summary <text>', 'why this stream should exist (at most 2000 characters)')
    .option('--summary-stdin', 'read the why from stdin, exactly as given (quotes and apostrophes pass unchanged)')
    .option('--file <path>', 'read the why from a file, or - for stdin, exactly as given')
    .requiredOption('--roadmap <id>', 'the QuoxPlan roadmap the stream would be added to (quox plan roadmaps lists them)')
    .requiredOption('--stream-name <name>', 'the name of the stream it would create')
    .option('--stream-id <id>', 'the stream id (upper case letters, digits and hyphens); made from the name if left out')
    .option('--risk <risk>', `one of ${DRAFT_RISKS.join(', ')} (default medium)`)
    .option('--source <kind:id>', 'what it came from, e.g. finding:FND_9 or opportunity:opp_1 (repeatable)', (v, acc) => acc.concat(v), [])
    .option('--key <key>', 'Idempotency-Key; one is generated and printed if you leave it out (re-run with it to retry safely)')
    .action(async (options) => {
      auth.requireAuth();
      const given = [options.summary !== undefined, !!options.summaryStdin, options.file !== undefined].filter(Boolean).length;
      if (given === 0) throw new QuoxError('say why: --summary "<why>", --summary-stdin, or --file <path> (- for stdin)');
      if (given > 1) throw new QuoxError('give the why one way only: one of --summary, --summary-stdin or --file');
      const risk = options.risk === undefined ? 'medium' : String(options.risk);
      if (!DRAFT_RISKS.includes(risk)) throw new QuoxError(`--risk must be one of ${DRAFT_RISKS.join(', ')} (a draft is never critical)`);
      const sources = options.source.map((x) => {
        const m = /^(finding|opportunity):(\S+)$/.exec(String(x));
        if (!m) throw new QuoxError(`--source must look like finding:<id> or opportunity:<id> (got ${x})`);
        return { type: m[1], ref: m[2] };
      });
      const name = String(options.streamName);
      const streamId = options.streamId !== undefined ? String(options.streamId) : streamIdFromName(name);
      if (!DRAFT_STREAM_ID_RE.test(streamId)) {
        throw new QuoxError(options.streamId !== undefined
          ? `--stream-id must be upper case letters, digits and hyphens, 2 to 64 long (got "${streamId}")`
          : `could not make a stream id from "${name}"; give one with --stream-id, e.g. --stream-id SEO-CRAWL`);
      }
      let summary;
      if (options.summary !== undefined) summary = String(options.summary);
      else if (options.summaryStdin || options.file === '-') summary = await (typeof readStdin === 'function' ? readStdin() : readAllStdin());
      else {
        try { summary = readFileSync(String(options.file), 'utf8'); } catch (e) { throw new QuoxError(`could not read --file ${options.file}: ${e && e.code ? e.code : e}`); }
      }
      if (typeof summary !== 'string' || !summary.trim()) throw new QuoxError('the why is empty; nothing was filed');
      const body = { title: String(options.title), summary, roadmap_id: String(options.roadmap), stream: { id: streamId, name }, risk, ...(sources.length ? { sources } : {}) };
      const key = options.key ? String(options.key) : crypto.randomUUID();
      const ep = resolveEndpoint('proposals.draft');
      let data;
      try {
        data = await client.post(ep.path, { service: ep.service, headers: { 'Idempotency-Key': key }, body });
      } catch (err) {
        const retry = `re-run the same quox proposals draft command with --key ${key} (the same key returns the first one, never a second)`;
        if (err instanceof QuoxApiError) {
          const what = `The server answered ${err.status}${err.code ? ` (${err.code})` : ''}: ${err.message}`;
          announceFailure('quox', 'draft proposal', err);
          if (err.status >= 500) throw new QuoxUserError(`${what}. It may or may not have been filed.`, { next: retry, exitCode: err.exitCode || 1, code: 'draft_failed' });
          throw new QuoxError(`${what}. Nothing was filed.`, err.exitCode || 1);
        }
        if (err instanceof QuoxNetworkError && /timed out/i.test(String(err.message || ''))) {
          throw new QuoxUserError('The server did not answer in time, and it may still have filed the draft.', { next: retry, exitCode: err.exitCode || 7, code: 'draft_timeout' });
        }
        throw err;
      }
      const p = (data && data.proposal) || {};
      if (isJson(program)) return printJson({ ...data, idempotency_key: key });
      announce('quox', data && data.replay ? 'proposal already drafted (same key)' : 'proposal drafted', { result: `${p.id || '?'} · ${p.effective_state || p.state || 'pending'} · ${p.risk || risk}` });
      for (const l of draftedLines(p, { replay: !!(data && data.replay), width: readerWidth() })) console.log(l);
      console.log(`Idempotency key: ${key} (reuse it with --key to retry safely)`);
      return undefined;
    });

  // QUOXPROPOSALS P3 (2026-11-16): QuoxSEO is the second producer. Promote one open Action Queue recommendation,
  // or one crawl issue (type + path), into a pending remediation proposal; approving it files a QuoxPlan stream.
  // The server reads it from QuoxSEO for your org and writes nothing back there, so the finding stays open until a
  // crawl clears it.
  proposals
    .command('from-seo')
    .description('Promote an open QuoxSEO recommendation or crawl issue into a remediation proposal for a person to decide')
    .argument('[recommendation-id]', 'an Action Queue id (quox seo queue lists them); or use --issue with --path')
    .option('--issue <type>', 'a crawl issue type to promote instead, with --path (quox seo issues lists them)')
    .option('--path <path>', 'with --issue: the page path the issue is on, e.g. /pricing')
    .option('--roadmap <id>', 'the roadmap the remediation stream is filed on when approved')
    .action(async (recId, options) => {
      auth.requireAuth();
      const hasIssue = options.issue !== undefined || options.path !== undefined;
      if ((recId !== undefined) === hasIssue) {
        throw new QuoxError('give exactly one: a recommendation id (quox seo queue) or --issue <type> --path <path> (quox seo issues)');
      }
      let target;
      if (recId !== undefined) {
        target = { recommendation_id: positiveInt(recId, '<recommendation-id>') };
      } else {
        if (options.issue === undefined) throw new QuoxError('--path needs --issue <type> (quox seo issues lists them)');
        if (options.path === undefined) throw new QuoxError('--issue needs --path <path>, the page the issue is on (quox seo issues lists them)');
        target = { issue: { type: String(options.issue), path: String(options.path) } };
      }
      const roadmap = typeof options.roadmap === 'string' ? options.roadmap.trim() : '';
      if (!roadmap) throw new QuoxError('--roadmap is required: the roadmap the remediation stream is filed on');
      const ep = resolveEndpoint('proposals.fromSeo');
      const data = await client.post(ep.path, { service: ep.service, body: { ...target, roadmap_id: roadmap } });
      if (isJson(program)) return printJson(data);
      const what = target.issue ? 'SEO issue' : 'SEO recommendation';
      const p = (data && data.proposal) || {};
      const h = p.action && p.action.quoxplan_handoff;
      const stream = h && h.stream ? h.stream.id : '?';
      announce('quox', data && data.replay ? `${what} already promoted` : `${what} promoted`, { result: `${p.id || '?'} · ${p.effective_state || p.state || '?'} · stream ${stream}` });
      console.log(`Proposal ${p.id || '?'}: ${p.title || ''}${data && data.replay ? ' (already promoted: this is the same proposal)' : ''}`);
      console.log(`  It is pending a decision by an org owner or admin (not you, if you promoted it). Approving files stream ${stream} on ${h ? h.roadmap_id : roadmap}.`);
      console.log('  It does not mark the finding resolved: the next QuoxSEO crawl does that once the fix is live.');
      console.log(`  Next: quox proposals show ${p.id || '<id>'}`);
      return undefined;
    });

  proposals
    .command('list')
    .description('List every proposal in your org (newest first), with a one-line summary and how many are pending')
    .option('--state <state>', `only this state: ${STATES.join(', ')} (expired includes pending ones past their expiry)`)
    .action(async (options) => {
      auth.requireAuth();
      if (options.state && !STATES.includes(options.state)) throw new QuoxError(`--state must be one of ${STATES.join(', ')}`);
      // SCOUT-PROPOSALS: page through everything (the route serves 200 a page), never only the newest page.
      const { pages, rows, last, first, total } = await fetchProposalList(client, options.state ? { state: options.state } : {});
      if (isJson(program)) {
        if (pages.length === 1) return printJson(pages[0]);
        return printJson({ ...first, proposals: rows, offset: 0, has_more: last.has_more === true, total });
      }
      // QINTEL (owner request, 2026-11-24): with no -o, a reader's view; -o table keeps the machine table below.
      if (wantsReaderView(program)) { rememberList(tctx, rows, options.state); return printReaderList(rows, { state: options.state, last, total }); }
      formatOutput({
        columns: ['id', 'effective_state', 'title', 'summary_line', 'risk', 'current_revision', 'current_round', 'expires', 'assigned', 'deferred'],
        headers: ['ID', 'State', 'What', 'Summary', 'Risk', 'Rev', 'Round', 'Expires', 'Assigned to', 'Deferred until'],
        rows: rows.map((r) => ({ ...r, summary_line: r.summary || '', expires: when(r.expires_at), assigned: r.assigned_to || '', deferred: when(r.deferred_until) })),
      }, { raw: rows, quietColumn: 'id' });
      if (getOutputFormat() === 'table') {
        const pending = rows.filter((r) => (r.effective_state || r.state) === 'pending').length;
        if (options.state) console.log(`${total} ${options.state}`);
        else console.log(`${pending} pending · ${total} proposals in all`);
        if (last.has_more === true) console.log(`(stopped after ${rows.length}: more remain on the server)`);
      }
      return undefined;
    });

  proposals
    .command('show')
    .description('Show one proposal: what it says (summary, why, evidence, source, recommendation), its revision, round, action_hash, risk and expiry, and how to decide it')
    .argument('<id>', 'proposal id, or the short handle quox proposals list prints')
    .action(async (given) => {
      auth.requireAuth();
      const target = await resolveTarget(tctx, given);
      const { id } = target;
      const ep = resolveEndpoint('proposals.get', { id });
      const data = await client.get(ep.path, { service: ep.service });
      if (isJson(program)) return printJson(data);
      const p = (data && data.proposal) || {};
      formatDetail({
        id: p.id,
        state: p.effective_state || p.state,
        title: p.title || '',
        revision: p.current_revision,
        round: p.current_round,
        risk: p.risk,
        expires: when(p.expires_at) || 'never',
        ...(p.deferred_until ? { deferred_until: when(p.deferred_until) } : {}),
        ...(p.assigned_to ? { assigned_to: p.assigned_to } : {}),
      }, { title: 'Proposal' });
      printBody(p);
      // In full on its own line: the hash a decision is bound to must never be truncated.
      console.log(`Action hash: ${p.action_hash}`);
      if (p.action) console.log(`Action: ${JSON.stringify(p.action)}`);
      console.log(`Decide: quox proposals decide ${p.id} --approve|--reject --rev ${p.current_revision} --round ${p.current_round}`);
      console.log(`   or: --defer --until <iso> | --delegate --to <userId> | --modify --comment "<what to change>"`);
      if (target.fromList) {
        const moved = p.current_revision !== target.rev || p.current_round !== target.round;
        console.log(moved
          ? `This was number ${target.n} of your last list, at revision ${target.rev} round ${target.round}; it has changed since. List again before deciding by number: quox proposals list`
          : `This is number ${target.n} of your last list. By number: quox proposals decide ${target.n} --approve | --reject | --defer --until <time> (bound to revision ${target.rev} round ${target.round}).`);
      }
      return undefined;
    });

  // QUOXPROPOSALS P4: the ONE decision page, as a link to paste or open. Read only: one GET; opening the page
  // shows the proposal fresh, and a decision there is bound to the revision and round on screen.
  proposals
    .command('link')
    .description('Print the decision page link for one proposal on your dashboard (read only: opening it decides nothing)')
    .argument('<id>', 'proposal id, or the short handle quox proposals list prints')
    .action(async (given) => {
      auth.requireAuth();
      const { id } = await resolveTarget(tctx, given);
      const ep = resolveEndpoint('proposals.get', { id });
      const data = await client.get(ep.path, { service: ep.service });
      const p = (data && data.proposal) || {};
      const pid = p.id || id;
      const path = `/proposals/${encodeURIComponent(pid)}?rev=${p.current_revision}&round=${p.current_round}`;
      // Inside the collector (chat's quox_cli) the profile url is the collector loopback, never the dashboard, so the
      // runner's profile names link_base: the deployment's public url, or '' for the dashboard path alone (the same as
      // the proposals_show chat tool). A person's own profile has no link_base and keeps its url.
      const active = (config && typeof config.getActiveProfile === 'function' && config.getActiveProfile()) || null;
      const hasLinkBase = !!active && typeof active.link_base === 'string';
      const profileBase = (config && typeof config.getBaseUrl === 'function' && config.getBaseUrl()) || '';
      const base = String(hasLinkBase ? active.link_base : profileBase).trim().replace(/\/+$/, '');
      const url = `${base}${path}`;
      const state = p.effective_state || p.state || null;
      if (isJson(program)) return printJson({ id: pid, url, path, revision: p.current_revision, round: p.current_round, state });
      console.log(url);
      console.log(`Revision ${p.current_revision} round ${p.current_round} · ${state || 'unknown state'}. Opening the link only shows the proposal and decides nothing; decide on the page, or: quox proposals decide ${pid} --approve|--reject --rev ${p.current_revision} --round ${p.current_round}`);
      return undefined;
    });

  proposals
    .command('decide')
    .description('Approve, reject, defer, delegate or ask for changes on one proposal revision (a person with an owner or admin role only)')
    .argument('<id>', 'proposal id, or the short handle quox proposals list prints')
    .option('--approve', 'approve it')
    .option('--reject', 'reject it')
    .option('--defer', 'come back to it later (needs --until); it stays pending')
    .option('--until <iso>', 'with --defer: when it is pending again (ISO time, before it expires)')
    .option('--delegate', 'hand it to another owner or admin of your org (needs --to)')
    .option('--to <userId>', 'with --delegate: the owner or admin who decides it instead')
    .option('--modify', 'ask the producer for a new revision (needs --comment)')
    .option('--rev <n>', 'the revision you reviewed (from show)')
    .option('--round <n>', 'the round you reviewed (from show)')
    .option('--reason <code>', 'a short reason code, e.g. looks_right')
    .option('--comment <text>', 'a comment kept on the receipt')
    .option('--key <key>', 'Idempotency-Key; one is generated and printed if you leave it out')
    .action((id, options) => decide(tctx, id, options));

  // QUOXPROPOSALS P1: what happened to each approval after it was decided (sent, retried, set aside). Read only.
  proposals
    .command('dispatches')
    .description('Approved proposals handed to the waiting workflow: sent, waiting to retry, or set aside (read only)')
    .option('--status <status>', `only this status: ${DISPATCH_STATUSES.join(', ')}`)
    .action(async (options) => {
      auth.requireAuth();
      if (options.status && !DISPATCH_STATUSES.includes(options.status)) throw new QuoxError(`--status must be one of ${DISPATCH_STATUSES.join(', ')}`);
      const ep = resolveEndpoint('proposals.dispatches');
      const data = await client.get(ep.path, { service: ep.service, query: options.status ? { status: options.status } : {} });
      if (isJson(program)) return printJson(data);
      const rows = (data && data.dispatches) || [];
      formatOutput({
        columns: ['operation_id', 'proposal_id', 'status', 'attempts', 'last_error', 'retired_reason', 'next', 'updated'],
        headers: ['Operation', 'Proposal', 'Status', 'Tries', 'Last error', 'Set aside because', 'Next try', 'Updated'],
        rows: rows.map((r) => ({ ...r, last_error: r.last_error || '', retired_reason: r.retired_reason || '', next: when(r.next_attempt_at), updated: when(r.updated_at) })),
      }, { raw: rows, quietColumn: 'operation_id' });
      return undefined;
    });

  proposals
    .command('receipts')
    .description('The decision receipts for one proposal')
    .argument('<id>', 'proposal id, or the short handle quox proposals list prints')
    .action(async (given) => {
      auth.requireAuth();
      const { id } = await resolveTarget(tctx, given);
      const ep = resolveEndpoint('proposals.receipts', { id });
      const data = await client.get(ep.path, { service: ep.service });
      if (isJson(program)) return printJson(data);
      const rows = (data && data.receipts) || [];
      formatOutput({
        columns: ['receipt_id', 'verb', 'revision', 'round', 'decided_by', 'role', 'step_up', 'decided'],
        headers: ['Receipt', 'Verb', 'Rev', 'Round', 'By', 'Role', 'Step-up', 'Decided'],
        rows: rows.map((r) => ({ ...r, decided: when(r.decided_at) })),
      }, { raw: rows, quietColumn: 'receipt_id' });
      return undefined;
    });
}
