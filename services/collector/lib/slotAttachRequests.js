'use strict';

/**
 * slotAttachRequests.js: QUOXIDENTITY AS-13 (owner order + VULCAN design). A PERSON asks an already running governed
 * session to attach as an agent WITHOUT typing into it (never tmux send-keys): `quox sessions attach <NAME> --as <agent>`
 * posts a say with `attach_request: { agent }` to the slot the session holds. This module is the one authority for it:
 *   - filing (the say route): a plain person login only (requesterPerson AND a direct human login: never an agent,
 *     resident, attach lease, agent-operated session, qmcp token or the service key), a valid agent id, never with
 *     `run`, only to a slot someone holds; the text is written here, never taken from the client;
 *   - using (the auth service's lease mint, internal + service key): verify, then consume once. The request must be an
 *     attach request in the caller's org (another org, or not an attach request, is 404), at most 10 minutes old,
 *     unused, naming exactly that agent, and sent to a slot the caller's identity holds. The auth service then checks
 *     that the request's AUTHOR may attach as the agent before it consumes and mints.
 * The filing is witnessed on the existing quox.slot.say envelope (attach_request: true, agent); consumption is
 * witnessed as quox.slot.attach_request.consumed.
 */

const { requesterPerson, isDirectHumanLogin } = require('./slotRunRequests.js');
const { ATTACH_AGENT_RE } = require('./devSlotMessagesStore.js');

const ATTACH_REQUEST_TTL_MS = 10 * 60 * 1000;
const MESSAGE_ID_RE = /^slotmsg_[0-9a-f]{24}$/;
const IDENTITY_RE = /^[^\s\u0000-\u001f]{1,320}$/;

/** A plain person: the person behind the login is the login itself, nothing lent to anything else. -> user id | null. */
function plainPerson(req) {
  const person = requesterPerson(req);
  if (!person || !isDirectHumanLogin(req)) return null;
  const u = req.user || {};
  if (u.attach_lease_id || u.agent_ops) return null;
  return person;
}

/**
 * The say body's attach_request, checked before anything is written.
 * -> { ok: true, value: null } (none) | { ok: true, value: { agent, requesterUserId } } | { ok: false, status, error, message }.
 */
function checkAttachRequestBody(req, body) {
  const b = body || {};
  if (!Object.prototype.hasOwnProperty.call(b, 'attach_request') || b.attach_request === undefined) return { ok: true, value: null };
  const person = plainPerson(req);
  if (!person) return { ok: false, status: 403, error: 'attach_request_needs_person', message: 'only a person, signed in as themselves, can ask a session to attach as an agent; nothing was sent' };
  const a = b.attach_request;
  const agent = a && typeof a === 'object' && !Array.isArray(a) ? a.agent : undefined;
  if (typeof agent !== 'string' || !ATTACH_AGENT_RE.test(agent)) return { ok: false, status: 400, error: 'invalid_attach_agent', message: 'attach_request.agent must be an agent id: letters, digits, - and _ (up to 64)' };
  // VULCAN: takeover is typed and the PERSON's call: only exactly true asks the session to take the agent over from any
  // session holding it now. Absent or false is no takeover; anything else is refused.
  const takeover = a.takeover;
  if (takeover !== undefined && typeof takeover !== 'boolean') return { ok: false, status: 400, error: 'invalid_attach_takeover', message: 'attach_request.takeover must be true or false' };
  if (b.run !== undefined && b.run !== null) return { ok: false, status: 400, error: 'attach_request_with_run', message: 'an attach request cannot also carry a run request' };
  return { ok: true, value: { agent, requesterUserId: person, ...(takeover === true ? { takeover: true } : {}) } };
}

/** The target slot must be held by a session right now. */
function checkAttachTarget(slot) {
  if (slot && slot.state !== 'free' && slot.holder_session) return { ok: true };
  return { ok: false, status: 409, error: 'attach_request_no_holder', message: 'nobody holds this slot, so there is no session to ask; nothing was sent' };
}

/** The stored text, written server-side (any client text is ignored for this kind). */
function attachRequestText(req, agent, { takeover = false } = {}) {
  const u = (req && req.user) || {};
  const raw = [u.display_name, u.name, u.id].find((v) => typeof v === 'string' && v.trim());
  // Inert text only: no control characters reach a rendered line.
  const who = String(raw || 'a person').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim().slice(0, 80) || 'a person';
  return takeover === true
    ? `${who} asks this session to attach as ${agent}, taking it over from any session that holds it now.`
    : `${who} asks this session to attach as ${agent}.`;
}

/**
 * Internal handlers for the lease mint (service key; mounted under /api/internal/slot-attach-requests/:id/...).
 * Body: { org_id, agent, caller_identities: [string], lease_holder? }. A 200 carries the typed request only.
 */
function createAttachRequestHandlers({ messages, devSlots, now = () => Date.now(), audit = () => {} } = {}) {
  if (!messages || !devSlots) throw new Error('createAttachRequestHandlers: messages and devSlots are required');

  function check(req) {
    const id = req.params && req.params.id;
    const b = req.body || {};
    if (typeof id !== 'string' || !MESSAGE_ID_RE.test(id)) return { status: 400, body: { error: 'invalid_request_id' } };
    if (typeof b.org_id !== 'string' || !b.org_id) return { status: 400, body: { error: 'org_id is required' } };
    if (typeof b.agent !== 'string' || !ATTACH_AGENT_RE.test(b.agent)) return { status: 400, body: { error: 'invalid_attach_agent' } };
    const ids = b.caller_identities;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 4 || !ids.every((x) => typeof x === 'string' && IDENTITY_RE.test(x))) return { status: 400, body: { error: 'caller_identities must be a list of identities' } };
    const rec = messages.getAttachRequestRow({ orgId: b.org_id, id });
    // Another org, an unknown id, and a message that is not an attach request all read the same: not found.
    if (!rec || rec.source !== 'attach' || !rec.attach_request) return { status: 404, body: { error: 'attach_request_not_found' } };
    if (rec.attach_consumed_at) return { status: 409, body: { error: 'attach_request_used' } };
    const created = Date.parse(rec.created_at);
    if (!Number.isFinite(created) || now() - created > ATTACH_REQUEST_TTL_MS) return { status: 410, body: { error: 'attach_request_expired' } };
    if (rec.attach_request.agent !== b.agent) return { status: 403, body: { error: 'attach_request_wrong_agent' } };
    const slot = devSlots.getSlot({ orgId: b.org_id, name: rec.slot_name });
    const holder = slot && slot.id === rec.slot_id && slot.state !== 'free' && slot.holder_session ? slot.holder_identity : null;
    if (!holder || !ids.includes(holder)) return { status: 403, body: { error: 'attach_request_not_holder' } };
    return { ok: true, rec, orgId: b.org_id, agent: b.agent };
  }
  const view = (rec) => ({
    id: rec.id, org_id: rec.org_id, slot_name: rec.slot_name, agent: rec.attach_request.agent,
    requester_user_id: rec.attach_requester_user_id, created_at: rec.created_at,
    // VULCAN: the lease mint honours a takeover only when the person's request carries it.
    takeover: rec.attach_request.takeover === true,
  });

  async function verify(req, res) {
    const c = check(req);
    if (!c.ok) return res.status(c.status).json(c.body);
    return res.json({ request: view(c.rec) });
  }

  async function consume(req, res) {
    const c = check(req);
    if (!c.ok) return res.status(c.status).json(c.body);
    const holderUser = typeof (req.body || {}).lease_holder === 'string' ? req.body.lease_holder.slice(0, 128) : null;
    const createdAfter = new Date(now() - ATTACH_REQUEST_TTL_MS).toISOString();
    const won = messages.consumeAttachRequest({ orgId: c.orgId, id: c.rec.id, agent: c.agent, consumedBy: holderUser, createdAfter });
    if (!won) return res.status(409).json({ error: 'attach_request_used' });
    try {
      audit({
        type: 'event', from: 'system.collector', to: 'audit.system', intent: 'quox.slot.attach_request.consumed', corr: c.rec.slot_id,
        payload: { org_id: c.orgId, request_id: c.rec.id, slot_name: c.rec.slot_name, agent: c.agent, requester_user_id: c.rec.attach_requester_user_id, lease_holder: holderUser },
      });
    } catch (err) { console.warn(`[AttachRequest] consume witness failed: ${err.message}`); }
    return res.json({ request: view(c.rec), consumed: true });
  }

  return { verify, consume };
}

module.exports = {
  ATTACH_REQUEST_TTL_MS, MESSAGE_ID_RE, plainPerson, checkAttachRequestBody, checkAttachTarget, attachRequestText, createAttachRequestHandlers,
};
