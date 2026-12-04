/**
 * 'reports.*' endpoints: QuoxReports (QINTEL-R4), `quox reports`, served by the collector at /api/v1/reports
 * (services/collector/lib/reports/routes.js). Org and generator come from the signed-in identity server-side; no org
 * segment in the URL. Generate only reads its sources and writes one immutable report.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

const R = '/api/v1/reports';

export const reports = {
  'reports.list': { method: 'GET', service: 'collector', path: () => R, tags: ['live-safe'] },
  'reports.get': { method: 'GET', service: 'collector', path: ({ id }) => `${R}/${encodeURIComponent(id)}`, tags: ['live-safe'] },
  'reports.generate': { method: 'POST', service: 'collector', path: () => R, tags: ['live-write'] },
};
