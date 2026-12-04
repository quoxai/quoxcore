/**
 * QLOOP-LIVE: the client for a running loop. Reads GET /api/v1/loops/:id (snapshot) and
 * GET /api/v1/loops/:id/events (SSE; ?since=<event_seq> resumes; a heartbeat comment every 15 s; ends after loop.finished).
 * Contract: ~/quoxon-work/qloop-live-design.md section 1. Every event carries a monotonic event_seq.
 *
 * Reconnect is the part that must not lie. A drop is counted, backed off (500 ms doubling to 10 s, reset by any event) and
 * reported to the card as 'reconnecting'; after MAX_FAILS drops in a row with no event between, or at once on 401/403/404,
 * the watcher stops and says 'lost' with the reason. It never reports a lost stream as a finished loop.
 */
export const BACKOFF_START_MS = 500;
export const BACKOFF_CAP_MS = 10000;
export const MAX_FAILS = 8;
export const QUIET_START_MS = 2000, QUIET_CAP_MS = 60000, QUIET_AFTER = 10, QUIET_RETIRE_AFTER = 20; // (retire: the snapshot still says running after this many empty closes in a row -> stop watching) // empty-close reconnects while the snapshot says running
const FATAL = new Set([401, 403, 404]);
const TERMINAL_STATES = new Set(['completed', 'completed_with_errors', 'failed', 'interrupted', 'halted', 'cancelled', 'aborted', 'stopped']);
const isTerminal = (snap) => Boolean(snap && (snap.finished === true || TERMINAL_STATES.has(snap.state)));

const sleepFor = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms); t.unref?.();
  function done() { signal?.removeEventListener?.('abort', done); clearTimeout(t); resolve(); }
  signal?.addEventListener?.('abort', done, { once: true });
});

/**
 * Follow one loop until loop.finished, abort, or a fatal failure.
 *
 * api: { loopSnapshot(id) -> object, loopEvents(id, { since }, signal) -> async iterable of events }
 * handlers: { onSnapshot(snap), onEvent(ev), onConn({ conn: 'live'|'reconnecting'|'lost', attempt, note }) }
 * -> { finished: boolean, lost: boolean, lastSeq, reason? }
 */
export async function watchLoop({ api, id, signal, since = 0, onSnapshot = () => {}, onEvent = () => {}, onConn = () => {}, sleep = sleepFor, backoffStart = BACKOFF_START_MS, backoffCap = BACKOFF_CAP_MS, maxFails = MAX_FAILS, quietStart = QUIET_START_MS, quietCap = QUIET_CAP_MS, quietAfter = QUIET_AFTER, quietRetireAfter = QUIET_RETIRE_AFTER, now = Date.now }) {
  let quietRuns = 0, quietSince = 0, quietSaid = false;
  let lastSeq = Number(since) || 0, fails = 0, delay = backoffStart, finished = false;
  try { onSnapshot(await api.loopSnapshot(id)); }
  catch (e) { // the snapshot is a head start, not a gate: the replayed events carry the same facts. A fatal status still stops.
    if (FATAL.has(e?.status)) { onConn({ conn: 'lost', attempt: 0, note: describe(e) }); return { finished: false, lost: true, lastSeq, status: e?.status, reason: describe(e) }; }
  }
  while (!signal?.aborted && !finished) {
    let sawEvent = false;
    try {
      for await (const ev of api.loopEvents(id, { since: lastSeq || undefined }, signal)) {
        if (signal?.aborted) break;
        if (!ev || typeof ev.type !== 'string') continue;
        const seq = Number(ev.event_seq);
        if (Number.isFinite(seq) && seq <= lastSeq) continue; // the boundary event of a resume
        if (Number.isFinite(seq)) lastSeq = seq;
        if (!sawEvent) { sawEvent = true; fails = 0; quietRuns = 0; quietSaid = false; delay = backoffStart; onConn({ conn: 'live', attempt: 0, note: null }); }
        onEvent(ev);
        if (ev.type === 'loop.finished') { finished = true; break; }
      }
      if (!finished && !signal?.aborted && !sawEvent) {
        // A clean close with no events is not a failure: a loop's silent final turn, or a loop that already finished, ends this way.
        // Ask the snapshot. Terminal: finish quietly with the final state. Still running: reconnect with ?since, failures reset.
        // Only a snapshot read that itself fails counts (a real error).
        let snap = null;
        try { snap = await api.loopSnapshot(id); }
        catch (e) {
          if (FATAL.has(e?.status)) { onConn({ conn: 'lost', attempt: fails, note: describe(e) }); return { finished: false, lost: true, lastSeq, status: e?.status, reason: describe(e) }; }
          fails += 1;
          if (fails >= maxFails) { onConn({ conn: 'lost', attempt: fails, note: describe(e) }); return { finished: false, lost: true, lastSeq, status: e?.status, reason: describe(e) }; }
          onConn({ conn: 'reconnecting', attempt: fails, note: describe(e) });
          await sleep(delay, signal); delay = Math.min(delay * 2, backoffCap);
          continue;
        }
        if (isTerminal(snap)) { onSnapshot(snap); return { finished: true, lost: false, lastSeq, final: snap }; }
        fails = 0; // still running: quiet, not a failure, but counted: capped backoff, and one honest line after quietAfter
        if (quietRuns === 0) quietSince = now();
        quietRuns += 1;
        if (quietRuns >= quietRetireAfter) { // retirement: the snapshot (just re-read) still says running but nothing streams. Stop, say so plainly, never spin.
          const reason = `the loop says running but its stream is silent; /loop ${id} to check, or it may have ended`;
          onConn({ conn: 'silent', attempt: quietRuns, note: reason });
          return { finished: false, lost: false, silent: true, lastSeq, reason };
        }
        if (quietRuns >= quietAfter && !quietSaid) { quietSaid = true; onConn({ conn: 'quiet', attempt: quietRuns, note: fmtDur(now() - quietSince) }); }
        await sleep(Math.min(quietStart * 2 ** (quietRuns - 1), quietCap), signal);
        continue;
      }
      else if (!finished && sawEvent) fails = 0;
    } catch (e) {
      if (signal?.aborted) break;
      if (FATAL.has(e?.status)) { onConn({ conn: 'lost', attempt: fails, note: describe(e) }); return { finished: false, lost: true, lastSeq, status: e?.status, reason: describe(e) }; }
      fails += 1;
      if (fails >= maxFails) { onConn({ conn: 'lost', attempt: fails, note: describe(e) }); return { finished: false, lost: true, lastSeq, status: e?.status, reason: describe(e) }; }
      onConn({ conn: 'reconnecting', attempt: fails, note: describe(e) });
      await sleep(delay, signal); delay = Math.min(delay * 2, backoffCap);
      continue;
    }
    if (finished || signal?.aborted) break;
    if (fails >= maxFails) { onConn({ conn: 'lost', attempt: fails, note: 'the stream keeps closing' }); return { finished: false, lost: true, lastSeq, reason: 'the stream keeps closing' }; }
    onConn({ conn: 'reconnecting', attempt: Math.max(1, fails), note: null });
    await sleep(delay, signal); delay = Math.min(delay * 2, backoffCap);
  }
  return { finished, lost: false, lastSeq };
}

const fmtDur = (ms) => { const m = Math.round(ms / 60000); return m >= 1 ? `${m} min` : `${Math.round(ms / 1000)}s`; };
const describe = (e) => `${e?.status ? `HTTP ${e.status} ` : ''}${e?.message || 'failed'}`.trim();
