/**
 * QUOXIDENTITY AS-20 (owner 2026-11-19: "it's just hard to know when everything is tmux, not sure if busy etc.").
 *
 * ONE source for "how is every session doing":
 *   quox sessions status set [--stage 'x of y'] [--stream ID] [--task '...'] [--blocker '...']
 *   quox sessions status show [NAME]
 *   quox sessions progress-report [--active] [NAME...] [--detailed] [--json]   (and Quoxon /progress-report)
 *
 * Each session keeps one small status on its OWN live-session register row (collector: POST
 * /api/v1/live-sessions/status, read back through GET /api/v1/live-sessions as self_status). The row is the tmux
 * session this process runs in (tmux display-message), with its pane pids; there is no NAME to set another's.
 * With a stream, the 'x of y stages' is COUNTED from QuoxPlan phases (DONE of all) at read time, never the caller's.
 *
 * buildProgressRows(facts) is pure (LUCID's sessions area and @oculus can reuse it later); gather* and run* take
 * every outside read as an injected dep, so the tests use a fake register, a fake QuoxPlan and a fake tmux.
 * Everything here reads, except runStatusSet (its own row only).
 *
 * Owner 2026-11-20 ("/progress-report literally tells me nothing": 19 of 20 rows 'busy - no status set'): a row with no
 * task falls back to real data (its QuoxPlan stream, now <phase>, and its slot's last message with its age); busy means
 * a real tool call in the last BUSY_WITHIN_MIN minutes; rows with nothing to say fold into one count (--all shows them);
 * blocked, waiting and stale rows sort first.
 */
import { formatAge } from './claudeLs.js';
import { looseSessionMatch } from './sessionResolve.js';

export const STALE_AFTER_MS = 2 * 3600 * 1000;
export const ACTIVE_IDLE_MIN = 60;
/**
 * A session is shown busy only when its last REAL tool call is under this many minutes old. The timestamp is the
 * session's last_active_at: core/sessionLastActive.js lastActiveFor, the time of the last tool_use block in its Claude
 * transcript (slot waits and Monitor excluded). Not the register's last_seen_at (a heartbeat, not work) and not its
 * meta.last_active (tmux screen activity: a spinner counts). Without that timestamp the state is unknown ('?').
 */
export const BUSY_WITHIN_MIN = 10;
/** The slot message shown for a session with no task: its first this many characters, inert. */
export const SLOT_TEXT_MAX = 80;
export const TEXT_MAX = 200;
/** A QuoxPlan phase title is shown whole (owner 2026-11-23: "lose the truncation"); this bound only stops a runaway. */
export const PHASE_MAX = 2000;
/** How much of a slot message is read to find its first sentence (inert), and the longest sentence shown. */
const SENTENCE_READ_MAX = 600;
export const SENTENCE_MAX = 200;
/**
 * A status set more than this long ago renders dimmed in the default view, with 'stale 19h' on its first line. (The
 * --detailed view and the JSON keep STALE_AFTER_MS, 2h, as their 'stale'.)
 */
export const STALE_DIM_MS = 6 * 3600 * 1000;
/**
 * AS-29 (owner 2026-11-28: "unuseful, messy, often stale"): a self-set task or blocker older than this is expired. The
 * rows carry expired: true (JSON keeps the old text, --detailed still shows it).
 */
export const SELF_EXPIRE_MS = 4 * 3600 * 1000;
/** AS-29: the land queue's log (quox-land appends one line per land try). deps.landLogPath overrides it. */
export const LAND_LOG_PATH = '/opt/quoxcore/quoxon-work/land-queue.log';

/**
 * AS-29: a blocker that says there is none. 'none' or 'n/a' alone or followed by a bracket or punctuation ('none
 * (stood down)', 'none; idle by order'), or '-' alone or followed by a space ('- stood down'), is no blocker, at status set and at read time. 'none of the
 * reviews are in' is still a blocker (a word follows, not punctuation).
 */
export const NO_BLOCKER_RE = /^(?:(?:none|n\/a)\s*(?:$|[(\[;,.:\-])|-(?:\s|$))/i;
export const isNoBlocker = (v) => NO_BLOCKER_RE.test(String(v ?? '').trim());

const DAY_MS = 24 * 3600 * 1000;
const LAND_RC_RE = /^(\d{2}):(\d{2}):(\d{2}) (?:(?:LANE\d*|URGENT) )?rc=(\d+) (\/\S+?):?(?: (.*))?$/;
const LAND_TIME_RE = /^(\d{2}):(\d{2}):(\d{2}) /;
const SHA_RE = /^[0-9a-f]{7,40}$/i;

/** '/x/quox-dashboard-wt-ladon-proof-wt-ladon-reports-route' -> { worktree: 'ladon-proof-wt-ladon-reports-route', branch: 'ladon-reports-route' }. */
function landNames(p) {
  const base = String(p).replace(/\/+$/, '').split('/').pop() || '';
  const first = base.indexOf('-wt-');
  const last = base.lastIndexOf('-wt-');
  return { worktree: first >= 0 ? base.slice(first + 4) : base, branch: last >= 0 ? base.slice(last + 4) : base };
}

/**
 * PURE. The land queue log -> { events: [{ worktree, branch, sha, outcome: 'landed' | 'failed', rc, at }], queued:
 * { [branch sha]: worktree name } }.
 *   landed: 'HH:MM:SS [LANE2 |URGENT ]rc=0 /path LANDED <main sha> <subject>'
 *   failed: the same line with rc other than 0 (rc=3 REBASE CONFLICT, rc=4 tests, rc=7 NOT LANDED BOOT SMOKE, rc=8,
 *     rc=128); the 'REPORTED failure rc=N' line that follows repeats it and is not counted twice.
 *   queued: 'QUEUED name sha (...), name sha (...)' (also RE-QUEUED, RELEASED) records each branch's own head SHA.
 * DATES: the log has times only (UTC, the host clock), appended in order. Reading forward, a time earlier than the line
 * before it is the next day. The LAST line is on the file's mtime date (UTC), so each line's date is that date less
 * the day rollovers still ahead of it. A gap of a whole day with no line cannot be seen, so a line older than such a
 * gap reads one day late at most; lands are matched by name and SHA, so only the shown time can be off, never the match.
 */
export function parseLandLog(text, { mtimeMs = null } = {}) {
  const lines = String(text ?? '').split('\n');
  const raw = [];
  let prev = -1;
  let day = 0;
  for (const l of lines) {
    const t = l.match(LAND_TIME_RE);
    if (!t) continue;
    const sec = Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]);
    if (prev >= 0 && sec < prev) day += 1;
    prev = sec;
    raw.push({ l, sec, day });
  }
  const end = Number.isFinite(mtimeMs) ? new Date(mtimeMs) : null;
  const lastDay = end ? Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()) : null;
  const events = [];
  const queued = {};
  for (const { l, sec, day: d } of raw) {
    const at = lastDay != null ? lastDay - (day - d) * DAY_MS + sec * 1000 : null;
    const m = l.match(LAND_RC_RE);
    if (m) {
      const rc = Number(m[4]);
      const rest = m[6] || '';
      const names = landNames(m[5]);
      if (rc === 0) {
        const s = rest.match(/^LANDED ([0-9a-f]{7,40})\b/i);
        if (s) events.push({ ...names, sha: s[1].toLowerCase(), outcome: 'landed', rc, at });
      } else {
        events.push({ ...names, sha: null, outcome: 'failed', rc, at });
      }
      continue;
    }
    if (/\b(?:RE-QUEUED|QUEUED|RELEASED)\b/.test(l)) {
      for (const p of l.slice(9).matchAll(/(?:^|[\s,])([a-z0-9][a-z0-9._-]*) ([0-9a-f]{7,40})\b/gi)) queued[p[2].toLowerCase()] = p[1];
    }
  }
  return { events, queued };
}

/** 'HH:MMZ' (UTC); 'YYYY-MM-DD HH:MMZ' when not on now's UTC date. */
export function utcStamp(atMs, nowMs) {
  if (!Number.isFinite(atMs)) return '?';
  const d = new Date(atMs).toISOString();
  const hm = `${d.slice(11, 16)}Z`;
  return Number.isFinite(nowMs) && new Date(nowMs).toISOString().slice(0, 10) !== d.slice(0, 10) ? `${d.slice(0, 10)} ${hm}` : hm;
}

/**
 * PURE. The lands a text names, from a parsed land log: a branch (session/<x>, or <x> equal to a worktree or branch
 * name, or a hyphenated <x> that ends one: 'prove-groupactions' names 'qllama-prove-groupactions'), or a 7+ hex SHA
 * (with a digit) the log records, as the main SHA of a land or as a queued branch head. quox-land rebases, so the
 * branch's own SHA may not be on main: this matches names and logged SHAs only, never git ancestry. -> the latest
 * event of each worktree named, oldest first.
 */
export function landsNamed(text, lands) {
  if (!text || !lands || !Array.isArray(lands.events) || !lands.events.length) return [];
  const latest = new Map();
  for (const e of lands.events) latest.set(e.worktree, e);
  const hit = new Set();
  const byName = (tok, strict) => {
    for (const w of latest.keys()) {
      const e = latest.get(w);
      const names = [lc(e.worktree), lc(e.branch)];
      if (names.includes(tok) || (!strict && tok.includes('-') && names.some((n) => n.endsWith(`-${tok}`)))) hit.add(w);
    }
  };
  for (const raw of String(text).split(/[\s,;()[\]{}"'`<>]+/)) {
    const tok0 = lc(raw.replace(/[.:!?]+$/, ''));
    if (!tok0) continue;
    const session = tok0.startsWith('session/');
    const tok = session ? tok0.slice(8) : tok0;
    if (!tok) continue;
    if (SHA_RE.test(tok) && /\d/.test(tok)) {
      for (const e of lands.events) if (e.sha && (e.sha.startsWith(tok) || tok.startsWith(e.sha))) hit.add(e.worktree);
      for (const [sha, name] of Object.entries(lands.queued || {})) if (sha.startsWith(tok) || tok.startsWith(sha)) byName(lc(name), true);
      continue;
    }
    if (session || tok.includes('-')) byName(tok, false);
  }
  return [...latest.values()].filter((e) => hit.has(e.worktree));
}

/** 'landed 23:55Z 1dba80ca7 (qllama-prove-groupactions)' | 'land failed 14:19Z (qintel-lens-sweep)'. */
export function landText(e, nowMs) {
  const when = utcStamp(e.at, nowMs);
  return e.outcome === 'landed' ? `landed ${when} ${e.sha} (${e.worktree})` : `land failed ${when} (${e.worktree})`;
}

/** AS-29: the default reader of the land log: { text, mtimeMs }. Throws what fs throws (the report names it). */
export async function readLandLogFile(path) {
  const fs = await import('node:fs/promises');
  const [text, st] = await Promise.all([fs.readFile(path, 'utf8'), fs.stat(path)]);
  return { text, mtimeMs: st.mtimeMs };
}
/** The longest server refusal reason `quox sessions status set` prints (inert text). */
const REASON_MAX = 300;
export const STAGE_MAX = 40;
export const MAX_STREAMS = 20;
export const STREAM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TMUX_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const PREFIX = 'quox-';

const glyph = (verb, result) => `Ⓠ QUOX │ ${verb} │ ${result}`;

/**
 * The first sentence of a text, in whole words: up to the first . ! or ? followed by a space (or the end). With no
 * sentence end inside SENTENCE_MAX characters, the text up to the last whole word that fits, then an ellipsis. A
 * single word longer than the cap is kept whole (never cut mid-word).
 */
export function firstSentence(text, max = SENTENCE_MAX) {
  const t = String(text ?? '').trim();
  if (!t) return '';
  const m = t.match(/^[\s\S]*?[.!?](?=\s|$)/);
  const s = m ? m[0] : t;
  if ([...s].length <= max) return s;
  const words = s.split(' ');
  let out = '';
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if ([...next].length > max - 1 && out) break;
    out = next;
  }
  return out === s ? s : `${out.replace(/[,;:]+$/, '')}…`;
}
const lc = (s) => String(s || '').toLowerCase();
const bareOf = (n) => String(n || '').replace(/^quox-/, '');

/**
 * Member-written text, made inert for every surface: line breaks and tabs become a space; other control characters
 * (ESC included, so no terminal sequence survives), bidi controls and zero-width characters are dropped; space runs
 * collapse; capped at max code points. The collector does the same on the way in; this is the way out.
 */
export function inertText(v, max = TEXT_MAX) {
  if (v == null) return '';
  const s = String(v)
    .replace(/[\t\n\r\v\f\u0085\u2028\u2029]/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  const a = [...s];
  return a.length > max ? a.slice(0, max).join('') : s;
}

/**
 * QuoxPlan stream detail -> { done, total, current? } (DONE phases of all; current = the title of the first phase not
 * DONE, inert, when it has one), or null when it is not a stream detail.
 */
export function stagesFromPlan(detail) {
  if (!detail || typeof detail !== 'object' || !Array.isArray(detail.phases)) return null;
  const out = { done: detail.phases.filter((p) => p && p.status === 'DONE').length, total: detail.phases.length };
  const next = detail.phases.find((p) => p && p.status !== 'DONE');
  const title = next ? inertText(next.title || next.name, PHASE_MAX) : ''; // owner 2026-11-23: never cut
  if (title) out.current = title;
  return out;
}

/** 'x of y' as given: shown with 'stages' when it is that shape, else exactly as given. */
const stageWords = (s) => (/^\d{1,4} of \d{1,4}$/.test(s) ? `${s} stages` : s);

/**
 * One register row's status, made readable. -> { has_status, stream, stages, stage_text, stage_source, task, blocker,
 * status_updated_at, status_age_s, stale }. plans: { [streamId]: { done, total } | { error } }.
 */
export function statusFacts(st, { plans = {}, now = Date.now(), registerStream = null } = {}) {
  const s = st && typeof st === 'object' ? st : null;
  const own = s && typeof s.stream === 'string' && STREAM_ID_RE.test(s.stream) ? s.stream : null;
  // A row with no stream and no stage of its own falls back to the register row's stream column (never over its own).
  const fromRegister = !own && !(s && s.stage) && typeof registerStream === 'string' && STREAM_ID_RE.test(registerStream) ? registerStream : null;
  const stream = own || fromRegister;
  let stages = null;
  let stageText = null;
  let source = null;
  let phaseNow = null;
  if (stream) {
    const p = plans[stream];
    source = own ? 'stream' : 'register';
    if (p && Number.isInteger(p.done) && Number.isInteger(p.total)) {
      stages = { done: p.done, total: p.total };
      stageText = `${p.done} of ${p.total} stages`;
      phaseNow = typeof p.current === 'string' && p.current ? inertText(p.current, PHASE_MAX) : null;
    } else {
      stageText = `stages ? (${stream}: ${inertText((p && p.error) || 'not read', 60)})`;
    }
  } else if (s && s.stage) {
    const t = inertText(s.stage, STAGE_MAX);
    if (t) { stageText = stageWords(t); source = 'stage'; }
  }
  const at = s ? Date.parse(s.updated_at || '') : NaN;
  const age = Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 1000)) : null;
  const task = s ? inertText(s.task, TEXT_MAX) || null : null;
  const blockerSaid = s ? inertText(s.blocker, TEXT_MAX) || null : null;
  const blocker = blockerSaid && !isNoBlocker(blockerSaid) ? blockerSaid : null; // AS-29: 'none (stood down)' is none
  return {
    has_status: Boolean(s),
    stream,
    stage: source === 'stage' && s ? inertText(s.stage, STAGE_MAX) : null,
    stages,
    stage_text: stageText,
    stage_source: source,
    phase_now: phaseNow,
    task,
    blocker,
    status_updated_at: Number.isFinite(at) ? new Date(at).toISOString() : null,
    status_age_s: age,
    // VULCAN CHANGE: who set it (the collector's set_by, from the credential), made inert again here.
    set_by: s ? inertText(s.set_by, 64) || null : null,
    stale: Boolean(s) && age != null && age * 1000 > STALE_AFTER_MS,
  };
}

const STATES = new Set(['busy', 'idle', 'waiting']);

/**
 * busy only with a real tool call under BUSY_WITHIN_MIN minutes ago; a session the agent list calls busy with an older
 * (or no) last tool call is idle (or unknown). waiting (a question on its screen) stays waiting.
 */
function stateOf(native, idleS) {
  if (native === 'waiting') return 'waiting';
  if (idleS == null) return native === 'idle' ? 'idle' : 'unknown';
  if (native === 'busy' && idleS < BUSY_WITHIN_MIN * 60) return 'busy';
  return STATES.has(native) || native == null ? 'idle' : 'unknown';
}

/**
 * AS-29: a row is blocked only by a blocker that still holds (not resolved by a land it waited on). A plain row with
 * no 'blocked' field (older callers) is blocked when it has a blocker.
 */
export const liveBlocker = (r) => Boolean(r && r.blocker) && (r.blocked === undefined ? true : Boolean(r.blocked));

/** Sort: blocked first, then waiting, then stale, then busy, then the rest; then the least idle; then the name. */
function rankOf(r) {
  if (liveBlocker(r)) return 0;
  if (r.state === 'waiting') return 1;
  if (r.stale) return 2;
  if (r.state === 'busy') return 3;
  return 4;
}

/** The slot message the default view shows: whole, inert (JSON.stringify skips Symbol keys, so --json is unchanged). */
export const SLOT_VIEW = Symbol('slotView');
/** AS-29: a land's line for the view ('landed 23:55Z 1dba80ca7 (name)'), a Symbol key so --json keeps the fields only. */
export const LAND_VIEW = Symbol('landView');
/** AS-29: an expired row's headline ('no update since 11:40Z'), a Symbol key so --json keeps the old text only. */
export const EXPIRE_VIEW = Symbol('expireView');
const SLOT_VIEW_MAX = 2000;

/** The slot's last message for a row: { slot, at, age_s, text, from } | null; slot_read says why when null. */
function slotFacts(m, now) {
  if (!m || typeof m !== 'object') return { slot_last: null, slot_read: 'not_read', slot: null };
  const slot = typeof m.slot === 'string' ? inertText(m.slot, 64) || null : null;
  if (m.error) return { slot_last: null, slot_read: 'error', slot_error: inertText(m.error, 60), slot };
  const msg = m.message && typeof m.message === 'object' ? m.message : null;
  const text = msg ? inertText(msg.text, SLOT_TEXT_MAX) : '';
  if (!msg || !text) return { slot_last: null, slot_read: slot ? 'empty' : 'no_slot', slot };
  const at = Date.parse(msg.created_at || '');
  return {
    slot,
    slot_read: 'ok',
    slot_last: {
      slot,
      at: Number.isFinite(at) ? new Date(at).toISOString() : null,
      age_s: Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 1000)) : null,
      text,
      // Owner 2026-11-20 ("/progress-report is messy"): the default view shows the FIRST SENTENCE, whole words only.
      sentence: firstSentence(inertText(msg.text, SENTENCE_READ_MAX)),
      // Owner 2026-11-23 ("lose the truncation"): the default view shows the whole message (inert). A Symbol key, so
      // the --json rows stay exactly as they were.
      [SLOT_VIEW]: inertText(msg.text, SLOT_VIEW_MAX),
      from: inertText(typeof msg.from === 'string' ? msg.from : msg.from && (msg.from.name || msg.from.display), 64) || null,
    },
  };
}

/** NAMEs -> the sessions they mean: an exact name (any case), else a loose one (sessionResolve looseSessionMatch). */
function pickNames(names, sessions) {
  const picked = new Set();
  const missing = [];
  const ambiguous = [];
  for (const raw of names) {
    const n = String(raw || '').trim();
    if (!n) continue;
    const exact = sessions.filter((s) => lc(s.name) === lc(n) || lc(s.tmux) === lc(n));
    if (exact.length) { exact.forEach((s) => picked.add(s.name)); continue; }
    const m = looseSessionMatch(n, sessions);
    if (m.kind === 'session') picked.add(m.session);
    else if (m.kind === 'ambiguous') ambiguous.push({ name: n, options: m.options });
    else missing.push(n);
  }
  return { picked, missing, ambiguous };
}

/**
 * PURE. facts: { now (ms), host, sessions: [{ name, tmux?, status (busy|idle|waiting|null), last_active_at }],
 *   register: [{ host, name, self_status, slot?, stream? }] (the org's live-session rows), plans: { [stream]: { done,
 *   total, current? } | { error } }, stalls: { [lower-case name]: { reason, detail, idle_s } } | null (null: not read),
 *   slotMsgs: { [lower-case name]: { slot, message } | { slot, error } } | null, names: [..] | null, active: bool }
 * -> { rows, missing, ambiguous, hidden }. One row per session HERE (the register row of this host with the same tmux
 * name, else the same bare name), sorted blocked, waiting, stale, busy, the rest (least idle first). A row with nothing
 * to say (no task, stage, blocker or slot message, not busy or waiting) is quiet: progressLines folds it unless named
 * or --all.
 */
export function buildProgressRows(facts = {}) {
  const now = Number.isFinite(facts.now) ? facts.now : Date.now();
  const host = facts.host || null;
  const sessions = (Array.isArray(facts.sessions) ? facts.sessions : []).filter((s) => s && s.name);
  const register = (Array.isArray(facts.register) ? facts.register : []).filter((r) => r && r.name && (!host || r.host === host));
  const plans = facts.plans || {};
  const stalls = facts.stalls || null;
  const slotMsgs = facts.slotMsgs || null;
  const lands = facts.lands && Array.isArray(facts.lands.events) ? facts.lands : null;
  const named = Array.isArray(facts.names) && facts.names.length > 0;
  let list = sessions;
  let missing = [];
  let ambiguous = [];
  if (Array.isArray(facts.names) && facts.names.length) {
    const p = pickNames(facts.names, sessions);
    list = sessions.filter((s) => p.picked.has(s.name));
    missing = p.missing;
    ambiguous = p.ambiguous;
  }
  let rows = list.map((s) => {
    const tmux = s.tmux || `${PREFIX}${s.name}`;
    const reg = register.find((r) => r.name === tmux) || register.find((r) => lc(bareOf(r.name)) === lc(s.name)) || null;
    const t = Date.parse(s.last_active_at || '');
    const idle = Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 1000)) : null;
    const st = stalls ? stalls[lc(s.name)] || null : null;
    const sf = statusFacts(reg ? reg.self_status : null, { plans, now, registerStream: reg ? reg.stream : null });
    const sl = slotFacts(slotMsgs ? slotMsgs[lc(s.name)] : null, now);
    const state = stateOf(s.status, idle);
    const row = {
      name: s.name,
      host,
      state,
      native_state: STATES.has(s.status) ? s.status : null,
      idle_s: idle,
      last_active_at: Number.isFinite(t) ? new Date(t).toISOString() : null,
      ...sf,
      ...sl,
      stall: st ? { reason: st.reason, detail: inertText(st.detail, TEXT_MAX), idle_s: Number.isFinite(st.idle_s) ? st.idle_s : null } : null,
    };
    // AS-29 (owner 2026-11-28): what the self-set text is worth now. expired: the task or blocker is older than
    // SELF_EXPIRE_MS. lands: the land-queue outcome of each branch or SHA the task or blocker names. A blocker whose
    // named lands all landed, one of them after the status was set, waited only on that land: resolved, not blocked.
    // slot_newer: the slot's last message is newer than the status, so it is the headline.
    row.expired = Boolean(row.task || row.blocker) && row.status_age_s != null && row.status_age_s * 1000 > SELF_EXPIRE_MS;
    const setAt = Date.parse(row.status_updated_at || '');
    const toRow = (e) => ({ worktree: e.worktree, branch: e.branch, sha: e.sha, outcome: e.outcome, at: Number.isFinite(e.at) ? new Date(e.at).toISOString() : null, [LAND_VIEW]: landText(e, now) });
    row.lands = lands ? landsNamed([row.task, row.blocker].filter(Boolean).join(' '), lands).map(toRow) : [];
    const bl = lands && row.blocker ? landsNamed(row.blocker, lands) : [];
    row.blocker_resolved = bl.length > 0 && bl.every((e) => e.outcome === 'landed')
      && bl.some((e) => !Number.isFinite(e.at) || !Number.isFinite(setAt) || e.at > setAt);
    row.blocked = Boolean(row.blocker) && !row.blocker_resolved && !row.expired; // an expired blocker is not 'need you'
    if (row.expired) row[EXPIRE_VIEW] = `no update since ${utcStamp(setAt, now)}`;
    row.status_message_to = addressedTo(row.task) || addressedTo(row.blocker) || null; // AS-33: a message written into a status is never delivered
    const slotAt = row.slot_last ? Date.parse(row.slot_last.at || '') : NaN;
    row.slot_newer = Boolean(row.task || row.blocker) && Number.isFinite(slotAt) && Number.isFinite(setAt) && slotAt > setAt;
    row.quiet = !named && !row.task && !row.blocker && !row.stage_text && !row.slot_last && !row.stale && row.slot_read !== 'error'
      && (state === 'idle' || state === 'unknown');
    return row;
  });
  let hidden = 0;
  if (facts.active) {
    const keep = rows.filter((r) => r.state === 'busy' || r.state === 'waiting' || r.idle_s == null || r.idle_s <= ACTIVE_IDLE_MIN * 60);
    hidden = rows.length - keep.length;
    rows = keep;
  }
  rows.sort((a, b) => rankOf(a) - rankOf(b) || (a.idle_s ?? Infinity) - (b.idle_s ?? Infinity) || a.name.localeCompare(b.name));
  return { rows, missing, ambiguous, hidden };
}

function activityText(r) {
  if (r.state === 'busy' || r.state === 'waiting') return r.state;
  const age = r.idle_s != null ? formatAge(r.idle_s) : null;
  if (r.state === 'idle') return age ? `idle ${age}` : 'idle';
  return age ? `? ${age}` : '?';
}

const clip = (v, n) => { const a = [...String(v ?? '')]; return a.length > n ? `${a.slice(0, n - 1).join('')}…` : String(v ?? ''); };

function statusDetailLine(r) {
  const line = statusDetailCore(r);
  return r.set_by ? `${line} · set by ${r.set_by}` : line;
}

function statusDetailCore(r) {
  if (!r.has_status) return 'status: none set (that session sets it: quox sessions status set --task "...")';
  const when = r.status_age_s != null ? ` · set ${formatAge(r.status_age_s)} ago${r.stale ? ', stale' : ''}` : '';
  if (r.stage_source === 'stream') return `status: stream ${r.stream}, ${r.stages ? `${r.stages.done} of ${r.stages.total} stages from QuoxPlan` : r.stage_text}${when}`;
  if (r.stage_source === 'stage') return `status: stage "${r.stage}" as the session gave it${when}`;
  if (r.stage_source === 'register') return `status: no stage of its own; stream ${r.stream} from the register, ${r.stages ? `${r.stages.done} of ${r.stages.total} stages from QuoxPlan` : r.stage_text}${when}`;
  return `status: no stage${when}`;
}

/** The stage column: x of y stages (from QuoxPlan), and the phase it is on when QuoxPlan names one. */
const stageCol = (r) => (r.stage_text ? `${r.stage_text}${r.phase_now ? `, now ${r.phase_now}` : ''}` : '-');

/** The slot fact for a row with no task: its last message with its age, or why there is none. null: nothing to say. */
function slotText(r) {
  if (r.slot_last) return `slot ${r.slot_last.age_s != null ? `${formatAge(r.slot_last.age_s)} ago` : '(no time)'}: ${r.slot_last.text}`;
  if (r.slot_read === 'error') return `slot ${r.slot || '?'} not read (${r.slot_error})`;
  return null;
}

/**
 * What a row says after its stage: the task (or, with none, the slot's last message), the blocker, stale and who set it.
 * Never the bare 'no status set': a row with nothing says exactly what is missing.
 */
function rowTail(r, detailed) {
  const max = detailed ? 200 : 60;
  if (r.task) {
    return [
      clip(r.task, max),
      `blocker: ${r.blocker ? clip(r.blocker, max) : 'none'}`,
      ...(r.stale ? [`stale (set ${formatAge(r.status_age_s)} ago)`] : []),
      ...(r.set_by ? [`set by ${r.set_by}`] : []),
    ].join(' · ');
  }
  const slot = slotText(r);
  const parts = [];
  if (slot) parts.push(slot);
  else if (r.has_status || r.stage_text) parts.push(r.slot_read === 'not_read' ? 'no task set' : 'no task set, no slot messages');
  else parts.push(r.slot_read === 'not_read' ? 'no status, no stream (slot messages not read)' : 'no status, no stream, no slot messages');
  if (r.blocker) parts.push(`blocker: ${clip(r.blocker, max)}`);
  if (r.stale) parts.push(`stale (set ${formatAge(r.status_age_s)} ago)`);
  if (r.set_by) parts.push(`set by ${r.set_by}`);
  return parts.join(' · ');
}

/**
 * Owner 2026-11-20 ("/progress-report is messy": rows crammed state, stage, task and blocker into one line and cut
 * words, 'blocker: owner: re-bas'). THE RULE for "blocked on the owner": a blocker names the owner when it contains,
 * as a whole word (any case), owner / owners / owner's, you / your, or hitl (the owner's inbox). Any other blocker is
 * blocked on others. Pure; tested in cli/test/commands/sessionsProgressBlocks.test.js.
 */
export const OWNER_BLOCKER_RE = /(?:^|[^A-Za-z0-9_])(?:owners?|owner's|you|your|hitl)(?![A-Za-z0-9_])/i;
export const blockedOnOwner = (blocker) => Boolean(blocker) && OWNER_BLOCKER_RE.test(String(blocker));

/**
 * The default view's group of a row: 'owner' (blocked on the owner), 'others' (blocked on anyone else), 'working'
 * (busy, or waiting with a question on its screen), 'idle' (idle or unknown). Shown in that order.
 */
export function progressGroup(r) {
  if (liveBlocker(r)) return blockedOnOwner(r.blocker) ? 'owner' : 'others';
  if (r && (r.state === 'busy' || r.state === 'waiting')) return 'working';
  return 'idle';
}
const GROUP_ORDER = ['owner', 'others', 'working', 'idle'];
const GROUP_WORD = { owner: 'need you', others: 'blocked', working: 'working', idle: 'idle' };

/**
 * A blocker as { who, what }: 'owner: re-base the branch' -> { who: 'you', what: 're-base the branch' };
 * 'waiting on VULCAN review' -> { who: 'VULCAN', what: 'review' }. who is 'you' for the owner; null when the text
 * names nobody it can pick out (the line then reads '⛔ blocked: <text>', or '⛔ waiting on you: <text>' for the owner).
 */
/** A session or agent name as written in a blocker: starts with a capital (VULCAN, Seer, QA-2). 'a', 'review' are not. */
const NAMEISH = /^[A-Z][A-Za-z0-9_.-]*$/;
export function blockerParts(blocker) {
  const t = String(blocker || '').trim();
  const lead = t.match(/^(?:(?:waiting|blocked|wait)\s+(?:on|for|by)\s+)?(?:the\s+)?([A-Za-z0-9_.'-]+(?:\s+[A-Za-z0-9_.'-]+)?)\s*:\s*(.+)$/i);
  if (lead && OWNER_BLOCKER_RE.test(lead[1])) return { who: 'you', what: lead[2] };
  if (lead && NAMEISH.test(lead[1])) return { who: lead[1], what: lead[2] };
  const on = t.match(/^(?:waiting|blocked|wait)\s+(?:on|for|by)\s+(?:the\s+)?([A-Za-z0-9_.'-]+)\s*(.*)$/i);
  if (on && (OWNER_BLOCKER_RE.test(on[1]) || NAMEISH.test(on[1]))) {
    const isOwner = OWNER_BLOCKER_RE.test(on[1]);
    return { who: isOwner ? 'you' : on[1], what: on[2] || (isOwner ? 'a decision' : 'it') };
  }
  return { who: blockedOnOwner(t) ? 'you' : null, what: t };
}

/** Text wrapped to width at spaces, never mid-word (a word longer than the width stands alone on its line). */
export function wrapWords(text, width) {
  const W = Math.max(10, Math.floor(width) || 80);
  const out = [];
  let cur = '';
  for (const w of String(text ?? '').split(/ +/).filter(Boolean)) {
    const next = cur ? `${cur} ${w}` : w;
    if (cur && [...next].length > W) { out.push(cur); cur = w; } else cur = next;
  }
  if (cur) out.push(cur);
  return out.length ? out : [''];
}

/** The compact /sessions glyphs (core/sessionsOverview.js ROW_GLYPH): busy, waiting, idle; '?' unknown. */
export const BLOCK_GLYPH = { busy: '●', waiting: '⏸', idle: '○', unknown: '?' };
const BAR_MAX = 12;
/** QuoxPlan's 'x of y' as a bar: one cell per stage up to 12 (scaled down, never up, past that). '' when unknown. */
export function stageBar(stages) {
  if (!stages || !Number.isInteger(stages.done) || !Number.isInteger(stages.total) || stages.total <= 0) return '';
  const cells = Math.min(stages.total, BAR_MAX);
  const on = Math.max(0, Math.min(cells, stages.total <= BAR_MAX ? stages.done : Math.floor((stages.done * BAR_MAX) / stages.total)));
  return `${'▰'.repeat(on)}${'▱'.repeat(cells - on)} ${stages.done}/${stages.total}`;
}

/** Line 2 of a block: the task in full; else the slot's last message, first sentence; else what is known instead. */
function blockTask(r) {
  if (r.task) return r.task;
  if (r.slot_last) {
    const ago = r.slot_last.age_s != null ? `${formatAge(r.slot_last.age_s)} ago` : '(no time)';
    return `slot ${ago}: ${r.slot_last.sentence || firstSentence(r.slot_last.text)}`;
  }
  if (r.phase_now) return `on ${r.phase_now} (QuoxPlan ${r.stream}), no task set`;
  if (r.slot_read === 'error') return `slot ${r.slot || '?'} not read (${r.slot_error}), no task set`;
  if (r.has_status || r.stage_text) return r.slot_read === 'not_read' ? 'no task set' : 'no task set, no slot messages';
  return r.slot_read === 'not_read' ? 'no status, no stream (slot messages not read)' : 'no status, no stream, no slot messages';
}

const ANSI = { bold: '\x1b[1m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', reset: '\x1b[0m' };

/**
 * Text wrapped to width at spaces: the first line starts with lead, every continuation line with hang (the indent under
 * the block). Never cut, never an ellipsis: a word longer than the room stands whole on its own line.
 */
export function wrapHanging(text, width, lead = '', hang = '') {
  const W = Math.max(10, Math.floor(width) || 80);
  const out = [];
  let cur = lead;
  let fresh = true;
  for (const w of String(text ?? '').split(/ +/).filter(Boolean)) {
    const next = fresh ? `${cur}${w}` : `${cur} ${w}`;
    if (!fresh && [...next].length > W) { out.push(cur); cur = `${hang}${w}`; } else cur = next;
    fresh = false;
  }
  out.push(fresh ? cur.trimEnd() : cur);
  return out;
}

/** True when the status was set over STALE_DIM_MS ago (the view's STALE tag and count). */
const staleView = (r) => Boolean(r.has_status) && r.status_age_s != null && r.status_age_s * 1000 > STALE_DIM_MS;

/**
 * The tags after a NAME: ONE state word, then STALE 1d. AS-29 (owner 2026-11-28: 'BUSY BLOCKED', 'UNKNOWN BLOCKED'):
 * never two of BLOCKED, WAITING, BUSY, UNKNOWN; the first that holds of BLOCKED (a blocker that still holds), WAITING,
 * BUSY, UNKNOWN (no real tool-call time: never shown as idle); idle has no word.
 */
function tagsOf(r) {
  const t = [];
  const word = liveBlocker(r) ? 'BLOCKED' : r.state === 'waiting' ? 'WAITING' : r.state === 'busy' ? 'BUSY' : r.state === 'unknown' ? 'UNKNOWN' : null;
  if (word) t.push(word);
  if (staleView(r)) t.push(`STALE ${formatAge(r.status_age_s)}`);
  return t;
}

/** 'x/y stages' (QuoxPlan counts only, never the session's own guess) with the bar, and 'Nm idle' for idle ones. */
function progressText(r, { bars = true } = {}) {
  const parts = [];
  if (r.stages) {
    const bar = bars ? stageBar(r.stages).replace(/ \d+\/\d+$/, '') : '';
    parts.push(`${bar ? `${bar} ` : ''}${r.stages.done}/${r.stages.total} stages`);
  } else if (r.stage_source === 'stream' || r.stage_source === 'register') {
    parts.push(r.stage_text); // 'stages ? (ID: why)': QuoxPlan was asked and did not say
  }
  if (r.state === 'idle' && r.idle_s != null) parts.push(`${formatAge(r.idle_s)} idle`);
  return parts.join(' · ');
}

/** The NOW line's text: the QuoxPlan phase it is on, else its own task. null: nothing to say. */
const nowText = (r) => r.phase_now || (r.task ? selfHeadline(r) : null) || null;

/** AS-29: the slot's last message as the view shows it: 'slot 13s ago: <the whole message>'. */
function slotLine(r) {
  const ago = r.slot_last.age_s != null ? `${formatAge(r.slot_last.age_s)} ago` : '(no time)';
  return `slot ${ago}: ${r.slot_last[SLOT_VIEW] || r.slot_last.text}`;
}

/**
 * AS-29: what a row with a self-set task or blocker says first. Newest wins: the slot's last message when it is newer
 * than the status; else the task. undefined: no self text here (the caller's fallbacks apply).
 */
function selfHeadline(r) {
  if (!r.task && !r.blocker) return undefined;
  if (r.slot_newer && r.slot_last) return slotLine(r);
  if (r.expired) return r[EXPIRE_VIEW] || 'no update since the status was set';
  return r.task || undefined;
}

/** The latest update: the task (when NOW is the phase), else the slot's last message in full, else what is known. */
function updateText(r) {
  if (r.task) return r.phase_now ? selfHeadline(r) : null;
  const head = selfHeadline(r);
  if (head) return head;
  if (r.slot_last) return slotLine(r);
  if (r.slot_read === 'error') return `slot ${r.slot || '?'} not read (${r.slot_error}), no task set`;
  if (r.has_status || r.stage_text) return r.slot_read === 'not_read' ? 'no task set' : 'no task set, no slot messages';
  return r.slot_read === 'not_read' ? 'no status, no stream (slot messages not read)' : 'no status, no stream, no slot messages';
}

/** 'Blocker: <text>' in full, or 'Blocker: none' for a session that set a status without one; null with no status. */
const blockerText = (r) => (liveBlocker(r) ? `Blocker: ${r.blocker}` : r.blocker || r.expired ? null : r.has_status ? 'Blocker: none' : null);

/** AS-33: the line for a status that reads as a message to someone (it was never delivered). */
const messageText = (r) => (r.status_message_to ? `message in status, not delivered (to ${r.status_message_to}): send it with quox slot say` : null);

/** AS-29: one line per land the task or blocker names ('landed 23:55Z 1dba80ca7 (name)', 'land failed 14:19Z (name)'). */
const landLines = (r) => (Array.isArray(r.lands) ? r.lands.map((e) => e[LAND_VIEW] || (e.outcome === 'landed' ? `landed ${e.sha} (${e.worktree})` : `land failed (${e.worktree})`)) : []);

/** Blocked on the owner, blocked on others, stale, then the least idle; then the order given. */
const viewRank = (r) => (liveBlocker(r) ? (blockedOnOwner(r.blocker) ? 0 : 1) : staleView(r) ? 2 : 3);

/** 'All session records set by X' once, at the bottom; null when no row says who set it. */
function setByLine(rows) {
  const by = new Map();
  for (const r of rows) if (r.set_by) by.set(r.set_by, (by.get(r.set_by) || 0) + 1);
  if (!by.size) return null;
  const withStatus = rows.filter((r) => r.has_status).length;
  if (by.size === 1) {
    const [[id, n]] = [...by];
    return n === withStatus ? `All session records set by ${id}` : `Session records set by ${id} (${n} of ${withStatus})`;
  }
  return `Session records set by ${[...by].map(([id, n]) => `${id} (${n})`).join(' · ')}`;
}

/**
 * The default view, the owner's mockup (2026-11-23: "lose the truncation. Split them up. Make it readable easily."):
 *   Ⓠ QUOX │ /progress-report │ host
 *   Sessions 8 · Busy 2 · Idle 6 · Blocked 3 · Stale 1 · Waiting 0
 *
 *   Active sessions (2 busy)
 *
 *     NAME  BUSY  BLOCKED  STALE 1d
 *       ▰▰▰▱▱▱▱▱▱▱▱▱ 3/12 stages          (idle ones: '14m idle')
 *       NOW  <the QuoxPlan phase, else the task>
 *       <the task when NOW is the phase; with no task, 'slot 13s ago: <the slot's last message>'>
 *       Blocker: <in full> | Blocker: none
 *
 *   Idle sessions (N shown · M hidden)
 *   ...
 *   1 quiet session hidden (--all to show)
 *   All session records set by <id>
 * NOTHING is cut: every line wraps at width and continues indented under its block. color: bold names and headers,
 * coloured tags (the caller passes it only for a colour terminal, NO_COLOR respected). compact: one line per session
 * (still wrapped, never cut). The counts are over EVERY session, the folded quiet ones included (idle or unknown); Unknown N only when N > 0.
 */
function reportLines(res, { all = false, width = 80, color = false, compact = false } = {}) {
  const every = res.rows || [];
  const W = Math.max(30, Number.isFinite(width) ? Math.floor(width) : 80);
  const paint = (code, s) => (color ? `${code}${s}${ANSI.reset}` : s);
  const paintTags = (line) => line.replace(/\b(BUSY|WAITING|UNKNOWN|BLOCKED|STALE \d+[smhd])\b/g, (t) => paint(t === 'BUSY' ? ANSI.green : t === 'BLOCKED' ? ANSI.red : ANSI.yellow, t));
  const c = (f) => every.filter(f).length;
  const out = [...wrapHanging(glyph('/progress-report', res.host || 'this host'), W, '', '  ')];
  const unknown = c((r) => r.state === 'unknown');
  out.push(...wrapHanging([
    `Sessions ${every.length}`, `Busy ${c((r) => r.state === 'busy')}`, `Idle ${c((r) => r.state === 'idle')}`,
    `Blocked ${c(liveBlocker)}`, `Stale ${c(staleView)}`, `Waiting ${c((r) => r.state === 'waiting')}`,
    ...(unknown ? [`Unknown ${unknown}`] : []),
  ].join(' · '), W, '', '  '));
  const shown = every.map((r, i) => ({ r, i })).filter((x) => all || !x.r.quiet)
    .sort((a, b) => viewRank(a.r) - viewRank(b.r) || (a.r.idle_s ?? Infinity) - (b.r.idle_s ?? Infinity) || a.i - b.i)
    .map((x) => x.r);
  const quiet = every.length - shown.length;
  const active = shown.filter((r) => r.state === 'busy' || r.state === 'waiting');
  const idle = shown.filter((r) => !(r.state === 'busy' || r.state === 'waiting'));
  // NAME and its tags, two spaces apart, wrapped between tags (a tag is never split).
  const nameLines = (r, tags, hang) => {
    const ls = [];
    let cur = `  ${paint(ANSI.bold, r.name)}`;
    let n = 2 + [...r.name].length;
    for (const t of tags) {
      if (n + 2 + t.length > W) { ls.push(cur); cur = `${hang}${paintTags(t)}`; n = hang.length + t.length; } else { cur += `  ${paintTags(t)}`; n += 2 + t.length; }
    }
    ls.push(cur);
    return ls;
  };
  const block = (r) => {
    const ls = nameLines(r, tagsOf(r), '    ');
    const IND = '    ';
    const p = progressText(r);
    if (p) ls.push(...wrapHanging(p, W, IND, `${IND}  `));
    const now = nowText(r);
    if (now) ls.push(...wrapHanging(now, W, `${IND}NOW  `, `${IND}     `));
    const up = updateText(r);
    if (up) ls.push(...wrapHanging(up, W, IND, `${IND}  `));
    for (const l of landLines(r)) ls.push(...wrapHanging(l, W, IND, `${IND}  `));
    const b = blockerText(r);
    if (b) {
      const bl = wrapHanging(b.replace(/^Blocker: /, ''), W, `${IND}Blocker: `, `${IND}         `);
      if (liveBlocker(r)) bl[0] = bl[0].replace('Blocker:', paint(ANSI.red, 'Blocker:'));
      ls.push(...bl);
    }
    const m = messageText(r);
    if (m) ls.push(...wrapHanging(m, W, IND, `${IND}  `));
    return ls;
  };
  const line = (r) => {
    const rest = [tagsOf(r).join(' '), progressText(r, { bars: false }), nowText(r) && `NOW ${nowText(r)}`, updateText(r), ...landLines(r), blockerText(r), messageText(r)].filter(Boolean);
    const ls = wrapHanging([r.name, rest.join(' · ')].filter(Boolean).join('  '), W, '  ', '      ');
    ls[0] = `  ${paint(ANSI.bold, r.name)}${paintTags(ls[0].slice(2 + r.name.length))}`;
    return ls;
  };
  const group = (title, rows) => {
    out.push('', paint(ANSI.bold, title));
    rows.forEach((r) => {
      if (!compact) out.push(''); // a blank line between blocks (compact: one line each)
      out.push(...(compact ? line(r) : block(r)));
    });
  };
  if (active.length) {
    const busy = active.filter((r) => r.state === 'busy').length;
    const waiting = active.length - busy;
    group(`Active sessions (${busy} busy${waiting ? ` · ${waiting} waiting` : ''})`, active);
  }
  if (idle.length || quiet) group(`Idle sessions (${idle.length} shown · ${quiet} hidden)`, idle);
  if (!every.length && !(res.missing || []).length && !(res.ambiguous || []).length) out.push('', 'No quox sessions are running on this host.');
  const tail = [];
  if (quiet) tail.push(`${quiet} quiet session${quiet === 1 ? '' : 's'} hidden (--all to show)`);
  for (const m of res.missing || []) tail.push(`Nothing called ${m} is running here.`);
  for (const a of res.ambiguous || []) tail.push(`${a.name} matches more than one: ${a.options.join(', ')}. Name one.`);
  if (res.hidden) tail.push(`${res.hidden} idle over ${ACTIVE_IDLE_MIN} min not shown (without --active they are).`);
  for (const n of res.notes || []) tail.push(n);
  const by = setByLine(every);
  if (by) tail.push(by);
  if (tail.length) out.push('');
  for (const t of tail) out.push(...wrapHanging(t, W, '', '  '));
  return out;
}

/**
 * The human lines for a built result (no trailing newline). res: buildProgressRows output plus host and notes.
 * Default: the owner's mockup (reportLines: groups, one block per session, nothing cut; width = the terminal's columns;
 * color = bold names, coloured tags; compact = one line per session).
 * detailed: the long form, one row per session and under each the status line, the full task and blocker, and the
 * stall facts (unsent, quiet, ...). all: show the quiet rows too (by default they fold into one count line).
 */
export function progressLines(res = {}, { detailed = false, all = false, width = 80, color = false, compact = false } = {}) {
  if (!detailed) return reportLines(res, { all, width, color, compact });
  const every = res.rows || [];
  const rows = all ? every : every.filter((r) => !r.quiet);
  const quiet = every.length - rows.length;
  const out = [glyph('sessions progress-report', `${every.length} session${every.length === 1 ? '' : 's'} · ${res.host || 'this host'}`)];
  if (rows.length) {
    const wName = Math.max(...rows.map((r) => r.name.length));
    const acts = rows.map(activityText);
    const wAct = Math.max(...acts.map((a) => a.length));
    const stages = rows.map((r) => clip(stageCol(r), 40));
    const wStage = Math.max(...stages.map((s) => s.length));
    rows.forEach((r, i) => {
      const tail = rowTail(r, detailed);
      out.push(`  ${r.name.padEnd(wName)}  ${acts[i].padEnd(wAct)}  ${stages[i].padEnd(wStage)}  ${tail}`);
      if (detailed) {
        out.push(`      ${statusDetailLine(r)}`);
        if (res.stallsRead === false) out.push('      stall: not checked');
        else out.push(`      stall: ${r.stall ? `${r.stall.reason}, ${r.stall.detail}${r.stall.idle_s != null ? ` (${formatAge(r.stall.idle_s)})` : ''}` : 'none'}`);
      }
    });
  } else if (!every.length && !(res.missing || []).length && !(res.ambiguous || []).length) {
    out.push('No quox sessions are running on this host.');
  }
  if (quiet) out.push(`${quiet} quiet session${quiet === 1 ? '' : 's'} hidden (--all to show)`);
  for (const m of res.missing || []) out.push(`Nothing called ${m} is running here.`);
  for (const a of res.ambiguous || []) out.push(`${a.name} matches more than one: ${a.options.join(', ')}. Name one.`);
  if (res.hidden) out.push(`${res.hidden} idle over ${ACTIVE_IDLE_MIN} min not shown (without --active they are).`);
  for (const n of res.notes || []) out.push(n);
  if (every.length) {
    const c = (f) => every.filter(f).length;
    const parts = [`${c((r) => r.state === 'busy')} busy`, `${c((r) => r.state === 'waiting')} waiting`, `${c((r) => r.state === 'idle')} idle`];
    if (c((r) => r.state === 'unknown')) parts.push(`${c((r) => r.state === 'unknown')} unknown`);
    parts.push(`${c((r) => r.blocker)} blocked`, `${c((r) => r.stale)} stale`);
    if (detailed) {
      const reasons = {};
      for (const r of every) if (r.stall) reasons[r.stall.reason] = (reasons[r.stall.reason] || 0) + 1;
      const s = Object.entries(reasons).map(([k, n]) => `${n} ${k}`).join(' · ');
      if (s) out.push(`stalls: ${s}`);
    }
    out.push(parts.join(' · '));
  }
  return out;
}

const errText = (e) => (e && e.status ? `HTTP ${e.status}` : (e && e.message) || 'failed');

/** { [stream]: { done, total } | { error } } for the given stream ids (bounded), read in parallel. Never throws. */
export async function readPlans(streams, planStream) {
  const ids = [...new Set(streams.filter((s) => typeof s === 'string' && STREAM_ID_RE.test(s)))].slice(0, MAX_STREAMS);
  const plans = {};
  await Promise.all(ids.map(async (id) => {
    if (typeof planStream !== 'function') { plans[id] = { error: 'QuoxPlan not reachable here' }; return; }
    try {
      const s = stagesFromPlan(await planStream(id));
      plans[id] = s || { error: 'unexpected answer' };
    } catch (e) {
      plans[id] = { error: errText(e) };
    }
  }));
  return plans;
}

/**
 * The last slot message of each session (AS-29: every one, a task or not; at most MAX_STREAMS, read in parallel). The slot
 * is the register row's held slot, else the session's name in lower case (the house rule: session SEER holds slot
 * seer). deps.slots() (one list read, optional) drops names that are not slots before any message read;
 * deps.slotMessages(name, 1) reads the newest message. -> { [lower-case session name]: { slot, message|null } |
 * { slot, error } }, or null when slot messages cannot be read here. Never throws; what failed goes in notes.
 */
export async function readSlotMessages(wants, deps, notes) {
  if (typeof deps.slotMessages !== 'function') return null;
  let list = wants.filter((w) => w && w.slot && TMUX_NAME_RE.test(w.slot));
  if (typeof deps.slots === 'function' && list.length) {
    try {
      const rows = await deps.slots();
      const have = new Set((Array.isArray(rows) ? rows : []).map((r) => lc(r && r.name)));
      list = list.filter((w) => have.has(lc(w.slot)));
    } catch (e) {
      notes.push(`slot messages not read: ${errText(e)}`);
      return null;
    }
  }
  const out = {};
  for (const w of wants) out[w.key] = { slot: null, message: null };
  await Promise.all(list.slice(0, MAX_STREAMS).map(async (w) => {
    try {
      const rows = await deps.slotMessages(w.slot, 1);
      const arr = Array.isArray(rows) ? rows : [];
      out[w.key] = { slot: w.slot, message: arr.length ? arr[arr.length - 1] : null };
    } catch (e) {
      out[w.key] = { slot: w.slot, error: errText(e) };
    }
  }));
  return out;
}

/**
 * AS-29: the land queue log, parsed (parseLandLog), when this surface has a reader (deps.landLog(path) -> { text,
 * mtimeMs }; deps.landLogPath overrides LAND_LOG_PATH). One note either way, never silently empty: 'lands read from
 * <path> (...)' or 'lands not read: <why>'. No reader at all (a surface that does not wire one): null, no note.
 */
export async function readLands(deps, notes) {
  if (typeof deps.landLog !== 'function') return null;
  const path = typeof deps.landLogPath === 'string' && deps.landLogPath ? deps.landLogPath : LAND_LOG_PATH;
  try {
    const r = await deps.landLog(path);
    if (!r || typeof r.text !== 'string') { notes.push(`lands not read: ${path} gave no text`); return null; }
    const parsed = parseLandLog(r.text, { mtimeMs: r.mtimeMs });
    const landed = parsed.events.filter((e) => e.outcome === 'landed').length;
    notes.push(`lands read from ${path} (${landed} landed, ${parsed.events.length - landed} failed tries)`);
    return parsed;
  } catch (e) {
    notes.push(`lands not read: ${e && e.code === 'ENOENT' ? `${path} does not exist` : errText(e)}`);
    return null;
  }
}

async function readRegister(deps, notes) {
  if (typeof deps.listRegister !== 'function') { notes.push('statuses not read: no register here'); return []; }
  try {
    const r = await deps.listRegister();
    return Array.isArray(r) ? r : [];
  } catch (e) {
    notes.push(`statuses not read: ${errText(e)}`);
    return [];
  }
}

/**
 * Gather every fact and build the rows. Read only. deps: { hostname(), now() (Date), local() -> { sessions: [{ name,
 * tmux, status }] } (sessionResolve gatherLocal), lastActive(list) -> Map(lower name -> ISO), listRegister() async,
 * planStream(id) async, stalls({ only }) -> gatherStalls result (only with detailed), slots() async (optional) and
 * slotMessages(name, limit) async (the last slot message of each session; see readSlotMessages), landLog(path) async
 * -> { text, mtimeMs } and landLogPath (optional; see readLands) }.
 */
export async function gatherProgress({ names = null, active = false, detailed = false } = {}, deps = {}) {
  const host = deps.hostname ? deps.hostname() : null;
  const now = deps.now ? deps.now().getTime() : Date.now();
  const notes = [];
  let L = { sessions: [] };
  try { L = (deps.local && deps.local()) || L; } catch (e) { notes.push(`sessions here not read: ${errText(e)}`); }
  const local = Array.isArray(L.sessions) ? L.sessions : [];
  let last = new Map();
  try { last = (deps.lastActive && deps.lastActive(local.map((s) => ({ name: s.name, sessionId: s.sessionId || null })))) || new Map(); } catch { last = new Map(); }
  const sessions = local.map((s) => ({ name: s.name, tmux: s.tmux, status: s.status || null, last_active_at: last.get(lc(s.name)) || null }));
  const register = await readRegister(deps, notes);
  const mine = register.filter((r) => r && (!host || r.host === host));
  const regOf = (s) => mine.find((r) => r.name === (s.tmux || `${PREFIX}${s.name}`)) || mine.find((r) => lc(bareOf(r.name)) === lc(s.name)) || null;
  const scope = Array.isArray(names) && names.length ? sessions.filter((s) => pickNames(names, sessions).picked.has(s.name)) : sessions;
  const plans = await readPlans([
    ...mine.map((r) => r.self_status && r.self_status.stream),
    ...scope.map((s) => { const r = regOf(s); return r && !(r.self_status && (r.self_status.stream || r.self_status.stage)) ? r.stream : null; }),
  ], deps.planStream);
  // AS-29 (owner 2026-11-28): every row in scope, a task or not: a slot message newer than the status is the headline.
  const wants = scope
    .map((s) => { const r = regOf(s); return { key: lc(s.name), slot: (r && typeof r.slot === 'string' && r.slot) || lc(s.name) }; });
  const slotMsgs = wants.length ? await readSlotMessages(wants, deps, notes) : null;
  let stalls = null;
  let stallsRead = null;
  if (detailed) {
    try {
      const st = deps.stalls ? deps.stalls({ only: null }) : null;
      if (st && !st.error) {
        stalls = {};
        for (const s of st.stalled || []) stalls[lc(s.name)] = s;
        stallsRead = true;
      } else {
        stallsRead = false;
        notes.push(`stalls not checked: ${(st && st.error) || 'no tmux reader here'}`);
      }
    } catch (e) {
      stallsRead = false;
      notes.push(`stalls not checked: ${errText(e)}`);
    }
  }
  const lands = await readLands(deps, notes);
  const built = buildProgressRows({ now, host, sessions, register, plans, stalls, slotMsgs, lands, names, active });
  return { host, ...built, notes, ...(detailed ? { stallsRead } : {}) };
}

/** `quox sessions progress-report [--active] [--all] [NAME...] [--detailed] [--json]`. Read only. Returns the exit code. */
export async function runProgressReport({ names = null, active = false, detailed = false, json = false, all = false, width = 80, color = false, compact = false } = {}, deps = {}) {
  const write = deps.write || ((s) => process.stdout.write(s));
  const res = await gatherProgress({ names, active, detailed }, deps);
  if (json) write(JSON.stringify(res, null, 2) + '\n');
  else write(progressLines(res, { detailed, all, width, color, compact }).join('\n') + '\n');
  const named = Array.isArray(names) && names.length;
  return named && !res.rows.length ? 1 : 0;
}

/**
 * The tmux session THIS process runs in, and its pane pids (the collector binds the write to them). Never a name the
 * caller types. -> { name, bare, pids } | { error }.
 */
export function ownSession({ env = process.env, spawnSync } = {}) {
  if (!env || !env.TMUX) return { error: 'quox sessions status set runs inside the tmux session it describes, and this is not inside one. Nothing was set.' };
  const args = ['display-message', '-p', ...(env.TMUX_PANE ? ['-t', env.TMUX_PANE] : []), '#S'];
  const r = spawnSync('tmux', args, { encoding: 'utf8' });
  if (!r || r.error || r.status !== 0) return { error: 'Could not ask tmux which session this is. Nothing was set.' };
  const name = String(r.stdout || '').trim();
  if (!TMUX_NAME_RE.test(name) || name.startsWith('-')) return { error: `This tmux session name (${JSON.stringify(inertText(name, 64))}) is not a session name the register keeps: letters, digits, dot, underscore or hyphen. Nothing was set.` };
  const lp = spawnSync('tmux', ['list-panes', '-s', '-t', `=${name}`, '-F', '#{pane_pid}'], { encoding: 'utf8' });
  const pids = lp && !lp.error && lp.status === 0
    ? String(lp.stdout || '').split('\n').map((x) => Number.parseInt(x, 10)).filter((n) => Number.isInteger(n) && n >= 0).slice(0, 64)
    : [];
  return { name, bare: bareOf(name), pids };
}

function statusLines(r) {
  return [
    `  stage: ${r.stage_source === 'stream' ? `${r.stage_text} (QuoxPlan stream ${r.stream})` : r.stage_text || '-'}`,
    `  task: ${r.task || '-'}`,
    `  blocker: ${r.blocker || 'none'}`,
    `  set: ${r.status_age_s != null ? `${formatAge(r.status_age_s)} ago${r.stale ? ' (stale: older than 2h)' : ''}` : '-'}`,
    ...(r.set_by ? [`  set by: ${r.set_by}`] : []),
  ];
}

/**
 * `quox sessions status set [--stage 'x of y'] [--stream ID] [--task '...'] [--blocker '...']`: this session's own
 * status (a write to its own register row). '' clears a field; --blocker none clears the blocker. With --stream the
 * stage is counted from QuoxPlan, so --stage is not sent. deps: { env, spawnSync, hostname, now, write, planStream,
 * postStatus(body) async, report() async (re-report this host once when the register has no row yet) }.
 */
/**
 * AS-33 (owner 2026-11-28: "messages are lost in it"): the name a status text reads as addressed to, or null. Status
 * text is never delivered, so a message written there is lost. Three shapes only, to stay quiet on plain status:
 * an arrow to an ALL-CAPS name ('X -> QUOXON', '→ VULCAN'), an @mention, or 'NAME: please|can you|...'.
 */
export function addressedTo(text) {
  const t = String(text || '');
  let m = t.match(/(?:->|→)\s*@?([A-Z][A-Z0-9-]{2,})(?![a-z])/);
  if (m) return m[1];
  m = t.match(/(?:^|\s)@([A-Za-z][\w-]{1,})/);
  if (m) return m[1].toUpperCase();
  m = t.match(/^\s*([A-Z][A-Z0-9-]{2,}):\s*(?:please|pls|can you|could you|would you|you|your|fyi|thanks)\b/i);
  if (m && m[1] === m[1].toUpperCase()) return m[1];
  return null;
}

export async function runStatusSet(opts = {}, deps = {}) {
  const write = deps.write || ((s) => process.stdout.write(s));
  const given = (k) => opts[k] !== undefined && opts[k] !== null;
  if (!['stage', 'stream', 'task', 'blocker'].some(given)) {
    write('Give at least one of --stage, --stream, --task or --blocker. Nothing was set.\n');
    return 2;
  }
  const body = {};
  for (const [k, max] of [['task', TEXT_MAX], ['blocker', TEXT_MAX], ['stage', STAGE_MAX]]) {
    if (!given(k)) continue;
    let v = inertText(opts[k], 10000);
    if (k === 'blocker' && isNoBlocker(v)) v = ''; // AS-29: 'none (stood down)', 'n/a', '-' are no blocker too
    if ([...v].length > max) { write(`--${k} is capped at ${max} characters (got ${[...v].length}). Nothing was set.\n`); return 2; }
    body[k] = v;
  }
  let stages = null;
  let notStage = false;
  let unknownStream = null;
  if (given('stream')) {
    const id = String(opts.stream).trim();
    if (id && !STREAM_ID_RE.test(id)) { write(`--stream takes a QuoxPlan stream id (letters, digits, dot, underscore, hyphen). Got ${JSON.stringify(inertText(id, 64))}. Nothing was set.\n`); return 2; }
    if (id) {
      const plans = await readPlans([id], deps.planStream);
      // AS-20 (2026-11-24): a stream QuoxPlan does not know (404) is left out and named in one line; the rest is still
      // set. With nothing else to set, nothing is. A QuoxPlan that cannot be read still fails closed.
      if (plans[id].error === 'HTTP 404') {
        unknownStream = id;
        if (!Object.keys(body).length) { write(`QuoxPlan has no stream ${id}. Nothing was set.\n`); return 1; }
      } else if (plans[id].error) { write(`Could not read QuoxPlan stream ${id} (${plans[id].error}), so its stages cannot be counted. Nothing was set.\n`); return 1; }
      else {
        stages = plans[id];
        if ('stage' in body) { delete body.stage; notStage = true; }
      }
    }
    if (!unknownStream) body.stream = id;
  }
  const own = ownSession({ env: deps.env || process.env, spawnSync: deps.spawnSync });
  if (own.error) { write(`${own.error}\n`); return 2; }
  const host = deps.hostname ? deps.hostname() : null;
  const payload = { host, name: own.name, pids: own.pids, ...body };
  let res;
  try {
    try {
      res = await deps.postStatus(payload);
    } catch (e) {
      if (!(e && e.status === 404 && typeof deps.report === 'function')) throw e;
      await deps.report(); // the register has no row for this session yet: report this host once, then set
      res = await deps.postStatus(payload);
    }
  } catch (e) {
    // AS-20 live defect: on a refusal print the server's OWN reason (inert, capped), never a guess about which check
    // failed; the general text stays as the fallback when the server gave none.
    const reason = e && e.body && typeof e.body === 'object' && typeof e.body.message === 'string' ? inertText(e.body.message, REASON_MAX) : '';
    if (e && (e.status === 403 || e.status === 404) && reason) write(`${reason.replace(/[.\s]+$/, '')}. Nothing was set.\n`);
    else if (e && e.status === 403) write(`The server refused the status write for ${own.bare} on ${host} (403, no reason given). Nothing was set.\n`);
    else if (e && e.status === 404) write(`${own.bare} on ${host} is not in the live-session register (quox sessions report adds it). Nothing was set.\n`);
    else write(`Could not set the status (${errText(e)}). Nothing was set.\n`);
    return 1;
  }
  const plans = stages && body.stream ? { [body.stream]: stages } : {};
  const now = deps.now ? deps.now().getTime() : Date.now();
  const r = statusFacts((res && res.status) || { ...body, updated_at: new Date(now).toISOString() }, { plans, now });
  write(`${glyph('sessions status set', `${own.bare} · ${host}`)}\n${statusLines(r).join('\n')}\n`);
  if (notStage) write(`--stage is not used: with --stream ${body.stream} the stage is counted from QuoxPlan.\n`);
  if (unknownStream) write(`QuoxPlan has no stream ${unknownStream}, so the stream was not set; the rest was.\n`);
  for (const k of ['task', 'blocker']) {
    const to = body[k] ? addressedTo(body[k]) : null;
    if (to) write(`--${k} reads like a message to ${to}. A status is never delivered to anyone: send it with quox slot say <slot> "...".\n`);
  }
  return 0;
}

/**
 * `quox sessions status show [NAME] [--json]`. Bare: this session's own status. NAME: that session's (any host in
 * the org; any case, or a unique start or part). Read only. Returns the exit code.
 */
export async function runStatusShow(name, { json = false } = {}, deps = {}) {
  const write = deps.write || ((s) => process.stdout.write(s));
  const host = deps.hostname ? deps.hostname() : null;
  const now = deps.now ? deps.now().getTime() : Date.now();
  const notes = [];
  const register = await readRegister(deps, notes);
  if (notes.length) { write(`Could not read the statuses (${notes[0].replace(/^statuses not read: /, '')}).\n`); return 1; }
  let rows;
  let label = name;
  if (!name) {
    const own = ownSession({ env: deps.env || process.env, spawnSync: deps.spawnSync });
    if (own.error) { write(`${own.error.replace(/quox sessions status set runs/, 'quox sessions status show (no name) runs').replace(/Nothing was set\./, 'Name one: quox sessions status show VULCAN')}\n`); return 2; }
    label = own.bare;
    rows = register.filter((r) => r && r.host === host && r.name === own.name);
  } else {
    const all = register.filter((r) => r && r.name);
    rows = all.filter((r) => lc(bareOf(r.name)) === lc(name) || lc(r.name) === lc(name));
    if (!rows.length) {
      const m = looseSessionMatch(name, all.map((r) => ({ name: bareOf(r.name) })));
      if (m.kind === 'session') rows = all.filter((r) => bareOf(r.name) === m.session);
      else if (m.kind === 'ambiguous') { write(`${name} matches more than one: ${m.options.join(', ')}. Name one.\n`); return 1; }
    }
    if (rows.length > 1) rows = rows.filter((r) => r.host === host).length ? rows.filter((r) => r.host === host) : rows;
    if (rows.length > 1) { write(`${name} runs on more than one host: ${rows.map((r) => `${bareOf(r.name)} on ${r.host}`).join(', ')}.\n`); return 1; }
  }
  const row = rows[0];
  if (!row) { write(`No status for ${label}: it is not in the live-session register here.\n`); return 1; }
  const plans = await readPlans([row.self_status && row.self_status.stream], deps.planStream);
  const f = { name: bareOf(row.name), host: row.host, ...statusFacts(row.self_status, { plans, now }) };
  if (json) { write(JSON.stringify(f, null, 2) + '\n'); return 0; }
  if (!f.has_status) { write(`${glyph('sessions status show', `${f.name} · ${f.host}`)}\n  No status set. In that session: quox sessions status set --task "..." [--stream ID]\n`); return 0; }
  write(`${glyph('sessions status show', `${f.name} · ${f.host}`)}\n${statusLines(f).join('\n')}\n`);
  return 0;
}
