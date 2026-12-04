/**
 * Commitments commands (AQ-9H LADON Phase 1a): `quox commitments list | show | add | transition`,
 * plus `confirm | done | drop` as named transitions.
 *
 * Each verb maps 1:1 to a collector route under /api/v1/commitments
 * (services/collector/lib/commitments/api.js); there is no CLI-side logic beyond building the
 * request. The principal is always the signed-in person, set by the server from the auth token,
 * never sent from here. add and every transition are human-only on the server (403
 * human_required for an agent): an agent proposes through the commitments_* chat tools and asks
 * through an approval card, so there is deliberately no `propose` verb here (no REST route for it).
 */

import { formatOutput, formatDetail, printSuccess } from '../core/output.js';
import { QuoxError } from '../core/errors.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { announce, announceFailure } from '../core/announce.js';

const STATUSES = ['proposed', 'open', 'at_risk', 'done', 'dropped', 'escalated'];
const DIRECTIONS = ['i_owe', 'owed_to_me', 'agent_promise'];
const ADD_DIRECTIONS = ['i_owe', 'owed_to_me'];
const SOURCE_KINDS = ['chat', 'voice', 'email', 'meeting', 'note', 'agent_turn'];
// The targets a person may set (transitions.js RULES 'human'): at_risk is the service loop's, escalated the P8 wrapper's.
const TRANSITION_TARGETS = ['open', 'done', 'dropped'];

const CONTACT_ID_RE = /^ct_[A-Za-z0-9_-]+$/;
// No spaces and holds a digit: an id (ct_..., or an opaque id the r2 flags already took), never a person's name.
const ID_SHAPED_RE = /^[A-Za-z0-9_-]*\d[A-Za-z0-9_-]*$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isJson = (program) => program.opts().output === 'json';
const printJson = (data) => console.log(JSON.stringify(data, null, 2));
const day = (v) => (v ? String(v).slice(0, 10) : '');

function checkStatuses(csv) {
  const parts = String(csv).split(',').map((s) => s.trim()).filter(Boolean);
  const bad = parts.filter((s) => !STATUSES.includes(s));
  if (bad.length) throw new QuoxError(`--status must be one or more of ${STATUSES.join(', ')} (got ${bad.join(', ')})`);
  return parts.join(',');
}

function isContactId(v) { return CONTACT_ID_RE.test(v) || ID_SHAPED_RE.test(v); }

// ContactsQ name lookup (GET search). One match or an error: none, or several (listed, so the person can pass the id).
async function searchContact(ctx, name) {
  const ep = resolveEndpoint('contactsq.search');
  const data = await ctx.client.get(ep.path, { service: ep.service, query: { q: name } });
  const c = (data && data.candidates) || [];
  if (!c.length) throw new QuoxError(`No contact matches "${name}". Try \`quox contacts search ${name}\`.`);
  if (data.ambiguous || c.length > 1) {
    throw new QuoxError(`"${name}" matches more than one contact: ${c.slice(0, 5).map((x) => `${x.display_name} ${x.id}`).join('; ')}. Pass the contact id.`);
  }
  return { id: c[0].id, label: c[0].display_name ? String(c[0].display_name).slice(0, 120) : null };
}

// list --with: a contact id or a name, GET only (list stays a pure read; an address needs `quox contacts resolve`).
async function resolveWithContact(ctx, arg) {
  const v = String(arg).trim();
  if (isContactId(v)) return v;
  if (EMAIL_RE.test(v)) throw new QuoxError(`--with takes a contact id or a name, not an address: run \`quox contacts resolve ${v}\` for the id`);
  const found = await searchContact(ctx, v);
  return found.id;
}

// add --to: a contact id, a name (search) or an email (ContactsQ resolve). The address itself is never sent to commitments.
async function resolveToContact(ctx, arg) {
  const v = String(arg).trim();
  if (isContactId(v)) return { id: v, label: null };
  if (EMAIL_RE.test(v)) {
    const ep = resolveEndpoint('contactsq.resolve');
    const data = await ctx.client.post(ep.path, { service: ep.service, body: { channel: 'email', value: v, projection: 'card' } });
    const m = data && data.match;
    if (!m || !m.id) throw new QuoxError(`No contact has the address ${v}. Add them with \`quox contacts add\` first.`);
    return { id: m.id, label: m.display_name ? String(m.display_name).slice(0, 120) : null };
  }
  return searchContact(ctx, v);
}

// Each write announces exactly once: success inline, failure here. Top-level helpers with no default parameters, so the
// leaf-method scan (cli/scripts/export-leaf-methods.mjs, which brace-matches from the first `{`) sees the POST.
async function transition(ctx, id, to, options) {
  try { return await postTransition(ctx, id, to, options); } catch (err) {
    if (!err || !err.quoxAnnounced) announceFailure('quox', `commitment ${id} -> ${to}`, err);
    throw err;
  }
}

async function postTransition(ctx, id, to, options) {
  const { client, auth, program } = ctx;
  auth.requireAuth();
  if (!TRANSITION_TARGETS.includes(to)) throw new QuoxError(`<to> must be one of ${TRANSITION_TARGETS.join(', ')}`);
  const body = { to };
  if (options.reason) body.reason = options.reason;
  if (options.evidenceRef) body.evidence_ref = options.evidenceRef;
  const ep = resolveEndpoint('commitments.transition', { id });
  const data = await client.post(ep.path, { service: ep.service, body });
  if (isJson(program)) return printJson(data);
  announce('quox', `commitment ${id} ${data.from || '?'} -> ${data.status || to}`, { result: (data.commitment && data.commitment.what) || '' });
  return undefined;
}

async function addCommitment(ctx, words, options) {
  try { return await postCommitment(ctx, words, options); } catch (err) {
    if (!err || !err.quoxAnnounced) announceFailure('quox', 'add commitment', err);
    throw err;
  }
}

async function postCommitment(ctx, words, options) {
  const { client, auth, program } = ctx;
  auth.requireAuth();
  const what = (Array.isArray(words) ? words.join(' ') : String(words || '')).trim();
  if (!what) throw new QuoxError('say what the commitment is');
  if (options.owedToMe && options.direction && options.direction !== 'owed_to_me') throw new QuoxError('--owed-to-me means --direction owed_to_me; drop one of them');
  const direction = options.owedToMe ? 'owed_to_me' : (options.direction || 'i_owe');
  if (!ADD_DIRECTIONS.includes(direction)) throw new QuoxError(`--direction must be one of ${ADD_DIRECTIONS.join(', ')}`);
  if (options.sourceKind && !SOURCE_KINDS.includes(options.sourceKind)) throw new QuoxError(`--source-kind must be one of ${SOURCE_KINDS.join(', ')}`);
  if (options.source && options.sourceRef && options.source !== options.sourceRef) throw new QuoxError('--source and --source-ref name the same thing; pass one');
  if (options.to && options.counterpartyId) throw new QuoxError('--to and --counterparty-id both name the contact; pass one');
  const sourceRef = String(options.source || options.sourceRef || '').trim();
  if (!sourceRef) throw new QuoxError('--source is required: where it was said (an email, meeting, note or turn reference)');
  const body = { direction, what, source_ref: sourceRef, source_quote: options.quote || what };
  if (options.due) body.due_at = options.due;
  if (options.to) {
    const contact = await resolveToContact(ctx, options.to);
    body.counterparty_contact_id = contact.id;
    if (contact.label) body.counterparty_label = contact.label;
  }
  if (options.counterparty) body.counterparty_label = options.counterparty;
  if (options.counterpartyId) body.counterparty_contact_id = options.counterpartyId;
  if (options.sourceKind) body.source_kind = options.sourceKind;
  const ep = resolveEndpoint('commitments.create');
  const data = await client.post(ep.path, { service: ep.service, body });
  if (isJson(program)) return printJson(data);
  const c = (data && data.commitment) || {};
  announce('quox', 'commitment added', { result: `${c.commitment_id || '?'} · ${c.status || 'open'}` });
  printSuccess(`Added commitment ${c.commitment_id}: ${c.what || what}${c.due_at ? ` (due ${day(c.due_at)})` : ''}`);
  return undefined;
}

export function registerCommitmentsCommands(program, ctx) {
  const { client, auth } = ctx;
  const tctx = { client, auth, program };

  const commitments = program
    .command('commitments')
    .description('Your commitments (what you owe and what is owed to you): list, show, add, and confirm/done/drop them');

  commitments
    .command('list')
    .description('List your commitments (closed ones hidden unless --all or a --status names them)')
    .option('--status <csv>', `only these statuses: ${STATUSES.join(', ')}`)
    .option('--direction <direction>', `one of ${DIRECTIONS.join(', ')}`)
    .option('--owing', 'only what you owe (direction i_owe)')
    .option('--owed', 'only what is owed to you (direction owed_to_me)')
    .option('--mine', 'only what you owe (same as --owing)')
    .option('--at-risk', 'only the at-risk ones')
    .option('--overdue', 'only open or at-risk ones past their due date')
    .option('--due-before <date>', 'only those due before this date (ISO)')
    .option('--with <contact>', 'only those with this contact: a ContactsQ id or a name (resolved through ContactsQ)')
    .option('--all', 'include done and dropped')
    .action(async (options) => {
      auth.requireAuth();
      const owing = options.owing || options.mine;
      if (options.owed && owing) throw new QuoxError('--owed (owed to you) and --owing/--mine (you owe) cannot be combined');
      if (options.owed && options.direction && options.direction !== 'owed_to_me') throw new QuoxError('--owed means --direction owed_to_me; drop one of them');
      if (options.owing && options.direction && options.direction !== 'i_owe') throw new QuoxError('--owing means --direction i_owe; drop one of them');
      if (options.mine && options.direction && options.direction !== 'i_owe') throw new QuoxError('--mine means --direction i_owe; drop one of them');
      if ((options.atRisk || options.overdue) && options.status) throw new QuoxError('--at-risk and --overdue set the status themselves; drop --status');
      const direction = owing ? 'i_owe' : (options.owed ? 'owed_to_me' : options.direction);
      if (direction && !DIRECTIONS.includes(direction)) throw new QuoxError(`--direction must be one of ${DIRECTIONS.join(', ')}`);
      const query = {};
      if (options.status) query.status = checkStatuses(options.status);
      if (options.atRisk) query.status = 'at_risk';
      else if (options.overdue) query.status = 'open,at_risk';
      if (direction) query.direction = direction;
      if (options.dueBefore) query.due_before = options.dueBefore;
      else if (options.overdue) query.due_before = new Date().toISOString();
      if (options.with) query.with = await resolveWithContact(tctx, options.with);
      if (options.all) query.all = '1';
      const ep = resolveEndpoint('commitments.list');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJson(program)) return printJson(data);
      if (data && data.count_only) {
        formatDetail(data.counts || {}, { title: 'Commitments (org counts only: no person on this request)' });
        return undefined;
      }
      const rows = (data && data.commitments) || [];
      formatOutput({
        columns: ['commitment_id', 'status', 'direction', 'what', 'counterparty_label', 'due'],
        headers: ['ID', 'Status', 'Direction', 'What', 'With', 'Due'],
        rows: rows.map((r) => ({ ...r, due: day(r.due_at) })),
      }, { raw: rows, quietColumn: 'commitment_id' });
      return undefined;
    });

  commitments
    .command('show')
    .description('Show one of your commitments with its verbatim source line')
    .argument('<id>', 'commitment id')
    .option('--history', 'include the history rows')
    .action(async (id, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('commitments.get', { id });
      const data = await client.get(ep.path, { service: ep.service, ...(options.history ? { query: { history: '1' } } : {}) });
      if (isJson(program)) return printJson(data);
      const row = (data && data.commitment) || {};
      formatDetail(row, { title: 'Commitment' });
      // The verbatim line and where it came from, said plainly (plan v6.2: show prints the line and its source).
      if (row.source_quote) console.log(`Said: "${row.source_quote}"`);
      else console.log(row.redacted_at ? `Said: (redacted ${day(row.redacted_at)})` : 'Said: (no verbatim line)');
      console.log(`Source: ${[row.source_kind, row.source_ref].filter(Boolean).join(' ') || '(none)'}`);
      if (data && Array.isArray(data.history)) {
        formatOutput({
          columns: ['seq', 'at', 'actor_kind', 'op', 'body_json'],
          headers: ['#', 'At', 'Actor', 'Op', 'Detail'],
          rows: data.history,
        });
      }
      return undefined;
    });

  commitments
    .command('add')
    .description('Record a commitment you made (or one owed to you); it lands open, in your own words')
    .argument('<text...>', 'what was committed, in your words')
    .option('--to <contact>', 'who it is with: a ContactsQ id, a name or an email, resolved through ContactsQ (ambiguous is an error)')
    .option('--owed-to-me', 'it is owed to you (same as --direction owed_to_me)')
    .option('--direction <direction>', `one of ${ADD_DIRECTIONS.join(', ')} (default i_owe)`)
    .option('--due <date>', 'when it is due (ISO date or date-time)')
    .option('--source <ref>', 'REQUIRED: where it was said (an email, meeting, note or turn reference)')
    .option('--counterparty <name>', 'who it is with (a display name, never an address)')
    .option('--counterparty-id <contactId>', 'the ContactsQ contact id it is with')
    .option('--source-ref <ref>', 'same as --source')
    .option('--quote <text>', 'the verbatim line it came from (default: the text you typed)')
    .option('--source-kind <kind>', `one of ${SOURCE_KINDS.join(', ')}`)
    .action((words, options) => addCommitment(tctx, words, options));

  commitments
    .command('export')
    .description('Export your own commitments (closed ones included) with their history, as JSON')
    .option('--since <date>', 'only those changed at or after this date (ISO)')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('commitments.export');
      const data = await client.get(ep.path, { service: ep.service, query: options.since ? { since: options.since } : {} });
      printJson(data);
      return undefined;
    });

  commitments
    .command('transition')
    .description(`Move one of your commitments to ${TRANSITION_TARGETS.join(', ')} (a person only; agents ask through an approval card)`)
    .argument('<id>', 'commitment id')
    .argument('<to>', TRANSITION_TARGETS.join(', '))
    .option('--reason <text>', 'why')
    .option('--evidence-ref <ref>', 'what shows it (e.g. the sent message)')
    .action((id, to, options) => transition(tctx, id, to, options));

  const named = [
    ['confirm', 'open', 'Confirm a proposed commitment (moves it to open)', 'why'],
    ['done', 'done', 'Mark one of your commitments done', 'why'],
    ['drop', 'dropped', 'Drop one of your commitments', 'why (required: the server refuses a drop without one)'],
  ];
  for (const [verb, to, desc, reasonHelp] of named) {
    const cmd = commitments
      .command(verb)
      .description(`${desc} (a person only; agents ask through an approval card)`)
      .argument('<id>', 'commitment id')
      .option('--reason <text>', reasonHelp)
      .option('--evidence-ref <ref>', 'what shows it');
    if (verb === 'done') cmd.option('--evidence <ref>', 'what shows it is done (same as --evidence-ref)');
    cmd.action((id, options) => {
      if (options.evidence && options.evidenceRef && options.evidence !== options.evidenceRef) throw new QuoxError('--evidence and --evidence-ref name the same thing; pass one');
      return transition(tctx, id, to, { ...options, evidenceRef: options.evidenceRef || options.evidence });
    });
  }
}
