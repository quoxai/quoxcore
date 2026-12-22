/**
 * 'lens.*' endpoints: QuoxLens (`quox lens`).
 * Collector routes under /api/v1/lens (services/collector/routes/quoxlens.js), mounted behind
 * requireServiceOrUserAuth + requirePluginEntitlement('quoxlens') (402 LICENSE_REQUIRED).
 *
 * 'lens.library.*': the org's OWN lens library (QINTEL phase 1, `quox lens add|library|edit|remove`), served by the collector
 * at /api/v1/lens-library (services/collector/lib/lensLibrary/routes.js). Org and actor come from the signed-in
 * identity server-side; no org segment in the URL. Not behind the quoxlens entitlement.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

const LIB = '/api/v1/lens-library';

export const lens = {
  'lens.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/lens/lenses`,
    tags: ['live-safe'],
  },
  'lens.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/lens/lenses/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  'lens.apply': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/lens/apply`,
    tags: ['live-write'],
  },
  'lens.panel': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/lens/panel`,
    tags: ['live-write'],
  },
  // QINTEL (ROADY 2026-11-27): a governed lens sweep for the caller's org (POST /sweeps), cost-capped per run and
  // per org per day, and its reads. Org comes from the session server-side; no org in the URL or body.
  'lens.sweep.run': { method: 'POST', service: 'collector', path: () => `/api/v1/lens/sweeps`, tags: ['live-write'] },
  'lens.sweep.list': { method: 'GET', service: 'collector', path: () => `/api/v1/lens/sweeps`, tags: ['live-safe'] },
  'lens.sweep.get': { method: 'GET', service: 'collector', path: ({ sweep }) => `/api/v1/lens/sweeps/${encodeURIComponent(sweep)}`, tags: ['live-safe'] },
  // quox#2066: move a sweep aside (kept, never deleted) so it stops listing.
  'lens.sweep.archive': { method: 'POST', service: 'collector', path: ({ sweep }) => `/api/v1/lens/sweeps/${encodeURIComponent(sweep)}/archive`, tags: ['live-write'] },
  // ROADY 2026-11-30: accept one finding as a risk until a dated expiry (the route refuses a missing or past until).
  'lens.findings.acceptRisk': { method: 'POST', service: 'collector', path: ({ sweep, target }) => `/api/v1/lens/findings/${encodeURIComponent(sweep)}/${encodeURIComponent(target)}/accept-risk`, tags: ['live-write'] },
  'lens.library.list': { method: 'GET', service: 'collector', path: () => LIB, tags: ['live-safe'] },
  'lens.library.create': { method: 'POST', service: 'collector', path: () => LIB, tags: ['live-write'] },
  'lens.library.get': { method: 'GET', service: 'collector', path: ({ idOrName }) => `${LIB}/${encodeURIComponent(idOrName)}`, tags: ['live-safe'] },
  'lens.library.edit': { method: 'PATCH', service: 'collector', path: ({ idOrName }) => `${LIB}/${encodeURIComponent(idOrName)}`, tags: ['live-write'] },
  'lens.library.remove': { method: 'DELETE', service: 'collector', path: ({ idOrName }) => `${LIB}/${encodeURIComponent(idOrName)}`, tags: ['live-write'] },
};
