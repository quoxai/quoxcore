/**
 * QUOXON org-switch offer (owner 2026-11-16 16:03Z): approvals waiting in ANOTHER org the person belongs to were only a
 * hint ("1 more waiting in Quox Proof Scratch: /org switch Quox Proof Scratch") that had to be retyped. The TUI now asks
 * once, as a y/n card:
 *
 *   ▶ 1 approval waiting in Quox Proof Scratch. Switch to it? y/n
 *
 * y switches through the same path as /org switch (then opens /approvals there); n or anything else leaves it. Never
 * switches without the keypress. Each waiting item is offered ONCE: the same items are not offered again (answered n,
 * chatted past or left to expire) until a new one arrives. Pure: the TUI owns when it is safe to show.
 */
import { askText } from './ask.js';

/**
 * The other org's name is set by THAT org's admin: untrusted text bound for this person's terminal (VULCAN). Escape
 * sequences (OSC, CSI, any ESC-led), C0/C1 controls, DEL and bidi overrides are dropped; whitespace runs become one
 * space; the result is clipped to 64 printable characters.
 */
export const NAME_MAX = 64;
export function safeOrgName(raw) {
  const t = String(raw ?? '')
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, '') // OSC ... BEL/ST
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\x1b[@-_]/g, '') // other ESC-led
    .replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ') // eslint-disable-line no-control-regex
    .replace(/\s+/g, ' ').trim();
  const chars = [...t];
  return chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX - 1).join('')}…` : t;
}

/** @returns {{ offered: Map<string, { ids: Set<string>|null, count: number }> }} */
export function createOrgOffer() {
  return { offered: new Map() };
}

/**
 * The org to offer now, or null. waiting: [{ id, name, count }] from the cross-org helper (busiest first). idsOf(orgId):
 * the open item ids read for that org, or null when unknown (then a higher count than last offered counts as new).
 * An org no longer waiting is forgotten, so its next item is new again.
 */
export function pickOrgOffer(st, waiting, { currentOrgId = null, idsOf = () => null } = {}) {
  const list = (Array.isArray(waiting) ? waiting : []).filter((w) => w && w.id && w.id !== currentOrgId && Number(w.count) > 0);
  const live = new Set(list.map((w) => w.id));
  for (const id of [...st.offered.keys()]) if (!live.has(id)) st.offered.delete(id);
  for (const w of list) {
    const raw = idsOf(w.id);
    const ids = Array.isArray(raw) && raw.length ? raw.map(String) : null;
    const was = st.offered.get(w.id);
    if (was) {
      if (ids && was.ids) { if (ids.every((i) => was.ids.has(i))) continue; }
      else if (Number(w.count) <= was.count) continue;
    }
    return { id: w.id, name: safeOrgName(w.name || w.id) || safeOrgName(w.id), count: Number(w.count), ids };
  }
  return null;
}

/** The offer was shown: its items are not offered again (whatever the answer) until a new one arrives. */
export function markOrgOffered(st, o) {
  const was = st.offered.get(o.id);
  const ids = o.ids ? new Set([...(was?.ids || []), ...o.ids]) : (was?.ids || null);
  st.offered.set(o.id, { ids, count: Math.max(Number(o.count) || 0, was?.count || 0) });
}

/** The card's line (said in the ask tone). keys y/n: Enter alone is no, like every other y/N card. */
export function orgOfferAskText(o) {
  const n = Number(o.count) || 0;
  const question = `${n} approval${n === 1 ? '' : 's'} waiting in ${o.name}. Switch to it?`;
  return askText(question, { keys: 'y/n', action: `/org switch ${o.name}, then /approvals there`, title: 'Approvals in another org' });
}

/** The line after n (or anything else). */
export const orgOfferDeclinedNote = (o, here) => `Not switched. Still in ${here || 'the same org'}; ${o.name} keeps them (/org switch ${o.name} any time).`;
