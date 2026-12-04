/**
 * SLOTS-TMUX step B — collector control plane for the dev.sessions tmux
 * (interactive) path.
 *
 * The executor lives host-side in quoxagent (internal/plugins/dev/sessions:
 * one persistent `tmux -C` control-mode client per host, sessions survive
 * detach). This module is ONLY the governed reach-through: it builds a
 * signed JobEnvelope naming a dev.sessions method, has the auth oracle sign
 * it, delivers it over Bastion to the agent's loopback /api/v1/dev/invoke,
 * and parses the response. Same signing contract as devLoopSpawner
 * (goJsonStringify over the Job in Go struct-field order).
 *
 * Bastion's /api/v1/exec has a HARDCODED 60s ceiling (exec.go, known
 * incident, unfixed). That ceiling never binds a session's LIFETIME here by
 * construction: every route below is one short envelope delivery (curl -m
 * 25 inside a 45s Bastion call); the interactive session itself lives on
 * the host's tmux server between calls. Nothing in this file may ever wait
 * on a session — only on a single method invocation.
 *
 * Route surface (wired in server.js, service/user auth, same posture as the
 * structured /api/v1/dev-sessions/spawn seam):
 *   GET    /api/v1/dev-sessions/tmux/:hostId                       list
 *   POST   /api/v1/dev-sessions/tmux/:hostId            {name?, backend?}
 *   POST   /api/v1/dev-sessions/tmux/:hostId/:sessionId/keys    {keys}
 *          (AS-0: human org owner/admin, or a resident on its own host)
 *   GET    /api/v1/dev-sessions/tmux/:hostId/:sessionId/pane
 *   DELETE /api/v1/dev-sessions/tmux/:hostId/:sessionId           kill
 */

const crypto = require('crypto');
const { goJsonStringify, rfc3339Utc, AGENT_API_URL } = require('./devLoopSpawner.js');
const { callerCanAccessOrg } = require('./devServerSkillPacksStore.js');
const { deriveActorType } = require('../utils/actorType.js');
const { deriveCallerIdentity } = require('./devSlotMessagesStore.js');

const DEV_SESSIONS_CAPABILITY = 'dev.sessions';

// Interactive pane backends the agent knows how to launch. 'shell' is the
// default: a plain login shell, tmux's own default when no command given.
const TMUX_BACKENDS = ['shell', 'claude', 'codex'];

// tmux rejects ':' and '.' in session names; keep it tighter than that so a
// name is always safe inside evidence strings and CLI output too.
const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// Keys ride inside a base64 envelope inside a Bastion ssh command line;
// cap them well below anything that could stress that path. Interactive
// input is lines, not documents.
const MAX_KEYS_LENGTH = 4096;

/**
 * Build the envelope (unsigned) + the exact bytes the oracle must sign,
 * for any dev.sessions method. Pure — tests pin its output.
 */
function buildDevSessionsEnvelope({ envelopeId, createdAt, expiresAt, method, input, correlationId }) {
  const job = {
    type: 'tool',
    name: `dev-sessions-${method} ${correlationId}`,
    tool: `${DEV_SESSIONS_CAPABILITY}.${method}`,
    inputs: [{ name: 'input.json', content: JSON.stringify(input || {}) }],
    requester: 'collector.dev-sessions',
    correlation_id: correlationId,
  };
  const signedBytes = envelopeId + createdAt + goJsonStringify(job);
  const envelope = {
    version: '1',
    id: envelopeId,
    job,
    created_at: createdAt,
    expires_at: expiresAt,
  };
  return { envelope, signedBytes };
}

/**
 * AS-0 (VULCAN review): the Bastion command for a dev.sessions delivery is a
 * FIXED curl that reads the signed envelope from STDIN. The envelope (which
 * for send-keys carries the raw keystrokes) never appears in the command, so
 * it never lands in Bastion's exec audit log (LogCommandExec logs req.Command)
 * or in the host's process list. Bastion pipes `stdin` to the remote command
 * and audits only its sha256 + length (QuoxBastion exec stdin, WAZ-1).
 */
function buildStdinDeliveryCommand(agentApiUrl = AGENT_API_URL) {
  return `curl -s -m 25 -X POST -H 'Content-Type: application/json' --data-binary @- ${agentApiUrl}/api/v1/dev/invoke`;
}

/**
 * Sign + deliver one dev.sessions method invocation to hostId and return
 * the agent's output object. Throws with a real reason on any failure — an
 * invocation that didn't reach the agent must never look like one that did.
 */
async function deliverDevSessionsInvoke({ orgId, hostId, method, input, signFn, deliverFn, agentApiUrl }) {
  const envelopeId = `dvs_${crypto.randomBytes(12).toString('hex')}`;
  const correlationId = envelopeId;
  const now = new Date();
  const createdAt = rfc3339Utc(now);
  const expiresAt = rfc3339Utc(new Date(now.getTime() + 5 * 60 * 1000));

  const { envelope, signedBytes } = buildDevSessionsEnvelope({
    envelopeId, createdAt, expiresAt, method, input, correlationId,
  });

  const canonicalBytesHex = Buffer.from(signedBytes, 'utf8').toString('hex');
  const signed = await signFn(orgId, canonicalBytesHex);
  if (!signed || !signed.signature || !signed.key_id) {
    throw new Error('devSessionsProxy: signing oracle returned an incomplete response');
  }
  envelope.signature = Buffer.from(signed.signature, 'hex').toString('base64');
  envelope.key_id = signed.key_id;

  // AS-0: envelope as stdin only. deliverFn must be stdin-capable and must
  // fail when Bastion does not acknowledge the stdin (callBastion checks the
  // per-target stdin_sha256 ack); there is NO fallback to the argv path.
  const command = buildStdinDeliveryCommand(agentApiUrl);
  const result = await deliverFn(hostId, command, { stdin: JSON.stringify(envelope) });
  if (!result || !result.success) {
    throw new Error(`devSessionsProxy: delivery to ${hostId} failed: ${result && (result.error || result.stderr) || 'no result'}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`devSessionsProxy: agent response was not JSON: ${String(result.stdout).slice(0, 300)}`);
  }
  if (parsed.status !== 'ok') {
    const reason = (parsed && (parsed.error || JSON.stringify(parsed))) || 'unknown';
    const err = new Error(`agent refused ${DEV_SESSIONS_CAPABILITY}.${method}: ${String(reason).slice(0, 500)}`);
    err.agentRefusal = true;
    throw err;
  }
  return parsed.output || {};
}

/**
 * Shared host gate: the target host must be a registered dev server with
 * dev.sessions enabled by its verified profile, AND owned by the
 * authenticated caller's own org (see callerCanAccessOrg in
 * devServerSkillPacksStore.js — without this check any authenticated user of
 * ANY org could create/list/send-keys-into/kill an interactive tmux session
 * on another org's dev host just by knowing its host_id). Returns the row or
 * writes the HTTP refusal and returns null.
 */
function requireSessionsHost(req, res, getServer, hostId) {
  const server = getServer(hostId);
  if (!server) {
    res.status(404).json({ error: `unknown dev server: ${hostId}` });
    return null;
  }
  // AS-0 (VULCAN review, FND_01M76QPYQJ0V5SZ6YQK285J1ZT): a service key may not
  // drive ANY tmux route. No service credential is org-bound (its org is
  // whatever the caller names), so it could otherwise read, create in, or kill
  // another org's live sessions. No service-key caller of these routes exists
  // (the in-process dev_* chat tools run the handlers as a USER request; the
  // reaper and the slot resident gate call invoke directly, not these routes).
  if (deriveActorType(req) === 'service') {
    res.status(403).json({ error: 'service keys may not drive dev sessions' });
    return null;
  }
  // QUOXTRUST FND_..SPCJ (cross-org host control): a caller may only act on a host in
  // their OWN org.
  if (!callerCanAccessOrg(req, server.org_id)) {
    res.status(403).json({ error: 'org_scope_mismatch' });
    return null;
  }
  const enabled = Array.isArray(server.enabled_capabilities) ? server.enabled_capabilities : [];
  if (!enabled.includes(DEV_SESSIONS_CAPABILITY)) {
    res.status(409).json({ error: `${DEV_SESSIONS_CAPABILITY} is not enabled on ${hostId} (enabled: ${enabled.join(', ') || 'none'})` });
    return null;
  }
  return server;
}

/**
 * AS-0 (QUOXIDENTITY Agent Sessions, QuoxSecurity engagement): who may TYPE
 * into a live session. Typing is the most dangerous dev-sessions write (it is
 * arbitrary input to a live agent or shell), so it is narrower than the
 * host gate above:
 *   - a HUMAN org owner/admin of the host's org (isHumanAdmin, injected from
 *     utils/httpAuth.js: never a service key, never an agent-operated token);
 *   - the ONE narrow non-human allowance: a resident token (agent_id +
 *     resident_host, minted by services/auth resident-identity, org-bound)
 *     typing into a session on ITS OWN host, in its own org. That is the
 *     warden pump (cli/lib/commands/devSupervisor.js runWardenCycle ->
 *     cli/lib/core/residentPump.js), relaying slot messages to its resident.
 * Everything else is 403: org members, every service key (no service
 * credential is org-bound; its org is whatever the caller names, so allowing
 * one would let the shared key type into ANY org's session), generic agent
 * tokens, qmcp tokens, attach leases and agent_ops sessions, whatever role
 * they hold. Fails CLOSED when isHumanAdmin is not wired.
 * Returns {ok:true, actorKind, actorId} or {ok:false, status, error}.
 */
function authorizeSendKeys(req, server, hostId, isHumanAdmin) {
  // Synchronous part only; the resident's live registry + warded-session
  // checks run in verifyResidentSendKeys below (async).
  const actor = deriveActorType(req);
  if (actor === 'service') {
    return { ok: false, status: 403, error: 'service keys may not type into a live session' };
  }
  if (actor === 'agent') {
    const u = req.user || {};
    const isResidentHere = !req.mcpToken && !!u.agent_id && !!u.resident_host
      && u.resident_host === hostId && callerCanAccessOrg(req, server.org_id);
    if (isResidentHere) return { ok: true, actorKind: 'resident', actorId: String(u.agent_id) };
    return { ok: false, status: 403, error: 'agents may not type into a live session (only a resident, on its own host)' };
  }
  if (actor === 'human') {
    if (!callerCanAccessOrg(req, server.org_id)) {
      return { ok: false, status: 403, error: 'org_scope_mismatch' };
    }
    if (typeof isHumanAdmin !== 'function' || !isHumanAdmin(req)) {
      return { ok: false, status: 403, error: 'typing into a live session requires an org owner or admin' };
    }
    const u = req.user || {};
    return { ok: true, actorKind: 'human_admin', actorId: String(u.id || u.userId || u.email || 'human') };
  }
  return { ok: false, status: 401, error: 'authentication required' };
}

/**
 * AS-0 (VULCAN review): the resident allowance is pinned and re-verified.
 *  - target: the tmux session id that a slot in the caller's org holds
 *    INTERACTIVELY on this host (exactly what the warden pump types into,
 *    devSupervisor runWardenCycle: slot.holder_session where holder_kind is
 *    'interactive' and host_id matches). Never by name, never another session:
 *    on a dev host the default CLI login IS the resident, so without this pin
 *    any session on the box could type into any other.
 *  - identity: re-read LIVE (no cache) from the auth resident registry for the
 *    JWT's org + agent_id; must be status 'active', same org, same user, and
 *    host_id equal to the JWT resident_host and the route host. A revoked
 *    resident stops at once, not when its token expires.
 * Fails closed: missing deps -> 403, registry unreachable -> 503.
 * Returns null when allowed, else {status, error}.
 */
async function verifyResidentSendKeys(req, { hostId, sessionId, byName, verifyResidentIdentity, isWardedSession }) {
  if (typeof verifyResidentIdentity !== 'function' || typeof isWardedSession !== 'function') {
    return { status: 403, error: 'resident send-keys is not available (resident checks not wired)' };
  }
  const u = req.user || {};
  const orgId = u.org_id || u.orgId || null;
  const agentId = String(u.agent_id);
  if (byName) return { status: 403, error: 'a resident may only type into its warded session, by id' };
  let warded = false;
  try {
    warded = !!(await isWardedSession({ orgId, hostId, sessionId, residentIdentity: `resident:${u.resident_host}` }));
  } catch { warded = false; }
  if (!warded) return { status: 403, error: 'a resident may only type into a session it created on this host that no other identity holds' };
  let row;
  try {
    row = await verifyResidentIdentity({ orgId, agentId });
  } catch (err) {
    return { status: 503, error: `could not verify the resident identity right now (${String(err && err.message || err).slice(0, 120)}); nothing was sent` };
  }
  const ok = !!row && row.status === 'active' && row.org_id === orgId && row.user_id === agentId
    && row.host_id === hostId && row.host_id === u.resident_host;
  if (!ok) return { status: 403, error: 'resident identity is not active for this host' };
  return null;
}

// The only part of a keys line ever kept verbatim in evidence: the warden
// pump's structural marker `[slot:<name> <role>]` (residentPump.js
// buildPumpLines). It is built by code, never typed, so it carries no secret.
const PUMP_PREFIX_RE = /^\[slot:[A-Za-z0-9_-]{1,64} [a-z]{1,16}\]/;

/**
 * AS-0: evidence form of a keys line. Never the raw text: length + sha256
 * (lets an auditor holding a claimed line prove it was or was not the one
 * sent) + the pump marker when present. NOTE: a sha256 of a SHORT secret is
 * guessable offline; see STATUS_AND_LIMITS_DEV_SESSIONS.md.
 */
function redactKeysForEvidence(keys) {
  const text = String(keys);
  const out = {
    keys_redacted: true,
    keys_length: text.length,
    keys_sha256: crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
  };
  const m = PUMP_PREFIX_RE.exec(text);
  if (m) out.keys_prefix = m[0];
  return out;
}

/** Map an invoke failure onto the response: 422 agent refusal, 502 transport. */
function writeInvokeError(res, err) {
  const status = err && err.agentRefusal ? 422 : 502;
  return res.status(status).json({ error: String(err && err.message || err) });
}

/** Fire-and-forget evidence emit — never blocks or fails the request. */
function emitSessionEvidence(emitEnvelope, intent, hostId, payload) {
  if (typeof emitEnvelope !== 'function') return;
  try {
    emitEnvelope({
      type: 'event',
      from: 'collector.dev-sessions',
      to: 'audit.dev_sessions',
      intent,
      corr: `DEV_TMUX_${hostId}_${payload.session_id || payload.name || 'new'}`,
      payload: { host_id: hostId, ...payload },
    });
  } catch { /* evidence is best-effort here */ }
}

/**
 * POST /api/v1/dev-sessions/tmux/:hostId — create an interactive tmux
 * session on the host. Body: {name?, backend?} (backend defaults to shell).
 */
function createTmuxNewHandler(deps) {
  const { getServer, invoke, resolveOrgId, emitEnvelope, recordSessionOwner } = deps;
  return async function tmuxNewHandler(req, res) {
    const hostId = req.params.hostId;
    const { name, backend } = req.body || {};
    const chosenBackend = backend === undefined || backend === null || backend === '' ? 'shell' : backend;
    if (!TMUX_BACKENDS.includes(chosenBackend)) {
      return res.status(400).json({ error: `backend must be one of: ${TMUX_BACKENDS.join(', ')}` });
    }
    if (name !== undefined && name !== null && name !== '' && !SESSION_NAME_RE.test(String(name))) {
      return res.status(400).json({ error: 'name must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}' });
    }
    const server = requireSessionsHost(req, res, getServer, hostId);
    if (!server) return;

    const input = { backend: chosenBackend };
    if (name) input.name = String(name);
    try {
      const output = await invoke({ orgId: resolveOrgId(req), hostId, method: 'new-session', input });
      // AS-0 (VULCAN review round 2): record WHO created this session, from the
      // verified token (never the body). It is the only proof of ownership the
      // resident send-keys pin and resident slot checkouts accept. A failed
      // record leaves the session unowned, which only ever fails closed.
      const ownerIdentity = deriveCallerIdentity(req);
      if (typeof recordSessionOwner === 'function' && output && output.session_id) {
        try {
          await recordSessionOwner({ orgId: server.org_id, hostId, sessionId: String(output.session_id), name: output.name, ownerIdentity });
        } catch (err) {
          console.error(`[DevSessions] could not record the owner of ${output.session_id} on ${hostId}: ${err.message}`);
        }
      }
      emitSessionEvidence(emitEnvelope, 'quox.dev.sessions.new', hostId, {
        session_id: output.session_id, name: output.name, backend: chosenBackend, owner_identity: ownerIdentity,
      });
      return res.json({ host_id: hostId, ...output });
    } catch (err) {
      return writeInvokeError(res, err);
    }
  };
}

/** GET /api/v1/dev-sessions/tmux/:hostId — live sessions on the host. */
function createTmuxListHandler(deps) {
  const { getServer, invoke, resolveOrgId } = deps;
  return async function tmuxListHandler(req, res) {
    const hostId = req.params.hostId;
    if (!requireSessionsHost(req, res, getServer, hostId)) return;
    try {
      const output = await invoke({ orgId: resolveOrgId(req), hostId, method: 'list-sessions', input: {} });
      return res.json({ host_id: hostId, ...output });
    } catch (err) {
      return writeInvokeError(res, err);
    }
  };
}

/**
 * POST /api/v1/dev-sessions/tmux/:hostId/:sessionId/keys — inject one line
 * of input (the agent appends Enter). Body: {keys}.
 */
function createTmuxSendKeysHandler(deps) {
  const { getServer, invoke, resolveOrgId, emitEnvelope, isHumanAdmin, verifyResidentIdentity, isWardedSession, verifySessionTarget } = deps;
  return async function tmuxSendKeysHandler(req, res) {
    const hostId = req.params.hostId;
    const sessionId = req.params.sessionId;
    // ?by=name: the identifier is the tmux session NAME (orphans have no id).
    const byName = !!(req.query && req.query.by === 'name');
    const { keys } = req.body || {};
    if (typeof keys !== 'string' || keys.length === 0) {
      return res.status(400).json({ error: 'keys is required' });
    }
    if (keys.length > MAX_KEYS_LENGTH) {
      return res.status(400).json({ error: `keys must be at most ${MAX_KEYS_LENGTH} characters` });
    }
    const ident = byName ? { name: sessionId } : { session_id: sessionId };
    // AS-0: refuse service keys and non-resident agents before touching the
    // host row at all; the host gate below then applies 404/org/409.
    const early = deriveActorType(req);
    if (early === 'service' || early === null) {
      const verdict = authorizeSendKeys(req, {}, hostId, isHumanAdmin);
      emitSessionEvidence(emitEnvelope, 'quox.dev.sessions.send_keys_denied', hostId, {
        ...ident, ...redactKeysForEvidence(keys), actor_type: early, reason: verdict.error,
      });
      return res.status(verdict.status).json({ error: verdict.error });
    }
    const server = requireSessionsHost(req, res, getServer, hostId);
    if (!server) return;
    let verdict = authorizeSendKeys(req, server, hostId, isHumanAdmin);
    if (verdict.ok && verdict.actorKind === 'resident') {
      const refusal = await verifyResidentSendKeys(req, { hostId, sessionId, byName, verifyResidentIdentity, isWardedSession });
      if (refusal) verdict = { ok: false, ...refusal };
    }
    if (!verdict.ok) {
      emitSessionEvidence(emitEnvelope, 'quox.dev.sessions.send_keys_denied', hostId, {
        ...ident, ...redactKeysForEvidence(keys), actor_type: early, reason: verdict.error,
      });
      return res.status(verdict.status).json({ error: verdict.error });
    }
    // AS-0 (VULCAN round 2, name aliasing): quoxagent types by tmux NAME, so a
    // stale id could reach a newer session that reused the name. Before a by-id
    // send, prove the id still names exactly one live session with its recorded
    // name. Fails closed: unwired or unable to check = 503, mismatch = 409.
    if (!byName) {
      let target;
      try {
        if (typeof verifySessionTarget !== 'function') throw new Error('session target check not wired');
        target = await verifySessionTarget({ orgId: server.org_id, hostId, sessionId });
      } catch (err) {
        emitSessionEvidence(emitEnvelope, 'quox.dev.sessions.send_keys_denied', hostId, {
          ...ident, ...redactKeysForEvidence(keys), actor_type: early, reason: 'session_unverified',
        });
        return res.status(503).json({ error: 'session_unverified', message: `could not prove session ${sessionId} is the live session it was created as (${String(err && err.message || err).slice(0, 120)}); nothing was sent` });
      }
      if (!target || target.ok !== true) {
        emitSessionEvidence(emitEnvelope, 'quox.dev.sessions.send_keys_denied', hostId, {
          ...ident, ...redactKeysForEvidence(keys), actor_type: early, reason: (target && target.code) || 'session_mismatch',
        });
        const status = target && target.code === 'session_unverified' ? 503 : 409;
        return res.status(status).json({ error: (target && target.code) || 'session_mismatch', message: (target && target.message) || 'session target could not be proven' });
      }
    }
    try {
      const output = await invoke({
        orgId: resolveOrgId(req), hostId, method: 'send-keys',
        input: { ...ident, keys },
      });
      // AS-0: evidence proves WHO typed WHAT-SHAPED input into which session,
      // never the keystrokes themselves (they can be secrets).
      emitSessionEvidence(emitEnvelope, 'quox.dev.sessions.send_keys', hostId, {
        ...ident, ...redactKeysForEvidence(keys),
        actor_kind: verdict.actorKind, actor_id: verdict.actorId,
      });
      return res.json({ host_id: hostId, ...output });
    } catch (err) {
      return writeInvokeError(res, err);
    }
  };
}

/** GET /api/v1/dev-sessions/tmux/:hostId/:sessionId/pane — read the pane. */
function createTmuxPaneHandler(deps) {
  const { getServer, invoke, resolveOrgId } = deps;
  return async function tmuxPaneHandler(req, res) {
    const hostId = req.params.hostId;
    const sessionId = req.params.sessionId;
    const byName = !!(req.query && req.query.by === 'name');
    if (!requireSessionsHost(req, res, getServer, hostId)) return;
    try {
      const output = await invoke({
        orgId: resolveOrgId(req), hostId, method: 'capture-pane',
        input: byName ? { name: sessionId } : { session_id: sessionId },
      });
      return res.json({ host_id: hostId, ...output });
    } catch (err) {
      return writeInvokeError(res, err);
    }
  };
}

/**
 * DELETE /api/v1/dev-sessions/tmux/:hostId/:sessionId — kill the session.
 * `?by=name` treats the identifier as the tmux session NAME instead of the
 * agent session id: an orphan (survived an agent restart) has no session_id
 * in the tmux truth list, so its name is its only handle.
 */
function createTmuxKillHandler(deps) {
  const { getServer, invoke, resolveOrgId, emitEnvelope } = deps;
  return async function tmuxKillHandler(req, res) {
    const hostId = req.params.hostId;
    const sessionId = req.params.sessionId;
    const byName = !!(req.query && req.query.by === 'name');
    if (!requireSessionsHost(req, res, getServer, hostId)) return;
    try {
      const output = await invoke({
        orgId: resolveOrgId(req), hostId, method: 'kill-session',
        input: byName ? { name: sessionId } : { session_id: sessionId },
      });
      emitSessionEvidence(emitEnvelope, 'quox.dev.sessions.kill', hostId,
        byName ? { name: sessionId } : { session_id: sessionId });
      return res.json({ host_id: hostId, ...output });
    } catch (err) {
      return writeInvokeError(res, err);
    }
  };
}

module.exports = {
  DEV_SESSIONS_CAPABILITY,
  TMUX_BACKENDS,
  MAX_KEYS_LENGTH,
  buildDevSessionsEnvelope,
  deliverDevSessionsInvoke,
  createTmuxNewHandler,
  createTmuxListHandler,
  createTmuxSendKeysHandler,
  createTmuxPaneHandler,
  createTmuxKillHandler,
  authorizeSendKeys,
  verifyResidentSendKeys,
  redactKeysForEvidence,
  buildStdinDeliveryCommand,
};
