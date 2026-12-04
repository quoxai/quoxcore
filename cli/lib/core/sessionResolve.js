/**
 * QUOXIDENTITY Agent Sessions (AS-2): ONE name resolver for every
 * `quox sessions <verb> <name>`, plus the local facts it needs.
 *
 * <name> resolves in this order, each step case-insensitive:
 *   1. a live session name (tmux quox-NAME)
 *   2. an agent id (forge) -> the live session that agent is attached in
 *   3. an agent display name (VULCAN) -> same
 *   4. a bound slot (held-slots.json) -> the live session holding it
 * More than one hit at a step is ambiguous: we list the choices, never guess.
 *
 * Local facts (gatherLocal): tmux panes, the attach kit of each pane's
 * process (~/.quox/attach/sessions/claude-<pid>/<agent>/, directory names
 * only, never the token), and native busy/idle from `claude agents --json`
 * (read-only listing). Everything is injectable for tests.
 */
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync as realSpawnSync } from 'node:child_process';
import { validateName, PREFIX } from './governedSession.js';
import { loadBundledAssistantsRoster } from './agentAlias.js';
import { readHeldSlotsSafe } from './liveSessionsReport.js';

export const PANE_FORMAT = '#{session_name}\t#{pane_pid}\t#{session_created}\t#{session_attached}';

const AGENT_DIR_RE = /^[a-z0-9_-]{1,40}$/;

/** Every agent attach kit recorded for a process id (dir names only). */
export function attachAgentsFor(pid, base = join(homedir(), '.quox', 'attach', 'sessions')) {
  if (!Number.isInteger(pid)) return [];
  try {
    const dir = join(base, `claude-${pid}`);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((d) => AGENT_DIR_RE.test(d)).sort();
  } catch {
    return [];
  }
}

/** busy = working, idle = at the prompt, waiting = needs an answer (a permission ask). */
export const NATIVE_STATUSES = new Set(['busy', 'idle', 'waiting']);

/** `claude agents --json` -> [{ name, pid, kind, status, state, sessionId, startedAt }]. Anything else -> []. */
export function parseNativeAgents(out) {
  let data;
  try { data = JSON.parse(String(out || '')); } catch { return []; }
  if (!Array.isArray(data)) return [];
  return data.filter((r) => r && typeof r === 'object' && typeof r.name === 'string').map((r) => ({
    name: r.name,
    pid: Number.isInteger(r.pid) ? r.pid : null,
    kind: r.kind || null,
    status: NATIVE_STATUSES.has(r.status) ? r.status : null,
    state: r.state || null,
    sessionId: r.sessionId || null,
    startedAt: Number.isFinite(r.startedAt) ? r.startedAt : null,
  }));
}

/** busy | idle | waiting for a session, by process id first, then by name. null when the CLI does not know. */
export function nativeFor(native, { pid, name } = {}) {
  const list = Array.isArray(native) ? native : [];
  const byPid = Number.isInteger(pid) ? list.find((n) => n.pid === pid && n.status) : null;
  if (byPid) return byPid.status;
  const want = String(name || '').toLowerCase();
  if (!want) return null;
  const hits = list.filter((n) => n.status && n.name.toLowerCase() === want);
  return hits.length === 1 ? hits[0].status : null;
}

/** Read native status. Best effort: a missing or failing `claude` is simply no data. */
export function readNative(spawnSync = realSpawnSync) {
  try {
    const r = spawnSync('claude', ['agents', '--json'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (!r || r.error || r.status !== 0) return [];
    return parseNativeAgents(r.stdout);
  } catch {
    return [];
  }
}

/** `tmux list-panes -a -F PANE_FORMAT` -> quox-* sessions, first pane wins. */
export function parsePaneList(out) {
  const seen = new Map();
  for (const l of String(out || '').split('\n')) {
    const c = l.split('\t');
    if (c.length < 3 || !c[0].startsWith(PREFIX) || c[0].length <= PREFIX.length || seen.has(c[0])) continue;
    const pid = Number.parseInt(c[1], 10);
    const created = Number(c[2]);
    seen.set(c[0], {
      tmux: c[0],
      name: c[0].slice(PREFIX.length),
      pid: Number.isInteger(pid) ? pid : null,
      created: Number.isFinite(created) && created > 0 ? created : null,
      attached: Number(c[3]) > 0,
    });
  }
  return [...seen.values()];
}

/**
 * Everything the resolver and the verbs need about this box:
 * { sessions: [{ name, tmux, pid, created, attached, agents, status }], native, held, roster }.
 */
export function gatherLocal(d = {}) {
  const spawnSync = d.spawnSync || realSpawnSync;
  const lp = spawnSync('tmux', ['list-panes', '-a', '-F', PANE_FORMAT], { encoding: 'utf8' });
  const panes = lp && !lp.error && lp.status === 0 ? parsePaneList(lp.stdout) : [];
  const native = d.native ? d.native() : readNative(spawnSync);
  const kits = d.attachAgents || attachAgentsFor;
  const sessions = panes.map((p) => ({
    ...p,
    agents: kits(p.pid) || [],
    status: nativeFor(native, { pid: p.pid, name: p.name }),
  }));
  const held = d.held ? d.held() : readHeldSlotsSafe();
  const roster = d.roster || loadBundledAssistantsRoster();
  return { sessions, native, held: held && typeof held === 'object' ? held : {}, roster };
}

const lc = (s) => String(s || '').toLowerCase();

function editDistance(a, b) {
  const m = a.length; const n = b.length;
  if (Math.abs(m - n) > 3) return 99;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

/** Up to 5 names close to what was typed: contains / contained-in, or 2 edits away. */
export function suggest(input, candidates, max = 5) {
  const w = lc(input);
  const out = [];
  for (const c of candidates) {
    if (!c || out.includes(c)) continue;
    const x = lc(c);
    if ((w.length >= 3 && (x.includes(w) || w.includes(x))) || editDistance(w, x) <= 2) out.push(c);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Pure resolver. sessions: [{ name, agents? }], roster: [{ id, name }], held: { slot: { session } }.
 * -> { kind: 'session', session, agent, via }
 *  | { kind: 'agent', agent, label, session: null }   (an agent with nothing running)
 *  | { kind: 'ambiguous', options }
 *  | { kind: 'none', suggestions }
 *  | { kind: 'invalid' }
 */
export function resolveSessionName(input, { sessions = [], roster = [], held = {} } = {}) {
  if (!validateName(input)) return { kind: 'invalid' };
  const w = lc(input);
  const agentOf = (s) => (s.agents && s.agents[0]) || null;
  const one = (hits, via, agent) => {
    if (hits.length > 1) return { kind: 'ambiguous', options: hits.map((s) => s.name) };
    const s = hits[0];
    return { kind: 'session', session: s.name, agent: agent || agentOf(s), via };
  };

  // 1. live session name
  const byName = sessions.filter((s) => lc(s.name) === w);
  if (byName.length) return one(byName, 'session');

  // 2 + 3. agent id, then display name
  const agentHit = (pick) => {
    const agents = roster.filter(pick);
    if (!agents.length) return null;
    if (agents.length > 1) return { kind: 'ambiguous', options: agents.map((a) => a.id) };
    const a = agents[0];
    let live = sessions.filter((s) => (s.agents || []).includes(a.id));
    if (!live.length) live = sessions.filter((s) => lc(s.name) === lc(a.name) || lc(s.name) === lc(a.id));
    if (live.length) return one(live, 'agent', a.id);
    return { kind: 'agent', agent: a.id, label: a.name || a.id, session: null };
  };
  const byId = agentHit((a) => lc(a.id) === w);
  if (byId) return byId;
  const byLabel = agentHit((a) => a.name && lc(a.name) === w);
  if (byLabel) return byLabel;

  // 4. bound slot
  const slots = Object.entries(held || {}).filter(([slot]) => lc(slot) === w);
  if (slots.length === 1) {
    const holder = lc(String(slots[0][1]?.session || '').replace(/^quox-/, ''));
    const live = sessions.filter((s) => lc(s.name) === holder);
    if (live.length) return one(live, 'slot');
  }

  const candidates = [...sessions.map((s) => s.name), ...roster.map((a) => a.name || a.id), ...roster.map((a) => a.id)];
  return { kind: 'none', suggestions: suggest(input, candidates) };
}

/**
 * QUOXIDENTITY AS-13 (owner 2026-11-18: "connect to the WAZUH session"): a loose name over the LIVE sessions only.
 * Tiers, first that hits wins: a unique prefix (WAZUH -> WAZUH-AUDIT), then a name part that starts with it
 * (audit -> WAZUH-AUDIT), then (3+ characters) a substring. Several at a tier: ambiguous, never a guess.
 * Edit distance is never a match here, only a suggestion. -> { kind: 'session', session } | { kind: 'ambiguous', options } | { kind: 'none' }
 */
export function looseSessionMatch(input, sessions = []) {
  const w = lc(input);
  if (w.length < 2) return { kind: 'none' };
  const names = [...new Set((Array.isArray(sessions) ? sessions : []).map((s) => s && s.name).filter(Boolean))];
  const tiers = [
    (x) => x.startsWith(w),
    (x) => x.split(/[-_.]/).some((p) => p && p.startsWith(w)),
    (x) => w.length >= 3 && x.includes(w),
  ];
  for (const t of tiers) {
    const hits = names.filter((n) => t(lc(n)));
    if (hits.length === 1) return { kind: 'session', session: hits[0] };
    if (hits.length > 1) return { kind: 'ambiguous', options: hits };
  }
  return { kind: 'none' };
}

/**
 * AS-13: resolveSessionName, then (only when that names nothing running) a loose match over the live sessions.
 * An agent that is off (kind 'agent') yields to a live loose hit (connect WAZUH -> WAZUH-AUDIT), else stays.
 * Same result shapes as resolveSessionName; a loose hit has via 'loose'.
 */
export function resolveLooseSession(input, L = {}) {
  const r = resolveSessionName(input, L);
  if (r.kind !== 'none' && r.kind !== 'agent') return r; // an agent that is off may still be a live session's prefix
  const sessions = Array.isArray(L.sessions) ? L.sessions : [];
  const m = looseSessionMatch(input, sessions);
  if (m.kind === 'ambiguous') return { kind: 'ambiguous', options: m.options };
  if (m.kind === 'session') {
    const s = sessions.find((x) => x.name === m.session);
    return { kind: 'session', session: m.session, agent: (s && s.agents && s.agents[0]) || null, via: 'loose' };
  }
  return r;
}

/** The slot a session holds, from held-slots.json, or null. */
export function slotOf(held, session) {
  const want = lc(session);
  for (const [slot, e] of Object.entries(held || {})) {
    if (e && lc(String(e.session || '').replace(/^quox-/, '')) === want) return slot;
  }
  return null;
}

/** How long a name lookup (the org slot list, another org) may take before it counts as failed. */
export const LOOKUP_TIMEOUT_MS = 5000;

/** Resolve p, or reject with a timeout error after ms. A never-settling lookup is a failed lookup. */
export function withTimeout(p, ms = LOOKUP_TIMEOUT_MS) {
  let t;
  const timer = new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error(`timed out after ${ms} ms`), { code: 'ETIMEDOUT' })), ms); });
  return Promise.race([Promise.resolve().then(() => p), timer]).finally(() => clearTimeout(t));
}

const unq = (s) => lc(String(s || '').replace(/^quox-/, ''));
const NOTHING = 'Nothing was sent.';

/**
 * QUOXIDENTITY AS-5: the slot a MESSAGE to <name> goes to (/say, /poke, /broadcast --agents).
 *
 * HARD RULE (QUOXON, 2026-11-12: '/say vulcan ...' reached enqrypt after a lookup timeout): a named
 * target that cannot be resolved is REFUSED, with did-you-mean. This function never returns a target
 * other than the one named, and a lookup that fails or times out is a refusal, never a fallback.
 *
 * Order: the org's slots (a slot name, or a session holding one), then this box's sessions and agents
 * through resolveSessionName (session name, agent id, agent display name, bound slot), then another of
 * the user's orgs (`locate`, when the caller can look there).
 *
 * opts: rows (org slot rows, or null when the list failed: rowsError), local ({ sessions, roster, held }),
 *   locate (async name -> { found }), explicit (true: the word IS the target; false: it may be message text),
 *   strict (this org only: an unknown name is refused, never passed on as typed), timeoutMs.
 * -> { kind: 'slot', slot, via, session? }
 *  | { kind: 'refuse', message, suggestions?, options? }
 *  | { kind: 'text' }   only when !explicit, every lookup answered, and the word names nothing anywhere
 */
export async function resolveMessageTarget(input, { rows = [], rowsError = null, local = {}, locate = null, explicit = true, strict = false, timeoutMs = LOOKUP_TIMEOUT_MS } = {}) {
  const name = String(input || '').trim();
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.name) : [];
  const held = list.filter((r) => r.holder_session && r.state !== 'free');
  const refuse = (message, extra = {}) => ({ kind: 'refuse', message, ...extra });

  // 1. the org's slots: a slot name, then a session holding one
  const bySlot = list.filter((r) => lc(r.name) === lc(name));
  if (bySlot.length === 1) return { kind: 'slot', slot: bySlot[0].name, via: 'slot' };
  const holderSlots = (who) => [...new Set(held.filter((r) => unq(r.holder_session) === unq(who)).map((r) => r.name))];
  const byHolder = holderSlots(name);
  if (byHolder.length === 1) return { kind: 'slot', slot: byHolder[0], via: 'session', session: held.find((r) => r.name === byHolder[0]).holder_session };
  if (byHolder.length > 1) return refuse(`${name} holds more than one slot (${byHolder.join(', ')}). Name the slot. ${NOTHING}`, { options: byHolder });

  // 2. this box: session name, agent id, agent display name, bound slot
  const sessions = Array.isArray(local.sessions) ? local.sessions : [];
  const roster = Array.isArray(local.roster) ? local.roster : [];
  const localHeld = local.held && typeof local.held === 'object' ? local.held : {};
  const r = resolveSessionName(name, { sessions, roster, held: localHeld });
  if (r.kind === 'ambiguous') return refuse(`"${name}" matches more than one: ${r.options.join(', ')}. Name one. ${NOTHING}`, { options: r.options });
  if (r.kind === 'session') {
    const slot = slotOf(localHeld, r.session) || (holderSlots(r.session).length === 1 ? holderSlots(r.session)[0] : null);
    if (slot) return { kind: 'slot', slot, via: r.via === 'agent' ? 'agent' : 'session', session: r.session };
    return refuse(`${r.session} is running but has no slot, so it has no address to send to. ${NOTHING} Give it one: in that session run quox slot checkout <name> --create --session ${r.session}`);
  }
  if (r.kind === 'agent') {
    const own = list.filter((x) => lc(x.name) === lc(r.label) || lc(x.name) === lc(r.agent));
    if (own.length === 1) return { kind: 'slot', slot: own[0].name, via: 'agent' };
    return refuse(`${r.label} is not running and has no slot to leave a message in. ${NOTHING} Start it: /sessions attach ${r.agent}`);
  }

  // 3. the lookups. Either failing means we cannot tell what the word names: refuse, never guess.
  const cantCheck = (what, e) => refuse(`Could not check ${what} for "${name}" (${(e && e.message) || 'failed'}), so it is not sent anywhere. ${NOTHING} Try again in a moment.`);
  // A word that might be message text cannot be told apart from a target without the list. An explicit name is the
  // target itself, so it still goes to that name and only that name (the server answers for it, or the outbox keeps it).
  if (!explicit && (rowsError || rows === null)) return cantCheck('your slots', rowsError);
  const near = suggest(name, [...list.map((x) => x.name), ...held.map((x) => x.holder_session), ...sessions.map((s) => s.name), ...roster.map((a) => a.name || a.id)]);
  if (strict) { // this org only (a broadcast): no lookup elsewhere and no pass-through; a missing list is not "unknown"
    if (rowsError || rows === null) return cantCheck('your slots', rowsError);
  } else if (locate && (explicit || r.kind !== 'invalid')) {
    let found;
    try { found = await withTimeout(locate(name), timeoutMs); } catch (e) { return cantCheck('your other orgs', e); }
    if (found && found.found) return { kind: 'slot', slot: name, via: 'other-org' };
  } else if (explicit) {
    return { kind: 'slot', slot: name, via: 'typed' }; // no way to look further here: the server answers for that name and only that name
  }
  if (!explicit) return { kind: 'text' };
  const hint = near.length ? ` Did you mean: ${near.join(', ')}?` : '';
  return refuse(`Nothing called "${name}": not a slot, a session or an agent.${hint} ${NOTHING}`, { suggestions: near });
}
