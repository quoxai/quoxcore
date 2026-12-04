'use strict';

/**
 * connectChatTools.js: VAULT-OAUTH Phase 4, "connect my Gmail" by chat.
 *
 *   connect_link    input { provider }   mints a one-time connect link for the person of THIS chat turn
 *   connect_status  input { ticket_id } or { provider }  says in plain words where that link has got to; by provider
 *                   it is the person's newest link for that account (a link made with the CLI has no ticket_id in chat)
 *
 * VULCAN V1 (binding): the person and the org come from the server's verified turn record, never from tool
 * input. The record is the one the chat handler writes after it verified a human login
 * (lib/directRequestRegistry.js driverFor), cross-checked against the verified ctx.userId, with that person's turn
 * RUNNING on the conversation now (the collector's turn registry). Refused, before auth is ever called:
 *   - an attached agent (attach lease), a resident agent, an agent token with no person, a service-key caller;
 *   - a caller the turn record does not name (unlinked, another person, no conversation);
 *   - anything that outlives the turn: an approval resume, a scheduled, deferred or watch-tick run, or a turn that
 *     is no longer running.
 * Same run-mode facts lib/oculusGuard.js reads (ctx.oculusCaller from /api/v1/tools/execute), read the same way.
 *
 * V5: neither tool has a secret field, and neither ever sees one. The secret goes into the page the link opens.
 * V7: the link is for the person who asked; the result says so, that they open it in their own window or device,
 * and that it is useless to anyone else (it opens only in that person's own signed-in session).
 *
 * Auth owns the ticket (services/auth/routes/connectTickets.js internalRouter, service key). Its plain `message`
 * is passed through on every refusal, so the person hears what auth decided, not a guess.
 */

const LABELS = Object.freeze({
  gmail: 'Gmail', icloud: 'iCloud Mail', outlook: 'Outlook', fastmail: 'Fastmail', slack: 'Slack', github: 'GitHub',
  google_mail: 'Gmail', google_calendar: 'Google Calendar',
});
// Plain names a person types for the same provider. Auth stays the authority on which providers exist.
const ALIASES = Object.freeze({
  'google mail': 'gmail', googlemail: 'gmail', 'g mail': 'gmail',
  'icloud mail': 'icloud', icloudmail: 'icloud', 'apple mail': 'icloud', 'apple icloud': 'icloud',
  'outlook.com': 'outlook', hotmail: 'outlook', 'microsoft outlook': 'outlook',
  'fast mail': 'fastmail',
  'git hub': 'github',
  'google calendar': 'google_calendar', 'google-calendar': 'google_calendar',
});
// connect_status by provider: the names a person asks about -> the provider names auth stores tickets under.
// A Gmail link made through Google consent is stored as google_mail (auth lib/connectProviders.js), so gmail
// covers both; auth answers the newest across them.
const STATUS_PROVIDERS = Object.freeze({
  gmail: ['gmail', 'google_mail'], icloud: ['icloud'], outlook: ['outlook'], fastmail: ['fastmail'],
  slack: ['slack'], github: ['github'], google_calendar: ['google_calendar'],
});
const STATUS_PROVIDER_LIST = 'Gmail, iCloud Mail, Outlook, Fastmail, Slack, GitHub or Google Calendar';

const TICKET_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function authBase() {
  return process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
}

const DEFAULT_DEPS = () => ({
  driverFor: (conv, orgId) => require('./directRequestRegistry.js').driverFor(conv, orgId),
  runningTurn: (q) => (_turnRegistry ? _turnRegistry.runningTurn(q) : null),
  fetch: (...a) => fetch(...a),
});
let _turnRegistry = null;
let _deps = DEFAULT_DEPS();

/** server.js wires the conversation turn registry (same one lib/oculusGuard.js reads). */
function configureTurnRegistry(reg) { _turnRegistry = reg && typeof reg.runningTurn === 'function' ? reg : null; }

function labelFor(provider) {
  const p = String(provider || '').toLowerCase();
  return LABELS[p] || (p ? p.charAt(0).toUpperCase() + p.slice(1) : 'that account');
}

function normaliseProvider(raw) {
  if (typeof raw !== 'string') return '';
  let p = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  p = p.replace(/^(?:my|our|the)\s+/, '').replace(/\s+(?:account|mailbox|inbox|workspace|email|mail account)$/, '');
  if (ALIASES[p]) return ALIASES[p];
  return p.replace(/[^a-z0-9_-]/g, '');
}

function refusal(code, message) {
  return { success: false, refused: true, error: code, message };
}

const NOT_YOUR_TURN = 'A connect link is made only for the person asking, inside their own chat turn. This run is not that, so no link was made.';

// The run-mode facts, from ctx.oculusCaller (set by /api/v1/tools/execute from the verified token) or the same
// top-level fields. Reading either can only refuse more.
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

/**
 * -> { person: { userId, orgId, conversationId } } | { refusal }
 * From VERIFIED ctx fields and the server's turn record only. `input` is read solely to refuse a resume marker.
 */
function resolveTurnPerson(ctx = {}, input = {}) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  if (!c.orgId) return { refusal: refusal('no_org', 'A connect link needs a signed-in person in an organisation. No link was made.') };
  if (c.attachLeaseId) return { refusal: refusal('attached_agent', 'An attached agent cannot ask for a connect link: only the person can, in their own chat. No link was made.') };
  const f = callerFacts(c);
  if (f.serviceKeyAuth) return { refusal: refusal('service_key', NOT_YOUR_TURN) };
  if (f.residentHost) return { refusal: refusal('resident_agent', 'A resident agent cannot ask for a connect link: only the person can, in their own chat. No link was made.') };
  if (f.actorType && String(f.actorType).toLowerCase() !== 'human') return { refusal: refusal('agent_principal', 'An agent cannot ask for a connect link for itself: only the person can, in their own chat. No link was made.') };
  const i = input && typeof input === 'object' ? input : {};
  if (c._claimedApproval || c.scheduled || c.deferred || c.watchTick || i._approvalId != null || i._resumeToken != null) {
    return { refusal: refusal('turn_outlived', 'A connect link is made only while you are in the chat asking for it, never from a resumed, scheduled or deferred run. Ask again in chat. No link was made.') };
  }
  const conv = c.conversationId || c.session_id;
  let driver = null;
  try { driver = conv ? _deps.driverFor(String(conv), String(c.orgId)) : null; } catch { driver = null; }
  if (!driver || !driver.userId || !c.userId || String(driver.userId) !== String(c.userId)) {
    return { refusal: refusal('no_person', NOT_YOUR_TURN) };
  }
  // On /api/v1/tools/execute the conversation must come from the per-turn credential, never the request body.
  if (f.present && !f.conversationFromToken) return { refusal: refusal('no_person', NOT_YOUR_TURN) };
  let live = null;
  try { live = _deps.runningTurn({ orgId: String(c.orgId), userId: String(driver.userId), conversationId: String(conv) }); } catch { live = null; }
  if (!live || (live.status && live.status !== 'running')) {
    return { refusal: refusal('turn_outlived', 'A connect link is made only while you are in the chat asking for it. That turn has ended, so ask again. No link was made.') };
  }
  return { person: { userId: String(driver.userId), orgId: String(c.orgId), conversationId: String(conv) } };
}

async function readJson(res) {
  try { return await res.json(); } catch { return null; }
}

function minutesUntil(iso, fallbackSeconds) {
  const t = Date.parse(iso || '');
  const secs = Number.isFinite(t) ? Math.round((t - Date.now()) / 1000) : Number(fallbackSeconds) || CONNECT_LINK_TTL_SECONDS;
  return Math.max(1, Math.round(secs / 60));
}

async function connectLink(input, ctx) {
  const who = resolveTurnPerson(ctx, input);
  if (who.refusal) return who.refusal;
  const provider = normaliseProvider(input && input.provider);
  if (!provider) return refusal('provider_required', 'Say which account to connect, for example Gmail, iCloud, Outlook, Slack or GitHub.');
  const { userId, orgId, conversationId } = who.person;
  const { buildInternalServiceHeaders } = require('./internalServiceHeaders.js');
  let res;
  try {
    res = await _deps.fetch(`${authBase()}/api/internal/connect/tickets`, {
      method: 'POST',
      headers: buildInternalServiceHeaders({ 'Content-Type': 'application/json', 'x-actor-type': 'service', 'x-actor-id': 'connect-link' }),
      body: JSON.stringify({
        org_id: orgId, user_id: userId, provider,
        requested_by: `agent:${String(ctx.agentId || 'quox').toLowerCase()}`,
        corr: String(ctx.corrId || ctx.correlationId || ctx.turnId || conversationId).slice(0, 120),
      }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return { success: false, error: 'auth_unreachable', message: 'Quox could not reach its sign-in service to make the link. Nothing was made; try again in a minute.' };
  }
  const body = await readJson(res);
  if (res.status !== 201 || !body || typeof body.url !== 'string') {
    const code = (body && typeof body.error === 'string' && body.error) || `http_${res.status}`;
    const plain = (body && typeof body.message === 'string' && body.message)
      || `Quox could not make a connect link for ${labelFor(provider)} (the sign-in service answered ${res.status}). Nothing was made.`;
    return { success: false, error: code, message: plain, ...(Array.isArray(body && body.providers) ? { providers: body.providers } : {}) };
  }
  const label = body.label || labelFor(body.provider || provider);
  const mins = minutesUntil(body.expires_at, body.ttl_seconds);
  return {
    success: true,
    provider: body.provider || provider,
    label,
    ticket_id: body.id,
    link: body.url,
    expires_at: body.expires_at,
    message: `Here is your link to connect ${label}: ${body.url}\nIt works once, for the next ${mins} minutes, and only when you are signed in to Quox as yourself. Open it in your own window or device, and enter the ${label} details on that page, never in this chat.`,
    for_you_only: `This link was made for you and opens only in your own Quox sign-in, so it is useless to anyone else who sees it.`,
    reply_guidance: 'Give the link only to the person who asked, in this conversation, with the message as written. Never ask them for a password or token in chat. To check on it later, call connect_status with ticket_id or provider.',
  };
}

function statusSentence(st) {
  const label = labelFor(st.provider);
  const s = String(st.status || '').toLowerCase();
  if (s === 'connected') return st.summary ? `${String(st.summary).replace(/\.\s*$/, '')}.` : `${label} is connected.`;
  if (s === 'failed') return `Connecting ${label} did not work${st.summary ? `: ${String(st.summary).replace(/\.\s*$/, '')}` : ''}. Nothing was saved. Ask me for a new link to try again.`;
  if (s === 'expired') return `That ${label} link ran out before it was used. Ask me for a new one.`;
  if (s === 'opened') return `You have opened the ${label} link. It finishes when you save the details on that page.`;
  if (s === 'pending') return `The ${label} link is ready but has not been opened yet. It works for ${minutesUntil(st.expires_at, CONNECT_LINK_TTL_SECONDS)} more minutes.`;
  return `The ${label} link is ${s || 'in an unknown state'}.`;
}

// Status only (VULCAN): never the link, the ticket, a form token, a code or a hash, whatever auth sent.
function statusResult(body, fallbackId) {
  return {
    success: true,
    ticket_id: body.id || fallbackId,
    provider: body.provider,
    label: labelFor(body.provider),
    status: body.status,
    connected: body.status === 'connected',
    ...(typeof body.expires_at === 'string' ? { expires_at: body.expires_at } : {}),
    message: statusSentence(body),
  };
}

async function connectStatus(input, ctx) {
  const who = resolveTurnPerson(ctx, input);
  if (who.refusal) return who.refusal;
  const rawId = typeof (input && input.ticket_id) === 'string' ? input.ticket_id.trim() : '';
  if (!rawId) return connectStatusByProvider(input, who.person);
  const id = rawId;
  if (!TICKET_ID_RE.test(id)) return refusal('ticket_id_required', 'Give the ticket_id that connect_link returned.');
  const { userId, orgId } = who.person;
  const { buildInternalServiceHeaders } = require('./internalServiceHeaders.js');
  let res;
  try {
    const q = new URLSearchParams({ user_id: userId, org_id: orgId });
    res = await _deps.fetch(`${authBase()}/api/internal/connect/tickets/${encodeURIComponent(id)}?${q}`, {
      headers: buildInternalServiceHeaders({ 'x-actor-type': 'service', 'x-actor-id': 'connect-status' }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return { success: false, error: 'auth_unreachable', message: 'Quox could not reach its sign-in service to check the link. Try again in a minute.' };
  }
  if (res.status === 404) {
    return { success: false, error: 'not_found', message: 'I cannot find that connect link for you. It may be over a day old or not yours. Ask me for a new one.' };
  }
  const body = await readJson(res);
  if (!res.ok || !body || typeof body.status !== 'string') {
    return { success: false, error: (body && body.error) || `http_${res.status}`, message: `Quox could not read that link's state (the sign-in service answered ${res.status}).` };
  }
  return statusResult(body, id);
}

// No ticket_id in the conversation (the person made the link with the CLI): their newest link for that account.
// The person and org are the verified turn person's only; input never names them.
async function connectStatusByProvider(input, person) {
  const raw = input && input.provider;
  if (typeof raw !== 'string' || !raw.trim()) {
    return refusal('provider_required', `Say which account's link to check, for example ${STATUS_PROVIDER_LIST}, or give the ticket_id connect_link returned.`);
  }
  const provider = normaliseProvider(raw);
  const stored = Object.prototype.hasOwnProperty.call(STATUS_PROVIDERS, provider) ? STATUS_PROVIDERS[provider] : null;
  if (!stored) return refusal('unknown_provider', `Quox has no connect links for that account. I can check ${STATUS_PROVIDER_LIST}.`);
  const label = labelFor(provider);
  const { userId, orgId } = person;
  const { buildInternalServiceHeaders } = require('./internalServiceHeaders.js');
  let res;
  try {
    const q = new URLSearchParams({ user_id: userId, org_id: orgId, provider: stored.join(',') });
    res = await _deps.fetch(`${authBase()}/api/internal/connect/tickets?${q}`, {
      headers: buildInternalServiceHeaders({ 'x-actor-type': 'service', 'x-actor-id': 'connect-status' }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return { success: false, error: 'auth_unreachable', message: 'Quox could not reach its sign-in service to check the link. Try again in a minute.' };
  }
  if (res.status === 404) {
    return { success: false, error: 'not_found', message: `I cannot find a recent connect link for your ${label}. Ask me for a new one.` };
  }
  const body = await readJson(res);
  if (!res.ok || !body || typeof body.status !== 'string') {
    return { success: false, error: (body && body.error) || `http_${res.status}`, message: `Quox could not read the state of your ${label} link (the sign-in service answered ${res.status}).` };
  }
  return statusResult(body, null);
}

// VAULT-OAUTH P4 (proof vault-connect-cli-mint-github, VULCAN 2026-11-23): the connect link facts, one source of truth.
// connect_link's description is built from them, and so are the `vault connect` leaf facts quox_command_lookup returns
// (lib/commandGuidance.js), so a question about a link is answered from a read, never quoted from a tool description.
// The TTL mirrors services/auth/lib/connectTicket.js CONNECT_TICKET_TTL_MS (auth owns the ticket; 10 minutes).
const CONNECT_LINK_TTL_SECONDS = 600;
const CONNECT_LINK_TTL_MINUTES = CONNECT_LINK_TTL_SECONDS / 60;
const CONNECT_LINK_ONE_USE = 'works once';
const CONNECT_LINK_WHO = 'only for the person who asked, in their own sign-in';
const CONNECT_LINK_FACTS = Object.freeze([
  `A connect link ${CONNECT_LINK_ONE_USE} and stays valid for ${CONNECT_LINK_TTL_MINUTES} minutes (${CONNECT_LINK_TTL_SECONDS} seconds) from when it is made; after that it expires and the person asks for a new one.`,
  `It is made ${CONNECT_LINK_WHO}: it opens only when that person is signed in to Quox as themselves, so anyone it is forwarded to cannot use it.`,
]);

const CONNECT_TOOLS = {
  connect_link: {
    name: 'connect_link',
    description: `Make a one-time link for the person you are talking to, to connect one of their accounts (Gmail, iCloud Mail, Outlook, Fastmail, Slack, GitHub) to Quox. Use it when they say 'connect my Gmail' or similar. The link opens a secure Quox page where they enter the app password or token themselves; you never see or handle it. It is made only for the person of this chat turn, ${CONNECT_LINK_ONE_USE}, for ${CONNECT_LINK_TTL_MINUTES} minutes, and only in their own sign-in. Give them the returned message as written. Never ask for a password or token in chat.`,
    input_schema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: "Which account to connect: gmail, icloud, outlook, fastmail, slack or github." },
      },
      required: ['provider'],
      additionalProperties: false,
    },
    execute: (input, ctx) => connectLink(input, ctx),
  },
  connect_status: {
    name: 'connect_status',
    description: "Say where a connect link (from connect_link, or one the person made with the CLI) has got to, in plain words: not opened yet, opened, connected (with what Quox found), failed (and why) or expired. Give ticket_id when you have it; otherwise give provider and it reads the person's newest link for that account. Only for the person who asked for that link, in their own chat.",
    input_schema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string', description: 'The ticket_id connect_link returned.' },
        provider: {
          type: 'string',
          enum: Object.keys(STATUS_PROVIDERS),
          description: "Which account's link to check, e.g. github or gmail. Use it when you do not have the ticket_id (for example the person made the link with the CLI).",
        },
      },
      required: [],
      additionalProperties: false,
    },
    execute: (input, ctx) => connectStatus(input, ctx),
  },
};

function _setDepsForTest(d) { _deps = { ..._deps, ...(d || {}) }; }
function _resetForTest() { _deps = DEFAULT_DEPS(); }

module.exports = { CONNECT_TOOLS, CONNECT_LINK_TTL_SECONDS, CONNECT_LINK_TTL_MINUTES, CONNECT_LINK_ONE_USE, CONNECT_LINK_WHO, CONNECT_LINK_FACTS, resolveTurnPerson, normaliseProvider, statusSentence, configureTurnRegistry, _setDepsForTest, _resetForTest };
