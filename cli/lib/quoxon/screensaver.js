/**
 * DRAGONS (owner 2026-12-18: "i want a /screensaver mode... dragon pantheon fullscreen of terminal window, like /sleep").
 *
 * /screensaver is a deliberate full takeover, unlike the delegation stage: it lives on the ALTERNATE screen (the same
 * hold/direct/release path as the scroll view, term.js), so leaving it restores the main screen exactly and nothing is
 * ever painted into scrollback. While it is up Ink renders an empty live region (its writes are held and replayed on
 * the main screen on the way out) and commits nothing to Static.
 *   - The pantheon: every lab dragon in the full baked set (delegationDragonArtFull.json), the Quox Q first, each for
 *     SAVER_DWELL_MS with its name, scaled to fit the terminal (one scale, capped at its native size, centred).
 *   - A character with baked clips (delegationStage.js STAGE_CLIPS, Argus today) plays its take-off then its work loop;
 *     the rest are stills. Time is the app's one clock (motion/clock.js) at STEP_MS; no timers of its own.
 *   - Any key (Ctrl+C too: it leaves the screensaver, never the app), a resize under SAVER_MIN, or a new approval, ask
 *     or run request ends it, so a card is never missed.
 *   - Presence is untouched: it is not "away" (/sleep is).
 *   - Not a terminal, lite or TERM=dumb: one line, nothing else. NO_COLOR: mono silhouettes. Reduced motion: stills.
 * Everything exported here is pure except pantheonFrame (a one-viewport cache over the baked art).
 */
import { STEP_MS } from '../dragon/frames.js';
import { cellsToAnsi } from '../../vendor/dragonlab/vendor/quox-dragon/qart.js';
import { scaleCells } from './dragonScale.js';
import { stageClips, stageFrameIndex, stageLines } from './delegationStage.js';

export const SAVER_MIN = Object.freeze({ cols: 40, rows: 12 });
export const SAVER_DWELL_MS = 8000;
/** A blank row, then the caption, under the art. */
export const SAVER_CAPTION_ROWS = 2;
/** The lab's own size: no dragon is ever drawn larger. */
export const SAVER_NATIVE_MAX = Object.freeze({ cols: 120, rows: 36 });
/** Written synchronously when the process dies with the saver up (exit, SIGTERM, SIGHUP): main screen back, cursor shown. */
export const SAVER_RESTORE = '\x1b[?1049l\x1b[?25h';
export const SAVER_TERMINAL_LINE = 'The screensaver needs a full terminal (not piped, lite or TERM=dumb).';
export const SAVER_SMALL_LINE = (cols, rows) => `The screensaver needs at least ${SAVER_MIN.cols}x${SAVER_MIN.rows}; this terminal is ${cols ?? '?'}x${rows ?? '?'}.`;
/** The Quox Q dragon heads the pantheon (it is also the dragon an agent with no companion gets). */
export const PANTHEON_HEAD = 'q';

const SYNC_ON = '\x1b[?2026h', SYNC_OFF = '\x1b[?2026l', RESET = '\x1b[0m';
const PLAIN_SGR = { '256': '\x1b[38;5;135m', basic: '\x1b[35m' };

/** Lab ids -> the cycle order: the head first, the rest in the lab's order, each once. */
export function pantheonOrder(ids) {
  const seen = new Set(), out = [];
  if ((ids || []).includes(PANTHEON_HEAD)) { out.push(PANTHEON_HEAD); seen.add(PANTHEON_HEAD); }
  for (const id of ids || []) if (!seen.has(id)) { seen.add(id); out.push(id); }
  return out;
}

/** May it start? { ok: true } or { ok: false, line } (the one line to print). */
export function saverGate({ tty, hold, off, cols, rows }) {
  if (!tty || !hold || off) return { ok: false, line: SAVER_TERMINAL_LINE };
  if (!(cols >= SAVER_MIN.cols) || !(rows >= SAVER_MIN.rows)) return { ok: false, line: SAVER_SMALL_LINE(cols, rows) };
  return { ok: true };
}

/** native {cols, rows} on a cols x rows terminal -> { cols, rows, x, y, captionY } (1-based screen cells), or null. */
export function saverFit(native, cols, rows) {
  if (!native || !(cols >= SAVER_MIN.cols) || !(rows >= SAVER_MIN.rows)) return null;
  const nc = Math.min(native.cols, SAVER_NATIVE_MAX.cols), nr = Math.min(native.rows, SAVER_NATIVE_MAX.rows);
  const s = Math.min(1, cols / nc, (rows - SAVER_CAPTION_ROWS) / nr);
  const ac = Math.max(1, Math.floor(nc * s + 1e-9)), ar = Math.max(1, Math.floor(nr * s + 1e-9));
  const y = Math.floor((rows - (ar + SAVER_CAPTION_ROWS)) / 2) + 1;
  return { cols: ac, rows: ar, x: Math.floor((cols - ac) / 2) + 1, y, captionY: y + ar + SAVER_CAPTION_ROWS - 1 };
}

/** ms since it started -> { index, t (ms into this dragon), endsAt (elapsed ms when this dragon ends) }; null for none. */
export function saverSlot(elapsed, n, dwell = SAVER_DWELL_MS) {
  if (!(n > 0)) return null;
  const e = Math.max(0, elapsed), k = Math.floor(e / dwell);
  return { index: k % n, t: e - k * dwell, endsAt: (k + 1) * dwell };
}

/** A clip's phase t ms into its slot: take-off once, then the work loop. */
export function saverPhase(t, takeoffMs = 0) {
  return t < takeoffMs ? { phase: 'takeoff', t } : { phase: 'work', t: t - takeoffMs };
}

/** The app clock demand: every step while a clip plays, else one wake when this dragon's slot ends. */
export function saverDemand({ animating, startedAt, endsAt }) {
  return animating ? { every: STEP_MS } : { at: startedAt + endsAt + 1 };
}

/**
 * What must never be missed, as counts: approvals (the cards here, or the waiting tally when it counts more: an approval
 * from another window, or one whose card this window does not open), open asks, the open run request id.
 */
export function saverAlerts({ approvals, waiting = 0, asks, run }) {
  return { approvals: Math.max((approvals || []).length, Number(waiting) || 0), asks: (asks || []).length, run: run || null };
}

/** null = stay up; else why it ends: 'small' (under SAVER_MIN or unknown height), 'approval', 'ask', 'run'. */
export function saverExit({ cols, rows, base, cur }) {
  if (!(cols >= SAVER_MIN.cols) || !(rows >= SAVER_MIN.rows)) return 'small';
  if (cur.approvals > base.approvals) return 'approval';
  if (cur.asks > base.asks) return 'ask';
  if (cur.run && cur.run !== base.run) return 'run';
  return null;
}

/** One lab ansi row (38;2 fg and resets only) -> qart cells, padded to `width`. */
export function ansiRowToCells(line, width = 0) {
  const out = [], s = String(line ?? '');
  let rgb = null;
  for (let i = 0; i < s.length;) {
    if (s[i] === '\x1b') {
      const m = /^\x1b\[([0-9;]*)m/.exec(s.slice(i, i + 24));
      if (m) {
        const p = m[1].split(';').map(Number);
        rgb = p[0] === 38 && p[1] === 2 && p.length >= 5 ? [p[2], p[3], p[4]] : null;
        i += m[0].length; continue;
      }
    }
    const ch = String.fromCodePoint(s.codePointAt(i));
    out.push({ ch, rgb: ch === ' ' ? null : rgb, bg: null });
    i += ch.length;
  }
  while (out.length < width) out.push({ ch: ' ', rgb: null, bg: null });
  return out;
}

/** "Argus · 3 of 39 · any key returns", clipped to `width` columns. */
export function saverCaption(name, index, n, width) {
  const full = `${name} · ${index + 1} of ${n} · any key returns`;
  return full.length <= width ? full : full.slice(0, Math.max(0, width));
}

/**
 * One frame as ONE synchronized write: optional clear, each art row at its absolute position, the caption centred on
 * captionY. `frame` = { text: string[], ansi: string[] | null }; `colour` is artColour's answer.
 */
export function saverPaint({ frame, fit, colour, caption, cols, clear = false }) {
  let s = SYNC_ON + (clear ? `${RESET}\x1b[2J` : '');
  frame.text.forEach((t, k) => {
    const body = colour === 'truecolor' && frame.ansi ? frame.ansi[k] : colour === 'mono' ? t : `${PLAIN_SGR[colour] || PLAIN_SGR.basic}${t}${RESET}`;
    s += `\x1b[${fit.y + k};${fit.x}H${body}`;
  });
  const cap = String(caption || '');
  s += `\x1b[${fit.captionY};1H\x1b[2K\x1b[${fit.captionY};${Math.max(1, Math.floor((cols - cap.length) / 2) + 1)}H`;
  s += colour === 'mono' ? cap : `\x1b[1m${cap}${RESET}`;
  return s + SYNC_OFF;
}

// ---- the art (a cache for ONE viewport: a new size or dragon drops the old frames) ----------------------------------
const cache = { key: null, frame: null };
/**
 * The frame to draw for lab dragon `id` (its full-set record `rec`) t ms into its slot:
 * { frame: {text, ansi}, fit, animating, key }. `animate` false = the still (reduced motion, NO_COLOR keeps motion).
 */
export function pantheonFrame(id, rec, t, { cols, rows, colour, animate }) {
  const clips = stageClips(id);
  const native = clips ? clips.native : { cols: Math.max(0, ...rec.text.map(l => [...l].length)), rows: rec.text.length };
  const fit = saverFit(native, cols, rows);
  if (!fit) return null;
  if (clips) {
    const mode = animate ? 'animate' : 'still';
    const i = stageFrameIndex(clips.index, saverPhase(t, clips.timing.takeoffMs), mode);
    const f = stageLines(clips, i, fit.cols, fit.rows, colour === 'truecolor' ? 'truecolor' : colour === 'mono' ? 'mono' : 'plain');
    return { frame: f, fit, animating: mode === 'animate' && Boolean(clips.index.work || clips.index.takeoff), key: `${id}|${i}` };
  }
  const key = `${id}|still|${fit.cols}x${fit.rows}|${colour}`;
  if (cache.key !== key) {
    const cells = rec.ansi.map(l => ansiRowToCells(l, native.cols));
    const scaled = scaleCells(cells, 'braille', fit.cols, fit.rows);
    cache.key = key;
    cache.frame = { text: scaled.map(r => r.map(c => c.ch).join('')), ansi: colour === 'truecolor' ? cellsToAnsi(scaled) : null };
  }
  return { frame: cache.frame, fit, animating: false, key: `${id}|still` };
}
