// APPROVALS-AUTO (owner 2026-11-06: "just make approvals pop up, i am tired of opening them"): pure rules for opening a
// newly arrived approval or decision BY ITSELF as the /approvals walkthrough card. It only ever OPENS a card; it never
// answers one. Keystrokes are never stolen: a draft in the box, typing in the last TYPING_PAUSE_MS, a streaming turn or
// another ask on screen holds it, and it opens at the next idle point. A walkthrough already open simply gains the card.
import { matchesAgent } from './approvalsView.js';

export const TYPING_PAUSE_MS = 2000;
/** How long after a "N more arrived" notice a bare y/n still belongs to the card, not the chat. */
export const STRAY_WINDOW_MS = 30000;

/** The /approvals auto setting: ON unless the profile explicitly says false. */
export const autoOn = (settings) => !(settings && settings.approvalsAuto === false);

const keyOf = (orgId, id) => `${orgId || ''}|${id}`;

/** @returns {{ enabled: boolean, seen: Set<string>, seeded: Set<string>, queue: object[] }} */
export function createAutoOpen({ enabled = true } = {}) {
  return { enabled, seen: new Set(), seeded: new Set(), queue: [] };
}

/**
 * One poll of open items for one org (orgId null = the window's own org). The first read of each org only seeds what was
 * already waiting (nothing pops at launch). New ids queue once; ids in skipIds (shown inline as this conversation's card,
 * or answered here) never queue; a queued item the server no longer lists leaves the queue. While switched off, arrivals
 * are marked seen so turning it on never replays them.
 * Cross-org items carry __orgId and __orgName. seed overrides the first-read rule (false: queue even on a first read).
 */
export function noteArrivals(st, items, { skipIds = null, orgId = null, orgName = null, seed = null } = {}) {
  const list = (Array.isArray(items) ? items : []).filter((x) => x && x.id);
  const org = orgId || '';
  const first = seed === null ? !st.seeded.has(org) : Boolean(seed); // seed:false = an org first read after launch: what it has is new
  st.seeded.add(org);
  const live = new Set(list.map((x) => keyOf(orgId, x.id)));
  st.queue = st.queue.filter((x) => (x.__orgId || '') !== org || live.has(keyOf(orgId, x.id)));
  const added = [];
  for (const it of list) {
    const k = keyOf(orgId, it.id);
    if (st.seen.has(k)) continue;
    st.seen.add(k);
    if (first || !st.enabled || (skipIds && skipIds.has(it.id))) continue;
    const item = orgId ? { ...it, __orgId: orgId, __orgName: orgName || orgId } : it;
    st.queue.push(item); added.push(item);
  }
  return { added };
}

/**
 * Whether to open now: 'open' | 'join' (a walk is on screen: append, its own order shows it) | 'wait-draft' |
 * 'wait-typing' | 'wait-turn' | 'wait-ask' | null (nothing queued, or switched off).
 */
export function openDecision(st, { draft = '', lastKeyAt = 0, now = Date.now(), streaming = false, walkOpen = false, askOpen = false } = {}) {
  if (!st.enabled || !st.queue.length) return null;
  if (walkOpen) return 'join';
  if (String(draft || '') !== '') return 'wait-draft';
  if (now - (lastKeyAt || 0) < TYPING_PAUSE_MS) return 'wait-typing';
  if (streaming) return 'wait-turn';
  if (askOpen) return 'wait-ask';
  return 'open';
}

/** Hands the queued items over once. */
export function takeQueue(st) { const q = st.queue; st.queue = []; return q; }

/**
 * A submitted line that is a bare yes/no while a card is queued (or just after a "more arrived" notice) belongs to that
 * card: the caller opens the card and keeps the key for it. Never chat.
 */
export function strayAnswer(text, { queued = 0, walkOpen = false, noticeAt = 0, now = Date.now() } = {}) {
  if (walkOpen) return false;
  if (!/^(y|n|yes|no)$/i.test(String(text ?? '').trim())) return false;
  return queued > 0 || (noticeAt > 0 && now - noticeAt < STRAY_WINDOW_MS);
}

export const APPROVALS_OPTIONS = 'help, walkthrough, N, mine, agents, old, <agent name>, auto on|off';

/** /approvals arguments -> { kind: list|help|walkthrough|detail|filter|auto|unknown }. An unknown word says so, never lists. */
export function parseApprovalsArg(arg, { items = [] } = {}) {
  const t = String(arg ?? '').trim();
  if (!t) return { kind: 'list' };
  if (/^help$/i.test(t)) return { kind: 'help' };
  if (/^walkthrough$/i.test(t)) return { kind: 'walkthrough' };
  if (/^\d+$/.test(t)) return { kind: 'detail', n: Number(t) };
  const m = /^auto(?:\s+(\S+))?$/i.exec(t);
  if (m) {
    if (!m[1]) return { kind: 'auto', set: null };
    if (/^on$/i.test(m[1])) return { kind: 'auto', set: true };
    if (/^off$/i.test(m[1])) return { kind: 'auto', set: false };
    return { kind: 'unknown', word: t };
  }
  const k = t.toLowerCase();
  if (k === 'mine' || k === 'agents' || k === 'old') return { kind: 'filter', f: k };
  if ((items || []).some((it) => matchesAgent(it, t))) return { kind: 'filter', f: t };
  return { kind: 'unknown', word: t };
}
