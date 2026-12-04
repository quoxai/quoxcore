/**
 * POST /api/v1/slots/:name/release
 *
 * FND_01M772PBVFC4HGBBVQ97F4AZFE (QuoxSecurity ENG_01M72R5765F2YC6W13D9CS6PW4):
 * the route passed the BODY's holder_session to releaseSlot(), which counts a
 * matching session name as proof of holding, and took `force` from the body
 * for any caller. Any org member or agent could release a slot it did not hold
 * (e.g. hitl) by guessing or reading its holder_session, or by sending
 * force:true, then check it out and redirect the owner's approvals and run cards.
 *
 * Now:
 *  - the holder is proven ONLY by the caller's VERIFIED identity
 *    (deriveCallerIdentity from the token) matching the slot's holder_identity,
 *    or by the attach-lease member key from the token. The body's
 *    holder_session is never passed to the store as proof;
 *  - `force` (owner override, e.g. the dashboard deck's release button) takes
 *    effect ONLY for a HUMAN org owner/admin (isHumanAdmin: never a service
 *    key, never an agent-operated token). A non-admin that sends force is
 *    treated as an ordinary release: it succeeds only if it is the verified
 *    holder, else 403.
 * holder_session from the body is still recorded in the audit envelope as the
 * caller's claim, never as authority.
 */
function createSlotReleaseHandler(deps) {
  const {
    getDb, devSlots, resolveSlotOrgId, deriveCallerIdentity, callerFromReq, isHumanAdmin,
    storeAuditEnvelope, onReleased,
  } = deps;
  return function slotReleaseHandler(req, res) {
    if (typeof getDb === 'function' && !getDb()) return res.status(503).json({ error: 'storage unavailable' });
    const orgId = resolveSlotOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'org could not be resolved' });
    const { holder_session: claimedSession, force: forceRequested } = req.body || {};
    const adminForce = !!forceRequested && typeof isHumanAdmin === 'function' && isHumanAdmin(req) === true;

    try {
      const result = devSlots.releaseSlot({
        orgId, name: req.params.name,
        // FND_01M772PBVFC4HGBBVQ97F4AZFE: never the body's holder_session.
        holderSession: null,
        force: adminForce,
        holderIdentity: deriveCallerIdentity(req),
        memberKey: callerFromReq(req).memberKey,
      });
      if (!result.ok) {
        if (result.code === 'not_found') return res.status(404).json({ error: 'unknown slot' });
        if (result.code === 'forbidden') {
          return res.status(403).json({
            error: forceRequested && !adminForce
              ? 'force is for a human org owner or admin; only the holder can release this slot'
              : 'only the holder (or a human org owner/admin with force) can release this slot',
          });
        }
        return res.status(500).json({ error: 'release failed' });
      }
      if (typeof storeAuditEnvelope === 'function') {
        storeAuditEnvelope({
          type: 'event', from: `session.${claimedSession || 'unknown'}`, to: 'audit.system', intent: 'quox.slot.release',
          corr: result.slot.id,
          payload: {
            org_id: orgId, name: req.params.name, holder_session: claimedSession || null,
            force: adminForce, force_requested: !!forceRequested, released_by: deriveCallerIdentity(req),
          },
        });
      }
      if (typeof onReleased === 'function') onReleased({ slot: result.slot, name: req.params.name });
      return res.json({ slot: result.slot });
    } catch (err) {
      console.error('[DevSlots] release failed:', err.message);
      return res.status(500).json({ error: 'release failed' });
    }
  };
}

/**
 * FND_01M772PBVFC4HGBBVQ97F4AZFE (second eviction path): retire is a hard
 * DELETE, gated only by requireAdminRole, which also passes service keys and
 * qmcp_ agent tokens. Retiring a HELD or STALE slot (one with a holder) now
 * needs a HUMAN org owner/admin; a free or unknown slot is left to the
 * existing rule. Fails closed when isHumanAdmin is not wired.
 * Returns null (proceed) or {status, error}.
 */
function retireHeldSlotRefusal(slot, req, isHumanAdmin) {
  if (!slot || !['held', 'stale'].includes(slot.state)) return null;
  if (typeof isHumanAdmin === 'function' && isHumanAdmin(req) === true) return null;
  return { status: 403, error: `slot ${slot.name} is held; only a human org owner or admin can retire a held slot (release it first)` };
}

module.exports = { createSlotReleaseHandler, retireHeldSlotRefusal };
