'use strict';
/**
 * QUOXON: the one switch for the response contract (owner decision 2026-11-05, "yes turn the contract on").
 *
 * ON by default. It was off in production because RESPONSE_CONTRACT_ENABLED was unset and the old gate demanded
 * the literal 'true' (an env-only switch, against the house rule). The value comes from the capability registry
 * (platformCapabilities.js: default 'true', offOnlyWhen 'false'), so unset = on, and only an explicit
 * RESPONSE_CONTRACT_ENABLED=false turns it off, as an emergency switch. /health reports the result.
 */
const { CAPABILITIES, evaluateCapability } = require('../platformCapabilities.js');

const ENTRY = CAPABILITIES.find((c) => c.key === 'RESPONSE_CONTRACT_ENABLED');

function responseContractStatus(env = process.env) {
  const raw = env.RESPONSE_CONTRACT_ENABLED;
  const source = raw === undefined || raw === '' ? 'default' : 'env';
  return { enabled: evaluateCapability(ENTRY, env).on, source };
}

module.exports = { responseContractStatus };
