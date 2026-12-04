'use strict';
/**
 * quox chat --no-stream: the non-streaming /chat/claude response carries `quox_events`, the same
 * quox_event bodies the stream emits (lib/quoxEvents.js quoxEventFor). Tool calls are recorded per
 * session as they finish (server.js trackToolExecution); the dispatcher hands them back with the
 * turn's tool outcomes and the response adds them as an additive field. Reporting only.
 */
const { quoxEventFor } = require('./quoxEvents.js');

const MAX_EVENTS = 50;

/** One finished tool call -> a quox_event body, or null when it is not a Quox effect. */
function buildTrackedQuoxEvent({ tool, status, input, result, call_id, envelope_id } = {}) {
  return quoxEventFor('tool.finished', { tool, status, input, result, ...(call_id ? { call_id } : {}), ...(envelope_id ? { envelope_id } : {}) });
}

/** Append to a tracker entry's quoxEvents (bounded). */
function recordQuoxEvent(entry, detail) {
  const ev = buildTrackedQuoxEvent(detail);
  if (!ev) return;
  if (!entry.quoxEvents) entry.quoxEvents = [];
  if (entry.quoxEvents.length < MAX_EVENTS) entry.quoxEvents.push(ev);
}

module.exports = { buildTrackedQuoxEvent, recordQuoxEvent };
