'use strict';

/**
 * LUCID-INTELLIGENCE LI-2 insight engine (shadow). Pure and deterministic: no model, no I/O.
 *
 * Input: the org's open LUCID subjects (what is going on) and its active World Model (what the
 * people in it are trying to do). Output: candidate insights that tie a problem to a goal.
 *
 * Linking, strongest first (the plan's "explicit links before model inference"):
 *   1. explicit: a goal or initiative lists the subject in `watches`, or a dependency entity
 *      links the subject to it. Evidence that resolves makes the insight `supported`.
 *   2. inferred: two or more significant shared words between the goal and the subject. Always
 *      a `candidate`, confidence low, classification inference: never presented as fact.
 * Co-occurrence in time is never used as a link.
 *
 * Every insight cites the journal row that put the subject in its current state
 * (`journal:<seq>`). An insight whose evidence does not resolve is dropped, not softened.
 * Insight text names the goal and the problem in words; it never carries raw ids.
 *
 * LI-4 safety: when the observed subject is itself an incident or critical per LUCID's own
 * deterministic classification (the kind registry via explain.buildItem, read-only static config,
 * no lessons, no model), the insight carries `safety: { level, from }` (contracts.js
 * SAFETY_LEVELS). It is recomputed from the subject on every run, so it follows the source.
 */

const crypto = require('crypto');
const { validateInsight, CONTRACT_VERSION } = require('./contracts.js');

const PROBLEM_STATUS = /^(down|failed|failing|error|errored|degraded|blocked|stuck|unhealthy|broken|timeout|refused|critical|crashed|offline)$/i;
const STOP = new Set(['about', 'after', 'again', 'also', 'and', 'any', 'are', 'because', 'been', 'before', 'being', 'both', 'but', 'can', 'could', 'does', 'done', 'each', 'end', 'even', 'every', 'for', 'from', 'get', 'gets', 'goal', 'has', 'have', 'into', 'its', 'just', 'make', 'month', 'more', 'most', 'must', 'need', 'needs', 'not', 'now', 'one', 'only', 'other', 'our', 'out', 'over', 'should', 'some', 'take', 'takes', 'than', 'that', 'the', 'their', 'them', 'then', 'there', 'they', 'this', 'time', 'today', 'very', 'want', 'was', 'week', 'were', 'what', 'when', 'which', 'while', 'will', 'with', 'within', 'would', 'year', 'your', 'first', 'working', 'running', 'service', 'nothing']);
const INFER_MIN_SHARED = 2;
const EXPIRE_MS = 7 * 24 * 3600 * 1000;

function words(text) {
  return new Set(String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)));
}

// LUCID's incident areas: urgency 'now' there is an outage or a firing alert (a security finding
// is an incident only when critical, see sourceSafety).
// 'now' elsewhere (an urgent email, a session waiting on you, a high-impact approval) is pressing
// but not an incident, so it is not a safety mark.
const INCIDENT_AREAS = new Set(['systems', 'security']);

/**
 * The source's mandatory urgency, from source data only, or null. `ref` is the observation's
 * source_ref. Never reads anything pre-set on the subject object beyond its journal state.
 */
function sourceSafety(s, ref, now) {
  const st = (s.state && typeof s.state === 'object') ? s.state : {};
  if (String(st.severity || '').toLowerCase() === 'critical') return { level: 'critical', from: ref };
  const { buildItem } = require('../explain.js');
  const item = buildItem({ subject: s.subject, ledger: s.ledger, kind: s.kind, summary: s.summary, status: s.status, state: st, feed: s.feed, salience: s.salience, status_since: s.status_since, last_heard: s.last_heard, expected_by: s.expected_by }, { now });
  // A security FINDING's "now" comes from its severity (registry kinds/security.json: high is "now"); it is
  // work to fix, not an incident, unless critical (above). A live alert in the area (wazuh) still is.
  if (item.kind === 'security') return null;
  if (item.urgency === 'now' && INCIDENT_AREAS.has(item.area)) return { level: 'incident', from: ref };
  return null;
}

function goalText(e) { return e.outcome || e.title || e.question || e.name || ''; }

/** Is this subject a problem worth tying to a goal? */
function isProblem(s) {
  if (!s || s.resolved_at) return false;
  if (PROBLEM_STATUS.test(String(s.status || ''))) return true;
  const st = s.state || {};
  if (PROBLEM_STATUS.test(String(st.status || ''))) return true;
  const needs = s.salience && s.salience.needs;
  return needs === 'owner' || needs === 'any-human';
}

function isStale(s, now) {
  return s && s.expected_by != null && s.expected_by < now;
}

/** Plain words for a subject, never an id. */
function subjectWords(s) {
  const sum = String(s.summary || '').trim();
  if (sum) return sum.replace(/[.\s]+$/, '');
  const st = s.state || {};
  return String(st.title || st.description || st.headline || 'something it depends on').replace(/[.\s]+$/, '');
}

function shortGoal(e) {
  const t = goalText(e).replace(/[.\s]+$/, '');
  return t.length > 90 ? `${t.slice(0, 87).replace(/\s+\S*$/, '')}...` : t;
}

function matchesWatch(watch, subject) {
  const w = String(watch || '').trim();
  if (!w) return false;
  return w.endsWith('*') ? subject.startsWith(w.slice(0, -1)) : subject === w;
}

function watchesOf(e) {
  const w = e.watches;
  if (Array.isArray(w)) return w.map(String);
  if (typeof w === 'string') return w.split(',').map((x) => x.trim()).filter(Boolean);
  return [];
}

/**
 * @param {object} p
 * @param {string} p.orgId
 * @param {object[]} p.subjects open subjects (journal.listOpenSubjects shape)
 * @param {object[]} p.entities active World Model entities (worldStore.listActiveForOrg)
 * @param {(ref: string) => boolean} p.resolveRef does `journal:<seq>` point at a real row in this org
 * @param {number} [p.now]
 * @returns {{insights: object[], rejected: {fingerprint: string, errors: string[]}[]}}
 */
function deriveInsights({ orgId, subjects, entities, resolveRef, now = Date.now() }) {
  const targets = entities.filter((e) => e.kind === 'goal' || e.kind === 'initiative');
  const byId = new Map(targets.map((e) => [e.id, e]));
  const deps = entities.filter((e) => e.kind === 'dependency');
  const out = new Map();
  const rejected = [];

  const links = [];
  for (const s of subjects) {
    if (!s || !s.subject) continue;
    const problem = isProblem(s);
    const stale = isStale(s, now);
    if (!problem && !stale) continue;
    const sWords = words(`${s.subject.replace(/[:_.-]/g, ' ')} ${s.summary || ''} ${(s.state && (s.state.title || s.state.description)) || ''}`);
    for (const g of targets) {
      if (watchesOf(g).some((w) => matchesWatch(w, s.subject))) { links.push({ s, g, how: 'explicit', relation: 'watches', problem, stale }); continue; }
      const dep = deps.find((d) => (d.from === s.subject && d.to === g.id) || (d.to === s.subject && d.from === g.id));
      if (dep) { links.push({ s, g, how: dep.provenance && dep.provenance.inference_status === 'confirmed' ? 'explicit' : 'inferred', relation: dep.relation || 'related', problem, stale }); continue; }
      const shared = [...words(`${goalText(g)} ${g.success_criteria || ''}`)].filter((w) => sWords.has(w));
      if (shared.length >= INFER_MIN_SHARED) links.push({ s, g, how: 'inferred', relation: 'related', problem, stale, shared });
    }
  }

  for (const l of links) {
    const { s, g } = l;
    const goalConfirmed = g.provenance && g.provenance.inference_status === 'confirmed';
    const type = l.stale && !l.problem ? 'unknown' : l.relation === 'blocks' ? 'blocked_outcome' : 'goal_risk';
    const fingerprint = `${type}|${g.id}|${s.subject}`;
    const ref = `journal:${s.last_seq}`;
    const scope = g.scope && g.scope.type === 'user' ? { type: 'user', user_id: g.scope.user_id } : { type: 'org' };
    const headline = type === 'unknown'
      ? `I can't currently see something "${shortGoal(g)}" depends on`
      : `"${shortGoal(g)}" may be at risk`;
    const what = subjectWords(s);
    // A silent source ('unknown') is not an incident by itself: only a live problem carries safety.
    const safety = l.problem ? sourceSafety(s, ref, now) : null;
    const band = type === 'unknown' ? 'normal' : goalConfirmed && ['critical', 'high'].includes(g.priority) ? g.priority : 'normal';
    const insight = {
      v: CONTRACT_VERSION,
      id: `in_${crypto.createHash('sha256').update(`${orgId}|${fingerprint}`).digest('hex').slice(0, 20)}`,
      org_id: orgId,
      scope,
      type,
      headline,
      goal_ids: [g.id],
      subject: s.subject,
      fingerprint,
      observations: [{ text: type === 'unknown' ? `${what} has stopped reporting` : what, source_ref: ref, observed_at: new Date(s.status_since || s.last_heard || now).toISOString() }],
      interpretation: {
        text: type === 'unknown'
          ? `LUCID has not heard from this for longer than expected, so it cannot say whether your goal is affected.`
          : l.relation === 'blocks' ? `You recorded that this blocks your goal.` : l.how === 'explicit' ? `You linked this to your goal, and it is in trouble.` : `This looks related to your goal (shared words: ${l.shared.slice(0, 3).join(', ')}), but nobody has linked them.`,
        // The observation is the verified part; that it threatens the goal is always an inference.
        classification: type === 'unknown' ? 'unknown' : 'inference',
        confidence: l.how === 'explicit' ? (type === 'unknown' ? 'low' : 'high') : 'low',
        limitations: l.how === 'explicit' ? [] : ['The link is a guess from shared words, not something you recorded.'],
      },
      link: { how: l.how, relation: l.relation },
      priority: { band, why: goalConfirmed ? `It affects your goal "${shortGoal(g)}"${band !== 'normal' ? `, which you marked ${band}` : ''}.` : `It may affect a goal an agent proposed and you have not confirmed.` },
      missing_evidence: type === 'unknown' ? ['A fresh report from the source'] : [],
      // Supported only when the link is explicit AND the evidence resolves; a guess stays a candidate.
      status: l.how === 'explicit' && resolveRef(ref) ? 'supported' : 'candidate',
      expires_at: new Date(now + EXPIRE_MS).toISOString(),
      ...(safety ? { safety } : {}),
    };
    const v = validateInsight(insight, { orgId, userId: scope.user_id }, { resolveRef });
    if (!v.ok) { rejected.push({ fingerprint, errors: v.errors }); continue; }
    if (!resolveRef(ref)) { rejected.push({ fingerprint, errors: [`evidence does not resolve: ${ref}`] }); continue; }
    // Dedupe: one insight per (type, goal, subject); the explicit link wins over a guess.
    const prev = out.get(fingerprint);
    if (!prev || (prev.link.how === 'inferred' && insight.link.how === 'explicit')) out.set(fingerprint, insight);
  }
  return { insights: [...out.values()], rejected };
}

module.exports = { deriveInsights, isProblem, words, sourceSafety, INFER_MIN_SHARED, INCIDENT_AREAS };
