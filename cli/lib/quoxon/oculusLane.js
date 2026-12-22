/**
 * The OCULUS lane in the Quoxon window: QUOXIDENTITY AS-13 slice B (docs/OCULUS_AGENT_CONTRACT.md "Lane contract" a/b/c
 * and "Token discipline"). One window, two lanes: the main conversation and OCULUS beside it.
 *
 *   a. Its OWN conversation: a lane turn goes through the same governed chat path `quox oculus ask` uses (agent oculus,
 *      the lane's conversation id as the continuation), with nothing else riding along: no main-lane context, history,
 *      held slot or conversation id. The main lane never sees the lane's id either (app.js keeps the two apart).
 *   b. Rows, no model: GET /api/v1/oculus/feed is polled with its cursor at LANE_POLL_MS, doubling while nothing new
 *      arrives (capped at LANE_POLL_MAX_MS) and while it fails; a failure is counted apart from an empty answer and said
 *      in a line. A cannot_see source is a line, never "nothing waiting". A model turn happens only on a typed question
 *      or for NEW needs_owner rows, at most one auto turn per AUTO_TURN_GAP_MS (rows inside the gap wait for the next).
 *   c. The header names the slot this window holds (GET /api/v1/oculus/held-slot?session=<window>), or says requests go
 *      to the owner-decider path.
 * A 401/403 (a resident, a service key, an agent token) is the server's refusal: one plain line, and polling stops.
 * Pure controller: app.js owns rendering and keys; api.js owns the calls (oculusFeed, oculusHeldSlot, oculusAsk).
 */

import { safeForeignText } from './foreignText.js';
import { textGate } from './events.js';
import { maskForRelay } from './relayMask.js';

export const LANE_POLL_MS = 15000;
export const LANE_POLL_MAX_MS = 120000;
export const AUTO_TURN_GAP_MS = 180000;
const KEEP_LINES = 200;

/**
 * VULCAN review 2 (terminal escape injection): every lane line is plain text. Tabs and newlines become spaces; every
 * other C0 control (below 0x20), DEL and the C1 range (0x7f-0x9f) is dropped, so no ESC/BEL/CSI from a row title,
 * detail, held-slot name, server error or OCULUS's reply reaches the terminal (OSC 52 clipboard, title, hyperlinks).
 */
export function plain(s) {
  return String(s ?? '').replace(/[\t\n\r\v\f]/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '').replace(/\s+/g, ' ').trim();
}
const errText = (e) => plain(`${e?.status ? `HTTP ${e.status} ` : ''}${e?.message || 'no answer'}`);
const oneLine = plain;

/** One plain line for a feed row. */
export function laneRowLine(r) {
  const detail = r?.detail ? ` (${oneLine(r.detail)})` : '';
  return `${plain(r?.kind) || 'row'}  ${oneLine(r?.title)}${detail}  [${plain(r?.source) || '?'} ${plain(r?.ref) || '?'}]`;
}

/** The lane header from a held-slot body (null = not read yet). */
export function heldSlotHeader(body) {
  if (!body) return 'OCULUS · held slot not read yet';
  if (body.slot && body.slot.name) {
    const also = Array.isArray(body.also_held) && body.also_held.length ? ` (also held: ${body.also_held.map(plain).join(', ')})` : '';
    return `OCULUS · your slot: ${plain(body.slot.name)}${also}`;
  }
  return 'OCULUS · no slot held: requests go to the owner-decider path';
}

/** The server said no (401/403): the plain line, or null when this is not a refusal. */
export function refusalLine(e) {
  const st = Number(e?.status);
  if (st !== 401 && st !== 403) return null;
  return `OCULUS refused: ${plain(e?.message) || 'not allowed'} (HTTP ${st})`;
}

/** A 4xx other than a refusal, a timeout or a rate limit will not get better by asking again. */
const terminal = (e) => { const st = Number(e?.status); return st >= 400 && st < 500 && st !== 408 && st !== 429; };

/** A row id as id characters only, capped: never free text. */
const safeId = (id) => String(id ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64) || '?';
/**
 * The auto turn's input. VULCAN review 1 (prompt-injection laundering): titles, details, sources and refs are written
 * by OTHER people, so none of it rides a turn sent as the person. Counts, the kind and row ids only; OCULUS reads the
 * rows itself with its tools. The turn is also sent auto:true, which the server records as tainted.
 */
export function autoTurnMessage(rows) {
  const n = rows.length;
  const ids = rows.map((r) => `item ${safeId(r?.id)}`).join(', ');
  return `Automatic lane check (I did not type this): ${n} new needs_owner row${n === 1 ? '' : 's'} on my OCULUS feed: ${ids}. Read them with your tools and tell me which needs me first and the one next step for each. Do not post or file anything on this turn.`;
}

/** AS-13: `@oculus <text>` leading a main-lane line. Returns the text ('' for a bare @oculus), or null when it is not one. */
export function oculusMention(text) {
  const m = /^\s*@oculus(?=\s|$)\s*([\s\S]*)$/i.exec(String(text ?? ''));
  return m ? m[1].trim() : null;
}

/**
 * quox#2222: read one OCULUS chat stream into its reply, ONCE. The server mirrors every legacy `chunk` as a
 * `text.delta`, and may close with a chunk or a done.full_response carrying the whole text; appending all of them
 * showed every answer twice glued together. The main lane's gate (events.js textGate) decides which pieces are new.
 * -> { text, conversationId, errors }
 */
export async function readOculusReply(stream, { onConversation = () => {}, onError = () => {} } = {}) {
  let text = ''; let gate = null; let conversationId = null; const errors = [];
  for await (const ev of stream) {
    if (!ev || typeof ev !== 'object') continue;
    const convo = ev.conversation_id || (ev.type === 'done' ? ev.session_id : null);
    if (convo && (ev.type === 'turn.started' || ev.type === 'done' || ev.type === 'turn.finished')) { conversationId = convo; onConversation(convo); }
    if (ev.type === 'turn.started' || ev.type === 'chunk' || ev.type === 'text.delta') {
      const g = textGate(gate, ev); gate = g.st;
      if (g.append) text += String(ev.content);
    } else if (ev.type === 'done' && !text && ev.full_response) text = String(ev.full_response);
    else if (ev.type === 'error') { const m = oneLine(ev.error || 'stream error'); errors.push(m); onError(m); }
  }
  return { text, conversationId, errors };
}

/**
 * quox#2222: `/oculus ask <question>`, one governed turn on a fresh conversation, with no lane: the window prints the
 * answer once. A failure is one plain line and is never retried. -> { ok: true, text } | { ok: false, line }
 */
export async function askOculusOnce(api, question, { turnId = () => `oc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}` } = {}) {
  if (!api?.oculusAsk) return { ok: false, line: 'Asking OCULUS is not available in this mode. In a terminal: quox oculus ask "<question>"' };
  try {
    const r = await readOculusReply(api.oculusAsk({ turnId: turnId(), message: String(question), conversationId: null }));
    if (plain(r.text)) return { ok: true, text: safeForeignText(r.text).trim() };
    return { ok: false, line: r.errors.length ? `OCULUS error: ${r.errors[r.errors.length - 1]}` : 'OCULUS gave no answer. Nothing was retried.' };
  } catch (e) {
    return { ok: false, line: refusalLine(e) || `OCULUS ask failed: ${errText(e)}. Nothing was retried.` };
  }
}

/** quox#2222: the one line `/oculus on` prints. */
export const OCULUS_FWD_ON = 'OCULUS on: each exchange here is shared with the OCULUS session in the oculus slot, which may be relayed to your Discord/Telegram (secret shapes are masked first). Typing stays here; /oculus off stops it.';
/** Shares not delivered in a row before /oculus on turns itself off. */
export const OCULUS_FWD_MAX_FAILS = 3;
const SHARE_ASKED_MAX = 400;
const SHARE_ANSWER_MAX = 800;
const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/**
 * quox#2222: what `/oculus on` posts to the oculus slot for one finished exchange: who asked, what, and the start of the
 * answer, as plain text. The slot is a log for OCULUS to read, not a transcript: long text is cut and says so.
 */
export function oculusShareText({ who = null, asked = '', answer = '', interrupted = false } = {}) {
  const q = plain(maskForRelay(asked)); const a = plain(maskForRelay(answer)); // VULCAN: the slot may be relayed off the box
  const head = `${plain(who) || 'the owner'} asked: ${cut(q, SHARE_ASKED_MAX)}`;
  const tail = a ? `Quox answered: ${cut(a, SHARE_ANSWER_MAX)}` : (interrupted ? 'Interrupted before an answer.' : 'No answer text.');
  return `[shared by /oculus on] ${head} | ${tail}`;
}

export function createOculusLane({ api, session = () => null, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, turnId = () => `oc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, onChange = () => {} } = {}) {
  const st = {
    open: false, focused: false, header: heldSlotHeader(null), lines: [], conversationId: null,
    cursor: null, delay: LANE_POLL_MS, timer: null, refused: false, polling: false, asking: false,
    seenNeeds: new Set(), lastSlot: undefined, pendingNeeds: [], lastAutoAt: null, lastBlind: '',
    stats: { polls: 0, empties: 0, failures: 0, failStreak: 0, rows: 0, turns: 0 }
  };
  const changed = () => { try { onChange(); } catch { /* the view must never break the lane */ } };
  const line = (text, tone = 'dim', extra = null) => { st.lines.push({ text, tone, ...extra }); if (st.lines.length > KEEP_LINES) st.lines.splice(0, st.lines.length - KEEP_LINES); };
  const stop = () => { if (st.timer) clearTimer(st.timer); st.timer = null; };
  const schedule = () => { stop(); if (st.open && !st.refused) st.timer = setTimer(() => lane.poll(), st.delay); };
  const backoff = () => { st.delay = Math.min(st.delay * 2, LANE_POLL_MAX_MS); };

  async function maybeAuto() {
    if (!st.pendingNeeds.length || st.asking || st.refused) return;
    if (st.lastAutoAt != null && now() - st.lastAutoAt < AUTO_TURN_GAP_MS) return; // coalesced: they wait for the gap
    const rows = st.pendingNeeds.splice(0);
    st.lastAutoAt = now();
    await turn(autoTurnMessage(rows), { auto: true });
  }

  async function turn(message, { auto = false } = {}) {
    if (!api?.oculusAsk) { line('OCULUS chat is not available in this mode. In a terminal: quox oculus ask "<question>"', 'warn'); changed(); return; }
    st.asking = true; st.stats.turns++;
    line(auto ? 'asked OCULUS about new item(s) waiting on you' : `you: ${plain(message)}`, auto ? 'dim' : 'accent');
    changed();
    let text = '';
    try {
      const r = await readOculusReply(api.oculusAsk({ turnId: turnId(), message, conversationId: st.conversationId, ...(auto ? { auto: true } : {}) }), {
        onConversation: (id) => { st.conversationId = id; },
        onError: (msg) => line(`OCULUS error: ${msg}`, 'warn')
      });
      text = r.text;
      if (plain(text)) { // owner bug 2026-11-17: the reply keeps its markdown (md) so app.js wraps and renders it like the main lane; text stays the plain one-line form
        const md = safeForeignText(text).trim();
        line(`OCULUS: ${plain(text)}`, 'ok', { md: /^(?:[-*+]\s|\d+[.)]\s|#|```|~~~|>|\|)/.test(md) ? `OCULUS:\n\n${md}` : `OCULUS: ${md}` });
      }
    } catch (e) {
      line(refusalLine(e) || `OCULUS turn failed: ${errText(e)}. Nothing was retried.`, 'warn');
    } finally {
      st.asking = false; changed();
    }
  }

  const lane = {
    /** Open the lane: read the header, poll once now, then on the backoff timer. Opening twice re-reads the header. */
    async open() {
      const was = st.open;
      st.open = true; changed();
      await lane.refreshHeader();
      if (!was) await lane.poll();
    },
    close() { st.open = false; st.focused = false; stop(); changed(); },
    isOpen: () => st.open,
    focus() { st.focused = true; changed(); },
    blur() { st.focused = false; changed(); },
    focused: () => st.open && st.focused,
    /** The window's slot changed: re-read the header (open lanes only). */
    slotChanged(slot) { const k = slot || null; if (k === st.lastSlot) return; st.lastSlot = k; if (st.open) lane.refreshHeader(); },
    conversationId: () => st.conversationId,
    async refreshHeader() {
      if (!api?.oculusHeldSlot) { st.header = 'OCULUS · held slot not available in this mode'; changed(); return; }
      try { st.header = heldSlotHeader(await api.oculusHeldSlot({ session: session() || undefined })); } catch (e) { st.header = `OCULUS · held slot could not be read: ${errText(e)}`; }
      changed();
    },
    async poll() {
      if (!st.open || st.refused || st.polling) return;
      if (!api?.oculusFeed) { st.refused = true; line('The OCULUS feed is not available in this mode. In a terminal: quox oculus feed', 'warn'); changed(); return; }
      st.polling = true; st.stats.polls++;
      let body;
      try {
        body = await api.oculusFeed(st.cursor ? { since: st.cursor } : {});
      } catch (e) {
        st.polling = false;
        const no = refusalLine(e);
        if (no || terminal(e)) { st.refused = true; stop(); line(no || `OCULUS feed is not available here: ${errText(e)}. Not asking again.`, 'warn'); changed(); return; }
        st.stats.failures++; st.stats.failStreak++;
        line(`OCULUS feed could not be read: ${errText(e)} (failure ${st.stats.failStreak} in a row; trying again in ${Math.round(Math.min(st.delay * 2, LANE_POLL_MAX_MS) / 1000)}s)`, 'warn');
        backoff(); schedule(); changed();
        return;
      }
      st.polling = false;
      if (st.stats.failStreak) line('OCULUS feed is answering again.', 'dim');
      st.stats.failStreak = 0;
      const rows = Array.isArray(body?.rows) ? body.rows : [];
      if (body?.cursor) st.cursor = body.cursor;
      for (const r of rows) line(laneRowLine(r), r.kind === 'needs_owner' ? 'accent' : 'dim');
      const blind = (Array.isArray(body?.cannot_see) ? body.cannot_see : []).map((c) => `Could not see ${plain(c?.source) || '?'}: ${plain(c?.error) || 'no answer'}`);
      const key = blind.join('\n');
      if (key !== st.lastBlind) { for (const b of blind) line(b, 'warn'); if (!blind.length && st.lastBlind) line('Every OCULUS source is readable again.', 'dim'); st.lastBlind = key; }
      if (!rows.length && !blind.length && !st.lines.length) line('Nothing in the OCULUS feed right now.', 'dim'); // an answered empty read is said once, never left as "Reading…"
      if (rows.length) { st.stats.rows += rows.length; st.delay = LANE_POLL_MS; } else { st.stats.empties++; backoff(); }
      for (const r of rows) {
        if (r.kind !== 'needs_owner' || !r.id || st.seenNeeds.has(r.id)) continue;
        st.seenNeeds.add(r.id); st.pendingNeeds.push(r);
      }
      schedule(); changed();
      await maybeAuto();
    },
    /** A typed question: one turn on the lane's own conversation. */
    async ask(question) {
      const q = String(question ?? '').trim();
      if (!q) return;
      if (st.asking) { line('OCULUS is still answering. Ask again when it finishes.', 'warn'); changed(); return; }
      await turn(q);
    },
    view: () => ({ open: st.open, focused: st.open && st.focused, header: st.header, lines: st.lines.slice(), asking: st.asking, refused: st.refused, stats: { ...st.stats } })
  };
  return lane;
}
