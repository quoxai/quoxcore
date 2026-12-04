/**
 * 'oculus.*' endpoints: QUOXIDENTITY AS-13 slice A (docs/OCULUS_AGENT_CONTRACT.md "Lane contract"). Rows-only reads for
 * the OCULUS lane, no model (services/collector/routes/oculus.js). `quox oculus feed`.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const oculus = {
  'oculus.feed': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/oculus/feed`,
    tags: ['live-safe'],
  },
  'oculus.held-slot': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/oculus/held-slot`,
    tags: ['live-safe'],
  },
};
