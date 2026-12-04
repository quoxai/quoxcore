/**
 * 'research.*' endpoints: governed web research read-backs (collector).
 *
 * QINTEL-3 Q2: the web_read rows recorded for one conversation of the caller's org
 * (services/collector/lib/researchProvenanceStore.js createResearchReadsHandler). `quox research ask`
 * uses it to print READ (proven) vs CITED BUT NOT READ.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const research = {
  'research.reads': { method: 'GET', service: 'collector', path: ({ conversation }) => `/api/v1/research/reads?conversation=${encodeURIComponent(conversation)}`, tags: ['live-safe'] },
};
