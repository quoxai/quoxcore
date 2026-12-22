/**
 * Slot hold keeper (SLOTS-PERFECT, quox#662/B).
 *
 * Why: the collector frees a held slot 15 minutes after its last heartbeat,
 * and the only thing heartbeating was a `quox slot wait` the session had to
 * remember to re-arm. A session that forgot lost its hold silently. The
 * keeper is a detached background loop, spawned by `slot checkout`, that
 * heartbeats on a timer and dies with the Claude session it serves.
 *
 * Loop hygiene (house rule): failures are counted distinctly from successes,
 * back off exponentially (30s doubling, cap 5 min) and the keeper retires
 * after a bounded run of consecutive failures (24; 3 for 401). Everything
 * environmental (clock, sleep, probe, signals, fs dir) is injected.
 */

import { decideWake, wakeText, draftLines, promptBoxState, isWakeLine, isWakePrefix, wakeQueued, turnRunning, aboveFooter, WAKE_SETTLE_MS } from './slotWake.js';
import {
  openSync, closeSync, writeSync, readFileSync, unlinkSync, appendFileSync,
  statSync, writeFileSync, mkdirSync, chmodSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { QuoxApiError, QuoxNetworkError } from './errors.js';

export const KEEP_INTERVAL_MS = 5 * 60 * 1000;
export const BACKOFF_BASE_MS = 30 * 1000;
export const BACKOFF_CAP_MS = 5 * 60 * 1000;
// 24 consecutive failures at the 5-min backoff cap rides out ~2h of
// collector/auth outage; each failure is one cheap HTTP call, so outlasting a
// long outage beats letting the hold lapse (the collector revives a stale
// slot for its own holder on the next successful heartbeat).
export const MAX_FAILS = 24;
// #893: consecutive re-leases allowed without a good heartbeat in between.
export const MAX_REACQUIRES = 3;
export const MAX_AUTH_FAILS = 3;
// SLOTS resilience (owner 2026-11-20: "these slots are fragile. Constantly fail > wake > resend"): how long
// a collector that has just come back from an outage may answer 401/403/404/409 before that is believed.
// Shared with `slot wait` and `slot say` (cli/lib/commands/slot.js).
export const BOOT_WINDOW_MS = 3 * 60 * 1000;
export const LOG_MAX_BYTES = 256 * 1024;
// QUOX-CLAUDE-3: the control queue is polled far more often than the 5-min
// heartbeat so `!compact` feels immediate. Poll failures back off (doubling,
// capped at CONTROL_BACKOFF_CAP_TICKS skipped ticks) and are counted
// distinctly from heartbeat failures; they never retire the keeper (the
// heartbeat owns hold-loss).
export const CONTROL_POLL_MS = 20 * 1000;
export const CONTROL_BACKOFF_CAP_TICKS = 15;
export const BUSY_WINDOW_MS = 60 * 1000;
export const NO_TMUX_RESULT = 'session not under tmux; start it with quox claude';
// FORCE-WAKE: only a wake the server accepted from a human (an org admin via the CLI, or an allowlisted
// Discord user) carries this provenance; anything else keeps the old refusal at a draft.
const HUMAN_VIA = new Set(['cli', 'discord']);
export const FORCE_STEP_MS = 400; // between a key and the capture that checks it landed
export const FORCE_SUBMIT_WAIT_STEPS = 15; // ~6s for the wake line to leave the box before the draft goes back
// WAKE-REAL (owner 2026-10-17 "wake just pipes text to the prompt but doesnt wake anyone"): Claude Code drops an
// Enter that reaches it in the same read as the typed line (a loaded session reads both bursts as one paste), so
// the line sits in the box unsent. Proven live: QUOXON's 00:36:41 wake stayed unsent 3.5 min. The keeper lets
// the line land before Enter, then re-presses Enter only while the box still holds exactly its own line.
export const WAKE_LAND_STEPS = 10; // ~4s for the typed line to show in the box
export const WAKE_ENTER_TRIES = 4; // Enters sent at most (each only while the box holds only the wake line)
export const WAKE_ENTER_WAIT_STEPS = 6; // ~2.4s for the box to clear after each Enter
// DEVSUITE-SLOTS (live 2026-12-22, vulcan + seer): an Enter sent while Claude Code is still finishing a compact
// (SessionStart hooks, redraw) is dropped, and one capture of a box redrawn empty looked like "submitted". The
// resume line counts as sent only once the box stays clear of it over a settle window; while it is seen again,
// Enter is pressed again (only on the keeper's exact line), a bounded number of times.
export const RESUME_VERIFY_STEPS = 6; // captures in the settle window
export const RESUME_VERIFY_STEP_MS = 1000; // apart: ~6s the box must stay clear of the resume line
export const RESUME_ENTER_RETRIES = 5; // extra Enters while the box still holds exactly the resume line
// DEVSUITE-SLOTS (live 2026-12-22, vulcan 11:03:39 to 11:03:41): retries ~1s apart spanned only ~3s of a compact
// finish that was still dropping Enter, and the third only just landed. Before each retry the keeper now waits a
// growing settle (2s, 4s, 8s, 16s, 16s), so the retries cover ~50s of real time in all, bounded under a minute.
export const RESUME_RETRY_BACKOFF_MS = 2000;
export const RESUME_RETRY_BACKOFF_CAP_MS = 16000;
// The same settle-window check for a wake line: after Enter, the box must stay clear of it over this window.
export const WAKE_VERIFY_STEPS = 5; // captures in the window
export const WAKE_VERIFY_STEP_MS = 600; // apart: ~3s the box must stay clear of the wake line
// COMPACT-RESUME (owner 2026-12-10): /compact goes in only at an idle prompt, and once compaction has finished
// the session is told to carry on, so it never sits dormant after a compact.
export const COMPACT_TIMEOUT_MS = 5 * 60 * 1000; // how long to wait for compaction to finish before giving up on the resume
export const COMPACT_POLL_MS = 5 * 1000; // between idle checks while compaction runs
export const COMPACT_RESUME_TEXT = 'Context was compacted. Re-read your handover / RESUME POINT and continue your current task; if nothing is in flight, listen on your slot.';
// SLOT-AUTOCOMPACT (owner 2026-12-14 "fix the compaction"): with the slot's owner policy on
// (`quox slot autocompact`), the keeper compacts its OWN pane once the session is past the token line, idle,
// has a quox-compact snapshot on disk, and was not auto-compacted in the last 30 minutes. The line comes from
// the server with the pending queue; 170k sits well above the ~105-118k a freshly compacted session carries.
export const AUTOCOMPACT_DEFAULT_AT = 170000;
export const AUTOCOMPACT_COOLDOWN_MS = 30 * 60 * 1000;
// quox#2264 (DEVSUITE-SLOTS-22 compact requests): a compact the owner approved on a y/n card (requested_via
// 'approval') is acked done only once the keeper saw the context tokens drop AND the resume turn start; checks
// are COMPACT_POLL_MS apart, this many times (~1 min) each.
export const COMPACT_VERIFY_TRIES = 12;
// DEVSUITE-SLOTS-22 (owner card 01MA89R8JDW2N0GQ2YC4299C03): the rule may also carry cooldown_ms, handover
// ('snapshot' | 'none'), resume (false = no resume message) and force_at (opt-in, off by default): past
// force_at, a pane busy mid-turn for this long is interrupted and compacted, never with an unsent draft.
export const AUTOCOMPACT_FORCE_BUSY_MS = 10 * 60 * 1000;
export const AUTOCOMPACT_FORCE_SETTLE_TRIES = 12; // COMPACT_POLL_MS apart: ~1 min for an interrupted turn to stop
// quox#2298: a session woken every few minutes was busy at every scheduled tick, so autocompact never found it idle.
// While a compact is pending the keeper reads the pane this often between ticks and compacts on the first idle edge.
// A wake that finds the pane idle with a compact pending waits only for that compact (bounded by the compact timeout).
export const AUTOCOMPACT_EDGE_POLL_MS = 5 * 1000;

const SESSION_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
/**
 * Context tokens of the Claude session running as `pid`, as quox-compact's statusline recorded them:
 * ~/.claude/sessions/<pid>.json names the session id, ~/.claude/quox-compact/state/<id>.json holds
 * `tokens` and `last_snapshot`. -> { sessionId, tokens, snapshot (path, only if the file exists), updatedAt
 * (state mtime ms) } or null. Never throws.
 */
function claudeDir() { return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'); }
export function readCompactState(pid, {
  sessionsDir = join(claudeDir(), 'sessions'),
  stateDir = join(claudeDir(), 'quox-compact', 'state'),
} = {}) {
  try {
    const sid = JSON.parse(readFileSync(join(sessionsDir, `${Number(pid)}.json`), 'utf-8')).sessionId;
    if (typeof sid !== 'string' || !SESSION_ID_RE.test(sid) || sid.startsWith('.')) return null;
    const path = join(stateDir, `${sid}.json`);
    const st = JSON.parse(readFileSync(path, 'utf-8'));
    const tokens = Number.isFinite(st?.tokens) ? st.tokens : null;
    let snapshot = null;
    if (typeof st?.last_snapshot === 'string' && st.last_snapshot) {
      try { if (statSync(st.last_snapshot).isFile()) snapshot = st.last_snapshot; } catch { /* gone */ }
    }
    return { sessionId: sid, tokens, snapshot, updatedAt: statSync(path).mtimeMs };
  } catch { return null; }
}

export function keeperDir() {
  return join(homedir(), '.quox', 'keepers');
}

/** Real process probe: liveness via kill -0, start ticks via /proc. */
export function makeProcessProbe(procStartTime) {
  return {
    alive(pid) {
      try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
    },
    starttime: procStartTime,
  };
}

/** Is `pid` the same process it was (alive, and start ticks unchanged)? */
export function sameProcess(probe, pid, starttime) {
  if (!pid || !probe.alive(pid)) return false;
  return starttime == null || String(probe.starttime(pid)) === String(starttime);
}

function isTransientFault(err) {
  return err instanceof QuoxNetworkError || err?.transient === true
    || (err instanceof QuoxApiError && (err.status >= 500 || err.status === 429));
}

function isHoldLost(err) {
  if (!(err instanceof QuoxApiError)) return false;
  // 409: held by someone else or freed. 404: the slot itself is gone.
  if (err.status === 409 || err.status === 404) return true;
  const said = [err.message, err.code, err.body?.error].filter(Boolean).join(' ');
  return err.status === 403 && /not (the current |slot )?holder/i.test(said);
}

const execFileP = promisify(execFileCb);
function defaultExecFile(file, args) {
  return execFileP(file, args, { timeout: 10000 });
}

export async function runKeeper(opts) {
  const {
    name, session, claude, heartbeat, release, forget, probe,
    // #893: optional. Re-lease after the hold LAPSED (expired, not taken over).
    // Must never take over; a refusal (409) means someone else holds it.
    reacquire = null,
    // SLOTS resilience: optional. Re-claim a slot hold (plain checkout, same session, never force or
    // take) that lapsed ACROSS a collector outage this keeper saw. Not used without an outage, so a
    // deliberate release is never undone. A 409 naming another holder means it was taken.
    reclaim = null,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    rand = Math.random,
    dir = keeperDir(),
    // Remote control (all optional; absent pollControl = heartbeat-only keeper).
    pollControl, ackControl, tmuxPane = null,
    execFile = defaultExecFile,
    // POKE-WAKE: the gap between the two pane samples a wake compares.
    settle = (ms) => new Promise((r) => setTimeout(r, ms)),
    // KEEPER-REEXEC: the installed build (null = unknown), how to start a successor on the new
    // build, and how to stop a keeper on an older one. All optional; absent = old behaviour.
    buildId = () => null,
    reexec = null,
    kill = (pid, sig) => process.kill(pid, sig),
    now = () => Date.now(),
    // COMPACT-RESUME: the most a compact waits for the prompt to come back before acking without a resume.
    compactTimeoutMs = COMPACT_TIMEOUT_MS,
    // SLOT-AUTOCOMPACT (all optional; absent policy = never autocompacts): the slot's current rule
    // ({ on, at } from the server, or null), the session's quox-compact state reader, and how to post one
    // slot line.
    autocompactPolicy = null,
    readCompactState: readCompact = readCompactState,
    announce = null,
    installSignals = (cleanup) => {
      const h = () => { cleanup(); process.exit(0); };
      process.once('SIGTERM', h);
      process.once('SIGINT', h);
    },
  } = opts;

  mkdirSync(dir, { recursive: true });
  const lockPath = join(dir, `${name}.pid`);
  const buildPath = join(dir, `${name}.build`);
  const startBuild = buildId();
  const logPath = join(dir, `${name}.log`);
  const log = (msg) => {
    try {
      let size = 0;
      try { size = statSync(logPath).size; } catch { /* no log yet */ }
      if (size > LOG_MAX_BYTES) writeFileSync(logPath, '');
      appendFileSync(logPath, `${new Date().toISOString()} [${name}] ${msg}\n`);
    } catch { /* logging must never kill the keeper */ }
  };

  // Single instance per slot: O_EXCL lockfile, taken over when its pid is dead.
  let locked = false;
  for (let attempt = 0; attempt < 2 && !locked; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      locked = true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let other = NaN;
      try { other = parseInt(readFileSync(lockPath, 'utf-8'), 10); } catch { /* raced away */ }
      if (Number.isFinite(other) && other !== process.pid && probe.alive(other)) {
        // KEEPER-REEXEC: a keeper on an older (or unrecorded) build is replaced, so checkout always
        // leaves the slot kept by the installed code. SIGTERM drops only its lock: the hold is kept.
        const otherBuild = (() => { try { return readFileSync(buildPath, 'utf-8').trim() || null; } catch { return null; } })();
        if (startBuild && otherBuild !== startBuild && attempt === 0) {
          log(`replacing keeper pid ${other} (build ${otherBuild || 'unrecorded'}) with build ${startBuild}`);
          try { kill(other, 'SIGTERM'); } catch { /* already gone */ }
          for (let w = 0; w < 20 && probe.alive(other); w += 1) await settle(250);
          if (probe.alive(other)) {
            log(`keeper pid ${other} did not exit; leaving it`);
            return { code: 0, reason: 'already-running' };
          }
        } else {
          log(`another keeper (pid ${other}) already running; exiting`);
          return { code: 0, reason: 'already-running' };
        }
      }
      try { unlinkSync(lockPath); } catch { /* raced away */ }
    }
  }
  if (!locked) {
    log('could not acquire keeper lock; exiting');
    return { code: 1, reason: 'lock-failed' };
  }

  const cleanup = () => {
    try {
      if (parseInt(readFileSync(lockPath, 'utf-8'), 10) === process.pid) unlinkSync(lockPath);
    } catch { /* already gone */ }
  };
  installSignals(cleanup);
  if (startBuild) { try { writeFileSync(buildPath, startBuild); } catch { /* informational */ } }
  // KEEPER-REEXEC: checked on every control poll. Lock is removed BEFORE the successor starts so it
  // can take it; the hold is never released (the successor heartbeats the same slot).
  let reexecFailedFor = null;
  const staleBuild = () => {
    if (!startBuild || typeof reexec !== 'function') return false;
    const nowBuild = buildId();
    if (!nowBuild || nowBuild === startBuild) return false;
    if (reexecFailedFor === nowBuild) return false;
    log(`installed build ${startBuild} -> ${nowBuild}: re-exec`);
    cleanup();
    try { reexec(); } catch (e) {
      // No successor: take the lock back and keep heartbeating on the old code rather than drop the hold.
      reexecFailedFor = nowBuild;
      try { writeFileSync(lockPath, String(process.pid)); } catch { /* best effort */ }
      log(`re-exec failed (${e.message}); staying on build ${startBuild}`);
      return false;
    }
    return true;
  };

  try {
    log(`keeper started session=${session} claude=${claude?.pid}:${claude?.starttime}`);
    let fails = 0;
    let reacquires = 0;
    let authFails = 0; // consecutive 401s outside a boot window (MAX_AUTH_FAILS)
    let outageAt = null; // first transient fault of the current failure run
    let refusingSince = null; // first refusal (401/403/404/409) answered after that outage
    let delay = KEEP_INTERVAL_MS * (1 + rand() * 0.2);

    // Control queue state: ids already executed (never re-run if an ack failed,
    // only re-acked), and distinct failure accounting with tick-skip backoff.
    const handled = new Map();
    const received = new Set();
    const startedAt = now();
    let lastHeartbeatAt = null;
    // Busy/idle: only a hash of the pane is kept (pane text can hold secrets
    // and the status result is posted to Discord). Armed by the first status
    // request, then refreshed on every control tick.
    let armed = false;
    let paneHash = null;
    let paneChangedAt = null;
    const samplePane = async () => {
      if (!tmuxPane) return false;
      try {
        const out = await execFile('tmux', ['capture-pane', '-p', '-t', tmuxPane]);
        const text = typeof out === 'string' ? out : String(out?.stdout ?? '');
        const h = createHash('sha256').update(text).digest('hex');
        if (paneHash !== null && h !== paneHash) paneChangedAt = now();
        paneHash = h;
        return true;
      } catch { return false; }
    };
    let ctlFails = 0;
    let ctlSkip = 0;
    const controlTick = async () => {
      if (ctlSkip > 0) { ctlSkip -= 1; return; }
      if (claude && !sameProcess(probe, claude.pid, claude.starttime)) return;
      try {
        if (armed) await samplePane();
        const rows = (await pollControl()) || [];
        for (const row of rows) {
          let outcome = handled.get(row.id);
          if (!outcome) {
            if (!received.has(row.id)) { received.add(row.id); log(`control ${row.command} ${row.id} received from ${row.requested_via || '?'}`); }
            outcome = await runControlCommand(row);
            // POKE-WAKE: a wake on a busy pane stays pending server-side and is retried next tick.
            if (outcome === null) continue;
            handled.set(row.id, outcome);
            received.delete(row.id);
            log(`control ${row.command} ${row.id} from ${row.requested_via || '?'}: ${outcome.status} (${outcome.result})`);
          }
          await ackControl(row.id, outcome.status, outcome.result);
          handled.delete(row.id);
        }
        if (ctlFails > 0) log(`control poll recovered after ${ctlFails} failure(s)`);
        ctlFails = 0;
      } catch (err) {
        ctlFails += 1;
        ctlSkip = Math.min(2 ** (ctlFails - 1) - 1, CONTROL_BACKOFF_CAP_TICKS);
        log(`control poll FAILED (${ctlFails} consecutive, skipping ${ctlSkip} tick(s)): ${err.status || ''} ${err.message}`);
      }
      // Its own try: an autocompact fault is logged and never counted as a control poll failure.
      try { await autoTick(); } catch (err) { log(`autocompact FAILED: ${err.message}`); }
    };
    const fmtDur = (sec) => {
      const s = Math.max(0, Math.floor(sec));
      const d = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60);
      return d ? `${d}d${String(h).padStart(2, '0')}h` : `${h}h${String(m).padStart(2, '0')}m`;
    };
    const statusResult = async () => {
      const parts = [`session=${session}`, `slot=${name}`];
      let claudeUp = null;
      if (claude) {
        const alive = sameProcess(probe, claude.pid, claude.starttime);
        if (alive) {
          try {
            const out = await execFile('ps', ['-o', 'etimes=', '-p', String(claude.pid)]);
            const n = parseInt(String(typeof out === 'string' ? out : out?.stdout).trim(), 10);
            if (Number.isFinite(n)) claudeUp = n;
          } catch { /* uptime unknown */ }
        }
        parts.push(`claude pid ${claude.pid} ${alive ? 'alive' : 'gone'}${alive && claudeUp != null ? ` up ${fmtDur(claudeUp)}` : ''}`);
      }
      if (!tmuxPane) {
        parts.push('not under tmux');
      } else {
        parts.push(`pane=${tmuxPane}`);
        const wasArmed = armed;
        armed = true;
        const ok = await samplePane();
        if (ok) {
          if (!wasArmed) parts.push('activity unknown (first check)');
          else parts.push(paneChangedAt !== null && now() - paneChangedAt <= BUSY_WINDOW_MS ? 'busy' : 'idle');
        }
      }
      parts.push(lastHeartbeatAt === null ? 'last heartbeat none yet' : `last heartbeat ${new Date(lastHeartbeatAt).toISOString()}`);
      parts.push(`keeper up ${fmtDur((now() - startedAt) / 1000)}`);
      return parts.join(', ').slice(0, 500);
    };
    // POKE-WAKE: wake an idle session so it reads its slot page now. Types ONE fixed line (wakeText),
    // literally (-l, no key-name parsing), only when the pane is still and the prompt box empty.
    const wakeSeen = new Map();
    const waitLogged = new Map();
    let lastWokeAt = null;
    const capture = async () => {
      try {
        // -e: escape-aware, so the faint empty-box placeholder is not mistaken for a draft (FORCE-WAKE).
        const out = await execFile('tmux', ['capture-pane', '-p', '-e', '-t', tmuxPane]);
        return typeof out === 'string' ? out : String(out?.stdout ?? '');
      } catch { return null; }
    };
    const runWake = async (row) => {
      if (!tmuxPane) return { status: 'failed', result: NO_TMUX_RESULT };
      if (await compactBeforeWake(row)) return null;
      // The 10m budget runs from the REQUEST (server created_at), not from this keeper's first sight of
      // it: a re-exec'd keeper continues the same budget, and an old request is not mistaken for a new one.
      if (!wakeSeen.has(row.id)) {
        const created = Date.parse(row.created_at || '');
        wakeSeen.set(row.id, Number.isFinite(created) && created <= now() ? created : now());
      }
      const before = await capture();
      await settle(WAKE_SETTLE_MS);
      const after = await capture();
      const force = HUMAN_VIA.has(row.requested_via);
      const d = decideWake({ slot: name, before, after, firstSeenAt: wakeSeen.get(row.id), nowMs: now(), lastWokeAt, force });
      if (d.action === 'wait') {
        if (waitLogged.get(row.id) !== d.reason) { waitLogged.set(row.id, d.reason); log(`wake ${row.id} waiting: ${d.reason} (retrying each poll for up to 10m)`); }
        return null;
      }
      wakeSeen.delete(row.id);
      waitLogged.delete(row.id);
      if (d.action === 'force') return forceWake(row, after);
      if (d.action !== 'type' && d.action !== 'submit') return { status: d.action === 'done' ? 'done' : 'failed', result: d.result };
      try {
        if (d.action === 'submit') log(`wake ${row.id}: an earlier wake line is still unsent in the box; submitting it`);
        const r = await submitWakeLine(row.id, { typed: d.action === 'submit' });
        if (!r.ok) return { status: 'failed', result: `not woken: ${r.why}; the page shows at its next prompt` };
        lastWokeAt = now();
        return { status: 'done', result: wokeResult(r) };
      } catch (err) {
        return { status: 'failed', result: `tmux send-keys failed: ${err.message}` };
      }
    };
    // WAKE-REAL: the two outcomes a waker is told apart: a turn started, or Claude Code queued the line mid-turn.
    const wokeResult = (r, extra = '') => (r.queued
      ? `queued in ${tmuxPane}${extra}: the session is mid-turn, so Claude Code holds the wake line (typed but not submitted yet) and sends it when the turn ends; it reads slot ${name} then`
      : `woke ${tmuxPane}${extra}: the wake line was submitted and a turn started; it is reading slot ${name} now`);
    // WAKE-REAL: type the fixed line (unless it is already in the box), let it land, Enter, and verify it left the
    // box. Enter is re-pressed only while the box holds exactly this slot's wake line, so nothing else is ever sent.
    // -> { ok: true, queued } | { ok: false, why }
    // The settle window after a box that looked clear: 'clear' (the wake line never seen again; any other text is a
    // person typing after a submitted line), 'own' (exactly the wake line is back) or 'other' (the line with more typed
    // after it: not submitted, and a human's now, never Enter-ed). -> { seen, screen (the last capture) }
    const wakeWindow = async () => {
      let screen = null;
      for (let k = 0; k < WAKE_VERIFY_STEPS; k += 1) {
        await settle(WAKE_VERIFY_STEP_MS);
        screen = await capture();
        const lines = draftLines(screen);
        if (isWakeLine(lines, name)) return { seen: 'own', screen };
        if (Array.isArray(lines) && lines.length && lines.join('').replace(/\s+/g, '').includes(wakeText(name).replace(/\s+/g, ''))) return { seen: 'other', screen };
      }
      return { seen: 'clear', screen };
    };
    const wakeOk = (id, screen) => {
      const queued = wakeQueued(screen);
      log(`wake ${id}: outcome ${queued ? 'typed but not submitted (held in Claude Code\'s queue until the turn ends)' : 'submitted'}`);
      return { ok: true, queued };
    };
    const wakeTyping = (id) => {
      log(`wake ${id}: the wake line is still in the box with more typed after it (someone is typing); no Enter sent`);
      log(`wake ${id}: outcome typed but not submitted`);
      return { ok: false, why: 'the wake line was typed but not submitted: the prompt box changed while waking (someone is typing), so nothing was sent' };
    };
    const submitWakeLine = async (id, { typed = false, clearOnFail = true } = {}) => {
      if (!typed) {
        await keys('-l', wakeText(name));
        for (let k = 0; k < WAKE_LAND_STEPS; k += 1) {
          await settle(FORCE_STEP_MS);
          const b = draftLines(await capture());
          // AS-23: a box showing only part of our line is still rendering; keep waiting for the whole line.
          if (isWakeLine(b, name) || (Array.isArray(b) && b.length && !isWakePrefix(b, name))) break;
        }
      }
      for (let t = 0; t < WAKE_ENTER_TRIES; t += 1) {
        const b = draftLines(await capture());
        if (Array.isArray(b) && b.length && !isWakeLine(b, name)) {
          // AS-23: our own line never finished rendering: take it back out (not on a force: C-u feeds the kill
          // ring holding the human's draft) so it is never left sitting in the box.
          if (isWakePrefix(b, name) && clearOnFail) {
            for (let k = 0; k < 12 && isWakePrefix(draftLines(await capture()), name); k += 1) { await keys('C-u'); await settle(FORCE_STEP_MS); }
            log(`wake ${id}: outcome typed but not submitted (the line never fully showed in the box; cleared it, no Enter sent)`);
            return { ok: false, why: 'the wake line was typed but not submitted: it never fully showed in the prompt box, so it was cleared and no Enter was sent' };
          }
          log(`wake ${id}: the box holds something other than the wake line; no Enter sent`);
          log(`wake ${id}: outcome typed but not submitted`);
          return { ok: false, why: 'the wake line was typed but not submitted: the prompt box changed while waking (someone is typing), so nothing was sent' };
        }
        if (t > 0 && !(Array.isArray(b) && b.length)) {
          const v = await wakeWindow();
          if (v.seen === 'clear') return wakeOk(id, v.screen);
          if (v.seen === 'other') return wakeTyping(id);
          continue; // the wake line is back exactly: the top of the loop presses Enter again
        }
        await keys('Enter');
        if (t > 0) log(`wake ${id}: Enter was not taken; pressed it again (${t + 1} of ${WAKE_ENTER_TRIES})`);
        for (let k = 0; k < WAKE_ENTER_WAIT_STEPS; k += 1) {
          const after = draftLines(await capture());
          if (Array.isArray(after) && !after.length) {
            // DEVSUITE-SLOTS (VULCAN 2026-12-22): one empty capture can be a redraw frame with the line still in the
            // box. It counts as submitted only once the box stays clear of the line over the settle window.
            const v = await wakeWindow();
            if (v.seen === 'clear') {
              log(`wake ${id}: wake line submitted (${t + 1} Enter${t ? 's' : ''}; box verified clear of it over ${Math.round((WAKE_VERIFY_STEPS * WAKE_VERIFY_STEP_MS) / 1000)}s)`);
              return wakeOk(id, v.screen);
            }
            if (v.seen === 'other') return wakeTyping(id);
            log(`wake ${id}: the box looked clear but the wake line is back in it`);
            break;
          }
          if (!isWakeLine(after, name)) break;
          await settle(FORCE_STEP_MS);
        }
      }
      // Still ours in the box after every try: take it back out, so it never sits there as a fake draft (not on a
      // force: C-u would overwrite the kill ring that holds the human's draft; the next wake submits it instead).
      log(`wake ${id}: outcome typed but not submitted`);
      if (!clearOnFail) return { ok: false, why: `Claude Code did not take Enter (${WAKE_ENTER_TRIES} tries); the wake line was typed but not submitted` };
      for (let k = 0; k < 12 && isWakeLine(draftLines(await capture()), name); k += 1) { await keys('C-u'); await settle(FORCE_STEP_MS); }
      log(`wake ${id}: Claude Code did not take Enter after ${WAKE_ENTER_TRIES} tries; wake line cleared`);
      return { ok: false, why: `Claude Code did not take Enter (${WAKE_ENTER_TRIES} tries), so the wake line was typed but not submitted and was cleared from the box` };
    };
    // FORCE-WAKE (owner 2026-10-16: "wake needs to wake"): a human wake at a draft sets the draft aside and
    // puts it back UNSENT. Proven live on Claude Code v2.1.288: C-u kills one visual line (consecutive kills
    // accumulate in its kill ring), the ring survives a submit, and C-y yanks it back. Every step is checked
    // by a capture; nothing of the user's is ever followed by Enter. The draft text never goes in the log;
    // a private copy sits in <slot>.draft until it is verified back in the box.
    const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.join('\n') === b.join('\n');
    const tag = (lines) => `${lines.length} line(s), ${lines.join('\n').length} chars, sha ${createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 8)}`;
    const keys = (...k) => execFile('tmux', ['send-keys', '-t', tmuxPane, ...k]);
    const forceWake = async (row, screen) => {
      const draft = draftLines(screen);
      const draftPath = join(dir, `${name}.draft`);
      const NOT = 'not woken: ';
      try {
        writeFileSync(draftPath, `${draft.join('\n')}\n`, { mode: 0o600 });
        chmodSync(draftPath, 0o600);
      } catch (e) {
        log(`force ${row.id}: could not save a safety copy of the draft (${e.message}); refusing`);
        return { status: 'failed', result: `${NOT}could not save a safety copy of the draft first, so it was left untouched; the page shows at its next prompt` };
      }
      log(`force ${row.id}: captured draft (${tag(draft)}); safety copy ${draftPath}`);
      // A human may be typing: the box must still hold exactly what was captured.
      if (!same(draftLines(await capture()), draft)) {
        log(`force ${row.id}: draft changed before clearing; refusing`);
        try { unlinkSync(draftPath); } catch { /* best effort */ }
        return { status: 'failed', result: `${NOT}the draft changed while setting it aside (someone is typing); left untouched` };
      }
      try {
        let box = draft;
        for (let k = 0; k < draft.length + 3 && box && box.length; k += 1) {
          await keys('C-u');
          await settle(FORCE_STEP_MS);
          box = draftLines(await capture());
        }
        if (!box || box.length) {
          log(`force ${row.id}: box did not clear (${box ? 'text left' : 'no box'}); yanking the draft back, nothing sent`);
          if (box && box.length) await keys('C-u'); // finish the kill run so the yank puts back the whole draft
          await keys('C-y');
          await settle(FORCE_STEP_MS);
          const back = same(draftLines(await capture()), draft);
          log(`force ${row.id}: draft ${back ? 'restored' : `NOT verified back; safety copy kept at ${draftPath}`}`);
          if (back) { try { unlinkSync(draftPath); } catch { /* best effort */ } }
          return { status: 'failed', result: `${NOT}could not clear the draft safely, so it was ${back ? 'put back as it was' : `left in place (a copy is saved at ${draftPath})`}; nothing was sent` };
        }
        log(`force ${row.id}: cleared the prompt box (${draft.length} C-u)`);
        const sub = await submitWakeLine(row.id, { clearOnFail: false });
        log(`force ${row.id}: typed wake line + Enter${sub.ok ? '' : ` (${sub.why})`}`);
        let st = sub.ok ? 'empty' : null;
        for (let k = 0; sub.ok && k < FORCE_SUBMIT_WAIT_STEPS && st !== 'empty'; k += 1) {
          await settle(FORCE_STEP_MS);
          st = promptBoxState(await capture());
        }
        if (st !== 'empty') {
          log(`force ${row.id}: box not free after the wake line (${st}); draft NOT restored, safety copy kept at ${draftPath}`);
          return { status: 'failed', result: `${NOT}the wake line did not leave the prompt box; your draft is saved at ${draftPath} on that host (in the box kill ring too: Ctrl+Y)` };
        }
        lastWokeAt = now();
        await keys('C-y');
        await settle(FORCE_STEP_MS);
        let back = draftLines(await capture());
        if (!same(back, draft) && Array.isArray(back) && !back.length && draft.length === 1) {
          log(`force ${row.id}: yank did not restore; typing the single-line draft back literally (no Enter)`);
          await keys('-l', draft[0]);
          await settle(FORCE_STEP_MS);
          back = draftLines(await capture());
        }
        if (!same(back, draft)) {
          log(`force ${row.id}: woke, but the draft is NOT verified back; safety copy kept at ${draftPath}`);
          return { status: 'done', result: `${wokeResult(sub)}; but its draft could not be verified back in the box, a copy is saved at ${draftPath} on that host` };
        }
        try { unlinkSync(draftPath); } catch { /* best effort */ }
        log(`force ${row.id}: restored draft (verified, not sent)`);
        return { status: 'done', result: wokeResult(sub, ' (its draft was set aside and put back unsent)') };
      } catch (err) {
        log(`force ${row.id}: tmux failed (${err.message}); safety copy kept at ${draftPath}`);
        return { status: 'failed', result: `tmux send-keys failed mid-wake: ${err.message}; the draft is saved at ${draftPath} on that host` };
      }
    };
    const runControlCommand = async (row) => {
      if (row.command === 'status') return { status: 'done', result: await statusResult() };
      if (row.command === 'wake') return runWake(row);
      if (row.command !== 'compact') return { status: 'failed', result: `unsupported command ${row.command}` };
      if (!tmuxPane) return { status: 'failed', result: NO_TMUX_RESULT };
      if (row.requested_via === 'approval') return runApprovedCompact(row);
      return runCompact(row);
    };
    // COMPACT-RESUME: the same busy/idle reading a wake uses (two captures WAKE_SETTLE_MS apart, the
    // running-turn spinner, the prompt box state). -> 'unreadable' | 'busy' | 'draft' | 'nobox' | 'idle'
    // quox#2264 + DEVSUITE-SLOTS-22: paneRead also hands back the last capture (the resume check needs the
    // prompt box of a busy pane, and a forced compact checks it for an unsent draft).
    const paneRead = async () => {
      const before = await capture();
      await settle(WAKE_SETTLE_MS);
      const after = await capture();
      if (typeof before !== 'string' || typeof after !== 'string') return { state: 'unreadable', after };
      if (aboveFooter(before) !== aboveFooter(after) || turnRunning(after)) return { state: 'busy', after };
      const box = promptBoxState(after);
      return { state: box === 'empty' ? 'idle' : box === 'draft' ? 'draft' : 'nobox', after };
    };
    const paneState = async () => (await paneRead()).state;
    const squash = (t) => String(t).replace(/\s+/g, '');
    const boxHolds = (lines, text) => Array.isArray(lines) && lines.length > 0 && squash(lines.join('')) === squash(text);
    // DEVSUITE-SLOTS-23 (live 2026-12-22, web-terminal + vulcan): C-u in Claude Code kills ONE visual row, so a wrapped
    // line is not gone after one press. Start only on the exact line, then keep clearing while what is left is a prefix of it.
    const boxPrefixOf = (lines, text) => Array.isArray(lines) && lines.length > 0 && squash(text).startsWith(squash(lines.join('')));
    const clearOwnText = async (text) => {
      if (!boxHolds(draftLines(await capture()), text)) return;
      for (let k = 0; k < 12 && boxPrefixOf(draftLines(await capture()), text); k += 1) { await keys('C-u'); await settle(FORCE_STEP_MS); }
    };
    // Type one fixed line, let it land, Enter, and check it left the box (re-pressing Enter only while the box
    // holds exactly that line, as a wake does). A line that never submits is cleared, never left as a draft.
    // An empty capture is never taken as "sent" on its own: the box must then stay clear over a settle window.
    const submitLine = async (id, text) => {
      await keys('-l', text);
      for (let k = 0; k < WAKE_LAND_STEPS && !boxHolds(draftLines(await capture()), text); k += 1) await settle(FORCE_STEP_MS);
      let looksClear = false;
      for (let t = 0; t < WAKE_ENTER_TRIES && !looksClear; t += 1) {
        const b = draftLines(await capture());
        if (Array.isArray(b) && !b.length) { looksClear = true; break; }
        if (!boxHolds(b, text)) return { ok: false, why: 'the prompt box changed while typing it (someone is typing), so no Enter was sent' };
        await keys('Enter');
        for (let k = 0; k < WAKE_ENTER_WAIT_STEPS; k += 1) {
          const after = draftLines(await capture());
          if (Array.isArray(after) && !after.length) { looksClear = true; break; }
          if (!boxHolds(after, text)) break;
          await settle(FORCE_STEP_MS);
        }
      }
      if (!looksClear) {
        await clearOwnText(text);
        return { ok: false, why: `Claude Code did not take Enter (${WAKE_ENTER_TRIES} tries), so it was cleared from the box` };
      }
      // The settle window: 'clear' (never seen again), 'own' (exactly the line is back) or 'other' (anything else
      // that still carries the line, i.e. a person typed on after it: theirs now, never Enter-ed or cleared).
      const settleWindow = async () => {
        for (let k = 0; k < RESUME_VERIFY_STEPS; k += 1) {
          await settle(RESUME_VERIFY_STEP_MS);
          const lines = draftLines(await capture());
          if (boxHolds(lines, text)) return 'own';
          if (Array.isArray(lines) && lines.length && squash(lines.join('')).includes(squash(text))) return 'other';
        }
        return 'clear';
      };
      for (let retry = 0; ; retry += 1) {
        const seen = await settleWindow();
        if (seen === 'clear') {
          log(`compact ${id}: resume message submitted (box verified clear of it over ${Math.round((RESUME_VERIFY_STEPS * RESUME_VERIFY_STEP_MS) / 1000)}s)`);
          return { ok: true };
        }
        if (seen === 'other') {
          log(`compact ${id}: resume line still in the prompt box with more typed after it (a human draft); left untouched, no Enter sent`);
          return { ok: false, why: `the resume line is still in the prompt box with more typed after it, so it was left untouched as a human draft: "${text}"` };
        }
        if (retry >= RESUME_ENTER_RETRIES) break;
        // Let the UI settle before pressing again (an Enter is dropped while a compact finish is still settling).
        const wait = Math.min(RESUME_RETRY_BACKOFF_MS * 2 ** retry, RESUME_RETRY_BACKOFF_CAP_MS);
        await settle(wait);
        if (!boxHolds(draftLines(await capture()), text)) continue;
        log(`compact ${id}: resume line still in the prompt box; pressing Enter again (retry ${retry + 1}/${RESUME_ENTER_RETRIES}, after ${Math.round(wait / 1000)}s for the screen to settle)`);
        await keys('Enter');
      }
      log(`compact ${id}: resume line still in the prompt box after every Enter retry: "${text}"`);
      await clearOwnText(text);
      return { ok: false, why: `the resume line stayed in the prompt box after ${RESUME_ENTER_RETRIES} Enter retries ("${text}"), so it was cleared from the box` };
    };
    // DEVSUITE-SLOTS-23 (live 2026-12-21, VULCAN stuck at 229k): a resume line this keeper typed and that never
    // submitted is its own text, not a human draft. Left in the box it blocked every later compact, so it is
    // cleared (C-u, as submitLine does) and the pane read again. Any other box content is still a human draft.
    const holdsOwnResume = (screen) => boxHolds(draftLines(screen), COMPACT_RESUME_TEXT);
    const clearOwnResume = async (id) => {
      await clearOwnText(COMPACT_RESUME_TEXT);
      log(`compact ${id}: cleared its own resume line from the prompt box (left unsent earlier; not a human draft)`);
    };
    let lastCompactSentAt = null;
    const runCompact = async (row, { resume = true } = {}) => {
      const pr = await paneRead();
      let st = pr.state;
      if (st === 'draft' && holdsOwnResume(pr.after)) { await clearOwnResume(row.id); st = await paneState(); }
      if (st === 'busy') return { status: 'failed', result: 'busy mid-turn; compact not sent, try again when idle' };
      if (st === 'draft') return { status: 'failed', result: 'an unsent draft is in the prompt box (typing would send it); compact not sent' };
      if (st === 'nobox') return { status: 'failed', result: 'no empty prompt (a dialog or menu is open); compact not sent, try again when idle' };
      if (st !== 'idle') return { status: 'failed', result: 'could not read the session pane; compact not sent' };
      try {
        await execFile('tmux', ['send-keys', '-t', tmuxPane, '/compact', 'Enter']);
      } catch (err) {
        return { status: 'failed', result: `tmux send-keys failed: ${err.message}` };
      }
      lastCompactSentAt = now();
      log(`compact ${row.id}: sent /compact to ${tmuxPane}; waiting for the prompt to come back`);
      const started = now();
      let idle = false;
      while (!idle && now() - started < compactTimeoutMs) {
        await settle(COMPACT_POLL_MS);
        idle = (await paneState()) === 'idle';
      }
      if (!idle) {
        const mins = Math.round(compactTimeoutMs / 60000);
        log(`compact ${row.id}: prompt not idle after ${mins}m; resume not sent`);
        return { status: 'done', result: `compacted ${tmuxPane} (sent /compact), but the resume message was not sent (timed out after ${mins}m waiting for the prompt to come back)` };
      }
      if (!resume) return { status: 'done', result: `compacted ${tmuxPane}; resume message off by the slot rule, so none was sent` };
      try {
        const r = await submitLine(row.id, COMPACT_RESUME_TEXT);
        if (!r.ok) {
          log(`compact ${row.id}: resume not submitted: ${r.why}`);
          return { status: 'done', result: `compacted ${tmuxPane}, but the resume message was not sent: ${r.why}` };
        }
      } catch (err) {
        return { status: 'done', result: `compacted ${tmuxPane}, but the resume message was not sent: tmux send-keys failed: ${err.message}` };
      }
      return { status: 'done', result: `compacted ${tmuxPane} and sent the resume message; the session is carrying on` };
    };

    // quox#2264: an owner-approved compact (y on a compact-request card) is reported done only after it is seen
    // to have taken: a token count refreshed after /compact that is lower than before, and the resume turn running
    // (session busy, prompt box empty). Anything less is acked failed as "compact not verified: <reason>".
    const kFmt = (n) => `${Math.round(n / 1000)}k`;
    const readTokens = () => { try { return claude && claude.pid ? readCompact(claude.pid) : null; } catch { return null; } };
    const runApprovedCompact = async (row) => {
      const before = readTokens();
      const r = await runCompact(row);
      if (r.status !== 'done') return r;
      if (!/and sent the resume message/.test(r.result)) return { status: 'failed', result: `compact not verified: ${r.result}` };
      const sentAt = lastCompactSentAt;
      let started = false;
      for (let k = 0; k < COMPACT_VERIFY_TRIES; k += 1) {
        const pr = await paneRead();
        if (pr.state === 'busy' && promptBoxState(pr.after) === 'empty') { started = true; break; }
        await settle(COMPACT_POLL_MS);
      }
      const notVerified = (why) => {
        log(`compact ${row.id}: compact not verified: ${why}`);
        return { status: 'failed', result: `compact not verified: ${why}` };
      };
      if (!before || !Number.isFinite(before.tokens)) return notVerified('no context token count before the compact to compare against');
      let after = null;
      for (let k = 0; k < COMPACT_VERIFY_TRIES; k += 1) {
        const st = readTokens();
        if (st && Number.isFinite(st.tokens) && sentAt !== null && st.updatedAt > sentAt) { after = st; break; }
        await settle(COMPACT_POLL_MS);
      }
      if (!after) return notVerified(`the context token count was not refreshed after /compact (still ${kFmt(before.tokens)} tokens)`);
      if (!(after.tokens < before.tokens)) return notVerified(`context tokens did not drop (${kFmt(before.tokens)} before, ${kFmt(after.tokens)} after)`);
      if (!started) return notVerified(`tokens dropped (${kFmt(before.tokens)} to ${kFmt(after.tokens)}) but the resume turn did not start (session not busy with an empty prompt box)`);
      log(`compact ${row.id}: verified: ${kFmt(before.tokens)} to ${kFmt(after.tokens)} tokens, resume turn running`);
      return { status: 'done', result: `compacted ${tmuxPane}, verified: context ${kFmt(before.tokens)} to ${kFmt(after.tokens)} tokens and the resume turn started` };
    };

    // SLOT-AUTOCOMPACT. Cheap checks first (policy, tokens, snapshot, cooldown); the pane is read last.
    // The last autocompact time is a file next to the lock, so a re-exec'd or restarted keeper keeps the
    // once-per-30-min promise. A state file not refreshed since that compact is not trusted (its token count
    // may predate the compact).
    const autoStampPath = join(dir, `${name}.autocompact`);
    const readAutoStamp = () => { try { const n = Number(readFileSync(autoStampPath, 'utf-8').trim()); return Number.isFinite(n) ? n : null; } catch { return null; } };
    let autoWaitWhy = null;
    const autoWait = (why) => { if (why !== autoWaitWhy) { autoWaitWhy = why; log(`autocompact: waiting (${why})`); } };
    const fmtK = (n) => `${Math.round(n / 1000)}k`;
    // DEVSUITE-SLOTS-22: when the busy run past force_at began (null = not busy past it).
    let forceBusySince = null;
    // The slot's effective settings, read the same way for the tick, the idle edge and the wake hold:
    // -> { reset } (off or under the line) | { cooling } | { wait: why } | { pol, at, st } (a compact is pending).
    const autoEligible = () => {
      const pol = typeof autocompactPolicy === 'function' ? autocompactPolicy() : null;
      if (!pol || pol.on !== true || !tmuxPane || !claude || !claude.pid) return { reset: true };
      const at = Number.isInteger(pol.at) && pol.at > 0 ? pol.at : AUTOCOMPACT_DEFAULT_AT;
      const cooldown = Number.isInteger(pol.cooldown_ms) && pol.cooldown_ms > 0 ? pol.cooldown_ms : AUTOCOMPACT_COOLDOWN_MS;
      const last = readAutoStamp();
      if (last !== null && now() - last < cooldown) return { cooling: true };
      const st = readCompact(claude.pid);
      if (!st || !Number.isFinite(st.tokens) || st.tokens < at) return { reset: true };
      if (last !== null && !(st.updatedAt > last)) return { wait: 'token count not refreshed since the last autocompact' };
      if (pol.handover !== 'none' && !st.snapshot) return { wait: `no quox-compact snapshot on disk for session ${st.sessionId || '?'}; past ${fmtK(at)} but not compacting without one` };
      return { pol, at, st };
    };
    // quox#2298: edge watch is armed while a compact is pending and not yet sent; edgeIdle is the last pane reading.
    let edgeWatch = false;
    let edgeIdle = false;
    let pendingSince = null;
    const notPending = () => { edgeWatch = false; pendingSince = null; };
    const autoTick = async () => {
      const e = autoEligible();
      if (e.reset) { autoWaitWhy = null; forceBusySince = null; notPending(); return; }
      if (e.cooling) { notPending(); return; }
      if (e.wait) { notPending(); return autoWait(e.wait); }
      const { pol, at, st } = e;
      if (pendingSince === null) pendingSince = now();
      edgeWatch = true;
      // TODO(DEVSUITE-SLOTS-22 'ask' mode, not built): when the slot's autocompact policy is 'ask', file a
      // compact request (POST /api/v1/slots/<slot>/compact-request, as `quox slot compact-request`) here instead
      // of compacting. Needs a mode value the on/off rule cannot carry today (PUT takes a boolean `on`).
      // The hard ceiling (opt-in): past force_at, a turn busy for AUTOCOMPACT_FORCE_BUSY_MS is interrupted
      // (Escape) so the compact can go in. Never when the prompt box holds an unsent draft.
      const forceAt = Number.isInteger(pol.force_at) && pol.force_at > at ? pol.force_at : null;
      let forced = false;
      if (forceAt !== null && st.tokens >= forceAt) {
        const pr = await paneRead();
        if (pr.state === 'busy') {
          edgeIdle = false;
          if (promptBoxState(pr.after) === 'draft' && holdsOwnResume(pr.after)) await clearOwnResume('auto');
          else if (promptBoxState(pr.after) === 'draft') return autoWait(`past the ${fmtK(forceAt)} ceiling but an unsent draft is in the prompt box; never forced over a draft`);
          if (forceBusySince === null) forceBusySince = now();
          if (now() - forceBusySince < AUTOCOMPACT_FORCE_BUSY_MS) return autoWait(`busy mid-turn past the ${fmtK(forceAt)} ceiling; forcing a compact once busy for 10 min`);
          if (promptBoxState(pr.after) !== 'empty') return autoWait(`past the ${fmtK(forceAt)} ceiling but no readable empty prompt box; not forcing`);
          log(`autocompact: past the ${fmtK(forceAt)} ceiling and busy 10+ min; interrupting the turn to compact`);
          forceBusySince = now(); // one interrupt per busy window, never an Escape every tick
          await execFile('tmux', ['send-keys', '-t', tmuxPane, 'Escape']);
          for (let k = 0; k < AUTOCOMPACT_FORCE_SETTLE_TRIES; k += 1) {
            await settle(COMPACT_POLL_MS);
            if ((await paneState()) !== 'busy') break;
          }
          forced = true;
        } else {
          forceBusySince = null;
        }
      } else {
        forceBusySince = null;
      }
      const r = await runCompact({ id: 'auto' }, { resume: pol.resume !== false });
      if (r.status !== 'done') {
        // Only a pane that was not idle can show an idle edge later; an idle pane that failed (tmux) is not retried each poll.
        edgeIdle = !/^(busy mid-turn|an unsent draft|no empty prompt)/.test(r.result);
        return autoWait(r.result);
      }
      autoWaitWhy = null;
      forceBusySince = null;
      notPending();
      try { writeFileSync(autoStampPath, String(now())); } catch (e) { log(`autocompact: stamp not written: ${e.message}`); }
      const why = forced ? ` (forced past the ${fmtK(forceAt)} ceiling after 10+ min busy)` : '';
      log(`autocompact: auto-compacted at ${fmtK(st.tokens)} tokens (line ${fmtK(at)})${why}: ${r.result}`);
      if (typeof announce === 'function') {
        try { await announce(`auto-compacted at ${fmtK(st.tokens)} tokens${why}`); } catch (e) { log(`autocompact: slot line not posted: ${e.message}`); }
      }
    };

    // quox#2298: the first idle reading after a busy one, while a compact is pending, compacts at once.
    const edgeCheck = async () => {
      const idle = (await paneState()) === 'idle';
      const was = edgeIdle;
      edgeIdle = idle;
      if (!idle || was) return;
      const e = autoEligible();
      if (!e.pol) { edgeWatch = false; return; }
      log(`autocompact: compacting on idle edge at ${fmtK(e.st.tokens)}`);
      await autoTick();
    };
    // The wait between control ticks. While a compact is pending, the pane is read every AUTOCOMPACT_EDGE_POLL_MS
    // inside it; the period is the same length either way and ends in one sleep.
    const gap = async (ms) => {
      if (!edgeWatch || !tmuxPane) return sleep(ms);
      const end = now() + ms;
      while (edgeWatch && tmuxPane && end - now() > AUTOCOMPACT_EDGE_POLL_MS + WAKE_SETTLE_MS) {
        await settle(AUTOCOMPACT_EDGE_POLL_MS);
        if (claude && !sameProcess(probe, claude.pid, claude.starttime)) break;
        try { await edgeCheck(); } catch (err) { log(`autocompact FAILED: ${err.message}`); }
      }
      await sleep(Math.max(0, end - now()));
    };
    // quox#2298: a wake that finds the pane idle (empty box) while a compact is pending lets the compact go first,
    // then is delivered as usual. In every other case (draft, busy, cooldown, off, under the line) it is not held.
    // -> true when the wake should be retried next poll (the compact ran or was attempted and the pane moved on).
    const compactBeforeWake = async (row) => {
      const e = autoEligible();
      if (!e.pol) return false;
      if ((await paneState()) !== 'idle') return false;
      log(`autocompact: holding wake ${row.id} for ${name} until compact (pane idle at ${fmtK(e.st.tokens)}, line ${fmtK(e.at)}); compacting first`);
      try { await autoTick(); } catch (err) { log(`autocompact FAILED: ${err.message}`); }
      const ran = !autoEligible().pol;
      log(ran ? `autocompact: compact done, delivering held wake ${row.id}` : `autocompact: compact not run, delivering wake ${row.id}`);
      wakeSeen.set(row.id, now()); // the compact does not eat the wake's own 10m budget
      return ran;
    };

    for (;;) {
      let remaining = delay;
      while (pollControl && remaining > CONTROL_POLL_MS) {
        await gap(CONTROL_POLL_MS);
        remaining -= CONTROL_POLL_MS;
        await controlTick();
        if (staleBuild()) return { code: 0, reason: 'reexec' };
      }
      await gap(remaining);
      if (pollControl) await controlTick();
      if (staleBuild()) return { code: 0, reason: 'reexec' };

      if (claude && !sameProcess(probe, claude.pid, claude.starttime)) {
        log(`claude session gone (pid ${claude.pid}); releasing ${name} and exiting`);
        try { await release(); } catch (e) { log(`release failed: ${e.message}`); }
        return { code: 0, reason: 'session-gone' };
      }

      try {
        await heartbeat();
        lastHeartbeatAt = now();
        if (fails > 0) log(`heartbeat recovered after ${fails} failure(s)`);
        fails = 0;
        reacquires = 0;
        authFails = 0;
        outageAt = null;
        refusingSince = null;
        log('heartbeat ok');
        delay = KEEP_INTERVAL_MS * (1 + rand() * 0.2);
      } catch (err) {
        if (isTransientFault(err)) {
          if (outageAt === null) outageAt = now();
        } else if (outageAt !== null && refusingSince === null) {
          refusingSince = now();
        }
        // The collector is back from an outage but still booting: its refusals are not believed yet.
        const inBoot = outageAt !== null && !isTransientFault(err) && now() - refusingSince < BOOT_WINDOW_MS;
        const backoff = () => { fails += 1; delay = Math.min(BACKOFF_BASE_MS * 2 ** (fails - 1), BACKOFF_CAP_MS); };
        if (isHoldLost(err) && outageAt !== null) {
          // The hold may have lapsed while the collector was unreachable: re-claim it as the same session.
          if (reclaim && err.status !== 404) {
            try {
              await reclaim();
              log(`hold lapsed across the outage (${err.status || ''} ${err.message}); re-claimed as ${session}`);
              fails = 0; authFails = 0; outageAt = null; refusingSince = null;
              delay = 0;
              continue;
            } catch (re) {
              const other = re instanceof QuoxApiError && re.status === 409 ? re.detail?.holder_session : null;
              if (other && other !== session) {
                log(`HOLD LOST: ${name} was taken by ${other} while the collector was unreachable; keeper exiting`);
                try { forget(); } catch { /* best effort */ }
                return { code: 0, reason: 'hold-lost' };
              }
              log(`re-claim not possible yet: ${re.status || ''} ${re.message}`);
              if (isTransientFault(re) || inBoot) {
                backoff();
                if (fails >= MAX_FAILS) { log(`RETIRED after ${fails} consecutive failures; hold will lapse`); return { code: 1, reason: 'retired' }; }
                continue;
              }
            }
          } else if (inBoot) {
            log(`heartbeat refused while the collector boots (${err.status || ''} ${err.message}); retrying, slot kept`);
            backoff();
            continue;
          }
          log(`HOLD LOST: ${name} is no longer held by ${session} (${err.status || ''} ${err.message}, after the collector came back); keeper exiting`);
          try { forget(); } catch { /* best effort */ }
          return { code: 0, reason: 'hold-lost' };
        }
        if (isHoldLost(err)) {
          // #893: a lease that merely EXPIRED (e.g. auth stalled past the TTL)
          // also answers 409. Try one non-takeover re-lease per lapse, at most
          // MAX_REACQUIRES in a row without a good heartbeat in between.
          if (reacquire && reacquires < MAX_REACQUIRES) {
            reacquires += 1;
            try {
              await reacquire();
              log(`hold lapsed (${err.status || ''} ${err.message}); re-acquired (${reacquires}/${MAX_REACQUIRES})`);
              fails = 0;
              delay = 0;
              continue;
            } catch (re) {
              log(`re-acquire refused: ${re.status || ''} ${re.message}`);
            }
          }
          log(`HOLD LOST: ${name} is no longer held by ${session}; keeper exiting`);
          try { forget(); } catch { /* best effort */ }
          return { code: 0, reason: 'hold-lost' };
        }
        fails += 1;
        // A 401 counts toward the short auth limit only outside a boot window (a booting collector
        // answers 401 while auth warms up); inside one it rides the ordinary backoff.
        const auth401 = err instanceof QuoxApiError && err.status === 401 && !inBoot;
        if (auth401) authFails += 1; else authFails = 0;
        const limit = auth401 ? MAX_AUTH_FAILS : MAX_FAILS;
        const count = auth401 ? authFails : fails;
        log(`heartbeat FAILED (${count}/${limit}): ${err.status || ''} ${err.message}`);
        if (count >= limit) {
          log(`RETIRED after ${fails} consecutive failures; hold will lapse`);
          return { code: 1, reason: 'retired' };
        }
        delay = Math.min(BACKOFF_BASE_MS * 2 ** (fails - 1), BACKOFF_CAP_MS);
      }
    }
  } finally {
    cleanup();
  }
}
