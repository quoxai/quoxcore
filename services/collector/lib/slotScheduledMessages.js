'use strict';

/**
 * slotScheduledMessages.js: QUOXIDENTITY AS-21 (owner 2026-11-19, "there is no governed way to schedule a message";
 * WEB-TERMINAL tried a box timer for a reminder and its safety check refused it).
 *
 * `quox slot say <slot> --at <time> "msg"` files ONE durable, org-scoped row (migrations/aee/081). A collector tick
 * every 30 s delivers each due row ONCE through the SAME say handler a normal `slot say` uses (server.js passes
 * `deliver`), so the delivered line gets the same cache row, witness envelope (quox.slot.say), relay and bridges.
 *
 *   - The author comes from the CREDENTIAL at filing time (deriveCallerIdentity + an allowlisted, non-secret principal
 *     snapshot), never the body. Delivery replays that principal into the say handler.
 *   - Text is validated like a say (required, label rules) and is bounded and inert (sanitizeRunWhy: line breaks kept,
 *     control, bidi and zero-width characters removed). Plain says only: no run, attach or room post.
 *   - send_at is an explicit-zone ISO time, in the future, at most 30 days ahead; stored as UTC.
 *   - Loop triad: "nothing due" is not a failure; each failure is counted, backs off per message (capped) and the row
 *     retires as failed after MAX_ATTEMPTS; a sent row is never resent (atomic claim: status pending -> sent with
 *     changes === 1, reverted to pending on a failed attempt). A message whose author is no longer an active member of
 *     the org is never sent (retired at once); a membership lookup that errors is a counted failure (fail closed).
 * Witnessed: quox.slot.say.scheduled (filed), .cancelled, .failed (retired). The delivery itself is the say envelope.
 */

const crypto = require('crypto');
const { deriveCallerIdentity, validateSlotLabel, sanitizeRunWhy } = require('./devSlotMessagesStore.js');

const MAX_ATTEMPTS = 5;
// VULCAN: one author cannot queue an unbounded backlog.
const MAX_PENDING_PER_AUTHOR = 50;
const MAX_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;
const SCHEDULED_TEXT_MAX = 4000;
const DEFAULT_INTERVAL_MS = 30 * 1000;
const BACKOFF_BASE_MS = 30 * 1000;
const BACKOFF_CAP_MS = 30 * 60 * 1000;
const DUE_BATCH = 50;
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const LAST_ERROR_MAX = 300;
// An explicit-zone ISO time: a bare local time would mean whatever the collector's zone is.
const ISO_ZONED_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
// The credential fields a replayed say needs to resolve the same identity and caller shape. Never a token, never a role.
const PRINCIPAL_FIELDS = ['id', 'email', 'org_id', 'orgId', 'agent_id', 'actor_type', 'resident_host', 'attach_lease_id', 'holder_user_id', 'agent_ops', 'splinter'];

function backoffMs(attempts) {
  const n = Math.max(1, Number(attempts) || 1);
  return Math.min(BACKOFF_BASE_MS * 2 ** (n - 1), BACKOFF_CAP_MS);
}

/**
 * VULCAN: a delivered line says it was scheduled, so a reader knows the author was not live when it landed.
 * '(scheduled 09:00Z by alice@example.com, filed 22:10Z) '. The author is the server-derived identity.
 */
function scheduledMarker(row) {
  const hm = (t) => (/^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.exec(String(t || '')) || [null, '??:??'])[1];
  return `(scheduled ${hm(row.send_at)}Z by ${row.author_identity}, filed ${hm(row.created_at)}Z) `;
}

function newId() { return `slotsched_${crypto.randomBytes(12).toString('hex')}`; }

function principalFromReq(req) {
  const u = (req && req.user) || {};
  const out = {};
  for (const k of PRINCIPAL_FIELDS) if (u[k] !== undefined && u[k] !== null) out[k] = u[k];
  return out;
}

/** The person whose membership gates delivery: an attached agent's holder, else the credential's user. */
function memberUserIdOf(req) {
  const u = (req && req.user) || {};
  return u.holder_user_id || u.id || null;
}

/** -> { ok: true, value: { text, fromLabel, sendAt, fromSlot, holderSession } } | { ok: false, status, error } */
function validateScheduleBody(body, nowMs) {
  const b = body || {};
  if (b.run !== undefined && b.run !== null && b.run !== '') return { ok: false, status: 400, error: 'a scheduled message cannot carry a run request' };
  if (b.attach_request !== undefined) return { ok: false, status: 400, error: 'a scheduled message cannot carry an attach request' };
  if (b.room_session !== undefined && b.room_session !== null && b.room_session !== '') return { ok: false, status: 400, error: 'a scheduled message cannot be a room post' };
  if (typeof b.send_at !== 'string' || !ISO_ZONED_RE.test(b.send_at)) return { ok: false, status: 400, error: 'send_at must be an ISO time with a zone (e.g. 2026-11-19T09:00:00Z)' };
  const at = Date.parse(b.send_at);
  if (!Number.isFinite(at)) return { ok: false, status: 400, error: 'send_at is not a valid time' };
  if (at <= nowMs) return { ok: false, status: 400, error: 'send_at is in the past' };
  if (at - nowMs > MAX_AHEAD_MS) return { ok: false, status: 400, error: 'send_at is more than 30 days ahead' };
  if (b.text === undefined || b.text === null || typeof b.text !== 'string') return { ok: false, status: 400, error: 'text is required' };
  if (b.text.length > SCHEDULED_TEXT_MAX) return { ok: false, status: 400, error: `text too long (max ${SCHEDULED_TEXT_MAX} characters)` };
  const text = sanitizeRunWhy(b.text);
  if (!text.trim()) return { ok: false, status: 400, error: 'text is required' };
  const label = validateSlotLabel(b.from);
  if (!label.ok) return { ok: false, status: 400, error: label.error };
  const str = (v) => (typeof v === 'string' && v.trim() && v.length <= 64 ? v : null);
  return { ok: true, value: { text, fromLabel: label.value, sendAt: new Date(at).toISOString(), fromSlot: str(b.from_slot), holderSession: str(b.holder_session) } };
}

function rowToRecord(row) {
  if (!row) return null;
  return {
    id: row.id, org_id: row.org_id, slot: row.slot_name, slot_name: row.slot_name, text: row.text, from: row.from_label || null,
    from_slot: row.from_slot || null, holder_session: row.holder_session || null,
    author_identity: row.author_identity, author_user_id: row.author_user_id,
    send_at: row.send_at, status: row.status, attempts: row.attempts, next_attempt_at: row.next_attempt_at || null,
    last_error: row.last_error || null, created_at: row.created_at, sent_at: row.sent_at || null,
    delivered_message_id: row.delivered_message_id || null, cancelled_at: row.cancelled_at || null, cancelled_by: row.cancelled_by || null,
  };
}
/** What a list shows: no principal snapshot. */
function publicRecord(rec) {
  if (!rec) return null;
  const { slot_name: _s, ...rest } = rec; // eslint-disable-line no-unused-vars
  return rest;
}

function createScheduledStore({ getDb, now = () => new Date().toISOString() } = {}) {
  if (typeof getDb !== 'function') throw new Error('createScheduledStore: getDb function is required');
  function db() { const h = getDb(); if (!h) throw new Error('slotScheduledMessages: db not available'); return h; }

  function create({ orgId, slotName, text, fromLabel = null, fromSlot = null, holderSession = null, authorIdentity, authorUserId, principal, sendAt }) {
    if (!orgId || !slotName || !text || !authorIdentity || !authorUserId || !sendAt) throw new Error('create: orgId, slotName, text, authorIdentity, authorUserId and sendAt are required');
    const id = newId();
    db().prepare(`INSERT INTO dev_slot_scheduled_messages (id, org_id, slot_name, text, from_label, from_slot, holder_session, author_identity, author_user_id, author_principal, send_at, status, attempts, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`)
      .run(id, orgId, slotName, text, fromLabel, fromSlot, holderSession, authorIdentity, authorUserId, JSON.stringify(principal || {}), sendAt, now());
    return get({ orgId, id });
  }
  function get({ orgId, id }) {
    if (!orgId || !id) return null;
    return rowToRecord(db().prepare('SELECT * FROM dev_slot_scheduled_messages WHERE id = ? AND org_id = ?').get(id, orgId));
  }
  function listPending({ orgId, authorIdentity = null, limit = 200 }) {
    if (!orgId) throw new Error('listPending: orgId is required');
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const rows = authorIdentity
      ? db().prepare("SELECT * FROM dev_slot_scheduled_messages WHERE org_id = ? AND author_identity = ? AND status = 'pending' ORDER BY send_at, created_at LIMIT ?").all(orgId, authorIdentity, cap)
      : db().prepare("SELECT * FROM dev_slot_scheduled_messages WHERE org_id = ? AND status = 'pending' ORDER BY send_at, created_at LIMIT ?").all(orgId, cap);
    return rows.map(rowToRecord);
  }
  /**
   * QUOXIDENTITY AS-20: finished rows (sent, refused, cancelled, failed) from the last window, newest first. The time is
   * when it finished where recorded (sent_at, cancelled_at), else its send time (a refusal or retirement happens at or
   * after send_at; there is no separate column).
   */
  function listRecent({ orgId, authorIdentity = null, sinceIso, limit = 200 }) {
    if (!orgId || !sinceIso) throw new Error('listRecent: orgId and sinceIso are required');
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const where = "org_id = ? AND status IN ('sent', 'refused', 'cancelled', 'failed') AND COALESCE(sent_at, cancelled_at, send_at) >= ?";
    const rows = authorIdentity
      ? db().prepare(`SELECT * FROM dev_slot_scheduled_messages WHERE ${where} AND author_identity = ? ORDER BY COALESCE(sent_at, cancelled_at, send_at) DESC LIMIT ?`).all(orgId, sinceIso, authorIdentity, cap)
      : db().prepare(`SELECT * FROM dev_slot_scheduled_messages WHERE ${where} ORDER BY COALESCE(sent_at, cancelled_at, send_at) DESC LIMIT ?`).all(orgId, sinceIso, cap);
    return rows.map(rowToRecord);
  }
  /** CAS on status: a row the tick already claimed (or another cancel) cannot be cancelled. */
  function cancel({ orgId, id, by }) {
    const info = db().prepare("UPDATE dev_slot_scheduled_messages SET status = 'cancelled', cancelled_at = ?, cancelled_by = ? WHERE id = ? AND org_id = ? AND status = 'pending'")
      .run(now(), by || null, id, orgId);
    if (info.changes === 1) return { ok: true, record: get({ orgId, id }) };
    const cur = get({ orgId, id });
    return cur ? { ok: false, code: 'not_pending', record: cur } : { ok: false, code: 'not_found' };
  }
  /** Due rows across every org (the tick's read), with the principal snapshot. */
  function listDue({ nowIso, limit = DUE_BATCH }) {
    const rows = db().prepare(`SELECT * FROM dev_slot_scheduled_messages WHERE status = 'pending' AND send_at <= ?
      AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY send_at, created_at LIMIT ?`).all(nowIso, nowIso, limit);
    return rows.map((r) => {
      let principal = {};
      try { principal = JSON.parse(r.author_principal) || {}; } catch { principal = {}; }
      return { ...rowToRecord(r), principal };
    });
  }
  /** The atomic claim: exactly one claimer gets true. The row reads as sent from here on. */
  function claim({ id }) {
    const t = now();
    const info = db().prepare("UPDATE dev_slot_scheduled_messages SET status = 'sent', sent_at = ?, attempts = attempts + 1 WHERE id = ? AND status = 'pending'").run(t, id);
    return info.changes === 1;
  }
  function markDelivered({ id, messageId }) {
    db().prepare("UPDATE dev_slot_scheduled_messages SET delivered_message_id = ?, last_error = NULL, next_attempt_at = NULL WHERE id = ? AND status = 'sent'").run(messageId || null, id);
  }
  /**
   * A claimed attempt failed: back to pending with a backoff, or retired as failed (attempts used up, or `retire`).
   * Counts an attempt only when the row was not claimed (a pre-claim failure such as the membership lookup).
   */
  function recordFailure({ id, error, retire = false, claimed = false, nowMs }) {
    const msg = String(error || 'unknown error').slice(0, LAST_ERROR_MAX);
    const fromStatus = claimed ? 'sent' : 'pending';
    const row = db().prepare(`SELECT attempts FROM dev_slot_scheduled_messages WHERE id = ? AND status = ?`).get(id, fromStatus);
    if (!row) return null;
    const attempts = claimed ? row.attempts : row.attempts + 1;
    const retired = retire || attempts >= MAX_ATTEMPTS;
    const next = retired ? null : new Date(nowMs + backoffMs(attempts)).toISOString();
    db().prepare(`UPDATE dev_slot_scheduled_messages SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ?, sent_at = NULL
      WHERE id = ? AND status = ?`).run(retired ? 'failed' : 'pending', attempts, msg, next, id, fromStatus);
    return { attempts, retired };
  }

  function countPending({ orgId, authorIdentity }) {
    return db().prepare("SELECT COUNT(*) AS n FROM dev_slot_scheduled_messages WHERE org_id = ? AND author_identity = ? AND status = 'pending'").get(orgId, authorIdentity).n;
  }
  /** VULCAN: a definite no at send time. CAS on pending; the row is never sent and never retried. */
  function refuse({ id, reason }) {
    const info = db().prepare("UPDATE dev_slot_scheduled_messages SET status = 'refused', last_error = ?, next_attempt_at = NULL WHERE id = ? AND status = 'pending'")
      .run(String(reason || 'refused').slice(0, LAST_ERROR_MAX), id);
    return info.changes === 1;
  }

  return { create, get, listPending, listRecent, cancel, listDue, claim, markDelivered, recordFailure, countPending, refuse };
}

/**
 * Route handlers. create: POST /api/v1/slots/:name/schedule; list: GET /api/v1/slots/scheduled[?all=1];
 * cancel: POST /api/v1/slots/scheduled/:id/cancel.
 */
function createScheduledHandlers({ store, getSlot, resolveOrgId, isAdmin, audit = () => {}, now = () => Date.now() }) {
  function caller(req, res) {
    if (!req || req.service === true || !req.user) { res.status(403).json({ error: 'scheduling needs a signed-in person or agent, not the service key' }); return null; }
    const orgId = resolveOrgId(req);
    if (!orgId) { res.status(400).json({ error: 'org could not be resolved' }); return null; }
    const identity = deriveCallerIdentity(req);
    const memberUserId = memberUserIdOf(req);
    if (!memberUserId || identity === 'unknown') { res.status(403).json({ error: 'scheduling needs a credential that names a person' }); return null; }
    return { orgId, identity, memberUserId };
  }

  async function create(req, res) {
    const c = caller(req, res); if (!c) return undefined;
    const v = validateScheduleBody(req.body, now());
    if (!v.ok) return res.status(v.status).json({ error: v.error });
    const name = req.params && req.params.name;
    const slot = getSlot({ orgId: c.orgId, name });
    if (!slot) return res.status(404).json({ error: 'unknown slot' });
    if (store.countPending({ orgId: c.orgId, authorIdentity: c.identity }) >= MAX_PENDING_PER_AUTHOR) {
      return res.status(429).json({ error: `you already have ${MAX_PENDING_PER_AUTHOR} pending scheduled messages, the most one author may queue; cancel one (quox slot scheduled cancel <id>) or wait for one to send` });
    }
    const rec = store.create({
      orgId: c.orgId, slotName: slot.name, text: v.value.text, fromLabel: v.value.fromLabel, fromSlot: v.value.fromSlot, holderSession: v.value.holderSession,
      authorIdentity: c.identity, authorUserId: c.memberUserId, principal: principalFromReq(req), sendAt: v.value.sendAt,
    });
    audit({ type: 'event', from: `session.${c.identity}`, to: 'audit.system', intent: 'quox.slot.say.scheduled', corr: rec.id,
      payload: { org_id: c.orgId, name: slot.name, scheduled_id: rec.id, author_identity: c.identity, send_at: rec.send_at, text_length: rec.text.length } });
    return res.status(201).json({ ok: true, scheduled: publicRecord(rec) });
  }

  async function list(req, res) {
    const c = caller(req, res); if (!c) return undefined;
    const all = req.query && (req.query.all === '1' || req.query.all === 'true');
    if (all && !isAdmin(req)) return res.status(403).json({ error: 'only an org admin can list the whole org\'s scheduled messages' });
    // QUOXIDENTITY AS-20: ?state=recent lists the last 24 h of finished rows (state and reason); default pending.
    const state = (req.query && req.query.state) || 'pending';
    if (state !== 'pending' && state !== 'recent') return res.status(400).json({ error: 'state must be pending or recent' });
    const authorIdentity = all ? null : c.identity;
    const rows = state === 'recent'
      ? store.listRecent({ orgId: c.orgId, authorIdentity, sinceIso: new Date(now() - RECENT_WINDOW_MS).toISOString() })
      : store.listPending({ orgId: c.orgId, authorIdentity });
    return res.json({ scheduled: rows.map(publicRecord), scope: all ? 'org' : 'mine', state });
  }

  async function cancel(req, res) {
    const c = caller(req, res); if (!c) return undefined;
    const id = req.params && req.params.id;
    const cur = store.get({ orgId: c.orgId, id });
    if (!cur) return res.status(404).json({ error: 'no such scheduled message' });
    if (cur.author_identity !== c.identity && !isAdmin(req)) return res.status(403).json({ error: 'only the author or an org admin can cancel it' });
    const r = store.cancel({ orgId: c.orgId, id, by: c.identity });
    if (!r.ok) return res.status(r.code === 'not_found' ? 404 : 409).json({ error: r.code === 'not_found' ? 'no such scheduled message' : `it is already ${r.record.status}`, scheduled: r.record ? publicRecord(r.record) : undefined });
    audit({ type: 'event', from: `session.${c.identity}`, to: 'audit.system', intent: 'quox.slot.say.scheduled.cancelled', corr: id,
      payload: { org_id: c.orgId, name: cur.slot, scheduled_id: id, cancelled_by: c.identity, author_identity: cur.author_identity } });
    return res.json({ ok: true, scheduled: publicRecord(r.record) });
  }

  return { create, list, cancel };
}

/**
 * QUOXIDENTITY AS-20 (VULCAN): an author's standing, branched on the actor type AUTH returns (never the stored
 * principal). A person keeps the person rule (`active`). An agent or resident login is never `active` (person-only),
 * so it needs its membership AND its user active instead. Any other actor type never stands. An auth without the
 * actor type reads as a person (the stricter rule for an agent). -> { ok: true, actor } | { ok: false, code }
 */
function authorStanding(m) {
  if (!m) return { ok: false, code: 'removed' };
  if (m.actorType === 'agent') return m.membershipActive === true && m.userActive === true ? { ok: true, actor: 'agent' } : { ok: false, code: 'suspended' };
  if (m.actorType === 'other') return { ok: false, code: 'not_person_or_agent' };
  return m.active === true ? { ok: true, actor: 'human' } : { ok: false, code: 'suspended' };
}
function authorInGoodStanding(m) { return authorStanding(m).ok; }

/**
 * VULCAN: authorization re-checked when the message is SENT. -> { ok: true } | { ok: false, reason, code } (a definite
 * no: refused, never retried). THROWS when it cannot tell (an outage): the tick counts that as a failure with backoff.
 *   - memberRole(orgId, userId) -> { role, active, membershipActive, userActive, actorType } | null: see authorStanding.
 *   - agentEnabled(orgId, principal) -> boolean: asked for an agent author (auth says agent) and for any principal
 *     carrying an agent_id (an attached agent whose holder is the person); an agent author with no agent_id is refused.
 *   - allowanceGate: the slot route's own requireAgentSlotAllowance middleware, run with the author replayed;
 *     next() passes, 401/403 refuse, anything else (503) cannot tell.
 */
function createScheduledAuthorizer({ allowanceGate, memberRole, agentEnabled }) {
  if (typeof allowanceGate !== 'function' || typeof memberRole !== 'function' || typeof agentEnabled !== 'function') throw new Error('createScheduledAuthorizer: allowanceGate, memberRole and agentEnabled are required');
  async function runGate(row) {
    const req = { user: { ...(row.principal || {}), org_id: row.org_id, orgId: row.org_id }, params: { name: row.slot }, query: {}, body: {}, headers: {} };
    return new Promise((resolve, reject) => {
      const out = { status: 200 };
      const res = {
        status(c) { out.status = c; return res; }, set() { return res; },
        json(b) { resolve({ passed: false, status: out.status, error: b && (b.error || b.message) }); return res; },
      };
      Promise.resolve(allowanceGate(req, res, () => resolve({ passed: true }))).catch(reject);
    });
  }
  return async function authorize(row) {
    const m = await memberRole(row.org_id, row.author_user_id);
    const st = authorStanding(m);
    if (!st.ok) {
      if (st.code === 'removed') return { ok: false, code: 'removed', reason: `author ${row.author_identity} is no longer a member of the org; not sent` };
      if (st.code === 'suspended') return { ok: false, code: 'suspended', reason: `author ${row.author_identity} is suspended (not active) in the org; not sent` };
      return { ok: false, code: st.code, reason: `author ${row.author_identity} is neither a person nor an agent in the org; not sent` };
    }
    const p = row.principal || {};
    if (st.actor === 'agent' && !p.agent_id) return { ok: false, code: 'agent_unidentified', reason: `author ${row.author_identity} is an agent login with no agent id to check; not sent` };
    if (p.agent_id && !(await agentEnabled(row.org_id, p))) return { ok: false, code: 'agent_disabled', reason: `agent ${p.agent_id} is no longer enabled in the org; not sent` };
    const g = await runGate(row);
    if (g.passed) return { ok: true };
    if (g.status === 401 || g.status === 403) return { ok: false, code: 'allowance', reason: `the slot allowance for ${row.slot} no longer holds (${g.error || g.status}); not sent` };
    throw new Error(`slot allowance check could not answer (${g.status}${g.error ? `: ${g.error}` : ''})`);
  };
}

// QUOXIDENTITY AS-20 (VULCAN): the refusal notice is fixed words per kind, never the message text or a free reason.
const REFUSED_NOTICE_WORDS = {
  removed: 'you are no longer a member of the org',
  suspended: 'your membership or account in the org is not active',
  not_person_or_agent: 'the author is neither a person nor an agent in the org',
  agent_unidentified: 'the author is an agent login with no agent id to check',
  agent_disabled: 'the agent is no longer enabled in the org',
  allowance: 'the slot allowance no longer holds',
};
function refusedNoticeText(row, code) {
  const hm = (/^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.exec(String(row.send_at || '')) || [null, '??:??'])[1];
  const words = Object.prototype.hasOwnProperty.call(REFUSED_NOTICE_WORDS, code) ? REFUSED_NOTICE_WORDS[code] : 'it was refused at send time';
  return `Your scheduled message for ${hm}Z to ${row.slot} was not sent: ${words}.`;
}
/**
 * The notice is posted only to the author's OWN from_slot (in the row's org, held now by the author's identity or
 * the session the message was filed from), as the scheduler. append({ orgId, slot, text, from, authorIdentity }).
 */
function createRefusedNotifier({ getSlot, append }) {
  if (typeof getSlot !== 'function' || typeof append !== 'function') throw new Error('createRefusedNotifier: getSlot and append are required');
  return async function notifyRefused(row, text) {
    if (!row || !row.from_slot) return false;
    const slot = getSlot({ orgId: row.org_id, name: row.from_slot });
    if (!slot) return false;
    const own = (slot.holder_identity && slot.holder_identity === row.author_identity)
      || (row.holder_session && slot.holder_session && slot.holder_session === row.holder_session);
    if (!own) return false;
    await append({ orgId: row.org_id, slot, text, from: 'slot-scheduler', authorIdentity: 'system.slot-scheduler' });
    return true;
  };
}

/**
 * The delivery tick. deps.deliver(row) -> { ok: true, messageId } | { ok: false, error } (or throws); it is the normal
 * say handler replayed with row.principal. deps.isMember(orgId, userId) -> boolean (throws when it cannot tell).
 */
function createScheduledDeliveryScheduler({
  store, deliver, isMember, authorize = async () => ({ ok: true }), notifyRefused = null, audit = () => {},
  now = () => Date.now(), log = console.log, logError = console.error,
  intervalMs = DEFAULT_INTERVAL_MS, setIntervalFn = setInterval, clearIntervalFn = clearInterval,
} = {}) {
  if (!store || typeof deliver !== 'function' || typeof isMember !== 'function') throw new Error('createScheduledDeliveryScheduler: store, deliver and isMember are required');
  let timer = null;
  let running = false;

  function retiredAudit(row, error) {
    try {
      audit({ type: 'event', from: 'system.slot-scheduler', to: 'audit.system', intent: 'quox.slot.say.scheduled.failed', corr: row.id,
        payload: { org_id: row.org_id, name: row.slot, scheduled_id: row.id, author_identity: row.author_identity, error: String(error).slice(0, LAST_ERROR_MAX) } });
    } catch (e) { logError(`[SlotScheduled] audit of retired ${row.id} failed: ${e.message}`); }
  }

  async function processOne(row, stats) {
    const nowMs = now();
    // VULCAN: authorization holds at SEND time. A definite no is refused (never sent, never retried); an outage that
    // cannot answer falls to the counted-failure path below.
    let verdict;
    try {
      verdict = await authorize(row);
    } catch (err) {
      stats.failures += 1;
      const f = store.recordFailure({ id: row.id, error: `authorization check failed: ${err.message}`, nowMs });
      if (f && f.retired) { stats.retired += 1; retiredAudit(row, err.message); logError(`[SlotScheduled] RETIRED ${row.id} after ${f.attempts} attempts: ${err.message}`); }
      else logError(`[SlotScheduled] ${row.id} authorization check failed (attempt ${f ? f.attempts : '?'}): ${err.message}`);
      return;
    }
    if (!verdict || !verdict.ok) {
      const reason = (verdict && verdict.reason) || 'refused at send time';
      if (store.refuse({ id: row.id, reason })) {
        stats.refused += 1;
        try {
          audit({ type: 'event', from: 'system.slot-scheduler', to: 'audit.system', intent: 'quox.slot.say.scheduled.refused', corr: row.id,
            payload: { org_id: row.org_id, name: row.slot, scheduled_id: row.id, author_identity: row.author_identity, reason: String(reason).slice(0, LAST_ERROR_MAX) } });
        } catch (e) { logError(`[SlotScheduled] audit of refused ${row.id} failed: ${e.message}`); }
        logError(`[SlotScheduled] REFUSED ${row.id}: ${reason}`);
        // QUOXIDENTITY AS-20: tell the author once, on their own from_slot. Never retried, never the message text.
        if (row.from_slot && typeof notifyRefused === 'function') {
          try { await notifyRefused(row, refusedNoticeText(row, verdict && verdict.code)); } catch (e) { logError(`[SlotScheduled] refusal notice for ${row.id} failed (not retried): ${e.message}`); }
        }
      }
      return;
    }
    let member;
    try {
      member = await isMember(row.org_id, row.author_user_id);
    } catch (err) {
      stats.failures += 1;
      const f = store.recordFailure({ id: row.id, error: `membership check failed: ${err.message}`, nowMs });
      if (f && f.retired) { stats.retired += 1; retiredAudit(row, err.message); logError(`[SlotScheduled] RETIRED ${row.id} after ${f.attempts} attempts: ${err.message}`); }
      else logError(`[SlotScheduled] ${row.id} membership check failed (attempt ${f ? f.attempts : '?'}): ${err.message}`);
      return;
    }
    if (!member) {
      const why = `author ${row.author_identity} is no longer a member of the org; not sent`;
      const f = store.recordFailure({ id: row.id, error: why, retire: true, nowMs });
      if (f) { stats.retired += 1; retiredAudit(row, why); logError(`[SlotScheduled] RETIRED ${row.id}: ${why}`); }
      return;
    }
    if (!store.claim({ id: row.id })) { stats.lostClaim += 1; return; } // cancelled or claimed meanwhile: never sent twice
    let result;
    try {
      result = await deliver({ ...row, deliver_text: scheduledMarker(row) + row.text });
    } catch (err) {
      result = { ok: false, error: err.message };
    }
    if (result && result.ok) {
      store.markDelivered({ id: row.id, messageId: result.messageId || null });
      stats.sent += 1;
      return;
    }
    stats.failures += 1;
    const error = (result && result.error) || 'delivery failed';
    const f = store.recordFailure({ id: row.id, error, claimed: true, nowMs });
    if (f && f.retired) { stats.retired += 1; retiredAudit(row, error); logError(`[SlotScheduled] RETIRED ${row.id} after ${f.attempts} attempts: ${error}`); }
    else logError(`[SlotScheduled] ${row.id} delivery failed (attempt ${f ? f.attempts : '?'} of ${MAX_ATTEMPTS}): ${error}`);
  }

  async function tick() {
    if (running) return { skippedOverlap: true };
    running = true;
    const stats = { due: 0, sent: 0, failures: 0, retired: 0, refused: 0, lostClaim: 0, listFailed: false };
    try {
      let due;
      try {
        due = store.listDue({ nowIso: new Date(now()).toISOString() });
      } catch (err) {
        // A read failure is a failed tick, never "nothing due".
        stats.listFailed = true;
        logError(`[SlotScheduled] tick FAILED to read due messages: ${err.message}`);
        return stats;
      }
      stats.due = due.length;
      for (const row of due) {
        try { await processOne(row, stats); } catch (err) { stats.failures += 1; logError(`[SlotScheduled] ${row.id} crashed: ${err.message}`); }
      }
      if (stats.due) log(`[SlotScheduled] tick: ${stats.due} due, ${stats.sent} sent, ${stats.refused} refused, ${stats.failures} failed, ${stats.retired} retired`);
      return stats;
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    // First tick at +interval, never at boot.
    timer = setIntervalFn(() => { tick().catch((e) => logError(`[SlotScheduled] tick crashed: ${e.message}`)); }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  function stop() { if (timer) { clearIntervalFn(timer); timer = null; } }

  return { tick, start, stop, intervalMs };
}

module.exports = {
  createScheduledStore, createScheduledHandlers, createScheduledDeliveryScheduler, createScheduledAuthorizer, validateScheduleBody, principalFromReq, memberUserIdOf,
  authorStanding, authorInGoodStanding, refusedNoticeText, createRefusedNotifier,
  scheduledMarker, backoffMs, MAX_ATTEMPTS, MAX_PENDING_PER_AUTHOR, MAX_AHEAD_MS, SCHEDULED_TEXT_MAX, DEFAULT_INTERVAL_MS,
};
