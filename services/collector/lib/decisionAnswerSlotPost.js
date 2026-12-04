'use strict';

/**
 * decisionAnswerSlotPost.js: OCULUS-FOUNDATIONS (quoxai/quox#1830).
 *
 * `quox ask --slot <s>` promises the answer is also posted to that slot. The auth service owns decisions and calls
 * POST /api/internal/slots/decision-answer (service key only) once a HUMAN resolves one; this is the framework-free
 * core of that route (server.js stays a thin wrapper, same shape as devSlotInboundByRoom.js).
 *
 * Rules: the slot is looked up in the decision's OWN org only (a same-named slot in another org is never touched);
 * an unknown slot posts nothing and answers 404 unknown_slot (the resolver's answer already stands); a repeat for the
 * same decision posts nothing more (idempotent on retries). The line goes through the SAME store append + Matrix room
 * relay the run-request reply uses: no new store, no parallel path.
 *
 * @param {object} p
 * @param {object} p.body - { org_id, slot, decision_id, text }
 * @param {object} p.devSlots - devSlotsStore ({ getSlot })
 * @param {object} p.devSlotMessages - devSlotMessagesStore ({ appendMessage, listMessages })
 * @param {Function} [p.relay] - ({ slot, text, from }) mirror into the slot's room; fire-and-forget
 * @param {Function} [p.audit] - storeAuditEnvelope
 * @returns {{status:number, body:object}}
 */
const DECISION_ANSWER_SOURCE = 'decision_answer';
const FROM = 'quox-ask';
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const NAME_RE = /^[A-Za-z0-9_.-]{1,60}$/;

function handleDecisionAnswerPost({ body, devSlots, devSlotMessages, relay, audit } = {}) {
  const orgId = typeof body?.org_id === 'string' ? body.org_id.trim() : '';
  const name = typeof body?.slot === 'string' ? body.slot.trim() : '';
  const decisionId = typeof body?.decision_id === 'string' ? body.decision_id.trim() : '';
  const text = typeof body?.text === 'string' ? body.text.trim().slice(0, 600) : '';
  if (!orgId || !NAME_RE.test(name) || !ID_RE.test(decisionId) || !text) {
    return { status: 400, body: { error: 'org_id, slot, decision_id and text are required' } };
  }
  const tail = `quox ask status ${decisionId}`;
  if (!text.endsWith(tail)) return { status: 400, body: { error: 'text must end with the status command for this decision' } };

  const slot = devSlots.getSlot({ orgId, name });
  if (!slot || slot.org_id !== orgId) return { status: 404, body: { error: 'unknown_slot' } };

  const prior = (devSlotMessages.listMessages({ orgId, slotId: slot.id, limit: 500 }) || [])
    .find((m) => m && m.source === DECISION_ANSWER_SOURCE && typeof m.text === 'string' && m.text.endsWith(tail));
  if (prior) return { status: 200, body: { ok: true, posted: false, already_posted: true, message_id: prior.id } };

  const stored = devSlotMessages.appendMessage({ orgId, slotId: slot.id, slotName: slot.name, from: FROM, text, source: DECISION_ANSWER_SOURCE });
  if (typeof audit === 'function') {
    try {
      audit({ type: 'event', from: 'service.auth', to: 'audit.system', intent: 'quox.slot.decision_answer', corr: slot.id,
        payload: { org_id: orgId, name: slot.name, decision_id: decisionId, text_length: text.length } });
    } catch (err) { console.warn(`[DevSlots] decision-answer audit failed (non-fatal): ${err.message}`); }
  }
  if (typeof relay === 'function' && slot.matrix_room_id) {
    const warn = (err) => console.warn(`[DevSlots] decision-answer relay for ${slot.name} failed (non-fatal): ${err.message}`);
    try { Promise.resolve(relay({ slot, text, from: FROM })).catch(warn); } catch (err) { warn(err); }
  }
  return { status: 201, body: { ok: true, posted: true, message_id: stored?.id || null } };
}

module.exports = { handleDecisionAnswerPost, DECISION_ANSWER_SOURCE };
