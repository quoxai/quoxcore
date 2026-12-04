// quox#1988: when the MatrixCommsView "thinking" pill clears.
//
// It cleared only for @_quoxagent_ senders. In a dev_slot room the answer
// comes from the slot's own @slot_ puppet (the held session speaking via
// `quox slot say`, relayed by the collector), so the pill spun forever there.
// Pure so the predicate is unit tested apart from the view.

// Mirrors services/collector/lib/devSlotMatrixProvision.js puppetForSlot().
export function slotPuppetLocalpart(slotId) {
  if (!slotId) return null
  const id = String(slotId).toLowerCase().replace(/[^a-z0-9_-]/g, '')
  return id ? `slot_${id.slice(-12)}` : null
}

function localpartOf(userId) {
  if (typeof userId !== 'string' || !userId.startsWith('@')) return null
  const m = /^@([^:]+)/.exec(userId)
  return m ? m[1] : null
}

// Is `sender` the slot's own puppet? With the room's slot id (ai.quox.room
// node_id) known this is an exact match; without it any @slot_ user counts.
export function isSlotOwnPuppetSender(sender, slotId) {
  const lp = localpartOf(sender)
  if (!lp || !lp.startsWith('slot_')) return false
  const expected = slotPuppetLocalpart(slotId)
  return expected ? lp === expected : true
}

export function shouldClearThinking({ eventType, sender, nodeType, nodeId, isAgentUserId }) {
  if (eventType !== 'm.room.message') return false
  if (typeof isAgentUserId === 'function' && isAgentUserId(sender)) return true
  return nodeType === 'dev_slot' && isSlotOwnPuppetSender(sender, nodeId)
}
