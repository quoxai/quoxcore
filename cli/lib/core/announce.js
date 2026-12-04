/**
 * announce: the ONE renderer CLI verbs use to say "Quox did something".
 *
 * Owner order 2026-10-29: if anything Quox happens, it announces. A verb that
 * writes or governs prints exactly one QuoxGlyph line:
 *   <icon> NAME │ <verb object> │ <result>[ · <duration>] <status>
 * built on core/quoxglyph.js (the canonical grammar), never hand-typed.
 *
 * Output rules:
 *  - stderr, not stdout: scripted stdout (tables, ids, --json) is byte-for-byte unchanged;
 *  - silent under --json / --quiet;
 *  - brand-gradient name only when stderr is a TTY, plain when piped or redirected.
 */

import { line } from './quoxglyph.js';
import { getOutputFormat } from './output.js';

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;

function errMessage(err) {
  if (!err) return 'failed';
  const body = err.body && (err.body.message || err.body.error);
  return String(body || err.message || err).replace(/\s+/g, ' ').trim();
}

/** Render without printing. opts: {result, ms, status} (status defaults to ok). */
export function renderAnnounce(surface, verb, opts = {}) {
  let s = line(surface, verb, { status: 'ok', ...opts });
  if (!(process.stderr && process.stderr.isTTY)) s = s.replace(ANSI, '');
  return tidy(s);
}

// No result: the grammar's third field is just the status glyph (avoid a double space after the separator).
const tidy = (s) => s.replace(/│ {2}(?=\S)/, '│ ');

export function announceMuted() { return muted(); }
function muted() {
  const f = getOutputFormat();
  return f === 'json' || f === 'quiet';
}

/** Print one announce line to stderr. Returns the rendered line (or null when muted). */
export function announce(surface, verb, opts = {}) {
  if (muted()) return null;
  const s = renderAnnounce(surface, verb, opts);
  process.stderr.write(`${s}\n`);
  return s;
}

/** The failure twin: one line, status fail, reason as the result. */
export function announceFailure(surface, verb, err) {
  if (err && typeof err === 'object') { try { Object.defineProperty(err, 'quoxAnnounced', { value: true, configurable: true }); } catch { /* frozen */ } }
  return announce(surface, verb, { result: errMessage(err), status: 'fail' });
}

/**
 * Command-level wrapper: a verb whose SUCCESS announces itself inline gets its FAILURE exit announced here, once, so
 * every exit (return or throw) of the verb prints exactly one QuoxGlyph line. `verb` is a string, or a function of the
 * action's arguments. An error already announced (by an inner announceFailure) is not announced twice.
 */
export function announceOnFail(surface, verb, fn) {
  return async (...args) => {
    try { return await fn(...args); } catch (err) {
      if (err && typeof err === 'object' && !err.quoxAnnounced) {
        announceFailure(surface, typeof verb === 'function' ? verb(...args) : verb, err);
      } else if (!err || typeof err !== 'object') announceFailure(surface, typeof verb === 'function' ? verb(...args) : verb, err);
      throw err;
    }
  };
}

// quox_event statuses arrive as QuoxGlyph status names (ok fail busy warn block).
const EVENT_STATUS = new Set(['ok', 'fail', 'busy', 'warn', 'block']);

/**
 * The plain (no ANSI) QuoxGlyph line for a collector `quox_event` frame, so the TUI transcript
 * and `--print` render a turn's Quox effects with the SAME renderer the verbs use.
 * Returns null for a frame with nothing to say.
 */
export function eventLine(ev) {
  if (!ev || typeof ev !== 'object' || !ev.verb) return null;
  const surface = String(ev.surface || 'quox').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'quox';
  const status = EVENT_STATUS.has(ev.status) ? ev.status : 'ok';
  return tidy(line(surface, String(ev.verb), { status, ...(ev.result ? { result: String(ev.result) } : {}) }).replace(ANSI, ''));
}
