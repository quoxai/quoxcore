/**
 * QLOOP-LIVE: the loop cards in the chat stream. One card per loop, updated in place; observer points and the finish line
 * append as ordinary chat lines beneath it, so the history reads as the loop's story.
 *
 * Glue only (the logic is in loopCard.js and loopStream.js): it owns the watchers, the redraw throttle (<= 8 per second),
 * the keys of a focused card and the finish moment. The host (app.js) supplies say / addItem / bump / dragon, which keeps this
 * testable without Ink.
 */
import { loopPinned, initLoop, applySnapshot, applyProgress, reduceLoop, setConn, observerLine, finishLines, startLine, createThrottle, REDRAW_MIN_MS, REDRAW_UNFOCUSED_MS, TERMINAL } from './loopCard.js';
import { watchLoop } from './loopStream.js';
import { objectiveMoment } from './dragonMoments.js';

const TICK_MS = 250; // a focused card's spinner and clock
const TICK_UNFOCUSED_EVERY = 4; // nobody on the card: every 4th tick (1 s), so idle cards cost little
const REFRESH_MIN_MS = 2000; // the runner's own turn is read from the snapshot at most this often per card
const REFRESH_CAP_MS = 1500; // and the finish never waits longer than this for the last read

/**
 * The roster sees a loop finish (its row turns done) up to a minute BEFORE the stream's loop.finished reaches the card (the server
 * drains receipts first), and its dragon then lands on a card that is still running and overflows the screen. A loop with a live card
 * summons its dragon from the card, once, at its finish: the roster's watch skips those rows.
 */
export const rowsWithoutLoopCards = (rows, has) => (rows || []).filter((r) => !(r?.kind === 'loop' && has(r.id)));

export function createLoopCards({ api, say, addItem, bump, dragon = null, now = Date.now, setTick = (f, ms) => { const t = setInterval(f, ms); t.unref?.(); return () => clearInterval(t); }, throttleTimer, watch = watchLoop, sleep } = {}) {
  const cards = new Map(); // id -> ctrl
  let focusId = null, cancelTick = null;
  const throttle = createThrottle(() => bump(), { minMs: () => (focusId ? REDRAW_MIN_MS : REDRAW_UNFOCUSED_MS), now, ...(throttleTimer ? { timer: throttleTimer } : {}) });

  const running = () => [...cards.values()].some((c) => !c.state.done && !c.state.refused);
  /**
   * A runner loop's stream `turn` counts model messages; its own turn is the snapshot's `iteration`. Read it again when a turn moves
   * (at most every REFRESH_MIN_MS; a request inside the window is made by the next tick). -> a promise that settles when the read is over.
   */
  function refresh(c, force = false) {
    if (!api.loopSnapshot || c.refreshing) return c.refreshing || Promise.resolve();
    if (!force && now() - (c.lastSnapAt ?? -Infinity) < REFRESH_MIN_MS) { c.refreshDue = true; return Promise.resolve(); }
    c.lastSnapAt = now(); c.refreshDue = false;
    c.refreshing = Promise.resolve().then(() => api.loopSnapshot(c.id)).then((snap) => { c.state = applyProgress(c.state, snap); throttle.poke(); }, () => {}).finally(() => { c.refreshing = null; });
    return c.refreshing;
  }
  let tickN = 0;
  function tick() { // elapsed time and the spinner move once per tick, never faster than the throttle allows
    if (!running()) { cancelTick?.(); cancelTick = null; return; }
    if (!focusId && ++tickN % TICK_UNFOCUSED_EVERY) return;
    for (const c of cards.values()) if (!c.state.done && !c.state.refused) { c.frame = (c.frame + 1) % 4; if (c.refreshDue) refresh(c); }
    throttle.poke();
  }
  const ensureTick = () => { if (!cancelTick && running()) cancelTick = setTick(tick, TICK_MS); };

  function finish(c, ev) {
    if (!c.finishedSaid) { c.finishedSaid = true; for (const l of finishLines(c.state)) say(l.text, l.tone); }
    c.confirm = false; // a focused card keeps its focus: Enter then expands the final output and Esc lets the frozen card go to scrollback
    // The moment engine fires the dragon. Same call and same gates as a finished roster row (mode on, not typing, cooldown).
    const st = c.state;
    const m = !c.quiet && dragon?.summon && ['completed', 'completed_with_errors', 'failed'].includes(st.state)
      ? objectiveMoment({ kind: 'loop', state: st.state === 'failed' ? 'failed' : 'done', name: st.title || st.id, activity: st.reason || '' }) : null;
    if (m) Promise.resolve(dragon.summon(st.agent && typeof st.agent === 'string' ? st.agent : m.dragon, m.caption)).then((shown) => { if (shown) bump(); }, () => {});
    return ev;
  }

  function onEvent(c, ev) {
    const before = c.state;
    c.state = reduceLoop(before, ev);
    if (c.state === before) return;
    const line = c.quiet ? null : observerLine(ev, c.state); // replaying a loop that was already over: the card tells it, the chat does not re-read it
    if (line) { c.state.observed = [...c.state.observed, line.text].slice(-50); say(line.text, line.tone); }
    if (ev.type === 'loop.turn.started' || ev.type === 'loop.turn.completed' || ev.type === 'loop.observe') refresh(c);
    if (ev.type === 'loop.finished') { // the last read of the runner's turn first: "completed, N turns" must be the loop's count
      c.finishing = true;
      let t; const cap = new Promise((res) => { t = setTimeout(res, REFRESH_CAP_MS); t.unref?.(); });
      Promise.race([refresh(c, true), cap]).then(() => { clearTimeout(t); finish(c, ev); throttle.poke(); });
    }
    throttle.poke();
  }

  // The start line is only true once the loop has answered: a refused watch never says "started".
  function announceStart(c) {
    if (c.startSaid || !c.announce) return;
    c.startSaid = true; const l = startLine(c.state); say(l.text, l.tone);
  }

  async function run(c) {
    const ctl = c.abort = new AbortController();
    try {
      const out = await watch({
        api, id: c.id, signal: ctl.signal, sleep,
        onSnapshot: (snap) => { announceStart(c); c.state = applySnapshot(c.state, snap); if (c.state.done) c.quiet = true; throttle.poke(); }, // the finish line waits for the replay: it needs the receipts
        onEvent: (ev) => { announceStart(c); onEvent(c, ev); },
        onConn: ({ conn, attempt, note }) => { if (!c.state.done) { c.state = setConn(c.state, conn, { attempt, note }); throttle.poke(); } },
      });
      if (out?.lost && !c.state.done) {
        c.state = setConn(c.state, 'lost', { attempt: 0, note: out.reason });
        // Refused (403 / 404) before a single event: the loop is not this caller's (or does not exist). Say so; it never started for us.
        if ((out.status === 403 || out.status === 404) && c.state.startedAt == null && !c.state.turn && !c.startSaid) c.state = { ...c.state, refused: "that loop belongs to another workspace (or doesn't exist)" };
      }
      if (c.state.done && !c.finishedSaid && !c.finishing) { c.finishedSaid = true; for (const l of finishLines(c.state)) say(l.text, l.tone); } // finished before we looked (or the replay ended without a finish event)
    } catch (e) {
      c.state = setConn(c.state, 'lost', { note: e?.message || 'failed' });
    } finally { throttle.poke(); }
  }

  return {
    /** Put a live card in the chat stream for this loop and start following it. -> the card, or the existing one. */
    watch(id, { title = '', agent = null, announce = true } = {}) {
      if (!id) return null;
      if (cards.has(id)) return cards.get(id);
      const c = { id, state: initLoop({ id, title, agent }), expanded: false, focused: false, confirm: false, frame: 0, abort: null, finishedSaid: false, startSaid: false, announce };
      cards.set(id, c);
      addItem({ id: `loopcard-${id}`, kind: 'loopcard', card: c });
      ensureTick();
      run(c).then(() => bump());
      return c;
    },
    /**
     * A loop the chat just made (its `objective` tool answered `Loop "<title>" created ...`): the tool result carries no id, so look
     * the loop up in the org's list (newest first) and put a card in this conversation for the live, unwatched one that matches
     * the title. One retry, because the list can lag the tool's answer. -> ids watched.
     */
    async discover({ title = '' } = {}) {
      if (!api.loopList) return [];
      const want = String(title || '').replace(/…$/, '').trim().toLowerCase();
      for (let attempt = 0; attempt < 2; attempt++) {
        let rows = [];
        try { const d = await api.loopList(); rows = Array.isArray(d) ? d : (d?.loops || []); } catch { rows = []; }
        const hit = rows.filter((r) => {
          const id = r.objective_id || r.id; if (!id || cards.has(id) || TERMINAL.has(r.state)) return false;
          const age = now() - (Date.parse(String(r.created_at || '').replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(r.created_at || '')) ? '' : 'Z')) || 0);
          return age < 20 * 60 * 1000 && (!want || String(r.title || '').toLowerCase().startsWith(want));
        });
        if (hit.length) { const r = hit[0]; const id = r.objective_id || r.id; this.watch(id, { title: r.title || title }); return [id]; }
        if (attempt === 0) await (sleep || ((ms) => new Promise((res) => setTimeout(res, ms))))(1500);
      }
      return [];
    },
    /** Read the runner's turn now (tests, and a card that was just focused). */
    refresh: (id) => (cards.has(id) ? refresh(cards.get(id), true) : Promise.resolve()),
    has: (id) => cards.has(id),
    get: (id) => cards.get(id) || null,
    all: () => [...cards.values()],
    /** True while this history item must stay in the live region (commitLimit): its loop has not finished. */
    held: (item) => Boolean(item?.kind === 'loopcard' && item.card && ((!item.card.state.done && !item.card.state.refused) || item.card.focused)), // a focused card stays live even when finished, so Enter / Esc work on it
    anyRunning: running,
    /** The cards drawn above the composer: running ones, and a finished one you are still on. */
    pinned: () => [...cards.values()].filter(loopPinned),
    /** The card the keys act on, or null. */
    focused: () => (focusId && cards.get(focusId)) || null,
    /** Focus the newest card that is still running (or the named one). -> the card or null. */
    focus(id = null) {
      const pick = id ? cards.get(id) : [...cards.values()].reverse().find((c) => !c.state.done) || [...cards.values()].pop();
      if (!pick) return null;
      const old = this.focused(); if (old) { old.focused = false; old.confirm = false; }
      pick.focused = true; focusId = pick.id; throttle.poke(); bump(); return pick;
    },
    blur() { const c = this.focused(); if (c) { c.focused = false; c.confirm = false; } focusId = null; bump(); },
    /**
     * Keys while a card is focused. Enter toggles the expanded spool, s asks to halt (y confirms, anything else cancels),
     * Esc collapses and then leaves. -> true when the key was consumed.
     */
    key(name, text) {
      const c = this.focused(); if (!c) return false;
      if (c.confirm) {
        c.confirm = false;
        if (text === 'y') this.halt(c.id).then(() => bump(), () => bump()); else say('Halt cancelled.');
        bump(); return true;
      }
      if (name === 'enter') { c.expanded = !c.expanded; bump(); return true; }
      if (name === 'escape') { if (c.expanded) c.expanded = false; else this.blur(); bump(); return true; }
      if (text === 's' && !c.state.done) { c.confirm = true; bump(); return true; }
      if (name === 'up' || name === 'down' || name === 'tab') { // cycle between cards when there are several
        const ids = [...cards.keys()]; if (ids.length > 1) { const i = ids.indexOf(c.id); this.focus(ids[(i + (name === 'up' ? ids.length - 1 : 1)) % ids.length]); }
        return true;
      }
      if (text) { this.blur(); return false; } // ordinary typing goes to the draft
      return true;
    },
    /** The halt goes through the same governed route as the roster's s: after an explicit y from the human, never silently. */
    async halt(id) {
      const c = cards.get(id); if (!c) return { ok: false, message: `no loop card for ${id}` };
      if (!api.stopRow) { say('Halt is not available on this server.', 'warn'); return { ok: false }; }
      const r = await api.stopRow({ source: 'objectives', kind: 'loop', id, name: c.state.title || id });
      say(r.message || (r.ok ? 'Halt sent.' : 'Halt refused.'), r.ok ? undefined : 'warn');
      return r;
    },
    dispose() { for (const c of cards.values()) c.abort?.abort(); cards.clear(); cancelTick?.(); cancelTick = null; throttle.dispose(); },
  };
}

export { TERMINAL };
