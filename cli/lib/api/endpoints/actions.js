/**
 * 'actions.*' endpoints — Action Tracker items through the collector proxy
 * (services/collector/server.js /api/v1/actions*, which forwards to the auth
 * service's org-scoped actions routes with the caller's own bearer token).
 * No org segment in the URL: the collector takes the org from the verified JWT.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const actions = {
  'actions.list': { method: 'GET', service: 'collector', path: () => '/api/v1/actions', tags: ['live-safe'] },
  'actions.create': { method: 'POST', service: 'collector', path: () => '/api/v1/actions', tags: ['live-write'] },
  'actions.update': { method: 'PATCH', service: 'collector', path: ({ id }) => `/api/v1/actions/${id}`, tags: ['live-write'] },
  'actions.delete': { method: 'DELETE', service: 'collector', path: ({ id }) => `/api/v1/actions/${id}`, tags: ['live-write'] },
};
