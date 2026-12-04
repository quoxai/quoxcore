/**
 * QUOXIDENTITY AS-10(e): the deciding window's half of an OWNER-decided run request (one sent to a slot no person
 * holds). Rules, all deliberate:
 *   - nothing runs before a 2xx claim (POST /api/v1/run-requests/:id/decide); a refused claim throws and nothing ran
 *   - the window runs ONLY the command carried by that 200, never a cached card copy
 *   - before running it recomputes sha256(command) locally and refuses on any mismatch with the claim's command_hash,
 *     or with the hash on the card the owner was shown
 *   - the command runs HERE, in the deciding window, and the result (with this window's session, pid and host) goes
 *     back to the requester's slot through the existing result route
 */
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { RUN_BAD_RE } from './hiddenChars.js'; // FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: the one shared class

// Same one-line rule as the collector (devSlotMessagesStore validateRunCommand) and slotRun.js runCmdProblem.
const HASH_RE = /^[0-9a-f]{64}$/;

/** sha256 hex of the exact command text, as the server computes it at open. */
export function commandHashOf(cmd) {
  return createHash('sha256').update(String(cmd), 'utf8').digest('hex');
}

/** The window as it reports itself to the server: session name (if valid), pid, hostname (if valid). */
export function windowInfo({ env = process.env, pid = process.pid, host = hostname() } = {}) {
  const s = env.QUOX_SESSION || env.QUOX_STREAM || null;
  return {
    session: s && /^[A-Za-z0-9._:@-]{1,64}$/.test(s) ? s : null,
    pid,
    host: typeof host === 'string' && /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(host) ? host : null,
  };
}

/**
 * Check a 2xx claim before anything runs. -> { ok: true, command, hash } | { ok: false, problem }.
 * expectedHash: the command_hash on the card the owner was shown (optional, but the CLI always passes it).
 */
export function verifyClaim(resp, { expectedHash = null } = {}) {
  if (!resp || typeof resp.command !== 'string' || !resp.command) return { ok: false, problem: 'the approval did not carry the command, so nothing ran' };
  if (typeof resp.command_hash !== 'string' || !HASH_RE.test(resp.command_hash)) return { ok: false, problem: 'the approval did not carry a command hash, so nothing ran' };
  const local = commandHashOf(resp.command);
  if (local !== resp.command_hash) return { ok: false, problem: 'the command does not match its hash, so nothing ran' };
  if (expectedHash && expectedHash !== local) return { ok: false, problem: 'the command is not the one you were shown, so nothing ran' };
  if (RUN_BAD_RE.test(resp.command) || resp.command.length > 2000) return { ok: false, problem: 'the command is not one plain line, so nothing ran' };
  return { ok: true, command: resp.command, hash: local };
}

/**
 * The y path. claim(): the guarded POST (step-up handled by the caller); it throws on any non-2xx, and then nothing
 * runs. run(command): runs it here -> { code, signal, ms, output?, truncated? } | { error, ms }. report(body): posts
 * the result. -> { ran: true, result, claim } | { ran: false, problem, claim }.
 */
export async function claimAndRun({ claim, run, report, expectedHash = null, window = null }) {
  const resp = await claim();
  const v = verifyClaim(resp, { expectedHash });
  if (!v.ok) {
    let reportError = null;
    try { await report({ error: v.problem, ...(window ? { window } : {}) }); } catch (e) { reportError = e; }
    return { ran: false, problem: v.problem, claim: resp, ...(reportError ? { reportError } : {}) };
  }
  const r = await run(v.command);
  const body = {
    exit_code: Number.isInteger(r?.code) ? r.code : null, signal: r?.signal || null, duration_ms: r?.ms ?? null,
    ...(r?.error ? { error: String(r.error) } : {}),
    ...(typeof r?.output === 'string' ? { output: r.output, output_truncated: Boolean(r.truncated) } : {}),
    ...(window ? { window } : {}),
  };
  let reportError = null;
  try { await report(body); } catch (e) { reportError = e; }
  return { ran: true, result: r, claim: resp, ...(reportError ? { reportError } : {}) };
}
