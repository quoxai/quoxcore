/**
 * DO-NOT-DISTURB (owner 2026-10-28: "sleep means sleep"). Pure helpers for /donotdisturb (/dnd) and /morningreport.
 * While DND is on the window collects instead of announcing; the app holds the collected arrivals and these functions
 * turn them into the morning digest. No I/O here.
 */
export const DND_NOTE = 'do not disturb';
export const DND_USAGE = 'Usage: /donotdisturb [on|off] [until HH:MM]  (alias /dnd; bare turns it on)';

/** `/dnd [on|off] [until HH:MM]` -> { ok, op: 'on'|'off'|'toggle', until: {h,m}|null } | { ok:false, error }. */
export function parseDndArgs(arg) {
  const a = String(arg || '').trim().toLowerCase();
  if (!a) return { ok: true, op: 'toggle', until: null };
  const m = /^(?:(on|off)\s*)?(?:until\s+(\d{1,2}):(\d{2}))?$/.exec(a);
  if (!m || (!m[1] && m[2] === undefined)) return { ok: false, error: DND_USAGE };
  let until = null;
  if (m[2] !== undefined) {
    const h = Number(m[2]), mi = Number(m[3]);
    if (h > 23 || mi > 59) return { ok: false, error: DND_USAGE };
    if (m[1] === 'off') return { ok: false, error: DND_USAGE };
    until = { h, m: mi };
  }
  return { ok: true, op: m[1] || 'on', until };
}

/** The next local HH:MM after `now` as epoch ms. */
export function untilEpoch({ h, m }, now = Date.now()) {
  const d = new Date(now); d.setHours(h, m, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** Text that says the owner is heading off: going to sleep / off to bed / signing off for the night / night all. */
const SLEEP_RE = /\b(?:i['’]?m|i am|im|we['’]?re|owner(?: is)?|adam(?: is)?)?\s*(?:going to (?:sleep|bed)|off to (?:bed|sleep)|heading to (?:bed|sleep)|going offline|signing off(?: for (?:the )?(?:night|today|now))?|logging off for the night|turning in(?: for the night)?)\b|\bnight[,!. ]+(?:all|everyone|team|folks)\b|\bgood ?night (?:all|everyone|team|folks)\b/i;
export const sleepIntent = (text) => SLEEP_RE.test(String(text || ''));

/** `/afk <text>` whose text says sleep/bed/night: the owner means /sleep. */
export const afkMeansSleep = (text) => /\b(?:sleep|sleeping|asleep|bed|bedtime|night|goodnight)\b/i.test(String(text || '')) || /\bgood night\b/i.test(String(text || ''));

export const newCollected = () => ({ inbox: [], slots: [], since: Date.now() });

const titleOf = (it) => String(it.title || it.kind || 'untitled');
const INCIDENT_RE = /incident|outage|critical|sev[ -]?[01]|down\b|breach|alert|failed/i;
export const isIncident = (it) => INCIDENT_RE.test(`${it.kind || ''} ${it.severity || ''} ${it.priority || ''} ${titleOf(it)}`);

/** Collapse by title with a count: [{ title, n }] in first-seen order. */
export function collapseByTitle(items) {
  const m = new Map();
  for (const it of items) { const k = titleOf(it); m.set(k, (m.get(k) || 0) + 1); }
  return [...m].map(([title, n]) => ({ title, n }));
}

/** How many things wait for the owner: approvals + collected inbox arrivals + collected slot messages. */
export const waitingCount = (c, approvals = 0) => approvals + (c?.inbox?.length || 0) + (c?.slots?.length || 0);

/** The digest as [text, tone] lines. Incidents first, then approvals, inbox (xN), slot messages, sessions that need you. */
export function morningLines(c, { approvals = 0, sessions = [] } = {}) {
  const lines = [];
  const inc = c.inbox.filter(isIncident), rest = c.inbox.filter((i) => !isIncident(i));
  const group = (head, items, tone) => { if (items.length) { lines.push([head, tone]); for (const g of collapseByTitle(items)) lines.push([`  ${g.title}${g.n > 1 ? ` (×${g.n})` : ''}`, 'plain']); } };
  group(`Incidents (${inc.length})`, inc, 'warn');
  if (approvals) lines.push([`Approvals waiting (${approvals}): /approvals`, 'warn']);
  group(`Inbox (${rest.length})`, rest, 'plain');
  if (c.slots.length) {
    lines.push([`Slot messages (${c.slots.length})`, 'plain']);
    for (const s of c.slots.slice(0, 10)) lines.push([`  ${s.from}: ${String(s.text).replace(/\s+/g, ' ').slice(0, 90)}`, 'plain']);
    if (c.slots.length > 10) lines.push([`  ... ${c.slots.length - 10} more`, 'dim']);
  }
  if (sessions.length) { lines.push([`Sessions that need you (${sessions.length})`, 'warn']); for (const s of sessions.slice(0, 8)) lines.push([`  ${s}`, 'plain']); }
  if (!lines.length) lines.push(['Nothing collected while you were away.', 'ok']);
  return lines;
}

const oneLine = (t, n = 80) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

/** Slot messages grouped per sender, newest sender first: [{ from, n, text (latest), ts }]. */
export function slotsBySender(slots) {
  const m = new Map();
  for (const s of slots || []) {
    const from = String(s.from || 'slot'), ts = Number(s.ts) || 0, g = m.get(from);
    if (!g) m.set(from, { from, n: 1, text: s.text, ts });
    else { g.n += 1; if (ts >= g.ts) { g.text = s.text; g.ts = ts; } }
  }
  return [...m.values()].sort((a, b) => b.ts - a.ts);
}

/**
 * The since-last-seen digest when nothing was held (do not disturb was off). Owner 2026-11-09: a morning report must
 * not depend on DND. Order: approvals waiting, slot messages to you (per sender, newest first), sessions that need you,
 * incidents. Each section is capped with a "+N more" pointer. [[text, tone]].
 * approvals/incidents: [{ title }]; slots: [{ from, text, ts }]; sessions: [string].
 */
export function sinceLines({ approvals = [], slots = [], sessions = [], incidents = [] } = {}, { maxApprovals = 3, maxSenders = 5, maxSessions = 5, maxIncidents = 3 } = {}) {
  const lines = [];
  const more = (n, ptr) => lines.push([`  +${n} more${ptr ? ` · ${ptr}` : ''}`, 'dim']);
  if (approvals.length) {
    lines.push([`Approvals waiting (${approvals.length})`, 'warn']);
    for (const a of approvals.slice(0, maxApprovals)) lines.push([`  ${oneLine(a.title || a.summary || a.id || 'approval')}`, 'plain']);
    if (approvals.length > maxApprovals) more(approvals.length - maxApprovals, '/approvals');
  }
  if (slots.length) {
    const g = slotsBySender(slots);
    lines.push([`Slot messages to you (${slots.length})`, 'plain']);
    for (const s of g.slice(0, maxSenders)) lines.push([`  ${s.from}${s.n > 1 ? ` ×${s.n}` : ''}: ${oneLine(s.text)}`, 'plain']);
    if (g.length > maxSenders) lines.push([`  +${g.length - maxSenders} more senders`, 'dim']);
  }
  if (sessions.length) {
    lines.push([`Sessions that need you (${sessions.length})`, 'warn']);
    for (const s of sessions.slice(0, maxSessions)) lines.push([`  ${oneLine(s)}`, 'plain']);
    if (sessions.length > maxSessions) more(sessions.length - maxSessions, '/sitrep');
  }
  if (incidents.length) {
    lines.push([`Incidents (${incidents.length})`, 'warn']);
    for (const i of incidents.slice(0, maxIncidents)) lines.push([`  ${oneLine(i.title || i.kind)}`, 'plain']);
    if (incidents.length > maxIncidents) more(incidents.length - maxIncidents, '/away');
  }
  if (!lines.length) lines.push(['Nothing is waiting on you since you were last here.', 'ok']);
  return lines;
}
