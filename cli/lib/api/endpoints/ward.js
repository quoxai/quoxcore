/**
 * 'ward.*' endpoints — extracted from the former monolithic
 * cli/lib/api/endpoints.js as part of the per-domain fragment split.
 * See cli/lib/api/endpoints/index.js for aggregation + the fragment convention.
 */

export const ward = {
  'ward.chains.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/ward/chains`,
    tags: ['live-safe'],
  },
  'ward.entries.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/ward/entries`,
    tags: ['live-safe'],
  },
  // PEEK: one WARD entry (a receipt) by its ward_entry_id; org-scoped for a user login.
  'ward.entries.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/ward/entries/${id}`,
    tags: ['live-safe'],
  },
  // TRUST-LAYER: signed chain tips. Bounded server-side (a09a1d1ef): ?chain= pages (limit default 100, max 500,
  // before_seq cursor, has_more/next_before_seq); no chain = the newest 50 tips across the caller's visible chains.
  'ward.tips.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/ward/tips`,
    tags: ['live-safe'],
  },
  // TRUST-LAYER P1: the WARD signing key's public half (key_id + SPKI PEM), for building a key set descriptor.
  'ward.keypair.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/ward/keypair`,
    tags: ['live-safe'],
  },
  'ward.stats.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/ward/stats`,
    tags: ['live-safe'],
  },
  'ward.verify': {
    method: 'POST',
    service: 'collector',
    path: () => `/ward/verify`,
    tags: ['live-write'],
  },
  // #622: bounded single-action receipt verification (entry → covering signed
  // tip only). Safe on the production chain where 'ward.verify' is not.
  'ward.verify_receipt': {
    method: 'POST',
    service: 'collector',
    path: () => `/ward/verify-receipt`,
    tags: ['live-safe'],
  },
};
