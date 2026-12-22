'use strict';

/**
 * LUCID-INTELLIGENCE LI-4 goal-aware Value scorer. Pure and deterministic: no model, no I/O.
 *
 * Given one insight, the goals the person can see and that person's feedback on the insight, it
 * returns { score, safety, reasons[] }. Reasons are plain words (no ids) so a brief can say why
 * something ranks where it does.
 *
 * What counts:
 *   - a goal counts only through a CONFIRMED link: the insight is `supported` AND its link is
 *     `explicit` (the person recorded it). A guessed (candidate / inferred) link adds nothing;
 *   - a goal's priority counts only when the goal itself is confirmed by a person; an agent's
 *     proposed goal adds nothing until someone confirms it;
 *   - the person's own feedback (useful / not_useful / wrong) moves a NON-safety item.
 *
 * HARD SAFETY INVARIANT (master plan LI-4: "without overriding incident safety"): a safety or
 * incident item scores at or above SAFETY_FLOOR, every non-safety item stays below it, and
 * negative feedback is ignored for a safety item. So no goal and no feedback can rank anything
 * above an incident, and "wrong" can never push an incident down.
 *
 * What marks a safety item for RANKING (isIncident, used by scoreInsight and the brief):
 *   - the insight's source urgency, `safety: { level: 'incident'|'critical', from }`, set only by
 *     the deterministic insight engine from LUCID's classification of the source (contracts.js
 *     SAFETY_LEVELS);
 *   - an explicit `safety: true`;
 *   - incident urgency `now` (LUCID's top urgency, situation.js URGENCY_RANK) in an incident area (systems,
 *     security; insightEngine INCIDENT_AREAS) or with no area given;
 *   - `severity: 'critical'`;
 *   but a situation item of kind `security` (a finding) at urgency `now` only when its severity is
 *   critical, since "now" there comes from severity high alone.
 * A security subject or kind ALONE is not an incident for ranking: a finding such as "admin login
 * has no rate limit" is work, not an outage, and pinning it at SAFETY_FLOOR put it above every goal
 * (the owner's read of the scratch-org brief, 2026-11-18). It is an incident when its source
 * carries one of the marks above.
 *
 * isSafetyCritical is the wider rule the herald's Focus budget uses (a security item never waits
 * behind the interruption budget): the incident marks above, plus `kind: 'security'` or a
 * subject/ref under `security:` (the same kind a quiet lesson may not mute, routes.js
 * teachesProtectedKind). That is about interruptions, not ranking.
 * A goal's priority band (even critical) is NOT a safety mark: it is the person's goal, not an
 * incident.
 */

const SAFETY_FLOOR = 1000;
const NON_SAFETY_MAX = SAFETY_FLOOR - 1;
const PRIORITY_WEIGHT = { critical: 40, high: 30, normal: 20, low: 10 };
const CONFIDENCE_WEIGHT = { high: 6, medium: 3, low: 0 };
const FEEDBACK_WEIGHT = { useful: 15, not_useful: -15, wrong: -30 };
const FEEDBACK_WORDS = { useful: 'useful', not_useful: 'not useful', wrong: 'wrong' };

const { SAFETY_LEVELS } = require('./contracts.js');
const { INCIDENT_AREAS } = require('./insightEngine.js');

const str = (v) => (typeof v === 'string' ? v : '');

/** A real incident or critical item: the safety mark for RANKING. */
function isIncident(x) {
  if (!x || typeof x !== 'object') return false;
  if (x.safety === true) return true;
  if (x.safety && typeof x.safety === 'object' && SAFETY_LEVELS.includes(x.safety.level)) return true;
  if (x.severity === 'critical') return true;
  if (x.urgency !== 'now') return false;
  // A security finding (situation kind `security`) is "now" from its severity alone (high is "now" in
  // registry kinds/security.json): an incident for ranking only when critical.
  if (x.kind === 'security') return String((x.L3 && x.L3.state && x.L3.state.severity) || '').toLowerCase() === 'critical';
  // "now" outside LUCID's incident areas (a session waiting on you, an urgent email, an approval) is pressing, not an
  // incident: the same rule as insightEngine.sourceSafety, so the brief and the interruption budget agree.
  if (x.area && !INCIDENT_AREAS.has(x.area)) return false;
  return true;
}

/** The herald's wider rule (interruption budget): an incident, or any security item. */
function isSafetyCritical(x) {
  if (!x || typeof x !== 'object') return false;
  if (isIncident(x)) return true;
  if (x.kind === 'security') return true;
  return /^security:/.test(str(x.subject)) || /^security:/.test(str(x.ref));
}

/** A verdict from a string, {verdict}, or insightStore.feedbackFor's {mine: {verdict}}. */
function verdictOf(fb) {
  let v = null;
  if (typeof fb === 'string') v = fb;
  else if (fb && typeof fb === 'object') v = fb.mine ? fb.mine.verdict : fb.verdict;
  return Object.prototype.hasOwnProperty.call(FEEDBACK_WEIGHT, v) ? v : null;
}

function goalName(g) {
  const t = str(g.outcome || g.title || g.name).replace(/[.\s]+$/, '').replace(/"/g, '');
  return t.length > 60 ? `${t.slice(0, 57).replace(/\s+\S*$/, '')}...` : t;
}

const isActive = (g) => g && (g.lifecycle === undefined || g.lifecycle === 'active');
const isConfirmed = (g) => !!(g && g.provenance && g.provenance.inference_status === 'confirmed');

/**
 * @param {object} insight an LI-2 insight
 * @param {{goals?: object[], feedback?: string|object}} [ctx]
 * @returns {{score: number, safety: boolean, reasons: string[]}}
 */
// A fixed sentence: chat quotes it word for word (VALUE_REASONS_RULE in ../agentTools.js), so keep it constant.
const GUESS_REASON = 'The link to your goal is a guess, so the goal adds nothing yet.';

function scoreInsight(insight, { goals = [], feedback } = {}) {
  const i = insight && typeof insight === 'object' ? insight : {};
  const reasons = [];
  const safety = isIncident(i);
  let score = 0;
  if (safety) reasons.push('It is a safety or incident item, so it stays at the top whatever the goals or feedback say.');

  // Goals: the best confirmed link wins.
  const byId = new Map((Array.isArray(goals) ? goals : []).filter((g) => g && isActive(g) && (g.kind === undefined || g.kind === 'goal' || g.kind === 'initiative')).map((g) => [g.id, g]));
  const linked = (Array.isArray(i.goal_ids) ? i.goal_ids : []).map((id) => byId.get(id)).filter(Boolean);
  const linkConfirmed = i.status === 'supported' && !!i.link && i.link.how === 'explicit';
  if (linked.length && !linkConfirmed) {
    reasons.push(GUESS_REASON);
  } else if (linked.length) {
    let best = null;
    for (const g of linked) {
      if (!isConfirmed(g)) continue;
      const band = PRIORITY_WEIGHT[g.priority] ? g.priority : 'normal';
      if (!best || PRIORITY_WEIGHT[band] > best.w) best = { g, band, w: PRIORITY_WEIGHT[band] };
    }
    if (best) {
      score += best.w;
      reasons.push(`It is linked to your goal "${goalName(best.g)}", which you marked ${best.band}.`);
    } else {
      reasons.push(`It is linked to "${goalName(linked[0])}", which is only proposed, so its priority does not count yet.`);
    }
  }

  const conf = i.interpretation && i.interpretation.confidence;
  if (CONFIDENCE_WEIGHT[conf]) {
    score += CONFIDENCE_WEIGHT[conf];
    reasons.push(`I am ${conf === 'high' ? 'fairly sure' : 'somewhat sure'} of it.`);
  }

  const v = verdictOf(feedback);
  if (v) {
    const w = FEEDBACK_WEIGHT[v];
    if (safety && w < 0) {
      reasons.push(`You said it was ${FEEDBACK_WORDS[v]}, but feedback never moves a safety item down.`);
    } else {
      score += w;
      reasons.push(w > 0 ? `You said it was ${FEEDBACK_WORDS[v]}.` : `You said it was ${FEEDBACK_WORDS[v]}, so it ranks lower.`);
    }
  }

  score = safety ? SAFETY_FLOOR + Math.max(0, score) : Math.min(NON_SAFETY_MAX, score);
  return { score, safety, reasons };
}

/** Sort comparator over {safety, score}: every safety item first, then higher score. Ties keep input order (stable sort). */
function compareValue(a, b) {
  const sa = a && a.safety ? 1 : 0;
  const sb = b && b.safety ? 1 : 0;
  if (sa !== sb) return sb - sa;
  return ((b && b.score) || 0) - ((a && a.score) || 0);
}

module.exports = { GUESS_REASON, scoreInsight, isIncident, isSafetyCritical, compareValue, verdictOf, SAFETY_FLOOR, PRIORITY_WEIGHT, FEEDBACK_WEIGHT };
