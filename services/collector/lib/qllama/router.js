'use strict';
/**
 * QLLAMA P7 (slice 2): the router signal. Host health and warm residency feed which of the org's Ollama hosts a
 * local-marked turn runs on; a request marked local stays local or fails, it is never sent to a cloud provider.
 *
 * rankHosts (pure): only Ollama hosts that are reachable AND have the requested model (installed, or loaded,
 * which proves installed) are candidates. Order: model already loaded (warm) before merely installed, then lower
 * admission queue depth (lib/qllama/admission.js snapshot, generate pool: in_use + waiting), then the preferred
 * host (the org default credential, so a tie keeps today's host), then id. -> { host, reason } with reason
 * 'warm_resident' | 'installed', or { host: null, reason: 'no_healthy_local_host' | 'model_not_on_any_host' }.
 *
 * routeLocalOllamaTurn: given the turn prepareOllamaTurn built on the org default host, reads the org's host
 * status (lib/qllama/status.js: reachable, loaded = /api/ps, installed = /api/tags; same egress gate and limits)
 * and the admission snapshot, ranks, and either keeps the prepared turn, re-prepares on the chosen host with the
 * same model, or refuses. A status read that fails is a refusal (host_status_unavailable), never a pass.
 *
 * Which requests are "marked local": the P1d marker, an explicit local provider request
 * (lib/localProviderGuard.js isLocalProvider). Other requests are not routed and keep their behaviour.
 */

const { isLocalProvider } = require('../localProviderGuard.js');

function modelKey(name) {
  const s = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (!s) return '';
  return s.includes(':') ? s : `${s}:latest`;
}

function names(list) {
  return Array.isArray(list) ? list.map((m) => modelKey(m && (m.name || m.model))).filter(Boolean) : [];
}

/**
 * VULCAN review of 5427d1adc: the org a local Ollama turn runs in is the VERIFIED org only (JWT, plugin ticket, or the
 * service-key branch that already vouched for it). A body org_id is never consulted here; with no verified org the
 * turn is refused before any host is resolved or probed. `body` is accepted only so callers cannot pretend otherwise.
 */
function localTurnOrg({ verifiedOrgId } = {}) {
  const id = typeof verifiedOrgId === 'string' ? verifiedOrgId.trim() : '';
  if (!id) {
    return { ok: false, error: 'no_verified_org', message: 'There is no verified org for a local turn, so it was not run. Sign in with an org (or call with a verified org context) and try again.' };
  }
  return { ok: true, orgId: id };
}

/** True when the request named a local provider (the P1d local-stays-local marker). */
function isLocalMarked({ requestedProvider } = {}) {
  return isLocalProvider(requestedProvider);
}

/**
 * @param {{ model: string, preferId?: string, hosts: Array<{ id, engine, reachable, loaded, installed, queueDepth }> }} o
 */
function rankHosts({ model, hosts, preferId = null } = {}) {
  const want = modelKey(model);
  const healthy = (Array.isArray(hosts) ? hosts : []).filter((h) => h && h.id && h.engine === 'ollama' && h.reachable === true);
  if (!healthy.length) return { host: null, reason: 'no_healthy_local_host' };
  const cands = [];
  for (const h of healthy) {
    const warm = names(h.loaded).includes(want);
    const installed = warm || names(h.installed).includes(want);
    if (!want || !installed) continue;
    cands.push({ h, warm, depth: Number(h.queueDepth) || 0 });
  }
  if (!cands.length) return { host: null, reason: 'model_not_on_any_host' };
  cands.sort((a, b) => (Number(b.warm) - Number(a.warm))
    || (a.depth - b.depth)
    || (Number(b.h.id === preferId) - Number(a.h.id === preferId))
    || String(a.h.id).localeCompare(String(b.h.id)));
  const best = cands[0];
  return { host: best.h, reason: best.warm ? 'warm_resident' : 'installed' };
}

/** Status rows (lib/qllama/status.js) joined with the admission snapshot -> rankHosts input. */
function candidatesFrom(rows, snapshot) {
  const depth = new Map();
  for (const p of (snapshot && Array.isArray(snapshot.hosts) ? snapshot.hosts : [])) {
    if (!p || p.pool !== 'generate' || !p.host_id) continue;
    const waiting = p.waiting && typeof p.waiting === 'object' ? Object.values(p.waiting).reduce((n, v) => n + (Number(v) || 0), 0) : 0;
    depth.set(String(p.host_id), (depth.get(String(p.host_id)) || 0) + (Number(p.in_use) || 0) + waiting);
  }
  return (Array.isArray(rows) ? rows : []).map((r) => ({
    id: r.id, engine: r.engine, reachable: r.reachable === true,
    loaded: Array.isArray(r.loaded) ? r.loaded : null,
    installed: Array.isArray(r.installed) ? r.installed : null,
    queueDepth: depth.get(String(r.id)) || 0,
  }));
}

const STAYS_LOCAL = 'A local request is not sent to a cloud provider.';

function refusalMessage(reason, model) {
  if (reason === 'model_not_on_any_host') {
    return `No reachable local Ollama host in this org has the model ${model} installed. ${STAYS_LOCAL} Pull it on a host (ollama pull ${model}) or choose another model.`;
  }
  if (reason === 'host_status_unavailable') {
    return `Could not read the health of this org's local Ollama hosts right now, so the turn was not routed. ${STAYS_LOCAL} Try again shortly.`;
  }
  return `No local Ollama host in this org is answering right now. ${STAYS_LOCAL} Check the host with quox llama status.`;
}

/**
 * @param {{ orgId, token, prepared }} input  prepared = an ok prepareOllamaTurn result (the org default host)
 * @param {{ status(orgId, token): Promise<{hosts}>, admissionSnapshot(orgId): {hosts}, reprepare(hostId, model): Promise<object> }} deps
 * @returns {Promise<{ ok: true, turn, route: { host_id, reason } } | { ok: false, error, message }>}
 */
async function routeLocalOllamaTurn({ orgId, token, prepared } = {}, deps = {}) {
  const org = localTurnOrg({ verifiedOrgId: orgId });
  if (!org.ok) return org;
  const model = prepared && prepared.model;
  let rows;
  try {
    const st = await deps.status(orgId, token);
    rows = st && Array.isArray(st.hosts) ? st.hosts : null;
  } catch { rows = null; }
  if (!rows) return { ok: false, error: 'host_status_unavailable', message: refusalMessage('host_status_unavailable', model) };
  let snap = { hosts: [] };
  try { snap = (deps.admissionSnapshot && deps.admissionSnapshot(orgId)) || snap; } catch { snap = { hosts: [] }; }
  const pick = rankHosts({ model, hosts: candidatesFrom(rows, snap), preferId: prepared.credentialId || null });
  if (!pick.host) return { ok: false, error: pick.reason, message: refusalMessage(pick.reason, model) };
  const route = { host_id: pick.host.id, reason: pick.reason };
  if (pick.host.id === prepared.credentialId) return { ok: true, turn: prepared, route };
  const turn = await deps.reprepare(pick.host.id, model);
  if (!turn || !turn.ok) {
    return { ok: false, error: (turn && turn.error) || 'route_prepare_failed', message: (turn && turn.message) || refusalMessage('no_healthy_local_host', model) };
  }
  return { ok: true, turn, route };
}

module.exports = { rankHosts, candidatesFrom, routeLocalOllamaTurn, isLocalMarked, localTurnOrg, modelKey };
