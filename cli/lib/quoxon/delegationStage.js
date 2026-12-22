/**
 * DRAGONS (owner 2026-12-18): the animated delegation stage. When CommanderQ hands a turn to a specialist that has baked
 * clips, the specialist's dragon plays in the Ink LIVE region for as long as the real delegation runs:
 *   tool.started -> TAKEOFF, still running -> WORK (loops), the matching completion (any status) -> LAND, then gone.
 * Design (quoxai/chatgpt-uploads#18, ChatGPT's recommendation, owner's 17:26 revision):
 *   - Ink is the only screen writer. No alternate screen, no cursor moves, no DEC 2026: the stage is fixed-size rows of text.
 *   - The stage is NOT the delegation row. The row (and scrollback) keeps the one-line hand-off; the committed banner is
 *     never animated. One stage at a time: the newest delegation takes it, every row keeps its own real status.
 *   - The stage's height is counted in the live region (app.js liveRegion), so it never pushes the composer or an approval
 *     off screen; a taller chrome (an approval card) shrinks the art, and too little room drops it.
 *   - Animation is a passenger: the job never waits on it. A fast job skips the takeoff; missing clips are the still.
 *   - Time is the shared playhead's step (STEP_MS, up to 12 fps; measured about 6 fps in the TUI on 2026-12-18, the app's own
 *     write rate without the stage was about 6.7/s): frame picked from elapsed time, the last frame held, never queued.
 *   - Clips are baked at the lab's native size at build time (scripts/bake-delegation-clips.mjs, lossless pack); at runtime
 *     they are box-averaged down to the room after chrome (dragonScale.js), once per frame per viewport, never upscaled.
 *   - Not a terminal, CI, dragons off, lite or TERM=dumb: no stage (plain hand-off line, no escapes). Reduced motion: a still.
 *     NO_COLOR: the mono braille silhouette. Terminals not known to draw truecolor: plain violet glyphs (colour.js rule).
 *   - Resize: a SHRINK below the current fit drops the stage in the same render (stageShrinkHold, app.js) for
 *     RESIZE_DEBOUNCE_MS; then a still at the new fit, then play. Old-size frames are dropped.
 *   - Any failure in here draws nothing and warns once; it never fails the job.
 */
import { readFileSync } from 'node:fs';
import React from 'react';
import { Box, Text } from 'ink';
import { STEP_MS } from '../dragon/frames.js';
import { artColour } from '../dragon/colour.js';
import { dragonForAgent } from '../dragon/select.js';
import { cellsToAnsi } from '../../vendor/dragonlab/vendor/quox-dragon/qart.js';
import { DRAGON_ART_ROWS_RESERVE, DRAGON_ART_MIN_COLS } from './delegationDragon.js';
import { decodeClipPack } from './dragonClipPack.js';
import { scaleCells } from './dragonScale.js';
import { useFrame } from './motion/frame.js';
import { c } from './theme.js';

const h = React.createElement;

/** Under this many terminal columns there is never art (the same floor as the still hand-off dragon). */
export const STAGE_MIN_TERM_COLS = DRAGON_ART_MIN_COLS;
/** Usable art (after chrome) below which nothing is drawn, and from which it animates. Between the two: a still. */
export const STAGE_STILL_MIN = Object.freeze({ cols: 36, rows: 10 });
export const STAGE_ANIMATE_MIN = Object.freeze({ cols: 64, rows: 19 });
/** The stage is indented like the hand-off line (paddingLeft 2). */
export const STAGE_PAD_COLS = 2;
/** A character with no landing clip holds its still this long after the delegation returns, then the stage leaves. */
export const LAND_STILL_MS = 1000;
export const RESIZE_DEBOUNCE_MS = 100;
export const RESUME_STILL_MS = 250;
export const STAGE_IDLE = Object.freeze({ id: null });

/**
 * Characters with baked clips (phase 1: Argus only). No lab dragon has take-off or landing clips yet, so take-off is the
 * lab's approved 'attach' entrance ('Acknowledge', played forwards, never reversed) and work is the approved working power
 * ('sweep'); landing has no clip, so it is the still. The bake script reads this table.
 */
export const STAGE_CLIPS = Object.freeze({
  argus: Object.freeze({ file: 'argus.qdc', takeoff: 'attach', work: 'sweep', land: null, still: 'idle' }),
});

/** With the stage up the live region shows its latest lines under one '⋮ latest lines' cap row (app.js liveRegion). */
export const STAGE_CAP_ROWS = 1;
/**
 * Rows the stage leaves for everything else: the measured reserve (DRAGON_ART_ROWS_RESERVE: chrome, hand-off line, delegation
 * row, slack), or the measured chrome + 4 when it is taller, plus the cap row, so the hand-off line and the delegation row
 * stay on screen under the cap while the stage plays.
 */
export function stageReserve(chromeH) {
  return Math.max(DRAGON_ART_ROWS_RESERVE, Number.isFinite(chromeH) ? chromeH + 4 : 0) + STAGE_CAP_ROWS;
}

/**
 * Pure planner: { mode: 'none' | 'still' | 'animate', cols, rows }. Fits BOTH dimensions after chrome, keeps the art's aspect
 * (one scale for both axes), caps at the native size. Unknown terminal height is 'none' (never guess a height).
 */
export function stagePlan({ tty, on, reduced = false, native, reserve = DRAGON_ART_ROWS_RESERVE, cols, rows }) {
  const none = { mode: 'none', cols: 0, rows: 0 };
  if (!tty || !on || !native || !(cols >= STAGE_MIN_TERM_COLS) || !(rows > 0)) return none;
  const w = cols - STAGE_PAD_COLS, hh = rows - reserve;
  const s = Math.min(1, w / native.cols, hh / native.rows);
  if (!(s > 0)) return none;
  const ac = Math.floor(native.cols * s + 1e-9), ar = Math.floor(native.rows * s + 1e-9);
  if (ac < STAGE_STILL_MIN.cols || ar < STAGE_STILL_MIN.rows) return none;
  const mode = !reduced && ac >= STAGE_ANIMATE_MIN.cols && ar >= STAGE_ANIMATE_MIN.rows ? 'animate' : 'still';
  return { mode, cols: ac, rows: ar };
}

// ---- lifecycle (pure) ----------------------------------------------------------------------------------------------
/** A delegation started: it takes the stage (the newest one always wins). */
export function stageStart(st, { id, agentId }, now) {
  return { id, agentId, startedAt: now, endedAt: null, status: null };
}
/** The matching delegation returned (any status: returned is not succeeded). Anything else is ignored. */
export function stageEnd(st, { id, status }, now) {
  if (!st?.id || st.id !== id || st.endedAt != null) return st;
  return { ...st, endedAt: now, status: status || 'returned' };
}
/** Reconcile with the live rows: a row that settled (or left the live region) ends the stage; a finished land clears it. */
export function stageSync(st, blocks, now, landMs = LAND_STILL_MS) {
  if (!st?.id) return st;
  if (st.endedAt != null) return now - st.endedAt >= landMs ? STAGE_IDLE : st;
  const row = (blocks || []).find(b => b.kind === 'tool' && b.callId === st.id);
  if (!row) return stageEnd(st, { id: st.id, status: 'returned' }, now);
  return row.status === 'running' ? st : stageEnd(st, { id: st.id, status: row.status }, now);
}
/** { phase: 'none' | 'takeoff' | 'work' | 'land' | 'done', t } where t is ms into that phase. */
export function stagePhase(st, now, { takeoffMs = 0, landMs = LAND_STILL_MS } = {}) {
  if (!st?.id) return { phase: 'none', t: 0 };
  if (st.endedAt != null) { const t = now - st.endedAt; return t >= landMs ? { phase: 'done', t } : { phase: 'land', t }; }
  const el = Math.max(0, now - st.startedAt);
  return el < takeoffMs ? { phase: 'takeoff', t: el } : { phase: 'work', t: el - takeoffMs };
}
/** Which baked frame to draw. `index` = { still, takeoff: {start,count}|null, work, land }. Missing clip or still mode: the still. */
export function stageFrameIndex(index, ph, mode) {
  if (mode !== 'animate') return index.still;
  const clip = index[ph.phase];
  if (!clip) return index.still;
  const step = Math.floor(Math.max(0, ph.t) / STEP_MS);
  return clip.start + (ph.phase === 'work' ? step % clip.count : Math.min(clip.count - 1, step));
}
/** After a resize: 'suspend' (draw blank rows) for the debounce, then a 'still' at the new fit, then 'play'. */
export function resizeGate(changedAt, now) {
  if (changedAt == null) return 'play';
  const el = now - changedAt;
  return el < RESIZE_DEBOUNCE_MS ? 'suspend' : el < RESIZE_DEBOUNCE_MS + RESUME_STILL_MS ? 'still' : 'play';
}
/** 'truecolor' (the lab colours), 'mono' (NO_COLOR: silhouette, no codes), 'plain' (violet through Ink's own colour level). */
export function stageColour(env = process.env) {
  const a = artColour(env);
  return a === 'truecolor' ? 'truecolor' : a === 'mono' ? 'mono' : 'plain';
}

/**
 * VULCAN hold 1 (2026-12-18): a resize that makes the plan smaller in either dimension (or none) hides the stage in that
 * same render and for RESIZE_DEBOUNCE_MS after the last shrink, so Ink never repaints a frame taller or wider than the
 * new screen. `h` = { fit, holdUntil } from the previous render -> { fit, holdUntil, hidden }. A grow never hides.
 */
export function stageShrinkHold(h, plan, now) {
  const fit = h?.fit || null, p = plan || { mode: 'none', cols: 0, rows: 0 };
  const smaller = Boolean(fit) && (p.mode === 'none' || p.cols < fit.cols || p.rows < fit.rows);
  const holdUntil = smaller ? now + RESIZE_DEBOUNCE_MS : (h?.holdUntil || 0);
  return { fit: { cols: p.cols, rows: p.rows }, holdUntil, hidden: now < holdUntil };
}

// ---- event plumbing (pure) -------------------------------------------------------------------------------------------
const agentOf = (ev) => ev.agent_id || (String(ev.summary || '').match(/\bagent_id=(\S+)/) || [])[1] || null;
/** The stage character for an agent, or null (only characters with baked clips have one). */
export function stageCharacter(agentId, agentName) {
  const id = dragonForAgent(agentId) || dragonForAgent(agentName);
  return id && Object.hasOwn(STAGE_CLIPS, id) ? id : null;
}
/**
 * A dragon-marked delegate_to_agent tool.started gains ev.dragonStage = <character> when that character has clips and the
 * stage fits now (`planFor(character).mode !== 'none'`). The row then draws only its hand-off line; the stage draws the art.
 */
export function markDelegationStage(a, planFor) {
  const ev = a?.ev;
  if (a?.type !== 'event' || ev?.type !== 'tool.started' || ev.tool !== 'delegate_to_agent' || ev.dragon !== true) return a;
  const ch = stageCharacter(agentOf(ev), ev.agent_name);
  if (!ch || !stageClips(ch) || planFor(ch).mode === 'none') return a;
  return { ...a, ev: { ...ev, dragonStage: ch } };
}
/** Fold a stream action into the stage state: a stage-marked start takes the stage, its own finish lands it. */
export function stageTap(st, a, now) {
  const ev = a?.ev;
  if (a?.type !== 'event' || !ev) return st;
  if (ev.type === 'tool.started' && ev.dragonStage) return stageStart(st, { id: ev.call_id, agentId: ev.dragonStage }, now);
  if (ev.type === 'tool.finished' && st?.id && ev.call_id === st.id && ev.status !== 'running') return stageEnd(st, { id: ev.call_id, status: ev.status }, now);
  return st;
}

// ---- the baked clips (lazy, sync, once per character) ----------------------------------------------------------------
const loaded = new Map();
let warned = false;
const warnOnce = (m) => { if (!warned) { warned = true; process.emitWarning?.(`delegation stage: ${m}`); } };
/**
 * The character's pack, decoded once on its first delegation (never at CLI startup): { pack, native, kind, index, timing }.
 * null when there are no clips or the file cannot be read (the hand-off falls back to the still dragon then).
 */
export function stageClips(id) {
  if (!Object.hasOwn(STAGE_CLIPS, id)) return null;
  if (!loaded.has(id)) {
    try {
      const pack = decodeClipPack(readFileSync(new URL(`./delegationDragonClips/${STAGE_CLIPS[id].file}`, import.meta.url)));
      const m = pack.meta;
      const index = { still: m.clips.still.start, takeoff: m.clips.takeoff || null, work: m.clips.work || null, land: m.clips.land || null };
      loaded.set(id, { pack, native: { cols: m.cols, rows: m.rows }, kind: m.kind, index, timing: { takeoffMs: index.takeoff ? index.takeoff.count * STEP_MS : 0, landMs: index.land ? index.land.count * STEP_MS : LAND_STILL_MS }, frames: new Map(), viewport: null });
    } catch (e) { loaded.set(id, null); warnOnce(`${id} clips unreadable, using the still dragon (${e.message})`); }
  }
  return loaded.get(id);
}

/** Frame i at cols x rows in this colour mode: { text, ansi }[] rows. Cached for ONE viewport; a new size drops the old frames. */
export function stageLines(clips, i, cols, rows, colour) {
  const vp = `${cols}x${rows}|${colour}`;
  if (clips.viewport !== vp) { clips.frames.clear(); clips.viewport = vp; }
  let f = clips.frames.get(i);
  if (!f) {
    const cells = scaleCells(clips.pack.cells(i), clips.kind, cols, rows);
    const text = cells.map(r => r.map(x => x.ch).join(''));
    f = { text, ansi: colour === 'truecolor' ? cellsToAnsi(cells) : null };
    clips.frames.set(i, f);
  }
  return f;
}

/**
 * The stage. `st` is the app's stage state, `plan` the stagePlan for this render (the app subtracts plan.rows from the live
 * region). Re-renders itself on the shared clock; its height is plan.rows for the whole viewport, whatever the phase.
 */
export function DragonDelegationStage({ st, plan, env = process.env }) {
  const now = useFrame();
  const dims = React.useRef(null);
  try {
    if (!st?.id || !plan || plan.mode === 'none') return null;
    const clips = stageClips(st.agentId);
    if (!clips) return null;
    const ph = stagePhase(st, now, clips.timing);
    if (ph.phase === 'none' || ph.phase === 'done') return null;
    const key = `${plan.cols}x${plan.rows}`;
    if (!dims.current) dims.current = { key, changedAt: null };
    else if (dims.current.key !== key) dims.current = { key, changedAt: now };
    const gate = resizeGate(dims.current.changedAt, now);
    if (gate === 'suspend') return h(Box, { height: plan.rows, flexShrink: 0 });
    const colour = stageColour(env);
    const f = stageLines(clips, stageFrameIndex(clips.index, ph, gate === 'still' ? 'still' : plan.mode), plan.cols, plan.rows, colour);
    return h(Box, { flexDirection: 'column', paddingLeft: STAGE_PAD_COLS, height: plan.rows, flexShrink: 0 },
      ...f.text.map((t, k) => (f.ansi
        ? h(Text, { key: k, wrap: 'truncate-end' }, f.ansi[k])
        : h(Text, { key: k, wrap: 'truncate-end', color: colour === 'plain' ? c('violet') : undefined }, t))));
  } catch (e) {
    warnOnce(`stage skipped (${e.message})`);
    return null;
  }
}
