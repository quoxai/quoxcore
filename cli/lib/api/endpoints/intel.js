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
  // QINTEL-INTEL phase 1: the org's typed variable catalogue and the comparison matrix.
  'intel.variables': { method: 'GET', service: 'collector', path: () => `${I}/variables`, tags: ['live-safe'] },
  'intel.variableDefine': write(() => `${I}/variables`),
  'intel.compare': { method: 'GET', service: 'collector', path: () => `${I}/compare`, tags: ['live-safe'] },
  // QINTEL-INTEL phase 2: watched sources, refresh through the governed web reader, saved copies and change events.
  'intel.sources': { method: 'GET', service: 'collector', path: () => `${I}/sources`, tags: ['live-safe'] },
  'intel.sourceAdd': write(({ id }) => `${I}/targets/${enc(id)}/sources`),
  'intel.sourceRemove': write(({ id }) => `${I}/sources/${enc(id)}/remove`),
  'intel.refresh': write(({ id }) => `${I}/targets/${enc(id)}/refresh`),
  'intel.snapshot': { method: 'GET', service: 'collector', path: ({ id }) => `${I}/snapshots/${enc(id)}`, tags: ['live-safe'] },
  'intel.changes': { method: 'GET', service: 'collector', path: () => `${I}/changes`, tags: ['live-safe'] },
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
