/**
 * BrandQ API client (CO P8): read-only calls to the auth service's brand routes
 * (services/auth/routes/brandCanon.js, mounted under /api).
 *
 * Every call goes through the caller's `authFetch` (AuthContext: session cookie,
 * CSRF token, 401 refresh), scoped to the CURRENT org id the view reads from
 * useWorkspace(). Nothing here holds data: server-side is the source of truth,
 * so there is no cache and no localStorage.
 *
 * The page is read-only by design. The one POST is /check, which writes nothing
 * (it runs the rule checker over the text and returns the verdict). Rule
 * changes, archive and the default brand stay human CLI or admin actions.
 */

/** Thrown on any non-2xx. Carries status + parsed body so a view can tell a
 *  licence refusal (402 LICENSE_REQUIRED) or a busy checker (429) apart from a
 *  real fault, instead of rendering an error body as if it were data. */
export class BrandApiError extends Error {
  constructor(status, body, path) {
    super(body?.message || body?.error || `HTTP ${status}`);
    this.status = status;
    this.body = body;
    this.path = path;
  }
}

const enc = encodeURIComponent;

export function brandBase(orgId) {
  return `/api/orgs/${enc(orgId)}/brands`;
}

async function call(authFetch, path, options) {
  const res = await authFetch(path, options);
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) throw new BrandApiError(res.status, body, path);
  return body;
}

function qs(params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && String(v).trim() !== '') p.set(k, String(v).trim());
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** GET /brands -> { brands: [{ id, slug, name, domains, is_default, current_revision, updated_at }] } */
export function listBrands(authFetch, orgId) {
  return call(authFetch, brandBase(orgId));
}

/** GET /brands/:brand -> { brand, revision, definition, digest } */
export function getBrand(authFetch, orgId, brand) {
  return call(authFetch, `${brandBase(orgId)}/${enc(brand)}`);
}

/** GET /brands/:brand/history -> { revisions: [{ revision, digest, change_reason, created_by, created_at }] } */
export function getHistory(authFetch, orgId, brand) {
  return call(authFetch, `${brandBase(orgId)}/${enc(brand)}/history`);
}

/** GET /brands/:brand/resolve?channel=&audience= -> { facets, facetSources, rules, disabled } */
export function resolveBrand(authFetch, orgId, brand, { channel, audience } = {}) {
  return call(authFetch, `${brandBase(orgId)}/${enc(brand)}/resolve${qs({ channel, audience })}`);
}

/** GET /brands/:brand/coverage -> { brand_id, revision, depth, overall, facets, next } */
export function getCoverage(authFetch, orgId, brand, { depth } = {}) {
  return call(authFetch, `${brandBase(orgId)}/${enc(brand)}/coverage${qs({ depth })}`);
}

/** POST /brands/:brand/check -> { pass, hardFails, softFails, results, brand_id, revision, digest } */
export function checkText(authFetch, orgId, brand, { text, channel, audience }) {
  const body = { text };
  if (channel && channel.trim()) body.channel = channel.trim();
  if (audience && audience.trim()) body.audience = audience.trim();
  return call(authFetch, `${brandBase(orgId)}/${enc(brand)}/check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Plain-words reading of a refusal, so the page says what happened. */
export function describeError(err) {
  if (!(err instanceof BrandApiError)) return err?.message || 'Request failed';
  const code = err.body?.error;
  if (err.status === 402 || code === 'LICENSE_REQUIRED') return 'This organisation does not hold a BrandQ licence.';
  if (err.status === 403) return 'You do not have access to brands in this organisation.';
  if (err.status === 404) return 'Brand not found in this organisation.';
  if (code === 'brand_archived') return err.body?.message || 'This brand is archived, so it cannot be resolved or checked.';
  if (err.status === 429 || code === 'check_busy') return 'The checker is busy. The text was not judged; try again in a moment.';
  if (code === 'check_timeout') return 'The check timed out. The text was not judged.';
  if (code === 'text_too_large') return `The text is too long (max ${err.body?.max_chars ?? 100000} characters).`;
  return `${err.message} (HTTP ${err.status})`;
}
