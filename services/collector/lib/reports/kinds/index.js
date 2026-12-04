'use strict';

/**
 * QINTEL R5: the ONE registry of report kinds. store.js (KINDS and the SQL CHECK guard), routes.js (generate and
 * cite resolution) read it; nothing else lists the kinds. One module per kind, each exporting:
 *
 *   kind           the kind name stored on the row
 *   subjectKeys    the allowlist of fields an object subject may carry ([] when the subject is a plain id or none)
 *   parseSubject(raw)          -> the normalised subject, or ReportError 400 (unknown fields refused)
 *   load(ctx, subject, deps)   -> sources. Reads only, the org from ctx only, never from the subject
 *   build(sources)             -> { kind, visibility, note_scopes, subject_key, subject, sections, unknowns }
 *   resolveCite?               { <cite kind>: async (cite, ctx, deps) => resolution } for cite kinds only it knows
 *
 * Adding a kind: add its module here AND add it to the reports table CHECK through the migration in store.js.
 */

const { ReportError } = require('../common.js');
const { GATE_CONTROL_FIELDS, allowlisted } = require('./subject.js');

const MODULES = Object.freeze([
  require('./investigation-briefing.js'),
  require('./opportunity-portfolio.js'),
  require('./proposals-summary.js'),
  require('./signal-digest.js'),
  require('./plan-progress.js'),
]);

const BY_KIND = new Map(MODULES.map((m) => [m.kind, m]));
const KINDS = Object.freeze(MODULES.map((m) => m.kind));

function get(kind) { return BY_KIND.get(kind) || null; }

function mustGet(kind) {
  const m = get(kind);
  if (!m) throw new ReportError('invalid_input', 400, `kind must be one of ${KINDS.join(', ')}`);
  return m;
}

/** The resolver a kind module offers for a cite kind the shared resolver does not know, or null. */
function resolverFor(citeKind) {
  for (const m of MODULES) {
    if (m.resolveCite && typeof m.resolveCite[citeKind] === 'function') return m.resolveCite[citeKind];
  }
  return null;
}

module.exports = { KINDS, MODULES, GATE_CONTROL_FIELDS, get, mustGet, allowlisted, resolverFor };
