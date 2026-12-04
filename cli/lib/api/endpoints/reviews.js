/**
 * 'reviews.*' endpoints: TRUST-LAYER DI-1 signed review receipts (services/auth/routes/reviewReceipts.js).
 * See cli/lib/api/endpoints/index.js for aggregation + the fragment convention.
 */

export const reviews = {
  'reviews.create': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/reviews`,
    tags: ['live-write'],
  },
  'reviews.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/reviews`,
    tags: ['live-safe'],
  },
  'reviews.missing': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/reviews/missing`,
    tags: ['live-safe'],
  },
  // quox#2061: the public key that verifies this instance's review receipts (for a verifier with no repo checkout).
  'reviews.key': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/reviews/key`,
    tags: ['live-safe'],
  },
};
