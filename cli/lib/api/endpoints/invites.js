/**
 * 'invites.*' endpoints (GRIPE-712): caller-scoped invitations.
 */

export const invites = {
  // GRIPE-712: caller-scoped invitations, matched server-side on verified email.
  'invites.mine.list': {
    method: 'GET',
    service: 'auth',
    path: () => `/api/invites/mine`,
    tags: ['live-safe'],
  },
  'invites.mine.accept': {
    method: 'POST',
    service: 'auth',
    path: ({ inviteId }) => `/api/invites/mine/${encodeURIComponent(inviteId)}/accept`,
    tags: ['live-write'],
  },
  // GAP-CLOSE: invites the active org SENT (admin only). The token never comes back.
  'invites.sent.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/invites`,
    tags: ['live-safe'],
  },
  'invites.sent.resend': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, inviteId }) => `/api/orgs/${orgId}/invites/${encodeURIComponent(inviteId)}/resend`,
    tags: ['live-write'],
  },
  'invites.sent.revoke': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, inviteId }) => `/api/orgs/${orgId}/invites/${encodeURIComponent(inviteId)}/revoke`,
    tags: ['live-write'],
  },
};
