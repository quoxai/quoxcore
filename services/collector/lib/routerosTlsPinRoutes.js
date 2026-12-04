'use strict';
/**
 * quoxai/quox#1752: the per-org RouterOS TLS pin routes, extracted from
 * server.js so the admin gate and the audit event are tested against the real
 * store (server.js is a monolith that cannot be required).
 *
 *   GET    /api/v1/mikrotik/tls-pin   any authenticated org member: this org's pin + which pin is in effect
 *   PUT    /api/v1/mikrotik/tls-pin   { fingerprint }  HUMAN org admin only; audited
 *   DELETE /api/v1/mikrotik/tls-pin   HUMAN org admin only; audited
 *
 * Writes take the org from the verified token (req.user.org_id), never the
 * body, and reject service keys and agent tokens (requireHumanAdmin), the same
 * gate the org platform-flag PATCH uses, then need a verified step-up token
 * (scope 'override', always enforced, VULCAN). Each set/clear writes an AEE audit
 * envelope naming the actor and the fingerprint. Nothing here dials a router:
 * the operator reads the fingerprint with `quox router trust --show` and
 * compares it out of band first (never trust on first use).
 */

const { readPolicy, formatFingerprint } = require('./routerosTransport.js');

const STEP_UP_OPTS = Object.freeze({
  scope: 'override',
  alwaysEnforce: true,
  message: "Changing which router certificate this org trusts must be confirmed by a person with their step-up PIN",
});

function defaultRequireStepUp(...a) {
  return require('../utils/stepUp.js').requireStepUp(...a);
}

function storeUnreadable(res, err) {
  return res.status(503).json({
    success: false,
    error: 'pin_store_unreadable',
    detail: `The router TLS pin store could not be read (${err.message}); every org's router connection is refused until it is repaired. Nothing was changed.`,
  });
}

/**
 * VULCAN (#1752): resolve the org's pin before any router call. A torn or
 * unreadable pin store is a REFUSAL for every org (logged and audited), never
 * an empty answer that would fall back to the instance pin/CA.
 * server.js performRouterosRequest() calls this, then the transport.
 * @returns {{ok: true, orgPin: string|null} | {ok: false, refusal: object}}
 */
function resolveOrgRouterosPin(orgId, { loadRouterosTlsPin, auditOp, log = console, host = null }) {
  try {
    const rec = orgId ? loadRouterosTlsPin(orgId) : null;
    return { ok: true, orgPin: rec ? rec.fingerprint : null };
  } catch (err) {
    if (!err || err.code !== 'PIN_STORE_UNREADABLE') throw err;
    log.error(`[SECURITY] RouterOS request for org=${orgId} refused: ${err.message}. Nothing was sent; repair or remove the pin store.`);
    try {
      auditOp('ops.mikrotik.tls_pin.store_unreadable', { org_id: orgId || null, host, reason: err.message }, { from: 'system.collector' });
    } catch { /* audit is best effort; the refusal stands */ }
    return {
      ok: false,
      refusal: {
        success: false,
        code: 'ROUTER_PIN_STORE_UNREADABLE',
        status: 503,
        error: `router identity could not be checked: the router TLS pin store is unreadable (${err.message}); nothing was sent.`,
      },
    };
  }
}

function view(rec) {
  if (!rec) return null;
  return {
    sha256: rec.fingerprint,
    fingerprint: formatFingerprint(rec.fingerprint),
    set_by: rec.setBy || null,
    set_by_label: rec.setByLabel || null,
    set_at: rec.setAt || null,
  };
}

function createRouterosTlsPinHandlers({ store, requireHumanAdmin, requireStepUp = defaultRequireStepUp, auditOp, resolveOrgId, env = process.env }) {
  function show(req, res) {
    const orgId = resolveOrgId(req);
    // HYPERION-NEXT P12: a user with no organisation is refused, never read as the org 'default'.
    if (!orgId) return res.status(403).json({ success: false, reason: 'no_org', error: 'this account belongs to no organisation, so it has no router' });
    let rec;
    try { rec = store.loadRouterosTlsPin(orgId); } catch (err) { return storeUnreadable(res, err); }
    const instance = readPolicy(env);
    const instancePin = instance.pins.length > 0;
    let effective = 'none';
    if (rec) effective = 'org';
    else if (instancePin) effective = 'instance';
    else if (instance.caFile) effective = 'instance_ca';
    return res.json({
      success: true,
      org_pin: view(rec),
      instance_pin_configured: instancePin,
      instance_ca_configured: Boolean(instance.caFile),
      effective,
    });
  }

  function set(req, res) {
    if (!requireHumanAdmin(req, res, 'Only an org admin can set the router TLS pin')) return;
    if (!requireStepUp(req, res, STEP_UP_OPTS)) return;
    const orgId = req.user?.org_id;
    if (!orgId) return res.status(403).json({ success: false, error: 'org_id required' });
    const raw = req.body?.fingerprint ?? req.body?.sha256;
    const hex = store.normaliseTlsPin(raw);
    if (!hex) {
      return res.status(400).json({
        success: false,
        error: 'invalid_fingerprint',
        detail: 'Give one SHA-256 certificate fingerprint: 64 hex characters, colons optional (from `quox router trust --show`).',
      });
    }
    let prev;
    let rec;
    try {
      prev = store.loadRouterosTlsPin(orgId);
      rec = store.setRouterosTlsPin(orgId, hex, { actorId: req.user?.id, actorLabel: req.user?.email || req.user?.id });
    } catch (err) {
      if (err && err.code === 'PIN_STORE_UNREADABLE') return storeUnreadable(res, err);
      throw err;
    }
    auditOp('ops.mikrotik.tls_pin.set', {
      org_id: orgId,
      fingerprint: formatFingerprint(hex),
      previous_fingerprint: prev ? formatFingerprint(prev.fingerprint) : null,
      actor_id: req.user?.id || null,
      actor_label: req.user?.email || null,
    }, { from: `human.${req.user?.id || 'unknown'}` });
    return res.json({ success: true, org_pin: view(rec), effective: 'org' });
  }

  function clear(req, res) {
    if (!requireHumanAdmin(req, res, 'Only an org admin can clear the router TLS pin')) return;
    if (!requireStepUp(req, res, STEP_UP_OPTS)) return;
    const orgId = req.user?.org_id;
    if (!orgId) return res.status(403).json({ success: false, error: 'org_id required' });
    let prev;
    try { prev = store.clearRouterosTlsPin(orgId); } catch (err) {
      if (err && err.code === 'PIN_STORE_UNREADABLE') return storeUnreadable(res, err);
      throw err;
    }
    auditOp('ops.mikrotik.tls_pin.cleared', {
      org_id: orgId,
      fingerprint: prev ? formatFingerprint(prev.fingerprint) : null,
      actor_id: req.user?.id || null,
      actor_label: req.user?.email || null,
    }, { from: `human.${req.user?.id || 'unknown'}` });
    const instance = readPolicy(env);
    return res.json({
      success: true,
      cleared: Boolean(prev),
      effective: instance.pins.length > 0 ? 'instance' : (instance.caFile ? 'instance_ca' : 'none'),
    });
  }

  return { show, set, clear };
}

module.exports = { createRouterosTlsPinHandlers, resolveOrgRouterosPin, STEP_UP_OPTS };
