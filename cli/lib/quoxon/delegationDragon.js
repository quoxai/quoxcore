/**
 * Owner 2026-11-08: with dragons on, CommanderQ handing a turn to a specialist shows a STATIC dragon (the agent's own pantheon companion from the dragon lab) in the chat
 * stream, above the delegation row, with one line naming the hand-off. No animation and no timers: the art is drawn once
 * with the row. Dragons off (the /dragon companion setting, or lite mode) changes nothing.
 * The decision is stamped on the tool.started event when it arrives (markDelegationDragon) so a row printed once keeps
 * its dragon, and the pure reducer never reads settings.
 */
import React from 'react';
import { Box, Text } from 'ink';
import { companionMode, motionPolicy, dragonForAgent } from '../dragon/select.js';
import { artColour } from '../dragon/colour.js';
import { DELEGATION_DRAGONS } from './delegationDragonArt.js';
import { c } from './theme.js';

const h = React.createElement;

/** Below this many columns the art is dropped; the hand-off line stays. */
export const DRAGON_ART_MIN_COLS = 40;

/**
 * The dragon drawn for a hand-off: the agent's own pantheon companion from the dragon lab (still, resting pose, baked by
 * scripts/bake-delegation-dragons.mjs), matched on the registry id first and the display name second. An agent with no
 * companion of its own gets the classic Quox Q dragon, the head of the pantheon.
 */
export function delegationDragonArt(agentId, agentName) {
  const id = dragonForAgent(agentId) || dragonForAgent(agentName);
  return DELEGATION_DRAGONS[id] || DELEGATION_DRAGONS.q;
}

/** Dragons on = the companion mode is on or greeting, and decoration is not off (lite or a dumb terminal). Same rule as /detach's greeting. */
export function delegationDragonOn(settings = {}, env = process.env) {
  return companionMode(settings, env) !== 'off' && !motionPolicy(env).off;
}

/** A delegate_to_agent tool.started action gains ev.dragon when dragons are on. Anything else comes back as the same object. */
export function markDelegationDragon(a, on) {
  if (!on || a?.type !== 'event' || a.ev?.type !== 'tool.started' || a.ev.tool !== 'delegate_to_agent') return a;
  return { ...a, ev: { ...a.ev, dragon: true } };
}

/** The lines a marked delegation row draws above itself: art (when it fits), then the hand-off line. [] = none. */
export function delegationDragonLines(b, cols) {
  if (!b?.dragon || !b.agentName) return [];
  const d = delegationDragonArt(b.agentId, b.agentName);
  const art = cols >= DRAGON_ART_MIN_COLS ? d.text.map((text, i) => ({ text, ansi: d.ansi[i], art: true })) : [];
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
