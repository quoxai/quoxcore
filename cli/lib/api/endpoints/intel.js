/**
 * 'intel.*' endpoints: the QINTEL-R3 intelligence model (watch targets), `quox intel`, served by the collector at
 * /api/v1/intel (services/collector/lib/intel/routes.js). Org and actor come from the signed-in identity
 * server-side; no org segment in the URL.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

const I = '/api/v1/intel';
const enc = encodeURIComponent;
const write = (path) => ({ method: 'POST', service: 'collector', path, tags: ['live-write'] });

export const intel = {
  'intel.targets': { method: 'GET', service: 'collector', path: () => `${I}/targets`, tags: ['live-safe'] },
  'intel.show': { method: 'GET', service: 'collector', path: ({ id }) => `${I}/targets/${enc(id)}`, tags: ['live-safe'] },
  'intel.addTarget': write(() => `${I}/targets`),
  'intel.observe': write(({ id }) => `${I}/targets/${enc(id)}/observations`),
  'intel.hypothesisAdd': write(({ id }) => `${I}/targets/${enc(id)}/hypotheses`),
  'intel.hypothesisReassess': write(({ id }) => `${I}/hypotheses/${enc(id)}/reassess`),
  'intel.evidenceAdd': write(({ id }) => `${I}/hypotheses/${enc(id)}/evidence`),
  'intel.predict': write(({ id }) => `${I}/targets/${enc(id)}/predictions`),
  'intel.resolve': write(({ id }) => `${I}/predictions/${enc(id)}/resolve`),
  // Undo an add: appends a withdrawal record server-side, never edits or deletes (owner card 01M86TPTJZ779ARWJY4K3X775W).
  'intel.withdrawTarget': write(({ id }) => `${I}/targets/${enc(id)}/withdraw`),
  'intel.withdrawState': write(({ id }) => `${I}/states/${enc(id)}/withdraw`),
  'intel.withdrawHypothesis': write(({ id }) => `${I}/hypotheses/${enc(id)}/withdraw`),
  'intel.withdrawEvidence': write(({ id }) => `${I}/evidence/${enc(id)}/withdraw`),
  'intel.withdrawPrediction': write(({ id }) => `${I}/predictions/${enc(id)}/withdraw`),
};
