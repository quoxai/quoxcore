/**
 * QUOXIDENTITY AS-6 (evidence gate point 4): the human acts on agent sessions (`quox sessions attach`, a resume of an
 * Off conversation, `quox sessions kill|stop`, and the Quoxon `/sessions attach|kill` equivalents) each emit ONE
 * witnessed AEE envelope through the existing CLI path (core/aee.js emitCliEvent -> POST /aee/store, which the
 * collector WARD-witnesses and stamps with the caller from the token when AEE auth is enforced).
 *
 * What is said: the session name, its kind, this host, whether it was a resume, what the name resolved to, and for a
 * resume the conversation id (a UUID, nothing else). Never screen content, prompts, transcript text, paths or env.
 * Peek is a read and is never witnessed. Best effort: a witness that fails or is slow never blocks the act; it is
 * bounded (WITNESS_TIMEOUT_MS) and awaited before an attach hands the terminal over.
 */
import { emitCliEvent } from './aee.js';

export const SESSION_INTENTS = Object.freeze({
  attach: 'quox.session.attach',
  resume: 'quox.session.resume',
  stop: 'quox.session.stop',
});

export const WITNESS_TIMEOUT_MS = 3000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const TARGETS = new Set(['session', 'agent', 'slot']);

/** claude | codex | other, from the program a session runs (governedSession.programOf). */
export function sessionKind(program) {
  return program === 'claude' || program === 'codex' ? program : 'other';
}

/** What the typed name resolved to: session | agent | slot (a saved conversation found by its own name is a session). */
export function targetKindOf(r) {
  if (!r) return 'session';
  if (r.kind === 'session') return TARGETS.has(r.via) ? r.via : 'session';
  if (r.kind === 'agent') return 'agent';
  return TARGETS.has(r.kind) ? r.kind : 'session';
}

/**
 * -> { intent, command, payload } or null (unknown act, or a name that is not a session name).
 * act: 'attach' | 'resume' | 'stop'. Only the fields listed here can ever leave: anything else passed in is dropped.
 */
export function buildSessionWitness({ act, name, program, host, targetKind, conversationId, detached } = {}) {
  const intent = SESSION_INTENTS[act];
  if (!intent || !NAME.test(String(name || ''))) return null;
  const resume = act === 'resume';
  const payload = {
    session: String(name),
    kind: sessionKind(program),
    host: typeof host === 'string' && host ? host.slice(0, 253) : null,
    resume,
    target_kind: TARGETS.has(targetKind) ? targetKind : 'session',
  };
  if (act !== 'stop') payload.detached = !!detached;
  if (resume && UUID.test(String(conversationId || ''))) payload.conversation_id = String(conversationId).toLowerCase();
  return { intent, command: act === 'stop' ? 'sessions stop' : 'sessions attach', payload };
}

/**
 * Send one built witness, bounded. Never throws, never takes longer than timeoutMs. -> true when the store answered.
 */
export async function witnessSessionAct(client, built, { timeoutMs = WITNESS_TIMEOUT_MS, emit = emitCliEvent } = {}) {
  if (!client || !built) return false;
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); if (timer.unref) timer.unref(); });
  try {
    const sent = Promise.resolve()
      .then(() => emit(client, { command: built.command, intent: built.intent, payload: built.payload }))
      .then(() => true, () => false);
    return await Promise.race([sent, late]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** The witness the CLI and Quoxon hand to the session verbs: (info) -> Promise<boolean>, never rejects. */
export function makeSessionWitness(client, opts) {
  return async (info) => {
    try { return await witnessSessionAct(client, buildSessionWitness(info), opts); } catch { return false; }
  };
}
