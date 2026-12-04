'use strict';

/**
 * Report kind investigation-briefing: one `quox investigate` record. Subject: the investigation (objective) id.
 * The loader is injected (deps.loadInvestigation, default adapters.loadInvestigation): it reads the objective and its
 * NotesQ notes with the org from ctx. The build is adapters.buildInvestigationBriefing (private notes make the report
 * private to its generator).
 */

const { ReportError } = require('../common.js');
const A = require('../adapters.js');

const MAX_SUBJECT = 200;

module.exports = {
  kind: 'investigation-briefing',
  subjectKeys: Object.freeze([]),
  parseSubject(raw) {
    if (raw !== undefined && (typeof raw !== 'string' || raw.length > MAX_SUBJECT)) throw new ReportError('invalid_input', 400, 'subject must be an id');
    const id = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
    if (!id) throw new ReportError('invalid_input', 400, 'an investigation briefing needs subject: the investigation id');
    return id;
  },
  async load(ctx, subject, deps) {
    const loadInvestigation = deps.loadInvestigation || ((c, id) => A.loadInvestigation(c, id));
    return loadInvestigation(ctx, subject);
  },
  build(sources) { return A.buildInvestigationBriefing(sources); },
};
