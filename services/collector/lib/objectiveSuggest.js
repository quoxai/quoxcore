'use strict';

/**
 * QUOXON objective offer (owner, live 2026-10-25 19:47). Attached to SEER (advisory: no image, X or site tools) the owner
 * asked "write a blog article on conversation-driven AI, make an image, publish it, then draft a tweet for me to
 * approve". SEER answered "I couldn't ..." and the work stopped. When the ask needs tools the attached agent lacks AND is
 * more than one step, the turn carries objective_suggested; the TUI OFFERS (y/N, never auto-runs) to turn the ask into an
 * objective that runs until done, with the plan and each step behind approvals. Same discipline as handoffSuggest.js: the
 * signal comes from the turn's tool selection and the shape of the ask, never from the answer text.
 */

// Distinct step verbs. Stems match inflections (writes, writing, written is rare in asks, so imperative + -ing/-s/-e forms).
const STEP_VERBS = [
  // make / change / do (any domain: content, fleet, code, mail, plans); read-only verbs (list, show, find) are deliberately absent
  'write', 'draft', 'make', 'create', 'generate', 'produce', 'design', 'publish', 'send', 'email', 'schedule', 'deploy', 'research',
  'summarise', 'summarize', 'compile', 'build', 'rebuild', 'translate', 'upload', 'fix', 'patch', 'update', 'change', 'modify',
  'edit', 'configure', 'restart', 'reboot', 'stop', 'restore', 'delete', 'remove', 'add', 'file', 'raise', 'check', 'verify', 'confirm',
  'apply', 'rotate', 'migrate', 'install', 'upgrade', 'enable', 'disable', 'notify', 'book', 'invite', 'assign', 'merge', 'commit',
  'push', 'scale', 'run', 'investigate', 'diagnose', 'resolve', 'close', 'reply', 'forward', 'archive', 'tag',
];
const VERB_RES = [
  ...STEP_VERBS.map((v) => ({ v, re: new RegExp(`\\b${v.replace(/e$/, '')}(?:e|es|ed|ing|s)?\\b`, 'i') })),
  // "post" is mostly a noun ("write a post"): count it only as a verb ("post it", "post to X").
  { v: 'post', re: /\bpost(?:ing|ed)?\s+(?:it|this|that|them|these|those|to|on|the\s+(?:article|image|result)s?)\b/i },
];

/** True when the ask names two or more distinct steps ("write X, make Y, publish it, then draft Z"). */
function isMultiStep(message) {
  const text = String(message || '');
  if (!text.trim()) return false;
  const hit = new Set();
  for (const { v, re } of VERB_RES) if (re.test(text)) hit.add(v);
  return hit.size >= 2;
}

/** -> null | { from, from_name, goal, reason, tools } */
function suggestObjective({ agent = '', message = '', orgId = 'guard', refused = [], hosts = null } = {}) {
  // QLOOP (2026-10-25): "keep going until X / run it as a loop" is an objective ask in itself, with or without a tool gap.
  // The offer carries a ready, engine-valid loop spec so a yes can never create a loop the engine refuses (or a plan instead).
  // Fixed-cadence asks are a schedule and never get a loop offer.
  const loopPlan = require('./loopPlan.js');
  const intent = loopPlan.detectLoopIntent(message);
  if (intent && intent.mode === 'loop') {
    const spec = loopPlan.buildLoopSpec(message);
    const a = String(agent || 'quox').toLowerCase();
    return { from: a, from_name: a.toUpperCase(), goal: spec.goal_condition, reason: intent.why, tools: [], mode: 'loop', loop: { goal_condition: spec.goal_condition, capability_scope: spec.capability_scope, scope_reason: spec.scope_reason, until: spec.until, every_seconds: spec.every_seconds, max_duration_seconds: spec.max_duration_seconds, summary: spec.summary, max_iterations: spec.max_iterations, ...(spec.done_check ? { done_check: spec.done_check } : {}), ...(spec.duration_note ? { duration_note: spec.duration_note } : {}), ...(intent.plain ? { plain: true } : {}) } };
  }
  if (!isMultiStep(message)) return null;
  const gap = require('./handoffSuggest.js').suggestHandoff({ agent, message, orgId, refused, hosts, anyReach: true });
  if (!gap) return null;
  // The handoff reason is read-flavoured ("can't read Docker"); an objective ask is about doing, so say it neutrally.
  const reason = `${gap.from_name} doesn't have the tools this needs (${gap.tools.slice(0, 3).join(', ')}).`;
  return { from: gap.from, from_name: gap.from_name, goal: String(message).trim().slice(0, 2000), reason, tools: gap.tools };
}

// The refusal note a predicted-gap turn sees (replaces the handoff wording when the objective card is coming instead).
const OBJECTIVE_NOTE = "The user will be offered a one-key option to turn this ask into an objective that runs until done, after your answer: the plan names an agent that holds each tool, every outward step waits for their approval, and any fallback they named (such as saving the draft) is honoured. Do the part you can with your own tools now (for example the data reads), say what you found, then say in one plain sentence that the rest becomes an objective they can start with y. Never say you are \"advisory only\" or that you cannot help; don't ask them to detach, switch, or pick an agent, and don't suggest a command.";
function objectivePromptNote(suggestion) {
  if (!suggestion || !Array.isArray(suggestion.tools) || !suggestion.tools.length) return '';
  return `\n\n## Outside your role this turn\nThis ask needs ${suggestion.tools.join(', ')}, which your role does not hold. Do not call them: they will be refused. ${OBJECTIVE_NOTE}`;
}

module.exports = { suggestObjective, isMultiStep, objectivePromptNote, OBJECTIVE_NOTE };
