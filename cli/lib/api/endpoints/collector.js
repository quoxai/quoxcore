/**
 * 'collector.*' endpoints: COLLECTOR-RES P0c, `quox collector status` and `quox collector jobs`; P3b, `quox collector
 * read-model [off|shadow|on|parity]`; P3d, `quox collector read-model triggers [off|on]`.
 * Collector-native (services/collector/lib/jobs/runtimeRoute.js, mounted from server.js). The caller's view (operator,
 * org admin, member 403) is decided server-side from the authenticated caller, never sent by the CLI.
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const collector = {
  'collector.runtime': {
    method: 'GET',
    service: 'collector',
    path: () => '/api/v1/collector/runtime',
    tags: ['live-safe'],
  },
  // COLLECTOR-RES P3b: the governed conversation read model mode (operator only; org admin 403).
  'collector.readModel': {
    method: 'POST',
    service: 'collector',
    path: () => '/api/v1/collector/read-model',
  },
  'collector.readModelParity': {
    method: 'GET',
    service: 'collector',
    path: () => '/api/v1/collector/read-model/parity',
    tags: ['live-safe'],
  },
  'collector.readModelParityRun': {
    method: 'POST',
    service: 'collector',
    path: () => '/api/v1/collector/read-model/parity',
  },
  // COLLECTOR-RES P3d: the delta triggers break-glass. The read is any collector view; the change is operator only.
  'collector.readModelTriggers': {
    method: 'GET',
    service: 'collector',
    path: () => '/api/v1/collector/read-model/triggers',
    tags: ['live-safe'],
  },
  // COLLECTOR-RES 2026-12-01: one corr's read-model state vs its envelopes (read; org admin own org, operator any org via org).
  'collector.readModelCorr': {
    method: 'GET',
    service: 'collector',
    path: ({ corr, org }) => `/api/v1/collector/read-model/corr/${encodeURIComponent(corr)}${org ? `?org=${encodeURIComponent(org)}` : ''}`,
    tags: ['live-safe'],
  },
  'collector.readModelTriggersSet': {
    method: 'POST',
    service: 'collector',
    path: () => '/api/v1/collector/read-model/triggers',
  },
};
