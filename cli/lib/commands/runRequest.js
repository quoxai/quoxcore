/**
 * `quox run-request`: QUOXON RUN-REQUEST (owner 2026-11-10, "a way for sessions to send command run requests (y/n)
 * so i can stop copy pasting"). A thin alias over SLOT-RUN, never a second path:
 *   send   = `quox slot say <slot> --room --session <s> --run '<cmd>' "<why>"` (the same say route, the same rules)
 *   list   = the org's run-request records (--mine: the ones this identity sent; the server derives who that is)
 *   show   = one record: the command verbatim, status, who decided, what ran, exit code, redacted output
 *   cancel = withdraw one this identity sent, while it is still pending
 * The human answers in their quox TUI (y run / n decline / e edit). --wait blocks until they did, then exits
 * 0 (ran, exit 0), 1 (ran, non-zero or killed) or 2 (declined, expired or cancelled: not run).
 * QUOXIDENTITY AS-10(e): a request sent to a slot no person holds is decided by an org OWNER:
 *   pending = the ones waiting for an owner (owner, direct login only)
 *   decide  = y: claim it with a step-up PIN bound to run_request:<id>, then run the command from that claim HERE
 *             (hash checked first); n: decline it (no PIN)
 */
import { resolveEndpoint } from '../api/endpoints.js';
import { formatOutput, printSuccess, printInfo } from '../core/output.js';
import { QuoxUserError } from '../core/errors.js';
import { announce } from '../core/announce.js';
import { resolveOrgId } from './helpers.js';
import { withStepUp } from '../core/stepUpPrompt.js';
import { claimAndRun, windowInfo } from '../quoxon/ownerRunClaim.js';
import { RUN_BAD_RE, inertChars } from '../quoxon/hiddenChars.js'; // FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: the one shared class

export const RUN_REQUEST_EXIT = Object.freeze({ OK: 0, FAILED: 1, NOT_RUN: 2 });
const RUN_MAX_LEN = 2000;
// Same rule as the collector (devSlotMessagesStore validateRunCommand) and `slot say --run`.
const DONE = new Set(['ran', 'declined', 'expired', 'cancelled']);
const WAIT_DEFAULT_SEC = 11 * 60; // the request lives 10 minutes; one more to hear how it ended
const POLL_MS = 3000;

function checkCmd(cmd) {
  const c = String(cmd ?? '');
  if (!c.trim()) throw new QuoxUserError('--cmd is empty.', { next: 'quox run-request send --cmd "<one command>" --why "<plain reason>"' });
  if (c.length > RUN_MAX_LEN) throw new QuoxUserError(`--cmd is too long (max ${RUN_MAX_LEN} characters).`);
  if (RUN_BAD_RE.test(c)) throw new QuoxUserError('--cmd must be one command on one line, without control, bidi or zero-width characters.', { next: 'Join the steps with && on one line.' });
  return c;
}

function outcomeLine(r) {
  const secs = r.duration_ms == null ? '' : ` · ${(r.duration_ms / 1000).toFixed(1)}s`;
  if (r.status === 'ran') return `${r.exit_code === 0 ? '✔' : '✖'} ran by ${r.decided_by || 'the human'}${r.edited ? ' (edited first)' : ''}: ${r.signal ? `killed by ${r.signal}` : r.exit_code == null ? 'could not start' : `exit ${r.exit_code}`}${secs}`;
  if (r.status === 'declined') return `✖ declined by ${r.decided_by || 'the human'}: not run`;
  if (r.status === 'expired') return '⌛ expired: nobody answered in 10 minutes, not run';
  if (r.status === 'cancelled') return '↷ cancelled by the sender: not run';
  if (r.status === 'approved') return `◐ approved by ${r.decided_by || 'the human'}, running now`;
  return '◐ waiting for a human to answer';
}
const exitFor = (r) => (r.status === 'ran' ? (r.exit_code === 0 && !r.signal ? RUN_REQUEST_EXIT.OK : RUN_REQUEST_EXIT.FAILED) : RUN_REQUEST_EXIT.NOT_RUN);

/** Runs an approved command here, in this terminal (stdio handed over, output captured where script(1) exists). */
async function defaultRunHere(cmd, { id }) {
  const { handOverRun, defaultRunCapture } = await import('../quoxon/slotRun.js');
  const capture = defaultRunCapture({ id });
  return handOverRun({ cmd, stdout: null, capture });
}

export function registerRunRequestCommands(program, { client, auth, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), stepUpIO = undefined, runHere = defaultRunHere, window = null }) {
  const fetchOne = async (id) => {
    const ep = resolveEndpoint('v1.runRequests.get', { id });
    const d = await client.get(ep.path, { service: ep.service, query: { org_id: resolveOrgId(auth, program) } });
    if (!d?.run_request) throw new QuoxUserError(`No run request ${id} in this org.`, { exitCode: 5, next: 'quox run-request list --mine' });
    return d.run_request;
  };

  function printRecord(r) {
    if (program.opts().output === 'json') { console.log(JSON.stringify(r, null, 2)); return; }
    console.log(`${r.id}  ${outcomeLine(r)}`);
    console.log(`  to      ${r.slot_name}    from ${r.requester_label || r.requester_identity}`);
    if (r.why) console.log(`  why     ${r.why}`);
    console.log(`  asked   $ ${inertChars(r.cmd)}`); // verbatim, never clipped
    if (r.edited && r.ran_cmd) console.log(`  ran     $ ${inertChars(r.ran_cmd)}`);
    if (r.output) console.log(`  output${r.output_truncated ? ' (tail)' : ''}:\n${r.output}`);
  }

  async function waitFor(id, timeoutSec) {
    const until = Date.now() + timeoutSec * 1000;
    let last = null; let lastBeat = 0;
    for (;;) {
      const r = await fetchOne(id);
      if (DONE.has(r.status)) return r;
      if (r.status !== last || Date.now() - lastBeat > 60000) { process.stderr.write(`${outcomeLine(r)} (${id})\n`); last = r.status; lastBeat = Date.now(); }
      if (Date.now() >= until) return r;
      await sleep(POLL_MS);
    }
  }
  function finish(r) {
    printRecord(r);
    process.exitCode = DONE.has(r.status) ? exitFor(r) : RUN_REQUEST_EXIT.NOT_RUN;
    if (!DONE.has(r.status)) process.stderr.write(`Stopped waiting; it is still open. quox run-request show ${r.id} --wait\n`);
  }

  const rr = program
    .command('run-request')
    .description('Ask the human to run ONE command in their own quox window (y in background / r here, interactive / n decline / e edit), and read back the exit code and output. Use instead of asking them to copy and paste');

  rr.command('send')
    .description('Send a run request to the human (same path as `quox slot say <slot> --room --run`)')
    .requiredOption('--cmd <command>', 'the exact command, one line (shown to the human verbatim, never run server-side)')
    .option('--why <text>', 'a plain reason the human can decide from')
    .option('--to <slot>', 'the slot the human listens on', 'hitl')
    .option('--session <name>', 'your session name (default: $QUOX_SESSION, then $QUOX_STREAM)')
    .option('--interactive', 'it needs their terminal (a password, an OTP, a prompt): their card recommends r (run here, interactive) instead of y (background)')
    .option('--needs-terminal', 'it prompts (a y/N, a password, an OTP): their card says it needs their terminal and they type run here to run it in their terminal, not in the background')
    .option('--wait', 'block until the human ran, declined, or it expired; exit 0 ran ok, 1 ran and failed, 2 not run')
    .option('--timeout <sec>', 'with --wait: stop waiting after this many seconds', String(WAIT_DEFAULT_SEC))
    .action(async (opts) => {
      auth.requireAuth();
      const cmd = checkCmd(opts.cmd);
      const why = String(opts.why ?? '').trim();
      if (!why) throw new QuoxUserError('--why is required: one plain sentence the human can decide from.', { next: `quox run-request send --cmd ${JSON.stringify(cmd)} --why "<why>"` });
      const session = opts.session || process.env.QUOX_SESSION || process.env.QUOX_STREAM;
      if (!session) throw new QuoxUserError('A run request needs your session name, so the human sees who asks.', { next: 'pass --session <name> or set QUOX_SESSION' });
      const ep = resolveEndpoint('v1.slots.say', { name: opts.to });
      const d = await client.post(ep.path, { service: ep.service, body: { text: why, run: cmd, ...(opts.interactive || opts.needsTerminal ? { run_interactive: true } : {}), ...(opts.needsTerminal ? { run_needs_terminal: true } : {}), room_session: session, org_id: resolveOrgId(auth, program) } });
      const id = d?.message?.id;
      announce('quoxslots', `run request to ${opts.to}`, { result: id || 'sent' });
      if (!id) return printSuccess(`Sent to ${opts.to}.`);
      if (!opts.wait) {
        printSuccess(`Run request ${id} sent to ${opts.to}.`);
        return printInfo(`Read the result with: quox run-request show ${id} --wait`);
      }
      return finish(await waitFor(id, Number(opts.timeout) || WAIT_DEFAULT_SEC));
    });

  rr.command('list')
    .description('List run requests in this org (--mine: the ones you sent)')
    .option('--mine', 'only the ones this identity sent')
    .option('--slot <name>', 'only the ones sent to this slot')
    .option('--status <s>', 'pending | approved | ran | declined | expired | cancelled')
    .option('--limit <n>', 'how many (max 200)', '50')
    .action(async (opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.runRequests.list');
      const query = { org_id: resolveOrgId(auth, program), limit: opts.limit, ...(opts.mine ? { mine: '1' } : {}), ...(opts.slot ? { slot: opts.slot } : {}), ...(opts.status ? { status: opts.status } : {}) };
      const d = await client.get(ep.path, { service: ep.service, query });
      const rows = (d?.run_requests || []).map((r) => ({ ID: r.id, STATUS: r.status, EXIT: r.exit_code ?? '', TO: r.slot_name, FROM: r.requester_label || r.requester_identity, COMMAND: inertChars(r.cmd), CREATED: r.created_at }));
      formatOutput(rows, { format: program.opts().output, columns: ['ID', 'STATUS', 'EXIT', 'TO', 'FROM', 'COMMAND', 'CREATED'], emptyMessage: 'No run requests.', raw: d?.run_requests || [] });
    });

  rr.command('show')
    .description('Show one run request: the command verbatim, who decided, what ran, exit code and output')
    .argument('<id>', 'run request id (the slot message id, slotmsg_...)')
    .option('--wait', 'block until it ran, was declined, or expired (exit 0 / 1 / 2)')
    .option('--timeout <sec>', 'with --wait: stop waiting after this many seconds', String(WAIT_DEFAULT_SEC))
    .action(async (id, opts) => {
      auth.requireAuth();
      if (opts.wait) return finish(await waitFor(id, Number(opts.timeout) || WAIT_DEFAULT_SEC));
      return printRecord(await fetchOne(id));
    });

  rr.command('pending')
    .description('Owner only: the run requests waiting for an org owner to decide (sent to a slot nobody holds)')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.runRequests.pending');
      const d = await client.get(ep.path, { service: ep.service, query: { org_id: resolveOrgId(auth, program) } });
      const raw = d?.run_requests || [];
      const rows = raw.map((r) => ({ ID: r.id, FROM: r.requester_label || r.requester_identity, COMMAND: inertChars(r.cmd), SHA256: String(r.command_hash || '').slice(0, 12), WHY: r.why || '', EXPIRES: r.expires_at }));
      formatOutput(rows, { format: program.opts().output, columns: ['ID', 'FROM', 'COMMAND', 'SHA256', 'WHY', 'EXPIRES'], emptyMessage: 'No run requests are waiting for an owner.', raw });
    });

  rr.command('decide')
    .description('Owner only: decide a run request sent to a slot nobody holds. y runs it HERE, in this terminal, after your step-up PIN; n declines it')
    .argument('<id>', 'run request id (from quox run-request pending)')
    .argument('<decision>', 'y (run it here, needs your PIN) or n (decline)')
    .action(async (id, decision) => {
      auth.requireAuth();
      const dec = String(decision || '').trim().toLowerCase();
      if (dec !== 'y' && dec !== 'n') throw new QuoxUserError('The decision must be y or n.', { next: `quox run-request decide ${id} y` });
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('v1.runRequests.decide', { id });
      const win = window || windowInfo();
      if (dec === 'n') {
        await client.post(ep.path, { service: ep.service, body: { decision: 'n', window: win, org_id: orgId } });
        printSuccess(`Run request ${id} declined: it will not run.`);
        process.exitCode = RUN_REQUEST_EXIT.NOT_RUN;
        return undefined;
      }
      // The card: what the owner is approving, read from the server before the PIN is asked for.
      const pep = resolveEndpoint('v1.runRequests.pending');
      const pend = await client.get(pep.path, { service: pep.service, query: { org_id: orgId } });
      const card = (pend?.run_requests || []).find((r) => r.id === id);
      if (!card) throw new QuoxUserError(`Run request ${id} is not waiting for an owner (decided, expired, yours, or decided by a slot holder).`, { exitCode: 5, next: 'quox run-request pending' });
      // FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: a command that could show one thing and run another is refused here, before the
      // card is printed and before the PIN is asked for: nothing is minted, claimed or run.
      if (typeof card.cmd !== 'string' || !card.cmd.trim() || card.cmd.length > RUN_MAX_LEN || RUN_BAD_RE.test(card.cmd)) {
        process.exitCode = RUN_REQUEST_EXIT.NOT_RUN;
        throw new QuoxUserError(`Not run: run request ${id} carries control, escape, bidi or invisible characters (or is not one plain line), so it was refused before any PIN and nothing ran.`, { exitCode: RUN_REQUEST_EXIT.NOT_RUN, next: `quox run-request decide ${id} n` });
      }
      process.stderr.write(`${card.requester_label || card.requester_identity} asks an owner to run this here${card.why ? `: ${card.why}` : ''}
  $ ${card.cmd}
  sha256 ${card.command_hash}
`);
      const rep = resolveEndpoint('v1.slots.run.result', { name: card.slot_name, id });
      const out = await claimAndRun({
        claim: () => withStepUp(
          (headers) => client.post(ep.path, { service: ep.service, headers, body: { decision: 'y', window: win, org_id: orgId } }),
          { client, orgId, io: stepUpIO, what: 'Running this request', subject: `run_request:${id}` },
        ),
        run: (cmd) => runHere(cmd, { id }),
        report: (body) => client.post(rep.path, { service: rep.service, body: { ...body, org_id: orgId } }),
        expectedHash: card.command_hash,
        window: win,
      });
      if (out.reportError) process.stderr.write(`The result could not be sent back: ${out.reportError.message || out.reportError}\n`);
      if (!out.ran) {
        process.exitCode = RUN_REQUEST_EXIT.NOT_RUN;
        throw new QuoxUserError(`Not run: ${out.problem}.`, { exitCode: RUN_REQUEST_EXIT.NOT_RUN, next: `quox run-request show ${id}` });
      }
      const r = out.result || {};
      const how = r.error ? `could not start: ${r.error}` : r.signal ? `killed by ${r.signal}` : `exit ${r.code}`;
      printSuccess(`Ran run request ${id} here: ${how}. The result went back to the sender.`);
      process.exitCode = !r.error && r.code === 0 && !r.signal ? RUN_REQUEST_EXIT.OK : RUN_REQUEST_EXIT.FAILED;
      return undefined;
    });

  rr.command('cancel')
    .description('Withdraw a run request you sent, while it is still pending')
    .argument('<id>', 'run request id')
    .action(async (id) => {
      auth.requireAuth();
      const r = await fetchOne(id);
      const ep = resolveEndpoint('v1.slots.run.cancel', { name: r.slot_name, id });
      const d = await client.post(ep.path, { service: ep.service, body: { org_id: resolveOrgId(auth, program) } });
      printSuccess(`Run request ${id} cancelled: it will not run.`);
      return d;
    });

  return rr;
}
