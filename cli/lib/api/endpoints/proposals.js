/**
 * 'proposals.*' endpoints: QuoxProposals (QUOXPROPOSALS P0), served by the collector at
 * /api/v1/proposals (services/collector/lib/proposals/routes.js). Org and actor come from the
 * signed-in identity server-side; no org segment in the URL.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

const B = '/api/v1/proposals';

export const proposals = {
  'proposals.list': { method: 'GET', service: 'collector', path: () => B, tags: ['live-safe'] },
  'proposals.get': { method: 'GET', service: 'collector', path: ({ id }) => `${B}/${encodeURIComponent(id)}`, tags: ['live-safe'] },
  'proposals.dispatches': { method: 'GET', service: 'collector', path: () => `${B}/dispatches`, tags: ['live-safe'] },
  'proposals.receipts': { method: 'GET', service: 'collector', path: ({ id }) => `${B}/${encodeURIComponent(id)}/receipts`, tags: ['live-safe'] },
  'proposals.create': { method: 'POST', service: 'collector', path: () => B, tags: ['live-write'] },
  // QINTEL piece 2: a person drafts a QuoxPlan handoff proposal (the twin of the proposals_draft chat tool).
  'proposals.draft': { method: 'POST', service: 'collector', path: () => `${B}/drafts`, tags: ['live-write'] },
  'proposals.fromSeo': { method: 'POST', service: 'collector', path: () => `${B}/from-seo`, tags: ['live-write'] },
  'proposals.decide': { method: 'POST', service: 'collector', path: ({ id }) => `${B}/${encodeURIComponent(id)}/decisions`, tags: ['live-write'] },
};
