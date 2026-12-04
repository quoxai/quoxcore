/**
 * 'server.*' endpoints: moved out of admin.js so each key carries its fragment's own domain prefix.
 * See cli/lib/api/endpoints/index.js for aggregation + the fragment convention.
 */

export const server = {
  // DEVFLEET CX-2: server roles registry (role -> url, read before env by resolveServiceUrl). Collector routes;
  // list is instance-admin readable, set/unset/test are instance-OWNER only (see services/collector/server.js).
  'server.roles.list': {
    method: 'GET', service: 'collector', path: () => '/api/v1/server/roles', tags: ['live-safe'],
  },
  'server.roles.set': {
    method: 'PUT', service: 'collector', path: ({ role }) => `/api/v1/server/roles/${encodeURIComponent(role)}`, tags: ['admin-write'],
  },
  'server.roles.unset': {
    method: 'DELETE', service: 'collector', path: ({ role }) => `/api/v1/server/roles/${encodeURIComponent(role)}`, tags: ['admin-write'],
  },
  'server.roles.test': {
    method: 'POST', service: 'collector', path: ({ role }) => `/api/v1/server/roles/${encodeURIComponent(role)}/test`, tags: ['admin-write'],
  },
};
