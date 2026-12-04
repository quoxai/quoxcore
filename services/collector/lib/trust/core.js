'use strict';
/**
 * TRUST-LAYER P1: loader for the shared trust core (services/shared/trust/trustCore.cjs).
 * Repo layout: services/collector/lib/trust -> services/shared. Image layout (Dockerfile:
 * COPY services/shared /app/services-shared): /app/lib/trust -> /app/services-shared.
 * Same two-layout pattern as lib/checkpointApprovalRequirement.js. No fallback copy: a
 * missing trust core is a broken image and must fail loudly.
 */
function load() {
  const errors = [];
  for (const p of ['../../../shared/trust/trustCore.cjs', '../../services-shared/trust/trustCore.cjs']) {
    try { return require(p); } catch (e) { errors.push(`${p}: ${e && e.message}`); }
  }
  throw new Error(`trust core not found (${errors.join('; ')})`);
}

module.exports = load();
