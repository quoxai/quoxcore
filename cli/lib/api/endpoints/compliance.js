/**
 * 'compliance.*' endpoints: scheduled compliance report jobs and generated reports.
 * See cli/lib/api/endpoints/index.js for aggregation + the fragment convention.
 */

export const compliance = {
  'compliance.jobs.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/compliance/jobs`,
    tags: ['live-safe'],
  },
  'compliance.reports.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/compliance/reports`,
    tags: ['live-safe'],
  },
  'compliance.reports.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/compliance/reports/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
};
