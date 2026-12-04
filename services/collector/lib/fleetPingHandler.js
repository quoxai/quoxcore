/**
 * quoxbastion#34 - POST /api/v1/fleet/ping.
 *
 * A governed way to refresh Bastion's host state. Bastion's own
 * GET|POST /api/v1/ping dials every host's SSH port and writes
 * state/health/last_seen; until now only the dashboard browser client could
 * trigger it. This handler proxies that call with the server-held bearer
 * token (never logged, never returned), gates it to org admins and emits a
 * `quox.fleet.ping` AEE envelope with counts and the actor.
 *
 * Factory so it is testable without booting the server.js monolith.
 */
'use strict';

function normaliseResult(r) {
  const o = r && typeof r === 'object' ? r : {};
  const lat = o.latency_ms;
  const out = { host_id: o.host_id ?? null, reachable: o.reachable === true, latency_ms: typeof lat === 'number' ? lat : null };
  if (o.error) out.error = String(o.error);
  return out;
}

function createFleetPingHandler({ isAdmin, emitEnvelope, fetchImpl, env = process.env, timeoutMs = 30000 }) {
  return async function fleetPingHandler(req, res) {
    if (!req.user && !req.service) return res.status(401).json({ success: false, error: 'authentication_required' });
    if (!isAdmin(req)) return res.status(403).json({ success: false, error: 'admin_required' });

    const bastionUrl = env.BASTION_URL || '';
    const bastionToken = env.BASTION_API_TOKEN || '';
    if (!bastionUrl || !bastionToken) {
      return res.status(503).json({ success: false, bastion: false, error: 'Bastion is not configured on this install (BASTION_URL / BASTION_API_TOKEN unset), so there is no host registry to ping.' });
    }

    const host = req.body && typeof req.body.host === 'string' && req.body.host.trim() ? req.body.host.trim() : null;
    let data;
    try {
      const doFetch = fetchImpl || fetch;
      const resp = await doFetch(`${bastionUrl}/api/v1/ping`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${bastionToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(host ? { targets: [host] } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        return res.status(502).json({ success: false, error: `Bastion returned HTTP ${resp.status}`, detail: text.slice(0, 500) });
      }
      data = await resp.json();
    } catch (err) {
      console.error('[Fleet] Bastion ping failed:', err.message);
      return res.status(502).json({ success: false, error: err.message });
    }

    let raw = (data && data.results) || [];
    if (!Array.isArray(raw)) raw = [];
    let results = raw.map(normaliseResult);
    if (host) results = results.filter((r) => r.host_id === host || r.host_id === null);
    const reachable = results.filter((r) => r.reachable).length;
    const summary = { requested: results.length, reachable, unreachable: results.length - reachable };

    try {
      emitEnvelope({
        type: 'event',
        from: `human.${req.user?.id || 'service'}`,
        to: 'audit.system',
        intent: 'quox.fleet.ping',
        corr: `FLEET_PING_${Date.now()}`,
        payload: {
          ...summary,
          scope: host ? 'host' : 'all',
          ...(host ? { host } : {}),
          actor: req.user?.email || req.user?.id || 'service',
          actor_id: req.user?.id || null,
          org_id: req.user?.org_id || null,
        },
      });
    } catch (err) {
      console.warn('[Fleet] fleet.ping envelope emit failed:', err.message);
    }

    return res.json({ success: true, results, summary });
  };
}

module.exports = { createFleetPingHandler, normaliseResult };
