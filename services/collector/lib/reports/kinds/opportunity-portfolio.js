'use strict';

/**
 * Report kind opportunity-portfolio: every non-archived opportunity in the caller's org. It takes no subject (the
 * subject is the org from ctx). Reads lib/proposals/store.js through deps.P; deps.proposalsDb() refuses (503) when
 * that store is not ready. The build is adapters.buildOpportunityPortfolio.
 */

const { ReportError } = require('../common.js');
const A = require('../adapters.js');

const MAX_SUBJECT = 200;

module.exports = {
  kind: 'opportunity-portfolio',
  subjectKeys: Object.freeze([]),
  parseSubject(raw) {
    if (raw !== undefined && (typeof raw !== 'string' || raw.length > MAX_SUBJECT)) throw new ReportError('invalid_input', 400, 'subject must be an id');
    if (typeof raw === 'string' && raw.trim()) throw new ReportError('invalid_input', 400, 'an opportunity portfolio covers your whole org: it takes no subject');
    return null;
  },
  async load(ctx, _subject, deps) {
    deps.proposalsDb();
    return { P: deps.P, ctx };
  },
  build(sources) { return A.buildOpportunityPortfolio(sources.P, sources.ctx); },
};
