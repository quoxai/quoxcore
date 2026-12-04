/**
 * quox#1606: an idle Quox CLI window must go still. The roster (running objectives, loops, executions) used to
 * re-render the WHOLE app on the pulse spinner's cadence (every 120 ms) for as long as any row was "running",
 * even when the row showed no spinner at all (no progress for 2 minutes draws a static glyph), and on every
 * wall-clock second for its age labels. A window left open for a day with a long-running row burned a core.
 *
 * Pure: the app asks how often the roster needs a redraw and whether one is due now.
 *  - the spinner only runs for a row that is really moving, and never while the window is idle;
 *  - age labels tick by the second only while one reads in seconds (under a minute), else at SLOW_TICK_MS;
 *  - idle = no input for IDLE_AFTER_MS, or the terminal reported focus out and nothing came in since; never mid-turn.
 * Any keypress, paste, click or focus-in ends idle at once.
 */
import { pulseOf, SPIN_MS } from './roster.js';

export const IDLE_AFTER_MS = 60 * 1000;
export const SLOW_TICK_MS = 15 * 1000;
/** An idle window re-reads the roster (which also lists this box's sessions with a blocking tmux call) at most this often. */
export const IDLE_POLL_MS = 60 * 1000;
const SECOND = 1000;
const MINUTE = 60 * 1000;

/** -> true when the window should idle its decoration. */
export function windowIdle({ now = Date.now(), lastInputAt = 0, mountedAt = 0, blurredAt = null, busy = false, idleAfterMs = IDLE_AFTER_MS } = {}) {
  if (busy) return false;
  const last = Math.max(lastInputAt || 0, mountedAt || 0);
  if (blurredAt != null && last <= blurredAt) return true;
  return now - last >= idleAfterMs;
}

/** The time a row's age label counts from (ageText in roster.js), or null. */
const ageFrom = (r) => (r.state === 'done' || r.state === 'failed' ? r.finishedAt : r.startedAt) ?? null;

/** -> ms between roster redraws, or null with no rows. */
export function rosterTickMs({ rows = [], now = Date.now(), motion = false, idle = false } = {}) {
  if (!rows.length) return null;
  if (motion && !idle && rows.some((r) => pulseOf(r, now, { motion: true }).kind === 'moving')) return SPIN_MS;
  if (rows.some((r) => { const t = ageFrom(r); return t != null && now - t < MINUTE; })) return SECOND;
  return idle ? SLOW_TICK_MS : SECOND;
}

/** -> true when the roster owes the app a redraw at `now`, given when the app last rendered. */
export function rosterDue({ rows = [], now = Date.now(), lastRenderAt = 0, motion = false, idle = false } = {}) {
  const tick = rosterTickMs({ rows, now, motion, idle });
  if (tick == null) return false;
  if (tick < SECOND) return true;
  return Math.floor(now / tick) !== Math.floor(lastRenderAt / tick);
}

/** -> true when a background read that normally runs every `everyMs` should run now (idle: at most every IDLE_POLL_MS). */
export function pollDue({ now = Date.now(), lastAt = 0, everyMs = 0, idle = false } = {}) {
  return !idle || now - (lastAt || 0) >= Math.max(everyMs || 0, IDLE_POLL_MS);
}
