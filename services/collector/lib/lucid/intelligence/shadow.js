'use strict';

/**
 * LUCID-INTELLIGENCE shadow comparison (LI-0). Pure: takes an already-built situation,
 * renders what today's consumers say (voice and the chat/CLI headline) and scores
 * each with briefQuality. It never builds a situation, never touches the journal, never
 * moves a cursor and never calls a model, so it is safe to run over live data.
 *
 * From LI-2/LI-3 a candidate brief is passed alongside, and the report compares the two.
 */

const S = require('../situation.js');
const { lintBrief } = require('./briefQuality.js');

function legacyRenders(sit) {
  return {
    voice: S.renderSpoken(sit),
    headline: String(sit.L0 || ''),
  };
}

/**
 * @param {object} sit a situation from buildSituation / situationFor
 * @param {{candidate?: {text: string, surface?: string}}} [opts]
 */
function shadowReport(sit, { candidate } = {}) {
  const r = legacyRenders(sit);
  const report = {
    needs_you: (sit.needs_you || []).length,
    legacy: {
      voice: { text: r.voice, ...lintBrief(r.voice, { surface: 'voice' }) },
      headline: { text: r.headline, ...lintBrief(r.headline, { surface: 'chat' }) },
    },
  };
  if (candidate && typeof candidate.text === 'string') {
    const surface = candidate.surface || 'voice';
    report.candidate = { text: candidate.text, ...lintBrief(candidate.text, { surface }) };
    report.delta = {
      words: report.candidate.words - report.legacy.voice.words,
      findings: report.candidate.findings.length - report.legacy.voice.findings.length,
    };
  }
  return report;
}

module.exports = { shadowReport, legacyRenders };
