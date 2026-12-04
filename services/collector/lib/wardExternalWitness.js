'use strict';
/**
 * POST /api/v1/ward/witness: anchor an EXTERNAL payload hash into a WARD chain (SPATIAL-W5). The
 * generic evidence door: plugin backends keep their own hash chains and an org-authed caller
 * anchors chain tips here, making external event logs tamper-evident without sharing service keys.
 * Body: { chainId, sourceId, payloadHash, sourceTs?, tags? }.
 *
 * AUDIT CRITICAL: chainId was caller-chosen, so an org-A user could witness forged entries into
 * org-B's chain or the CORE audit chain (ward:org/quox/env/production). External witnesses are
 * confined to the plugin namespace AND the caller's own org segment, from the verified JWT:
 *   ward:plugin/<plugin>/org/<callerOrg>[/...]
 *
 * VULCAN 2026-11-13 (WARD group commit): the response is a receipt, so the witness is durable
 * (committed before it returns). witness() returning null means a duplicate OR a failed commit /
 * refused append, so a null is resolved by looking the source up: a real duplicate returns the
 * existing receipt, anything else is a 503 (mirrors lib/authAuditWitness.js).
 *
 * @param {{ getWard: () => Promise<object>, auditOp: Function,
 *   witnessExternal: (ward: object, args: object) => object|null }} deps
 *   witnessExternal is the server's wiring: it fixes sourceKind EXTERNAL and durable: true.
 */
function makeExternalWitnessHandler(deps) {
  return async function externalWitness(req, res) {
    const { chainId, sourceId, payloadHash, sourceTs, tags } = (req && req.body) || {};
    const callerOrg = req && req.user ? req.user.org_id : undefined;
    if (!callerOrg) {
      return res.status(403).json({ error: 'org_context_required' });
    }
    const scopeOk = typeof chainId === 'string'
      && /^ward:plugin\/[a-z0-9-]{1,64}\/org\//.test(chainId)
      && (chainId.split('/org/')[1] || '').split('/')[0] === callerOrg;
    if (!scopeOk) {
      return res.status(403).json({
        error: 'chain_scope_denied',
        detail: `chainId must match ward:plugin/<plugin>/org/${callerOrg}`,
      });
    }
    if (!chainId || typeof chainId !== 'string' || chainId.length > 200) {
      return res.status(400).json({ error: 'chainId required' });
    }
    if (!sourceId || typeof sourceId !== 'string' || sourceId.length > 200) {
      return res.status(400).json({ error: 'sourceId required' });
    }
    if (!/^[0-9a-f]{64}$/.test(payloadHash || '')) {
      return res.status(400).json({ error: 'payloadHash must be sha256 hex' });
    }
    try {
      const ward = await deps.getWard();
      const entry = deps.witnessExternal(ward, {
        chainId,
        sourceId,
        payloadHash,
        sourceTs: sourceTs || new Date().toISOString(),
        tags: Array.isArray(tags) ? tags.slice(0, 8).map(String) : [],
        scope: `external witness via api (org=${callerOrg || 'unknown'})`,
      });
      if (!entry) {
        const existing = typeof ward.getEntryBySource === 'function' ? ward.getEntryBySource(chainId, 'EXTERNAL', sourceId) : null;
        if (existing) {
          return res.json({ success: true, duplicate: true, entryId: existing.ward_entry_id, seq: existing.seq, chainId });
        }
        return res.status(503).json({ success: false, error: 'witness_failed', detail: 'WARD committed no entry for this source' });
      }
      deps.auditOp('ops.ward.external.witnessed', { chain_id: chainId, source_id: sourceId, org_id: callerOrg });
      return res.json({ success: true, duplicate: false, entryId: entry.ward_entry_id, seq: entry.seq, chainId });
    } catch (err) {
      return res.status(500).json({ error: 'witness_failed', detail: err.message });
    }
  };
}

module.exports = { makeExternalWitnessHandler };
