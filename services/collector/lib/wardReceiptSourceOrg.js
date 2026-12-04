'use strict';

/**
 * VULCAN FND_01M8FMZT112ZPZA3RAS4BE9114: the owning org of a WARD receipt's SOURCE, for
 * POST /ward/verify-receipt (services/ward/api-cjs.cjs). The deployment chain carries every org's
 * witnesses, so a per-chain check cannot say whose a receipt is; the source row can.
 *
 * AEE: the envelope row's org_id in the collector AEE store (the same row GET /aee/:id scopes on).
 * Any other source kind, a missing row, an untagged (NULL) row or a read error resolves to null,
 * and the route fails closed on null.
 *
 * @param {(id: string) => ({ org_id?: string|null }|null|undefined)} getEnvelopeRow
 * @returns {(sourceKind: string, sourceId: string) => (string|null)}
 */
function makeWardReceiptSourceOrg(getEnvelopeRow) {
  return (sourceKind, sourceId) => {
    if (sourceKind !== 'AEE' || typeof sourceId !== 'string' || !sourceId) return null;
    if (typeof getEnvelopeRow !== 'function') return null;
    let row = null;
    try { row = getEnvelopeRow(sourceId); } catch { return null; }
    return row && typeof row.org_id === 'string' && row.org_id ? row.org_id : null;
  };
}

module.exports = { makeWardReceiptSourceOrg };
