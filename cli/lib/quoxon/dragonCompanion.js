/**
 * Dragon companion for Quoxon (Lucid, Hyperion, Seer, Sentinel, Drago, Cipher, Vulcan, Quoxperticus, Janus, Archivist, Architect, Roady, Weaver). The controller owns attach state and feeds REAL stream
 * events to dragonlab's pure view (integration/companions-v1/view.mjs: the same reducer and renderer the CLI
 * uses). No art, state logic or timers are duplicated here; this file only decides, translates and lays out.
 * Decisions: docs/dragons/COMPANION-UX.md. The reducer never overwrites pending approvals or failures, but the host only SHOWS the dragon during a dwell (attach, key moment, invoke).
 */
import React from 'react';
import { Box, Text } from 'ink';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cellNodes, dragonActive, clipRoom } from './qmotion.js';
import { useFrame } from './motion/frame.js';
import { loadCompanionView } from '../dragon/companionView.js';
import { ART_MIN_COLS as SLOT_MIN_COLS, ART_MIN_ROWS as SLOT_MIN_ROWS } from '../dragon/frames.js';
import { companionPlan, motionPolicy, normaliseMode, COMPANION_MODES, VENDORED_DRAGONLAB, dragonForAgent, companionMode } from '../dragon/select.js';
import { createMomentEngine, createRosterWatch, createSenderWatch, LONG_TASK_MS, SUMMON_COOLDOWN_MS } from './dragonMoments.js';
import { moodForEvent } from './motion/level.js';

const h = React.createElement;
const AGES_OUT = 10 * 60 * 1000; // an attach that is not a greeting starts with its entrance already over
/** How long the dragon stays after any appearance (attach, key moment, invoke). The one dwell constant. */
export const DRAGON_DWELL_MS = 10000;
/** A keypress inside the first part of a dwell does not send it away: invoking with Enter and then typing must not kill it. */
export const KEY_GRACE_MS = 2000;
/** A turn at least this long counts as a "long task" when it finishes (defined with the moment engine). */
export { LONG_TASK_MS };
/** Art that is still being drawn when its dwell would end is waited for this long (from the appearance) before giving up. */
export const FIRST_FRAME_GRACE_MS = 20000;

/** Art needs room; below this the companion is one plain text line. */
export const ART_MIN_COLS = SLOT_MIN_COLS, ART_MIN_ROWS = SLOT_MIN_ROWS;

/**
 * Whether this /attach greets. Every explicit, typed /attach does (even a repeat of the same agent in one session); only an
 * automatic re-attach (after a restart, or resuming a conversation) is quiet. The quiet flag is read AND cleared in one step
 * at the start of the command, so an attach that bails early (a slot, a busy turn) can never leave it armed for the next typed one.
 */
export function takeGreeting(flags) { const quiet = Boolean(flags.noGreeting); flags.noGreeting = false; return !quiet; }

/** Quoxon stream/poll facts -> the reducer's event vocabulary. Unknown shapes pass through (the reducer ignores them). */
export function toCompanionEvent(action) {
  if (!action) return null;
  if (action.type === 'turn.begin') return { type: 'turn.started', turn_id: action.turnId };
  if (action.type === 'approval.found') {
    const key = action.item?.id || action.item?.approval_id || action.item?.approvalId;
    return key ? { type: 'approval.requested', call_id: String(key) } : null;
  }
  if (action.type === 'event') return action.ev || null;
  return null;
}

export function createCompanionController({ settings = () => ({}), env = process.env, isTTY = true, exists = existsSync, now = Date.now, importer = null, makeView = loadCompanionView, jobs = null, typing = () => false } = {}) {
  let noticed = false, narrowNoticed = false, showUntil = 0, shownAt = 0, unpainted = false, waitingFrame = false, trigger = 'attach', forced = false, timer = null, job = null;
  let summoned = null, summonCaption = null; const lastSummon = new Map(); const rosterWatch = createRosterWatch(); const senderWatch = createSenderWatch({ now }); // a domain moment's dragon (not the attached one) and its truthful caption
  const moments = createMomentEngine({ now });
  let agent = null, plan = { enabled: false, why: 'no agent attached' }, view = null, state = null, token = 0, greet = true;
  const listeners = new Set();
  const notify = () => listeners.forEach(f => f());
  const replan = (as = null) => companionPlan({ agent: as ?? agent, settings: settings(), env: forced ? { ...env, QUOX_DRAGON_COMPANION: 'greeting' } : env, isTTY, exists, bundled: VENDORED_DRAGONLAB });

  /** (Re)start the dwell from shownAt; a timer wakes the renderer at expiry. */
  function arm() {
    showUntil = shownAt + DRAGON_DWELL_MS;
    clearTimeout(timer);
    timer = setTimeout(() => { if (summoned && now() >= showUntil) restore(); else { notify(); if (!live()) view?.pause?.(); } }, Math.max(0, showUntil - now()) + 50); timer.unref?.();
  }
  /** Show for one dwell, then leave on its own. The dwell and the keypress grace start when the first frame is actually drawn (see snapshot). */
  function appear(why = 'attach') {
    if (!view) return;
    trigger = why; shownAt = now(); unpainted = true; waitingFrame = false;
    arm();
    readJob();
    notify();
  }
  /** The dragon's one job: a real read (cached 30 s inside `jobs`), asked only when the dragon is about to be shown. Its caption replaces the generic one when it lands. */
  function readJob() {
    const mine = token, id = plan.id;
    if (!jobs || !id) return;
    const first = jobs.peek?.(id);
    if (first) job = first;
    Promise.resolve().then(() => jobs.run(id)).then((r) => { if (mine === token && r) { job = r; notify(); } }, () => { /* a failed job read leaves the generic caption: never a made-up one */ });
  }
  /** Still on screen: inside the dwell, or waiting for art that has not been drawn yet (the dwell then counts from the first picture). */
  const live = () => now() < showUntil || (waitingFrame && unpainted && now() < shownAt + FIRST_FRAME_GRACE_MS);
  /** Key moments only in mode `on`; `greeting` and `off` never show for approvals or failures. */
  const keyMoment = () => { if (view && companionMode(settings(), env) === 'on') appear('moment'); };

  /** A summoned dragon's dwell is over (or it was dismissed): drop it and put the attached agent's dragon back, quietly. */
  function restore() {
    summoned = null; summonCaption = null;
    if (agent) load({ quiet: true }); else { token++; view?.dispose?.(); view = null; state = null; showUntil = 0; plan = replan(); notify(); }
  }

  async function load({ show = false, persist = null, why = 'attach', as = null, caption = null, quiet = false } = {}) {
    const mine = ++token;
    view?.dispose?.(); view = null; state = null; showUntil = 0; job = null;
    summoned = as; summonCaption = caption;
    plan = replan(as);
    if (!plan.enabled) return notify();
    try {
      const opts = { still: plan.still, mono: plan.mono, persist: persist ?? plan.persist };
      let v;
      if (importer) v = await (await importer(pathToFileURL(plan.viewFile).href)).loadDragonView(plan.id, opts);
      else {
        // The playback path: frames come from a worker through a cache (dragon/frames.js). If the worker cannot start, the
        // art still shows through dragonlab's own view (slower, inline), as before.
        try { v = await makeView(plan.root, plan.id, { ...opts, colour: plan.colour, persist: true, onFrame: notify }); } // persist: this host's dwell (showUntil) decides how long it stays, not the entrance length (Lucid's is 3 s)
        catch { v = await (await import(pathToFileURL(plan.viewFile).href)).loadDragonView(plan.id, opts); }
      }
      if (mine !== token) { v.dispose?.(); return; }
      view = v; state = v.initial(now() - (greet && !quiet ? 0 : AGES_OUT));
      if (!quiet && (show || greet)) appear(why);
    } catch (e) {
      if (mine !== token) return;
      plan = { ...plan, enabled: false, why: `could not load dragon art: ${e.message}` };
    }
    notify();
  }

  return {
    subscribe(f) { listeners.add(f); return () => listeners.delete(f); },
    /** Attach: entrance when `greet` (explicit attach), none when re-attaching after a restart. */
    attach(a, { greet: g = true } = {}) { agent = a || null; greet = g; forced = false; moments.reset(); return load(); },
    detach() { agent = null; token++; view?.dispose?.(); view = null; state = null; showUntil = 0; job = null; forced = false; clearTimeout(timer); plan = replan(); notify(); },
    /** Re-read the saved mode (after /dragon companion on|off|greeting). An enable greets. */
    refresh() { greet = true; forced = false; return load(); },
    /** Explicit /dragon: show the attached agent's dragon for one dwell, in any mode (even off). false = no dragon agent attached. */
    async invoke() {
      if (!agent || !dragonForAgent(agent)) return false;
      // The view hides itself once its arrival is over unless it persists, and `greeting`/`off` (or a resumed attach) do not persist:
      // an explicit call reloads it persistent so the whole dwell shows, whatever mode and however long ago it attached.
      if (!view || !plan.persist) { forced = true; await load({ show: true, persist: true, why: 'invoke' }); return Boolean(view); }
      appear('invoke'); return true;
    },
    /** Send it away now. */
    dismiss() { if (showUntil) { showUntil = 0; if (summoned) restore(); else { view?.pause?.(); notify(); } } }, // off screen: its loop stops drawing (house rule: spawned work stops when not needed)
    /** A keypress: sends it away, but not during the first KEY_GRACE_MS of a dwell (the Enter that invoked it is followed by typing). */
    keypress() { if (showUntil && now() - shownAt >= KEY_GRACE_MS) this.dismiss(); },
    /**
     * A domain moment calls a dragon: companion mode `on` only, never while the user is typing, never while another dragon is on
     * screen, and not the same dragon again inside SUMMON_COOLDOWN_MS. Works with nothing attached. The caption is the moment's own
     * truthful line. -> true when it showed.
     */
    canSummon(dragon) {
      if (companionMode(settings(), env) !== 'on' || typing() || live()) return false;
      const last = lastSummon.get(dragon);
      return !(last != null && now() - last < SUMMON_COOLDOWN_MS);
    },
    async summon(dragon, caption) {
      if (!this.canSummon(dragon)) return false;
      lastSummon.set(dragon, now());
      if (agent && dragonForAgent(agent) === dragon && view && plan.persist) { summonCaption = caption; appear('summon'); return true; }
      await load({ show: true, as: dragon, caption, persist: true, why: 'summon' });
      return Boolean(view);
    },
    /**
     * A slot message landed in the owner's stream: a fresh line from a session whose agent has a dragon summons that dragon for one
     * dwell (dragonMoments.js slotMessageMoment; deduped, per-sender cooldown). `opts` = { broadcast, run }. -> true when it showed.
     */
    async slotMessage(m, opts = {}) {
      const mo = senderWatch.observe(m, opts);
      if (!mo || !this.canSummon(mo.dragon)) return false;
      senderWatch.shown(mo.sender);
      return this.summon(mo.dragon, mo.caption);
    },
    /** Another session's approval card newly waiting (state prev -> next), asked by a dragon agent: that dragon appears. */
    async waitingCards(prev, next) {
      const mo = senderWatch.card(prev, next);
      if (!mo || !this.canSummon(mo.dragon)) return false;
      senderWatch.shown(mo.sender);
      return this.summon(mo.dragon, mo.caption);
    },
    /** Roster rows (every refresh) -> the first objective/loop that just finished or failed summons its dragon. */
    watchRoster(rows) { const m = rosterWatch.observe(rows)[0]; return m ? this.summon(m.dragon, m.caption) : Promise.resolve(false); },
    /** True while the dragon is on screen and moving: the host asks the shared clock for frames only then. */
    animating() { return Boolean(view && state && !plan.still && live()); },
    /** Feed a reducer action (turn.begin / event / approval.found). Cheap no-op when no companion is active. */
    tap(action) {
      if (!view) return;
      const ev = toCompanionEvent(action);
      if (ev) { state = view.reduce(state, ev, now()); jobs?.observe?.(ev); }
      if (action?.type === 'turn.begin') moments.turnStarted();
      const m = moments.observe(ev);
      if (m?.companion) keyMoment();
    },
    /** True while an attached companion shows key moments (mode on): it owns them, so the Q dragon stays quiet. */
    ownsMoments() { return Boolean(view && companionMode(settings(), env) === 'on'); },
    /** The Q dragon's mood for a state change, or null when the companion owns the moment (one dragon per moment). */
    moodFor(prev, action, next) { return this.ownsMoments() ? null : moodForEvent(prev, action, next); },
    plan: () => plan,
    /** Why the art cannot show (mode on/greeting but art missing or unloadable), or null. Independent of the attached agent. */
    artProblem() {
      if (companionMode(settings(), env) === 'off') return null;
      if (/dragon art/.test(plan.why || '')) return plan.why;
      const p = companionPlan({ agent: 'lucid', settings: settings(), env, isTTY: true, exists, bundled: VENDORED_DRAGONLAB });
      return !p.enabled && /dragon art/.test(p.why || '') ? p.why : null;
    },
    /** One line, once per session, when a dragon agent attaches but the art cannot show. Otherwise null. */
    takeArtNotice() {
      if (noticed || !agent || !dragonForAgent(agent) || plan.enabled || !/dragon art/.test(plan.why || '')) return null;
      noticed = true;
      return `Dragon companion is ${plan.mode} but its art could not be loaded, so no dragon will show (${plan.why}). /dragon companion status`;
    },
    mode: () => plan.mode,
    /**
     * Once per session: a dragon is attached and would show, but this window is too small for the art, so all that appears is a
     * one-line label. Say why in plain words rather than hiding it silently. Otherwise null.
     */
    narrowNotice({ cols, rows }) {
      if (narrowNoticed || !agent || !dragonForAgent(agent) || !plan.enabled || !view) return null;
      if (cols >= ART_MIN_COLS && rows >= ART_MIN_ROWS) return null;
      narrowNoticed = true;
      return `The dragon needs ${ART_MIN_COLS} columns and ${ART_MIN_ROWS} rows to be drawn; this window is ${cols} by ${rows}, so you only get its caption line. Widen the window to see it.`;
    },
    /** -> null | { kind:'art', frame, caption, name } | { kind:'label', text } */
    snapshot(t, { cols, rows }) {
      const out = this.snapshotNow(t, { cols, rows });
      if (out && unpainted) { unpainted = false; shownAt = now(); arm(); } // first picture on screen: the dwell and the keypress grace count from here, not from when the art finished loading
      return out;
    },
    snapshotNow(t, { cols, rows }) {
      if (summoned && view && !live()) { restore(); return null; } // a summoned dragon's dwell ended: back to the attached one (never while its art is still loading: a frame drawn then cancelled the summon)
      if (!view || !state || !live()) return null;
      const big = cols >= ART_MIN_COLS && rows >= ART_MIN_ROWS;
      let v;
      const mood = job?.mood === 'concerned' && !state.approvals.length ? 'concerned' : null;
      try { v = view.view(state, t, { cols, rows: big ? rows : 1, mood }); } catch { return null; }
      if (v.hidden) return null;
      // Owner, 2026-11-10: no caption by default. A caption only names a real event: an approval waiting, a failed step, a stream that
      // ended with the outcome unknown, a job read that found something wrong, or a domain moment's own fact. Idle, arrival, generic
      // work, power flourishes, mottos and calm job reads say nothing (the reducer's own captions are never shown).
      const summonedCaption = summonCaption && now() < showUntil ? summonCaption : null; // a domain moment states its own fact
      const caption = summonedCaption || eventCaption(state, job);
      if (!big) return caption ? { kind: 'label', text: `${view.name}: ${caption}` } : null;
      if (!v.frame) { waitingFrame = true; return null; } // the first frame is still being drawn off the main thread: draw nothing rather than a gap
      return { kind: 'art', frame: v.frame, caption, name: view.name };
    },
  };
}

/**
 * The only captions the companion shows: each names a real host event. -> string | null. Pure.
 * Allowlist, in priority order: an approval waiting, a failed step (an error, a failed tool or turn, a denied approval), a stream that
 * ended without a verified outcome, a job read that found something wrong. Anything else (idle, arrival, working, thinking, power
 * flourishes, mottos, a calm job read) is null.
 */
export function eventCaption(state, job = null) {
  if (!state) return null;
  if (state.approvals?.length) return 'Waiting for your approval.';
  if (state.issue || state.phase === 'error') return 'That step failed.';
  if (state.phase === 'disconnected') return 'Stream ended, outcome unknown.';
  if (job?.mood === 'concerned' && job.caption) return job.caption;
  return null;
}

/** "/dragon companion <arg>" -> { text, tone, save?, refresh? }. Pure. */
export function companionCommand(arg, { settings = {}, plan = null, artProblem = null } = {}) {
  // `invoke: true` = the host also plays the attached agent's dragon for a dwell (a status check is a call for the dragon too).
  const w = String(arg || '').trim().toLowerCase();
  const cur = normaliseMode(settings.dragonCompanion);
  if (!w || w === 'status') {
    const mode = cur || plan?.mode || 'on';
    const now = plan?.enabled ? `showing ${plan.id}` : `not showing (${plan?.why || 'no agent attached'})`;
    if (artProblem && mode !== 'off') return { text: `Dragon companion: ${mode}, but the art can't be loaded so no dragon will show (${artProblem}). /dragon companion on|greeting|off.`, tone: 'warn' };
    return { text: `Dragon companion: ${mode}, ${now}. /dragon companion on|greeting|off. Only Lucid, Hyperion, Seer, Sentinel, Drago, Cipher, Vulcan, Quoxperticus, Janus, Archivist, Architect, Roady and Weaver have dragons.`, invoke: true };
  }
  const m = normaliseMode(w);
  if (!m) return { text: `Usage: /dragon companion ${COMPANION_MODES.join('|')}|status`, tone: 'warn' };
  const what = { on: 'appears on attach and at key moments such as a new approval, a failure or a long task finishing, then leaves after a few seconds', greeting: 'appears on attach only, then leaves', off: 'never appears on its own' }[m];
  if (artProblem && m !== 'off') return { text: `Dragon companion: ${m} saved, but the art can't be loaded so no dragon will show (${artProblem}).`, tone: 'warn', save: m, refresh: true };
  return { text: `Dragon companion: ${m} (${what}). /dragon always calls it. Saved to this profile.`, tone: 'ok', save: m, refresh: true };
}

/** The live block. Re-renders on the shared clock; draws nothing when there is no companion. */
export function DragonCompanionLive({ ctl, cols, rows }) {
  const t = useFrame();
  const [, bump] = React.useState(0);
  React.useEffect(() => ctl.subscribe(() => bump(x => x + 1)), [ctl]);
  const snap = ctl.snapshot(t, { cols, rows });
  if (!snap) return null;
  if (dragonActive()) return null; // an explicit /dragon <clip> owns the canvas: the companion steps aside (both stacked overflow a 34-row terminal and Ink wipes the screen, 2026-10-25)
  if (snap.kind === 'label') return h(Box, { paddingLeft: 2 }, h(Text, { wrap: 'truncate' }, snap.text));
  return h(Box, { flexDirection: 'row', marginTop: 1 },
    // Truecolor terminals get the art rows dragonlab's qart wrote (38;2 escapes) as-is: through Ink's color prop they would be
    // downgraded to 256 colours whenever TERM says 256color (dragon/colour.js). Other terminals keep Ink's own colouring.
    h(Box, { flexDirection: 'column', flexShrink: 0 }, ...snap.frame.map((r, k) => h(Text, { key: k, wrap: 'truncate' }, ...(snap.frame.lines ? [snap.frame.lines[k]] : cellNodes(r, `dc${k}-`))))),
    h(Box, { flexDirection: 'column', paddingLeft: 2 },
      ...(snap.caption ? [h(Text, { key: 'n', bold: true }, snap.name.toUpperCase()), h(Text, { key: 'c', wrap: 'wrap' }, snap.caption)] : [])));
}

/**
 * /detach back to Q: with dragons on (mode on or greeting) the Q dragon gets one greeting, the way an attach shows the agent's.
 * -> null | { clip:'pick' } | { note } (the window is too small: say so in one line). Pure.
 */
export function detachGreeting({ settings = {}, env = process.env, rows = null, chromeH = 10, hadAgent = true } = {}) {
  if (!hadAgent || companionMode(settings, env) === 'off' || motionPolicy(env).off) return null;
  const room = clipRoom('dragon', rows, chromeH);
  return room.ok ? { clip: 'pick' } : { note: room.note };
}
