/**
 * 'members.*' endpoints — extracted from the former monolithic
 * cli/lib/api/endpoints.js as part of the per-domain fragment split.
 * See cli/lib/api/endpoints/index.js for aggregation + the fragment convention.
 */

export const members = {
  'members.create': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/members`,
    tags: ['live-write'],
  },
  'members.delete': {
    method: 'DELETE',
    service: 'auth',
    path: ({ orgId, userId }) => `/api/orgs/${orgId}/members/${userId}`,
    tags: ['live-write'],
  },
  'members.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/members`,
    tags: ['live-safe'],
  },
  // GAP-CLOSE: org-scoped admin actions on a member (quox users disable|enable|reset-password).
  'members.suspend': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, userId }) => `/api/orgs/${orgId}/members/${encodeURIComponent(userId)}/suspend`,
    tags: ['live-write'],
  },
  'members.unsuspend': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, userId }) => `/api/orgs/${orgId}/members/${encodeURIComponent(userId)}/unsuspend`,
    tags: ['live-write'],
  },
  'members.password-reset': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, userId }) => `/api/orgs/${orgId}/members/${encodeURIComponent(userId)}/password-reset`,
    tags: ['live-write'],
  },
  'members.update': {
    method: 'PATCH',
    service: 'auth',
    path: ({ orgId, userId }) => `/api/orgs/${orgId}/members/${userId}`,
    tags: ['live-write'],
  },
};
