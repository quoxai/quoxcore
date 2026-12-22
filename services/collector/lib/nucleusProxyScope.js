'use strict';

/**
 * nucleusProxyScope.js: the per-org scoping step of the /api/v1/nucleus/*
 * proxy (server.js), quox#2090 / FND_01M90SBEQ85QB03H2QASH24N00.
 *
 * Extracted from server.js so it can be tested without booting the
 * collector. server.js keeps auth, licence, backend resolution, audit and the
 * private-repo credential stamp; this module decides, for the BUNDLED backend
 * only, what the caller may reach and what it may see.
 *
 * A hidden target answers exactly what the engine answers for a target that
 * does not exist on that route (bodies copied from repobrain/portal/routes).
 */

const {
  instanceOwnerOrgId,
  makeTargetVisibility,
  makeTargetWriteAccess,
  checkCreate,
  classifyNucleusRequest,
  scrubNucleusJson,
  scrubNucleusSse,
  planCrossRepoQuery,
} = require('./nucleusTargetScope');

/** The engine's own "no such target" reply for the route being called. */
function hiddenTargetResponse(method, apiPath, targetId) {
  const id = String(targetId);
  const seg = String(apiPath || '').split('?')[0].split('/').filter(Boolean);
  const [, a, b] = seg;
  const m = String(method || 'GET').toUpperCase();
  if (a === 'jobs' && b === 'active') return { status: 200, body: { jobs: [] } };
  if (a === 'jobs' && b === 'target') return { status: 404, body: { detail: `No jobs found for target '${id}'` } };
  if (a === 'eval' && b === 'results') return { status: 404, body: { detail: `No results for '${id}'` } };
  if (a === 'eval' && b === 'baselines') return { status: 404, body: { detail: `No baseline for '${id}'` } };
  if (a === 'targets') {
    const sub = seg.slice(3).join('/');
    if (sub === 'setup-status' && m === 'GET') return { status: 200, body: { status: 'not_found', message: 'No setup in progress' } };
    if ((sub === 'resync' && m === 'POST') || (sub === 'cache' && m === 'GET')) {
      return { status: 404, body: { detail: `Target not found: ${id}` } };
    }
  }
  return { status: 404, body: { detail: `Target '${id}' not found` } };
}

// POSTs under /api/targets/{id}/ that only read (engine routes/targets.py).
// Every other non-GET/HEAD on a target route changes it: DELETE, fetch, sync,
// eval, resync, cache/warm.
const READ_ONLY_TARGET_POSTS = new Set(['query', 'query/stream', 'test-connection']);

function isTargetWrite(method, cls) {
  const m = String(method || 'GET').toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return false;
  if (m === 'POST' && READ_ONLY_TARGET_POSTS.has(cls.sub || '')) return false;
  return true;
}

/** A target this org may read but not change (shared, or another's job). */
function readOnlyResponse(targetId) {
  return { status: 403, body: { detail: `Target '${targetId}' is read-only for this organization` } };
}

// The engine's target ids (lowercased), so a response scrub can tell a
// hidden legacy id from a plain word. Bundled engine only; 30 s TTL.
const TARGET_IDS_TTL_MS = 30000;
let targetIdCache = null; // { ids: Set, at: number }

function _resetTargetIdCache() { targetIdCache = null; }

function idsFromList(json) {
  return new Set(json
    .map((t) => (t && typeof t.target_id === 'string' ? t.target_id.trim().toLowerCase() : null))
    .filter(Boolean));
}

function rememberTargetIds(ids, now = Date.now()) {
  targetIdCache = { ids, at: now };
  return ids;
}

/** Set of target ids, or null when the engine list is unavailable. */
async function knownTargetIds(upstream, now = Date.now()) {
  if (targetIdCache && now - targetIdCache.at < TARGET_IDS_TTL_MS) return targetIdCache.ids;
  const list = await upstream('GET', '/api/targets');
  if (!list || list.status < 200 || list.status >= 300 || !Array.isArray(list.json)) return null;
  return rememberTargetIds(idsFromList(list.json), now);
}

function unknownJobResponse(jobId) {
  return { status: 404, body: { detail: `Job '${jobId}' not found` } };
}

function requestedTargetId(reqBody) {
  const b = reqBody && typeof reqBody === 'object' ? reqBody : {};
  const id = typeof b.target_id === 'string' ? b.target_id : (typeof b.id === 'string' ? b.id : '');
  return id.trim().toLowerCase() || null;
}

function createdTargetId(respData, reqBody) {
  const r = respData && typeof respData === 'object' ? respData : {};
  const b = reqBody && typeof reqBody === 'object' ? reqBody : {};
  const id = r.target_id || b.target_id || b.id;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

/**
 * Run one proxied request.
 *
 * upstream(method, path, body) -> { status, contentType, json?, text? }
 *   (json is set when the content type is JSON; text otherwise). Network
 *   errors propagate to the caller (server.js maps them to 502/504).
 * owners: { recordOwner, forgetOwner } (optional; no store = no recording).
 *
 * Returns { status, json } | { status, sse } | { status, text, contentType }.
 */
async function runScopedNucleusRequest({
  method,
  apiPath,
  query = {},
  body,
  orgId,
  userId = null,
  scoped,
  upstream,
  owners = null,
  isVisible = null,
  canWrite = null,
  ownerOf = null,
  ownerOrgId = instanceOwnerOrgId(),
}) {
  const m = String(method || 'GET').toUpperCase();
  const pass = async (b) => shape(await upstream(m, apiPath, b));

  if (!scoped) return pass(body);

  const visible = isVisible || makeTargetVisibility({ orgId, ...(ownerOf ? { ownerOf } : {}) });
  const writable = canWrite || makeTargetWriteAccess({ orgId, ...(ownerOf ? { ownerOf } : {}) });
  const cls = classifyNucleusRequest(m, apiPath, query);
  const isInstanceOwner = !!ownerOrgId && !!orgId && String(orgId) === String(ownerOrgId);
  let outBody = body;
  let preexisting = null; // ids upstream before a create (lowercased)

  if (cls.kind === 'target') {
    const ids = cls.targetIds || [cls.targetId];
    const hidden = ids.find((t) => !visible(t));
    if (hidden !== undefined) {
      const r = hiddenTargetResponse(m, apiPath, hidden);
      return { status: r.status, json: r.body };
    }
    if (isTargetWrite(m, cls)) {
      const locked = ids.find((t) => !writable(t));
      if (locked !== undefined) {
        const r = readOnlyResponse(locked);
        return { status: r.status, json: r.body };
      }
    }
  } else if (cls.kind === 'create') {
    const refused = checkCreate(body, { orgId, ...(ownerOf ? { ownerOf } : {}) });
    if (refused) return { status: refused.status, json: refused.body };
    // An id that already exists upstream with no owner row is a legacy
    // shared target: only the instance owner org may create over it, and no
    // org ever becomes its owner. Fail closed if the list is unavailable.
    const list = await upstream('GET', '/api/targets');
    if (list.status < 200 || list.status >= 300 || !Array.isArray(list.json)) {
      return { status: 502, json: { error: 'RepoBrain service unavailable' } };
    }
    preexisting = idsFromList(list.json);
    rememberTargetIds(preexisting);
    const asked = requestedTargetId(body);
    if (asked && preexisting.has(asked) && !isInstanceOwner) {
      return { status: 400, json: { detail: `Target ID '${asked}' already exists` } };
    }
  } else if (cls.kind === 'job' && m === 'DELETE') {
    const pre = await upstream('GET', `/api/jobs/${encodeURIComponent(cls.jobId)}`);
    if (pre.status === 404) {
      // Unknown upstream too: let the engine answer its own 404.
    } else if (pre.status < 200 || pre.status >= 300 || !pre.json) {
      return { status: 502, json: { error: 'RepoBrain service unavailable' } };
    } else {
      const s = scrubNucleusJson(pre.json, visible);
      if (s.notFound) {
        const r = unknownJobResponse(cls.jobId);
        return { status: r.status, json: r.body };
      }
      // Cancelling a job changes its target: same write rule as the target.
      const jt = pre.json.target_id || pre.json.targetId || pre.json.target;
      if (typeof jt !== 'string' || !writable(jt)) {
        const r = readOnlyResponse(typeof jt === 'string' ? jt : cls.jobId);
        return { status: r.status, json: r.body };
      }
    }
  } else if (cls.kind === 'query') {
    const list = await upstream('GET', '/api/targets');
    if (list.status < 200 || list.status >= 300 || !Array.isArray(list.json)) {
      return { status: 502, json: { error: 'RepoBrain service unavailable' } };
    }
    const all = list.json.map((t) => (t && typeof t.target_id === 'string' ? t.target_id : null)).filter(Boolean);
    rememberTargetIds(idsFromList(list.json));
    const plan = planCrossRepoQuery(body, all, visible);
    if (plan.reject) return { status: plan.reject.status, json: plan.reject.body };
    outBody = plan.body;
  }

  // A non-owner response is scrubbed against the engine's real ids. Fetched
  // BEFORE forwarding: if the list is unavailable, fail closed and never
  // send the request (nor return an unscrubbed body).
  let knownIds = null;
  if (!isInstanceOwner) {
    knownIds = await knownTargetIds(upstream);
    if (!knownIds) return { status: 502, json: { detail: 'RepoBrain target list unavailable' } };
  }

  const resp = shape(await upstream(m, apiPath, outBody));
  const ok = resp.status >= 200 && resp.status < 300;

  if (ok && owners) {
    if (cls.kind === 'create' && resp.json !== undefined) {
      const tid = createdTargetId(resp.json, body);
      // Never claim an id that existed before this create (engine-derived
      // ids included): it stays shared.
      if (tid && orgId && !(preexisting && preexisting.has(tid.toLowerCase()))) {
        owners.recordOwner({ targetId: tid, orgId, addedBy: userId });
      }
    } else if (cls.kind === 'target' && cls.deleteTarget && typeof owners.forgetOwner === 'function') {
      owners.forgetOwner(cls.targetId);
    }
  }

  if (resp.json !== undefined) {
    const s = scrubNucleusJson(resp.json, visible, knownIds);
    if (s.notFound) {
      const r = cls.kind === 'job'
        ? unknownJobResponse(cls.jobId)
        : hiddenTargetResponse(m, apiPath, (resp.json && (resp.json.target_id || resp.json.targetId || resp.json.target)) || '');
      return { status: r.status, json: r.body };
    }
    return { status: resp.status, json: s.data };
  }
  if (resp.sse !== undefined) return { status: resp.status, sse: scrubNucleusSse(resp.sse, visible) };
  return resp;
}

function shape(r) {
  const ct = String((r && r.contentType) || '');
  if (ct.includes('text/event-stream')) return { status: r.status, sse: r.text != null ? r.text : '' };
  if (r && r.json !== undefined) return { status: r.status, json: r.json };
  return { status: r.status, text: r.text != null ? r.text : '', contentType: ct };
}

module.exports = {
  runScopedNucleusRequest,
  readOnlyResponse,
  hiddenTargetResponse,
  unknownJobResponse,
  _resetTargetIdCache,
};
