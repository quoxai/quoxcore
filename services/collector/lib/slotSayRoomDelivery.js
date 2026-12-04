'use strict';

/**
 * slotSayRoomDelivery.js — quox#1987. `quox slot say` relayed into the slot's
 * Matrix room fire-and-forget, so a failed relay, or a say parked in the
 * in-memory room queue (devSlotRoomTracker.js) while the room provisions,
 * looked exactly like a delivered one to the sender. This reports the room
 * outcome so the CLI can say which it was. It never fails the say (the
 * witnessed record is the cache row + envelope) and does not change the queue
 * design: it only reports what the queue or the relay did.
 *
 * Outcomes:
 *   delivered        relay landed (event_id when the appservice returned one)
 *   queued_in_memory room not provisioned yet; held in the in-memory queue,
 *                    relayed when the room lands, lost on a collector restart
 *   failed           relay refused/unreachable, or the queue refused it
 *   pending          relay still running past the report budget (unknown yet)
 */

const ROOM_DELIVERY = Object.freeze({
  DELIVERED: 'delivered',
  QUEUED_IN_MEMORY: 'queued_in_memory',
  FAILED: 'failed',
  PENDING: 'pending',
});

// Reasons reach the caller, so they are a closed set: raw error text (which
// can carry an internal appservice URL or host) is logged server-side only.
const RELAY_FAILED = 'the room relay failed';
const QUEUE_CODES = new Set(['no_slot', 'too_many_slots', 'queue_full']);
const SAFE_RELAY_REASONS = new Set([
  'the slot could not join that room; invite a Quox agent user to it once and it will self-heal',
  'that room does not exist',
  'the appservice rejected our credentials',
  'the Matrix appservice did not respond in time',
  'the Matrix appservice key is not configured',
  'the slot has no Matrix room',
  'nothing to relay',
  RELAY_FAILED,
]);

function safeRelayReason(reason) {
  if (typeof reason !== 'string') return RELAY_FAILED;
  if (SAFE_RELAY_REASONS.has(reason) || /^the bridge returned \d{3}$/.test(reason)) return reason;
  return RELAY_FAILED;
}

function queueRefusedReason(code) {
  return `the room queue refused the message: ${QUEUE_CODES.has(code) ? code : 'error'}`;
}

const QUEUED_REASON = 'room not provisioned yet; held in memory and relayed when it lands (lost if the collector restarts)';

/**
 * @param {object} p
 * @param {boolean} p.roomPending - the slot has no matrix_room_id yet.
 * @param {Function} p.enqueue - () => {queued, position?, reason?} (devSlotRoomTracker.enqueue bound to the slot).
 * @param {Function} p.relay - () => Promise<{ok, eventId?, reason?}> (relaySlotMessageResult bound to the slot).
 * @param {number} [p.budgetMs=4000] - how long to wait for the relay before reporting pending.
 * @returns {Promise<{status: string, reason?: string, event_id?: string, position?: number}>}
 */
async function deliverSayToRoom({ roomPending, enqueue, relay, budgetMs = 4000, log = console } = {}) {
  const warn = (msg) => { try { log && log.warn && log.warn(`[DevSlots] say room delivery: ${msg}`); } catch { /* logging never fails a say */ } };
  if (roomPending) {
    let q;
    try { q = enqueue(); } catch (err) { warn(`enqueue threw: ${err && err.message}`); q = { queued: false, reason: 'error' }; }
    if (q && q.queued) {
      return { status: ROOM_DELIVERY.QUEUED_IN_MEMORY, reason: QUEUED_REASON, ...(q.position ? { position: q.position } : {}) };
    }
    if (q && !QUEUE_CODES.has(q.reason)) warn(`enqueue refused: ${q.reason}`);
    return { status: ROOM_DELIVERY.FAILED, reason: queueRefusedReason(q && q.reason) };
  }

  const attempt = Promise.resolve()
    .then(() => relay())
    .then((r) => {
      if (r && r.ok) return { status: ROOM_DELIVERY.DELIVERED, ...(r.eventId ? { event_id: r.eventId } : {}) };
      const reason = safeRelayReason(r && r.reason);
      if (r && r.reason && reason !== r.reason) warn(`relay failed: ${r.reason}`);
      return { status: ROOM_DELIVERY.FAILED, reason };
    }, (err) => {
      warn(`relay threw: ${err && err.message}`);
      return { status: ROOM_DELIVERY.FAILED, reason: RELAY_FAILED };
    });

  let timer;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: ROOM_DELIVERY.PENDING, reason: 'still sending' }), budgetMs);
    if (timer.unref) timer.unref();
  });
  try {
    return await Promise.race([attempt, budget]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { ROOM_DELIVERY, QUEUED_REASON, RELAY_FAILED, deliverSayToRoom };
