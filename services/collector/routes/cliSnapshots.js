'use strict';
/**
 * QUOXON chatgen-doctor / chatgen-config-profile-list: the person's own CLI snapshots (lib/cliSnapshots.js).
 *
 *   POST /api/v1/cli-snapshots/:kind   kind = doctor | profiles. The person's own direct login ONLY: a service key,
 *                                      an MCP token, an agent, agent_ops or attach-bound credential is 403. The body
 *                                      is reduced to the allowlist; a secret-shaped field is 400.
 * Rows are keyed (org, person, kind) in the request's resolved org (VULCAN 2026-11-16).
 *   GET  /api/v1/cli-snapshots/:kind   the caller's OWN latest snapshot in this org, with its age. Never another person's, not
 *                                      even for an org admin: any other caller (another person, an agent, an attached
 *                                      session, a service) or no snapshot is 404.
 *
 * The GET is what `quox snapshots doctor|profiles` reads, so a conversation (quox_cli runs as the caller) can answer
 * "is my setup healthy" from the person's last run without ever running doctor or touching their CLI config.
 */

const { Router } = require('express');
const store = require('../lib/cliSnapshots.js');
const { isNonHumanPrincipal } = require('../utils/actorType.js');

let deps = { db: null, now: () => Date.now(), auditOp: null, resolveOrgId: null };
function init(injected = {}) {
  deps = { ...deps, ...injected };
  if (deps.db) store.ensure(deps.db);
}

/** A plain signed-in person, nothing else: no service key, no MCP token, no agent/agent_ops/attach marker. */
function personId(req) {
  if (!req || req.service === true || req.mcpToken || isNonHumanPrincipal(req)) return null;
  const id = req.user && (req.user.id || req.user.sub);
  return id ? String(id) : null;
}

/** The request's resolved org (server.js resolveRequestOrgId: a person is locked to their token's org), or null. */
function orgOf(req) {
  const o = typeof deps.resolveOrgId === 'function' ? deps.resolveOrgId(req) : (req && req.user && req.user.org_id);
  return o && o !== 'default' ? String(o) : null;
}

function postSnapshot(req, res) {
  const kind = req.params && req.params.kind;
  if (!store.KINDS.includes(kind)) return res.status(404).json({ success: false, error_code: 'unknown_kind', error: `kind must be one of ${store.KINDS.join(', ')}` });
  const userId = personId(req);
  if (!userId) {
    return res.status(403).json({ success: false, error_code: 'person_only', error: 'A CLI snapshot is written only by a person running quox on their own login, never by an agent, an attached session or a service, so nothing was stored.' });
  }
  const orgId = orgOf(req);
  if (!orgId) return res.status(403).json({ success: false, error_code: 'org_required', error: 'A CLI snapshot belongs to an organization, and this login has none, so nothing was stored.' });
  if (!deps.db) return res.status(503).json({ success: false, error_code: 'store_unavailable', error: 'snapshot store unavailable' });
  let clean;
  try {
    clean = store.sanitize(kind, req.body);
  } catch (e) {
    return res.status(e.status || 400).json({ success: false, error_code: e.code || 'invalid_body', error: e.message });
  }
  const saved = store.save(deps.db, { orgId, userId, kind, body: clean.body, now: deps.now() });
  if (typeof deps.auditOp === 'function') {
    try {
      deps.auditOp('quox.cli.snapshot.stored', { org_id: orgId, kind, user_id: userId, items: (clean.body.checks || clean.body.profiles || []).length, stripped: clean.stripped }, { from: `human.${userId}` });
    } catch { /* the receipt is best-effort; the store write already happened */ }
  }
  return res.json({ success: true, kind, captured_at: saved.captured_at, stripped: clean.stripped });
}

function getSnapshot(req, res) {
  const kind = req.params && req.params.kind;
  // The same person only: an agent, attached session or service gets the same 404 as another person.
  const userId = personId(req);
  const notFound = () => res.status(404).json({ success: false, error_code: 'no_snapshot', error: `No ${kind === 'profiles' ? 'quox config profile list' : 'quox doctor'} snapshot for you yet. Run it once in your own terminal, signed in, and it is kept here.` });
  const orgId = orgOf(req);
  if (!store.KINDS.includes(kind) || !userId || !orgId || !deps.db) return notFound();
  const snap = store.read(deps.db, { orgId, userId, kind, now: deps.now() });
  if (!snap) return notFound();
  return res.json({ success: true, ...snap });
}

const router = Router();
router.post('/:kind', postSnapshot);
router.get('/:kind', getSnapshot);

module.exports = { router, init, postSnapshot, getSnapshot, personId };
