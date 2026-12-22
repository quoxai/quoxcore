'use strict';

/**
 * slotRunRequests.js: QUOXON RUN-REQUEST (owner 2026-11-10, "a way for sessions to send command run requests (y/n)
 * so i can stop copy pasting about the place").
 *
 * Extends SLOT-RUN (migration 047, `quox slot say <slot> --run '<cmd>' "<why>"`), never a parallel path: a say that
 * carries `run` still lands as a slot message, and also opens ONE row in dev_slot_run_requests (migration 060). This
 * module is the single authority for what happens to that request:
 *   - decide (run, optionally with an edited command, or decline): a HUMAN caller only (credential class via
 *     deriveActorType, never a body field), never the requester's own identity, same org, once (CAS on status),
 *     and never after expires_at;
 *   - result: only the human who approved it, once, with exit code and bounded output that is redacted here again
 *     (the TUI redacts before sending too);
 *   - cancel: the requester only, while pending;
 *   - list / get: org-scoped reads.
 * Each step is witnessed as an AEE envelope (quox.slot.run.approved|declined|ran|cancelled; the request itself is
 * the existing quox.slot.say envelope with run_request: true). Decline and result go back to the asker as a slot
 * message (their reply slot, else the room it came from). Nothing here executes anything.
 */

const { createHash } = require('crypto');
const { deriveActorType, isNonHumanPrincipal } = require('../utils/actorType.js');
const { deriveCallerIdentity, validateRunCommand, sanitizeRunWhy } = require('./devSlotMessagesStore.js');
const { redactSensitive } = require('./contentRedactor.js');
const { requireStepUp, verifySubjectStepUp } = require('../utils/stepUp.js');

// READ-COLD (owner 2026-11-18): the one shared checker. ../../shared in the source tree, /app/services-shared in the
// collector image (same layout as slotStructure / fleetReadAllowlist).
function loadReadCold() {
  for (const p of ['../../shared/readCold.cjs', '../services-shared/readCold.cjs']) {
    try { return require(p); } catch { /* try next layout */ }
  }
  throw new Error('readCold.cjs not found (services/shared missing from the image?)');
}
const { readColdGaps } = loadReadCold();

/**
 * A run request's why is read cold by the person deciding whether to run the command. Same rules as a card: the why
 * rules, and the why's first line stands in as the title. No yes/no rule: the command itself is what a yes does.
 */
function runWhyReadColdGaps(why) {
  const text = String(why == null ? '' : why);
  const title = text.split('\n').map((l) => l.trim()).find(Boolean) || '';
  return readColdGaps({ title, why: text });
}

// The TUI's ask lasts 10 minutes (cli/lib/quoxon/slotRun.js RUN_TTL_MS); the server enforces the same window.
const RUN_REQUEST_TTL_MS = 10 * 60 * 1000;
const RUN_OUTPUT_MAX = 4000;
const REPLY_OUTPUT_MAX = 1500;
const STATUSES = ['pending', 'approved', 'declined', 'cancelled', 'ran', 'superseded'];
// VULCAN: the step-up scope a run needs. 'approve' is the scope the quox TUI already holds for approvals, so one PIN
// covers both for the step-up window.
const RUN_STEP_UP_SCOPE = 'approve';
// QUOXIDENTITY AS-10(e): a request sent to a slot no person holds is decided by an org OWNER, within 15 minutes.
const OWNER_RUN_REQUEST_TTL_MS = 15 * 60 * 1000;
// resolveRunDecider codes that route a run request to the org owners instead of bouncing it.
const OWNER_FALLBACK_CODES = new Set(['no_holder', 'no_human_holder']);

/** sha256 of the exact command text (hex). The deciding window recomputes it before it runs anything. */
function commandHash(cmd) { return createHash('sha256').update(String(cmd), 'utf8').digest('hex'); }

/** The step-up subject that binds a PIN to one owner-decided run request. */
const runRequestSubject = (id) => `run_request:${id}`;

/**
 * QUOXIDENTITY AS-10(e): the PERSON behind a requester, by user id, or null when there is none: a plain human login
 * (or an agent-operated session of that human) is that user; an attach lease is its holder; an agent, resident,
 * plugin, system or service login, a qmcp token or the service key has no person.
 */
function requesterPerson(req) {
  if (!req || req.service === true || req.mcpToken) return null;
  const u = req.user;
  if (!u) return null;
  if (u.attach_lease_id) return typeof u.holder_user_id === 'string' && u.holder_user_id ? u.holder_user_id : null;
  if (u.agent_id || u.resident_host) return null;
  if (u.actor_type && u.actor_type !== 'human') return null;
  return typeof u.id === 'string' && u.id ? u.id : null;
}

/**
 * QUOXIDENTITY AS-10(e): only a DIRECT human login reads or decides an owner run request. Refused: the service key, a
 * qmcp token, an agent/resident/plugin/system login, an agent-operated session (agent_ops), an attach lease, and ANY
 * token carrying holder_user_id (a person's authority lent to something else is not the person).
 */
function isDirectHumanLogin(req) {
  if (!req || req.service === true || req.mcpToken || !req.user) return false;
  if (isNonHumanPrincipal(req)) return false;
  const u = req.user;
  if (u.holder_user_id || u.resident_host) return false;
  if (u.actor_type && u.actor_type !== 'human') return false;
  return typeof u.id === 'string' && u.id.length > 0;
}

/**
 * The deciding window, as it reports itself: session name, pid and hostname (the server adds the client IP it saw).
 * required: all of pid and host must be present (a y claim: the window that will run it must be named).
 * -> { ok: true, value: { session, pid, host } } | { ok: false, error }.
 */
function validateWindow(w, { required = false } = {}) {
  if (w === undefined || w === null) return required ? { ok: false, error: 'window (session, pid, host) is required' } : { ok: true, value: { session: null, pid: null, host: null } };
  if (typeof w !== 'object' || Array.isArray(w)) return { ok: false, error: 'window must be an object' };
  const session = w.session === undefined || w.session === null ? null : w.session;
  if (session !== null && (typeof session !== 'string' || !/^[A-Za-z0-9._:@-]{1,64}$/.test(session))) return { ok: false, error: 'window.session must be 1 to 64 letters, digits or ._:@-' };
  const pid = w.pid === undefined || w.pid === null ? null : w.pid;
  if (pid !== null && (!Number.isInteger(pid) || pid < 1 || pid > 4194304)) return { ok: false, error: 'window.pid must be a process id' };
  const host = w.host === undefined || w.host === null ? null : w.host;
  if (host !== null && (typeof host !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(host))) return { ok: false, error: 'window.host must be a hostname' };
  if (required && (pid === null || host === null)) return { ok: false, error: 'window.pid and window.host are required' };
  return { ok: true, value: { session, pid, host } };
}

/**
 * QUOXIDENTITY AS-10(e): may this caller open an OWNER-decided run request in orgId? Refused: no person behind the
 * requester (agent, resident, service), a requester who is an org owner (it would be their own request), a requester
 * who is not an active member, and an org with no active owner. Roles are read live (a lookup failure is 503).
 * -> { ok: true, requesterUserId } | { ok: false, status, code, message }.
 */
async function checkOwnerRunOpen({ req, orgId, memberRole, activeOwnerCount }) {
  const person = requesterPerson(req);
  if (!person) return { ok: false, status: 403, code: 'no_person', message: 'this login is an agent, resident or service with no person behind it, so it cannot send a run request to a slot nobody holds; nothing was sent' };
  let m;
  try { m = await memberRole(orgId, person); } catch (err) {
    console.warn(`[RunRequest] owner open: member lookup failed: ${err.message}`);
    return { ok: false, status: 503, code: 'owner_check_unavailable', message: 'could not check org roles; nothing was sent, try again' };
  }
  if (m && m.role === 'owner') return { ok: false, status: 403, code: 'own_request', message: 'you are an owner of this org, and owners decide run requests sent to a slot nobody holds, so this would be your own request; nothing was sent' };
  if (!m || m.active !== true) return { ok: false, status: 403, code: 'not_member', message: 'the person behind this login is not an active member of this org; nothing was sent' };
  let n;
  try { n = await activeOwnerCount(orgId); } catch (err) {
    console.warn(`[RunRequest] owner open: owner count failed: ${err.message}`);
    return { ok: false, status: 503, code: 'owner_check_unavailable', message: 'could not check org roles; nothing was sent, try again' };
  }
  if (!Number.isInteger(n) || n < 1) return { ok: false, status: 409, code: 'no_owner', message: 'nobody holds this slot and this org has no owner who could decide a run request; nothing was sent' };
  return { ok: true, requesterUserId: person };
}

/**
 * VULCAN: who may decide a run request, resolved server-side when it is opened: the identity holding the target slot.
 * Only a person can be that identity (an email or user:<id>, as deriveCallerIdentity names a human login). A free slot,
 * a hold with no identity on record, or an agent/resident/service holder has no person behind it that the server can
 * name, so no run card is opened (fail closed). -> { ok: true, identity } | { ok: false, code, message }.
 */
function resolveRunDecider(slot) {
  const id = slot && slot.state !== 'free' && slot.holder_session ? slot.holder_identity : null;
  if (!id) return { ok: false, code: 'no_holder', message: 'nobody holds this slot, so there is no person to decide a run request; nothing was sent' };
  if (/^(agent|resident|service)(:|$)/.test(id) || id === 'unknown') {
    return { ok: false, code: 'no_human_holder', message: 'this slot is held by an agent or service login, so there is no person to decide a run request; nothing was sent' };
  }
  return { ok: true, identity: id };
}

/** Keep the tail (where errors and exit messages are), cap the size, say when it cut. */
function boundOutput(output, max = RUN_OUTPUT_MAX) {
  if (output === undefined || output === null) return { text: null, truncated: false };
  const s = String(output);
  if (s.length <= max) return { text: s, truncated: false };
  const marker = '[... earlier output cut ...]\n';
  return { text: marker + s.slice(s.length - (max - marker.length)), truncated: true };
}

function createSlotRunStore({ getDb, now = () => Date.now() } = {}) {
  if (typeof getDb !== 'function') throw new Error('createSlotRunStore: getDb function is required');
  const db = () => {
    const h = getDb();
    if (!h) throw new Error('slotRunStore: db not available');
    return h;
  };
  const iso = (ms) => new Date(ms).toISOString();

  function view(row) {
    if (!row) return null;
    const expired = row.status === 'pending' && Date.parse(row.expires_at) <= now();
    return {
      id: row.id, org_id: row.org_id, slot_name: row.slot_name,
      requester_identity: row.requester_identity, decider_identity: row.decider_identity || null, superseded_by: row.superseded_by || null, requester_label: row.requester_label || null, requester_from_slot: row.requester_from_slot || null,
      cmd: row.cmd, why: row.why || '', status: expired ? 'expired' : row.status,
      created_at: row.created_at, expires_at: row.expires_at,
      decided_by: row.decided_by || null, decided_at: row.decided_at || null,
      ran_cmd: row.ran_cmd || null, edited: row.edited === 1,
      script_path: row.script_path || null, script_sha256: row.script_sha256 || null,
      run_mode: row.run_mode || null, // migration 062: 'background' (y) | 'interactive' (r, the terminal handed over)
      exit_code: row.exit_code ?? null, signal: row.signal || null, duration_ms: row.duration_ms ?? null,
      output: row.output ?? null, output_truncated: row.output_truncated === 1, finished_at: row.finished_at || null,
      // migration 069 (QUOXIDENTITY AS-10e): owner-decided requests
      decider_role: row.decider_role || null, requester_user_id: row.requester_user_id || null,
      command_hash: row.command_hash || null, decided_by_user_id: row.decided_by_user_id || null,
    };
  }
  const raw = ({ orgId, id }) => db().prepare('SELECT * FROM dev_slot_run_requests WHERE id = ? AND org_id = ?').get(id, orgId);

  /**
   * Open a request from a stored slot message. Requester = the message's server-derived author_identity; decider = the
   * identity resolveRunDecider named for the target slot (no decider, no request). The why is sanitised here too.
   * VULCAN: the same requester re-sending the same command to the same slot supersedes its earlier PENDING request at
   * this moment (the TUI replaces that card), so the old one can never be approved by any window or API afterwards.
   */
  function create({ orgId, slotId, slotName, message, deciderIdentity = null }) {
    if (!message || !message.run || !message.author_identity || !deciderIdentity) return null;
    return insertRequest({ orgId, slotId, slotName, message, deciderIdentity, deciderRole: null, requesterUserId: null, ttlMs: RUN_REQUEST_TTL_MS });
  }
  /**
   * QUOXIDENTITY AS-10(e): open a request that an org OWNER decides (the target slot has no person holding it). No
   * decider identity is named: any active owner who is not the requester (by user id) may claim it, once, within
   * OWNER_RUN_REQUEST_TTL_MS. The requester's person (user id) is required.
   */
  // CLI-QUOXON-13: ttlMs is the org's run_request_ttl_min setting (lib/runRequestTtl.js); anything else keeps the default.
  function createOwnerDecided({ orgId, slotId, slotName, message, requesterUserId, ttlMs = OWNER_RUN_REQUEST_TTL_MS }) {
    if (!message || !message.run || !message.author_identity || !requesterUserId) return null;
    const ttl = Number.isInteger(ttlMs) && ttlMs > 0 ? ttlMs : OWNER_RUN_REQUEST_TTL_MS;
    return insertRequest({ orgId, slotId, slotName, message, deciderIdentity: null, deciderRole: 'owner', requesterUserId, ttlMs: ttl });
  }
  function insertRequest({ orgId, slotId, slotName, message, deciderIdentity, deciderRole, requesterUserId, ttlMs }) {
    // FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: no request is opened for a command that could show one thing and run another
    // (control/escape/bidi/invisible characters), whatever path reached the store.
    if (!validateRunCommand(message.run).ok) return null;
    const created = Date.parse(message.created_at) || now();
    const h = db();
    h.transaction(() => {
      h.prepare(`
        INSERT OR IGNORE INTO dev_slot_run_requests (id, org_id, slot_id, slot_name, requester_identity, requester_label, requester_from_slot, cmd, why, status, created_at, expires_at, decider_identity, decider_role, requester_user_id, command_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
      `).run(message.id, orgId, slotId, slotName, message.author_identity, message.from || null, message.from_slot || null,
        message.run, sanitizeRunWhy(message.text), iso(created), iso(created + ttlMs), deciderIdentity, deciderRole, requesterUserId, commandHash(message.run));
      h.prepare(`
        UPDATE dev_slot_run_requests SET status = 'superseded', superseded_by = ?, decided_at = ?
        WHERE org_id = ? AND slot_name = ? AND requester_identity = ? AND cmd = ? AND status = 'pending' AND id != ?
      `).run(message.id, iso(now()), orgId, slotName, message.author_identity, message.run, message.id);
    })();
    return get({ orgId, id: message.id });
  }
  function get({ orgId, id }) { return view(raw({ orgId, id })); }

  function list({ orgId, requesterIdentity = null, slotName = null, status = null, limit = 50 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const where = ['org_id = ?']; const params = [orgId];
    if (requesterIdentity) { where.push('requester_identity = ?'); params.push(requesterIdentity); }
    if (slotName) { where.push('slot_name = ?'); params.push(slotName); }
    const rows = db().prepare(`SELECT * FROM dev_slot_run_requests WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, cap);
    const out = rows.map(view);
    return status ? out.filter((r) => r.status === status) : out;
  }

  /** CAS pending -> approved|declined, only before expiry. -> { ok } | { ok:false, code }. */
  function decide({ orgId, id, decision, by, ranCmd = null, scriptPath = null, scriptSha256 = null, mode = null }) {
    const t = now();
    const status = decision === 'run' ? 'approved' : 'declined';
    const cur = raw({ orgId, id });
    if (!cur) return { ok: false, code: 'not_found' };
    const info = db().prepare(`
      UPDATE dev_slot_run_requests SET status = ?, decided_by = ?, decided_at = ?, ran_cmd = ?, edited = ?, script_path = ?, script_sha256 = ?, run_mode = ?
      WHERE id = ? AND org_id = ? AND status = 'pending' AND expires_at > ? AND decider_role IS NULL
    `).run(status, by, iso(t), status === 'approved' ? ranCmd : null, status === 'approved' && ranCmd !== cur.cmd ? 1 : 0,
      status === 'approved' ? scriptPath : null, status === 'approved' ? scriptSha256 : null, status === 'approved' ? mode : null, id, orgId, iso(t));
    if (info.changes === 1) return { ok: true };
    const after = view(raw({ orgId, id }));
    return { ok: false, code: after.status === 'expired' ? 'expired' : 'already_decided', status: after.status };
  }

  /** CAS approved -> pending again (the approval could not be witnessed), by the decider, before any result. */
  function revertApproval({ orgId, id, by }) {
    const info = db().prepare(`
      UPDATE dev_slot_run_requests SET status = 'pending', decided_by = NULL, decided_at = NULL, ran_cmd = NULL, edited = 0, script_path = NULL, script_sha256 = NULL, run_mode = NULL
      WHERE id = ? AND org_id = ? AND status = 'approved' AND decided_by = ? AND finished_at IS NULL
    `).run(id, orgId, by);
    return info.changes === 1;
  }

  /**
   * RUN-TTY: CAS ran -> approved again, mode interactive, for a background run that failed (non-zero exit, e.g. a
   * prompt with no terminal), by the person who approved it, within RUN_REQUEST_TTL_MS of its result. Once only: the
   * mode becomes interactive, which is never rerunnable. The approved command (ran_cmd) and script record are kept.
   */
  function rerun({ orgId, id, by }) {
    const t = now();
    const info = db().prepare(`
      UPDATE dev_slot_run_requests SET status = 'approved', run_mode = 'interactive', decided_at = ?
      WHERE id = ? AND org_id = ? AND status = 'ran' AND run_mode = 'background' AND decided_by = ?
        AND exit_code IS NOT NULL AND exit_code != 0 AND finished_at IS NOT NULL AND finished_at > ?
    `).run(iso(t), id, orgId, by, iso(t - RUN_REQUEST_TTL_MS));
    return info.changes === 1 ? { ok: true } : { ok: false, code: 'not_rerunnable' };
  }

  /** RUN-TTY: undo a rerun that could not be witnessed (approved -> ran, background), before any new result. */
  function revertRerun({ orgId, id, by, decidedAt }) {
    const info = db().prepare(`
      UPDATE dev_slot_run_requests SET status = 'ran', run_mode = 'background', decided_at = ?
      WHERE id = ? AND org_id = ? AND status = 'approved' AND run_mode = 'interactive' AND decided_by = ?
    `).run(decidedAt, id, orgId, by);
    return info.changes === 1;
  }

  /** CAS approved -> ran, by the decider only. */
  function finish({ orgId, id, by, exitCode, signal, durationMs, output, truncated }) {
    const info = db().prepare(`
      UPDATE dev_slot_run_requests SET status = 'ran', exit_code = ?, signal = ?, duration_ms = ?, output = ?, output_truncated = ?, finished_at = ?
      WHERE id = ? AND org_id = ? AND status = 'approved' AND decided_by = ?
    `).run(exitCode, signal, durationMs, output, truncated ? 1 : 0, iso(now()), id, orgId, by);
    if (info.changes === 1) return { ok: true };
    const cur = view(raw({ orgId, id }));
    if (!cur) return { ok: false, code: 'not_found' };
    if (cur.status === 'approved') return { ok: false, code: 'not_decider' };
    return { ok: false, code: 'not_approved', status: cur.status };
  }

  /** CAS pending -> cancelled, by the requester only. */
  function cancel({ orgId, id, by }) {
    const info = db().prepare(`
      UPDATE dev_slot_run_requests SET status = 'cancelled', decided_by = ?, decided_at = ?
      WHERE id = ? AND org_id = ? AND status = 'pending' AND requester_identity = ?
    `).run(by, iso(now()), id, orgId, by);
    if (info.changes === 1) return { ok: true };
    const cur = view(raw({ orgId, id }));
    if (!cur) return { ok: false, code: 'not_found' };
    if (cur.requester_identity !== by) return { ok: false, code: 'not_requester' };
    return { ok: false, code: 'not_pending', status: cur.status };
  }

  /** QUOXIDENTITY AS-10(e): the org's open owner-decided requests (pending, unexpired), never the caller's own. */
  function listOwnerPending({ orgId, excludeRequesterUserId = null, limit = 50 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const rows = db().prepare(`
      SELECT * FROM dev_slot_run_requests
      WHERE org_id = ? AND decider_role = 'owner' AND status = 'pending' AND expires_at > ? AND (? IS NULL OR requester_user_id != ?)
      ORDER BY created_at ASC, rowid ASC LIMIT ?
    `).all(orgId, iso(now()), excludeRequesterUserId, excludeRequesterUserId, cap);
    return rows.map(view);
  }

  /**
   * QUOXIDENTITY AS-10(e): the ONE atomic claim of an owner-decided request. pending -> approved (y) | declined (n), only
   * while unexpired, never by the requester's own user id, and (y) never with a step-up jti already spent on this row.
   * One UPDATE, so of two owner windows only one wins. -> { ok } | { ok: false, code }.
   */
  function claimOwner({ orgId, id, decision, byIdentity, byUserId, window, stepUpJti = null }) {
    const t = now();
    const status = decision === 'y' ? 'approved' : 'declined';
    const jtiMark = stepUpJti ? `"${stepUpJti}",` : null;
    const info = db().prepare(`
      UPDATE dev_slot_run_requests
      SET status = ?, decided_by = ?, decided_by_user_id = ?, decided_at = ?, decided_window = ?,
          ran_cmd = CASE WHEN ? = 'approved' THEN cmd ELSE NULL END, edited = 0,
          run_mode = CASE WHEN ? = 'approved' THEN 'interactive' ELSE NULL END,
          consumed_step_up_jtis = CASE WHEN ? IS NULL THEN consumed_step_up_jtis ELSE COALESCE(consumed_step_up_jtis, '') || ? END
      WHERE id = ? AND org_id = ? AND decider_role = 'owner' AND status = 'pending' AND expires_at > ?
        AND requester_user_id IS NOT NULL AND requester_user_id != ?
        AND (? IS NULL OR instr(COALESCE(consumed_step_up_jtis, ''), ?) = 0)
    `).run(status, byIdentity, byUserId, iso(t), JSON.stringify(window || {}), status, status, jtiMark, jtiMark,
      id, orgId, iso(t), byUserId, jtiMark, jtiMark);
    if (info.changes === 1) return { ok: true };
    const cur = raw({ orgId, id });
    if (!cur) return { ok: false, code: 'not_found' };
    const v = view(cur);
    if (cur.requester_user_id && cur.requester_user_id === byUserId) return { ok: false, code: 'own_request' };
    if (v.status === 'expired') return { ok: false, code: 'expired', status: 'expired' };
    if (v.status === 'superseded') return { ok: false, code: 'superseded', status: 'superseded' };
    if (v.status === 'pending' && jtiMark && String(cur.consumed_step_up_jtis || '').includes(jtiMark)) return { ok: false, code: 'step_up_used' };
    return { ok: false, code: 'already_decided', status: v.status };
  }

  /** CAS approved -> pending again (the claim could not be witnessed), by the claimer, before any result. Spent jtis stay spent. */
  function revertOwnerClaim({ orgId, id, byUserId }) {
    const info = db().prepare(`
      UPDATE dev_slot_run_requests SET status = 'pending', decided_by = NULL, decided_by_user_id = NULL, decided_at = NULL, decided_window = NULL, ran_cmd = NULL, run_mode = NULL
      WHERE id = ? AND org_id = ? AND decider_role = 'owner' AND status = 'approved' AND decided_by_user_id = ? AND finished_at IS NULL
    `).run(id, orgId, byUserId);
    return info.changes === 1;
  }

  return { create, createOwnerDecided, get, list, listOwnerPending, decide, claimOwner, revertOwnerClaim, finish, cancel, revertApproval, rerun, revertRerun };
}

const clip = (s, n) => { const t = String(s || ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

function createSlotRunHandlers({ devSlots, store, resolveOrgId, audit = () => {}, postReply = () => {}, memberRole = null }) {
  // QUOXIDENTITY AS-10(e): the live org-role read for owner-decided requests (auth, via the service key).
  const lookupMemberRole = memberRole || ((orgId, userId) => require('./orgOwnerLookup.js').memberRole(orgId, userId));
  const deny = (res, status, code, message) => res.status(status).json({ error: message || code, code });
  // FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: a stored command (one recorded before the rule, or written past it) is checked again
  // before it can be approved to run: control, escape, bidi or invisible characters could show one command and run another.
  const badStoredCommand = (cmd) => !validateRunCommand(cmd).ok;
  const BAD_STORED_COMMAND = 'this command contains control, escape, bidi or invisible characters, so it was refused and nothing ran; ask the sender to send it again as one plain line';

  /** The request, addressed through the slot it was posted to, in the caller's org. */
  function find(req, res) {
    const orgId = resolveOrgId(req);
    if (!orgId) { deny(res, 400, 'org_unresolved', 'org could not be resolved'); return null; }
    const rec = store.get({ orgId, id: req.params.id });
    if (!rec || (req.params.name && rec.slot_name !== req.params.name)) { deny(res, 404, 'run_request_not_found', 'run request not found'); return null; }
    return { orgId, rec };
  }
  /** -> true when the envelope was stored (storeAuditEnvelope says { stored: false } when it was not, or throws). */
  const witness = (intent, rec, extra = {}) => {
    try {
      const r = audit({
        type: 'event', from: `session.${extra.by || 'unknown'}`, to: 'audit.system', intent, corr: rec.id,
        payload: { org_id: rec.org_id, run_request_id: rec.id, slot: rec.slot_name, requester_identity: rec.requester_identity, ...extra },
      });
      if (r && r.stored === false) { console.warn(`[RunRequest] witness ${intent} not stored: ${r.reason || 'unknown'}`); return false; }
      return true;
    } catch (err) { console.warn(`[RunRequest] witness ${intent} failed: ${err.message}`); return false; }
  };
  const reply = (rec, text, from, identity) => {
    try { postReply({ orgId: rec.org_id, slot: rec.requester_from_slot || rec.slot_name, text, from, identity, runRequestId: rec.id }); }
    catch (err) { console.warn(`[RunRequest] reply for ${rec.id} failed: ${err.message}`); }
  };
  // VULCAN: replies are posted under the server-verified identity of the person who acted, never a caller-chosen label.

  function decide(req, res) {
    try {
      const f = find(req, res); if (!f) return undefined;
      const { orgId, rec } = f;
      // QUOXIDENTITY AS-10(e): an owner-decided request is claimed only through POST /api/v1/run-requests/:id/decide.
      if (rec.decider_role === 'owner') return deny(res, 403, 'owner_decides', 'an org owner decides this run request: quox run-request decide <id> y|n');
      if (deriveActorType(req) !== 'human') return deny(res, 403, 'human_only', 'only a person can run or decline a run request');
      const by = deriveCallerIdentity(req);
      if (by === rec.requester_identity) return deny(res, 403, 'own_request', 'a run request cannot be decided by the identity that sent it');
      const body = req.body || {};
      const decision = body.decision;
      if (decision === 'rerun') return rerunDecision(req, res, { orgId, rec, by });
      if (decision !== 'run' && decision !== 'decline') return deny(res, 400, 'bad_decision', 'decision must be run, decline or rerun');
      // VULCAN: a request that is no longer pending says so first (superseded is gone for good: 410).
      if (rec.status === 'superseded') return deny(res, 410, 'superseded', 'this run request was replaced by a newer copy from its sender; it was not run');
      if (rec.status === 'expired') return deny(res, 410, 'expired', 'this run request expired; it was not run');
      if (rec.status !== 'pending') return res.status(409).json({ error: `already ${rec.status}`, code: 'already_decided', status: rec.status });
      // VULCAN: only the identity that held the slot when the request was sent decides it (resolved at creation).
      if (!rec.decider_identity || by !== rec.decider_identity) return deny(res, 403, 'not_decider', 'only the person holding the slot this was sent to can run or decline it');
      // VULCAN: a login is not a person at the keyboard (an agent can drive the owner's own profile): a run needs a
      // live step-up token, always. Declining is de-escalation and needs none.
      if (decision === 'run' && !requireStepUp(req, res, { scope: RUN_STEP_UP_SCOPE, alwaysEnforce: true, message: 'Running a command for a session must be confirmed by a person with their step-up PIN' })) return undefined;
      let ranCmd = null;
      if (decision === 'run') {
        const cmd = body.cmd === undefined || body.cmd === null ? rec.cmd : body.cmd;
        const v = validateRunCommand(cmd);
        if (!v.ok || !v.value) return deny(res, 400, 'bad_command', v.error || 'command is empty');
        ranCmd = v.value;
      }
      // Scripts (live gap 2026-11-11): the window that showed the file sends its path and sha256; both are recorded.
      let scriptPath = null; let scriptSha256 = null;
      if (decision === 'run' && (body.script_path != null || body.script_sha256 != null)) {
        const pv = validateRunCommand(body.script_path);
        if (!pv.ok || !pv.value || pv.value.length > 1000) return deny(res, 400, 'bad_script', 'script_path must be one line, at most 1000 characters');
        if (typeof body.script_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(body.script_sha256)) return deny(res, 400, 'bad_script', 'script_sha256 must be 64 lowercase hex characters');
        scriptPath = pv.value; scriptSha256 = body.script_sha256;
      }
      // How it runs (owner 2026-11-11): 'background' (y) or 'interactive' (r). No mode = an older window, which only
      // knew the terminal hand-over, so it is recorded as interactive. Anything else is refused.
      let mode = null;
      if (decision === 'run') {
        if (body.mode === undefined || body.mode === null) mode = 'interactive';
        else if (body.mode === 'background' || body.mode === 'interactive') mode = body.mode;
        else return deny(res, 400, 'bad_mode', 'mode must be background or interactive');
      }
      const r = store.decide({ orgId, id: rec.id, decision, by, ranCmd, scriptPath, scriptSha256, mode });
      if (!r.ok) {
        if (r.code === 'expired') return deny(res, 410, 'expired', 'this run request expired; it was not run');
        if (r.status === 'superseded') return deny(res, 410, 'superseded', 'this run request was replaced by a newer copy from its sender; it was not run');
        return res.status(409).json({ error: `already ${r.status}`, code: 'already_decided', status: r.status });
      }
      const after = store.get({ orgId, id: rec.id });
      if (decision === 'run') {
        // No run without evidence (owner 2026-11-11): an approval that cannot be witnessed is undone and refused.
        const stored = witness('quox.slot.run.approved', after, { by, decided_by: by, mode: after.run_mode, edited: after.edited, cmd: redactSensitive(after.cmd), ...(after.edited ? { ran_cmd: redactSensitive(after.ran_cmd) } : {}), ...(after.script_sha256 ? { script_path: after.script_path, script_sha256: after.script_sha256 } : {}) });
        if (!stored) {
          store.revertApproval({ orgId, id: rec.id, by });
          return deny(res, 503, 'witness_failed', 'the approval could not be recorded as evidence, so it was not approved; nothing may run. Try again shortly');
        }
      } else {
        witness('quox.slot.run.declined', after, { by, decided_by: by, cmd: redactSensitive(after.cmd) });
        reply(after, `✖ ${by} declined your run request: ${clip(redactSensitive(after.cmd), 200)} (not run). quox run-request show ${after.id}`, by, by);
      }
      return res.json({ ok: true, run_request: after });
    } catch (err) {
      console.error('[RunRequest] decide failed:', err.message);
      return res.status(500).json({ error: 'decide failed' });
    }
  }

  /**
   * RUN-TTY: decision 'rerun'. A background run that failed (it stopped at a prompt with no terminal) is run again here,
   * interactive: the same gates as a run (human only, not the sender, the decider on file, a live step-up PIN), plus
   * only once, only after a failed background run, within 10 minutes of its result. The command is the one approved
   * (a cmd in the body is ignored). Witnessed before anything may run; an unwitnessed rerun is undone.
   */
  function rerunDecision(req, res, { orgId, rec, by }) {
    if (rec.status !== 'ran') return res.status(409).json({ error: `already ${rec.status}`, code: 'already_decided', status: rec.status });
    if (!rec.decider_identity || by !== rec.decider_identity || by !== rec.decided_by) return deny(res, 403, 'not_decider', 'only the person who approved it can run it again');
    if (badStoredCommand(rec.ran_cmd || rec.cmd)) return deny(res, 400, 'bad_command', BAD_STORED_COMMAND);
    if (!requireStepUp(req, res, { scope: RUN_STEP_UP_SCOPE, alwaysEnforce: true, message: 'Running a command for a session must be confirmed by a person with their step-up PIN' })) return undefined;
    const r = store.rerun({ orgId, id: rec.id, by });
    if (!r.ok) return res.status(409).json({ error: 'only a background run that failed can be run again here, once, within 10 minutes of its result', code: 'not_rerunnable', status: rec.status });
    const after = store.get({ orgId, id: rec.id });
    const stored = witness('quox.slot.run.rerun', after, { by, decided_by: by, mode: 'interactive', previous_mode: rec.run_mode, previous_exit_code: rec.exit_code, edited: after.edited, cmd: redactSensitive(after.ran_cmd || after.cmd), ...(after.script_sha256 ? { script_path: after.script_path, script_sha256: after.script_sha256 } : {}) });
    if (!stored) {
      store.revertRerun({ orgId, id: rec.id, by, decidedAt: rec.decided_at });
      return deny(res, 503, 'witness_failed', 'the rerun could not be recorded as evidence, so it was not approved; nothing may run. Try again shortly');
    }
    return res.json({ ok: true, run_request: after });
  }

  function result(req, res) {
    try {
      const f = find(req, res); if (!f) return undefined;
      const { orgId, rec } = f;
      if (deriveActorType(req) !== 'human') return deny(res, 403, 'human_only', 'only the person who ran it can report the result');
      const by = deriveCallerIdentity(req);
      const ownerRow = rec.decider_role === 'owner';
      const body = req.body || {};
      let resultWindow = null;
      if (ownerRow) {
        // QUOXIDENTITY AS-10(e): the owner who claimed it (by user id), from a direct human login, reports the result.
        if (!isDirectHumanLogin(req)) return deny(res, 403, 'direct_login_only', 'only a person signed in directly (not an agent, attach lease or service) can report this result');
        if (!rec.decided_by_user_id || req.user.id !== rec.decided_by_user_id) return deny(res, 403, 'not_decider', 'only the owner who claimed it can report the result');
        const wv = validateWindow(body.window);
        if (!wv.ok) return deny(res, 400, 'bad_window', wv.error);
        resultWindow = wv.value;
      } else if (!rec.decider_identity || by !== rec.decider_identity) {
        // VULCAN: only the decider identity on file reports the result (and only it could have approved it).
        return deny(res, 403, 'not_decider', 'only the person who approved it can report the result');
      }
      const exitCode = Number.isInteger(body.exit_code) ? body.exit_code : null;
      const signal = typeof body.signal === 'string' && /^[A-Z0-9]{1,16}$/.test(body.signal) ? body.signal : null;
      const durationMs = Number.isFinite(body.duration_ms) && body.duration_ms >= 0 ? Math.round(body.duration_ms) : null;
      const startError = typeof body.error === 'string' ? clip(body.error, 300) : null;
      const outRaw = typeof body.output === 'string' ? body.output : (startError ? `could not start: ${startError}` : null);
      const bounded = boundOutput(outRaw == null ? null : redactSensitive(outRaw));
      const r = store.finish({ orgId, id: rec.id, by, exitCode, signal, durationMs, output: bounded.text, truncated: bounded.truncated || body.output_truncated === true });
      if (!r.ok) {
        if (r.code === 'not_decider') return deny(res, 403, 'not_decider', 'only the person who approved it can report the result');
        return res.status(409).json({ error: `run request is ${r.status || 'not approved'}`, code: 'not_approved', status: r.status || null });
      }
      const after = store.get({ orgId, id: rec.id });
      const needsInteraction = body.needs_interaction === true; // a background run stopped at a password or terminal prompt
      witness('quox.slot.run.ran', after, { by, exit_code: exitCode, signal, duration_ms: durationMs, edited: after.edited, mode: after.run_mode, output_length: after.output ? after.output.length : 0, ...(startError ? { start_error: startError } : {}), ...(needsInteraction ? { needs_interaction: true } : {}),
        ...(ownerRow ? { decider_role: 'owner', decider_user_id: req.user.id, command_hash: after.command_hash, window_session: resultWindow.session, window_pid: resultWindow.pid, window_host: resultWindow.host, client_ip: req.ip || null } : {}) });
      const how = signal ? `killed by ${signal}` : exitCode === null ? 'could not start' : `exit ${exitCode}`;
      const secs = durationMs === null ? '' : ` · ${(durationMs / 1000).toFixed(1)}s`;
      const tail = after.output ? boundOutput(after.output, REPLY_OUTPUT_MAX).text : '';
      const text = `${exitCode === 0 ? '✔' : '✖'} ${by} ran your request${after.edited ? ' (edited first)' : ''}: ${how}${secs}\n` +
        `$ ${clip(redactSensitive(after.ran_cmd || after.cmd), 300)}` + (tail ? `\n\`\`\`\n${tail}\n\`\`\`` : '') +
        (needsInteraction ? '\nIt ran in the background and needed interaction (a password or a terminal), so it stopped. Send it again with --interactive so it is offered to run here, interactive (r).' : '') +
        `\nquox run-request show ${after.id}`;
      reply(after, text, by, by);
      return res.json({ ok: true, run_request: after });
    } catch (err) {
      console.error('[RunRequest] result failed:', err.message);
      return res.status(500).json({ error: 'result failed' });
    }
  }

  function cancel(req, res) {
    try {
      const f = find(req, res); if (!f) return undefined;
      const { orgId, rec } = f;
      const by = deriveCallerIdentity(req);
      const r = store.cancel({ orgId, id: rec.id, by });
      if (!r.ok) {
        if (r.code === 'not_requester') return deny(res, 403, 'not_requester', 'only the sender can cancel a run request');
        return res.status(409).json({ error: `run request is ${r.status}`, code: 'not_pending', status: r.status });
      }
      const after = store.get({ orgId, id: rec.id });
      witness('quox.slot.run.cancelled', after, { by });
      return res.json({ ok: true, run_request: after });
    } catch (err) {
      console.error('[RunRequest] cancel failed:', err.message);
      return res.status(500).json({ error: 'cancel failed' });
    }
  }

  /** QUOXIDENTITY AS-10(e): live owner role of userId in orgId. -> null (is an active owner) | { status, code, message }. */
  async function ownerRefusal(orgId, userId) {
    let m;
    try { m = await lookupMemberRole(orgId, userId); } catch (err) {
      console.warn(`[RunRequest] owner check failed: ${err.message}`);
      return { status: 503, code: 'owner_check_unavailable', message: 'could not check your org role; nothing was decided, try again' };
    }
    if (!m || m.active !== true || m.role !== 'owner') return { status: 403, code: 'owner_only', message: 'only an owner of this org can see or decide these run requests' };
    return null;
  }

  /** GET /api/v1/run-requests/pending: the owner-decided requests waiting in the caller's org (owner, direct login). */
  async function pending(req, res) {
    try {
      if (!isDirectHumanLogin(req)) return deny(res, 403, 'direct_login_only', 'only a person signed in directly (not an agent, attach lease or service) can read pending run requests');
      const orgId = resolveOrgId(req);
      if (!orgId) return deny(res, 400, 'org_unresolved', 'org could not be resolved');
      const refused = await ownerRefusal(orgId, req.user.id);
      if (refused) return deny(res, refused.status, refused.code, refused.message);
      const q = req.query || {};
      return res.json({ run_requests: store.listOwnerPending({ orgId, excludeRequesterUserId: req.user.id, limit: q.limit }) });
    } catch (err) {
      console.error('[RunRequest] pending failed:', err.message);
      return res.status(500).json({ error: 'pending failed' });
    }
  }

  /**
   * POST /api/v1/run-requests/:id/decide {decision: 'y'|'n', window: {session, pid, host}}: an org owner claims an
   * owner-decided request. Gates, in order: direct human login; the request is owner-decided and still pending; not the
   * requester (user id); a live owner role now; y only with a step-up token bound to run_request:<id> (always, no
   * enforcement switch); then ONE atomic claim. y returns the command and its hash: the window runs only that.
   */
  async function ownerDecide(req, res) {
    try {
      if (!isDirectHumanLogin(req)) return deny(res, 403, 'direct_login_only', 'only a person signed in directly (not an agent, attach lease or service) can decide a run request');
      const f = find(req, res); if (!f) return undefined;
      const { orgId, rec } = f;
      if (rec.decider_role !== 'owner') return deny(res, 409, 'not_owner_decided', 'this run request is decided by the person holding its slot, in their own window');
      const body = req.body || {};
      const decision = body.decision;
      if (decision !== 'y' && decision !== 'n') return deny(res, 400, 'bad_decision', 'decision must be y or n');
      const wv = validateWindow(body.window, { required: decision === 'y' });
      if (!wv.ok) return deny(res, 400, 'bad_window', wv.error);
      if (rec.status === 'superseded') return deny(res, 410, 'superseded', 'this run request was replaced by a newer copy from its sender; it was not run');
      if (rec.status === 'expired') return deny(res, 410, 'expired', 'this run request expired; it was not run');
      if (rec.status !== 'pending') return res.status(409).json({ error: `already ${rec.status}`, code: 'already_decided', status: rec.status });
      const userId = req.user.id;
      if (rec.requester_user_id && rec.requester_user_id === userId) return deny(res, 403, 'own_request', 'a run request cannot be decided by the person who sent it');
      const refused = await ownerRefusal(orgId, userId);
      if (refused) return deny(res, refused.status, refused.code, refused.message);
      if (decision === 'y' && badStoredCommand(rec.cmd)) return deny(res, 400, 'bad_command', BAD_STORED_COMMAND);
      let jti = null;
      if (decision === 'y') {
        const subject = runRequestSubject(rec.id);
        const chk = verifySubjectStepUp(req, { subject, scope: RUN_STEP_UP_SCOPE });
        if (!chk.ok) return res.status(403).json({ error: 'step_up_required', reason: chk.reason, scope: RUN_STEP_UP_SCOPE, subject, message: 'Running a command for a session must be confirmed by an owner with their step-up PIN, for this request' });
        jti = chk.jti;
      }
      const by = deriveCallerIdentity(req);
      const win = { ...wv.value, client_ip: req.ip || null };
      const r = store.claimOwner({ orgId, id: rec.id, decision, byIdentity: by, byUserId: userId, window: win, stepUpJti: jti });
      if (!r.ok) {
        if (r.code === 'expired') return deny(res, 410, 'expired', 'this run request expired; it was not run');
        if (r.code === 'superseded') return deny(res, 410, 'superseded', 'this run request was replaced by a newer copy from its sender; it was not run');
        if (r.code === 'own_request') return deny(res, 403, 'own_request', 'a run request cannot be decided by the person who sent it');
        if (r.code === 'step_up_used') return res.status(403).json({ error: 'step_up_required', reason: 'token_already_used', scope: RUN_STEP_UP_SCOPE, subject: runRequestSubject(rec.id), message: 'that step-up token was already used; confirm again with your PIN' });
        return res.status(409).json({ error: `already ${r.status || 'decided'}`, code: 'already_decided', status: r.status || null });
      }
      const after = store.get({ orgId, id: rec.id });
      const evidence = {
        by, decided_by: by, decision, decider_role: 'owner', decider_user_id: userId, requester_user_id: after.requester_user_id,
        command_hash: after.command_hash, window_session: win.session, window_pid: win.pid, window_host: win.host, client_ip: win.client_ip,
        cmd: redactSensitive(after.cmd), ...(jti ? { step_up_subject: runRequestSubject(rec.id), step_up_jti: jti } : {}),
      };
      const stored = witness('quox.run_request.claimed', after, evidence);
      if (decision === 'y') {
        // No run without evidence: a claim that cannot be witnessed is undone and refused (its step-up stays spent).
        if (!stored) {
          store.revertOwnerClaim({ orgId, id: rec.id, byUserId: userId });
          return deny(res, 503, 'witness_failed', 'the approval could not be recorded as evidence, so it was not approved; nothing may run. Try again shortly');
        }
        return res.json({ ok: true, run_request: after, command: after.cmd, command_hash: after.command_hash });
      }
      reply(after, `✖ ${by} declined your run request: ${clip(redactSensitive(after.cmd), 200)} (not run). quox run-request show ${after.id}`, by, by);
      return res.json({ ok: true, run_request: after });
    } catch (err) {
      console.error('[RunRequest] owner decide failed:', err.message);
      return res.status(500).json({ error: 'decide failed' });
    }
  }

  function list(req, res) {
    try {
      const orgId = resolveOrgId(req);
      if (!orgId) return deny(res, 400, 'org_unresolved', 'org could not be resolved');
      const q = req.query || {};
      const mine = q.mine === '1' || q.mine === 'true' || q.mine === true;
      const status = STATUSES.includes(q.status) || q.status === 'expired' ? q.status : null;
      const rows = store.list({ orgId, requesterIdentity: mine ? deriveCallerIdentity(req) : null, slotName: q.slot ? String(q.slot) : null, status, limit: q.limit });
      return res.json({ run_requests: rows });
    } catch (err) {
      console.error('[RunRequest] list failed:', err.message);
      return res.status(500).json({ error: 'list failed' });
    }
  }

  function get(req, res) {
    const f = find(req, res); if (!f) return undefined;
    return res.json({ run_request: f.rec });
  }

  return { decide, result, cancel, list, get, pending, ownerDecide };
}

module.exports = {
  createSlotRunStore, createSlotRunHandlers, resolveRunDecider, boundOutput, RUN_REQUEST_TTL_MS, RUN_OUTPUT_MAX, RUN_STEP_UP_SCOPE,
  OWNER_RUN_REQUEST_TTL_MS, OWNER_FALLBACK_CODES, runWhyReadColdGaps, commandHash, runRequestSubject, requesterPerson, isDirectHumanLogin, validateWindow, checkOwnerRunOpen,
};
