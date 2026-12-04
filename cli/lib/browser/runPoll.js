/**
 * BROWSERQ P1 S4: the pure poll loop behind `quox browser run wait` (PHASE1_DESIGN.md sections 3 and 7 S4).
 *
 * No I/O of its own: the fetcher, the clock and the sleep are injected, so tests are deterministic and the loop
 * cannot hide a real timer. It follows the house loop triad (CLAUDE.md "Loop & Restart Hygiene"):
 *   - failure accounting: a fetch error is counted (fetchErrors, consecutiveErrors), never folded into "still
 *     running" (running counts only polls that answered with a non-terminal state);
 *   - backoff: every wait grows by `factor`, capped at `maxIntervalMs`, and never sleeps past the deadline;
 *   - retirement: `maxConsecutiveErrors` errors in a row ends the loop (`gave_up`), and a non-retryable error ends
 *     it at once (`fatal`). The deadline ends it with `timeout`; the run itself is never touched (no cancel here).
 *
 * fetchRun() resolves { ok: true, value } or { ok: false, retryable: boolean, error }. A fetcher that throws is a
 * counted, retryable error.
 */

export const POLL_DEFAULTS = Object.freeze({ intervalMs: 5000, maxIntervalMs: 30000, factor: 1.5, maxConsecutiveErrors: 5 });

export const WAIT_TIMEOUT_DEFAULT_S = 600;
export const WAIT_TIMEOUT_MAX_S = 900;

const realSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * --timeout <s> -> { seconds, clampedFrom }. Missing = the 600 s default; above 900 clamps to 900 (clampedFrom
 * names the asked value so the caller can warn). Zero, negative or non-numeric throws a plain Error naming --timeout.
 */
export function clampWaitTimeout(raw) {
  if (raw === undefined || raw === null) return { seconds: WAIT_TIMEOUT_DEFAULT_S, clampedFrom: null };
  const s = String(raw).trim();
  const n = s === '' ? NaN : Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--timeout must be a positive number of seconds (got "${raw}")`);
  if (n > WAIT_TIMEOUT_MAX_S) return { seconds: WAIT_TIMEOUT_MAX_S, clampedFrom: n };
  return { seconds: n, clampedFrom: null };
}

export async function pollRun({
  fetchRun,
  isTerminal,
  now = Date.now,
  sleep = realSleep,
  timeoutMs,
  intervalMs = POLL_DEFAULTS.intervalMs,
  maxIntervalMs = POLL_DEFAULTS.maxIntervalMs,
  factor = POLL_DEFAULTS.factor,
  maxConsecutiveErrors = POLL_DEFAULTS.maxConsecutiveErrors,
} = {}) {
  const start = now();
  const deadline = start + Math.max(0, Number(timeoutMs) || 0);
  const cap = Math.max(maxIntervalMs, intervalMs);
  const grow = Number.isFinite(factor) && factor >= 1 ? factor : 1;
  const maxErr = Math.max(1, Math.floor(maxConsecutiveErrors));
  let delay = intervalMs;
  let polls = 0;
  let running = 0;
  let fetchErrors = 0;
  let consecutiveErrors = 0;
  let value = null;
  let error = null;

  const done = (kind) => ({ kind, value, error, polls, running, fetchErrors, consecutiveErrors, elapsedMs: now() - start });

  for (;;) {
    polls += 1;
    let r;
    try { r = await fetchRun(); } catch (err) { r = { ok: false, retryable: true, error: err }; }
    if (r && r.ok) {
      consecutiveErrors = 0;
      error = null;
      value = r.value;
      if (isTerminal(value)) return done('terminal');
      running += 1;
    } else {
      fetchErrors += 1;
      consecutiveErrors += 1;
      error = (r && r.error) || new Error('poll failed');
      if (!(r && r.retryable)) return done('fatal');
      if (consecutiveErrors >= maxErr) return done('gave_up');
    }
    const t = now();
    if (t >= deadline) return done('timeout');
    await sleep(Math.min(delay, deadline - t));
    delay = Math.min(Math.ceil(delay * grow), cap);
  }
}
