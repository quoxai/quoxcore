/**
 * QUOXON-FW3: a message typed while the server is restarting is kept, not dropped (pure helpers).
 * A send is only retried when the connection failed BEFORE any event arrived (so no turn started and
 * nothing can run twice); the caller enforces that.
 */
export const SERVER_RESTARTING = "Quox server is restarting. I'll send this when it is back. Esc cancels.";
export const MAX_WAIT_MS = 180000;

/** True for "could not reach the server at all" (refused / fetch failed), never for an HTTP answer. */
export function isServerDown(e) {
  if (!e || e.status) return false;
  const code = e.cause?.code || e.code || '';
  const msg = String(e.message || '');
  return /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET/.test(String(code)) || /Could not connect to|fetch failed|ECONNREFUSED/i.test(msg);
}

/**
 * Owner 2026-11-07: a resend of the SAME turn_id that the server says it already holds (409 turn_id_reused, or
 * turn_in_use while it still runs; also the in-stream error the registry race sends). The first send reached the
 * server before the socket dropped, so the right move is to attach to that turn, never to show a bare failure.
 */
export function isTurnIdTaken(e) {
  if (!e) return false;
  const words = `${e.code || ''} ${e.body?.error || ''} ${typeof e.error === 'string' ? e.error : ''} ${e.message || ''}`;
  if (e.type === 'error') return /turn_id_reused|this turn_id already ran|this turn_id is already running/i.test(words);
  return Number(e.status) === 409 && /turn_id_reused|turn_in_use|turn_id already ran|already running/i.test(words);
}
/** The text shown when the held turn cannot be shown either: the message is restored, and the owner told it may have run. */
export const HELD_NOT_SHOWN = 'The server already received this message before the connection dropped, but could not show what happened to it. Your message is back in the composer; it may have run, so check /resume before sending it again.';

/** gh #1157: resume during a collector restart. Connection-class failures (refused, fetch failed, hang up, 502/503/504) are worth retrying; 401/404 are answers. */
export function isResumeRetryable(e) {
  if (!e) return false;
  if (e.status) return [502, 503, 504].includes(Number(e.status));
  return isServerDown(e) || /socket hang up|ECONNRESET|other side closed|terminated/i.test(String(e.message || ''));
}
/** 2, 4, 8, 15, 30 s, then 30 s steps: about 2 minutes in all before giving up. */
export const RESUME_RETRY_DELAYS = [2000, 4000, 8000, 15000, 30000, 30000, 30000];
export const RESUME_RECONNECTING = 'Quox server restarting, reconnecting to your conversation…';

/** 1s, 2s, 4s, 8s, then 10s (capped). */
export const backoffMs = (i) => Math.min(10000, 1000 * 2 ** i);

const sleepFor = (ms, signal) => new Promise((r) => {
  if (signal?.aborted) return r();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener?.('abort', done); r(); }
  signal?.addEventListener?.('abort', done, { once: true });
});

/**
 * Poll health with backoff until it answers 2xx. -> 'up' | 'cancelled' | 'timeout'.
 * delays: optional array (tests); else backoffMs. Total waiting is bounded by maxMs of scheduled sleep.
 */
export async function waitForServer({ health, signal, delays = null, maxMs = MAX_WAIT_MS }) {
  let waited = 0;
  for (let i = 0; ; i++) {
    if (signal?.aborted) return 'cancelled';
    const d = delays ? delays[Math.min(i, delays.length - 1)] : backoffMs(i);
    if (waited >= maxMs || (delays && i >= delays.length * 4)) return 'timeout';
    await sleepFor(d, signal);
    waited += d;
    if (signal?.aborted) return 'cancelled';
    let r = null;
    try { r = await health(3000); } catch { r = null; }
    if (r?.ok) return 'up';
  }
}

/**
 * QUOXON-FW4: a stream that died mid-turn ("terminated" is undici's wording) gets a cause and a way
 * forward instead of a bare word. Returns null when the error is not a transport/timeout failure.
 */
export function explainTermination(e) {
  if (!e || e.status) return null;
  const msg = String(e.message || '');
  const code = String(e.cause?.code || e.code || '');
  if (e.name === 'TimeoutError' || /timed? ?out|ETIMEDOUT|UND_ERR_(HEADERS|BODY)_TIMEOUT/i.test(`${msg} ${code}`)) return `The turn timed out before the server finished.`;
  if (/^terminated$/i.test(msg.trim()) || /ECONNRESET|UND_ERR_SOCKET|other side closed|premature close|aborted/i.test(`${msg} ${code}`)) {
    return `The connection to the server was cut mid-turn (likely a server restart, proxy timeout or provider error).`;
  }
  return null;
}

/** The second line after a cut turn: the message is kept, and what to do next. */
export const RETRY_HINT = 'Your message is kept: press Up to recall it, then Enter to resend. Anything it started may or may not have finished; check before repeating it.';
