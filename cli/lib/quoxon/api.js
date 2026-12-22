/**
 * QUOXON server calls. Thin wrapper over the CLI client so the app can be
 * driven by a fake (demo + tests). All routes per docs/QUOXON_EVENTS_v1.md.
 */
import { otherOrgsWaiting } from '../core/crossOrgApprovals.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { rememberEmail } from '../core/auth.js';
import { isSessionDead } from './sessionDead.js'; // not signin.js: that loads React + Ink (QUOXON-LATENCY)
import { buildStreamQuery } from '../commands/chat.js';
import { loadBundledAssistantsRoster } from '../core/agentAlias.js';
import { bundledIdentities } from './objects/fetch.js';
import { recordHeldSlot, requestSlotControl } from '../commands/slot.js';
import { askGripe, settleGripe, fileDeterministically } from '../commands/gripe.js';
import { gripeQueue, fileOrQueue, makeRetryFiler } from './gripeQueue.js';
import { sendFeedback } from './feedback.js';
import { fromObjective, fromExecution, fromApproval, sortRows } from './roster.js';
import { normChoice } from './model.js';
import { normPrefs as normModelPrefs } from './modelPrefs.js';
import { createRowsStore } from './rowsStore.js';
import { createObjectsApi } from './objects/fetch.js';
import { createDragonReads } from './dragonReads.js';
import { createKillerApi } from './slash/killerApi.js';
import { createUndoOps } from './slash/undoApi.js';
import { resolveDashboardBase, resolveCollectorBase, detectLanIp } from './hostUrls.js';
import { grantBody } from './consent.js';
import { runCallMe } from '../core/callMe.js';
import { makeSessionWitness } from '../core/sessionWitness.js';
import { loadJourney } from './onboarding/journey.js';
import { joinServiceUrl } from '../core/config.js';
import { runVmCommand } from '../core/vmTui.js';
import { fetchActivity, heldLines } from '../core/hyperion.js';
import { createPeekFetchers, peekId } from '../core/peek.js';
import { askAside } from '../core/aside.js';
import { exportConversationBundle } from '../evidence/bundleExport.js';
import { addActionItem, listBoard, moveActionItem } from '../core/actionItems.js';

const missing = (e) => e?.status === 404 || e?.status === 405 || e?.status === 501;
/** Server steer refusal label -> client reason. Unknown labels are 'ambiguous', never "finished". */
const steerReason = (label) => label === 'turn_finished' ? 'turn_finished' : (label === 'steer_unsupported' || label === 'unsupported') ? 'unsupported' : 'ambiguous';
const eventsPath = (c, t) => `/api/v1/conversations/${encodeURIComponent(c)}/turns/${encodeURIComponent(t)}/events`;
// COLLECTOR-RES-P7: the Claude sign-in status, start and poll calls wait this long (the server caps its own reads at
// 5 s and its start wait at 8 s, so 12 s is the server's answer plus slack, not the client's default 30 s).
export const CLAUDE_CALL_TIMEOUT_MS = 12000;
/** Reconnect backoff (ms) for a dropped durable turn; ~1 min in all, then the user is told /resume reattaches. */
export const REATTACH_BACKOFF_MS = [250, 500, 1000, 2000, 4000, 8000, 15000, 30000];

/**
 * Drain one SSE connection of a turn into the consumer, exactly once by seq. Returns null when the turn
 * finished (or the caller aborted), else { error } describing why the connection ended early.
 * turn.finished arrives just after `done`: keep reading to the close, but never hang (3 s grace).
 */
async function* readTurn(open, cur, signal) {
  const inner = new AbortController();
  const relay = () => inner.abort();
  if (signal) { if (signal.aborted) inner.abort(); else signal.addEventListener('abort', relay, { once: true }); }
  let grace = null;
  try {
    for await (const ev of open(inner.signal)) {
      if (typeof ev?.seq === 'number') { if (ev.seq <= cur.lastSeq) continue; cur.lastSeq = ev.seq; }
      if (ev?.type === 'turn.started' && ev.conversation_id) cur.conversationId = ev.conversation_id;
      if (ev?.type === 'turn.finished') cur.finished = true;
      yield ev;
      if ((ev.type === 'done' || ev.type === 'error' || ev.type === 'turn.finished') && !grace) grace = setTimeout(() => inner.abort(), 3000);
      if (ev.type === 'turn.finished') return null;
    }
    return signal?.aborted || grace ? null : { error: null }; // closed without turn.finished
  } catch (e) {
    if (signal?.aborted) return null;
    if (grace && inner.signal.aborted) return null; // grace timeout, not a failure
    if (e?.status) throw e; // the server answered with an HTTP error: not a dropped connection
    return { error: e };
  } finally { clearTimeout(grace); signal?.removeEventListener('abort', relay); inner.abort(); } // cancels the HTTP body
}
const sleepFor = (ms, signal) => new Promise((r) => { if (signal?.aborted) return r(); const t = setTimeout(done, ms); function done() { clearTimeout(t); signal?.removeEventListener?.('abort', done); r(); } signal?.addEventListener?.('abort', done, { once: true }); });
const listOf = (d, ...keys) => { for (const k of keys) if (Array.isArray(d?.[k])) return d[k]; return Array.isArray(d) ? d : null; };

export const SLOTS_UNLICENSED = 'Slots need a licence. This Quox does not have one, so /slot is off. See: quox setup license status';
// Z2H run-6: every slot write (checkout, /say, /broadcast) names the licence reason the same way.
/** #1288: a refused vault write, keeping the server's "confirm this private address" hint. */
const vaultFailure = (e) => ({ ok: false, status: e?.status, message: e?.message || 'failed', ...(e?.body?.confirmable === true ? { confirmable: true, origin: typeof e.body.origin === 'string' ? e.body.origin : null } : {}) });
// QUOXON RUN-REQUEST: a 404 that carries no code is a server without the run-request routes (older collector); a 404
// with run_request_not_found, and every other refusal, is the server saying no.
const runRequestFail = (e) => {
  const code = e?.body?.code || (e?.body?.error === 'step_up_required' ? 'step_up_required' : null); // VULCAN: a run needs the PIN
  if (e?.status === 404 && !code) return { ok: false, legacy: true };
  return { ok: false, status: e?.status || null, code, state: typeof e?.body?.status === 'string' ? e.body.status : null, message: e?.body?.error || e?.message || 'failed' };
};
const slotsUnlicensed = (e) => e?.status === 403 && /not licen[cs]ed/i.test(`${e?.code || ''} ${e?.body?.error || ''} ${e?.message || ''}`);

/** PRESENCE: only a person at a real terminal is "back". --print, pipes, proof runs and agents are not. */
const NOTES_OFF = 'NotesQ is not available for this org. Ask an org admin to enable the NotesQ plugin (dashboard, Plugins), or check `quox notes ls` in a terminal.';
export function noteParts(text) {
  const t = String(text || '').trim();
  const first = t.split('\n')[0].trim();
  const title = first.length > 60 ? `${first.slice(0, 60).trimEnd()}…` : first;
  return { title, markdown: `# ${title}\n\n${t}\n` };
}
async function createNoteFrom(client, text) {
  const { title, markdown } = noteParts(text);
  try {
    const ep = resolveEndpoint('notesq.notes.create');
    const d = await client.post(ep.path, { service: ep.service, retries: 0, body: { scope: 'org', markdown, properties: {} } });
    const n = d?.note || {};
    if (!n.id) return { ok: false, message: 'NotesQ answered without a note id, so nothing is confirmed saved. Check quox notes ls.' };
    return { ok: true, id: n.id, title: n.title || title };
  } catch (e) {
    if (e?.status === 402) return { ok: false, message: 'NotesQ is not licensed for this org. ' + NOTES_OFF };
    if (e?.status === 403 || e?.status === 404 || e?.status === 503) return { ok: false, message: NOTES_OFF };
    if (!e?.status && /timed out|timeout|ECONNRESET|socket hang up|network|fetch failed|ETIMEDOUT/i.test(e?.message || '')) return { ok: false, maybeSaved: true, message: 'The save may still have gone through (the server was slow). /notes shows your recent notes; I won\'t retry automatically so you don\'t get a duplicate.' }; // request was sent: the outcome is unknown, not a failure
    return { ok: false, message: `Could not save the note: ${e?.message || 'request failed'}${e?.status ? ` (HTTP ${e.status})` : ''}.` };
  }
}
export function isInteractiveHuman({ stdin = process.stdin, stdout = process.stdout, env = process.env } = {}) {
  return Boolean(stdin?.isTTY && stdout?.isTTY) && !env.CI;
}

/** A one-line title within the tasks service's 200 character cap. */
const clipTitle = (g) => { const t = String(g ?? '').replace(/\s+/g, ' ').trim(); return t.length > 200 ? `${t.slice(0, 199)}…` : t; };

export function createApi({ client, config, auth, windowOrg = null, clientForOrg = null, reattachBackoff = REATTACH_BACKOFF_MS, gripeQueuePath = undefined, listSessions = null, awayRetryMs = 3000 }) {
  const witnessOf = makeSessionWitness(client); // AS-6 (evidence)
  let holderSessionFn = null;
  const orgId = () => { try { return auth.getOrgId(); } catch { return null; } };
  const gripeStore = gripeQueue(gripeQueuePath);
  const rowsStore = createRowsStore({ client, config, orgId });
  let credsSeen = null; // credentials-file mtime last seen (credentialsChanged)
  const userId = () => { try { return config.getAuth?.()?.user_id || null; } catch { return null; } };
  /** Z2H-R3: the server's public app URL (instance_config app_base_url), or null (not admin, old server, unset). Never throws. */
  const serverAppUrl = async () => {
    try { const ep = resolveEndpoint('admin.instance.basics.get'); const r = await client.get(ep.path, { service: ep.service, retries: 0 }); return r?.effective?.appBaseUrl || null; } catch { return null; }
  };
  const journeyUrl = () => { try { return loadJourney()?.dashboardUrl || null; } catch { return null; } };
  const listApprovals = async () => {
    // quox#827: the set comes from the server's one open-approvals function (the same one behind the dashboard badge and LUCID).
    const ep = resolveEndpoint('inbox.approvals.open', { orgId: orgId() });
    try {
      const data = await client.get(ep.path, { service: ep.service });
      if (Array.isArray(data?.approvals)) return data.approvals.map((a) => a.item).filter(Boolean);
    } catch (e) { if (!missing(e)) throw e; } // an older server without the route: fall back to the inbox list below
    const old = resolveEndpoint('inbox.list', { orgId: orgId() });
    const data = await client.get(old.path, { service: old.service, query: { kind: 'approval', include_snoozed: 'true', limit: 200 } }); // status omitted = every ACTIVE status
    const items = data.items || data.data || data || [];
    return Array.isArray(items) ? items : [];
  };
  const conv = (c, t) => `/api/v1/conversations/${encodeURIComponent(c)}/turns/${encodeURIComponent(t)}`;
  /**
   * After a drop: reconnect with backoff, replaying from the last seq we yielded. A 404/410 ends it with
   * that error; running out of attempts throws err.code 'reattach_failed' (the turn may still be running).
   */
  async function* reattachLoop({ turnId, cur, signal, first, backoff = REATTACH_BACKOFF_MS }) {
    let last = first;
    for (let attempt = 1; attempt <= backoff.length; attempt++) {
      if (signal?.aborted) return;
      yield { type: 'reconnecting', turn_id: turnId, attempt, after: cur.lastSeq };
      await sleepFor(backoff[attempt - 1], signal);
      if (signal?.aborted) return;
      let announced = false;
      const before = cur.lastSeq;
      let drop;
      try {
        drop = yield* readTurn((sig) => (async function* () {
          for await (const ev of client.stream(eventsPath(cur.conversationId, turnId), { service: 'collector', query: { after: cur.lastSeq }, signal: sig, untilClose: true })) {
            if (!announced) { announced = true; yield { type: 'resumed', turn_id: turnId, after: before }; }
            yield ev;
          }
        })(), cur, signal);
      } catch (e) {
        if (e?.status === 404) { const err = new Error('The server no longer knows this turn (it may have been restarted).'); err.code = 'turn_not_found'; err.status = 404; throw err; }
        if (e?.status === 410) { const err = new Error('This turn finished too long ago to replay; its answer is in the conversation history (/resume).'); err.code = 'turn_events_expired'; err.status = 410; throw err; }
        if (e?.status === 401 || e?.status === 403) throw e;
        drop = { error: e };
      }
      if (cur.finished || !drop || signal?.aborted) return;
      last = drop.error || last;
      if (cur.lastSeq > before) attempt = 0; // progress: start the backoff again
    }
    const err = new Error(`Lost the connection to the server${last?.message ? ` (${last.message})` : ''}. Quox keeps working on the turn; /resume reattaches.`);
    err.code = 'reattach_failed';
    throw err;
  }
const HUMAN_TUI = { 'X-Quox-Human-Action': 'tui' }; // DND contract: only a human action in the TUI sends this, never a restart or internal path
  /** PRESENCE auto-clear: the human's own first real action. -> { ok, cleared, welcome } (welcome once: { away_text, via }). Never throws. */
  async function noteActivity(action, { quiet = false, interactive = isInteractiveHuman() } = {}) {
    if (!interactive) return { ok: false, cleared: false, welcome: null, skipped: 'not interactive' };
    try {
      const ep = resolveEndpoint('presence.activity');
      const d = await client.post(ep.path, { service: ep.service, retries: 0, timeout: 6000, headers: HUMAN_TUI, body: { action, org_id: orgId(), ...(quiet ? { quiet: true } : {}) } });
      return { ok: true, cleared: d?.cleared === true, welcome: d?.welcome || null };
    } catch (e) { return { ok: false, cleared: false, welcome: null, status: e?.status || null }; }
  }
  return {
    ...createKillerApi({ client }),
    orgId,
    undoOps: createUndoOps({ client, orgId }), // /undo
    /** /note: same call as `quox notes new` (org scope). -> { ok, id, title } | { ok:false, message } */
    createNote: (text) => createNoteFrom(client, text),
    userId,
    /** /peek <id>: the same lookup as `quox peek`, in this window's org. -> peekId result */
    peek: (id) => peekId(id, createPeekFetchers({ client, orgId })),
    /** /evidence, /ward: the signed bundle of one conversation, written to ~/quox-evidence (same export as `quox evidence bundle`). */
    evidenceExport: (corr) => exportConversationBundle({ client, corr }),
    /** /aside: a no-tools, no-conversation question (core/aside.js). turns = recent exchanges, read-only context. */
    aside: (question, turns = []) => askAside(client, { question, turns }),
    /** @mention hosts: the Bastion inventory (same read as `quox fleet hosts`). -> [{ id, group, health }] */
    async mentionHosts() {
      const ep = resolveEndpoint('v1.fleet.hosts.list');
      const d = await client.get(ep.path, { service: ep.service, retries: 0, timeout: 8000 });
      return (listOf(d, 'hosts') || []).map(h => ({ id: h.id, group: h.group || '', health: h.status?.health || '' }));
    },
    /** QUOXON objective offer: `quox objective create <goal> --checkpoint` + `start` (same endpoints). -> { id, status } */
    async startObjective(goal, loop = null) {
      const c = resolveEndpoint('objectives.create');
      // QLOOP: a loop offer creates a LOOP (server-derived scope + goal), never a plan under the loop's name.
      const body = loop ? { title: String(goal).slice(0, 200), description: String(goal), execution_mode: 'loop', capability_scope: loop.capability_scope, goal_condition: loop.goal_condition,
        ...(loop.until ? { until: loop.until } : {}), ...(loop.every_seconds ? { every_seconds: loop.every_seconds } : {}), ...(loop.max_iterations ? { max_iterations: loop.max_iterations } : {}), ...(loop.max_duration_seconds ? { max_duration_ms: loop.max_duration_seconds * 1000 } : {}), ...(Array.isArray(loop.done_check) && loop.done_check.length ? { done_check: loop.done_check } : {}) }
        : { title: clipTitle(goal), description: String(goal), checkpoint_after_each_task: true }; // the tasks service caps a title at 200; the whole ask rides in the description
      const made = await client.post(c.path, { service: c.service, body });
      if (!made?.id) throw new Error('the server answered without an objective id');
      const st = resolveEndpoint('objectives.start', { id: made.id });
      const started = await client.post(st.path, { service: st.service, body: {} });
      return { id: made.id, status: started?.status || 'started' };
    },
    /** An objective with its tasks (the same read as `quox objective get`), for the chat's report-back. */
    async objectiveGet(id) {
      const ep = resolveEndpoint('objectives.get', { id: encodeURIComponent(id) });
      const d = await client.get(ep.path, { service: ep.service, retries: 0, timeout: 8000 });
      return d?.objective || d;
    },
    /** @mention tasks: the newest objectives (one read, cached by the composer for the session). -> [{ id, title, status }] */
    async mentionTasks() {
      const ep = resolveEndpoint('objectives.list');
      const d = await client.get(ep.path, { service: ep.service, query: { limit: 30 }, retries: 0, timeout: 8000 });
      return (listOf(d, 'objectives', 'data') || []).map(o => ({ id: o.id, title: o.title || '', status: o.status || '' }));
    },
    /** Z2H: the same login path as `quox login` (createAuth().login). Returns only what the card needs; tokens are stored by auth, never surfaced. */
    async signIn(email, password) {
      const r = await auth.login(config.getServiceUrl('auth'), email, password);
      return { mfa_required: Boolean(r.mfa_required), access_token: r.mfa_required ? r.access_token : undefined, user: r.user ? { email: r.user.email } : null };
    },
    verifyMfa: (token, code) => auth.verifyMfa(config.getServiceUrl('auth'), token, code),
    /** The last email this profile signed in with (prefill for /login), or ''. */
    lastEmail() { try { return config.getAuth?.()?.email || config.getActiveProfile?.()?.last_email || ''; } catch { return ''; } },
    /**
     * Startup/ongoing check: is the stored session dead? Only a locally expired token is probed, via the refresh seam.
     * -> { alive: true } | { alive: false, reason: 'idle_timeout'|'max_session'|null }. A transient failure reads as alive (we learned nothing).
     */
    async probeSession() {
      try {
        if (!auth.isExpired?.()) return { alive: true };
        try { rememberEmail(config, config.getAuth?.()?.email); } catch { /* best-effort */ }
        await auth.refresh(config.getServiceUrl('auth'));
        return { alive: true };
      } catch (e) {
        return isSessionDead(e) ? { alive: false, reason: e.reason || null } : { alive: true };
      }
    },
    /**
     * Stale sign-in: true once each time the credentials file changed on disk since the last call (another window
     * or `quox login` wrote it). A cheap stat; the first call only records the baseline.
     */
    credentialsChanged() {
      try {
        const m = config.credentialsMtime?.() || 0;
        const was = credsSeen; credsSeen = m;
        return was !== null && m !== was;
      } catch { return false; }
    },
    /** Re-read this profile's credentials from disk. -> true when a signed-in profile is there to retry with. */
    reloadCredentials() {
      try { config.reloadAuth?.(); return Boolean(config.getAuth?.()?.access_token); } catch { return false; }
    },
    /** Inline object views (objects/): skill, workflow, crystal, agent, memory, rules, proof, reconcile. */
    objects: createObjectsApi({ client, orgId, profile: config?._effectiveProfile || null }),
    dragonReads: createDragonReads({ client }), // the companion dragons' jobs: bounded read-only reads (dragonReads.js)
    /** /model choice persisted on the active profile ({ provider, model? } only, never a key); null = auto. */
    modelChoice() { try { return normChoice(config.getActiveProfile?.()?.chat_model); } catch { return null; } },
    setModelChoice(choice) {
      const prof = config.getActiveProfile?.();
      if (!prof) return false;
      const c = normChoice(choice);
      if (c) prof.chat_model = c; else delete prof.chat_model;
      config.save?.();
      return true;
    },
    /** Server-side QuoxSound setting (the dashboard's `soundProfile` preference), or null when unset. */
    async soundSettings() {
      const ep = resolveEndpoint('auth.me.list');
      const d = await client.get(ep.path, { service: ep.service, retries: 0 });
      return (d?.user?.preferences ?? d?.preferences)?.soundProfile ?? null;
    },
    async setSoundSettings(value) {
      const ep = resolveEndpoint('auth.me.update');
      await client.patch(ep.path, { service: ep.service, body: { preferences: { soundProfile: value } } });
      return true;
    },
    /**
     * QUOXON-FW6: model favourites + default. The server is the source of truth: the user's
     * `quoxonModels` preference (PATCH /api/auth/me merges top-level namespaces, the same store as
     * soundProfile). The active CLI profile keeps a copy (model_prefs) for offline starts.
     * -> { prefs, source: 'server' | 'local', error? }.
     */
    async modelPrefs() {
      const local = () => normModelPrefs(config.getActiveProfile?.()?.model_prefs);
      try {
        const ep = resolveEndpoint('auth.me.list');
        const d = await client.get(ep.path, { service: ep.service, retries: 0 });
        const raw = (d?.user?.preferences ?? d?.preferences)?.quoxonModels;
        const prefs = normModelPrefs(raw);
        const prof = config.getActiveProfile?.();
        if (prof && raw !== undefined) { prof.model_prefs = prefs; config.save?.(); }
        const useLocal = raw === undefined && local().favourites.length;
        return { prefs: useLocal ? local() : prefs, source: 'server' };
      } catch (e) { return { prefs: local(), source: 'local', error: e?.message || 'failed' }; }
    },
    /** -> { ok, synced, error? }: the local copy is always written; synced=false: refused. */
    async setModelPrefs(value) {
      const prefs = normModelPrefs(value);
      const prof = config.getActiveProfile?.();
      if (prof) { prof.model_prefs = prefs; config.save?.(); }
      try {
        const ep = resolveEndpoint('auth.me.update');
        const body = { preferences: { quoxonModels: prefs } };
        await client.patch(ep.path, { service: ep.service, body, retries: 0 });
        return { ok: true, synced: true };
      } catch (e) { return { ok: Boolean(prof), synced: false, error: e?.message || 'failed' }; }
    },
    localModelPrefs() {
      try { return normModelPrefs(config.getActiveProfile?.()?.model_prefs); }
      catch { return normModelPrefs(null); }
    },
    /**
     * QUOXON-FW17 / ROWS: custom rows. url, quox and plugin rows sync per user (preference namespace `quoxonRows`);
     * cmd rows stay in a local file. One implementation, shared with `quox rows` (rowsStore.js).
     */
    ...rowsStore,
    /** Local copy on the active CLI profile: offline start + fallback store. */
    localSoundProfile() { try { return config.getActiveProfile?.()?.sound_profile || null; } catch { return null; } },
    setLocalSoundProfile(p) { const prof = config.getActiveProfile?.(); if (!prof) return false; prof.sound_profile = p; config.save?.(); return true; },
    /**
     * One turn. Durable by default (events v1.1, docs/QUOXON_EVENTS_v1_1.md): the server keeps the turn running
     * if this connection drops, every event carries a `seq`, and a drop before turn.finished is followed by an
     * automatic reattach (GET .../turns/:tid/events?after=<last seq>) with backoff. Events are yielded exactly once
     * by seq. While reconnecting it yields { type:'reconnecting', attempt } and, once back, { type:'resumed', after }.
     * A server without v1.1 (no seq on its events) gets the v1 behaviour: no reattach.
     */
    async *stream({ turnId, message, agent, conversationId, context, provider, model, promptProfile, heldSlot = null, durable = true, overrideId = undefined, turnBudgetMs = undefined, mode = undefined, handoffFrom = undefined }, signal) {
      const body = buildStreamQuery({ queryId: turnId, message, agent: agent || 'quox', sessionId: conversationId, context });
      body.turn_id = turnId;
      if (durable) body.durable = true; // the server keeps the turn running when we disconnect (v1.1)
      if (Number(turnBudgetMs) > 0) body.turn_budget_ms = Math.floor(Number(turnBudgetMs)); // quox#1090: a delegation hop may use the turn's budget
      if (provider) body.provider = provider; // a request: the server policy decides, turn.started says what ran
      if (provider && model) body.model = model;
      if (promptProfile === 'compact' || promptProfile === 'full') body.prompt_profile = promptProfile; // D3: server default when absent
      if (conversationId) body.conversation_id = conversationId;
      if (mode === 'plan') body.mode = 'plan'; // PLAN MODE: the server makes no state-changing tool eligible and refuses writes
      if (heldSlot?.name && heldSlot?.session) body.held_slot = heldSlot; // QUOXON-MESH: slot_say signs as this window's slot
      if (handoffFrom) body.handoff_from = String(handoffFrom).slice(0, 80); // a handed-off turn: this agent stays attached, the server labels the exchange for it
      const ep = resolveEndpoint('chat.stream');
      const cur = { lastSeq: 0, finished: false, conversationId: conversationId || null };
      const drop = yield* readTurn((sig) => client.stream(ep.path, { service: ep.service, body, signal: sig, untilClose: true, ...(overrideId ? { headers: { 'x-override-id': overrideId } } : {}) }), cur, signal);
      if (cur.finished || !drop || !durable || signal?.aborted) return;
      if (!cur.lastSeq || !cur.conversationId) { if (drop.error) throw drop.error; return; } // v1 server: nothing to reattach to
      yield* reattachLoop({ turnId, cur, signal, first: drop.error, backoff: reattachBackoff });
    },
    /**
     * Reattach to a running (or just finished) turn and yield its events after `after`, exactly once, until
     * turn.finished. Same reconnect behaviour as stream(). Throws err.code 'turn_not_found' (404) or
     * 'turn_events_expired' (410).
     */
    async *reattach({ conversationId, turnId, after = 0 }, signal) {
      const cur = { lastSeq: after, finished: false, conversationId };
      const drop = yield* readTurn((sig) => client.stream(eventsPath(conversationId, turnId), { service: 'collector', query: { after }, signal: sig, untilClose: true }), cur, signal);
      if (cur.finished || !drop || signal?.aborted) return;
      yield* reattachLoop({ turnId, cur, signal, first: drop.error, backoff: reattachBackoff });
    },
    /** -> { running:true, turnId, lastSeq } | { running:false } | null (route missing or failed: never "not running"). */
    async runningTurn(conversationId) {
      if (!conversationId) return { running: false };
      try {
        const r = await client.get(`/api/v1/conversations/${encodeURIComponent(conversationId)}/running`, { service: 'collector', retries: 0 });
        if (r?.running === true && r.turn_id) return { running: true, turnId: r.turn_id, lastSeq: r.last_seq ?? null };
        return r?.running === false ? { running: false } : null;
      } catch { return null; }
    },
    /**
     * -> { ok:true } | { ok:false, reason }. reason: 'unsupported' | 'turn_finished' (409, safe to queue)
     * | 'denied' (403 steer_denied_by_policy) | 'ambiguous' (network, timeout, 5xx: may have been applied).
     * NEVER retried automatically; steerId lets the server de-duplicate a deliberate resend.
     */
    async steer(conversationId, turnId, text, steerId = null) {
      if (!conversationId) return { ok: false, reason: 'unsupported' };
      try {
        const body = steerId ? { text, steer_id: steerId } : { text };
        const r = await client.post(`${conv(conversationId, turnId)}/steer`, { service: 'collector', body, retries: 0 });
        if (r && r.queued === false) return { ok: false, reason: steerReason(r.reason) };
        return { ok: true };
      } catch (e) {
        if (e?.status === 403) return { ok: false, reason: 'denied', message: e.code === 'steer_denied_by_policy' ? 'steer_denied_by_policy' : (e.message || 'forbidden') };
        // Only say "finished" when the server says so; an unlabelled 409 may have been applied.
        if (e?.status === 409) return { ok: false, reason: steerReason(e.code || e.detail?.code || e.detail?.reason || e.reason) };
        if (e?.status === 404 || e?.status === 405) return { ok: false, reason: 'unsupported' };
        return { ok: false, reason: 'ambiguous', message: e?.message || 'failed' };
      }
    },
    /** -> { ok } ; ok:false means the server has no interrupt route (fall back to local abort) */
    async interrupt(conversationId, turnId) {
      if (!conversationId) return { ok: false };
      try { await client.post(`${conv(conversationId, turnId)}/interrupt`, { service: 'collector', body: {} }); return { ok: true }; }
      catch { return { ok: false }; }
    },
    /** -> { exists:true } | { exists:false } | { exists:null, reason } ; null = could not verify (never "not found"). */
    async conversationExists(conversationId) {
      try {
        const r = await client.get(`/api/v1/conversations/${encodeURIComponent(conversationId)}/turns`, { service: 'collector', query: { limit: 1 }, retries: 0 });
        const turns = r?.turns;
        if (!Array.isArray(turns)) return { exists: null, reason: 'unexpected response' };
        return { exists: turns.length > 0 };
      } catch (e) { return { exists: null, reason: e?.status === 404 || e?.status === 405 ? 'route not available' : (e?.message || 'failed') }; }
    },
    /**
     * -> [{ agent_id, name }] ; every agent id you can talk to: the live core registry (the list `quox agent attach`
     * validates against, with display names from the bundled roster) plus your org's own agents (`quox agent list`).
     * Throws only when no source answered at all.
     */
    async agents() {
      const roster = loadBundledAssistantsRoster();
      const nameOf = new Map(roster.map(r => [r.id, r.name || r.shortName || r.id]));
      const out = new Map(); let ok = 0; let lastErr = null;
      let ids = null; const roleOf = (id) => { ids ??= bundledIdentities(); const i = ids.get(id); return i?.tagline || i?.description || null; };
      try {
        const ep = resolveEndpoint('v1.tools.agents.list');
        const d = await client.get(ep.path, { service: ep.service, retries: 0 }); // authenticated: the collector's default-deny gate 401s a noAuth read
        for (const id of Object.keys(d?.agentTools || {})) out.set(id, { agent_id: id, name: nameOf.get(id) || id, role: roleOf(id), status: 'registered' });
        ok++;
      } catch (e) { lastErr = e; for (const r of roster) out.set(r.id, { agent_id: r.id, name: nameOf.get(r.id), role: roleOf(r.id) }); if (roster.length) ok++; }
      try {
        const ep = resolveEndpoint('agents.list', { orgId: orgId() });
        const rows = listOf(await client.get(ep.path, { service: ep.service, query: { includeTools: 'false' }, retries: 0 }), 'agents', 'data', 'items');
        for (const r of rows || []) if (r.agent_id && !out.has(r.agent_id)) out.set(r.agent_id, { agent_id: r.agent_id, name: r.name || r.agent_id, role: r.description || null, status: r.status || null });
        if (rows) ok++;
      } catch (e) { lastErr = lastErr || e; }
      if (!ok) throw lastErr || new Error('no agent list available');
      const list = [...out.values()];
      // The live registry failed and the bundled roster stood in: say so, so a miss is never read as "no such agent".
      if (lastErr) Object.defineProperty(list, 'listError', { value: lastErr });
      return list;
    },
    /** -> saved turns of one of YOUR conversations, oldest first [{ id, role, content }]; [] when none or not yours. */
    async conversationTurns(conversationId) {
      const d = await client.get(`/api/v1/conversations/${encodeURIComponent(conversationId)}/turns`, { service: 'collector', query: { limit: 200 }, retries: 0 });
      const rows = listOf(d, 'turns');
      if (!rows) throw new Error('unexpected response');
      return rows;
    },
    /** AS-6 (evidence): the one witnessed AEE envelope for a /sessions attach|kill (bounded 3s, never throws). */
    witnessSession(info) { return witnessOf(info); },
    /** AS-18: one host's durable restore record (GET /api/v1/live-sessions/restore-points?host=); an error body throws. */
    async restorePoints(host) {
      const d = await client.get('/api/v1/live-sessions/restore-points', { service: 'collector', retries: 0, query: { host } });
      if (!d || !Array.isArray(d.points)) throw new Error((d && d.error) || 'unexpected response');
      return d.points;
    },
    /** -> the org-wide live index (GET /api/v1/sessions, QUOXON J1): { rows, groups, counts, sources }. */
    async sessionsIndex() {
      const d = await client.get('/api/v1/sessions', { service: 'collector', retries: 0 });
      if (!d || !Array.isArray(d.groups)) throw new Error('unexpected response');
      return d;
    },
    /** AS-20: the org's live-session register rows (GET /api/v1/live-sessions), each with its own self_status. */
    async liveSessions() {
      const ep = resolveEndpoint('v1.liveSessions.list');
      const d = await client.get(ep.path, { service: ep.service, retries: 0 });
      if (!d || !Array.isArray(d.sessions)) throw new Error('unexpected response');
      return d.sessions;
    },
    /** AS-22: the QuoxPlan stream ids of this org's roadmaps (at most 3), for the /sessions stream type. */
    async planStreamIds() {
      const rl = resolveEndpoint('quoxplan.roadmaps.list');
      const rms = ((await client.get(rl.path, { service: rl.service, retries: 0 })) || {}).roadmaps || [];
      const ids = [];
      for (const rm of rms.slice(0, 3)) {
        const ep = resolveEndpoint('quoxplan.roadmap.streams.list', { roadmapId: encodeURIComponent(rm.id) });
        const d = await client.get(ep.path, { service: ep.service, retries: 0, query: { lens: 'all' } });
        for (const x of (d && d.streams) || []) if (x && x.id) ids.push(x.id);
      }
      return ids;
    },
    /** QINTEL /proposals new: this org's QuoxPlan roadmaps ({ id, name }), the `quox plan roadmaps` read. Throws on failure. */
    async planRoadmaps() {
      const rl = resolveEndpoint('quoxplan.roadmaps.list');
      const d = await client.get(rl.path, { service: rl.service, retries: 0 });
      if (!d || !Array.isArray(d.roadmaps)) throw new Error('unexpected response');
      return d.roadmaps.filter((r) => r && typeof r.id === 'string').map((r) => ({ id: r.id, name: typeof r.name === 'string' ? r.name : '' }));
    },
    /** AS-20: one QuoxPlan stream's detail (its phases), for the 'x of y stages' a session's status names. */
    async planStream(id) {
      const ep = resolveEndpoint('quoxplan.stream.get', { id: encodeURIComponent(String(id)) });
      return client.get(ep.path, { service: ep.service, retries: 0 });
    },
    /** GET /api/consent: this user's AI data sharing record ({ ai_data_sharing_consent, provider_consent }). */
    async consentStatus() {
      const ep = resolveEndpoint('consent.list');
      return client.get(ep.path, { service: ep.service, retries: 0 });
    },
    /** Grant AI data sharing consent for one provider (the user's own act; keeps the other providers' settings). */
    async grantConsent(provider) {
      const lst = resolveEndpoint('consent.list');
      let cur = null; try { cur = await client.get(lst.path, { service: lst.service, retries: 0 }); } catch { cur = null; }
      const ep = resolveEndpoint('consent.create');
      await client.post(ep.path, { service: ep.service, body: grantBody(cur, provider), retries: 0 });
      return true;
    },
    /** Record a contact opt-in as THIS person (POST /api/v1/commanderq/contactability/policy/grant; human-only, needs a lawful basis). */
    async grantContactability(body) {
      return client.post('/api/v1/commanderq/contactability/policy/grant', { service: 'collector', body, retries: 0 });
    },
    /** The dashboard address to print (never localhost when a better one is known). */
    async dashboardBase() {
      const profileUrl = config.getActiveProfile?.()?.url || config.getBaseUrl();
      return resolveDashboardBase({ serverApp: await serverAppUrl(), profileUrl, journeyUrl: journeyUrl(), lanIp: detectLanIp() }).url;
    },
    /** POST /api/v1/conversations/:id/compact (server-side summary; a model call, so a long timeout and never retried). */
    async compactConversation(conversationId) {
      return client.post(`/api/v1/conversations/${encodeURIComponent(conversationId)}/compact`, { service: 'collector', body: {}, retries: 0, timeout: 180000 });
    },
    /** GET /api/v1/conversations/:id/context -> { turns, compacted_turns, summary_present, summary_at, tokens, provider, model }. */
    async conversationContext(conversationId) {
      return client.get(`/api/v1/conversations/${encodeURIComponent(conversationId)}/context`, { service: 'collector', retries: 0 });
    },
    /** Persistent memory answers for this login (the same call as `quox memory stats`). -> { ok } | { ok:false, error }. */
    async memoryStatus() {
      try {
        const ep = resolveEndpoint('memory.stats.list');
        await client.get(ep.path, { service: ep.service, retries: 0 });
        return { ok: true };
      } catch (e) { return { ok: false, error: e?.status ? `HTTP ${e.status}` : (e?.message || 'failed') }; }
    },
    /** The `quox doctor` checks, run in this process. */
    async doctorChecks() { const { runDoctorChecks } = await import('../commands/doctor.js'); return runDoctorChecks({ config }); },
    /** C4: the `quox server status` panel rows for the local install. -> { ok, rows } | { ok:false, error }. */
    async serverStatus() {
      const { createSys } = await import('../server/sys.js');
      const { resolveInstall, backupsRoot } = await import('../server/install.js');
      const { gatherStatus, statusRows, defaultUrls } = await import('../server/status.js');
      const sys = createSys();
      const install = await resolveInstall({ sys });
      if (install.error) return { ok: false, error: install.error };
      const st = await gatherStatus({ install, sys, urls: defaultUrls(config), backups: backupsRoot() });
      return { ok: true, rows: statusRows(st) };
    },
    /** /dashboard: mint a one-time sign-in link for this profile (see slash/dashboard.js). Never throws; kind 'link' | 'plain' | 'error'. */
    async dashboardLink(page) {
      const { runDashboard } = await import('./slash/dashboard.js');
      const profileUrl = config.getActiveProfile?.()?.url || config.getBaseUrl();
      const baseUrl = resolveDashboardBase({ serverApp: await serverAppUrl(), profileUrl, journeyUrl: journeyUrl(), lanIp: detectLanIp() }).url;
      return runDashboard({ page, baseUrl, mint: () => { const ep = resolveEndpoint('auth.login-link'); return client.post(ep.path, { service: ep.service, body: {}, retries: 0 }); } });
    },
    /** Z2H-R3: the address to print for the host installer (never localhost when a better one is known). */
    async hostsBaseUrl() {
      let collectorUrl = null; try { collectorUrl = new URL(config.getServiceUrl('collector')).origin; } catch { /* none */ }
      return resolveCollectorBase({ collectorUrl, serverApp: await serverAppUrl(), journeyUrl: journeyUrl(), lanIp: detectLanIp() }).url;
    },
    /** Z2H-3c: can `${base}/install` be served? -> { ok, status } or null when unreachable (never throws, 4 s cap). */
    async hostInstallCheck(base) {
      if (!base || /^<|example/.test(String(base))) return null;
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000);
      try { const r = await fetch(`${String(base).replace(/\/+$/, '')}/install`, { method: 'GET', signal: ctl.signal }); try { await r.body?.cancel?.(); } catch { /* drained */ } return { ok: r.ok, status: r.status }; }
      catch { return null; } finally { clearTimeout(t); }
    },
    /** TUI-STATUS: the registered server this quox runs on -> { name, role, remote } | null (unregistered or any failure). */
    async serverChip() {
      const { resolveServerChip } = await import('./serverChip.js');
      const { loadRegistry } = await import('../server/devServers.js');
      let registry = { servers: {} };
      try { registry = { servers: (await loadRegistry({ client })).servers }; } catch { /* unreadable registry: no purpose shown */ }
      return resolveServerChip({
        registry,
        url: config.getActiveProfile?.()?.url || config.getBaseUrl?.() || null,
        listHosts: async () => { const ep = resolveEndpoint('v1.fleet.hosts.list'); const d = await client.get(ep.path, { service: ep.service, retries: 0, timeout: 5000 }); return d?.hosts || d; }
      });
    },
    /** DEVFLEET: the registered dev servers (same rows as `quox server list`) -> rows[]; throws on a Bastion read failure. */
    async devServers() {
      const [{ loadRegistry, buildRows, hereIdentity }] = [await import('../server/devServers.js')];
      const ep = resolveEndpoint('v1.fleet.hosts.list');
      const d = await client.get(ep.path, { service: ep.service, retries: 0, timeout: 5000 });
      const hosts = d?.hosts || d;
      if (!Array.isArray(hosts)) throw new Error('unexpected response');
      { const reg = await loadRegistry({ client }); return buildRows(hosts, { servers: reg.servers, defaults: reg.defaults }, hereIdentity()); }
    },
    serverUrl() { try { return new URL(config.getServiceUrl('collector')).origin; } catch { return null; } },
    /** /config settings on the active profile. */
    settings() { try { const q = config.getActiveProfile?.()?.quoxon; return q && typeof q === 'object' ? { ...q } : {}; } catch { return {}; } },
    saveSetting(id, value) {
      try { const prof = config.getActiveProfile?.(); if (!prof) return false; prof.quoxon = { ...(prof.quoxon || {}), [id]: value }; config.save?.(); return true; } catch { return false; }
    },
    /** Slash command run counts (slash/useCounts.js) on the active profile, beside the /config settings; the palette ranks with them. */
    saveUseCounts(map) {
      try { const prof = config.getActiveProfile?.(); if (!prof) return false; prof.quoxon = { ...(prof.quoxon || {}), slashUse: map }; config.save?.(); return true; } catch { return false; }
    },
    /** -> [{ id, title, updated_at, turn_count }] ; GET /api/v1/conversations (title is server-derived, no rename route). */
    async conversations(limit = 20) {
      const d = await client.get('/api/v1/conversations', { service: 'collector', query: { limit }, retries: 0 });
      const rows = listOf(d, 'conversations');
      if (!rows) throw new Error('unexpected response');
      return rows;
    },
    /**
     * Same call as `quox slot checkout <name> --create --session <s>` (cli/lib/commands/slot.js), then the same
     * local held-slots record. The hold keeper and slot wait loop are NOT started here.
     * -> { ok:true, slot } | { ok:false, message }.
     */
    /**
     * /gripe: the same governed path as `quox gripe --yes` (the GRIPE agent over chat, then the deterministic
     * file when the agent did not). The client asks the user first, so the agent is told to file without asking.
     * -> { ok:true, response, url, superseded, notes } | { ok:false, message }.
     */
    async gripe(text, { yes = true, repo = null } = {}) {
      return fileOrQueue({
        text, repo, queue: gripeStore,
        run: async (key) => {
          const options = { yes, idempotencyKey: key, queueRetryable: true, ...(repo ? { repo } : {}) };
          const data = await askGripe({ client, complaint: text, yes, orgId: orgId() });
          const r = await settleGripe({ client, data, complaint: text, options, orgId: orgId() });
          return { response: r.response, url: r.url, superseded: r.superseded, notes: r.notes };
        },
      });
    },
    /** GRIPE-QUEUE: file what is queued (at most once per 2 minutes). -> { ran, filed:[{text,url}], expired:[{text}], pending }. */
    async gripeRetry({ force = false } = {}) {
      return gripeStore.retry(makeRetryFiler({ fileDeterministically, client, orgId: orgId() }), { force });
    },
    /** GRIPE-QUEUE: queued plus recently filed gripes, oldest first. */
    gripes() { return gripeStore.list(); },
    /**
     * /feedback: POST the previewed payload to the public quox.ai feedback API (not the org's server, not GitHub).
     * Anonymous by design: no token, cookie, org or profile goes with it. -> { ok:true, id, url } | { ok:false, message }.
     */
    async feedback(payload, { version = null } = {}) { return sendFeedback(payload, { version }); },
    /** Installed, enabled plugin ids for the org (GET plugins.list, as `quox plugin list`). Throws on failure so it never reads as "none". */
    async installedPlugins() {
      const id = orgId();
      if (!id) throw new Error('no org');
      const ep = resolveEndpoint('plugins.list', { orgId: id });
      const data = await client.get(ep.path, { service: ep.service, retries: 0 });
      const rows = listOf(data, 'plugins', 'data', 'items');
      if (!rows) throw new Error('unexpected response');
      return rows.filter(r => r.is_enabled !== false && r.is_enabled !== 0).map(r => r.plugin_id).filter(Boolean);
    },
    /** /todo: add an Action Tracker item as the logged-in user (the same core as `quox actions add`). Throws on failure. -> the item. */
    async todoAdd(text) { return addActionItem(client, { title: text }); },
    /** /todos: the whole board { backlog, doing, done }, every page. Throws on failure so it never reads as "none". */
    async todoList() { return listBoard(client); },
    /** /todo move: move one item (real id) to todo, doing or done. -> the item. */
    async todoMove(id, status) { return moveActionItem(client, id, status); },
    /** /callmeforapprovals: { action, after, quiet } -> { data, changed } (same core as `quox approvals call-me`). Throws on failure. */
    async callMe(args) { return runCallMe(client, args); },
    /** -> [{ plugin_id, version, is_enabled, ... }] every plugin installed for the org (GET plugins.list, as `quox plugin list`). Throws on failure. */
    async pluginList() {
      const id = orgId();
      if (!id) throw new Error('no org');
      const ep = resolveEndpoint('plugins.list', { orgId: id });
      const rows = listOf(await client.get(ep.path, { service: ep.service, retries: 0 }), 'plugins', 'data', 'items');
      if (!rows) throw new Error('unexpected response');
      return rows;
    },
    /** One installed plugin's record (GET plugins.get, as `quox plugin get`), or null when unknown (404). */
    async pluginGet(pluginId) {
      const id = orgId();
      if (!id) throw new Error('no org');
      const ep = resolveEndpoint('plugins.get', { orgId: id, pluginId });
      try { const d = await client.get(ep.path, { service: ep.service, retries: 0 }); return d?.plugin || d; }
      catch (e) { if (e?.status === 404) return null; throw e; }
    },
    /** /budget: the org's budgets (GET budgets.list on quoxflow with org_id, as `quox budget list`). Throws on failure so it never reads as "none". */
    async budgetList() {
      const id = orgId();
      if (!id) throw new Error('no org');
      const ep = resolveEndpoint('budgets.list');
      const d = await client.get(ep.path, { service: ep.service, query: { org_id: id }, retries: 0 });
      const rows = listOf(d?.data, 'budgets') || listOf(d, 'budgets');
      if (!rows) throw new Error('unexpected response');
      return rows;
    },
    /** /budget <id>: one budget (GET budgets.get with org_id, as `quox budget get`), or null when unknown (404). */
    async budgetGet(budgetId) {
      const id = orgId();
      if (!id) throw new Error('no org');
      const ep = resolveEndpoint('budgets.get', { id: encodeURIComponent(String(budgetId)) });
      try { const d = await client.get(ep.path, { service: ep.service, query: { org_id: id }, retries: 0 }); return d?.data?.budget || d?.budget || null; }
      catch (e) { if (e?.status === 404) return null; throw e; }
    },
    /** Fleet hosts already connected (tips skip the QuoxAgent tip when > 0). GET agents list; throws on failure so a failure never reads as "no hosts". */
    async hostCount() {
      const ep = resolveEndpoint('v1.agents.list');
      const rows = listOf(await client.get(ep.path, { service: ep.service, retries: 0 }), 'agents', 'data', 'items');
      if (!rows) throw new Error('unexpected response');
      return rows.length;
    },
    /** -> [{ name, host_name, assigned_to, ... }] ; GET /api/v1/slots (throws on failure, never reads as empty). */
    /** AS-13 OCULUS lane (oculusLane.js): the rows-only feed, no model. Throws the HTTP error (status kept). */
    async oculusFeed({ since = null, limit = null } = {}) {
      const ep = resolveEndpoint('oculus.feed');
      const query = {}; if (since) query.since = String(since); if (limit) query.limit = Number(limit);
      return client.get(ep.path, { service: ep.service, query, retries: 0 });
    },
    /** AS-13 /oculus watch: who holds OCULUS (its attach lease). Throws the HTTP error (status kept). */
    async oculusAttachStatus() {
      const ep = resolveEndpoint('agent-attach.status', { agentId: 'oculus' });
      return client.get(ep.path, { service: ep.service, retries: 0 });
    },
    /** AS-13 /oculus watch: the signed-in user (GET /api/auth/me), so the watcher is only turned on by OCULUS's holder. */
    async whoAmI() {
      const ep = resolveEndpoint('auth.me.list');
      return client.get(ep.path, { service: ep.service, retries: 0 });
    },
    /** AS-13: the slot this window's session holds, else route owner-decider. */
    async oculusHeldSlot({ session = null } = {}) {
      const ep = resolveEndpoint('oculus.held-slot');
      return client.get(ep.path, { service: ep.service, query: session ? { session: String(session) } : {}, retries: 0 });
    },
    /**
     * AS-13: one OCULUS lane turn. The same governed chat path as `quox oculus ask` (agent oculus, the lane's own
     * conversation id as the continuation); nothing from the main lane (context, held slot, history) rides along.
     */
    async *oculusAsk({ turnId, message, conversationId = null, auto = false }, signal) {
      const body = buildStreamQuery({ queryId: turnId, message, agent: 'oculus', sessionId: conversationId || undefined });
      body.turn_id = turnId;
      if (auto === true) body.auto = true; // VULCAN review 1: the server records this turn as tainted (not the person's say-so)
      if (conversationId) body.conversation_id = conversationId;
      const ep = resolveEndpoint('chat.stream');
      const cur = { lastSeq: 0, finished: false, conversationId: conversationId || null };
      const drop = yield* readTurn((sig) => client.stream(ep.path, { service: ep.service, body, signal: sig, untilClose: true }), cur, signal);
      if (drop?.error) throw drop.error; // a dropped lane turn is said, never silently retried
    },
    async slots() {
      const ep = resolveEndpoint('v1.slots.list');
      const rows = listOf(await client.get(ep.path, { service: ep.service, retries: 0 }), 'slots');
      if (!rows) throw new Error('unexpected response');
      return rows;
    },
    /**
     * Post a message into a slot room (same call as `quox slot say`). QUOXON-MESH: `from` signs it as this window
     * ("quox1 (Adam)"); `fast` answers once the line is in the slot, without waiting on the chat-app bridges.
     * -> { ok:true, message } | { ok:false, message, status }.
     */
    /**
     * Does this slot name exist in one of the user's OWN orgs? Reads only, never sends. Same rules as slotSay: name@org
     * targets one membership; two other orgs holding the name is { found:true, ambiguous:true } (the send path then asks).
     * -> { found:boolean, ambiguous?:true }. Throws when the membership list itself cannot be read.
     */
    async slotLocate(name) {
      const slug = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      const clientFor = async (oid) => (oid === orgId() ? client : clientForOrg(oid));
      const listed = async (oid, nm) => {
        const ep = resolveEndpoint('v1.slots.list');
        const rows = listOf(await (await clientFor(oid)).get(ep.path, { service: ep.service, retries: 0 }), 'slots') || [];
        return rows.some(r => String(r?.name || '').toLowerCase() === String(nm).toLowerCase());
      };
      const oe = resolveEndpoint('orgs.list'); const d = await client.get(oe.path, { service: oe.service });
      const orgs = (Array.isArray(d) ? d : (d?.organizations || d?.orgs || d?.data || [])).filter(o => o?.id).map(o => ({ id: o.id, name: o.name || o.id }));
      const at = String(name).indexOf('@');
      if (at > 0) {
        const raw = String(name).slice(at + 1); const frag = slug(raw);
        const hit = frag ? orgs.filter(o => o.id === raw || slug(o.name) === frag) : [];
        const pick = hit.length ? hit : orgs.filter(o => frag && slug(o.name).startsWith(frag));
        if (pick.length !== 1 || !clientForOrg) return { found: false };
        return { found: await listed(pick[0].id, String(name).slice(0, at)) };
      }
      if (await listed(orgId(), name)) return { found: true };
      if (!clientForOrg) return { found: false };
      const hits = [];
      for (const o of orgs) { if (o.id === orgId()) continue; try { if (await listed(o.id, name)) hits.push(o); } catch { /* an org that cannot be listed is not a candidate */ } }
      return hits.length > 1 ? { found: true, ambiguous: true } : { found: hits.length === 1 };
    },
    /**
     * QUOXON RUN-REQUEST: record the human's decision on a slot run request BEFORE anything runs (the server is the
     * gate: human only, never the sender's own identity, once, before expiry). body { decision: 'run'|'decline', cmd?, from? }.
     * -> { ok: true, runRequest } | { ok: false, legacy: true } (a server without run-request records: 404 with no code)
     *  | { ok: false, status, code, message }.
     */
    async slotRunDecide(name, id, body, { stepUp = null } = {}) { // VULCAN: a run carries the step-up token (x-step-up-token)
      const ep = resolveEndpoint('v1.slots.run.decide', { name, id });
      try { const d = await client.post(ep.path, { service: ep.service, retries: 0, headers: stepUp || {}, body: { ...body, org_id: orgId() } }); return { ok: true, runRequest: d?.run_request || null }; }
      catch (e) { return runRequestFail(e); }
    },
    /**
     * QUOXIDENTITY AS-10(e): the run requests waiting for an org OWNER in this org (sent to a slot no person holds). Same
     * call as `quox run-request pending`. -> { ok: true, rows } | { ok: false, legacy?, status, code, message }.
     */
    async ownerRunPending() {
      const ep = resolveEndpoint('v1.runRequests.pending');
      try { const d = await client.get(ep.path, { service: ep.service, retries: 0, query: { org_id: orgId() } }); return { ok: true, rows: Array.isArray(d?.run_requests) ? d.run_requests : [] }; }
      catch (e) { return runRequestFail(e); }
    },
    /**
     * QUOXIDENTITY AS-10(e): an owner claims one (same call as `quox run-request decide`). body { decision: 'y'|'n', window }.
     * y carries a step-up token bound to run_request:<id>. -> { ok: true, runRequest, command, command_hash } (the command
     * the window may run, y only) | { ok: false, status, code, message }.
     */
    async ownerRunDecide(id, body, { stepUp = null } = {}) {
      const ep = resolveEndpoint('v1.runRequests.decide', { id });
      try {
        const d = await client.post(ep.path, { service: ep.service, retries: 0, headers: stepUp || {}, body: { ...body, org_id: orgId() } });
        return { ok: true, runRequest: d?.run_request || null, command: typeof d?.command === 'string' ? d.command : null, command_hash: typeof d?.command_hash === 'string' ? d.command_hash : null };
      } catch (e) { return runRequestFail(e); }
    },
    /** The result of a run the human approved here: exit code, signal, duration, redacted bounded output. */
    async slotRunResult(name, id, body) {
      const ep = resolveEndpoint('v1.slots.run.result', { name, id });
      try { const d = await client.post(ep.path, { service: ep.service, retries: 0, body: { ...body, org_id: orgId() } }); return { ok: true, runRequest: d?.run_request || null }; }
      catch (e) { return runRequestFail(e); }
    },
    /**
     * Ask the session holding a slot to run a control command (the same call as `quox slot control <slot> <command> --wait`;
     * the server allows human org owners and admins only, the keeper acks within 40 s).
     * -> { ok:true, controlId, row:{ status, result } } | { ok:true, controlId, timedOut:true } | { ok:false, status, code, message }.
     */
    async slotControl(name, command, { wait = true } = {}) {
      try { const r = await requestSlotControl({ client, name, command, orgId: orgId(), wait }); return { ok: true, controlId: r.controlId || null, row: r.row || null, ...(r.timedOut ? { timedOut: true } : {}) }; }
      catch (e) { return { ok: false, status: e?.status || null, code: e?.code || e?.body?.error || e?.detail?.error || null, message: e?.message || 'failed' }; }
    },
    /** SLOTS-REPLY2: the window registers how to name its checkout session; slotSay then sends it as holder_session. */
    bindHolderSession(fn) { holderSessionFn = typeof fn === 'function' ? fn : null; },
    async slotSay(name, text, { from = null, fast = false, roomSession = null, fromSlot = null, holderSession = holderSessionFn ? holderSessionFn() : null, anyOrg = true } = {}) {
      const send = async (cl, oid) => {
        const ep = resolveEndpoint('v1.slots.say', { name });
        // SLOTS-REPLY: fromSlot is this window's held slot, its reply address (the server verifies the hold).
        const d = await cl.post(ep.path, { service: ep.service, retries: 0, body: { text, org_id: oid, ...(roomSession ? { room_session: roomSession } : from ? { from } : {}), ...(!roomSession && fromSlot ? { from_slot: fromSlot } : {}), ...(!roomSession && holderSession ? { holder_session: holderSession } : {}), ...(fast ? { bridge_report: false } : {}) } });
        return { ok: true, message: d?.message || null, roomPending: d?.room_pending === true, presence: d?.presence || null, humanPresence: d?.human_presence || null };
      };
      const fail = (e) => {
        if (slotsUnlicensed(e)) return { ok: false, unlicensed: true, status: 403, message: SLOTS_UNLICENSED };
        return { ok: false, message: e?.status === 404 ? `no slot named ${name}` : (e?.message || 'failed'), status: e?.status || null };
      };
      // The user's own memberships (orgs.list is scoped to the caller); nothing outside this list is ever tried.
      const memberOrgs = async () => {
        try {
          const oe = resolveEndpoint('orgs.list'); const d = await client.get(oe.path, { service: oe.service });
          return (Array.isArray(d) ? d : (d?.organizations || d?.orgs || d?.data || [])).filter(o => o?.id).map(o => ({ id: o.id, name: o.name || o.id }));
        } catch { return []; }
      };
      const slug = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      const clientFor = async (oid) => (oid === orgId() ? client : clientForOrg(oid));
      const at = String(name).indexOf('@');
      if (at > 0) { // name@org: exactly that membership, never the others
        const base = String(name).slice(0, at); const frag = slug(String(name).slice(at + 1));
        const orgs = anyOrg && clientForOrg ? await memberOrgs() : [];
        const hit = frag ? orgs.filter(o => o.id === String(name).slice(at + 1) || slug(o.name) === frag) : [];
        const pick = hit.length ? hit : orgs.filter(o => frag && slug(o.name).startsWith(frag));
        if (pick.length !== 1) return { ok: false, status: 404, message: pick.length ? `"${name}" matches several of your orgs: ${pick.map(o => `${base}@${slug(o.name)}`).join(', ')}` : `no slot named ${name}` };
        try { const r = await send(await clientFor(pick[0].id), pick[0].id); return { ...r, viaOrgId: pick[0].id, viaOrgName: pick[0].name }; } catch (e) { return { ...fail(e), viaOrgId: pick[0].id, viaOrgName: pick[0].name }; }
      }
      let first;
      try { return await send(client, orgId()); } catch (e) { first = fail(e); }
      // HITL-INBOX-BAR: a window in another org cannot see a slot that lives in the profile's home org. Same user, same
      // sessions (not a cross-tenant leak): look in the user's other orgs only, each on a token for THAT org.
      if (!anyOrg || first.status !== 404 || !clientForOrg) return first;
      const tried = new Set([orgId()]);
      const orgs = await memberOrgs();
      const nameOf = (oid) => orgs.find(o => o.id === oid)?.name || null;
      // 1. Find it without sending: list slots per other org. Two orgs hold the name: ask, never pick.
      const hits = [];
      for (const o of orgs) {
        if (tried.has(o.id)) continue;
        try {
          const ep = resolveEndpoint('v1.slots.list');
          const rows = listOf(await (await clientFor(o.id)).get(ep.path, { service: ep.service, retries: 0 }), 'slots') || [];
          if (rows.some(r => String(r?.name || '').toLowerCase() === String(name).toLowerCase())) hits.push(o);
        } catch { /* an org that cannot be listed is not a candidate here; the probe below still covers it */ }
      }
      if (hits.length > 1) {
        const choices = hits.map(o => ({ orgId: o.id, orgName: o.name, ref: `${name}@${slug(o.name)}` }));
        return { ok: false, ambiguous: true, choices, status: null, message: `"${name}" exists in more than one of your orgs: ${choices.map(c => `${c.ref} (${c.orgName})`).join(', ')}. Say which, e.g. /say ${choices[0].ref} ...` };
      }
      const order = hits.map(o => o.id);
      if (!order.length) { // nothing listed it: fall back to trying the home org, then each membership
        try { const home = config.getAuth?.()?.org_id; if (home) order.push(home); } catch { /* no home org known */ }
        for (const o of orgs) order.push(o.id);
      }
      for (const oid of order) {
        if (tried.has(oid)) continue; tried.add(oid);
        try {
          const cl = await clientFor(oid);
          const r = await send(cl, oid);
          return { ...r, viaOrgId: oid, viaOrgName: nameOf(oid) };
        } catch (e) { const f = fail(e); if (f.status !== 404) return { ...f, viaOrgId: oid, viaOrgName: nameOf(oid) }; } // the slot is there but refused: that is the real answer
      }
      return first;
    },
    /**
     * QUOXIDENTITY AS-21: file a say for later (`/slot say <slot> --at <time>`); the collector sends it once at sendAt
     * through the normal say. This org only. -> { ok: true, scheduled } | { ok: false, message, status }.
     */
    async slotSchedule(name, text, sendAt, { from = null, fromSlot = null, holderSession = holderSessionFn ? holderSessionFn() : null } = {}) {
      const ep = resolveEndpoint('v1.slots.schedule', { name });
      try {
        const d = await client.post(ep.path, { service: ep.service, retries: 0, body: { text, send_at: sendAt, org_id: orgId(), ...(from ? { from } : {}), ...(fromSlot ? { from_slot: fromSlot } : {}), ...(holderSession ? { holder_session: holderSession } : {}) } });
        return { ok: true, scheduled: d?.scheduled || null };
      } catch (e) {
        if (slotsUnlicensed(e)) return { ok: false, unlicensed: true, status: 403, message: SLOTS_UNLICENSED };
        return { ok: false, status: e?.status || null, message: e?.status === 404 ? `no slot named ${name}` : (e?.body?.error || e?.code || e?.message || 'failed') };
      }
    },
    /** QUOXON-BROADCAST: fan a message out to the org's held slots. -> { ok:true, data } | { ok:false, message, status }. */
    async slotBroadcast({ text, slots = null, priority = 'normal', ack = false, active = false, dryRun = false, from = null } = {}) {
      const ep = resolveEndpoint('v1.slots.broadcast');
      try {
        const data = await client.post(ep.path, { service: ep.service, retries: 0, body: { text, priority, ack, ...(active ? { active: true } : {}), ...(dryRun ? { dry_run: true } : {}), org_id: orgId(), ...(slots ? { slots } : {}), ...(from ? { from } : {}) } });
        return { ok: true, data };
      } catch (e) {
        if (slotsUnlicensed(e)) return { ok: false, unlicensed: true, status: 403, message: SLOTS_UNLICENSED };
        return { ok: false, message: e?.message || 'failed', status: e?.status || null };
      }
    },
    async slotBroadcastStatus(id) {
      const ep = resolveEndpoint('v1.slots.broadcast.get', { id });
      try { return { ok: true, data: await client.get(ep.path, { service: ep.service, retries: 0, query: { org_id: orgId() } }) }; } catch (e) { return { ok: false, message: e?.message || 'failed', status: e?.status || null }; }
    },
    // POKE-WAKE: slot control (server allows a human org owner/admin only; agents are refused).
    async slotControl(slot, command) {
      const ep = resolveEndpoint('v1.slots.control', { name: slot });
      try { return { ok: true, data: await client.post(ep.path, { service: ep.service, retries: 0, body: { command, org_id: orgId() } }) }; } catch (e) { return { ok: false, message: e?.message || 'failed', status: e?.status || null }; }
    },
    async slotControlGet(slot, id) {
      const ep = resolveEndpoint('v1.slots.control.get', { name: slot, id });
      try { return { ok: true, data: await client.get(ep.path, { service: ep.service, retries: 0, query: { org_id: orgId() } }) }; } catch (e) { return { ok: false, message: e?.message || 'failed', status: e?.status || null }; }
    },
    async slotAck(id, slot) {
      const ep = resolveEndpoint('v1.slots.broadcast.ack', { id });
      try { return { ok: true, data: await client.post(ep.path, { service: ep.service, retries: 0, body: { slot, org_id: orgId() } }) }; } catch (e) { return { ok: false, message: e?.message || 'failed', status: e?.status || null }; }
    },
    /** QLOOP-LIVE: the org's loops, newest first (GET /api/v1/loops) -> { loops:[{ objective_id, title, state, created_at }] }. */
    async loopList() {
      return client.get('/api/v1/loops', { service: 'collector', retries: 0, timeout: 8000, query: { limit: 20 } });
    },
    /** QLOOP-LIVE: one loop's snapshot (GET /api/v1/loops/:id). Throws on failure (the card decides what a failure means). */
    async loopSnapshot(id) {
      return client.get(`/api/v1/loops/${encodeURIComponent(id)}`, { service: 'collector', retries: 0, timeout: 8000 });
    },
    /** QLOOP-LIVE: one loop's events (SSE; ?since resumes). Yields { event_seq, type, ... }; ends after loop.finished or a drop. */
    async *loopEvents(id, { since = null } = {}, signal) {
      yield* client.stream(`/api/v1/loops/${encodeURIComponent(id)}/events`, { service: 'collector', query: { since }, signal, untilClose: true });
    },
    /** QUOXON-MESH: the slot's live messages (SSE). Yields { type: 'connected' | 'slot.message' | 'reconnect' }. */
    async *slotStream(name, { since = null, excludeFrom = null, session = null } = {}, signal) {
      const ep = resolveEndpoint('v1.slots.stream', { name });
      yield* client.stream(ep.path, { service: ep.service, query: { org_id: orgId(), since, exclude_from: excludeFrom, ...(session ? { session } : {}) }, signal, untilClose: true });
    },
    /** QUOXON-ROOMS: join / leave a slot as a room (no hold). -> { ok, already? | removed? } | { ok:false, message, status }. */
    async slotJoin(name, session, person = null) {
      const ep = resolveEndpoint('v1.slots.join', { name });
      try { const d = await client.post(ep.path, { service: ep.service, retries: 0, body: { session, ...(person ? { person } : {}), org_id: orgId() } }); return { ok: true, already: d?.already === true }; }
      catch (e) { return { ok: false, message: e?.status === 404 ? `no slot named ${name}` : (e?.message || 'failed'), status: e?.status || null }; }
    },
    async slotLeave(name, session) {
      const ep = resolveEndpoint('v1.slots.leave', { name });
      try { const d = await client.post(ep.path, { service: ep.service, retries: 0, body: { session, org_id: orgId() } }); return { ok: true, removed: d?.removed === true }; }
      catch (e) { return { ok: false, message: e?.message || 'failed', status: e?.status || null }; }
    },
    /** The rooms this session has joined (server truth, survives a restart). -> [{ slot_name, joined_at }]; throws on failure. */
    async slotRooms(session) {
      const ep = resolveEndpoint('v1.slots.rooms');
      const d = await client.get(ep.path, { service: ep.service, retries: 0, query: { session, org_id: orgId() } });
      return Array.isArray(d?.rooms) ? d.rooms : [];
    },
    /** QUOXON 2026-11-13: this org's run-request records (same call as `quox run-request list`), so a restored window re-arms only ones still pending. */
    async runRequests({ slot = null, status = null, limit = 50 } = {}) {
      const ep = resolveEndpoint('v1.runRequests.list');
      let d;
      try { d = await client.get(ep.path, { service: ep.service, retries: 0, query: { org_id: orgId(), limit, ...(slot ? { slot } : {}), ...(status ? { status } : {}) } }); }
      catch (e) { if (slotsUnlicensed(e)) return []; throw e; } // TUI-RUNREQ: no QuoxSlots licence in this org = no slots, so no run requests (a definite none, never "could not check")
      if (!Array.isArray(d?.run_requests)) throw new Error('unexpected response');
      return d.run_requests;
    },
    /** Long-poll fallback for a server without the stream route (same call as `quox slot wait`). */
    async slotWait(name, { since = null, excludeFrom = null } = {}) {
      const ep = resolveEndpoint('v1.slots.wait', { name });
      return client.get(ep.path, { service: ep.service, retries: 0, timeout: 40000, query: { org_id: orgId(), since, exclude_from: excludeFrom, timeout_ms: 25000 } });
    },
    /** Last `limit` messages of a slot, oldest first (same call as `quox slot read`). Throws on failure. */
    async slotMessages(name, limit = 20) {
      const ep = resolveEndpoint('v1.slots.messages', { name });
      const rows = listOf(await client.get(ep.path, { service: ep.service, retries: 0, query: { org_id: orgId(), limit } }), 'messages');
      if (!rows) throw new Error('unexpected response');
      return rows;
    },
    /** AS-24: the identities the server names this signed-in human by (deriveCallerIdentity: email, else user:<id>), to match a run request's decider. */
    myIdentities() {
      try { const a = config.getAuth?.() || {}; return [a.email || null, a.user_id ? `user:${a.user_id}` : null].filter(Boolean); } catch { return []; }
    },
    /** The signed-in human's display name for slot lines (display_name, else the email's local part). */
    displayName() {
      try { const a = config.getAuth?.() || {}; return a.display_name || (a.email ? String(a.email).split('@')[0] : null); } catch { return null; }
    },
    /** `take` = the same signed-in user's other/renamed/restarted session takes a LIVE hold (stale holds of yours are reclaimed regardless). */
    async checkoutSlot(name, session, { take = false } = {}) {
      const ep = resolveEndpoint('v1.slots.checkout', { name });
      try {
        const data = await client.post(ep.path, { service: ep.service, body: { holder_session: session, holder_kind: 'interactive', host_id: null, org_id: orgId(), force: false, create: true, ...(take ? { take: true } : {}) } });
        recordHeldSlot(name, session);
        return { ok: true, slot: data?.slot || data, tookOver: data?.took_over || null };
      } catch (e) {
        if (e?.status === 409) {
          const d = e.detail || {};
          if (d.assigned_to) return { ok: false, message: `slot ${name} is assigned to ${d.assigned_to}` };
          return { ok: false, message: `slot ${name} is held by ${d.holder_session || 'another session'}`, held: { holder_session: d.holder_session || null, same_user: d.same_user === true, state: d.state || null, since: d.checked_out_at || null, last_seen: d.last_heartbeat_at || null } };
        }
        // Z2H-R5 C: a free install answers 403 "QuoxSlots is not licensed": say that, not a bare 403.
        if (slotsUnlicensed(e)) {
          return { ok: false, unlicensed: true, transient: false, status: 403, message: SLOTS_UNLICENSED };
        }
        // No answer, or the server failing (timeout, network, 5xx, e.g. a collector mid-redeploy): worth retrying.
        const st = e?.status || null;
        return { ok: false, message: e?.message || 'failed', status: st, transient: !st || st >= 500 || st === 429 || st === 408 };
      }
    },
    /** Keep a TUI-held slot alive (the hold lapses to stale after 15m without one). -> { ok } */
    async slotHeartbeat(name, session) {
      const ep = resolveEndpoint('v1.slots.heartbeat', { name });
      try { await client.post(ep.path, { service: ep.service, body: { holder_session: session, org_id: orgId() } }); return { ok: true }; }
      catch (e) { return { ok: false, message: e?.message || 'failed' }; }
    },
    /** quox#1183: the org's hats -> [{ id, key, name, definition }]. Same endpoint as `quox hat list`. */
    async hats() {
      const ep = resolveEndpoint('hat.list', { orgId: orgId() });
      const d = await client.get(ep.path, { service: ep.service });
      return Array.isArray(d?.hats) ? d.hats.filter(h => h.status !== 'archived') : [];
    },
    /** CUSTOM-HATS: create an org hat of your own -> { hat, warnings }. Throws the server's refusal unchanged. */
    async createHat({ key, name, definition, visibility = 'org' }) {
      const ep = resolveEndpoint('hat.create', { orgId: orgId() });
      return client.post(ep.path, { service: ep.service, retries: 0, body: { key, name, definition, visibility } });
    },
    /** CUSTOM-HATS: a new revision of a hat -> { hat, warnings }. */
    async updateHat(hatId, { definition, name, change_reason }) {
      const ep = resolveEndpoint('hat.update', { orgId: orgId(), hatId });
      return client.put(ep.path, { service: ep.service, retries: 0, body: { definition, ...(name ? { name } : {}), change_reason } });
    },
    /** CUSTOM-HATS: delete a custom hat -> { deleted: { key, revision, bindings_cleared, user_prefs_cleared } }. */
    async deleteHat(hatId) {
      const ep = resolveEndpoint('hat.delete', { orgId: orgId(), hatId });
      return client.delete(ep.path, { service: ep.service, retries: 0 });
    },
    /** quox#1183: the hat this conversation is on (or would start on) -> { key, name } | null. */
    async activeHat(conversationId) {
      const ep = resolveEndpoint('hat.resolve', { orgId: orgId() });
      const d = await client.get(ep.path, { service: ep.service, ...(conversationId ? { query: { conversation_id: conversationId } } : {}) });
      return d?.hat ? { key: d.hat.key, name: d.hat.name, source: d.source || null } : null;
    },
    /** quox#1183: the person's own hat switch for this conversation (audited on the server). Throws the refusal unchanged. */
    async bindHat(conversationId, hatId) {
      const ep = resolveEndpoint('hat.bind', { orgId: orgId(), conversationId });
      const d = await client.put(ep.path, { service: ep.service, retries: 0, body: { hat_id: hatId } });
      return d?.binding || d;
    },
    /** QUOXON-FW3: the orgs the signed-in user belongs to -> [{ id, name, slug, role }]. Same endpoint as `quox org list`. */
    async orgs() {
      const ep = resolveEndpoint('orgs.list');
      const d = await client.get(ep.path, { service: ep.service });
      const rows = Array.isArray(d) ? d : (d?.organizations || d?.orgs || d?.data || []);
      return Array.isArray(rows) ? rows : [];
    },
    /**
     * QUOXON-FW3, #1034: re-scope THIS WINDOW to another org. The org-scoped token is held in this window's memory
     * (windowOrg); the shared profile, its file and every other window keep their org. `quox org switch` in a shell is
     * the explicit way to change a profile's default. -> { id, name }. Throws the server's refusal unchanged.
     */
    async switchOrg(targetId) {
      if (!windowOrg) { const e = new Error('Org switching is not available in this mode.'); e.code = 'no_window_org'; throw e; }
      return windowOrg.switchTo(targetId);
    },
    /**
     * "also make default" from the /org picker: the same profile-wide change as `quox org switch <org>` in a shell
     * (moves the shared session and rewrites the profile's stored org + token). This window's own org is untouched.
     */
    async makeOrgDefault(targetId) {
      const ep = resolveEndpoint('auth.switch-org');
      const data = await client.post(ep.path, { service: ep.service, body: { org_id: targetId } });
      if (!data?.org?.id) { const e = new Error('The server did not confirm the switch.'); e.code = 'switch_failed'; throw e; }
      const a = config.getAuth() || {};
      a.org_id = data.org.id; a.org_name = data.org.name; a.org_slug = data.org.slug; a.org_role = data.role;
      if (data.access_token) a.access_token = data.access_token;
      config.setAuth(a);
      return { id: data.org.id, name: data.org.name };
    },
    /** The window's own org id when it differs from the profile's (carried across /restart), else null. */
    windowOrgId: () => windowOrg?.current()?.id || null,
    /** -> [{ id, name, description, edition, version, decayState }] ; the org's QSKL procedural skills (read-only list; Crystals are a separate store). */
    async skills() {
      const ep = resolveEndpoint('quoxflow.skills.list');
      const data = await client.get(ep.path, { service: ep.service, query: { orgId: orgId() } });
      const rows = data?.data || data?.records || data;
      return Array.isArray(rows) ? rows : [];
    },
    /** -> the full skill record, or null when unknown (404). */
    async skill(id) {
      const ep = resolveEndpoint('quoxflow.skills.get', { id });
      try { const d = await client.get(ep.path, { service: ep.service, query: { orgId: orgId() } }); return d?.data || d; }
      catch (e) { if (e?.status === 404) return null; throw e; }
    },
    /**
     * Roster of what is running for this org -> { rows, sources:[{ id, label, state:'connected'|'unavailable'|'error', count, note }] }.
     * Each source fails on its own; a source that cannot answer adds no rows (never a placeholder).
     */
    async roster(now = Date.now()) {
      const src = (id, label, fn) => fn().then(
        (rows) => ({ id, label, state: 'connected', rows, count: rows.length }),
        (e) => ({ id, label, rows: [], count: 0, state: missing(e) ? 'unavailable' : 'error', note: missing(e) ? 'no list endpoint on this server' : (e?.message || 'failed') }));
      const parts = await Promise.all([
        src('approvals', 'pending approvals (inbox)', async () => (await listApprovals()).map(i => fromApproval(i, now)).filter(Boolean)),
        src('objectives', 'objectives and loops (tasks)', async () => {
          const ep = resolveEndpoint('objectives.list');
          const d = await client.get(ep.path, { service: ep.service, query: { limit: 100 }, retries: 0 });
          const l = listOf(d, 'objectives'); if (!l) throw new Error('unexpected response');
          return l.map(o => fromObjective(o, now)).filter(Boolean);
        }),
        src('executions', 'workflow executions (quoxflow)', async () => {
          const ep = resolveEndpoint('executions.list');
          const d = await client.get(ep.path, { service: ep.service, retries: 0 });
          const l = listOf(d, 'data', 'items', 'executions'); if (!l) throw new Error('unexpected response');
          return l.map(e => fromExecution(e, now, { userId: userId() })).filter(Boolean);
        })
      ]);
      // Attached agents (org list, owner/admin) and this box's live `claude --resume` processes. Neither is a work row:
      // they ride on the source as `items` and /roster prints them (rosterSessions.js).
      const itemsSrc = (id, label, fn) => fn().then(
        (items) => ({ id, label, state: 'connected', rows: [], items, count: items.length }),
        (e) => ({ id, label, rows: [], items: [], count: 0, state: missing(e) ? 'unavailable' : 'error', note: missing(e) ? 'no list endpoint on this server' : (e?.message || 'failed') }));
      const extra = await Promise.all([
        itemsSrc('agents', 'attached agents', async () => {
          const ep = resolveEndpoint('agent-attach.list');
          const d = await client.get(ep.path, { service: ep.service, retries: 0 });
          const l = listOf(d, 'attaches'); if (!l) throw new Error('unexpected response');
          return l;
        }),
        itemsSrc('boxsessions', "this box's sessions", async () => {
          if (listSessions) return await listSessions();
          const [{ listLiveSessions }, { spawnSync }, { lastActiveFor }] = await Promise.all([import('../core/governedSession.js'), import('node:child_process'), import('../core/sessionLastActive.js')]);
          const procs = listLiveSessions({ spawnSync, pid: process.pid });
          // AS-13: when each one last did real work (its transcript's last real tool call); a failed read is the list alone.
          try {
            const last = lastActiveFor(procs.map((p) => ({ name: p.name })));
            return procs.map((p) => ({ ...p, last_active_at: last.get(String(p.name).toLowerCase()) ?? null }));
          } catch { return procs; }
        })
      ]);
      const unlisted = [
        ...extra.map(({ rows, ...rest }) => rest),
        { id: 'devsessions', label: 'dev sessions', state: 'unavailable', count: 0, note: 'listed per host only (quox dev sessions <host>)' }
      ];
      return { rows: sortRows(parts.flatMap(p => p.rows)), sources: [...parts.map(({ rows, ...rest }) => rest), ...unlisted] };
    },
    /**
     * Stop one roster row through the governed route that exists for it.
     * -> { ok:true, message } | { ok:false, unavailable:true } | { ok:false, message }.
     */
    async stopRow(row) {
      if (row.source === 'objectives' && row.kind === 'loop') {
        try {
          const ep = resolveEndpoint('objectives.halt', { id: row.id });
          const r = await client.post(ep.path, { service: ep.service, body: { notes: 'via quoxon' }, retries: 0 });
          return r?.status === 'halted' ? { ok: true, message: `Loop halted: ${row.name}` } : { ok: false, message: `Not halted${r?.reason ? ` (${r.reason})` : ''}` };
        } catch (e) { return { ok: false, message: `halt refused: ${e?.message || 'failed'}` }; }
      }
      if (row.source === 'executions') {
        try {
          const ep = resolveEndpoint('runs.cancel', { orgId: orgId(), runId: row.id });
          await client.post(ep.path, { service: ep.service, body: { reason: 'via quoxon' }, retries: 0 });
          return { ok: true, message: `Cancel sent for ${row.name}` };
        } catch (e) { return { ok: false, message: `cancel refused: ${e?.message || 'failed'}` }; }
      }
      return { ok: false, unavailable: true };
    },
    /** /sitrep: the LUCID situation (cursor not moved) and the approvals inbox, each part on its own. */
    async sitrep() {
      const part = async (fn) => { try { return { ok: true, v: await fn() }; } catch (e) { return { ok: false, error: e?.status ? `HTTP ${e.status}` : /timed out/i.test(e?.message || '') ? 'timed out' : (e?.message || 'failed') }; } };
      const [situation, approvals] = await Promise.all([
        part(async () => { const ep = resolveEndpoint('lucid.situation'); return client.get(ep.path, { service: ep.service, query: { since: 'last', surface: 'cli' }, retries: 0, timeout: 12000 }); }),
        part(() => listApprovals())
      ]);
      return { situation, approvals };
    },
    /** PRESENCE: PUT /api/v1/presence (/afk, /sleep, /back, a typed turn). -> { ok:true, presence, notice } | { ok:false, message, status }. */
    async setPresence(state, { note, slots, dnd = false, human = false } = {}) {
      const ep = resolveEndpoint('presence.set');
      try {
        const d = await client.put(ep.path, { service: ep.service, retries: 0, timeout: 8000, ...(human ? { headers: HUMAN_TUI } : {}), body: { state, org_id: orgId(), ...(dnd ? { dnd: true } : {}), ...(note ? { note } : {}), ...(Array.isArray(slots) && slots.length ? { slots } : {}) } });
        return { ok: true, presence: d?.presence || null, notice: d?.notice || null };
      } catch (e) { return { ok: false, message: e?.message || 'failed', status: e?.status || null }; }
    },
    /** AFK-SURVIVES-RESTART: read-only GET /api/v1/presence/me. -> { ok:true, presence } | { ok:false, status }. Never throws, never writes. */
    async getPresence() {
      try {
        const ep = resolveEndpoint('presence.get', { who: 'me' });
        const d = await client.get(ep.path, { service: ep.service, query: { org_id: orgId() }, retries: 0, timeout: 6000 });
        return { ok: true, presence: d?.presence || null };
      } catch (e) { return { ok: false, message: e?.message || 'failed', status: e?.status || null }; }
    },
    /** TUI SESSION LOG (quox#2310): append chat lines to this user's log for the session key. -> { ok:true, appended, last_seq } | { ok:false, message, status }. Never throws. */
    async sessionLogAppend(key, lines) {
      try {
        const ep = resolveEndpoint('tui.session-log.append', { key });
        const d = await client.post(ep.path, { service: ep.service, retries: 0, timeout: 8000, body: { lines } });
        return { ok: true, appended: d?.appended ?? 0, last_seq: d?.last_seq ?? null };
      } catch (e) { return { ok: false, message: e?.message || 'failed', status: e?.status || null }; }
    },
    /** TUI SESSION LOG: one page of lines after seq `after`. -> { ok:true, lines, next } | { ok:false, message, status }. Never throws. */
    async sessionLogRead(key, after = 0) {
      try {
        const ep = resolveEndpoint('tui.session-log.read', { key });
        const d = await client.get(ep.path, { service: ep.service, query: { after: String(after || 0), limit: '500' }, retries: 0, timeout: 10000 });
        return { ok: true, lines: Array.isArray(d?.lines) ? d.lines : [], next: d?.next ?? null };
      } catch (e) { return { ok: false, message: e?.message || 'failed', status: e?.status || null }; }
    },
    noteActivity,
    /** E5 /away: GET /api/v1/away?since=<iso> -> { since, until, items, activity, blind }. Throws on non-2xx. */
    async away(since) {
      const ep = resolveEndpoint('away.digest');
      const read = () => client.get(ep.path, { service: ep.service, query: { since }, retries: 0, timeout: 15000 });
      const first = await read();
      // AWAY-RETRY: the first calls after a fresh sign-in can time out; try those sources once more before saying "Can't see".
      if (!(first?.blind || []).some((b) => /timed? ?out|timeout/i.test(String(b?.reason || '')))) return first;
      await new Promise((r) => setTimeout(r, awayRetryMs));
      try { return (await read()) || first; } catch { return first; } // the retry also failing leaves the honest first answer
    },
    /** Facts for /observers, each part on its own: { lucid, learning:[{ id, label, state, text }] }. */
    async observers() {
      const part = async (fn) => { try { return { ok: true, v: await fn() }; } catch (e) { return { ok: false, unavailable: missing(e), error: e?.message || 'failed' }; } };
      const stat = (id, label, name) => part(async () => {
        const ep = resolveEndpoint(name); const d = await client.get(ep.path, { service: ep.service, retries: 0 });
        return { id, label, text: d?.primaryMetric?.label || null, fields: d?.fields || {} };
      });
      const [sit, lessons, reflect, learn, insight] = await Promise.all([
        part(async () => { const ep = resolveEndpoint('lucid.situation'); return client.get(ep.path, { service: ep.service, query: { since: 'last', surface: 'cli' }, retries: 0 }); }),
        part(async () => { const ep = resolveEndpoint('lucid.lessons'); return client.get(ep.path, { service: ep.service, retries: 0 }); }),
        stat('reflect', 'QuoxReflect', 'engine.reflect.stats'),
        stat('learn', 'QuoxLearn', 'engine.learn.stats'),
        stat('insight', 'QuoxInsight', 'engine.insight.stats')
      ]);
      return { situation: sit, lessons, learning: [reflect, learn, insight] };
    },
    /** /mind [id]: QuoxMind implants from the collector. -> { implants, health } | { implant }. Throws on non-2xx. */
    async mind(id) {
      if (id) { const ep = resolveEndpoint('mind.implant', { id }); return { implant: await client.get(ep.path, { service: ep.service, retries: 0, timeout: 15000 }) }; }
      const [l, h] = await Promise.all([resolveEndpoint('mind.implants'), resolveEndpoint('mind.health')].map((ep) => client.get(ep.path, { service: ep.service, retries: 0, timeout: 15000 })));
      return { implants: l.implants || [], health: h };
    },
    /** /mirror: the Mirror as CommanderQ sees it (compact System Status block + age). Throws on non-2xx. */
    async mirror() {
      const ep = resolveEndpoint('mind.mirror');
      return client.get(ep.path, { service: ep.service, retries: 0, timeout: 10000 });
    },
    /** #904 part 3: providers refusing turns right now (weekly limit, no credits). -> [{ provider, state, line }] | null on error. */
    async providerHealth() {
      try {
        const ep = resolveEndpoint('chat.status.list');
        const d = await client.get(ep.path, { service: ep.service, retries: 0, timeout: 8000 });
        return Array.isArray(d?.provider_health) ? d.provider_health : [];
      } catch { return null; }
    },
    async health(timeoutMs = 12000) {
      const url = joinServiceUrl(config.getServiceUrl('collector'), '/health');
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try { const r = await fetch(url, { signal: ctrl.signal }); return { ok: r.ok, status: r.status, url: url.origin }; }
      catch (e) {
        const code = e.cause?.code || '';
        return { ok: false, absent: /ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(code), status: e.name === 'AbortError' ? 'slow to answer' : (code || e.message), url: url.origin };
      } finally { clearTimeout(t); }
    },
    /** /capabilities (E1). -> { ok:true, capabilities } | { ok:false, status, missing?, error }. Never assumes. */
    async capabilities() {
      const ep = resolveEndpoint('v1.capabilities');
      try {
        const d = await client.get(ep.path, { service: ep.service, retries: 0 });
        const caps = listOf(d, 'capabilities');
        return caps ? { ok: true, capabilities: caps, computedAt: d?.computed_at || null } : { ok: false, error: 'unexpected response' };
      } catch (e) {
        return { ok: false, status: e?.status, missing: missing(e), error: e?.status ? `HTTP ${e.status} ${e.message || ''}`.trim() : (e?.message || 'failed') };
      }
    },
    /** /connect status: the org vault list (the only source a user can read). -> { ok:true, rows } | { ok:false, error }. */
    /** LAZY-AI-CLI: which vendor CLIs (claude-code, codex) this server has. Never throws. */
    async providerCliStatus() {
      const ep = resolveEndpoint('v1.providers.cli.status');
      try {
        const d = await client.get(ep.path, { service: ep.service, retries: 0 });
        return Array.isArray(d?.tools) ? { ok: true, tools: d.tools } : { ok: false, error: 'unexpected response' };
      } catch (e) { return { ok: false, status: e?.status, missing: missing(e), error: e?.status ? `HTTP ${e.status} ${e.message || ''}`.trim() : (e?.message || 'failed') }; }
    },
    /** The install plan: source, exact package + version, download size. Instance admin only (403 otherwise). Never throws. */
    async providerCliPlan(tool) {
      const ep = resolveEndpoint('v1.providers.cli.plan', { tool });
      try { const d = await client.get(ep.path, { service: ep.service, retries: 0 }); return d?.ok ? d : { ok: false, error: d?.message || 'unexpected response' }; }
      catch (e) { return { ok: false, status: e?.status, missing: missing(e), error: e?.body?.message || e?.message || 'failed' }; }
    },
    /** Start an install job (the server audits it). Never throws. */
    async providerCliInstall(tool, { approvalId = null } = {}) {
      const ep = resolveEndpoint('v1.providers.cli.install', { tool });
      try { return await client.post(ep.path, { service: ep.service, body: approvalId ? { approval_id: approvalId } : {}, retries: 0 }); }
      catch (e) { return { ok: false, status: e?.status, error: e?.body?.message || e?.message || 'failed' }; }
    },
    /**
     * QUOXON terminal login: the server's own Claude sign-in (human instance admin; an agent gets 403). Never throws.
     * COLLECTOR-RES-P7: status, start and poll carry their own CLAUDE_CALL_TIMEOUT_MS, so a busy server is said to be
     * busy in 12 s rather than after the client's default 30 s.
     */
    async claudeStatus() {
      const ep = resolveEndpoint('v1.providers.claude.status');
      try { const d = await client.get(ep.path, { service: ep.service, retries: 0, timeout: CLAUDE_CALL_TIMEOUT_MS }); return d && typeof d === 'object' ? { ...d, ok: d.ok !== false } : { ok: false, error: 'unexpected response' }; }
      catch (e) { return { ok: false, status: e?.status, missing: missing(e), error: e?.body?.message || e?.message || 'failed' }; }
    },
    async claudeLoginStart() {
      const ep = resolveEndpoint('v1.providers.claude.login');
      try {
        const d = await client.post(ep.path, { service: ep.service, body: {}, retries: 0, timeout: CLAUDE_CALL_TIMEOUT_MS });
        if (d?.ok && d.pending && d.login_id) return d; // 202: the server is still starting it; claudeLoginPoll follows it
        return d?.ok && d.url ? d : { ok: false, error: d?.message || 'the server gave no sign-in link' };
      } catch (e) { return { ok: false, status: e?.status, missing: missing(e), error: e?.body?.message || e?.message || 'failed' }; }
    },
    /** How a pending start is going: { ok, state: starting|url|waiting_code|failed, url?, message? }. Never throws. */
    async claudeLoginPoll(id) {
      const ep = resolveEndpoint('v1.providers.claude.login.poll', { id });
      try { const d = await client.get(ep.path, { service: ep.service, retries: 0, timeout: CLAUDE_CALL_TIMEOUT_MS }); return d && typeof d === 'object' ? d : { ok: false, error: 'unexpected response' }; }
      catch (e) { return { ok: false, status: e?.status, error: e?.body?.message || e?.message || 'failed' }; }
    },
    /** The pasted code goes in the body once, to the server only; it is never returned or kept here. */
    async claudeLoginCode(id, code) {
      const ep = resolveEndpoint('v1.providers.claude.login.code', { id });
      try { const d = await client.post(ep.path, { service: ep.service, body: { code: String(code || '') }, retries: 0 }); return d && typeof d === 'object' ? d : { ok: false, error: 'unexpected response' }; }
      catch (e) { return { ok: false, status: e?.status, error: e?.body?.error || e?.body?.message || e?.message || 'failed' }; }
    },
    async claudeLoginCancel(id) {
      const ep = resolveEndpoint('v1.providers.claude.login.cancel', { id });
      try { return await client.delete(ep.path, { service: ep.service, retries: 0 }); }
      catch (e) { return { ok: false, status: e?.status, error: e?.message || 'failed' }; }
    },
    async claudeLogout() {
      const ep = resolveEndpoint('v1.providers.claude.logout');
      try { return await client.post(ep.path, { service: ep.service, body: { confirm: true }, retries: 0 }); }
      catch (e) { return { ok: false, status: e?.status, missing: missing(e), error: e?.body?.message || e?.message || 'failed' }; }
    },
    async providerCliJob(id) {
      const ep = resolveEndpoint('v1.providers.cli.job', { id });
      try { return await client.get(ep.path, { service: ep.service, retries: 0 }); }
      catch (e) { return { state: 'unknown', error: e?.message || 'failed', status: e?.status }; }
    },
    async connections() {
      try {
        const ep = resolveEndpoint('vault.list', { orgId: orgId() });
        const d = await client.get(ep.path, { service: ep.service, retries: 0 });
        const rows = listOf(d, 'credentials', 'data', 'items');
        return rows ? { ok: true, rows } : { ok: false, error: 'unexpected response' };
      } catch (e) { return { ok: false, error: e?.status ? `HTTP ${e.status} ${e.message || ''}`.trim() : (e?.message || 'failed') }; }
    },
    /**
     * Server-side live test of a key, nothing persisted (auth test-credentials, SECRETS_WRITE).
     * Sent once (no retries) and flagged sensitive so --debug never prints the body.
     */
    async testProviderKey({ type, credentials }) {
      const ep = resolveEndpoint('vault.test-credentials', { orgId: orgId() });
      try {
        const r = await client.post(ep.path, { service: ep.service, body: { integration_type: type, credentials }, retries: 0, sensitive: true });
        return { ok: r?.success === true, message: r?.message || null };
      } catch (e) { return { ok: false, status: e?.status, message: e?.message || 'failed' }; }
    },
    /** The governed vault write (same route as `quox vault create`): audited, AEE envelope carries type + label only. */
    async saveProviderKey({ type, label, credentials, isDefault, confirmPrivateOrigin }) {
      const ep = resolveEndpoint('vault.create', { orgId: orgId() });
      try {
        const r = await client.post(ep.path, { service: ep.service, body: { integration_type: type, label, credentials, is_default: Boolean(isDefault), ...(confirmPrivateOrigin ? { confirm_private_origin: confirmPrivateOrigin } : {}) }, retries: 0, sensitive: true });
        return { ok: Boolean(r?.id), id: r?.id || null, message: r?.id ? null : 'unexpected response' };
      } catch (e) { return vaultFailure(e); }
    },
    /** B3: refresh an existing vault credential (same governed route as `quox vault update`). */
    async updateProviderCredential({ id, credentials, isDefault, confirmPrivateOrigin }) {
      const ep = resolveEndpoint('vault.update', { orgId: orgId(), id });
      try {
        const r = await client.put(ep.path, { service: ep.service, body: { credentials, is_default: Boolean(isDefault), ...(confirmPrivateOrigin ? { confirm_private_origin: confirmPrivateOrigin } : {}) }, retries: 0, sensitive: true });
        return { ok: Boolean(r && (r.id || r.success || r.credential)), id, message: null };
      } catch (e) { return vaultFailure(e); }
    },
    /** Z2H: read the instance LAN-target gate -> { ok, enabled } | { ok:false, status, message }. */
    async lanTargets() {
      const ep = resolveEndpoint('admin.instance.lan_targets.get');
      try { const r = await client.get(ep.path, { service: ep.service, retries: 0 }); return { ok: true, enabled: Boolean(r?.enabled) }; }
      catch (e) { return { ok: false, status: e?.status, message: e?.message || 'failed' }; }
    },
    /** Z2H: set the instance LAN-target gate (instance admin only; audited server side). */
    async setLanTargets(on) {
      const ep = resolveEndpoint('admin.instance.lan_targets.set');
      try { const r = await client.put(ep.path, { service: ep.service, body: { enabled: Boolean(on) }, retries: 0 }); return { ok: true, enabled: Boolean(r?.enabled) }; }
      catch (e) { return { ok: false, status: e?.status, message: e?.message || 'failed' }; }
    },
    /** B3: server-side probe of an Ollama URL (GET <url>/api/tags). Nothing stored. */
    async ollamaProbe(baseUrl) {
      const ep = resolveEndpoint('chat.providers.ollama.probe');
      try { return await client.post(ep.path, { service: ep.service, body: { base_url: baseUrl }, retries: 0 }); }
      catch (e) { return { ok: false, status: e?.status, error: e?.code || null, message: e?.message || 'failed' }; }
    },
    /** B3: the saved Ollama connection's installed models -> { ok, host, default_model, models } | { ok:false, error, message }. */
    async ollamaModels() {
      const ep = resolveEndpoint('chat.providers.ollama.models');
      try { return await client.get(ep.path, { service: ep.service, retries: 0 }); }
      catch (e) { return { ok: false, status: e?.status, error: e?.code || null, message: e?.message || 'failed' }; }
    },
    /** QUOXON-MODEL: live model list for openai | anthropic -> { ok, models:[{id,family,created}], default_model } | { ok:false, error, message }. */
    async providerModels(provider, { refresh = false } = {}) {
      const ep = resolveEndpoint('chat.providers.models', { provider });
      try { return await client.get(ep.path, { service: ep.service, query: refresh ? { refresh: 1 } : undefined, retries: 0 }); }
      catch (e) { return { ok: false, status: e?.status, error: e?.code || null, message: e?.message || 'failed' }; }
    },
    /** B5: server-side probe of a self-hosted / custom OpenAI-compatible base URL (lmstudio|vllm|custom). Nothing stored. */
    async compatProbe(preset, baseUrl) {
      const ep = resolveEndpoint('chat.providers.compat.probe', { preset });
      try { return await client.post(ep.path, { service: ep.service, body: { base_url: baseUrl }, retries: 0 }); }
      catch (e) { return { ok: false, status: e?.status, error: e?.code || null, message: e?.message || 'failed' }; }
    },
    /** B5: the saved connection's models for a preset -> { ok, host, default_model, models:[{id,context_length,tools}] } | { ok:false, error, message }. */
    async compatModels(preset) {
      const ep = resolveEndpoint('chat.providers.compat.models', { preset });
      try { return await client.get(ep.path, { service: ep.service, retries: 0 }); }
      catch (e) { return { ok: false, status: e?.status, error: e?.code || null, message: e?.message || 'failed' }; }
    },
    /** /vm <verb> ...: the HYPERION Proxmox tools through POST /api/v1/tools/execute. Returns { lines, tone }. */
    async vm(argv) { return runVmCommand({ client, orgId: orgId(), argv }); },
    /** /hyperion: held VMs and who holds them, one line each (read only, GET /api/v1/proxmox/activity). */
    async hyperion() { const data = await fetchActivity(client); return { lines: heldLines(data), tone: data.nodes_error || data.pool_error ? 'warn' : undefined }; },
    approvals: listApprovals,
    /** HITL-INBOX-BAR: the owner's latest inbox items (any kind, active), newest first. Throws on failure, never reads as empty. */
    async inboxItems({ limit = 30, page = 1 } = {}) {
      const ep = resolveEndpoint('inbox.list', { orgId: orgId() });
      const data = await client.get(ep.path, { service: ep.service, query: page > 1 ? { limit, page } : { limit } });
      const items = data?.items || data?.data || data || [];
      return Array.isArray(items) ? items : [];
    },
    /** INBOX-PAGING: one page of the inbox, newest first, with the server's total. -> { items, total: number|null, hasMore: boolean|null }. Throws on failure. */
    async inboxPage({ limit = 10, page = 1 } = {}) {
      const ep = resolveEndpoint('inbox.list', { orgId: orgId() });
      const data = await client.get(ep.path, { service: ep.service, query: { limit, page } });
      const items = data?.items || data?.data || (Array.isArray(data) ? data : []);
      const pg = data?.pagination || {};
      return { items: Array.isArray(items) ? items : [], total: Number.isFinite(pg.total) ? pg.total : null, hasMore: typeof pg.has_more === 'boolean' ? pg.has_more : null };
    },
    /** TUI-MAIL: connected InboxQ mailboxes (GET /api/v1/inboxq/accounts, the `quox mail accounts` read). Throws on failure, never reads as none. */
    async mailAccounts() {
      const ep = resolveEndpoint('inboxq.accounts.list');
      const data = await client.get(ep.path, { service: ep.service, retries: 0 });
      return Array.isArray(data?.accounts) ? data.accounts : [];
    },
    /** QINTEL /proposals (owner 2026-11-27): every proposal in the org, all pages, the same read as `quox proposals list`.
     *  Throws on failure, never reads as none. -> { rows, total, last } */
    async proposalsList() {
      const { fetchProposalList } = await import('../commands/proposals.js'); // lazy: not on the TUI's startup path
      const { rows, total, last } = await fetchProposalList(client);
      return { rows, total, last };
    },
    /** QINTEL /proposals <n> (owner 2026-11-27): one proposal in full (GET /api/v1/proposals/:id, the `quox proposals show`
     *  read). Throws on failure. */
    async proposalGet(id) {
      const ep = resolveEndpoint('proposals.get', { id });
      const data = await client.get(ep.path, { service: ep.service, retries: 0 });
      return (data && data.proposal) || null;
    },
    /** QINTEL R5 /proposals report: generate a proposals-summary report, the same POST as
     *  `quox reports generate --kind proposals-summary`. Throws on failure, never reads as an empty report. -> { report } */
    async proposalsReport() {
      const { generateReport } = await import('../commands/reports.js'); // lazy: not on the TUI's startup path
      return generateReport(client, { kind: 'proposals-summary' });
    },
    /** TUI-MAIL: triaged messages (GET /api/v1/inboxq/messages, the `quox mail list` read). Throws on failure. */
    async mailMessages({ limit = 10, zone } = {}) {
      const ep = resolveEndpoint('inboxq.messages.list');
      const data = await client.get(ep.path, { service: ep.service, retries: 0, query: { limit, offset: 0, ...(zone ? { zone } : {}) } });
      return Array.isArray(data?.messages) ? data.messages : [];
    },
    /** QUOXON incidents-tui: open + assigned + investigating governance incidents (three GET /governance/incidents reads, the
     *  `quox monitoring incidents list --status` read). Throws on failure, never reads as none. */
    async incidentsOpen() {
      const ep = resolveEndpoint('governance.incidents.list');
      const read = async (status) => {
        const data = await client.get(ep.path, { service: ep.service, retries: 0, query: { status, limit: 100 } });
        const rows = data?.data || data?.incidents || data;
        if (!Array.isArray(rows)) throw new Error(`GET ${ep.path} returned no incident list`);
        return rows;
      };
      const [open, asg, inv] = await Promise.all([read('open'), read('assigned'), read('investigating')]);
      return [...open, ...asg, ...inv];
    },
    /** QUOXON incidents-tui: one incident with its suggestion (GET /governance/incidents/:id). */
    async incident(id) {
      const ep = resolveEndpoint('governance.incidents.get', { id });
      const data = await client.get(ep.path, { service: ep.service, retries: 0 });
      return data?.incident || null;
    },
    /** QUOXON incidents-tui: claim / resolve / false-positive (POST /governance/incidents/:id/transition, witnessed). */
    async incidentTransition(id, body) {
      const ep = resolveEndpoint('governance.incidents.transition', { id });
      const data = await client.post(ep.path, { service: ep.service, body, retries: 0 });
      if (!data || data.error || !data.incident) throw new Error((data && (data.error || data.message)) || 'response had no incident');
      return data;
    },
    /** QUOXON incidents-tui: hand an incident to a slot or agent (POST /governance/incidents/:id/assign, witnessed). */
    async incidentAssign(id, agent) {
      const ep = resolveEndpoint('governance.incidents.assign', { id });
      const data = await client.post(ep.path, { service: ep.service, body: { agent }, retries: 0 });
      if (!data || data.error || !data.incident) throw new Error((data && (data.error || data.message)) || 'response had no incident');
      return data;
    },
    /** TUI-MAIL: one message with its stored body (GET /api/v1/inboxq/messages/:id, read only: no body fetch from the mailbox). */
    async mailMessage(id) {
      const ep = resolveEndpoint('inboxq.messages.get', { id });
      const data = await client.get(ep.path, { service: ep.service, retries: 0 });
      return data?.message || null;
    },
    /** SIGNAL /signal: QuoxSignal stats (GET /api/v1/signal/stats, the `quox signal stats` read). Throws on failure. */
    async signalStats() {
      const ep = resolveEndpoint('signal.stats');
      return (await client.get(ep.path, { service: ep.service, retries: 0 })) || {};
    },
    /** SIGNAL /signal: followed sources (GET /api/v1/signal/sources, the `quox signal sources list` read). Throws on failure. */
    async signalSources() {
      const ep = resolveEndpoint('signal.sources.list');
      const data = await client.get(ep.path, { service: ep.service, retries: 0 });
      return Array.isArray(data?.sources) ? data.sources : [];
    },
    /** SIGNAL /signal items: newest items (GET /api/v1/signal/items?limit&stage, the `quox signal items list` read). Throws on failure. */
    async signalItems({ limit = 10, stage } = {}) {
      const qs = new URLSearchParams({ limit: String(limit), ...(stage ? { stage } : {}) }).toString();
      const ep = resolveEndpoint('signal.items.list', { query: `?${qs}` });
      const data = await client.get(ep.path, { service: ep.service, retries: 0 });
      return Array.isArray(data?.items) ? data.items : [];
    },
    /** SIGNAL /signal N: one item and its lens scores (the two GETs behind `quox signal items show <id>`). Throws on failure. */
    async signalItem(id) {
      const ep = resolveEndpoint('signal.items.get', { id });
      const lp = resolveEndpoint('signal.items.lenses', { id });
      const item = await client.get(ep.path, { service: ep.service, retries: 0 });
      const lensData = await client.get(lp.path, { service: lp.service, retries: 0 });
      return { item: item || null, lenses: Array.isArray(lensData?.lenses) ? lensData.lenses : [] };
    },
    /** SIGNAL /signal ideas: ideas by status (GET /api/v1/signal/proposals?status=, the `quox signal proposals list` read). Throws on failure. */
    async signalIdeas({ status = 'pending' } = {}) {
      const ep = resolveEndpoint('signal.proposals.list', { query: `?status=${encodeURIComponent(status)}` });
      const data = await client.get(ep.path, { service: ep.service, retries: 0 });
      return Array.isArray(data?.proposals) ? data.proposals : [];
    },
    /** Every inbox item, paged (100 per page, capped at maxPages). Throws on failure, never returns a partial list as the whole. */
    async inboxAllItems({ pageSize = 100, maxPages = 20 } = {}) {
      const ep = resolveEndpoint('inbox.list', { orgId: orgId() });
      const all = [];
      for (let page = 1; page <= maxPages; page++) {
        const data = await client.get(ep.path, { service: ep.service, query: { limit: pageSize, page } });
        const items = data?.items || data?.data || (Array.isArray(data) ? data : []);
        all.push(...items);
        if (!(data?.pagination?.has_more) || !items.length) break;
      }
      return all;
    },
    /** One inbox item in full (the server marks it read for this user as a side effect). */
    async inboxItem(itemId) {
      const ep = resolveEndpoint('inbox.get', { orgId: orgId(), itemId: encodeURIComponent(itemId) });
      const data = await client.get(ep.path, { service: ep.service });
      return data?.item || data;
    },
    /** Mark one inbox item read (PATCH .../inbox/:id/read). */
    async inboxMarkRead(itemId, isRead = true) {
      const ep = resolveEndpoint('inbox.get', { orgId: orgId(), itemId: encodeURIComponent(itemId) });
      return client.patch(`${ep.path}/read`, { service: ep.service, body: { is_read: Boolean(isRead) } });
    },
    /** Org-wide approvals awaiting a human (the dashboard header's server-side count, inbox stats awaiting_human). */
    async approvalStats() {
      const ep = resolveEndpoint('inbox.stats.list', { orgId: orgId() });
      const d = await client.get(ep.path, { service: ep.service });
      return { pending: Number(d?.pending_approvals ?? 0), awaiting: Number(d?.awaiting_human ?? 0) };
    },
    /** Approvals waiting in the user's OTHER orgs: counts only, per-org stats on that org's own token (core/crossOrgApprovals). */
    async otherOrgApprovals() { return otherOrgsWaiting({ client, currentOrgId: orgId() }); },
    /** APPROVALS-AUTO: another org's open approvals, read with the caller's OWN token (auth checks membership of the URL org, not the token's org claim). */
    async approvalsInOrg(org) {
      const ep = resolveEndpoint('inbox.approvals.open', { orgId: org });
      const data = await client.get(ep.path, { service: ep.service, retries: 0 });
      return Array.isArray(data?.approvals) ? data.approvals.map((a) => a.item).filter(Boolean) : [];
    },
    /** GET /api/v1/approvals/:id/result -> { status, result, executed_at } ; null when unknown (404) */
    async approvalResult(approvalId) {
      const ep = resolveEndpoint('v1.approvals.result', { id: approvalId });
      try { return await client.get(ep.path, { service: ep.service, query: { org_id: orgId() || undefined } }); }
      catch (e) { if (e?.status === 404) return null; throw e; }
    },
    /** quox ask: answer a decision with one of its option keys (and an optional note). */
    async answerDecision(itemId, option, { note = null, stepUp = null, bulk = false, org = null } = {}) {
      const ep = resolveEndpoint('inbox.respond', { orgId: org || orgId(), itemId }); // org: APPROVALS-AUTO answers another org's card by its URL org (the server checks membership of THAT org)
      const r = await client.post(ep.path, { service: ep.service, headers: stepUp || {}, body: { action: 'answer', option, ...(bulk ? { bulk: true } : {}), ...(note ? { comment: String(note).slice(0, 4000) } : {}) } });
      if (stepUp && Object.keys(stepUp).length) noteActivity('answer', { quiet: true }); // PRESENCE: answering is the owner being back
      return r;
    },
    async respond(itemId, action, { via = null, stepUp = null, reason = null, bulk = false, org = null } = {}) {
      const ep = resolveEndpoint('inbox.respond', { orgId: org || orgId(), itemId });
      const tag = via ? `via quoxon ${via}` : 'via quoxon';
      const why = reason ? String(reason).trim().slice(0, 4000) : '';
      const r = await client.post(ep.path, { service: ep.service, headers: stepUp || {}, body: { action, ...(bulk ? { bulk: true } : {}), comment: why ? `${why} (${tag})` : tag, ...(why ? { reason: why } : {}) } });
      if (stepUp && Object.keys(stepUp).length) noteActivity('approval', { quiet: true }); // PRESENCE
      return r;
    },
    /** READ-COLD: hand a card a session or agent filed back as unclear, with a 1-500 character note. A person only (the server refuses an agent 403). */
    async returnUnclear(itemId, note, { org = null } = {}) {
      const ep = resolveEndpoint('inbox.respond', { orgId: org || orgId(), itemId });
      return client.post(ep.path, { service: ep.service, body: { action: 'unclear', comment: String(note ?? '').trim() } });
    },
    /** QUOXON (owner 2026-11-16): take back an approval YOU raised (the server checks you are the requester). Same endpoint as `quox approvals withdraw`. */
    async withdraw(itemId, { reason = null, org = null } = {}) {
      const ep = resolveEndpoint('inbox.withdraw', { orgId: org || orgId(), itemId });
      return client.post(ep.path, { service: ep.service, body: { ...(reason ? { reason: String(reason).slice(0, 500) } : {}) } });
    },
    /** QUOXON-STEPUP: PIN -> short-lived step-up token. The PIN goes straight into the request body; never logged, never stored. */
    async stepUpVerify(pin, { orgId: org = null, scopes = ['approve'], subject = null } = {}) { // subject: an item binding ('run_request:<id>') signed into the token
      const ep = resolveEndpoint('stepup.verify');
      const r = await client.post(ep.path, { service: ep.service, body: { pin, org_id: org || orgId() || undefined, scopes, ...(subject ? { subject: String(subject) } : {}) } });
      noteActivity('pin-step-up', { quiet: true }); // PRESENCE: a PIN step-up is a live human
      return r;
    },
    async stepUpStatus() {
      const ep = resolveEndpoint('stepup.status');
      return client.get(ep.path, { service: ep.service });
    },
    /** /verify-email: the SAME endpoint `quox admin users verify-email` calls. The server's checks are the only gate; the caller supplies a fresh one-shot step-up token. */
    async verifyEmail({ email, reason, userId = null, stepUp = {} }) {
      const ep = resolveEndpoint('admin.users.verify_email');
      return client.post(ep.path, { service: ep.service, headers: stepUp, body: { email, reason, ...(userId ? { user_id: userId } : {}) } });
    },
    /** QUOXON-STEPUP part B: override ONE blocked action. Needs a live override-scoped step-up token. */
    async override({ blockId, blockType, reason, agentId = null, action = null, stepUp = {} }) {
      const ep = resolveEndpoint('safety.override');
      return client.post(ep.path, { service: ep.service, headers: stepUp, body: { block_id: blockId, block_type: blockType, reason, agent_id: agentId || undefined, action: action || undefined } });
    }
  };
}
