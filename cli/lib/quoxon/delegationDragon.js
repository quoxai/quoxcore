/**
 * Owner 2026-11-08: with dragons on, CommanderQ handing a turn to a specialist shows a STATIC dragon (the agent's own pantheon companion from the dragon lab) in the chat
 * stream, above the delegation row, with one line naming the hand-off. No animation and no timers: the art is drawn once
 * with the row. Dragons off (the /dragon companion setting, or lite mode) changes nothing.
 * The decision is stamped on the tool.started event when it arrives (markDelegationDragon) so a row printed once keeps
 * its dragon, and the pure reducer never reads settings.
 */
import { readFileSync } from 'node:fs';
import React from 'react';
import { Box, Text } from 'ink';
import { companionMode, motionPolicy, dragonForAgent } from '../dragon/select.js';
import { artColour } from '../dragon/colour.js';
import { DELEGATION_DRAGONS } from './delegationDragonArt.js';
import { DELEGATION_DRAGONS_LARGE } from './delegationDragonArtLarge.js';
import { c } from './theme.js';

const h = React.createElement;

/** Below this many columns the art is dropped; the hand-off line stays. */
export const DRAGON_ART_MIN_COLS = 40;
/** Wider than 80 columns the dragon is drawn at twice the size (owner 2026-12-17, quox#2249: the small one read too small). */
export const DRAGON_ART_LARGE_MIN_COLS = 81;
/** From 120 columns the dragon is drawn at the dragon lab's own full size, 120x36 (owner 2026-12-18: "the delegation dragons are still
 * small! Use full size, no point otherwise. Just losing details."). The widest full dragon is 118 columns, plus the 2-column indent. */
export const DRAGON_ART_FULL_MIN_COLS = 120;
/**
 * Rows a hand-off needs beyond the art, MEASURED (2026-12-18, VULCAN review): the busy chrome under the live region renders 7 rows
 * (Working line, blank, 3-row composer, 2-row status line, at 200 cols), the hand-off adds 2 (its line and the delegation row), and
 * the live region is capped at rows - chromeH - 2 (app.js liveRegion, app.js:8166). 7 + 2 + 2 = 11. The delegation row stays in that
 * live region while it runs, so a taller dragon shows only its latest lines until it settles to Static.
 */
export const DRAGON_ART_ROWS_RESERVE = 11;
/** The full size is used only when its tallest dragon (36 rows) plus the reserve fits: 47 rows. Large and small keep the cols-only rule. */
export const DRAGON_ART_FULL_MIN_ROWS = 36 + DRAGON_ART_ROWS_RESERVE;

/**
 * Which baked set a hand-off draws: the largest that fits. 'full' (120x36) from 120 columns and 47 rows, 'large' (72x20) from
 * 81 columns (columns only, as before the full set), 'small' (36x10) from 40 columns, null below that (no art).
 * Unknown rows (not a TTY, or a test with no screen) put no limit on height; the column rule alone decides.
 */
export function delegationDragonSize(cols, rows) {
  if (!(cols >= DRAGON_ART_MIN_COLS)) return null;
  if (cols >= DRAGON_ART_FULL_MIN_COLS && (!Number.isFinite(rows) || rows >= DRAGON_ART_FULL_MIN_ROWS)) return 'full';
  if (cols >= DRAGON_ART_LARGE_MIN_COLS) return 'large';
  return 'small';
}

/** The full set is ~700 KB of baked art: read once, the first time a terminal fits it, so CLI startup never pays for it. */
let full = null;
export function delegationDragonsFull() {
  if (full === null) {
    try { full = Object.freeze(JSON.parse(readFileSync(new URL('./delegationDragonArtFull.json', import.meta.url), 'utf8'))); }
    catch (e) { full = false; process.emitWarning?.(`delegation dragons: full-size art unreadable, drawing the large set (${e.message})`); }
  }
  return full || null;
}

/**
 * The dragon drawn for a hand-off: the agent's own pantheon companion from the dragon lab (still, resting pose, baked by
 * scripts/bake-delegation-dragons.mjs), matched on the registry id first and the display name second. An agent with no
 * companion of its own gets the classic Quox Q dragon, the head of the pantheon.
 */
export function delegationDragonArt(agentId, agentName, { large = false, size = large ? 'large' : 'small' } = {}) {
  const id = dragonForAgent(agentId) || dragonForAgent(agentName);
  const set = (size === 'full' && delegationDragonsFull()) || (size === 'full' || size === 'large' ? DELEGATION_DRAGONS_LARGE : DELEGATION_DRAGONS);
  return set[id] || set.q;
}

/** Dragons on = the companion mode is on or greeting, and decoration is not off (lite or a dumb terminal). Same rule as /detach's greeting. */
export function delegationDragonOn(settings = {}, env = process.env) {
  return companionMode(settings, env) !== 'off' && !motionPolicy(env).off;
}

/**
 * A delegate_to_agent tool.started action gains ev.dragon when dragons are on, and ev.dragonRows (the terminal's height then, when
 * known) so the size picked for it never changes under a row already drawn. Anything else comes back as the same object.
 */
export function markDelegationDragon(a, on, rows) {
  if (!on || a?.type !== 'event' || a.ev?.type !== 'tool.started' || a.ev.tool !== 'delegate_to_agent') return a;
  return { ...a, ev: { ...a.ev, dragon: true, ...(Number.isFinite(rows) && rows > 0 ? { dragonRows: rows } : {}) } };
}

/** The lines a marked delegation row draws above itself: art at the largest size that fits (delegationDragonSize), then the hand-off line. [] = none. */
export function delegationDragonLines(b, cols, rows = b?.dragonRows) {
  if (!b?.dragon || !b.agentName) return [];
  // An animated stage owns this hand-off's art (delegationStage.js): the row, live and in scrollback, keeps the hand-off line only.
  if (b.stage) return [{ text: `\u{1F409} CommanderQ hands this to ${b.agentName}`, art: false }];
  const size = delegationDragonSize(cols, rows);
  const d = size && delegationDragonArt(b.agentId, b.agentName, { size });
  const art = d ? d.text.map((text, i) => ({ text, ansi: d.ansi[i], art: true })) : [];
  return [...art, { text: `\u{1F409} CommanderQ hands this to ${b.agentName}`, art: false }];
}

/** Art rows keep the lab's own colours where the terminal draws truecolor (the same rule as the companion, colour.js); elsewhere plain violet. */
export function DelegationDragon({ b, cols, env = process.env }) {
  const lines = delegationDragonLines(b, cols);
  if (!lines.length) return null;
  const tc = artColour(env) === 'truecolor';
  return h(Box, { flexDirection: 'column', paddingLeft: 2 },
    ...lines.map((l, i) => l.art && tc
      ? h(Text, { key: i, wrap: 'truncate-end' }, l.ansi)
      : h(Text, { key: i, wrap: 'truncate-end', color: c(l.art ? 'violet' : 'text'), bold: !l.art }, l.text)));
}
