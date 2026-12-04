'use strict';
/**
 * What a caller may see of the org's caller-number -> user mappings (FND_01M78AV9S60XAPNBJG24197K0R, 2026-11-12).
 * Mapping and removing need an org admin, so only an admin sees full numbers (to manage them); anyone else sees
 * each number masked to its last four digits, the same mask chat's voice_identities read uses. Fails closed.
 */
const { maskPeer } = require('../governedStoreReadTools.js');

// last4: the digits a masked number still shows, on every row, so "which number" is answerable without the full number.
function last4(number) {
  const d = String(number || '').replace(/\D/g, '');
  return d.length >= 4 ? d.slice(-4) : null;
}

function identitiesForCaller(rows, { isAdmin = false } = {}) {
  const list = (Array.isArray(rows) ? rows : []).map((r) => ({ ...r, last4: last4(r.number) }));
  if (isAdmin === true) return list;
  return list.map((r) => ({ ...r, number: maskPeer(r.number) }));
}

module.exports = { identitiesForCaller };
