'use strict';

/**
 * LUCID-INTELLIGENCE v1 contracts (LI-0). Pure validators, no storage, no I/O, no model.
 *
 * These pin the SHAPE of the three things the intelligence layer will produce so later
 * phases (LI-1 World Model store, LI-2 insight worker, LI-3 brief) build to one contract:
 *   - World Model entities (goal, initiative, decision, ...) with provenance and
 *     proposed-vs-confirmed status;
 *   - Insight: an inference tied to evidence, which stays a CANDIDATE until every
 *     source_ref resolves to a real observation;
 *   - Brief: the short, ranked, owner-facing answer (what matters, why, what next,
 *     what I cannot see).
 *
 * Nothing here is wired into situation.js, the Herald or any consumer. Core awareness is
 * unchanged. Design of record: docs/LUCID_INTELLIGENCE_MASTER_PLAN_2026-10-29.md (PR 1421).
 *
 * Every validator returns { ok, errors: string[] }. It never throws on bad input and never
 * trusts a client-supplied org_id: callers pass the AUTHENTICATED org as ctx.orgId and the
 * object must match it.
 */

const CONTRACT_VERSION = 1;

const ENTITY_KINDS = ['actor', 'goal', 'initiative', 'dependency', 'decision', 'observation_ref', 'insight', 'feedback', 'outcome'];
// Who said it: an explicit human statement outranks anything a model proposed.
const INFERENCE_STATUS = ['confirmed', 'proposed', 'inferred', 'disputed'];
const LIFECYCLE = ['active', 'archived'];
const SCOPE_TYPES = ['user', 'org'];
const INSIGHT_TYPES = ['goal_risk', 'blocked_outcome', 'contradiction', 'missed_dependency', 'stale_assumption', 'opportunity', 'unknown'];
const INSIGHT_STATUS = ['candidate', 'supported', 'retracted', 'expired'];
const CLAIM_CLASSES = ['verified_observation', 'inference', 'recommendation', 'unknown', 'contradiction'];
const CONFIDENCE = ['low', 'medium', 'high'];
const PRIORITY_BANDS = ['critical', 'high', 'normal', 'low'];
const BRIEF_SURFACES = ['cli', 'chat', 'dashboard', 'voice'];
// LI-4: the SOURCE's mandatory urgency, carried on an insight as `safety: { level, from }`.
//   incident  the observed subject is at LUCID's top urgency ('now') in the systems or security
//             area (a site or monitor down, a firing Wazuh alert, a high/critical finding);
//   critical  the observed source itself reports severity 'critical'.
// `from` is the source_ref of the insight's own observation that carries it. Only the
// deterministic insight engine sets it, from source data; a model never sets or clears it, and
// feedback never touches it. Absent means "no mandatory urgency", never "safe".
const SAFETY_LEVELS = ['incident', 'critical'];

const isStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isIso = (v) => isStr(v) && !Number.isNaN(Date.parse(v));
const oneOf = (v, list) => list.includes(v);

function scopeErrors(obj, ctx, errors) {
  if (!ctx || !isStr(ctx.orgId)) { errors.push('ctx.orgId (authenticated org) is required'); return; }
  if (obj.org_id !== ctx.orgId) errors.push('org_id must equal the authenticated org');
  const sc = obj.scope;
  if (!sc || !oneOf(sc.type, SCOPE_TYPES)) { errors.push(`scope.type must be one of ${SCOPE_TYPES.join('|')}`); return; }
  if (sc.type === 'user') {
    if (!isStr(sc.user_id)) errors.push('scope.user_id is required for a user scope');
    // A user-scoped object belongs to that user only: never let a caller write someone else's.
    else if (isStr(ctx.userId) && sc.user_id !== ctx.userId) errors.push('scope.user_id must equal the authenticated user');
  }
}

function provenanceErrors(p, errors) {
  if (!p || typeof p !== 'object') { errors.push('provenance is required'); return; }
  if (!isStr(p.source_type)) errors.push('provenance.source_type is required');
  if (!isStr(p.source_ref)) errors.push('provenance.source_ref is required');
  if (!isIso(p.observed_at)) errors.push('provenance.observed_at must be an ISO timestamp');
  if (!oneOf(p.inference_status, INFERENCE_STATUS)) errors.push(`provenance.inference_status must be one of ${INFERENCE_STATUS.join('|')}`);
  // "confirmed" is a human act. A model cannot confirm its own guess.
  if (p.inference_status === 'confirmed' && p.confirmed_by_kind && p.confirmed_by_kind !== 'human') {
    errors.push('only a human can confirm (confirmed_by_kind must be human)');
  }
}

/** A World Model entity (goal, initiative, decision, ...). */
function validateEntity(obj, ctx) {
  const errors = [];
  if (!obj || typeof obj !== 'object') return { ok: false, errors: ['entity must be an object'] };
  if (obj.v !== CONTRACT_VERSION) errors.push(`v must be ${CONTRACT_VERSION}`);
  if (!isStr(obj.id)) errors.push('id is required');
  if (!oneOf(obj.kind, ENTITY_KINDS)) errors.push(`kind must be one of ${ENTITY_KINDS.join('|')}`);
  scopeErrors(obj, ctx, errors);
  provenanceErrors(obj.provenance, errors);
  if (obj.lifecycle !== undefined && !oneOf(obj.lifecycle, LIFECYCLE)) errors.push(`lifecycle must be one of ${LIFECYCLE.join('|')}`);
  if (obj.kind === 'goal') {
    if (!isStr(obj.outcome)) errors.push('goal.outcome (the desired outcome, in the owner\'s words) is required');
    if (obj.priority !== undefined && !oneOf(obj.priority, PRIORITY_BANDS)) errors.push(`goal.priority must be one of ${PRIORITY_BANDS.join('|')}`);
    // A goal's priority is the owner's call: an inferred goal may not carry a priority above normal.
    if (obj.provenance && obj.provenance.inference_status !== 'confirmed' && (obj.priority === 'critical' || obj.priority === 'high')) {
      errors.push('an unconfirmed goal cannot carry a high or critical priority');
    }
  }
  if (obj.kind === 'decision') {
    if (!isStr(obj.question)) errors.push('decision.question is required');
    if (!['open', 'decided', 'withdrawn'].includes(obj.status)) errors.push('decision.status must be open|decided|withdrawn');
    if (obj.status === 'decided' && !isStr(obj.decided_by)) errors.push('a decided decision must record decided_by');
  }
  if (obj.kind === 'dependency') {
    if (!isStr(obj.from) || !isStr(obj.to)) errors.push('dependency.from and dependency.to are required');
    if (!['blocks', 'requires', 'related'].includes(obj.relation)) errors.push('dependency.relation must be blocks|requires|related');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * An Insight. resolveRef(ref) -> boolean says whether a source_ref points at a real,
 * accessible observation. An insight whose evidence does not resolve can never be
 * 'supported', and an insight with no evidence at all is rejected outright.
 */
function validateInsight(obj, ctx, { resolveRef } = {}) {
  const errors = [];
  if (!obj || typeof obj !== 'object') return { ok: false, errors: ['insight must be an object'] };
  if (obj.v !== CONTRACT_VERSION) errors.push(`v must be ${CONTRACT_VERSION}`);
  if (!isStr(obj.id)) errors.push('id is required');
  scopeErrors(obj, ctx, errors);
  if (!oneOf(obj.type, INSIGHT_TYPES)) errors.push(`type must be one of ${INSIGHT_TYPES.join('|')}`);
  if (!isStr(obj.headline)) errors.push('headline is required');
  if (!oneOf(obj.status, INSIGHT_STATUS)) errors.push(`status must be one of ${INSIGHT_STATUS.join('|')}`);
  const obs = Array.isArray(obj.observations) ? obj.observations : [];
  if (!obs.length) errors.push('an insight needs at least one observation with a source_ref (no evidence, no insight)');
  obs.forEach((o, i) => {
    if (!isStr(o && o.text)) errors.push(`observations[${i}].text is required`);
    if (!isStr(o && o.source_ref)) errors.push(`observations[${i}].source_ref is required`);
    if (!isIso(o && o.observed_at)) errors.push(`observations[${i}].observed_at must be an ISO timestamp`);
  });
  const it = obj.interpretation;
  if (!it || !isStr(it.text)) errors.push('interpretation.text is required');
  else {
    if (!oneOf(it.classification, CLAIM_CLASSES)) errors.push(`interpretation.classification must be one of ${CLAIM_CLASSES.join('|')}`);
    if (!oneOf(it.confidence, CONFIDENCE)) errors.push(`interpretation.confidence must be one of ${CONFIDENCE.join('|')} (words, not invented decimals)`);
    // An interpretation is never itself a verified observation: only observations are.
    if (it.classification === 'verified_observation') errors.push('interpretation cannot be classified verified_observation');
  }
  if (obj.priority && !oneOf(obj.priority.band, PRIORITY_BANDS)) errors.push(`priority.band must be one of ${PRIORITY_BANDS.join('|')}`);
  if (obj.safety !== undefined) {
    const sf = obj.safety;
    if (!sf || typeof sf !== 'object' || Array.isArray(sf)) errors.push('safety must be an object { level, from } when present');
    else {
      if (!oneOf(sf.level, SAFETY_LEVELS)) errors.push(`safety.level must be one of ${SAFETY_LEVELS.join('|')}`);
      // Safety is a fact about an observed source, so it must cite one of this insight's own observations.
      if (!isStr(sf.from) || !obs.some((o) => o && o.source_ref === sf.from)) errors.push('safety.from must be the source_ref of one of the insight\'s observations');
    }
  }
  if (obj.priority && !isStr(obj.priority.why)) errors.push('priority.why (a plain reason it ranks here) is required');
  if (obj.status === 'supported') {
    if (typeof resolveRef !== 'function') errors.push('a supported insight needs a resolver to check its evidence');
    else {
      const bad = obs.filter((o) => o && isStr(o.source_ref) && !resolveRef(o.source_ref)).map((o) => o.source_ref);
      if (bad.length) errors.push(`supported insight has evidence that does not resolve: ${bad.join(', ')}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * A Brief: the owner-facing answer. Structure only; whether it SOUNDS right is
 * briefQuality.js's job. cannot_see is mandatory so a brief can never imply "all clear"
 * about sources it cannot see.
 */
function validateBrief(obj, ctx) {
  const errors = [];
  if (!obj || typeof obj !== 'object') return { ok: false, errors: ['brief must be an object'] };
  if (obj.v !== CONTRACT_VERSION) errors.push(`v must be ${CONTRACT_VERSION}`);
  scopeErrors(obj, ctx, errors);
  if (!oneOf(obj.surface, BRIEF_SURFACES)) errors.push(`surface must be one of ${BRIEF_SURFACES.join('|')}`);
  if (!isIso(obj.as_of)) errors.push('as_of must be an ISO timestamp');
  if (!isStr(obj.headline)) errors.push('headline is required (one conclusion, or "nothing needs you")');
  const items = Array.isArray(obj.items) ? obj.items : null;
  if (!items) errors.push('items must be an array (empty when nothing matters)');
  else {
    // One conclusion plus up to two supporting points: a brief is not a list of everything.
    if (items.length > 3) errors.push('a brief carries at most 3 items; the rest live behind drill-down');
    items.forEach((x, i) => {
      if (!isStr(x && x.say)) errors.push(`items[${i}].say is required`);
      if (!isStr(x && x.why)) errors.push(`items[${i}].why is required`);
      if (!isStr(x && x.ref)) errors.push(`items[${i}].ref (for drill-down, never spoken) is required`);
    });
  }
  const cs = obj.cannot_see;
  if (!cs || typeof cs !== 'object' || !Array.isArray(cs.sources)) errors.push('cannot_see.sources must be an array (empty only when every expected source is live)');
  if (typeof obj.more_available !== 'number' || obj.more_available < 0) errors.push('more_available must be a non-negative count of what was left out');
  return { ok: errors.length === 0, errors };
}

module.exports = {
  CONTRACT_VERSION, ENTITY_KINDS, INFERENCE_STATUS, INSIGHT_TYPES, INSIGHT_STATUS, CLAIM_CLASSES,
  CONFIDENCE, PRIORITY_BANDS, BRIEF_SURFACES, SAFETY_LEVELS,
  validateEntity, validateInsight, validateBrief,
};
