/**
 * 'outcomes.*' endpoints: OutcomeMeasurement (QINTEL-R4), `quox outcomes`, served by the collector at /api/v1/outcomes
 * (services/collector/lib/outcomes/routes.js). Org and actor come from the signed-in identity server-side; no org
 * segment in the URL.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

const O = '/api/v1/outcomes';

export const outcomes = {
  'outcomes.list': { method: 'GET', service: 'collector', path: () => O, tags: ['live-safe'] },
  'outcomes.get': { method: 'GET', service: 'collector', path: ({ id }) => `${O}/${encodeURIComponent(id)}`, tags: ['live-safe'] },
  'outcomes.define': { method: 'POST', service: 'collector', path: () => O, tags: ['live-write'] },
  'outcomes.record': { method: 'POST', service: 'collector', path: ({ id }) => `${O}/${encodeURIComponent(id)}/readings`, tags: ['live-write'] },
  'outcomes.resolve': { method: 'POST', service: 'collector', path: ({ id }) => `${O}/${encodeURIComponent(id)}/verdict`, tags: ['live-write'] },
};
