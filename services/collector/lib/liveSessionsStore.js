'use strict';

/**
 * liveSessionsStore.js - DEVSUITE phase 19: server-side, org-scoped register
 * of live working sessions (migrations/aee/041-live-sessions.sql).
 *
 * Hosts POST their full session list; reportSessions upserts each row and
 * deletes that host's rows missing from the report. Everything runs
 * synchronously on the collector event loop, so every query carries org_id,
 * uses the (org_id, last_seen_at) index or the primary key, and is LIMITed.
 * Plain functions taking the db handle first (clock injectable via opts.now).
 */

const { isSafeSessionName } = require('./sessionsIndex.js');
const { deriveActorType } = require('../utils/actorType.js');

const MAX_PER_REPORT = 50;
const PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;
const PRUNE_BATCH = 500;
const DEFAULT_STALE_MS = 15 * 60 * 1000;
const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

const cap = (v, n) => (v == null ? null : String(v).slice(0, n));
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** QUOXIDENTITY AS-2: the Claude session UUID, kept only when UUID-shaped (lower-cased); anything else is null. */
const backendId = (v) => (typeof v === 'string' && SESSION_UUID_RE.test(v) ? v.toLowerCase() : null);
const flag = (v) => (v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0);

// QUOXIDENTITY AS-18 (owner 2026-11-18): the durable record `quox sessions restore` reads after a reboot
// (migrations/aee/079). Upserted on every report, NEVER deleted because a report left a session out (the empty report
// right after a boot would wipe it); aged out after RESTORE_KEEP_MS.
const RESTORE_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const RESTORE_LIMIT = 200;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/;
/** An absolute folder (no control characters), or null. */
const absCwd = (v) => (typeof v === 'string' && v.startsWith('/') && v.length <= 512 && !/[\x00-\x1f\x7f]/.test(v) ? v : null);
const modelOf = (v) => (typeof v === 'string' && MODEL_RE.test(v) ? v : null);
// AS-20 live defect: the resident mark is (re)written only by the principal that registered the row (or the first
// one), so a row registered before migration 082 gets it on the registrant's next report and nobody else can set it;
// the holder is the first person, never overwritten. SQLite evaluates these against the row as it was.
const DELEGATION_SET = `registered_resident_host=CASE WHEN live_sessions.registered_by IS NULL OR live_sessions.registered_by = excluded.registered_by
          THEN excluded.registered_resident_host ELSE live_sessions.registered_resident_host END,
        holder_user_id=COALESCE(live_sessions.holder_user_id, excluded.holder_user_id)`;
const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

function reportSessions(db, { orgId, host, sessions, principal = null, residentHost = null, holder = null, now = () => Date.now() } = {}) {
    if (!db) throw new Error('db required');
    if (!orgId) throw new Error('orgId required');
    if (!host) throw new Error('host required');
    const list = (Array.isArray(sessions) ? sessions : []).slice(0, MAX_PER_REPORT);
    const nowMs = now();
    const stamp = new Date(nowMs).toISOString();
    const h = db;
    const upsert = h.prepare(`INSERT INTO live_sessions
      (org_id, host, name, program, tmux, attached, slot, agent, splinter, stream, pid, started_at, last_seen_at, meta, backend_session_id, registered_by,
       registered_resident_host, holder_user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(org_id, host, name) DO UPDATE SET
        ${DELEGATION_SET},
        registered_by=COALESCE(live_sessions.registered_by, excluded.registered_by),
        program=excluded.program, tmux=excluded.tmux, attached=excluded.attached, slot=excluded.slot,
        agent=excluded.agent, splinter=excluded.splinter, stream=excluded.stream, pid=excluded.pid,
        started_at=excluded.started_at, last_seen_at=excluded.last_seen_at, meta=excluded.meta,
        backend_session_id=excluded.backend_session_id`);
    const existing = h.prepare('SELECT name FROM live_sessions WHERE org_id = ? AND host = ? LIMIT 1000');
    const del = h.prepare('DELETE FROM live_sessions WHERE org_id = ? AND host = ? AND name = ?');
    const prune = h.prepare(`DELETE FROM live_sessions WHERE rowid IN (
      SELECT rowid FROM live_sessions WHERE org_id = ? AND last_seen_at < ? LIMIT ${PRUNE_BATCH})`);
    const record = hasTable(h, 'session_restore_points');
    const point = record ? h.prepare(`INSERT INTO session_restore_points
      (org_id, host, name, conversation_id, agent, slot, cwd, model, program, last_active, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(org_id, host, name) DO UPDATE SET
        conversation_id=COALESCE(excluded.conversation_id, session_restore_points.conversation_id),
        agent=excluded.agent, slot=excluded.slot,
        cwd=COALESCE(excluded.cwd, session_restore_points.cwd),
        model=COALESCE(excluded.model, session_restore_points.model),
        program=excluded.program, last_active=COALESCE(excluded.last_active, session_restore_points.last_active),
        last_seen_at=excluded.last_seen_at`) : null;
    const prunePoints = record ? h.prepare(`DELETE FROM session_restore_points WHERE rowid IN (
      SELECT rowid FROM session_restore_points WHERE org_id = ? AND last_seen_at < ? LIMIT ${PRUNE_BATCH})`) : null;
    let upserted = 0;
    let ended = 0;
    let pruned = 0;
    h.transaction(() => {
      const keep = new Set();
      for (const s of list) {
        const name = cap(s && s.name, 128);
        if (!name) continue;
        keep.add(name);
        const pid = Number.isInteger(s.pid) ? s.pid : null;
        let meta = null;
        if (s.meta && typeof s.meta === 'object') {
          const j = JSON.stringify(s.meta);
          meta = j.length <= 2048 ? j : null;
        }
        upsert.run(orgId, host, name, cap(s.program, 64), flag(s.tmux), flag(s.attached),
          cap(s.slot, 64), cap(s.agent, 128), cap(s.splinter, 128), cap(s.stream, 64),
          pid, cap(s.started_at, 40), stamp, meta, backendId(s.backend_session_id), principalOk(principal),
          residentMark(principal, residentHost), holderOk(holder));
        upserted += 1;
        const conv = backendId(s.backend_session_id);
        if (point && (conv || (s.meta && s.meta.agent_program === true))) {
          const la = s.meta && typeof s.meta.last_active === 'string' ? cap(s.meta.last_active, 40) : null;
          point.run(orgId, host, name, conv, cap(s.agent, 128), cap(s.slot, 64), absCwd(s.cwd), modelOf(s.model), cap(s.program, 64), la, stamp);
        }
      }
      for (const r of existing.all(orgId, host)) {
        if (!keep.has(r.name)) ended += del.run(orgId, host, r.name).changes;
      }
      pruned = prune.run(orgId, new Date(nowMs - PRUNE_AFTER_MS).toISOString()).changes;
      if (prunePoints) prunePoints.run(orgId, new Date(nowMs - RESTORE_KEEP_MS).toISOString());
    })();
    return { upserted, ended, pruned };
  }

function listSessions(db, { orgId, staleAfterMs = DEFAULT_STALE_MS, limit = DEFAULT_LIMIT, now = () => Date.now() } = {}) {
    if (!orgId) throw new Error('orgId required');
    const lim = Math.max(1, Math.min(MAX_LIMIT, Number(limit) || DEFAULT_LIMIT));
    const cutoff = now() - staleAfterMs;
    const rows = db.prepare(
      'SELECT * FROM live_sessions WHERE org_id = ? ORDER BY last_seen_at DESC LIMIT ?',
    ).all(orgId, lim);
    return rows.map((r) => {
      let meta = null;
      try { meta = r.meta ? JSON.parse(r.meta) : null; } catch { meta = null; }
      return {
        ...r, tmux: !!r.tmux, attached: !!r.attached, meta,
        // AS-20: the session's own status (migration 079), parsed; null when none was set or it does not parse.
        self_status: parseStatus(r.self_status),
        live: Date.parse(r.last_seen_at) >= cutoff,
      };
    });
  }

/**
 * AS-18: this host's restore points in this org, newest seen first. -> [{ host, name, conversation_id, agent, slot, cwd,
 * model, program, last_active, last_seen_at }]. Empty when the table is not there yet.
 */
function listRestorePoints(db, { orgId, host, limit = RESTORE_LIMIT } = {}) {
  if (!orgId) throw new Error('orgId required');
  if (!host) throw new Error('host required');
  if (!hasTable(db, 'session_restore_points')) return [];
  const lim = Math.max(1, Math.min(RESTORE_LIMIT, Number(limit) || RESTORE_LIMIT));
  return db.prepare(`SELECT host, name, conversation_id, agent, slot, cwd, model, program, last_active, last_seen_at
    FROM session_restore_points WHERE org_id = ? AND host = ? ORDER BY last_seen_at DESC LIMIT ?`).all(orgId, host, lim);
}

/**
 * Strict body validation for POST /api/v1/live-sessions/report. Returns
 * { ok:true, host, sessions } or { ok:false, error }.
 */
function validateReportBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'body must be an object' };
  if (typeof body.host !== 'string' || !body.host.trim() || body.host.length > 128) {
    return { ok: false, error: 'host must be a non-empty string up to 128 chars' };
  }
  if (!Array.isArray(body.sessions)) return { ok: false, error: 'sessions must be an array' };
  if (body.sessions.length > MAX_PER_REPORT) return { ok: false, error: `sessions capped at ${MAX_PER_REPORT} per report` };
  const strFields = { name: 128, program: 64, slot: 64, agent: 128, splinter: 128, stream: 64, started_at: 40 };
  const sessions = [];
  let dropped = 0;
  for (const s of body.sessions) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return { ok: false, error: 'each session must be an object' };
    if (typeof s.name !== 'string' || !s.name.trim()) return { ok: false, error: 'each session needs a name' };
    // VULCAN HOLD (AS-7 paste injection): dropped, not refused. The report lists every
    // tmux session on the host, and one hand-named session (a space, a quote) must not
    // blank the whole host; its name just never reaches an index row or an attach hint.
    if (!isSafeSessionName(s.name)) { dropped += 1; continue; }
    const out = { tmux: flag(s.tmux) === 1, attached: flag(s.attached) === 1 };
    for (const [k, max] of Object.entries(strFields)) {
      if (s[k] == null) continue;
      if (typeof s[k] !== 'string' || s[k].length > max) return { ok: false, error: `${k} must be a string up to ${max} chars` };
      out[k] = s[k];
    }
    if (s.pid != null) {
      if (!Number.isInteger(s.pid) || s.pid < 0) return { ok: false, error: 'pid must be a non-negative integer' };
      out.pid = s.pid;
    }
    if (s.meta != null) {
      if (typeof s.meta !== 'object' || Array.isArray(s.meta)) return { ok: false, error: 'meta must be an object' };
      out.meta = s.meta;
    }
    // AS-18: an absolute folder and a plain model name, or nothing (dropped, never a rejected report).
    if (absCwd(s.cwd)) out.cwd = s.cwd;
    if (modelOf(s.model)) out.model = s.model;
    // AS-2: UUID shape or nothing: a bad id is dropped, never a rejected report.
    out.backend_session_id = backendId(s.backend_session_id);
    sessions.push(out);
  }
  return { ok: true, host: body.host.trim(), sessions, dropped };
}

// ============================================================================
// QUOXIDENTITY AS-20 (owner 2026-11-19): one small self-reported status per live session
// (`quox sessions status set`), on its own register row (migration 079).
// ============================================================================
const STATUS_TEXT_MAX = 200;
const PRINCIPAL_RE = /^(?:user|agent):[A-Za-z0-9._@:-]{1,128}$/;
const principalOk = (p) => (typeof p === 'string' && PRINCIPAL_RE.test(p) ? p : null);
const holderOk = (u) => (typeof u === 'string' && /^[A-Za-z0-9._@:-]{1,128}$/.test(u) ? u : null);
/** The resident mark rides with the principal that carries it: no principal, no mark. */
const residentMark = (principal, residentHost) => (principalOk(principal) && typeof residentHost === 'string' && residentHost ? cap(residentHost, 128) : null);

/**
 * VULCAN CHANGE (AS-20): the principal that registers a row, from the AUTHENTICATED credential (req.user), never the
 * body: an attached agent is agent:<id>, a person user:<id>; a bare service key has none (null).
 */
function registeringPrincipal(user) {
  if (!user || typeof user !== 'object') return null;
  if (user.agent_id) return principalOk(`agent:${user.agent_id}`);
  const id = user.id || user.sub;
  return id ? principalOk(`user:${id}`) : null;
}

/**
 * AS-20 live defect: the resident_host of a RESIDENT login (auth resident-identity mint: agent_id equal to its own user
 * id, resident_host claim), from the credential only; null for anything else (an attach token, a person, a service).
 */
function residentHostOf(user) {
  if (!user || typeof user !== 'object') return null;
  const id = user.id || user.sub;
  if (!id || !user.agent_id || user.agent_id !== id || user.attach_lease_id) return null;
  return typeof user.resident_host === 'string' && user.resident_host ? cap(user.resident_host, 128) : null;
}

/**
 * AS-20 live defect: the PERSON behind a request, by user id, only for a direct human login (deriveActorType 'human':
 * no agent, resident, attach lease, agent-operated session, qmcp token or service key). null otherwise.
 */
function holderOf(req) {
  if (!req || typeof req !== 'object' || deriveActorType(req) !== 'human') return null;
  const u = req.user;
  if (!u || u.resident_host) return null;
  return holderOk(u.id || u.sub);
}

/** Every principal the credential speaks for: its attached agent and its user. [] for none. */
function principalsOf(user) {
  if (!user || typeof user !== 'object') return [];
  const out = [];
  if (user.agent_id) out.push(`agent:${user.agent_id}`);
  const id = user.id || user.sub;
  if (id) out.push(`user:${id}`);
  return out.map(principalOk).filter(Boolean);
}

/** Who set a status, for the board ('set by <name>'): from the credential only, inert, short. */
function setByLabel(user) {
  if (!user || typeof user !== 'object') return null;
  const v = user.agent_id || user.name || user.display_name || user.email || (user.id ? `user:${user.id}` : null);
  return v ? inertText(v, 64) || null : null;
}

/**
 * The FIRST check of a status write: the row exists and was registered by a principal this credential speaks for.
 * -> { ok:true } | { ok:false, code:'not_found'|'not_own' }. A row with no recorded principal refuses every write.
 */
function authorizeStatusWrite(db, { orgId, host, name, principals = [] } = {}) {
  if (!orgId) throw new Error('orgId required');
  const row = db.prepare('SELECT registered_by FROM live_sessions WHERE org_id = ? AND host = ? AND name = ? LIMIT 1').get(orgId, host, name);
  if (!row) return { ok: false, code: 'not_found' };
  if (!row.registered_by || !Array.isArray(principals) || !principals.includes(row.registered_by)) return { ok: false, code: 'not_own' };
  return { ok: true };
}
/**
 * AS-20 live defect (VULCAN-approved): the SECOND check, run only when authorizeStatusWrite answered not_own. A row the
 * host's resident login registered may also be written by
 *  (a) the attached agent: the credential is an attach token (attach_lease_id) whose agent_id equals the row's agent,
 *      and the caller has verified on the auth service that the lease is active (attachLeaseActive === true);
 *  (b) the holder person: a direct human login (person, from holderOf(req)) equal to the row's holder_user_id.
 *  (c) the attached SESSION, whoever registered the row (AS-25, 2026-11-27): the credential is an attach token, its
 *      lease is active on the auth service (attachLeaseActive === true) AND that lease, read from the auth service
 *      (leaseSession = { session_label, holder_user_id }, never the body), names this row (name === label, or
 *      'quox-' + label). The label is chosen at attach, so it alone proves nothing; the row must also bind to the
 *      lease: the row's holder person equals the lease's holder person, or (a row with no holder) the row records the
 *      credential's agent. A row recording another agent refuses either way. So another person in the org, whatever
 *      label they attach with, never writes a row held by someone else, and another org never sees the row at all.
 * Same org is the row's own scope (looked up under the caller's org). The pane pid check in setSessionStatus still
 * runs after this. -> { ok:true, via } | { ok:false, code:'not_found'|'not_own', reason? }.
 */
function authorizeDelegatedStatusWrite(db, { orgId, host, name, user = null, person = null, attachLeaseActive = false, leaseSession = null } = {}) {
  if (!orgId) throw new Error('orgId required');
  const row = db.prepare(`SELECT registered_by, registered_resident_host, holder_user_id, agent FROM live_sessions
    WHERE org_id = ? AND host = ? AND name = ? LIMIT 1`).get(orgId, host, name);
  if (!row) return { ok: false, code: 'not_found' };
  if (typeof person === 'string' && person && row.holder_user_id && person === row.holder_user_id) return { ok: true, via: 'holder' };
  const byResident = !!row.registered_resident_host && typeof row.registered_by === 'string' && row.registered_by.startsWith('agent:');
  const agentId = user && typeof user === 'object' && user.attach_lease_id && typeof user.agent_id === 'string' ? user.agent_id.toLowerCase() : null;
  if (byResident && agentId && typeof row.agent === 'string' && row.agent.toLowerCase() === agentId) {
    if (attachLeaseActive !== true) return { ok: false, code: 'not_own', reason: 'lease_inactive' };
    return { ok: true, via: 'attached_agent' };
  }
  if (agentId && attachLeaseActive === true && leaseSession && typeof leaseSession === 'object'
    && leaseSessionNames(leaseSession.session_label, name)) {
    const rowAgentIsMine = typeof row.agent === 'string' && row.agent.toLowerCase() === agentId;
    const agentOk = row.agent == null || rowAgentIsMine;
    const leaseHolder = typeof leaseSession.holder_user_id === 'string' && leaseSession.holder_user_id ? leaseSession.holder_user_id : null;
    const bound = row.holder_user_id ? (leaseHolder !== null && leaseHolder === row.holder_user_id) : rowAgentIsMine;
    if (agentOk && bound) return { ok: true, via: 'attached_session' };
  }
  return { ok: false, code: 'not_own' };
}
/** AS-25: does an attach lease's session label (from the auth service) name this register row? Exact, no prefix match. */
function leaseSessionNames(label, name) {
  if (typeof label !== 'string' || !label || typeof name !== 'string' || !name) return false;
  return name === label || name === `quox-${label}`;
}
const STATUS_STAGE_MAX = 40;
const STATUS_RAW_MAX = 2000;
const STATUS_FIELDS = ['stage', 'stream', 'task', 'blocker'];
const STREAM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_PIDS = 64;

/**
 * Make member-written text inert for every surface that prints it (terminal, chat, dashboard): line breaks and tabs
 * become a space; every other control character (ESC included, so no terminal sequence survives), the bidi controls
 * and the zero-width characters are dropped; runs of space collapse; capped at max code points.
 */
function inertText(v, max = STATUS_TEXT_MAX) {
  if (v == null) return '';
  const s = String(v)
    .replace(/[\t\n\r\v\f\u0085\u2028\u2029]/g, ' ')
    // C0 and C1 controls, DEL; bidi embeddings, overrides and isolates; LRM/RLM/ALM; zero-width and BOM.
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  const a = [...s];
  return a.length > max ? a.slice(0, max).join('') : s;
}

function parseStatus(raw) {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch {
    return null;
  }
}

/**
 * Strict body validation for POST /api/v1/live-sessions/status. -> { ok:true, host, name, pids, fields } | { ok:false, error }.
 * fields holds only the fields the body carries; '' is kept (it clears that field). Over-long text is refused, not cut.
 */
function validateStatusBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'body must be an object' };
  if (typeof body.host !== 'string' || !body.host.trim() || body.host.length > 128) {
    return { ok: false, error: 'host must be a non-empty string up to 128 chars' };
  }
  if (!isSafeSessionName(body.name)) return { ok: false, error: 'name must be a session name: letters, digits, dot, underscore or hyphen' };
  if (!Array.isArray(body.pids) || body.pids.length > MAX_PIDS || !body.pids.every((p) => Number.isInteger(p) && p >= 0)) {
    return { ok: false, error: `pids must be an array of up to ${MAX_PIDS} non-negative integers (the pane pids of the calling session)` };
  }
  const fields = {};
  for (const k of STATUS_FIELDS) {
    if (body[k] === undefined || body[k] === null) continue;
    if (typeof body[k] !== 'string' || body[k].length > STATUS_RAW_MAX) return { ok: false, error: `${k} must be a string` };
    if (k === 'stream') {
      const v = body[k].trim();
      if (v && !STREAM_ID_RE.test(v)) return { ok: false, error: 'stream must be a QuoxPlan stream id (letters, digits, dot, underscore, hyphen; up to 64)' };
      fields[k] = v;
      continue;
    }
    const max = k === 'stage' ? STATUS_STAGE_MAX : STATUS_TEXT_MAX;
    const v = inertText(body[k], STATUS_RAW_MAX);
    if ([...v].length > max) return { ok: false, error: `${k} is capped at ${max} characters` };
    fields[k] = v;
  }
  if (!Object.keys(fields).length) return { ok: false, error: 'give at least one of stage, stream, task, blocker' };
  return { ok: true, host: body.host.trim(), name: body.name, pids: body.pids, fields };
}

/**
 * Set the status on the caller's OWN row: the (org, host, name) row must exist and, when the row records a pane pid,
 * that pid must be one of the caller's pane pids. Given fields replace, '' clears, absent ones stay. A stream drops
 * the free-text stage (the stage is computed from QuoxPlan phases at read time, never taken from the caller).
 * -> { ok:true, status } | { ok:false, code:'not_found'|'not_own' }.
 */
function setSessionStatus(db, { orgId, host, name, pids = [], fields = {}, now = () => Date.now() } = {}) {
  if (!db) throw new Error('db required');
  if (!orgId) throw new Error('orgId required');
  if (!host || !name) throw new Error('host and name required');
  const row = db.prepare('SELECT pid, self_status FROM live_sessions WHERE org_id = ? AND host = ? AND name = ? LIMIT 1').get(orgId, host, name);
  if (!row) return { ok: false, code: 'not_found' };
  if (Number.isInteger(row.pid) && !(Array.isArray(pids) && pids.includes(row.pid))) return { ok: false, code: 'not_own' };
  const next = { ...(parseStatus(row.self_status) || {}) };
  delete next.updated_at;
  for (const k of STATUS_FIELDS) {
    if (!(k in fields)) continue;
    const v = fields[k];
    if (v === '' || v == null) delete next[k];
    else next[k] = k === 'stream' ? String(v) : inertText(v, k === 'stage' ? STATUS_STAGE_MAX : STATUS_TEXT_MAX);
  }
  if (next.stream) delete next.stage;
  // set_by comes only from the server (setByLabel of the credential); validateStatusBody never passes it through.
  if (typeof fields.set_by === 'string' && fields.set_by) next.set_by = inertText(fields.set_by, 64);
  else delete next.set_by;
  next.updated_at = new Date(now()).toISOString();
  db.prepare('UPDATE live_sessions SET self_status = ? WHERE org_id = ? AND host = ? AND name = ?').run(JSON.stringify(next), orgId, host, name);
  return { ok: true, status: next };
}

module.exports = {
  reportSessions, listSessions, listRestorePoints, validateReportBody, MAX_PER_REPORT, PRUNE_AFTER_MS, RESTORE_KEEP_MS,
  setSessionStatus, validateStatusBody, inertText, parseStatus, STATUS_TEXT_MAX, STATUS_STAGE_MAX,
  registeringPrincipal, principalsOf, setByLabel, authorizeStatusWrite,
  residentHostOf, holderOf, authorizeDelegatedStatusWrite, DELEGATION_SET, residentMark, holderOk,
};
