/**
 * `quox ask`: a session puts a fork in front of a human through the Approvals inbox (one inbox item, kind decision).
 * Who is asking, what, why, the options, the recommendation and the expiry travel with it, so ONE HITL session
 * can answer for twenty terminals. Not an approval of an action: no step-up PIN unless --high-risk.
 */
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveEndpoint } from '../api/endpoints.js';
import { resolveOrgId } from './helpers.js';
import { readPresence, approvalPresenceFields } from './presence.js';
import { toRepoRelative, LOOSENING_HINT } from '../core/repoPath.js';
import { parseOptions, parseDuration, YN_OPTIONS, waitForDecision, EXIT_NO_ANSWER, EXIT_RETURNED, withdrawnLine, returnedLine } from '../core/askDecision.js';
import { QuoxUserError } from '../core/errors.js';
import { announce } from '../core/announce.js';
import { shortRef } from '../core/shortRef.js';
import readCold from '../core/readCold.cjs';

const { readColdGaps } = readCold;
// Mirrors the server cap: services/auth/lib/decisions.js buildDecision, `clip(body.why, 1000)` (folds whitespace, then slices).
const WHY_SERVER_MAX = 1000;

function heldSlotFor(session) {
  try {
    const all = JSON.parse(readFileSync(join(homedir(), '.quox', 'held-slots.json'), 'utf8'));
    const want = String(session || '').toLowerCase();
    return Object.keys(all).find((k) => String(all[k]?.session || '').toLowerCase() === want) || null;
  } catch { return null; }
}

export function registerAskCommands(program, { client, auth }) {
  const err = (s) => process.stderr.write(`${s}\n`);

  async function waitAndPrint(orgId, id, { timeoutSec = null } = {}) {
    const r = await waitForDecision({
      poll: (w) => { const ep = resolveEndpoint('inbox.decision.get', { orgId, id }); return client.get(ep.path, { service: ep.service, query: { wait: w }, timeout: (w + 15) * 1000, retries: 0 }); },
      log: err,
      maxWaitMs: timeoutSec != null ? timeoutSec * 1000 : null,
    });
    if (r.stdout) console.log(r.stdout);
    process.exitCode = r.code;
    return r;
  }

  const ask = program
    .command('ask')
    .description('Ask a human a question through the Approvals inbox: who asks, what, why, the options. Use this instead of asking in your own terminal')
    .option('--session <name>', 'which session is asking (default: $QUOX_SESSION)')
    .option('--title <text>', 'what you are asking, one line')
    .option('--why <text>', 'a simple why: what the human needs to know to decide')
    .option('--justify <text>', 'for a loosening (a check made easier to pass): why it is safe, in plain words; the card shows it on its JUSTIFY line and defaults to No without one')
    .option('--options <list>', 'the choices: "a: Ship now|b: Wait for review|c: Drop it"')
    .option('--yn', 'shorthand for a yes/no question (options y and n)')
    .option('--default <key>', 'the option you would take if nobody answers (shown, never applied for you)')
    .option('--recommend <key>', 'the option you recommend')
    .option('--expires <dur>', 'how long it stays open: 30m, 2h, 1d (default 24h, max 30d)')
    .option('--slot <name>', 'your slot, so the answer is also posted there (default: found from held slots)')
    .option('--agent <name>', 'the agent asking, when it is an agent rather than a session')
    .option('--high-risk', 'the answer needs the human step-up PIN')
    .option('--call', 'ring the owner\'s phone about this card if it is still unanswered after the call-me wait (quiet hours kept)')
    .option('--wait', 'block until answered; prints the chosen option key (and any note) on stdout, exits 2 on expiry or deny, 5 when returned as unclear')
    .option('--timeout <dur>', 'with --wait: stop waiting after this long (the question stays open)')
    .action((options) => fileAsk(options));

  async function fileAsk(options) {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const session = options.session || process.env.QUOX_SESSION;
      if (!session) throw new Error('say which session is asking: --session <NAME>');
      if (!options.title) throw new Error('say what you are asking: --title "<what>"');
      if (options.yn && options.options) throw new Error('use --yn or --options, not both');
      if (!options.yn && !options.options) throw new Error('give the choices: --options "a: Ship now|b: Wait" (or --yn)');
      // QUOXON 2026-10-17: a high-risk ask (a loosening, anything the owner must PIN) carries a plain justification
      // 2026-10-19: three PIN approvals were wasted on loosening asks filed without --high-risk or with unusable paths
      if (!options.highRisk && /^\s*approve\s+(?:loosening|test)/i.test(options.title)) { err(`A test-edit approval must go through the loosening verb, which sets --high-risk and repo-relative paths for you:\n  ${LOOSENING_HINT}`); process.exitCode = 2; return; }
      if (options.highRisk && !String(options.justify || '').trim()) { err('High-risk asks need --justify "<2-3 plain lines the owner can judge>"'); process.exitCode = 2; return; }
      // QUOX-VOICE-OUTBOUND P6: a phone call cannot pass the step-up PIN, so a high-risk card is never a phone card.
      if (options.call && options.highRisk) { err('Not filed: a high-risk card is answered at the desk, not by phone. Drop --call.'); process.exitCode = 2; return; }
      const opts = options.yn ? YN_OPTIONS : parseOptions(options.options);
      // READ-COLD (owner 2026-11-18): the person answering reads this cold, without this session's context. Refuse
      // before sending anything; the server holds the same rule for every other client.
      const gaps = readColdGaps({ title: options.title, why: options.why, options: opts, yn: Boolean(options.yn) });
      if (gaps.length) {
        err('Not filed: a person reading this cold could not act on it.');
        for (const g of gaps) err(`  - ${g}`);
        err('Rewrite and file again.');
        process.exitCode = 2;
        return;
      }
      // APPROVAL-WIDTH (finding d8aa735db6c6): the server keeps only the first WHY_SERVER_MAX chars of the why, whitespace
      // folded, and cuts the rest with no marker, so a loosening card lost its BEFORE/AFTER evidence. Refuse, never cut here.
      const whyLen = String(options.why ?? '').replace(/\s+/g, ' ').trim().length;
      if (whyLen > WHY_SERVER_MAX) {
        err(`Not filed: the why is ${whyLen} characters and the server keeps only ${WHY_SERVER_MAX}: shorten --justify / --why or split the files into separate cards; the server would cut the evidence silently.`);
        process.exitCode = 1;
        return;
      }
      const body = {
        session, title: options.title, why: options.why, options: opts,
        ...(options.justify ? { justification: options.justify } : {}),
        default: options.default, recommend: options.recommend,
        ...(options.expires ? { expires_in_seconds: parseDuration(options.expires) } : {}),
        high_risk: Boolean(options.highRisk),
        ...(options.call ? { call_me: true } : {}),
        slot: options.slot || heldSlotFor(session) || undefined,
        profile: program.opts().profile || process.env.QUOX_PROFILE || undefined,
        agent: options.agent,
      };
      const ep = resolveEndpoint('inbox.decision.create', { orgId });
      const data = await client.post(ep.path, { service: ep.service, body });
      // PRESENCE (owner 2026-10-16): say now whether the human is away, so this session can work on
      // something else instead of waiting. The question is filed and queued exactly as before.
      const presence = approvalPresenceFields(await readPresence(client, orgId));
      const d = { ...data.decision, ...presence };
      const ref = shortRef(d.id); // quox#2308: the same ref /approvals and /inbox show beside the card
      if (program.opts().output === 'json' && !options.wait) { console.log(JSON.stringify(ref ? { ...d, short_ref: ref } : d, null, 2)); return; }
      err(`asked: ${d.id}${ref ? ` · ref ${ref}` : ''} (${session}: ${d.title}); it shows in /approvals${d.expires_at ? `, open until ${d.expires_at}` : ''}`);
      if (presence.owner_away) err(`${presence.owner_away_notice}. Expect a wait: work on something else meanwhile.`);
      if (!options.wait) { console.log(d.id); return; }
      await waitAndPrint(orgId, d.id, { timeoutSec: options.timeout ? parseDuration(options.timeout) : null });
  }

  ask
    .command('loosening')
    .description('Ask a human to approve edits to test files (a check made easier to pass). Files a yes/no, high-risk (PIN) ask with repo-relative paths')
    .option('--paths <files...>', 'every test file the commit edits (absolute, worktree or repo-relative: all are normalised)')
    .option('--justify <text>', 'why it is safe, in plain words (required)')
    .option('--why <text>', 'detail: the findings, before and after lines')
    .option('--recommend <y|n>', 'your advice for the card: y or n (shown as the recommendation)')
    .option('--session <name>', 'which session is asking (default: $QUOX_SESSION)')
    .option('--slot <name>', 'your slot')
    .option('--expires <dur>', 'how long it stays open')
    .option('--wait', 'block until answered')
    .option('--timeout <dur>', 'with --wait: stop waiting after this long')
    .action(async (subOptions) => {
      // commander lets the parent `ask` swallow flags it shares with this verb (--justify, --why, --session...), so merge both
      const options = { ...ask.opts(), ...Object.fromEntries(Object.entries(subOptions).filter(([, v]) => v !== undefined)) };
      if (!String(options.justify || '').trim()) { err('say why it is safe: --justify "<plain words>"'); process.exitCode = 2; return; }
      if (!options.recommend) err('tip: add --recommend y|n so the card shows your advice');
      const raw = [].concat(options.paths || []).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
      let root;
      try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(); } catch { root = process.cwd(); }
      const paths = [...new Set(raw.map(toRepoRelative))];
      const missing = paths.filter((p) => !p || !existsSync(join(root, p)));
      if (!paths.length || missing.length) { err(`not found in this repo (${root}): ${missing.join(', ') || '(no paths)'}. Run from the worktree and name files that exist.`); process.exitCode = 2; return; }
      // 2026-10-19: the server truncates long titles, and the attestation names only paths found in title+body,
      // so a 7-file ask covered 3. Every path also goes in the body.
      const files = `Files (${paths.length}):\n${paths.map((p) => `- ${p}`).join('\n')}`;
      // READ-COLD: say in plain words what changes, why, and what a yes does, before the file list. The title keeps
      // "Approve test edits" (the TUI's loosening match) and says how many files, so it has 4 plain words.
      const plain = `This commit changes ${paths.length === 1 ? 'one test file' : `${paths.length} test files`} in a way the loosening guard counts as making a check easier to pass. `
        + `The session says it is safe because: ${String(options.justify).trim()} `
        + 'If you approve with your PIN, the commit may land with these test edits; if you decline, it cannot land and the tests stay as they are.';
      // 2026-11-21: 7 long paths put the title over the 300-char read-cold cap and the ask could never be filed.
      // Every path is in the body (above), so a list too long for the title moves out of it.
      const count = paths.length === 1 ? '1 file' : `${paths.length} files`;
      const fullTitle = `Approve test edits in ${count}: ${paths.join(' ')}`;
      const title = fullTitle.length <= 300 ? fullTitle : `Approve test edits in ${count} (listed in the card)`;
      await fileAsk({ ...options, title, why: options.why ? `${plain}\n\n${files}\n\n${options.why}` : `${plain}\n\n${files}`, yn: true, highRisk: true, justify: options.justify, recommend: options.recommend });
    });

  ask
    .command('status')
    .description('Show where a question stands: pending, answered, denied, expired or returned as unclear, with the answer or note')
    .argument('<id>', 'the id `quox ask` printed')
    .action(async (id) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('inbox.decision.get', { orgId, id });
      const d = (await client.get(ep.path, { service: ep.service })).decision;
      if (program.opts().output === 'json') { console.log(JSON.stringify(d, null, 2)); return; }
      console.log(d.state === 'withdrawn' ? withdrawnLine(d) : d.state === 'returned' ? returnedLine(d, { full: false }) : `${d.state}${d.answer?.option ? ` ${d.answer.option}` : ''}${d.answer?.note ? ` (${d.answer.note})` : ''}`);
      if (d.state === 'expired' || d.state === 'denied' || d.state === 'withdrawn') process.exitCode = EXIT_NO_ANSWER;
      if (d.state === 'returned') process.exitCode = EXIT_RETURNED; // READ-COLD: handed back to be rewritten, never an answer
    });

  ask
    .command('wait')
    .description('Block until a question is answered; prints the chosen option key (and note), exits 2 on expiry or deny, 5 when returned as unclear')
    .argument('<id>', 'the id `quox ask` printed')
    .option('--timeout <dur>', 'stop waiting after this long (the question stays open)')
    .action(async (id, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      await waitAndPrint(orgId, id, { timeoutSec: options.timeout ? parseDuration(options.timeout) : null });
    });

  // READ-COLD: how often each session's cards come back as unclear (a person hands them back to be rewritten).
  ask
    .command('clarity')
    .description('Show how many cards each session filed and how many a person returned as unclear, with the share returned')
    .option('--session <name>', 'only this session (or agent)')
    .option('--json', 'print the raw tally as JSON')
    .addHelpText('after', '\nExamples:\n  quox ask clarity\n  quox ask clarity --session SEER --json\n')
    .action(async (subOptions) => {
      // commander lets the parent `ask` swallow --session, so merge both (same as `ask loosening`)
      const options = { ...Object.fromEntries(Object.entries(ask.opts()).filter(([k]) => k === 'session')), ...Object.fromEntries(Object.entries(subOptions).filter(([, v]) => v !== undefined)) };
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('inbox.decision.clarity', { orgId });
      const data = await client.get(ep.path, { service: ep.service, ...(options.session ? { query: { session: options.session } } : {}) });
      if (options.json || program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      const rows = Array.isArray(data?.clarity) ? data.clarity : [];
      if (!rows.length) { console.log(options.session ? `No cards filed by ${options.session} yet.` : 'No cards filed by any session yet.'); return; }
      const w = Math.max(...rows.map((r) => String(r.session).length));
      for (const r of rows) console.log(`${String(r.session).padEnd(w)}  filed ${r.filed}  returned ${r.returned}  (${Math.round((r.returned_share || 0) * 100)}% returned)`);
    });

  // ASK-CANCEL: take back a card you filed with `quox ask`. Same server path and rule as `quox approvals withdraw`:
  // only the identity that asked may, the card becomes withdrawn (never answered, never denied) and leaves the queue.
  const tail = (id) => String(id).slice(-6);
  async function pickOpenAsk(orgId, given) {
    const want = String(given).trim().toUpperCase();
    const ep = resolveEndpoint('inbox.list', { orgId });
    const data = await client.get(ep.path, { service: ep.service, query: { status: 'open', kind: 'approval', limit: 200 } });
    const items = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
    const hits = items.filter((it) => it && it.kind === 'question' && String(it.id).toUpperCase().endsWith(want));
    if (hits.length === 1) return hits[0].id;
    if (hits.length > 1) {
      throw new QuoxUserError(`"${given}" is ambiguous: it matches ${hits.length} open asks (${hits.map((h) => tail(h.id)).join(', ')}).`, {
        next: 'use more of the id, or the full id `quox ask` printed.', exitCode: 2, code: 'ambiguous_id',
      });
    }
    throw new QuoxUserError(`No open ask matches "${given}" in this org.`, {
      next: '`quox ask status <full id>` shows where an ask stands; an answered or expired one cannot be cancelled.', exitCode: 5, code: 'not_found',
    });
  }

  ask
    .command('cancel')
    .description('Take back a question you asked: it is marked withdrawn (never answered, never denied) and leaves the queue. Only the identity that asked may cancel it')
    .argument('<id>', 'the id `quox ask` printed (or a unique tail of it)')
    .option('--note <why>', 'why, recorded with the withdrawal')
    .addHelpText('after', '\nExamples:\n  quox ask cancel 01KXYZ... --note "sorted it myself"\n  quox ask cancel D05HQY\n')
    .action(async (given, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      let id = String(given).trim();
      if (!id) throw new QuoxUserError('give the id `quox ask` printed', { exitCode: 2, code: 'missing_id' });
      if (id.length < 20) id = await pickOpenAsk(orgId, id);
      const ep = resolveEndpoint('inbox.withdraw', { orgId, itemId: id });
      let data;
      try {
        data = await client.post(ep.path, { service: ep.service, body: { ...(options.note ? { reason: options.note } : {}) } });
      } catch (e) {
        if (e && (e.status === 403 || e.status === 404 || e.status === 400 || e.status === 409) && !(e instanceof QuoxUserError)) {
          const b = e.body || {};
          let msg = b.message || b.error || e.message;
          if (e.status === 403 && b.error === 'not_the_requester') msg = 'Only the identity that asked can cancel this ask. It is still open; the human who answers asks can decline it instead.';
          if (e.status === 409) msg = `This ask was decided while you were cancelling it (now ${b.status || 'closed'}); the answer stands.`;
          throw new QuoxUserError(String(msg), { exitCode: e.status === 403 ? 4 : 5, code: b.code || b.error || 'cancel_refused', status: e.status, body: b });
        }
        throw e;
      }
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      announce('approvals', `ask cancel ${tail(id)}`, { result: 'withdrawn, not answered' });
      console.log(`Cancelled ask ${tail(id)}. It is marked withdrawn by you (not an answer) and can no longer be answered.`);
    });
}
