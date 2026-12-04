/**
 * 'opportunities.*' endpoints: the QuoxProposals opportunity lifecycle (QINTEL-R2), `quox opportunities` (alias
 * `quox opp`), served by the collector at /api/v1/opportunities (services/collector/lib/proposals/routes.js). Org and
 * actor come from the signed-in identity server-side; no org segment in the URL.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

const O = '/api/v1/opportunities';
const verb = (v) => ({ method: 'POST', service: 'collector', path: ({ id }) => `${O}/${encodeURIComponent(id)}/${v}`, tags: ['live-write'] });

export const opportunities = {
  'opportunities.list': { method: 'GET', service: 'collector', path: () => O, tags: ['live-safe'] },
  'opportunities.get': { method: 'GET', service: 'collector', path: ({ id }) => `${O}/${encodeURIComponent(id)}`, tags: ['live-safe'] },
  'opportunities.score': verb('score'),
  'opportunities.qualify': verb('qualify'),
  'opportunities.investigate': verb('investigate'),
  'opportunities.defer': verb('defer'),
  'opportunities.reject': verb('reject'),
  'opportunities.reassess': verb('reassess'),
  'opportunities.merge': verb('merge'),
  'opportunities.promote': verb('promote'),
  // QINTEL-R2 slice 2: the candidate-only miner (services/collector/lib/proposals/opportunityMiner.js).
  'opportunities.mine': { method: 'POST', service: 'collector', path: () => `${O}/mine`, tags: ['live-write'] },
};
