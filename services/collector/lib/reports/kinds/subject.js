'use strict';

/**
 * QINTEL R5: the object-subject allowlist every report kind shares (VULCAN condition 3, the platformFields pattern).
 * Kept apart from index.js so a kind module can use it without a require cycle.
 */

const { ReportError } = require('../common.js');

// The approval gate's own control fields (canonicalAction.js): they may ride along on an object subject and are
// dropped before the subject is used, never stored and never read by a loader.
const GATE_CONTROL_FIELDS = Object.freeze(['_approvalId', '_resumeToken']);

/**
 * An object subject checked against its kind's allowlist: an unknown field is refused (400, the fields named);
 * the gate control fields pass and are dropped. Returns a plain object holding only allowlisted fields.
 */
function allowlisted(raw, keys, kind) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ReportError('invalid_input', 400, `a ${kind} subject is an object with only: ${keys.join(', ') || 'no fields'}`);
  const bad = Object.keys(raw).filter((k) => !keys.includes(k) && !GATE_CONTROL_FIELDS.includes(k));
  if (bad.length) throw new ReportError('invalid_input', 400, `a ${kind} subject may carry only: ${keys.join(', ') || 'no fields'}`, { fields: bad });
  const out = {};
  for (const k of keys) if (raw[k] !== undefined) out[k] = raw[k];
  return out;
}

module.exports = { GATE_CONTROL_FIELDS, allowlisted };
