// APPROVAL-BURST (owner 2026-10-28; 2026-10-27 09:53 VIGIL filed nine wire_alerts approvals in a minute as nine cards).
// 2+ pending approvals from the same agent for the same tool, arriving within 5 minutes of each other, are ONE card.
// A destructive, risky, privileged or step-up item is NEVER part of a batch: it keeps its own card and its own confirm.
// Pure helpers; app.js owns the keys and the calls.
import { describeInboxItem } from './events.js';
import { isDestructive } from './destructive.js';
import { heldReason } from './bulkRisk.js';

/** Tools that restart, reboot, run commands or change a running system: one keypress must never do that on several hosts. */
export const DISRUPTIVE_TOOL = /(^|_|\.)(restart|reboot|shutdown|poweroff|stop|kill|exec|shell|run_command|ssh|deploy|rollback|migrate|upgrade)(_|\.|$)/i;
export const isDisruptiveTool = (tool) => DISRUPTIVE_TOOL.test(String(tool ?? '').trim());
const flagged = (o) => Boolean(o && o.disruptive === true);
/** True when the server marks the item disruptive, else when its tool name matches the list. */
export function isDisruptive(it) {
  const p = it?.payload || {}; const c = p.approval_context || {};
  return flagged(it) || flagged(p) || flagged(c) || flagged(c.method) || flagged(p.what) || isDisruptiveTool(describeInboxItem(it).tool);
}

export const BATCH_WINDOW_MS = 5 * 60 * 1000;
export const BATCH_MAX_LINES = 8;

const ms = (v) => { const t = Date.parse(String(v ?? '').includes('T') || !v ? v : `${String(v).replace(' ', 'T')}Z`); return Number.isFinite(t) ? t : null; };
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t; };
const key = (agent, tool) => `${String(agent).trim().toLowerCase()}\u0000${String(tool).trim().toLowerCase()}`;

/** Chain by time: the members of `list` ({ t }) whose gaps to a neighbour inside the chain are <= window, starting from `from`. */
function chainFrom(list, from, window) {
  const sorted = [...list].sort((a, b) => a.t - b.t);
  const at = sorted.indexOf(from); if (at < 0) return [from];
  let lo = at; let hi = at;
  while (lo > 0 && sorted[lo].t - sorted[lo - 1].t <= window) lo--;
  while (hi < sorted.length - 1 && sorted[hi + 1].t - sorted[hi].t <= window) hi++;
  return sorted.slice(lo, hi + 1);
}

/** What the owner sees on a card of the batch: the item's target, else what it is, else a short id. */
export const batchLabel = (c) => String(c.target || c.what || String(c.inboxItemId || c.callId || 'item').slice(0, 8)).replace(/\s+/g, ' ').trim(); // NO-TRUNCATE: the item whole; the card wraps it

// ---- cards (the live approval queue) ---------------------------------------------------------
const cardTime = (c) => ms(c.askedAt) ?? c.shownAt ?? 0;
const cardAgent = (c) => c.askedBy || null;
const cardHeld = (c) => Boolean(c.destructive) || Boolean(c.privileged) || Boolean(c.undescribable) || Boolean(c.plan) || Boolean(c.held) || Boolean(c.disruptive) || isDisruptiveTool(c.tool) || /high|critical/i.test(String(c.risk || ''));
const cardBatchable = (c) => Boolean(c && c.inboxItemId && c.tool && cardAgent(c) && !cardHeld(c));

/**
 * The batch the head card belongs to, or null (a lone card). `cards` is the queue in the order shown.
 * -> { head, agent, tool, cards, heldDeletes, heldOther }. heldDeletes / heldOther count the same agent's destructive
 * and other risky cards inside the same window: they are NOT in `cards` and keep their own card.
 * `hold(card)` (quox#2263): true for a card that would hide part of its command; it is never in the batch, so one y
 * never approves lines nobody saw, and it is counted in heldHidden.
 */
export function batchFor(cards, head, { hold = null } = {}) {
  const hidden = (c) => Boolean(hold && hold(c));
  const ok = (c) => cardBatchable(c) && !hidden(c);
  if (!ok(head)) return null;
  const k = key(cardAgent(head), head.tool);
  const mates = cards.filter(c => ok(c) && key(cardAgent(c), c.tool) === k).map(c => ({ c, t: cardTime(c) }));
  const me = mates.find(m => m.c === head) || mates.find(m => m.c.callId === head.callId);
  if (!me) return null;
  const chain = chainFrom(mates, me, BATCH_WINDOW_MS);
  if (chain.length < 2) return null;
  const members = chain.map(m => m.c);
  const lo = chain[0].t - BATCH_WINDOW_MS; const hi = chain[chain.length - 1].t + BATCH_WINDOW_MS;
  const held = cards.filter(c => c !== head && !members.includes(c) && cardAgent(c) && String(cardAgent(c)).trim().toLowerCase() === String(cardAgent(head)).trim().toLowerCase() && (cardHeld(c) || hidden(c)) && cardTime(c) >= lo && cardTime(c) <= hi);
  const cut = held.filter(c => !cardHeld(c));
  return { head, agent: cardAgent(head), tool: head.tool, cards: members, heldDeletes: held.filter(c => c.destructive).length, heldOther: held.filter(c => !c.destructive && cardHeld(c)).length, heldHidden: cut.length };
}

/** The card's text: title, the item lines (at most 8, then "+K more"), the held-back note and the footer. */
export function batchModel(b) {
  const n = b.cards.length;
  const lines = b.cards.slice(0, BATCH_MAX_LINES).map(batchLabel);
  const more = n - lines.length;
  const notes = [];
  if (b.heldDeletes) notes.push(`+${b.heldDeletes} delete${b.heldDeletes === 1 ? '' : 's'} held for you one by one`);
  if (b.heldOther) notes.push(`+${b.heldOther} held for you one by one (risky)`);
  if (b.heldHidden) notes.push(`+${b.heldHidden} held for you one by one (too long to show here, v shows all of it)`);
  return { n, title: `⚠ ${b.agent} wants to run ${b.tool} on ${n} items`, lines, more: more > 0 ? `+${more} more · p to see all` : null, notes, keys: `y approve all ${n} · n deny all ${n} · p pick one by one · Tab later` };
}

// ---- raw inbox items (the arrival bar) -------------------------------------------------------
const isApproval = (it) => Boolean(it?.payload?.approval_context) && it?.payload?.type !== 'decision';
const itemInfo = (it) => { const d = describeInboxItem(it); return { agent: d.by, tool: d.tool }; };
const itemBatchable = (it) => { if (!isApproval(it)) return false; const i = itemInfo(it); return Boolean(i.agent && i.tool) && !isDestructive(it) && !isDisruptive(it) && heldReason(it) === null && !/high|critical/i.test(String(it.payload?.approval_context?.risk || '')); };

/**
 * Raw approval items grouped into bursts: [{ agent, tool, items }] for each run of 2+ from one agent and tool inside the window.
 * Held, destructive and non-approval items are never in a burst.
 */
export function bursts(items) {
  const by = new Map();
  for (const it of items || []) {
    if (!itemBatchable(it)) continue;
    const i = itemInfo(it); const k = key(i.agent, i.tool);
    (by.get(k) || by.set(k, []).get(k)).push({ it, t: ms(it.created_at ?? it.createdAt) ?? 0, agent: i.agent, tool: i.tool });
  }
  const out = [];
  for (const list of by.values()) {
    const seen = new Set();
    for (const m of [...list].sort((a, b) => a.t - b.t)) {
      if (seen.has(m)) continue;
      const chain = chainFrom(list, m, BATCH_WINDOW_MS); chain.forEach(x => seen.add(x));
      if (chain.length >= 2) out.push({ agent: m.agent, tool: m.tool, items: chain.map(x => x.it) });
    }
  }
  return out;
}

/** The one arrival line for a burst. */
export const burstLine = (b) => `📨 ${clip(b.agent, 30)}: ${b.items.length} ${clip(b.tool, 40)} waiting · /approvals`;

/** Arrival lines for fresh items: a burst collapses into one line, everything else keeps its own (`lineOf(item)`). */
export function collapseArrivals(items, numOf, lineOf = null) {
  const bs = bursts(items); const inBurst = new Map();
  bs.forEach(b => b.items.forEach(it => inBurst.set(it, b)));
  const out = []; const done = new Set();
  for (const it of items || []) {
    const b = inBurst.get(it);
    if (!b) { out.push(lineOf ? lineOf(it, numOf(it)) : `📨 ${clip(it.title || it.kind || 'untitled', 70)} · /inbox${numOf(it) ? ` ${numOf(it)}` : ''}`); continue; }
    if (done.has(b)) continue; done.add(b); out.push(burstLine(b));
  }
  return out;
}
