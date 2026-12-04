/**
 * DS-010 / quox#1335: the CLI half of the human step-up PIN.
 *
 * The SERVER decides what needs a person and answers 403 step_up_required. This helper only reacts:
 * on a terminal it asks for the PIN with hidden input, trades it for a short-lived step-up token
 * (POST /api/auth/me/step-up, the same endpoint the Quox terminal uses) and retries the call ONCE with
 * the token. Rules, all deliberate:
 *   - the PIN is read from a hidden prompt only. NEVER from argv, an env var or a file: an agent that can
 *     set an env var or a flag could supply it, and then the PIN proves nothing about a person
 *   - the PIN is never logged, echoed or put in an error message; the token is never stored
 *   - no terminal: refuse with a plain message saying a person must run it interactively
 */
import { QuoxUserError } from './errors.js';
import { resolveEndpoint } from '../api/endpoints.js';

export const PIN_RE = /^\d{6}$/;
export const MAX_PIN_TRIES = 3;
export const STEP_UP_HEADER = 'x-step-up-token';
const NO_PIN_NEXT = 'set one in the dashboard: Settings > Account > Approval PIN, then run this again in a terminal.';

export function isStepUpRequired(err) {
  return Boolean(err && err.status === 403 && err.body && err.body.error === 'step_up_required');
}

/** Real IO: hidden prompt via inquirer; a terminal means a TTY on both stdin and stdout. */
export function defaultPinIO() {
  return {
    isTTY: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    promptPin: async (message) => {
      const { default: inquirer } = await import('inquirer');
      const a = await inquirer.prompt([{ type: 'password', name: 'pin', message, mask: '*' }]);
      return a.pin;
    },
  };
}

function nonTtyError(what) {
  return new QuoxUserError(`${what} needs your step-up PIN, and there is no terminal to ask for it on.`, {
    next: 'run this command yourself in an interactive terminal; it will ask for the PIN with hidden input. The PIN cannot be passed as a flag or an environment variable.',
    exitCode: 4, code: 'step_up_required',
  });
}

/**
 * Run `run(extraHeaders)`; if the server says step-up is required, get a token from the person and run it once more.
 * @param {(headers:object)=>Promise<any>} run   performs the guarded request, merging `headers` into it
 * @param {{client:any, orgId?:string|null, scope?:string, io?:object, what?:string, subject?:string|null}} opts
 *   subject: VULCAN, an item binding ('<kind>:<id>', e.g. 'skill_review:<qid>') signed into the token, for
 *   servers that only accept a token minted for that one item.
 */
export async function withStepUp(run, { client, orgId = null, scope = 'approve', io = defaultPinIO(), what = 'This approval', subject = null } = {}) {
  try {
    return await run({});
  } catch (err) {
    if (!isStepUpRequired(err)) throw err;
    if (err.body?.reason === 'non_human') {
      throw new QuoxUserError(`${what} needs a person. This login is an agent or service identity, which can never approve it.`, {
        next: 'a person must approve it from their own login (the dashboard, or `quox` in their terminal).', exitCode: 4, code: 'step_up_human_only',
      });
    }
    if (err.body?.pin_set === false) {
      throw new QuoxUserError(`${what} needs your step-up PIN, and you have not set one yet.`, { next: NO_PIN_NEXT, exitCode: 4, code: 'no_pin_set' });
    }
    if (!io.isTTY()) throw nonTtyError(what);
    const token = await collectToken({ client, orgId, scope, io, what, subject });
    return run({ [STEP_UP_HEADER]: token });
  }
}

async function collectToken({ client, orgId, scope, io, what, subject = null }) {
  const ep = resolveEndpoint('stepup.verify');
  for (let attempt = 1; attempt <= MAX_PIN_TRIES; attempt += 1) {
    let pin = await io.promptPin(`${what} needs your step-up PIN (6 digits, hidden):`);
    if (!PIN_RE.test(String(pin ?? ''))) {
      pin = null;
      if (attempt < MAX_PIN_TRIES) continue;
      throw new QuoxUserError('A step-up PIN is exactly 6 digits. Nothing was approved.', { exitCode: 4, code: 'bad_pin_format' });
    }
    try {
      const body = { pin, scopes: [scope] };
      if (orgId) body.org_id = orgId;
      if (subject) body.subject = subject;
      const r = await client.post(ep.path, { service: ep.service, body });
      pin = null;
      if (r && r.step_up_token) return r.step_up_token;
      throw new QuoxUserError('The server did not issue a step-up token. Nothing was approved.', { exitCode: 4, code: 'step_up_failed' });
    } catch (e) {
      pin = null;
      if (e instanceof QuoxUserError) throw e;
      const code = e?.body?.error || e?.code;
      if (e?.status === 409 || code === 'no_pin_set') throw new QuoxUserError('You have not set a step-up PIN yet.', { next: NO_PIN_NEXT, exitCode: 4, code: 'no_pin_set' });
      if (e?.status === 423 || code === 'pin_locked') throw new QuoxUserError('PIN entry is locked after too many wrong tries.', { next: 'wait for the lock to pass, or approve from the dashboard.', exitCode: 4, code: 'pin_locked' });
      if (e?.status === 403 && code === 'step_up_human_only') throw new QuoxUserError(`${what} needs a person; this login is an agent identity.`, { next: 'approve from a human login.', exitCode: 4, code: 'step_up_human_only' });
      if (e?.status === 401 || code === 'wrong_pin') {
        if (attempt >= MAX_PIN_TRIES) throw new QuoxUserError('Wrong PIN. Nothing was approved.', { exitCode: 4, code: 'wrong_pin' });
        continue;
      }
      throw e;
    }
  }
  throw new QuoxUserError('Wrong PIN. Nothing was approved.', { exitCode: 4, code: 'wrong_pin' });
}
