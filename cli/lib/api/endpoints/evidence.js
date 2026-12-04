/**
 * 'evidence.*' endpoints (DEVFLEET EV-1): read-only status of the evidence stores.
 * Collector route, instance admin only (enforced server-side).
 */

export const evidence = {
  'evidence.status': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/admin/evidence/status`,
    tags: ['live-safe'],
  },
  // The signed zip for one conversation (collector GET /aee/conversation/:corr/bundle?format=zip), org-scoped server-side.
  'evidence.bundle': {
    method: 'GET',
    service: 'collector',
    path: ({ corr }) => `/aee/conversation/${encodeURIComponent(corr)}/bundle`,
    tags: ['live-safe'],
  },
};
