'use strict';
/**
 * chatgen-ladon-prep ev_mwo9cta3_53c676 (2026-11-20): a specialist tool's answer_rule (ladon_prep: "say that 2 of 2
 * attendees were not matched to a contact, use those words") was seen only by the specialist; the delegating turn
 * rewrote its report as "neither was matched". The rule rides the tool outcome and delegate_to_agent lifts it.
 */
const RULE_MAX = 600;
const LIFT_MAX = 4;
// VULCAN 2026-11-20: the parent reads answer_rule as an instruction, so only first-party native tools whose rule is a
// server template over the org's own stores may set one. A plugin, connector or MCP result (outside data) never does.
// Condition (VULCAN): a tool added here must interpolate only numbers or server constants into its answer_rule; a
// free-text store field going into answer_rule reopens this.
// journey-ladon-closure 2026-11-21: ladon_delegations sets hand-off status words (constants only); delegate_to_agent carries
// a rule only the server writes (a Ladon hand-off's constant, or delegateAnswerRuleField's lift of allowlisted rules).
// action_add (journey-ladon-morning 2026-11-21): a constant 'added ... to-do' rule, no user text.
// quoxbrain_search (VULCAN 2026-12-07): a constant server rule, no store text: the keyword-degraded partial-results rule.
const ANSWER_RULE_TOOLS = new Set(['ladon_prep', 'ladon_review', 'ladon_delegations', 'delegate_to_agent', 'action_add', 'lucid_brief', 'quoxbrain_search']);
const mayCarryRule = (toolName, toolDef) => ANSWER_RULE_TOOLS.has(String(toolName || '')) && !(toolDef && toolDef._provider);

function asObject(result) {
  if (result && typeof result === 'object') return result;
  if (typeof result === 'string' && result.trim().startsWith('{')) { try { return JSON.parse(result); } catch { return null; } }
  return null;
}

/** The answer_rule an allowlisted first-party tool's result set, for its outcome record; {} otherwise. Never throws. */
function outcomeAnswerRuleField(result, toolName, toolDef = null) {
  if (!mayCarryRule(toolName, toolDef)) return {};
  const r = asObject(result);
  const rule = r && typeof r.answer_rule === 'string' ? r.answer_rule.trim() : '';
  return rule ? { answer_rule: rule.slice(0, RULE_MAX) } : {};
}

/** The specialist's tool rules, once each, as one answer_rule for the delegating turn; {} when there are none. */
function delegateAnswerRuleField(r) {
  const outcomes = r && Array.isArray(r.tool_outcomes) ? r.tool_outcomes : [];
  const rules = [...new Set(outcomes.filter((o) => o && mayCarryRule(o.tool)).map((o) => (typeof o.answer_rule === 'string' ? o.answer_rule.trim() : '')).filter(Boolean))].slice(0, LIFT_MAX);
  if (!rules.length) return {};
  return { answer_rule: `The specialist's tools set these wording rules for the answer; keep them when you relay its report: ${rules.join(' ')}` };
}

module.exports = { outcomeAnswerRuleField, delegateAnswerRuleField, RULE_MAX, ANSWER_RULE_TOOLS };
