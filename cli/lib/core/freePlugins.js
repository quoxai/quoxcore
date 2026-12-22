/**
 * OPERATION-STRIPE F49: which plugin ids are free (price 0), so a 402
 * LICENSE_REQUIRED for one points at `quox setup license claim-free <id>`
 * instead of a key file the person never bought.
 *
 * This only shapes a HINT. The server stays the sole authority on what can be
 * claimed free: POST /api/setup/licensing/free/device/start checks the signed
 * catalogue and refuses anything that is not free.
 *
 * A 402 body that says so (`free: true` or `price: 0`) wins. Otherwise the id
 * is checked against this mirror of services/auth/lib/entitlements.js
 * FALLBACK_FREE_ENTITLEMENT_IDS (itself a mirror of the catalogue rows priced
 * at 0), minus `core`, which is never gated.
 */
export const FREE_PLUGIN_IDS = new Set([
  'prompts-library',
  'aocl-developer-kit',
  'cognitive-topology',
  'files',
  'noc',
  'soc',
  'system-maintenance',
  'workflow-library',
  'codebase-mirror',
  'visualizations',
  'local-inference',
]);

/** Is the plugin named in a licence refusal body a free one? */
export function isFreePlugin(pluginId, body = {}) {
  if (!pluginId || typeof pluginId !== 'string') return false;
  if (body && (body.free === true || body.price === 0)) return true;
  return FREE_PLUGIN_IDS.has(pluginId);
}

/** The one-line next step for a free plugin that has not been claimed yet. */
export function claimFreeCommand(pluginId) {
  return `quox setup license claim-free ${pluginId}`;
}
