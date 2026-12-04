/**
 * 'away.*' endpoints: E5 "What happened while I was away?" (`/away` in the quox client).
 * Collector route GET /api/v1/away?since=<iso> (org + user scoped, requireServiceOrUserAuth).
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const away = {
  'away.digest': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/away`,
    tags: ['live-safe'],
  },
  // AWAY MODE slice 1: `quox away on|off|status|digest` (lib/commands/away.js). Org from the verified caller; on/off are
  // a person's act (an agent, resident, attach lease or service key is refused server-side).
  'away.mode.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/away/mode`,
    tags: ['live-safe'],
  },
  'away.mode.set': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/away/mode`,
    tags: ['live-write'],
  },
  'away.mode.end': {
    method: 'DELETE',
    service: 'collector',
    path: () => `/api/v1/away/mode`,
    tags: ['live-write'],
  },
  'away.mode.digest': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/away/digest`,
    tags: ['live-safe'],
  },
};
