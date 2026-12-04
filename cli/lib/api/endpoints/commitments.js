/**
 * 'commitments.*' endpoints: the commitments store (AQ-9H LADON Phase 1a), served by the
 * collector at /api/v1/commitments (services/collector/lib/commitments/api.js). Org and
 * principal come from the signed-in user server-side; no org segment in the URL.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

const B = '/api/v1/commitments';

export const commitments = {
  'commitments.list': { method: 'GET', service: 'collector', path: () => B, tags: ['live-safe'] },
  'commitments.export': { method: 'GET', service: 'collector', path: () => `${B}/export`, tags: ['live-safe'] },
  'commitments.get': { method: 'GET', service: 'collector', path: ({ id }) => `${B}/${encodeURIComponent(id)}`, tags: ['live-safe'] },
  'commitments.create': { method: 'POST', service: 'collector', path: () => B, tags: ['live-write'] },
  'commitments.transition': { method: 'POST', service: 'collector', path: ({ id }) => `${B}/${encodeURIComponent(id)}/transition`, tags: ['live-write'] },
};
