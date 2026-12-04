'use strict';
/**
 * AWAY MODE slice 1 (owner card 01K7JFEGU7THVMC24W0JK06NN9 = a; plan ~/quoxon-work/plans/away-mode-plan-2026-11-17.md).
 *
 * A PERSON (never an agent, resident, attach lease or service key) records an away window with the lanes they sign
 * for the night: `quox away on --until 08:00 --lanes l1,l5`. Org scoped, durable (aee.db away_windows, migration 076),
 * witnessed (quox.away.on / quox.away.off). A window past its end is simply inactive: nothing schedules that.
 *
 * Slice 1 RECORDS and SHOWS lanes only. Nothing here, and nothing that reads this store, allows anything because a
 * lane is signed: enforcement is a later slice behind VULCAN's design. NEVER_LIST is printed by `away status` so it
 * is visible what always waits for the person.
 *
 * The morning digest (`quox away digest`) groups what queued for the person from existing sources only: open inbox
 * cards (quox ask decisions, approvals, PIN/loosening asks), pending run requests, and sessions that went quiet.
 * A source that cannot be read is named in `blind`, never shown as an empty list.
 */

const crypto = require('node:crypto');
const { deriveActorType } = require('../utils/actorType.js');

const LANES = Object.freeze({
  l1: 'LAND: non-auth branches with a VULCAN pass, an independent second review, green targeted offload tests and a revert command posted first; one at a time',
  l2: 'ADDITIVE TEST CHANGES: diffs that only add or tighten a check, VULCAN as named second reviewer (needs the guard change VULCAN designs)',
  l3: 'SCRATCH HELD-PROOF CARDS: a non-author approver for cards a named proof case raises, scratch org and probe fixtures only',
  l4: 'READ-ONLY FLEET: allowlisted read commands on registered hosts, receipted',
  l5: 'KEEP-ALIVE: offload leases and logins renewed or flagged before they lapse',
});

const NEVER_LIST = Object.freeze([
  'services/auth, step-up, PIN, attestation or loosening-guard code',
  'any real loosening (a removed or widened assertion, an exemption or known-miss list)',
  'any write or approval in a real org',
  'deletes (orgs, seats, data) and GDPR erase',
  'prod hosts, host keys, Bastion pins, firewall, DHCP, nginx, backups',
  'credentials, OAuth clients, app-url',
  'public publishes and merges, tweets and posts',
  'voice numbers, calls and voice policy',
  'embedding spend',
  'marking a stream COMPLETE',
  "widening any agent's write set, attach rights or egress",
]);

const NOTE_MAX = 200;
const MAX_WINDOW_MS = 48 * 3600 * 1000;
const DIGEST_DEFAULT_MS = 12 * 3600 * 1000;
const DIGEST_MAX_MS = 7 * 24 * 3600 * 1000;
const QUIET_MS = 30 * 60 * 1000;

const { hiddenCharsRe } = require('./hiddenChars.js');

/** Server text going to a terminal or a prompt: control, C1 and bidi characters out, one line, capped. */
function inert(s, max = 160) {
  const t = String(s == null ? '' : s)
    .replace(hiddenCharsRe(), ' ') // FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: the one shared class (lib/hiddenChars.js)
    .replace(/\s+/g, ' ').trim();
  const chars = [...t];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : t;
}

/** A person, by the credential class (fail closed): agents, residents, attach leases and service keys are not. */
function isPersonCaller(req) {
  const u = req && req.user;
  return Boolean(u && u.id && !u.resident_host && deriveActorType(req) === 'human');
}

function whoFor(user) {
  if (user && user.dashboardRole === 'owner') return 'owner';
  const e = String((user && user.email) || '');
  return inert(e.includes('@') ? e.split('@')[0] : (e || (user && user.id) || 'someone'), 40) || 'someone';
}

function parseLanes(v) {
  if (v == null || v === '') return { ok: true, lanes: [] };
  const list = Array.isArray(v) ? v : String(v).split(',');
  const lanes = [];
  for (const raw of list) {
    const l = String(raw).trim().toLowerCase();
    if (!l) continue;
    if (!Object.prototype.hasOwnProperty.call(LANES, l)) return { ok: false, error: `unknown lane "${inert(l, 20)}": lanes are ${Object.keys(LANES).join(', ')}` };
    if (!lanes.includes(l)) lanes.push(l);
  }
  return { ok: true, lanes: lanes.sort() };
}

function createAwayModeStore({ getDb, now = () => Date.now() } = {}) {
  if (typeof getDb !== 'function') throw new Error('createAwayModeStore: getDb required');
  const db = () => { const h = getDb(); if (!h) throw new Error('awayMode: db not available'); return h; };

  function shape(row, t = now()) {
    if (!row) return null;
    let lanes = [];
    try { lanes = JSON.parse(row.lanes || '[]'); } catch { lanes = []; }
    const until = Date.parse(row.until_at);
    const active = !row.ended_at && Number.isFinite(until) && until > t;
    return {
      id: row.id, who: row.who, user_id: row.user_id, started_at: row.started_at, until: row.until_at,
      lanes: lanes.map((l) => ({ id: l, what: LANES[l] || l })), note: row.note || null,
      ended_at: row.ended_at || null, ended_by: row.ended_by || null, active,
      ends_in_ms: active ? until - t : 0,
    };
  }

  function latestRow(orgId) {
    return db().prepare('SELECT * FROM away_windows WHERE org_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(orgId);
  }

  /** The org's newest window (active or not), or null. */
  function current({ orgId }) {
    if (!orgId) throw new Error('orgId required');
    return shape(latestRow(orgId));
  }

  /** A person starts a window. A window already active is ended first (replaced). */
  function start({ orgId, req, until, lanes, note }) {
    if (!orgId) return { ok: false, status: 400, error: 'org could not be resolved' };
    if (!isPersonCaller(req)) return { ok: false, status: 403, error: 'only a person can set away mode: an agent, resident, attach lease or service key cannot sign lanes', error_code: 'human_required' };
    const t = now();
    const u = Date.parse(typeof until === 'string' ? until : '');
    if (!Number.isFinite(u)) return { ok: false, status: 400, error: 'until must be an ISO time' };
    if (u <= t) return { ok: false, status: 400, error: 'until is in the past' };
    if (u - t > MAX_WINDOW_MS) return { ok: false, status: 400, error: 'an away window is at most 48 hours' };
    const pl = parseLanes(lanes);
    if (!pl.ok) return { ok: false, status: 400, error: pl.error };
    const user = req.user;
    const nowIso = new Date(t).toISOString();
    const id = `away_${crypto.randomBytes(8).toString('hex')}`;
    const prior = shape(latestRow(orgId), t);
    db().transaction(() => {
      if (prior && prior.active) db().prepare('UPDATE away_windows SET ended_at = ?, ended_by = ? WHERE id = ?').run(nowIso, String(user.id), prior.id);
      db().prepare('INSERT INTO away_windows (id, org_id, user_id, who, started_at, until_at, lanes, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, orgId, String(user.id), whoFor(user), nowIso, new Date(u).toISOString(), JSON.stringify(pl.lanes), note ? inert(note, NOTE_MAX) : null);
    })();
    return { ok: true, window: shape(latestRow(orgId), t), replaced: prior && prior.active ? prior.id : null };
  }

  /** A person ends the active window. Nothing active: ok, ended:false. */
  function end({ orgId, req }) {
    if (!orgId) return { ok: false, status: 400, error: 'org could not be resolved' };
    if (!isPersonCaller(req)) return { ok: false, status: 403, error: 'only a person can end away mode: an agent, resident, attach lease or service key cannot', error_code: 'human_required' };
    const t = now();
    const w = shape(latestRow(orgId), t);
    if (!w || !w.active) return { ok: true, ended: false, window: w };
    db().prepare('UPDATE away_windows SET ended_at = ?, ended_by = ? WHERE id = ?').run(new Date(t).toISOString(), String(req.user.id), w.id);
    return { ok: true, ended: true, window: shape(latestRow(orgId), t) };
  }

  return { current, start, end, now };
}

// ---------------------------------------------------------------------------------------------------------------
// Digest
// ---------------------------------------------------------------------------------------------------------------

const GROUPS = ['decide', 'approve', 'run', 'fyi'];
const toMs = (v) => { const t = typeof v === 'number' ? v : Date.parse(v == null ? '' : String(v)); return Number.isFinite(t) ? t : null; };
const iso = (v) => { const t = toMs(v); return t == null ? null : new Date(t).toISOString(); };
const LOOSEN_RE = /\b(?:loosen\w*|test\s+edits?|approve\s+test)\b/i;

function payloadOf(it) {
  const p = it && (it.payload || it.payload_json);
  if (p && typeof p === 'object') return p;
  try { return JSON.parse(p || '{}') || {}; } catch { return {}; }
}

/**
 * An open inbox card -> its group: a quox ask decision that is not high risk is "decide"; approvals, high-risk asks
 * and loosening asks are "approve" (a PIN); anything else open (incidents, info, tasks) is "fyi".
 */
function inboxGroup(it) {
  const p = payloadOf(it);
  const kind = String(it.kind || '').toLowerCase();
  const pin = p.high_risk === true || p.loosening === true || LOOSEN_RE.test(String(it.title || ''));
  if (pin) return 'approve';
  if (kind === 'question') return 'decide';
  if (kind === 'approval' || kind === 'override_required') return 'approve';
  return 'fyi';
}

/** Pure: sources in, grouped one-line items out (newest first in each group). */
function groupDigest({ inboxItems = [], runRequests = [], sessions = [], sinceMs, now = Date.now(), quietMs = QUIET_MS } = {}) {
  const groups = { decide: [], approve: [], run: [], fyi: [] };
  for (const it of inboxItems || []) {
    if (!it || !it.id) continue;
    const st = String(it.status || 'open').toLowerCase();
    if (st !== 'open' && st !== 'waiting' && st !== 'in_progress') continue;
    const g = inboxGroup(it);
    const p = payloadOf(it);
    const tag = g === 'approve' ? (p.loosening === true || LOOSEN_RE.test(String(it.title || '')) ? 'loosening, PIN' : 'PIN') : String(it.kind || 'card');
    groups[g].push({ group: g, title: inert(it.title || it.id), detail: inert(tag, 40), source: 'inbox', ref: inert(it.id, 60), ts: iso(it.created_at) });
  }
  for (const r of runRequests || []) {
    if (!r || r.status !== 'pending') continue;
    const exp = toMs(r.expires_at);
    if (exp != null && exp <= now) continue;
    groups.run.push({ group: 'run', title: inert(`${r.requester_label || r.requester_identity || 'a session'} asks you to run: ${r.cmd}`), detail: inert(r.why || '', 120), source: 'run_requests', ref: inert(r.id, 60), ts: iso(r.created_at), slot: inert(r.slot_name, 64) });
  }
  for (const s of sessions || []) {
    if (!s || !s.name) continue;
    const seen = toMs(s.last_seen_at);
    const meta = (s.meta && typeof s.meta === 'object') ? s.meta : {};
    const active = toMs(meta.last_active);
    let why = null; let at = null;
    if (s.live === false && seen != null && seen >= sinceMs) { why = 'its host stopped reporting it'; at = seen; }
    else if (s.live !== false && meta.agent_program && active != null && now - active > quietMs) {
      why = `no screen change for ${Math.round((now - active) / 60000)}m`; at = active;
    }
    if (!why) continue;
    groups.fyi.push({ group: 'fyi', title: inert(`Session ${s.name}${s.host ? ` on ${s.host}` : ''} went quiet: ${why}`), source: 'sessions', ref: inert(s.name, 128), ts: iso(at) });
  }
  for (const g of GROUPS) groups[g].sort((a, b) => (toMs(b.ts) || 0) - (toMs(a.ts) || 0));
  return groups;
}

/**
 * Gather and group, AS the person (VULCAN CHANGES on d621da7f0). deps: { fetchInbox: async (orgId, userId) =>
 * items[] | { items, scope }, db (aee) }. The org is the caller's, resolved by the route or the turn.
 * Scope: orgWide true/false when the caller knows it (the route: a person whose own role is owner/admin); left
 * undefined, auth decides it (the internal items list answers scope 'org' only for an owner/admin person), and an
 * unreadable inbox falls back to the person's own (fail closed). Person scope: run requests the person asked for
 * (requester_user_id or requester_identity), and no sessions (a live session row names no person to match).
 */
async function buildAwayModeDigest({ orgId, userId, orgWide, sinceMs, now = Date.now(), window = null, fetchInbox, db }) {
  if (!userId) throw new Error('the away digest is read as a person: no user on this call');
  const blind = [];
  let inboxItems = [];
  let runRequests = [];
  let sessions = [];
  let authScope = null;
  try {
    const got = await fetchInbox(orgId, userId);
    if (Array.isArray(got)) inboxItems = got;
    else { inboxItems = Array.isArray(got && got.items) ? got.items : []; authScope = got && got.scope ? String(got.scope) : null; }
  } catch (e) { blind.push({ source: 'inbox', reason: inert((e && e.message) || 'failed', 80) }); }
  const wide = typeof orgWide === 'boolean' ? orgWide : authScope === 'org';
  try {
    if (!db) throw new Error('evidence store unavailable');
    const cols = 'id, slot_name, requester_identity, requester_label, cmd, why, status, created_at, expires_at';
    runRequests = wide
      ? db.prepare(`SELECT ${cols} FROM dev_slot_run_requests WHERE org_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 200`).all(orgId)
      : db.prepare(`SELECT ${cols} FROM dev_slot_run_requests WHERE org_id = ? AND status = 'pending' AND (requester_user_id = ? OR requester_identity = ?) ORDER BY created_at DESC LIMIT 200`).all(orgId, String(userId), String(userId));
  } catch (e) { blind.push({ source: 'run_requests', reason: inert((e && e.message) || 'failed', 80) }); }
  if (wide) {
    try {
      if (!db) throw new Error('evidence store unavailable');
      sessions = require('./liveSessionsStore.js').listSessions(db, { orgId, now: () => now });
    } catch (e) { blind.push({ source: 'sessions', reason: inert((e && e.message) || 'failed', 80) }); }
  }
  const groups = groupDigest({ inboxItems, runRequests, sessions, sinceMs, now });
  const counts = Object.fromEntries(GROUPS.map((g) => [g, groups[g].length]));
  return {
    since: new Date(sinceMs).toISOString(), until: new Date(now).toISOString(), window, scope: wide ? 'org' : 'mine', groups, counts, blind,
    ...(wide ? {} : { note: 'Your own items only: org-wide run requests and quiet sessions are shown to owners and admins.' }),
  };
}

/** The digest window: ?since wins; else the current/last away window's start; else 12 h ago. Capped at 7 days. */
function digestSince({ since, window, now }) {
  if (since) {
    const p = Date.parse(since);
    if (!/^\d{4}-\d\d-\d\d/.test(String(since)) || !Number.isFinite(p)) return { ok: false, error: 'since must be an ISO time' };
    if (p > now) return { ok: false, error: 'since is in the future' };
    return { ok: true, sinceMs: Math.max(p, now - DIGEST_MAX_MS) };
  }
  const ws = window && toMs(window.started_at);
  return { ok: true, sinceMs: Math.max(ws != null ? ws : now - DIGEST_DEFAULT_MS, now - DIGEST_MAX_MS) };
}

let defaultStore = null;
const setDefaultStore = (s) => { defaultStore = s; };
const getDefaultStore = () => defaultStore;
let defaultDb = () => null;
const setDefaultDb = (fn) => { defaultDb = typeof fn === 'function' ? fn : () => null; };
const getDefaultDb = () => defaultDb();

/**
 * The chat tool's inbox reader: the auth service's internal list for the turn's org, read AS the turn's person
 * (user_id, as inbox_pending does since FND_01M7KFEZE015GK3K19FJMVDJHT). Auth decides the scope from that person's own
 * membership role and returns it ({ items, scope: 'org'|'mine' }). Never scope=service: that is the org-wide system
 * read. The HTTP route reads with the caller's own bearer instead (server.js). Open items only.
 */
function serviceKeyInboxReader({ baseUrl = process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101', serviceKey = process.env.INTERNAL_SERVICE_KEY || '', fetchImpl = fetch } = {}) {
  return async (orgId, userId) => {
    if (!userId) throw new Error('the inbox is read as a person: no user on this call');
    const q = new URLSearchParams({ user_id: String(userId), status: 'open', limit: '200' });
    const r = await fetchImpl(`${baseUrl}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/items?${q.toString()}`, {
      headers: { ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}) }, signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    return { items: Array.isArray(d && d.items) ? d.items : [], scope: d && d.scope ? String(d.scope) : 'mine' };
  };
}
let defaultInboxReader = null;
const setDefaultInboxReader = (fn) => { defaultInboxReader = fn; };
const getDefaultInboxReader = () => defaultInboxReader || serviceKeyInboxReader();

module.exports = {
  LANES, NEVER_LIST, GROUPS, MAX_WINDOW_MS, inert, isPersonCaller, parseLanes, createAwayModeStore,
  inboxGroup, groupDigest, buildAwayModeDigest, digestSince, setDefaultStore, getDefaultStore,
  setDefaultDb, getDefaultDb, serviceKeyInboxReader, setDefaultInboxReader, getDefaultInboxReader,
};
