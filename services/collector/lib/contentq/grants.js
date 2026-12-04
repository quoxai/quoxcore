'use strict';

/**
 * CO-P4 ContentQ standing grants, gate side. Consulted ONLY by approvalGate.checkApproval for the agent tool
 * content_queue (the same boundary ContactsQ grants use): when a live grant covers the slot EXACTLY (brand + channel +
 * pillar, the brand check passed, no always-ask rule fires; lib/contentq/queue.js coverage), the gate records the
 * grant with reserve() and skips the card. The reservation lives in a module-private WeakMap keyed by the gate INPUT
 * OBJECT, so nothing a model puts in the input (a grant_id field, a nested object) can name or claim a grant; the
 * effect reads it back with reservationFor(input). Grants are created and revoked only by a person with
 * ORG_MANAGE_SETTINGS through the routes; there is no agent tool for either.
 */

const store = require('./store.js');

const reservations = new WeakMap();

/** The grant that covers this content_queue gate input as the slot stands, or null (also on any error). */
async function coversToolCall(orgId, input) {
  if (!orgId || !input || typeof input !== 'object' || typeof input.slot_id !== 'string') return null;
  const slot = store.getSlot(orgId, input.slot_id);
  if (!slot || slot.status !== 'queued') return null;
  // The gate input names the hash the card would show; a grant only covers that exact payload.
  if (typeof input.payload_sha256 !== 'string' || input.payload_sha256 !== slot.payload_sha256) return null;
  const { getDefaultQueue } = require('./queue.js');
  const cov = await getDefaultQueue().coverage(orgId, slot.id);
  return cov && cov.grant ? cov.grant : null;
}

function reserve(input, grant) {
  if (input && typeof input === 'object' && grant && grant.id) reservations.set(input, grant);
}

function reservationFor(input) {
  return (input && typeof input === 'object' && reservations.get(input)) || null;
}

module.exports = { coversToolCall, reserve, reservationFor };
