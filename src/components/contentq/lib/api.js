/**
 * ContentQ API client (CO-P8), a tiny fetch wrapper against the collector's own
 * ContentQ routes (services/collector/routes/contentq.js, mounted at
 * /api/v1/content behind requireServiceOrUserAuth + requirePluginEntitlement('contentq')).
 *
 * Same shape as the QuoxSignal sibling (src/components/quoxsignal/lib/api.js): the
 * session cookie carries the user's own token through the collector, and the
 * collector resolves the org from that token (resolveOrgId), so every read is the
 * signed-in person's current org and nothing else. In-memory cache only (never
 * localStorage), cleared on the house org-switch signal.
 *
 * Writes are limited to the three HUMAN queue moves the routes reserve for a
 * person (approve, schedule, cancel). They are the same routes `quox content
 * approve|schedule|cancel` calls; the route itself refuses anything that is not a
 * plain human token (deriveActorType), so there is no parallel decision path here.
 * Standing grants are read-only in this client: creating and revoking stay CLI.
 */

const API_BASE = '/collector/api/v1/content';

const cache = new Map();
const inFlight = new Map();

/** Thrown by every helper on a non-2xx. Carries the parsed body so a view can show body.message. */
export class ContentApiError extends Error {
  constructor(status, body, path) {
    super((body && (body.message || body.error)) || `ContentQ API ${status} for ${path}`);
    this.status = status;
    this.body = body;
    this.path = path;
  }
}

async function readBody(res) {
  try {
    return res.status === 204 ? null : await res.json();
  } catch {
    return null;
  }
}

async function request(path, { force = false } = {}) {
  if (!force && cache.has(path)) return cache.get(path);
  if (!force && inFlight.has(path)) return inFlight.get(path);
  const promise = (async () => {
    const res = await fetch(path, { credentials: 'include' });
    const body = await readBody(res);
    // An error body is not data: check the status before anything reads it.
    if (!res.ok) throw new ContentApiError(res.status, body, path);
    cache.set(path, body);
    return body;
  })();
  inFlight.set(path, promise);
  try {
    return await promise;
  } finally {
    inFlight.delete(path);
  }
}

async function mutate(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const payload = await readBody(res);
  if (!res.ok) throw new ContentApiError(res.status, payload, path);
  return payload;
}

export function clearContentApiCache() {
  cache.clear();
  inFlight.clear();
}

if (typeof window !== 'undefined') {
  window.addEventListener('quox-org-switch', clearContentApiCache);
}

function invalidate(prefix) {
  for (const key of [...cache.keys()]) if (key.startsWith(prefix)) cache.delete(key);
}

function qs(params = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

const enc = encodeURIComponent;

export const contentApi = {
  /** GET /drafts?brand=&format=&limit= -> { drafts } (newest first; each with receipt + revision). */
  listDrafts(params = {}, opts) {
    return request(`${API_BASE}/drafts${qs(params)}`, opts);
  },
  /** GET /drafts/:id -> { draft, revisions }. */
  getDraft(id, opts) {
    return request(`${API_BASE}/drafts/${enc(id)}`, opts);
  },
  /** GET /briefs?limit= -> { briefs }. */
  listBriefs(params = {}, opts) {
    return request(`${API_BASE}/briefs${qs(params)}`, opts);
  },
  /** GET /briefs/:id -> { brief }. */
  getBrief(id, opts) {
    return request(`${API_BASE}/briefs/${enc(id)}`, opts);
  },
  /** GET /slots?status=&limit= -> { slots }. */
  listSlots(params = {}, opts) {
    return request(`${API_BASE}/slots${qs(params)}`, opts);
  },
  /** GET /slots/:id -> { slot }. */
  getSlot(id, opts) {
    return request(`${API_BASE}/slots/${enc(id)}`, opts);
  },
  /** GET /grants?all= -> { grants }. */
  listGrants(params = {}, opts) {
    return request(`${API_BASE}/grants${qs(params)}`, opts);
  },

  /** POST /slots/:id/approve: the signed-in person's own direct approval (basis direct). */
  async approveSlot(id) {
    const out = await mutate(`${API_BASE}/slots/${enc(id)}/approve`, {});
    invalidate(`${API_BASE}/slots`);
    return out;
  },
  /** POST /slots/:id/schedule { at }: a person only; at is an ISO time in the future. */
  async scheduleSlot(id, at) {
    const out = await mutate(`${API_BASE}/slots/${enc(id)}/schedule`, { at });
    invalidate(`${API_BASE}/slots`);
    return out;
  },
  /** POST /slots/:id/cancel. */
  async cancelSlot(id) {
    const out = await mutate(`${API_BASE}/slots/${enc(id)}/cancel`, {});
    invalidate(`${API_BASE}/slots`);
    return out;
  },
};

export default contentApi;
