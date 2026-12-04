'use strict';

/**
 * oculusGuard.js: QUOXIDENTITY AS-12 slice 1 (docs/OCULUS_AGENT_CONTRACT.md, reviewed by QUOXON and VULCAN).
 *
 * The server-side hard lines for agent `oculus`, checked inside executeTool, the one choke point every dispatch
 * crosses (chat, the Claude CLI per-turn token, MCP and `quox agent exec` via /api/v1/tools/execute). There is no
 * parallel path: the prompt states these rules, but this file is what enforces them.
 *
 *  1. RUN MODE (hard line 7). OCULUS acts only for a person: a person-held attach (attach lease + holder_user_id from
 *     the signed attach JWT), or the signed-in person's own LIVE chat turn: the human the chat handler recorded for
 *     this conversation after verifying a human login (lib/directRequestRegistry.js driverFor; never body or tool
 *     input), who addressed oculus in it, with that turn running now in the collector's turn registry, not a delegated
 *     hop, and on /api/v1/tools/execute the conversation taken from the per-turn credential. The caller facts come
 *     from ctx.oculusCaller only (never a generic shared ctx field other code reads).
 *     Service-key, resident and unattached agent runs are refused before any tool runs. A chat-turn identity never
 *     outlives the turn: an approval resume, or a scheduled, deferred or watch-tick run on it, is refused.
 *  2. AUTHORITY = the grant INTERSECTED with the holder (hard line 5). The holder's org membership and role are read
 *     LIVE from auth (lib/orgOwnerLookup.js memberRole; any failure refuses). Every tool then runs AS the holder
 *     (userId and orgRole), so hitl_queue / hitl_item / inbox_pending show the holder's own queue (a member holding
 *     OCULUS never sees the owner's), roleToolCap applies the holder's role, and dev_sessions_list (host sessions)
 *     runs for an owner holder only.
 *  3. A TOOL ALLOWLIST: the grant (AGENT_TOOLS.oculus) plus the governance floor and the Tier-0 pure reads.
 *     terminal_suggest_command is NOT allowed (it proposes a command into a person's terminal; hard line 1).
 *  4. slot_say only into the `oculus` slot or the owner's alert room `hitl`, always signed as the agent
 *     ("oculus (agent)") on behalf of the holder, never as the window's held slot.
 *  5. create_inbox_item capped: kind notify | fyi | question (notify and fyi file as the inbox kind `info`),
 *     priority low or normal, no field beyond title, description, kind and priority (so no assignee, action
 *     params, auto approve, SLA stages, callback, approval fields or scope), title and body stripped to plain text
 *     (markdown, HTML and URLs removed), a per-org rate cap, and a dedupe on (subject, kind), both durable in the aee
 *     db (AS-13, lib/oculusInboxCapStore.js) so a collector restart does not reset them.
 *
 * Inputs are DATA (hard line 8): nothing here reads model text as an instruction, and nothing here depends on another
 * session reporting a denial (the planned `denied` hook state is a self-reported SIGNAL that helps OCULUS surface a
 * denial, never a guard). The guard is slot_say limited to oculus + hitl.
 */

const AGENT_ID = 'oculus';

// The grant, kept in step with AGENT_TOOLS.oculus (test/oculusAgent.test.js pins both to the contract list).
const OCULUS_GRANT = Object.freeze([
  'lucid_situation', 'lucid_item', 'lucid_brief',
  'dev_sessions_list',
  'slot_list', 'slot_read',
  'hitl_queue', 'hitl_item',
  'bob_build_status', 'bob_build_history',
  'quoxplan_streams', 'quoxplan_notes',
  'away_digest',
  'create_inbox_item', 'slot_say',
]);
// What the resolver unions into every agent's grant and OCULUS may use: the hat governance tools (they only ask)
// and the Tier-0 self reads. terminal_suggest_command (also Tier-0) is left out on purpose.
const FLOOR_ALLOWED = Object.freeze([
  'hat_catalogue', 'hat_load_bundle', 'hat_propose_switch',
  'inbox_pending', 'memory_search', 'quoxbrain_search', 'time_now', 'quox_command_lookup',
]);
const ALLOWED = new Set([...OCULUS_GRANT, ...FLOOR_ALLOWED]);

const SLOT_SAY_TARGETS = Object.freeze(['oculus', 'hitl']);
const WRITE_TOOLS = new Set(['slot_say', 'create_inbox_item']);
const OWNER_ONLY_TOOLS = new Set(['dev_sessions_list']);

// create_inbox_item caps.
const INBOX_KIND_MAP = Object.freeze({ notify: 'info', fyi: 'info', question: 'question' });
const INBOX_PRIORITIES = new Set(['low', 'normal']);
const INBOX_FIELDS = new Set(['title', 'description', 'kind', 'priority']);
const INBOX_RATE_MAX = 5;                       // items per org per window
const INBOX_RATE_WINDOW_MS = 60 * 60 * 1000;    // one hour
const INBOX_DEDUPE_WINDOW_MS = 6 * 60 * 60 * 1000; // the same (subject, kind) once per six hours
const TITLE_MAX = 200;
const BODY_MAX = 2000;

function isOculus(ctx) {
  return Boolean(ctx && typeof ctx.agentId === 'string' && ctx.agentId.trim().toLowerCase() === AGENT_ID);
}

function refusal(code, error, extra) {
  return { success: false, refused: true, oculus_refused: code, error, ...(extra || {}) };
}
// A malformed request (a field or value the contract never allows): refused like a 400, never stripped silently.
function badRequest(code, error) {
  return refusal(code, error, { status: 400, error_code: 'bad_request' });
}

// VULCAN ruling 1: a chat-turn identity never outlives the turn. An approval resume (server-set ctx._claimedApproval, or
// the resume correlation fields on the input) and any scheduled, deferred or watch-tick marker are refused on it. Only a
// person-held attach may run OCULUS outside a live turn.
function outlivesTurn(ctx, input, holder, conversationId) {
  if (ctx._claimedApproval) return true;
  // A delegated hop is not the person's own turn.
  if (Number(ctx._delegationDepth) > 0 || ctx.delegationInvocation) return true;
  // The person's turn must be RUNNING on this conversation now (ended = deferred work after the turn).
  let live = null;
  try { live = _deps.runningTurn({ orgId: ctx.orgId, userId: holder, conversationId }); } catch { live = null; }
  if (!live || (live.status && live.status !== 'running')) return true;
  if (ctx.scheduled || ctx.deferred || ctx.watchTick) return true;
  const i = input && typeof input === 'object' ? input : {};
  return i._approvalId != null || i._resumeToken != null;
}

// ---------------------------------------------------------------- plain text
/** Markdown, HTML and URLs out; plain words in. Never throws. */
function toPlainText(value, max) {
  let s = typeof value === 'string' ? value : (value == null ? '' : String(value));
  s = s.replace(/\r\n?/g, '\n');
  s = s.replace(/```[^\n]*\n?/g, '');                       // code fences
  s = s.replace(/<!--[\s\S]*?-->/g, '');                    // HTML comments
  s = s.replace(/<\/?[A-Za-z][^>]*>/g, '');                 // HTML tags
  s = s.replace(/<[^>\s]*>/g, '');                          // autolinks <...>
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');           // images: keep the alt text
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');            // links: keep the text
  s = s.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, '');          // reference definitions
  s = s.replace(/\b(?:[a-z][a-z0-9+.-]*):\/\/\S+/gi, '');   // scheme URLs (http, https, ftp, file...)
  s = s.replace(/\b(?:mailto|javascript|data|vbscript):\S+/gi, '');
  s = s.replace(/\bwww\.\S+/gi, '');
  s = s.replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S*/gi, ''); // bare domain with a path
  s = s.replace(/^\s{0,3}#{1,6}\s*/gm, '');                 // headings
  s = s.replace(/^\s{0,3}>\s?/gm, '');                      // block quotes
  s = s.replace(/^\s*(?:[-*_]\s*){3,}$/gm, '');             // horizontal rules
  s = s.replace(/[*`~]/g, '');                              // emphasis, code and strike markers
  s = s.replace(/[<>]/g, '');                               // stray angle brackets
  s = s.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s.length > max ? s.slice(0, max).trimEnd() : s;
}

// ---------------------------------------------------------------- rate cap + dedupe (per org)
// AS-13 (VULCAN ruling): durable. server.js configures lib/oculusInboxCapStore.js on the aee db at boot, so a collector
// restart keeps both. Until then (and in unit tests) the in-memory store from the same file counts. A store that throws
// fails CLOSED: nothing is filed.
const capStores = require('./oculusInboxCapStore.js');
let _capStore = capStores.createMemoryInboxCapStore();
function configureInboxCapStore(store) {
  _capStore = store && typeof store.reserve === 'function' && typeof store.release === 'function' ? store : capStores.createMemoryInboxCapStore();
}

function subjectKey(title) {
  return String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function reserveInbox(orgId, kind, subject, now) {
  let r;
  try {
    r = _capStore.reserve({ orgId, kind, subject, now, rateMax: INBOX_RATE_MAX, rateWindowMs: INBOX_RATE_WINDOW_MS, dedupeWindowMs: INBOX_DEDUPE_WINDOW_MS });
  } catch (err) {
    return { refusal: refusal('inbox_cap_unavailable', `OCULUS could not check its inbox cap (${err && err.message ? err.message : 'the store did not answer'}), so nothing was filed. Fold this into a slot_say to the oculus slot, or try again.`) };
  }
  if (r && r.ok) return { reservation: r.reservation };
  if (r && r.code === 'duplicate') {
    return { refusal: refusal('inbox_duplicate', `OCULUS already raised "${subject}" as ${kind} in the last ${INBOX_DEDUPE_WINDOW_MS / 3600000} hours, so it was not filed again. Point the person to the item already in their queue.`) };
  }
  if (r && r.code === 'rate_cap') {
    return { refusal: refusal('inbox_rate_cap', `OCULUS may raise at most ${INBOX_RATE_MAX} inbox items an hour in this organisation and has reached that, so nothing was filed. Fold this into a slot_say to the oculus slot, or wait.`) };
  }
  return { refusal: refusal('inbox_cap_unavailable', 'OCULUS could not check its inbox cap, so nothing was filed.') };
}

function releaseInbox(res) {
  if (!res) return;
  try { _capStore.release(res); } catch { /* the reservation ages out with the window */ }
}

// ---------------------------------------------------------------- holder
// The collector's conversation turn registry (server.js configureTurnRegistry). Unconfigured = no running turn is
// known, so a chat-turn run is refused (fail closed).
let _turnRegistry = null;
function configureTurnRegistry(reg) { _turnRegistry = reg && typeof reg.runningTurn === 'function' ? reg : null; }
const DEFAULT_DEPS = () => ({
  memberRole: (orgId, userId) => require('./orgOwnerLookup.js').memberRole(orgId, userId),
  driverFor: (conv, orgId) => require('./directRequestRegistry.js').driverFor(conv, orgId),
  isDirectRequest: (conv, orgId) => require('./directRequestRegistry.js').isDirectRequest(conv, orgId),
  runningTurn: (q) => (_turnRegistry ? _turnRegistry.runningTurn(q) : null),
  now: () => Date.now(),
});
let _deps = DEFAULT_DEPS();

// The run-mode facts: ctx.oculusCaller (set by /api/v1/tools/execute from the verified token, read only here). A
// top-level field of the same name is also honoured, which can only refuse more.
function callerFacts(ctx) {
  const oc = ctx.oculusCaller && typeof ctx.oculusCaller === 'object' ? ctx.oculusCaller : null;
  return {
    present: Boolean(oc),
    serviceKeyAuth: Boolean((oc && oc.serviceKeyAuth) || ctx.serviceKeyAuth),
    residentHost: (oc && oc.residentHost) || ctx.residentHost || null,
    actorType: (oc && oc.actorType) || ctx.actorType || null,
    conversationFromToken: Boolean(oc && oc.conversationFromToken === true),
  };
}

/** -> { holder, mode } | { refusal } from VERIFIED ctx fields only (set by the server, never the model or a body). */
function resolveHolder(ctx) {
  if (!ctx.orgId) return { refusal: refusal('no_org', 'OCULUS needs an authenticated organisation; nothing ran.') };
  if (ctx.attachLeaseId) {
    if (!ctx.holderUserId) return { refusal: refusal('no_holder', 'This OCULUS attach names no person holding it, so OCULUS will not act. Attach it as yourself with `quox agent attach oculus`.') };
    return { holder: String(ctx.holderUserId), mode: 'attach' };
  }
  const f = callerFacts(ctx);
  if (f.serviceKeyAuth) return { refusal: refusal('service_key', 'OCULUS does not run on a service key: it acts only for a person (a person-held attach or your own chat turn). Nothing ran.') };
  if (f.residentHost) return { refusal: refusal('resident', 'OCULUS does not run as a resident agent: it acts only for a person (a person-held attach or your own chat turn). Nothing ran.') };
  if (f.actorType) return { refusal: refusal('unattached', 'OCULUS does not run on an agent token with no person holding it. Attach it as yourself with `quox agent attach oculus`. Nothing ran.') };
  const conv = ctx.conversationId || ctx.session_id;
  let driver = null;
  try { driver = conv ? _deps.driverFor(conv, ctx.orgId) : null; } catch { driver = null; }
  if (driver && driver.userId && ctx.userId && String(driver.userId) === String(ctx.userId)) {
    // VULCAN review BLOCKING 2: the person must have addressed OCULUS itself in this turn (not quox or another agent
    // whose background or delegated work runs in the same conversation).
    if (String(driver.agentId || '').toLowerCase() !== AGENT_ID || driver.delegatedTo) {
      return { refusal: refusal('not_addressed', 'OCULUS acts on a chat turn only when you addressed OCULUS in it; this conversation is with another agent. Nothing ran.') };
    }
    // On /api/v1/tools/execute the conversation must come from the per-turn credential, never the request body.
    if (f.present && !f.conversationFromToken) {
      return { refusal: refusal('unattached', 'OCULUS acts for a person only inside their own live chat turn, and this call does not carry that turn. Nothing ran.') };
    }
    return { holder: String(ctx.userId), mode: 'person_turn', conversationId: String(conv) };
  }
  return { refusal: refusal('unattached', 'OCULUS acts only for a person: a person-held attach (`quox agent attach oculus`) or your own signed-in chat turn. This run has neither, so nothing ran.') };
}

/**
 * The gate. -> { refusal } | { input, ctx, after } where `after(result)` must be called with the tool's result.
 * For any agent other than oculus it returns the input and ctx untouched.
 */
async function gate(toolName, input, ctx) {
  const pass = { input, ctx, after: () => {} };
  if (!isOculus(ctx)) return pass;
  const c = ctx || {};
  const name = String(toolName || '');

  if (!ALLOWED.has(name)) {
    return { refusal: refusal('not_granted', `OCULUS is not granted ${name}. It reads, raises capped inbox items and posts to its own slot or the hitl room; it never approves, answers, lands, runs commands or types into a session.`) };
  }

  const h = resolveHolder(c);
  if (h.refusal) return h;
  if (h.mode === 'person_turn' && outlivesTurn(c, input, h.holder, h.conversationId)) {
    return { refusal: refusal('turn_outlived', 'OCULUS acted for you only inside your own chat turn; a resumed, scheduled or deferred run cannot use that turn. Hold it with `quox agent attach oculus` for work that outlives a turn. Nothing ran.') };
  }

  let member;
  try { member = await _deps.memberRole(c.orgId, h.holder); } catch (err) {
    return { refusal: refusal('holder_unverified', `Could not confirm the person holding OCULUS in this organisation (${err && err.message ? err.message : 'auth did not answer'}); nothing ran.`) };
  }
  if (!member || member.active !== true || !member.role) {
    return { refusal: refusal('holder_not_member', 'The person holding OCULUS is not an active member of this organisation, so OCULUS will not act. Nothing ran.') };
  }
  const role = String(member.role).toLowerCase();

  if (OWNER_ONLY_TOOLS.has(name) && role !== 'owner') {
    return { refusal: refusal('owner_only', `${name} (host sessions) is for an org owner holding OCULUS; the person holding it is ${role === 'admin' ? 'an admin' : `a ${role}`}. Nothing ran.`) };
  }

  // AS-13 (VULCAN review, prompt-injection laundering): on a chat turn, a WRITE needs the person's own untainted say-so.
  // The Quoxon lane's automatic turn (auto:true) is recorded tainted, and so is any turn that read outside content
  // since they typed, so OCULUS cannot post or file on it. Refused, not carded: an approval resume on a chat turn is
  // refused above (turn_outlived), so a card could never run. The person asks directly, or holds an attach.
  if (h.mode === 'person_turn' && WRITE_TOOLS.has(name)) {
    let direct = null;
    try { direct = _deps.isDirectRequest(h.conversationId, c.orgId); } catch { direct = null; }
    if (!direct || String(direct.userId) !== h.holder) {
      return { refusal: refusal('auto_turn_no_write', `OCULUS will not ${name === 'slot_say' ? 'post to a slot' : 'file an inbox item'} on this turn: you did not type it (an automatic lane turn, or one that read other people's text since you last asked). Tell the person in the lane what you would post; they can ask you to post it. Nothing was ${name === 'slot_say' ? 'sent' : 'filed'}.`) };
    }
  }

  // Every tool runs AS the holder: reads see the holder's own view, roleToolCap applies the holder's role.
  const asHolder = { ...c, userId: h.holder, orgRole: role, oculusHolder: h.holder, oculusMode: h.mode };
  let nextInput = input;
  let after = () => {};

  if (name === 'slot_say') {
    const target = typeof (input && input.name) === 'string' ? input.name.trim().toLowerCase() : '';
    if (!SLOT_SAY_TARGETS.includes(target)) {
      return { refusal: refusal('slot_not_allowed', `OCULUS may post only into the oculus slot or the hitl room, not ${target || 'an unnamed slot'}. Nothing was sent.`) };
    }
    nextInput = { ...input, name: target };
    asHolder.forceAgentSender = true;
  }

  if (name === 'create_inbox_item') {
    const i = input && typeof input === 'object' ? input : {};
    const extra = Object.keys(i).filter((k) => !INBOX_FIELDS.has(k) && i[k] !== undefined && i[k] !== null && i[k] !== '');
    if (extra.length) {
      return { refusal: badRequest('inbox_field_not_allowed', `OCULUS may file only a title, a plain body, a kind and a priority; ${extra.join(', ')} ${extra.length === 1 ? 'is' : 'are'} not allowed (no assignees, action parameters, auto approve, SLA stages, callbacks or approval fields). Nothing was filed.`) };
    }
    const kindIn = typeof i.kind === 'string' ? i.kind.trim().toLowerCase() : '';
    if (!Object.prototype.hasOwnProperty.call(INBOX_KIND_MAP, kindIn)) {
      return { refusal: badRequest('inbox_kind_not_allowed', `OCULUS may raise only notify, fyi or question items, not ${kindIn || 'an item with no kind'}. Approvals, overrides, tasks, incidents and callbacks are never OCULUS's to file. Nothing was filed.`) };
    }
    const prio = i.priority == null || i.priority === '' ? 'normal' : String(i.priority).trim().toLowerCase();
    if (!INBOX_PRIORITIES.has(prio)) {
      return { refusal: badRequest('inbox_priority_not_allowed', `OCULUS files at normal priority at most, not ${prio}. Nothing was filed.`) };
    }
    const title = toPlainText(i.title, TITLE_MAX);
    if (!title) return { refusal: refusal('inbox_no_title', 'An OCULUS inbox item needs a plain-words title. Nothing was filed.') };
    const description = toPlainText(i.description, BODY_MAX);
    const r = reserveInbox(c.orgId, kindIn, subjectKey(title), _deps.now());
    if (r.refusal) return r;
    nextInput = { title, description, kind: INBOX_KIND_MAP[kindIn], priority: prio };
    after = (result) => { if (!result || result.success !== true) releaseInbox(r.reservation); };
  }

  return { input: nextInput, ctx: asHolder, after };
}

function _setDepsForTest(d) { _deps = { ..._deps, ...(d || {}) }; }
function _resetForTest() {
  _capStore = capStores.createMemoryInboxCapStore();
  _deps = DEFAULT_DEPS();
}

module.exports = {
  AGENT_ID, OCULUS_GRANT, FLOOR_ALLOWED, SLOT_SAY_TARGETS, INBOX_KIND_MAP,
  INBOX_RATE_MAX, INBOX_RATE_WINDOW_MS, INBOX_DEDUPE_WINDOW_MS,
  gate, toPlainText, isOculus, configureTurnRegistry, configureInboxCapStore, _setDepsForTest, _resetForTest,
};
