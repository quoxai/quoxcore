/**
 * QUOXIDENTITY AS-4: an agent's address is CORE and free.
 *
 * Owner ruling 2026-11-12: "An agent's address (its canonical slot) is CORE and
 * free. Ad-hoc slots stay a paid Dev Suite (quoxslots) feature." Every
 * /api/v1/slots* route was mounted behind requireLicence('quoxslots'), so an
 * unlicensed org could not even read or wake the slot an admin had bound to its
 * own agent identity.
 *
 * This wraps that gate for the per-slot routes an agent address needs (read,
 * say, wait/SSE, checkout, heartbeat, release, control). Same precedent as
 * lib/fleetFreeAllowance.js:
 *   - a licensed org behaves exactly as before;
 *   - an UNLICENSED org passes ONLY when :name is bound in agent_slot_bindings
 *     (migrations/aee/029) for that same org;
 *   - an unbound (ad-hoc) slot keeps the usual 403, so creating or using an
 *     ad-hoc slot still needs the licence (checkout --create of an unbound name
 *     is refused here before the store can create it);
 *   - the binding lookup FAILS CLOSED: an error refuses (503), never opens.
 *
 * Creating a binding stays a human-org-admin act (lib/agentAttachSlotBinding.js);
 * this gate only reads bindings, it never writes one.
 */
'use strict';

/**
 * @param {object} deps
 * @param {(orgId: string, pluginId: string) => Promise<boolean>} deps.isPluginLicensed
 * @param {(orgId: string, pluginId: string) => Promise<{licensed: boolean, unavailable: boolean}>} [deps.licenseVerdict]
 * @param {(req: object) => string|null} deps.resolveOrgId same resolver requireLicence uses
 * @param {(args: {orgId: string, slotName: string}) => (boolean|object|null)} deps.getBindingBySlot
 * @returns {(pluginId: string, label?: string) => Function} express middleware factory
 */
function createAgentSlotAllowanceGate({ isPluginLicensed, licenseVerdict = null, resolveOrgId, getBindingBySlot }) {
  if (typeof isPluginLicensed !== 'function') throw new TypeError('isPluginLicensed is required');
  if (typeof resolveOrgId !== 'function') throw new TypeError('resolveOrgId is required');
  if (typeof getBindingBySlot !== 'function') throw new TypeError('getBindingBySlot is required');

  return function agentSlotFreeAllowance(pluginId, label) {
    if (!pluginId) throw new TypeError('pluginId is required');
    const name = label || pluginId;

    return async function agentSlotAllowanceGate(req, res, next) {
      let orgId = null;
      try { orgId = resolveOrgId(req); } catch { orgId = null; }
      if (!orgId) return res.status(401).json({ error: `Organisation context required for ${name}` });

      // 1. Licence first: a licensed org never depends on the binding lookup.
      let licensed = false;
      let licenceUnavailable = false;
      try {
        if (licenseVerdict) {
          const v = await licenseVerdict(orgId, pluginId);
          if (v && v.unavailable) licenceUnavailable = true;
          else licensed = !!(v && v.licensed);
        } else {
          licensed = !!(await isPluginLicensed(orgId, pluginId));
        }
      } catch {
        licenceUnavailable = true;
      }
      if (licensed) return next();

      // 2. The free allowance: only the org's own agent-bound slot.
      const slotName = req.params && req.params.name;
      let bound = false;
      if (slotName) {
        try {
          bound = !!(await getBindingBySlot({ orgId, slotName: String(slotName) }));
        } catch {
          return res.status(503).set('Retry-After', '5').json({
            error: 'AGENT_SLOT_CHECK_UNAVAILABLE',
            message: `${name}: could not confirm ${slotName} is an agent address, refusing`,
            retryable: true,
          });
        }
      }
      if (bound) {
        req.agentSlotAllowance = 'agent_bound';
        return next();
      }

      if (licenceUnavailable) {
        return res.status(503).set('Retry-After', '5').json({
          error: pluginId === 'quoxslots'
            ? `${name} licence check unavailable. Quox auth is down, so slot messages cannot be sent right now`
            : `${name} licence check unavailable, retry shortly`,
        });
      }
      return res.status(403).json({
        error: `${name} is not licensed for this organisation`,
        message: 'An agent\'s own slot (its address) is free; other slots need the Dev Suite licence (quox license)',
      });
    };
  };
}

module.exports = { createAgentSlotAllowanceGate };
