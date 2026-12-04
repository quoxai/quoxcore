/**
 * ONE moment engine for both dragon systems. A "moment" is a stream fact worth a dragon: an approval is waiting, a turn or the
 * stream failed, a long turn finished, a turn finished. The classification (and its dedupe) lives here once; the table says what
 * each moment calls: `mood` is the Q dragon's cinematic clip (qmotion playDragon), `companion` is whether an attached companion
 * dragon shows itself. The controller (dragonCompanion.js) runs the engine on every stream fact and owns the routing: while a
 * companion owns the moments the Q dragon stays quiet, so a moment is never two dragons.
 */
import { dragonForAgent } from '../dragon/select.js';

export const MOMENTS = Object.freeze({
  approval: Object.freeze({ mood: 'waiting', companion: true }),
  failure: Object.freeze({ mood: 'failure', companion: true }),
  long: Object.freeze({ mood: 'success', companion: true }),
  success: Object.freeze({ mood: 'success', companion: false }),
});
/** A turn at least this long counts as a "long task" when it finishes. */
export const LONG_TASK_MS = 30000;

export function createMomentEngine({ now = Date.now } = {}) {
  const seen = new Set();
  let turnStart = null;
  const moment = (kind) => ({ kind, ...MOMENTS[kind] });
  return {
    turnStarted() { turnStart = now(); },
    reset() { seen.clear(); turnStart = null; },
    /** A reducer event (the companion's vocabulary) -> { kind, mood, companion } | null. */
    observe(ev) {
      if (!ev) return null;
      if (ev.type === 'approval.requested') {
        // The same approval arrives twice (the stream event, then the inbox poll) under different ids: one moment for it.
        const keys = [ev.call_id, ev.inbox_item_id, ev.approval_id].filter(Boolean).map(String);
        if (keys.some(k => seen.has(k))) return null;
        keys.forEach(k => seen.add(k));
        return moment('approval');
      }
      if (ev.type === 'error') return moment('failure');
      if (ev.type === 'turn.finished') {
        const started = turnStart; turnStart = null;
        if (ev.status === 'failed' || ev.status === 'unconfirmed') return moment('failure');
        if (ev.status !== 'completed') return null;
        return moment(started != null && now() - started >= LONG_TASK_MS ? 'long' : 'success');
      }
      return null;
    },
  };
}

// ---- domain moments: a fact from the estate summons the matching dragon (companion mode `on` only) ------------------------
/** A dragon summoned by a domain moment cannot be summoned again for this long. */
export const SUMMON_COOLDOWN_MS = 60000;

/**
 * An objective or loop roster row -> { dragon, caption } when it has finished or failed, else null. The caption states only
 * what the row says. The roster row carries no agent, so the dragon is Seer (the plan dragon); an agent field would pick its own.
 */
export function objectiveMoment(row) {
  if (!row || (row.kind !== 'objective' && row.kind !== 'loop') || (row.state !== 'done' && row.state !== 'failed')) return null;
  const noun = row.kind === 'loop' ? 'Loop' : 'Objective', name = row.name || row.id;
  const caption = row.state === 'done' ? `${noun} finished: ${name}.` : `${noun} failed: ${name}${row.activity ? ` (${row.activity})` : ''}.`;
  return { dragon: 'seer', caption };
}

/**
 * Watches roster rows and reports each objective/loop that was seen unfinished and is now done or failed, once. The first
 * observation is a baseline (rows already finished at startup never fire); a reported key is retired for good.
 */
export function createRosterWatch() {
  const active = new Set(), retired = new Set();
  let primed = false;
  return {
    observe(rows = []) {
      const out = [];
      for (const r of rows) {
        if (!r || (r.kind !== 'objective' && r.kind !== 'loop') || retired.has(r.key)) continue;
        if (r.state === 'done' || r.state === 'failed') {
          if (active.delete(r.key) && primed) { const m = objectiveMoment(r); if (m) out.push(m); }
          retired.add(r.key);
        } else active.add(r.key);
      }
      primed = true;
      return out;
    },
  };
}

// ---- sender moments: a named session or agent speaks to the owner, so its own dragon appears (companion mode `on` only) ---------
/** The same sender cannot call its dragon again for this long once it has shown (a chatty session is one dragon, not a parade). */
export const SENDER_COOLDOWN_MS = 5 * 60 * 1000;
/** Only a message this recent is a moment: a backlog replayed on (re)connect is history, not news. */
export const SLOT_FRESH_MS = 2 * 60 * 1000;

const head = (s) => String(s).split(/[\s\-_.:/]+/)[0];
/** One name -> a dragon id: the whole name, its first word, or that word without trailing digits (quoxperticus-126). */
function dragonForName(name) {
  const s = String(name ?? '').trim();
  if (!s) return null;
  return dragonForAgent(s) || dragonForAgent(head(s)) || dragonForAgent(head(s).replace(/\d+$/, ''));
}
/**
 * A slot message sender -> its agent's dragon, or null. `from` is "slot (display)" or a bare name. The speaker (the display name
 * in brackets) wins, then the bare name, then the slot it holds. Only approved dragons (select.js AGENT_DRAGON) can match.
 */
export function dragonForSender(m) {
  if (!m) return null;
  const from = String(m.from ?? '').trim();
  const inner = (from.match(/\(([^)]*)\)\s*$/) || [])[1];
  const bare = from.replace(/\s*\(.*$/, '');
  for (const n of [inner, bare, m.from_slot]) { const d = dragonForName(n); if (d) return d; }
  return null;
}
const senderKey = (m) => String(m?.from_slot || m?.from || '').replace(/\s*\(.*$/, '').trim().toLowerCase();

/** A fresh slot message from a dragon session -> { dragon, sender, caption } | null. The caption says who and what kind, never the content. */
export function slotMessageMoment(m, { now = Date.now(), broadcast = false, run = false } = {}) {
  const dragon = dragonForSender(m);
  if (!dragon) return null;
  const t = Date.parse(m.created_at ?? m.createdAt ?? '');
  if (!Number.isFinite(t) || now - t > SLOT_FRESH_MS) return null;
  const who = String(m.from).trim();
  const caption = run ? `${who} asks you to run a command.` : broadcast ? `Broadcast from ${who}.` : `Message from ${who}.`;
  return { dragon, sender: senderKey(m), caption };
}

/** Another session's approval card newly waiting, asked by an agent with a dragon -> { dragon, sender, key, caption } | null. */
export function waitingCardMoment(prev, next) {
  const before = new Set((prev?.waiting || []).map(c => c.inboxItemId));
  for (const c of next?.waiting || []) {
    if (!c || before.has(c.inboxItemId)) continue;
    const who = c.origin || c.askedBy;
    const dragon = dragonForName(who) || dragonForName(c.askedBy);
    if (!dragon) continue;
    return { dragon, sender: String(who).toLowerCase(), key: c.inboxItemId, caption: `${who} wants your approval${c.tool ? ` (${c.tool})` : ''}.` };
  }
  return null;
}

/**
 * Dedupe + per-sender cooldown for sender moments. observe() remembers the message id at once (a re-delivery is never a second
 * moment); shown() starts the sender's cooldown, so a moment refused because the owner was typing does not silence that sender.
 */
export function createSenderWatch({ now = Date.now, cooldownMs = SENDER_COOLDOWN_MS } = {}) {
  const seen = new Set(), last = new Map();
  const remember = (k) => { seen.add(k); if (seen.size > 500) seen.delete(seen.values().next().value); };
  const cool = (sender) => { const t = last.get(sender); return t != null && now() - t < cooldownMs; };
  return {
    observe(m, opts = {}) {
      const id = m?.event_id || m?.id || (m?.created_at ? `${m.created_at}|${m.seq ?? ''}|${m.from ?? ''}` : null);
      if (id != null) { if (seen.has(String(id))) return null; remember(String(id)); }
      const mo = slotMessageMoment(m, { ...opts, now: now() });
      return mo && !cool(mo.sender) ? mo : null;
    },
    card(prev, next) {
      const mo = waitingCardMoment(prev, next);
      if (!mo || seen.has(`card:${mo.key}`)) return null;
      remember(`card:${mo.key}`);
      return cool(mo.sender) ? null : mo;
    },
    shown(sender) { last.set(sender, now()); },
  };
}
