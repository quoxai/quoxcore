/**
 * Ladon commands (AQ-9H LADON Phase 2): `quox ladon status`; Phase 3: `quox ladon brief`;
 * Phase 5: `quox ladon approvals [--batchable]` (GET /api/v1/ladon/approvals, a read).
 * Phase 6 slice 2: `quox ladon delegations [--open|--late]` (GET /api/v1/ladon/delegations, a read): the
 * jobs Ladon handed to another assistant for you, kept across restarts, and which are late.
 * Phase 6: `quox ladon prep [--next | --event <occurrenceKey>]` (GET /api/v1/ladon/prep, a read): one meeting's
 * prep, every line cited, what could not be seen named last.
 * Phase 6 slice 4: `quox ladon delegations chase <handle>` (POST /api/v1/ladon/delegations/:handle/chase, a write): raise
 * one of your own late hand-offs again now, once; nothing is re-run.
 * Phase 6 slice 3: `quox ladon debrief <occurrenceKey> --notes <note_id>` (POST /api/v1/ladon/debrief, a write of
 * PROPOSALS only): the promises in your meeting note become proposed commitments you confirm or drop; nothing is open,
 * and no task or watch is made.
 * Phase 7 slice 1: `quox ladon close [--date YYYY-MM-DD]` and `quox ladon review [--week YYYY-Www]` (GET
 * /api/v1/ladon/close and /api/v1/ladon/review, reads): your daily close and weekly review, every number counted from
 * receipts (shown with the receipt intents it came from), plus at most 3 decision memos as the cards state them.
 * Phase 7 slice 2: `quox ladon rhythm settings [--set key=value ...]` (GET/PUT /api/v1/ladon/rhythm/settings): when the
 * daily close and the weekly review are sent to your inbox on their own. Off until you turn them on; PUT is a person only.
 * `quox ladon rhythm settings --ask` files the rhythm-settings card for you (POST /api/v1/ladon/rhythm/settings/ask), the
 * brief's --ask for the close and review: your pick on it applies itself, so chat can opt you in without the PUT.
 *
 * A READ of GET /api/v1/ladon/status (services/collector/lib/ladon/statusApi.js): Ladon's
 * AWARE feed state, the last office brief (none until Phase 3, said plainly) and the
 * signed-in person's commitment counts. The person and org come from the auth token on the
 * server, never from here.
 *
 * `quox ladon brief` is a READ of GET /api/v1/ladon/brief: the office brief for the signed-in
 * person, composed now with no model call. What it cannot see is said first.
 *
 * Phase 3 tranche 2: `quox ladon brief history` (GET /api/v1/ladon/brief/history) lists the daily
 * briefs Ladon made for you; `quox ladon brief settings` (GET/PUT /api/v1/ladon/brief/settings)
 * shows or changes when it makes them. Only the person signed in can change their own schedule.
 *
 * VULCAN T2c: `quox ladon brief settings --ask` files the brief-settings card for you (POST
 * /api/v1/ladon/brief/settings/ask); your pick on it applies itself.
 * Tranche 2c: `quox ladon brief settings --from-approval <id>` registers an approval card (a
 * `quox ask` with choices like "08:00 London, Mon-Fri") for watching. Registering changes nothing;
 * when a person picks an option on that card, Ladon applies it to THAT person's own schedule.
 */

import { formatDetail } from '../core/output.js';
import { resolveEndpoint } from '../api/endpoints.js';

// Block bodies on purpose: cli/scripts/export-leaf-methods.mjs reads a top-level helper's body from the next '{', so an
// expression-bodied arrow here was read as running into the registrar and every ladon read was scanned as POST/PUT.
function isJson(program) { return program.opts().output === 'json'; }
function when(ms) { return ms == null ? '' : new Date(Number(ms)).toISOString(); }
function cite(c) { return c && c.kind ? `[${c.kind} ${c.ref}]` : ''; }
function day(v) { return v ? String(v).slice(0, 10) : ''; }

// Phase 7 slice 2: `quox ladon rhythm settings --set key=value`. The five keys the collector accepts, each typed here so
// a bad value is refused before any call (the server validates again).
const RHYTHM_KEYS = ['ladon.close.enabled', 'ladon.close.hour', 'ladon.review.enabled', 'ladon.review.day', 'ladon.review.hour'];
function collectSet(v, acc) {
  return [...(acc || []), v];
}
function rhythmBody(pairs) {
  const body = {};
  for (const pair of pairs) {
    const i = String(pair).indexOf('=');
    if (i < 1) throw new Error(`--set takes key=value, like ladon.close.hour=17:30 (got "${pair}")`);
    const key = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (!RHYTHM_KEYS.includes(key)) throw new Error(`unknown setting "${key}": use one of ${RHYTHM_KEYS.join(', ')}`);
    if (key.endsWith('.enabled')) {
      const v = value.toLowerCase();
      if (['true', 'on', 'yes', '1'].includes(v)) body[key] = true;
      else if (['false', 'off', 'no', '0'].includes(v)) body[key] = false;
      else throw new Error(`${key} must be true or false`);
    } else if (key.endsWith('.hour')) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error(`${key} must be HH:MM (24 hour)`);
      body[key] = value;
    } else {
      const d = value.toLowerCase();
      if (!['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].includes(d)) throw new Error(`${key} must be one day: mon, tue, wed, thu, fri, sat or sun`);
      body[key] = d;
    }
  }
  return body;
}

// The prep table: the summary first, then each item on its own line with its cite, then the gaps.
function printPrep(d) {
  console.log(d.summary || '');
  const o = d.occurrence || {};
  console.log('');
  console.log(`Meeting: ${o.title || '(untitled)'}  ${o.start || ''}  ${cite(o.cite)}`);
  const atts = Array.isArray(d.attendees) ? d.attendees : [];
  if (atts.length) {
    console.log('Attendees:');
    for (const a of atts) {
      console.log(a.resolved ? `  ${a.name || 'contact'}  [contact ${a.contactId}]` : `  ${a.email_masked || 'unknown'}  not matched to a contact  ${cite(a.cite)}`);
    }
  }
  const cms = Array.isArray(d.commitments) ? d.commitments : [];
  if (cms.length) {
    console.log('Open promises:');
    for (const c of cms) {
      const dir = c.direction === 'i_owe' ? 'you owe' : 'owed to you';
      console.log(`  ${dir}: ${c.what} (${c.counterparty_label || 'contact'}${c.due ? `, due ${day(c.due)}` : ''}${c.status && c.status !== 'open' ? `, ${c.status}` : ''})  ${cite(c.cite)}`);
    }
  }
  const refs = (d.prep && Array.isArray(d.prep.references)) ? d.prep.references : [];
  if (refs.length) {
    console.log('Related mail:');
    for (const r of refs) console.log(`  ${r.relation === 'contextual' ? 'possibly related (suggestion)' : r.relation}  ${cite(r.cite)}`);
  }
  const tl = d.timeline && typeof d.timeline === 'object' ? d.timeline : {};
  const names = new Map(atts.filter((a) => a.resolved).map((a) => [a.contactId, a.name]));
  for (const [id, items] of Object.entries(tl)) {
    if (!Array.isArray(items) || !items.length) continue;
    console.log(`Recent with ${names.get(id) || id}:`);
    for (const t of items) console.log(`  ${day(t.occurred_at)}  ${t.surface || ''} ${t.direction || ''}${t.outcome ? `  ${t.outcome}` : ''}  ${cite(t.cite)}`);
  }
  const miss = Array.isArray(d.missing) ? d.missing : [];
  if (miss.length) {
    console.log('Could not see:');
    for (const m of miss) console.log(`  ${m}`);
  }
}

// The debrief table: what was proposed (each cited), that nothing is open yet, then what was not proposed and the gaps.
function printDebrief(d) {
  const o = d.occurrence || {};
  const n = d.note || {};
  console.log(`Debrief of ${o.title || '(untitled)'}  ${o.start || ''}  ${cite(o.cite)} from ${cite(n.cite)}`);
  const ps = Array.isArray(d.proposed) ? d.proposed : [];
  const c = d.counts || {};
  if (!ps.length) console.log('No promises with a stated day were found in that note, so nothing was proposed.');
  else {
    console.log(`Proposed ${c.created ?? 0} new, ${c.existing ?? 0} already proposed from this version of the note:`);
    for (const p of ps) {
      const dir = p.direction === 'i_owe' ? 'you owe' : 'owed to you';
      const again = p.new === false ? '  already proposed' : '';
      console.log(`  ${dir}: ${p.what} (${p.counterparty_label || 'no contact matched'}${p.due ? `, due ${day(p.due)}` : ''})${again}  ${cite(p.cite)} ${cite(p.source_cite)}`);
    }
  }
  if (d.next_step) console.log(d.next_step);
  const np = Array.isArray(d.not_proposed) ? d.not_proposed : [];
  if (np.length) {
    console.log('Not proposed:');
    for (const m of np) console.log(`  ${m}`);
  }
  const miss = Array.isArray(d.missing) ? d.missing : [];
  if (miss.length) {
    console.log('Could not see:');
    for (const m of miss) console.log(`  ${m}`);
  }
}

// The review table: the text, then each number with the receipt intents it was counted from, then each memo as the card states it.
function printReview(d) {
  const r = (d && d.review) || {};
  const p = r.period || {};
  console.log(`${r.kind === 'week' ? 'Weekly review' : 'Daily close'} ${p.label || ''} (${p.tz || ''}, ${p.from || ''} to ${p.to || ''})`);
  console.log(r.text || '');
  console.log('');
  console.log('Counted from receipts:');
  for (const n of Array.isArray(r.numbers) ? r.numbers : []) {
    const intents = (Array.isArray(n.receipts) ? n.receipts : []).map((x) => x.intent).join(' + ');
    console.log(`  ${n.label}: ${n.capped ? 'at least ' : ''}${n.value} [${intents}]`);
  }
  const memos = Array.isArray(r.memos) ? r.memos : [];
  if (memos.length) {
    console.log('');
    console.log('Decisions:');
    for (const m of memos) {
      console.log(`  ${m.title || '(no title on the card)'}${m.approval_id ? ` [${m.approval_id}]` : ''}`);
      console.log(`    Options: ${Array.isArray(m.options) && m.options.length ? m.options.join(' | ') : 'none on the card'}`);
      console.log(`    Recommended: ${m.recommendation || 'none on the card'}`);
      if (m.why) console.log(`    Why: ${m.why}`);
      console.log(`    Reversible: ${m.reversible || 'not stated'}`);
      console.log(`    Deadline: ${m.deadline || 'none on the card'}`);
    }
  }
  for (const miss of Array.isArray(r.missing) ? r.missing : []) {
    console.log(`Could not read ${miss.source} (${miss.error_class}).`);
  }
}

export function registerLadonCommands(program, ctx) {
  const { client, auth } = ctx;

  const ladon = program
    .command('ladon')
    .description('Ladon, your office assistant (diary, inbox, what you have promised): status, brief');

  const brief = ladon
    .command('brief')
    .description('Your office brief now: what needs you (approvals, promises, tasks, goals) and what Ladon cannot see')
    .option('--detail <n>', '1 headline only, 2 normal, 3 adds reasons and source ids', '2')
    .option('--spoken', 'the short spoken form (for voice)')
    .option('--sources', 'also list each source and whether it was read')
    .option('--json', 'print the brief as JSON')
    .action(async (opts) => {
      auth.requireAuth();
      const detail = String(opts.detail);
      if (!['1', '2', '3'].includes(detail)) throw new Error('--detail must be 1, 2 or 3');
      const ep = resolveEndpoint('ladon.brief');
      const query = { detail, ...(opts.spoken ? { spoken: '1' } : {}) };
      const data = await client.get(ep.path, { service: ep.service, query });
      const brief = (data && data.brief) || {};
      if (opts.json || isJson(program)) { console.log(JSON.stringify(brief, null, 2)); return undefined; }
      console.log(opts.spoken ? (brief.spoken || brief.text || '') : (brief.text || brief.headline || ''));
      if (opts.sources) {
        formatDetail(brief.coverage || {}, { title: 'Sources' });
      }
      return undefined;
    });

  // Phase 3 tranche 2: the daily brief Ladon makes for you on a schedule. `brief` keeps its own
  // action (the brief now); these are its subcommands. Parent options (--json) parsed before the
  // subcommand are merged in with optsWithGlobals().
  brief
    .command('history')
    .description('Your daily office briefs from the last N days: date, state, headline, items')
    .option('--days <n>', 'how many days back (1 to 60)', '7')
    .option('--json', 'print the history as JSON')
    .action(async (opts, cmd) => {
      auth.requireAuth();
      const all = { ...cmd.optsWithGlobals(), ...opts };
      const days = String(all.days);
      if (!/^\d+$/.test(days) || Number(days) < 1 || Number(days) > 60) throw new Error('--days must be a whole number from 1 to 60');
      const ep = resolveEndpoint('ladon.brief.history');
      const data = await client.get(ep.path, { service: ep.service, query: { days } });
      if (all.json || isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
      const rows = (data && data.briefs) || [];
      if (!rows.length) { console.log(`No daily briefs in the last ${days} days.`); return undefined; }
      for (const b of rows) {
        const cov = b.coverage ? Object.entries(b.coverage).filter(([, v]) => v !== 'ok').map(([k]) => k) : [];
        console.log(`${b.local_date}  ${b.state}  ${b.items ?? 0} item(s)  ${b.headline || ''}${cov.length ? `  (could not see: ${cov.join(', ')})` : ''}`);
      }
      return undefined;
    });

  brief
    .command('settings')
    .description('Show or change when Ladon makes your daily brief (no flags: show)')
    .option('--hour <HH:MM>', 'local time to make the brief, 24 hour')
    .option('--tz <zone>', 'your time zone, an IANA name like Europe/London')
    .option('--days <list>', 'days to make it, like mon,tue,wed,thu,fri')
    .option('--quiet <HH:MM-HH:MM>', 'quiet hours: hold delivery between these times')
    .option('--on', 'turn the daily brief on')
    .option('--off', 'turn the daily brief off')
    .option('--from-approval <id>', 'watch an approval card: the choice a person picks on it is applied to their own schedule')
    .option('--ask', 'put the schedule choice on an approval card for you; your pick applies itself')
    .option('--json', 'print the settings as JSON')
    .action(async (opts, cmd) => {
      auth.requireAuth();
      const all = { ...cmd.optsWithGlobals(), ...opts };
      if (opts.ask) {
        const others = ['hour', 'tz', 'days', 'quiet', 'on', 'off', 'fromApproval'].filter((k) => opts[k] !== undefined);
        if (others.length) throw new Error('--ask cannot be combined with other settings flags');
        const ep = resolveEndpoint('ladon.briefSettingsAsk');
        const data = await client.post(ep.path, { service: ep.service, body: {} });
        if (all.json || isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
        const id = data && data.approval ? data.approval.id : (data && data.ask ? data.ask.approval_id : '');
        console.log(`approval card ${id}: pick an option in your approvals; it applies itself`);
        return undefined;
      }
      if (opts.fromApproval !== undefined) {
        const others = ['hour', 'tz', 'days', 'quiet', 'on', 'off'].filter((k) => opts[k] !== undefined);
        if (others.length) throw new Error('--from-approval cannot be combined with other settings flags');
        const id = String(opts.fromApproval);
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(id)) throw new Error('--from-approval must be an approval (inbox item) id');
        const ep = resolveEndpoint('ladon.briefSettingsAsks');
        const data = await client.post(ep.path, { service: ep.service, body: { approval_id: id } });
        if (all.json || isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
        console.log(`watching approval ${id}: your choice is applied when you pick it`);
        return undefined;
      }
      if (opts.on && opts.off) throw new Error('--on and --off cannot be used together');
      const body = {};
      if (opts.hour !== undefined) {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(opts.hour)) throw new Error('--hour must be HH:MM (24 hour)');
        body.hour = opts.hour;
      }
      if (opts.tz !== undefined) body.tz = opts.tz;
      if (opts.days !== undefined) body.days = opts.days;
      if (opts.quiet !== undefined) {
        const m = /^(([01]\d|2[0-3]):[0-5]\d)-(([01]\d|2[0-3]):[0-5]\d)$/.exec(opts.quiet);
        if (!m) throw new Error('--quiet must be HH:MM-HH:MM, like 21:00-07:00');
        body.quiet_start = m[1]; body.quiet_end = m[3];
      }
      if (opts.on) body.enabled = true;
      if (opts.off) body.enabled = false;
      let data;
      if (Object.keys(body).length) {
        const ep = resolveEndpoint('ladon.brief.settings.set');
        data = await client.put(ep.path, { service: ep.service, body });
      } else {
        const ep = resolveEndpoint('ladon.brief.settings.get');
        data = await client.get(ep.path, { service: ep.service });
      }
      const st = (data && data.settings) || {};
      if (all.json || isJson(program)) { console.log(JSON.stringify(st, null, 2)); return undefined; }
      formatDetail({
        enabled: st.enabled ? 'on' : 'off',
        hour: st.hour, tz: st.tz,
        days: Array.isArray(st.days) ? st.days.join(',') : st.days,
        quiet: st.quiet_start && st.quiet_end ? `${st.quiet_start}-${st.quiet_end}` : '',
      }, { title: 'Daily brief', labels: { enabled: 'Daily brief', hour: 'Made at', tz: 'Time zone', days: 'Days', quiet: 'Quiet hours' } });
      return undefined;
    });

  // Phase 5 (plan v6.2 3.7): the person's pending approval cards. A READ that decides nothing: approving
  // is `quox approvals approve <id> [<id> ...]`, which decides each card through the one decide call.
  ladon
    .command('approvals')
    .description('Your pending approval cards in plain words: risk, expiry, whether each needs your PIN and which may be approved together')
    .option('--batchable', 'only the cards that may be approved together')
    .action(async (opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('ladon.approvals');
      const data = await client.get(ep.path, { service: ep.service, ...(opts.batchable ? { query: { batchable: '1' } } : {}) });
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
      const rows = (data && data.approvals) || [];
      if (!rows.length) { console.log(opts.batchable ? 'Nothing can be approved together right now.' : 'No approvals are waiting on you.'); return undefined; }
      for (const c of rows) {
        const tail = String(c.id).slice(-6);
        const state = c.batchable ? 'can approve together' : `on its own: ${c.why_not_batchable || 'not batchable'}`;
        const exp = c.expires_at ? (c.expired ? '  expired' : `  expires ${c.expires_at}`) : '';
        console.log(`[${tail}] ${c.what}  (risk ${c.risk || 'not stated'})${exp}  ${state}`);
      }
      const together = rows.filter((c) => c.batchable).map((c) => String(c.id).slice(-6));
      if (together.length) console.log(`Approve together: quox approvals approve ${together.join(' ')}`);
      return undefined;
    });

  // Phase 6 slice 2 (plan v6.2 3.1.4): the person's durable hand-offs. A READ that changes nothing; the task text
  // was never stored, so a hand-off is named by the assistant it went to and when.
  const delegations = ladon
    .command('delegations')
    .description('The jobs Ladon handed to another assistant for you: open, answered, late or given up on')
    .option('--open', 'only hand-offs still waiting for an answer')
    .option('--late', 'only hand-offs past their deadline (late or raised again)')
    .action(async (opts) => {
      if (opts.open && opts.late) throw new Error('pick one of --open or --late');
      auth.requireAuth();
      const ep = resolveEndpoint('ladon.delegations');
      const query = opts.open ? { state: 'open' } : (opts.late ? { late: '1' } : null);
      const data = await client.get(ep.path, { service: ep.service, ...(query ? { query } : {}) });
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
      const rows = (data && data.delegations) || [];
      if (!rows.length) {
        console.log(opts.late ? 'No late hand-offs.' : (opts.open ? 'No hand-offs are waiting for an answer.' : 'Ladon has not handed anything on for you yet.'));
        return undefined;
      }
      const words = { open: 'waiting', closed: 'answered', late: 'late', reraised: 'late, raised again', abandoned: 'given up on' };
      for (const d of rows) {
        const tail = String(d.handle).slice(-8);
        const result = d.result_status ? `  result ${d.result_status}` : '';
        console.log(`[${tail}] to ${d.to_agent}  ${words[d.state] || d.state}  opened ${when(d.opened_at)}  due ${when(d.deadline_at)}${result}`);
      }
      return undefined;
    });

  // Phase 6 slice 4: chase. The person raises one of their own LATE hand-offs again now (late -> raised again, once).
  // The task text was never stored, so nothing is re-run; anything not late is refused naming its state.
  delegations
    .command('chase')
    .description('Raise one of your late hand-offs again now (once; nothing is re-run). The handle is from quox ladon delegations --late -o json')
    .argument('<handle>', 'the hand-off handle (ldg_...)')
    .action(async (handle) => {
      auth.requireAuth();
      const ep = resolveEndpoint('ladon.delegations.chase', { handle });
      const data = await client.post(ep.path, { service: ep.service });
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
      const d = (data && data.delegation) || {};
      console.log(`Raised again: the hand-off to ${d.to_agent || 'the assistant'} [${String(d.handle || handle).slice(-8)}], due ${when(d.deadline_at)}. It is raised at most once.`);
      return undefined;
    });

  // Phase 6: meeting prep for ONE occurrence. A READ composed on the server with no model call: Calendar-Q's
  // prep, the attendees matched to contacts, your own open promises with them, and recent history.
  ladon
    .command('prep')
    .description('Prep for one meeting: attendees, your open promises with them, related mail and recent history, every line cited')
    .option('--next', 'your next meeting in the coming 7 days')
    .option('--event <occurrenceKey>', 'the exact occurrence key of the meeting (from quox calendar agenda)')
    .action(async (opts) => {
      auth.requireAuth();
      const hasEvent = typeof opts.event === 'string' && opts.event !== '';
      if (hasEvent === Boolean(opts.next)) throw new Error('name exactly one of --next or --event <occurrenceKey>');
      const ep = resolveEndpoint('ladon.prep');
      const data = await client.get(ep.path, { service: ep.service, query: hasEvent ? { event: opts.event } : { next: '1' } });
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
      printPrep(data || {});
      return undefined;
    });

  // Phase 6 slice 3: meeting notes to PROPOSALS. The server reads the note as you and the meeting through your own
  // calendars, with no model call; each promise it finds is a proposed commitment. Nothing is open until you confirm.
  ladon
    .command('debrief')
    .description('Turn the promises in your meeting note into proposed commitments you confirm or drop (nothing becomes open)')
    .argument('<occurrenceKey>', 'the exact occurrence key of the meeting (from quox calendar agenda)')
    .option('--notes <note_id>', 'the id of your meeting note (from quox notes list)')
    .action(async (occurrenceKey, opts) => {
      if (typeof opts.notes !== 'string' || opts.notes === '') throw new Error('name the meeting note with --notes <note_id>');
      auth.requireAuth();
      const ep = resolveEndpoint('ladon.debrief');
      const data = await client.post(ep.path, { service: ep.service, body: { event: occurrenceKey, note_id: opts.notes } });
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
      printDebrief(data || {});
      return undefined;
    });

  // Phase 7 slice 1: the daily close and the weekly review. READS composed on the server with no model call, every
  // number counted from receipts and shown with the receipt intents it came from.
  ladon
    .command('close')
    .description('Your daily close: promises done, slipped and dropped, hand-offs back or late, counted from receipts, and up to 3 decisions')
    .option('--date <YYYY-MM-DD>', 'the day to close (default today, in your time zone)')
    .action(async (opts) => {
      if (opts.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(opts.date))) throw new Error('--date must be written YYYY-MM-DD');
      auth.requireAuth();
      const ep = resolveEndpoint('ladon.close');
      const data = await client.get(ep.path, { service: ep.service, query: opts.date !== undefined ? { date: opts.date } : {} });
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
      printReview(data || {});
      return undefined;
    });

  ladon
    .command('review')
    .description('Your weekly review: the week\'s promises and hand-offs counted from receipts, and up to 3 decisions')
    .option('--week <YYYY-Www>', 'the ISO week to review, like 2026-W47 (default this week)')
    .action(async (opts) => {
      if (opts.week !== undefined && !/^\d{4}-W\d{2}$/.test(String(opts.week))) throw new Error('--week must be an ISO week written YYYY-Www, like 2026-W47');
      auth.requireAuth();
      const ep = resolveEndpoint('ladon.review');
      const data = await client.get(ep.path, { service: ep.service, query: opts.week !== undefined ? { week: opts.week } : {} });
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
      printReview(data || {});
      return undefined;
    });

  // Phase 7 slice 2: when Ladon sends the daily close and the weekly review on its own (both off until you turn them
  // on). No flags shows (GET); --set key=value PUTs only the keys named (the server lets only a person change it). The
  // time zone and quiet hours are your brief's: `quox ladon brief settings --tz/--quiet`.
  const rhythm = ladon
    .command('rhythm')
    .description('When Ladon sends your daily close and weekly review on its own');
  rhythm
    .command('settings')
    .description('Show or change when your daily close and weekly review arrive (no flags: show; zone and quiet hours are your brief settings)')
    .option('--set <key=value>', `change one setting (repeatable): ${RHYTHM_KEYS.join(', ')}`, collectSet, [])
    .option('--ask', 'put the close and review choice on an approval card for you; your pick applies itself')
    .option('--json', 'print the settings as JSON')
    .action(async (opts, cmd) => {
      auth.requireAuth();
      const all = { ...cmd.optsWithGlobals(), ...opts };
      if (opts.ask) {
        if ((opts.set || []).length) throw new Error('--ask cannot be combined with --set');
        const ep = resolveEndpoint('ladon.rhythmSettingsAsk');
        const data = await client.post(ep.path, { service: ep.service, body: {} });
        if (all.json || isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
        const id = data && data.approval ? data.approval.id : (data && data.ask ? data.ask.approval_id : '');
        console.log(`approval card ${id}: pick an option in your approvals; it applies itself`);
        return undefined;
      }
      const body = rhythmBody(opts.set || []);
      let data;
      if (Object.keys(body).length) {
        const ep = resolveEndpoint('ladon.rhythm.settings.set');
        data = await client.put(ep.path, { service: ep.service, body });
      } else {
        const ep = resolveEndpoint('ladon.rhythm.settings.get');
        data = await client.get(ep.path, { service: ep.service });
      }
      const st = (data && data.settings) || {};
      if (all.json || isJson(program)) { console.log(JSON.stringify(st, null, 2)); return undefined; }
      formatDetail(Object.fromEntries(RHYTHM_KEYS.map((k) => [k, String(st[k])])), { title: 'Daily close and weekly review' });
      return undefined;
    });

  ladon
    .command('status')
    .description("Show Ladon's feed state, its last brief and your commitment counts (open, at risk, overdue, owed)")
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('ladon.status');
      const data = await client.get(ep.path, { service: ep.service });
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return undefined; }
      const feed = (data && data.feed) || {};
      formatDetail({
        state: feed.state || 'unknown',
        last_heard: when(feed.last_heard),
        expected_by: when(feed.expected_by),
        ...(feed.last_error ? { last_error: feed.last_error } : {}),
        note: feed.note || '',
      }, { title: 'Ladon feed', labels: { state: 'State', last_heard: 'Last heard', expected_by: 'Expected by', last_error: 'Last error', note: 'Note' } });
      const brief = (data && data.brief) || {};
      console.log(`Last brief: ${brief.last ? JSON.stringify(brief.last) : (brief.note || 'none')}`);
      const c = (data && data.commitments) || {};
      if (data && data.scope === 'org_counts_only') {
        formatDetail(c.by_status || {}, { title: 'Commitments (org counts only: no person on this request)' });
        return undefined;
      }
      formatDetail({
        open: c.open ?? 0, at_risk: c.at_risk ?? 0, overdue: c.overdue ?? 0, proposed: c.proposed ?? 0,
        owed_to_me: c.owed_to_me ?? 0, i_owe: c.i_owe ?? 0,
      }, {
        title: 'Your commitments',
        labels: { open: 'Open', at_risk: 'At risk', overdue: 'Overdue', proposed: 'Waiting for you to confirm', owed_to_me: 'Owed to me', i_owe: 'I owe' },
      });
      return undefined;
    });
}
