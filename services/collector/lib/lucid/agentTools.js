'use strict';

/**
 * LUCID agent tools: the read-only surface the `lucid` agent reasons over.
 * In-process (same journal, same situationFor/itemFor the HTTP routes use).
 * The org comes from the tool ctx only, never from args. Nothing here changes
 * state: situationFor is called with advance:false so a read never moves a cursor.
 * lucid_insight_feedback_request (LI-4) only files an approval card; the person's approval records it.
 * lucid_settings (LI-4) reads the Herald's Pro switches; a change only files an approval card, the approval applies it.
 */

const { situationFor } = require('./routes.js');
const { itemFor } = require('./situation.js');

const NEEDS_LIMIT = 8;
const URGENCY_ORDER = { now: 0, today: 1, 'this week': 2, whenever: 3, fyi: 4 };
// The office brief's answer_rule when it cannot see a source. A constant (it rides delegate_to_agent to the parent).
const OFFICE_BLIND_RULE = "Start the answer with what the brief could not check: name each source exactly as the brief's first line does (for example: I couldn't check your approvals), before anything else. Never fold them into a count like 'four sources'. Never say nothing needs you: do not use the phrases 'nothing needs you', 'all clear', 'everything is fine' or 'you're all caught up' at all, not even to deny them; say what you could not check instead.";

// The ranked brief's answer_rule (proof lucid/lucid-goal-ranking-explained ev_mxev54j5_391747, 2026-12-08): chat reworded
// an item's value reasons ("LUCID guessed that"), so the guess was said only by luck. A constant, like OFFICE_BLIND_RULE.
const VALUE_REASONS_RULE = `When you give an item's score or say why it scores what it does, quote its value reasons word for word (for example: ${require('./intelligence/valueScorer.js').GUESS_REASON}). Never reword a reason.`;

// Proof lucid/lucid-goal-ranking-explained ev_mxlyks2q_922761 (2026-12-13): a ranking question was answered from the
// office brief, which is never ranked. With goal ranking on, the office read says where the ranking is. A constant.
const OFFICE_RANKING_NOTE = 'This office brief is not ranked by goals and carries no scores. For goal ranking, a score or why an item ranks where it does, call lucid_brief again without a profile.';

function requireOrg(ctx) {
  if (!ctx || !ctx.orgId) throw new Error('org_context_required: LUCID tools need an authenticated org context.');
  return ctx.orgId;
}

function strip(item) {
  if (!item || typeof item !== 'object') return item;
  const { _x, ...rest } = item;
  return rest;
}

function trimNeed(x) {
  return {
    ref: x.subject || x.ref,
    L0: x.L0,
    urgency: x.urgency,
    area: x.area,
    L1: x.L1,
    L2: x.L2 ? { measures: (x.L2.measures || []).map((m) => ({ id: m.id, label: m.label, say: m.say, risk: m.risk })) } : { measures: [] },
    stale: !!(x.L3 && x.L3.confidence && x.L3.confidence.stale),
  };
}

const BOX_PREFIXES = ['sentry:', 'unit:', 'host:', 'container:', 'site:', 'service:'];
const BOX_FEEDS = ['vital', 'units', 'sentry', 'containers', 'sites'];
const BOX_CARD_LIMIT = 40;

function boxCard(it) {
  return {
    ref: it.ref || it.subject,
    L0: it.L0,
    who: it.L1 && it.L1.who,
    what: it.L1 && it.L1.what,
    why: it.L1 && it.L1.why,
    how: (it._x && it._x.how) || '',
    urgency: it.urgency,
    since: it.L1 && it.L1.when ? it.L1.when.since : null,
  };
}

// LUCID-INTELLIGENCE LI-1: the World Model, as the agent sees it. Every agent call is an
// AGENT actor: it can read what the person it serves can see, and it can PROPOSE, never
// confirm. The person confirms with `quox lucid goals confirm <id>`.
function worldCtx(ctx) {
  const orgId = requireOrg(ctx);
  return { orgId, userId: ctx.userId ? String(ctx.userId) : null, actorKind: 'agent', actorId: ctx.agentId ? String(ctx.agentId) : 'lucid' };
}

function goalCard(e) {
  return {
    id: e.id,
    kind: e.kind,
    what: e.outcome || e.title || e.question || e.name || (e.kind === 'dependency' ? `${e.from} ${e.relation} ${e.to}` : ''),
    priority: e.priority || null,
    deadline: e.deadline || null,
    done_when: e.success_criteria || null,
    standing: e.provenance && e.provenance.inference_status === 'confirmed' ? 'confirmed by the person' : 'proposed, not confirmed',
    shared: !!(e.scope && e.scope.type === 'org'),
  };
}

const PROPOSE_TEXT_FIELD = { goal: 'outcome', initiative: 'title', decision: 'question' };

// LUCID-INTELLIGENCE LI-4 (chat feedback path, 2026-11-17): insight feedback is a person's (insightStore.recordFeedback
// refuses agents), so chat files ONE held approval card instead, through the shared gate (AGENT_ALWAYS_PROPOSE_TOOLS in
// approvalGate.js), the same shape as commitments_request_transition. The approved resume records the feedback as the
// APPROVER (server-set ctx._claimedApproval.approver); denied or expired, nothing is recorded.
const FEEDBACK_TOOL = 'lucid_insight_feedback_request';
const FEEDBACK_VERDICTS = ['useful', 'not_useful', 'wrong'];
const VERDICT_WORDS = { useful: 'useful', not_useful: 'not useful', wrong: 'wrong' };

// Test seam for the gate; production uses approvalGate.withApprovalGate (lazy: approvalGate requires much of the
// collector, and this module is loaded by agentTools.js).
let _gateOverride = null;
function _setGateForTest(fn) { _gateOverride = typeof fn === 'function' ? fn : null; }
function gate() { return _gateOverride || require('../approvalGate.js').withApprovalGate; }

function mdEscape(v) {
  return String(v == null ? '' : v)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\\`*_{}[\]()#+\-.!|>~<]/g, (c) => `\\${c}`)
    .slice(0, 300);
}

/** Canonical gate input: only {id, verdict, note?} plus the gate's control fields. */
function canonicalFeedbackInput(input) {
  const out = { id: String((input && input.id) || '').slice(0, 80), verdict: String((input && input.verdict) || '') };
  const note = input && typeof input.note === 'string' ? input.note.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
  if (note) out.note = note;
  if (input && input._approvalId) out._approvalId = input._approvalId;
  if (input && input._resumeToken) out._resumeToken = input._resumeToken;
  return out;
}

/**
 * Card for lucid_insight_feedback_request (used by approvalGate.buildAgentGateProposal). Names the insight by its
 * HEADLINE, with the verdict and the note. The request is vetted here, inside the shared gate and before anything is
 * filed: the insight must be one the asking person can see, and the verdict one of the three. Otherwise it throws
 * approval_undescribed, the gate's convention for a card that cannot say what will happen, and nothing is filed.
 */
function describeFeedbackProposal(input, ctx = {}) {
  const agentLabel = String((ctx && ctx.agentId) || 'agent').toUpperCase();
  const refuse = (why) => { throw new Error(`approval_undescribed: ${why} (refused before anything was filed)`); };
  const id = String((input && input.id) || '');
  const verdict = String((input && input.verdict) || '');
  if (!FEEDBACK_VERDICTS.includes(verdict)) refuse('the verdict must be useful, not_useful or wrong');
  if (!id) refuse('no LUCID insight named');
  let insight = null;
  try {
    insight = require('./intelligence/insightStore.js').getInsight(worldCtx(ctx), id);
  } catch (e) {
    if (e && e.code === 'not_found') refuse(`no LUCID insight ${id} that this person can see`);
    refuse(`the LUCID insight store is unavailable (${(e && (e.code || e.message)) || 'error'})`);
  }
  const headline = mdEscape(insight.headline || '(an insight with no headline)');
  const note = input && typeof input.note === 'string' && input.note.trim() ? input.note : '';
  const bodyMd = `**${agentLabel}** asks you to give LUCID feedback on one of its insights:\n\n`
    + `- Insight: **${headline}**\n- Your verdict: **${VERDICT_WORDS[verdict]}**\n`
    + (note ? `- Your note: ${mdEscape(note)}\n` : '')
    + '\nApproving records exactly this feedback as YOURS (it is kept beside the insight and never changes it). '
    + 'Deny it if this is not what you meant. Nothing is recorded unless you approve.';
  return {
    targetId: id.slice(0, 200),
    reason: '',
    title: `${agentLabel} proposes: mark a LUCID insight ${VERDICT_WORDS[verdict]}`,
    bodyMd,
    what: {
      action: 'lucid insight feedback',
      target: `LUCID insight: ${String(insight.headline || id).slice(0, 160)}`,
      summary: `record "${VERDICT_WORDS[verdict]}" on the insight "${String(insight.headline || id).slice(0, 120)}" as the approver`,
    },
  };
}


// LUCID-INTELLIGENCE LI-4 (2026-11-20, free-org ask "Can you switch on goal ranking for my LUCID briefs?" answered
// "no such switch, ranking is automatic", both false): lucid_settings reads the Herald's Pro switches with the plan
// words (heraldSettings.view, the same as GET /api/v1/lucid/herald) and changes them through ONE held approval card
// (AGENT_ALWAYS_PROPOSE_TOOLS, the shape of lucid_insight_feedback_request), never directly. Before any card: the
// asker must be an org admin or owner (the route's rule), and turning a Pro switch on in an org without the plan is
// refused in plain words with the route's own refusal body. The approved resume applies it through
// heraldSettings.apply (plan re-checked) only when the approver is an org admin or owner.
const SETTINGS_TOOL = 'lucid_settings';
const SETTINGS_KEYS = ['value_scorer', 'focus_budget', 'focus_daily_budget'];
const ADMIN_ROLES = ['admin', 'owner'];
const isAdminRole = (role) => ADMIN_ROLES.includes(String(role || '').trim().toLowerCase());
const SWITCH_WORDS = {
  value_scorer: (v) => `Goal ranking: ${v ? 'on' : 'off'}`,
  focus_budget: (v) => `Interruption budget: ${v ? 'on' : 'off'}`,
  focus_daily_budget: (v) => `Daily interruption budget: ${v} a day`,
};

/** The cleaned partial update (only the three Pro switches), or throws bad_request naming what is wrong. */
function cleanSettingsUpdate(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) || !Object.keys(settings).length) {
    const e = new Error(`settings must name at least one of ${SETTINGS_KEYS.join(', ')}`); e.code = 'bad_request'; throw e;
  }
  const other = Object.keys(settings).filter((k) => !SETTINGS_KEYS.includes(k));
  if (other.length) {
    const e = new Error(`lucid_settings changes only ${SETTINGS_KEYS.join(', ')} (not ${other.join(', ')}); other Herald settings are changed with quox lucid herald set`);
    e.code = 'bad_request'; throw e;
  }
  return require('./herald.js').validateSettings(settings);
}

function settingsWords(clean) {
  return SETTINGS_KEYS.filter((k) => k in clean).map((k) => SWITCH_WORDS[k](clean[k]));
}

function refusalResult(r) {
  return { success: false, refused: true, status: r.status, ...r.body, say: r.body.message };
}

/** A refusal the describer throws so the gate files nothing; lucid_settings maps it back to a plain result. */
function settingsRefusal(code, message, extra = {}) {
  const e = new Error(`${code}: ${message}`);
  e.settingsRefusal = { code, message, ...extra };
  return e;
}

/**
 * Card for lucid_settings (approvalGate.buildAgentGateProposal): each switch in plain words with its new value.
 * The tool calls the gate first (alwaysProposeExecuteGated), so the checks that must refuse WITHOUT filing a card
 * run here, before the gate files anything: bad input, a requester who is not an org admin or owner, a Pro switch
 * the plan does not include (the verdict the tool refreshed just before the gate), and a change that is already so.
 */
function describeSettingsProposal(input, ctx = {}) {
  const agentLabel = String((ctx && ctx.agentId) || 'agent').toUpperCase();
  let clean;
  try { clean = cleanSettingsUpdate(input && input.settings); } catch (e) {
    throw settingsRefusal('invalid_settings', e.message);
  }
  if (!isAdminRole(ctx.orgRole)) {
    throw settingsRefusal('admin_required', 'Only an org admin or owner can change LUCID settings, so nothing was changed or filed.');
  }
  const orgId = requireOrg(ctx);
  const planGate = require('./planGate.js');
  const proKeys = planGate.proKeysRequested(clean);
  if (proKeys.length) {
    const verdict = planGate.cachedVerdict(orgId);
    if (!verdict.entitled) throw settingsRefusal('not_on_plan', 'not on the plan', { refusal: planGate.refusalFor(proKeys, verdict) });
  }
  const current = require('./herald.js').getSettings(orgId);
  if (Object.keys(clean).every((k) => current[k] === clean[k])) {
    throw settingsRefusal('unchanged', `Already so: ${settingsWords(clean).join(', ')}. Nothing was changed or filed.`, { settings: current });
  }
  const words = settingsWords(clean);
  const bodyMd = `**${agentLabel}** asks to change this org's LUCID Herald settings:\n\n`
    + words.map((w) => `- ${mdEscape(w)}`).join('\n')
    + '\n\nGoal ranking and the interruption budget are Pro (QuoxMind Pro or Complete); the plan is checked again when you approve. '
    + 'Approving applies exactly these settings and nothing else, and only an org admin or owner can approve it. Deny it if you did not ask for this.';
  return {
    targetId: `lucid-herald:${Object.keys(clean).sort().join(',')}`.slice(0, 200),
    reason: '',
    title: `${agentLabel} proposes: change LUCID settings (${words.join(', ')})`.slice(0, 200),
    bodyMd,
    what: { action: 'lucid settings', target: 'LUCID Herald settings for this org', summary: words.map((w) => w.replace(': ', ' ')).join(', ').toLowerCase() },
  };
}

const LUCID_TOOLS = {
  lucid_brief: {
    name: 'lucid_brief',
    description: "START HERE for 'what's going on', 'what needs me', 'anything I should know'. LUCID's short brief for the person: one conclusion and at most three items, goals they set first, then what is waiting on them, then what went wrong today, then what LUCID cannot see. Already in plain words with no ids. Relay it as it is; do not add counts, ids or the backlog. Repeat every source it says it cannot see, in full, and never fill one of those in from another tool in the same reply (if the brief could not check approvals, say approvals could not be checked, not 'no approvals waiting'). Use lucid_situation only when they ask for detail. Never give a count of what needs the person from the brief (it holds at most three items): that count is lucid_situation's needs_you_total. When ranking is 'value' (the Pro goal-ranking switch is on), each item carries value: score, safety (a safety item always leads and has no score) and reasons; give a score or its reasons only when the person asks how the brief is ranked. For goal ranking, a score or why an item ranks where it does, call it WITHOUT a profile: the office brief is never ranked and carries no scores. Read-only, never moves a cursor. surface 'voice' for the phone. profile 'office' for the person's own office brief (what Ladon briefs on): use profile 'office' whenever the person asks about their own day ('anything need me today?', 'what does today look like?', 'what's on my plate?'), because only that brief says which of their own sources (approvals, promises, tasks, goals, mail, calendar) it could not read.",
    input_schema: {
      type: 'object',
      properties: {
        surface: { type: 'string', enum: ['voice', 'chat', 'cli'], description: "Where it will be heard or read (default chat)." },
        detail: { type: 'integer', enum: [1, 2, 3], description: '1 headline only, 2 normal (default), 3 adds reasons and drill-down refs.' },
        profile: { type: 'string', enum: ['platform', 'office'], description: "office: the person's own office brief (approvals waiting, promises due, tasks due, goals, and which of inbox, calendar and contacts cannot be seen yet). platform (default): the whole platform." },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      try {
        const orgId = requireOrg(ctx);
        if (input && input.profile === 'office') {
          // AQ-9H LADON Phase 3: the office brief is one person's; with no person it refuses, never an org brief.
          const { officeBriefFor } = require('./intelligence/briefService.js');
          const b = await officeBriefFor({ orgId, userId: ctx.userId ? String(ctx.userId) : null, token: ctx.token || null, actorKind: 'agent' },
            { surface: (input && input.surface) || 'chat', detail: input && input.detail });
          // journey-ladon-honest-when-blind ev_mwzdcau9_33d029 (2026-11-27): the unseen sources were relayed as "four
          // sources". KEEP IT CONSTANT: delegateAnswerRules lifts it to the delegating turn (no store text in here).
          const blind = b.cannot_see.names.length ? { answer_rule: OFFICE_BLIND_RULE } : {};
          const ranked = require('./intelligence/briefService.js').valueScorerEnabled(orgId) ? { ranking_note: OFFICE_RANKING_NOTE } : {};
          return { success: true, profile: 'office', brief: b.text, headline: b.headline, items: b.items.map(({ say, why, refs }) => ({ say, why, sources: refs })), more_available: b.more_available, cannot_see: b.cannot_see.names, state: b.state, ...blind, ...ranked };
        }
        const { briefFor, warmPlanFor } = require('./intelligence/briefService.js');
        await warmPlanFor(orgId); // LI-4 tiers: confirm the plan before a Pro switch shapes the brief
        const b = briefFor({ orgId, userId: ctx.userId ? String(ctx.userId) : null, actorKind: 'agent', actorId: ctx.agentId || 'lucid' },
          { surface: (input && input.surface) || 'chat', detail: input && input.detail });
        // LI-4 (proof lucid/lucid-goal-ranking-explained, 2026-12-07): with goal ranking on, each item's value (score,
        // safety, reasons) and the ranking mode reach chat, so "what does the top item score and why" has an answer.
        return { success: true, brief: b.text, headline: b.headline, ...(b.ranking ? { ranking: b.ranking, answer_rule: VALUE_REASONS_RULE } : {}),
          items: b.items.map(({ say, why, value }) => ({ say, why, ...(value ? { value } : {}) })),
          more_available: b.more_available, cannot_see: b.cannot_see.names, degraded: b.degraded };
      } catch (e) {
        return { success: false, error: e.message };
      }
    },
  },

  // proof lucid/chatgen-lucid-insight-service-key-risk ev_mwg1gpmi_d2de7c (2026-11-14): chat had no read for insights,
  // so "how sure is LUCID that X puts my goal at risk" was answered with the FINDING's certainty, not the insight's.
  // Same reads and scope as `quox lucid insights` / `show` (insightStore.listInsights / getInsight).
  lucid_insights: {
    name: 'lucid_insights',
    description: "LUCID's insights: what it thinks links something happening to one of the person's goals (for example a finding that puts a goal at risk), with how sure it is and what it is based on. Use it for 'is anything putting my goal at risk', 'how sure is LUCID', 'why does LUCID think that'. Without id: the list (headline, type, confidence, status). With id: one insight with what was seen (observations), what LUCID makes of it (interpretation), how sure it is (confidence), the evidence still missing, and any proposed link. Read-only. A candidate insight is LUCID's inference, not a fact: say how sure it is, and never present the certainty of the thing it points at (a confirmed finding) as the certainty of the insight. Name an insight by its headline, never by its id (ids are for calling this tool again, not for the person).",
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional: one insight id (from a list read) to read in full.' },
        status: { type: 'string', description: 'Optional list filter, e.g. candidate.' },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      try {
        const I = require('./intelligence/insightStore.js');
        const wc = worldCtx(ctx);
        const STANDING = 'a candidate is LUCID\'s inference, not a fact; say how sure it is; name an insight by its headline, never its id';
        if (input && typeof input.id === 'string' && input.id) {
          const x = I.getInsight(wc, input.id.slice(0, 80));
          return {
            success: true,
            shadow: true,
            note: STANDING,
            insight: {
              id: x.id, type: x.type, headline: x.headline, status: x.status, goal_ids: x.goal_ids || [],
              confidence: (x.interpretation && x.interpretation.confidence) || null,
              interpretation: (x.interpretation && x.interpretation.text) || null,
              observations: (x.observations || []).map((o) => ({ text: o.text, observed_at: o.observed_at || null })),
              missing_evidence: x.missing_evidence || [],
              priority: x.priority || null,
              link: x.link || null,
            },
          };
        }
        const status = input && typeof input.status === 'string' && input.status ? input.status : undefined;
        const items = I.listInsights(wc, { status }).map((x) => ({
          id: x.id, type: x.type, headline: x.headline, status: x.status,
          confidence: (x.interpretation && x.interpretation.confidence) || null,
        }));
        return { success: true, shadow: true, note: STANDING, items };
      } catch (e) {
        return { success: false, error: e.message };
      }
    },
  },

  lucid_insight_feedback_request: {
    name: FEEDBACK_TOOL,
    description: "Ask the person to confirm their feedback on one LUCID insight: useful, not_useful or wrong, with an optional note (their correction). You cannot record feedback yourself: this files ONE approval card naming the insight by its headline and the verdict; nothing is recorded until the person approves it, and then it is recorded as theirs. Use it for 'that LUCID insight about X was wrong', 'mark that insight as useful', 'that insight was not useful'. Find the insight id first with lucid_insights (match the headline they mean), and tell them which insight you raised by its headline, never its id.",
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The insight id, from lucid_insights.' },
        verdict: { type: 'string', enum: FEEDBACK_VERDICTS },
        note: { type: 'string', description: 'Optional: the person\'s own words, e.g. what is actually true.' },
      },
      required: ['id', 'verdict'],
    },
    execute: async (input = {}, ctx = {}) => {
      // A re-invocation carrying an approval id but no resume token is the agent polling.
      // Only the human resume (toolResume.js, with the stored token) ever records feedback.
      if (input && input._approvalId && !input._resumeToken) {
        try {
          const stored = require('../approvalResult.js').storedApprovalOutcome(input._approvalId, FEEDBACK_TOOL, ctx);
          if (stored) return stored;
        } catch { /* fall through */ }
        return { success: false, pending: true, message: 'Nothing is recorded until the person approves the card; the approval records it.' };
      }
      let orgId;
      try { orgId = requireOrg(ctx); } catch (e) { return { success: false, error: e.message }; }
      const gateInput = canonicalFeedbackInput(input);
      if (!gateInput.id) return { success: false, error: 'id_required', message: 'Name the insight (its id from lucid_insights).' };
      if (!FEEDBACK_VERDICTS.includes(gateInput.verdict)) return { success: false, error: 'invalid_verdict', message: 'verdict must be useful, not_useful or wrong' };
      // The insight is resolved (visible to this person) inside the shared gate when it builds the card
      // (describeFeedbackProposal), and again by recordFeedback on resume, as the approver. One boundary, reached first.
      const executeAction = async () => {
        const claimed = ctx && ctx._claimedApproval;
        const approver = claimed && typeof claimed.approver === 'string' ? claimed.approver : '';
        if (!claimed || !approver || claimed.approval_id !== gateInput._approvalId || claimed.tool_name !== FEEDBACK_TOOL) {
          return { success: false, error: 'human_approval_required', message: 'Insight feedback is recorded only when a person approves the card.' };
        }
        try {
          const I = require('./intelligence/insightStore.js');
          const person = { orgId, userId: approver, actorKind: 'human', actorId: approver };
          const fb = I.recordFeedback(person, gateInput.id, gateInput.verdict, { note: gateInput.note || null });
          return { success: true, recorded_as: approver, feedback: fb };
        } catch (e) {
          return { success: false, error: (e && e.code) || (e && e.message) || String(e), message: e && e.message };
        }
      };
      try {
        return await gate()(FEEDBACK_TOOL, gateInput, executeAction, ctx);
      } catch (e) {
        const m = (e && e.message) || String(e);
        if (/no LUCID insight/.test(m)) return { success: false, error: 'insight_not_found: there is no LUCID insight with that id that this person can see; nothing was filed', message: m };
        return { success: false, error: m };
      }
    },
  },

  lucid_settings: {
    name: SETTINGS_TOOL,
    description: "LUCID's Herald switches for this org, and changing them. Goal ranking (value_scorer: ranks the brief by the person's confirmed goals) and the interruption budget (focus_budget on or off, focus_daily_budget a whole number a day) are real switches, and they are Pro features (QuoxMind Pro or Complete). action 'get' returns the current settings and whether this org's plan includes each switch; always call get before saying a switch exists, does not exist, is on or is off, and never say ranking is automatic. action 'set' with settings {value_scorer?, focus_budget?, focus_daily_budget?}: only an org admin or owner may change them; in an org without the plan, turning one on is refused, and you must say so plainly in the refusal's own words (it is a Pro feature, the plan does not include it) and not file anything else; otherwise it files ONE approval card and nothing changes until a person approves it. Turning a switch off is always allowed. get also returns focus_today, today's interruption budget use for the asking person (enabled, budget, spent_today, held_today): use it for 'how much of my interruption budget is left' or 'how many things were held for my brief today', and give those numbers as they are.",
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'get'], description: "get: read the switches and the plan (call it first). set: change them (files an approval card)." },
        settings: {
          type: 'object',
          description: 'For set only: the switches to change.',
          properties: {
            value_scorer: { type: 'boolean', description: 'Goal ranking on or off (Pro).' },
            focus_budget: { type: 'boolean', description: 'The daily interruption budget on or off (Pro).' },
            focus_daily_budget: { type: 'integer', minimum: 1, maximum: 50, description: 'Interruptions a day when the budget is on (Pro).' },
          },
        },
      },
      required: ['action'],
    },
    execute: async (input = {}, ctx = {}) => {
      const HS = require('./heraldSettings.js');
      let orgId;
      try { orgId = requireOrg(ctx); } catch (e) { return { success: false, error: e.message }; }
      const action = (input && input.action) || 'get';
      if (action === 'get') {
        try {
          const v = await HS.view(orgId);
          // Today's budget use for the asking person: counts only, never a held item's text (outside text).
          const focus_today = require('./herald.js').focusStatus(orgId, { userId: ctx.userId ? String(ctx.userId) : null });
          return { success: true, settings: v.settings, plan: v.plan, focus_today };
        } catch (e) { return { success: false, error: e.message }; }
      }
      if (action !== 'set') return { success: false, error: 'invalid_action', message: "action must be 'get' or 'set'" };
      // A re-invocation carrying an approval id but no resume token is the agent polling.
      // Only the human resume (toolResume.js, with the stored token) ever applies a change.
      if (input._approvalId && !input._resumeToken) {
        try {
          const stored = require('../approvalResult.js').storedApprovalOutcome(input._approvalId, SETTINGS_TOOL, ctx);
          if (stored) return stored;
        } catch { /* fall through */ }
        return { success: false, pending: true, message: 'Nothing changes until a person approves the card; the approval applies it.' };
      }
      // Gate first (test/alwaysProposeExecuteGated): every set reaches withApprovalGate. The refusals that must file
      // nothing (bad input, not an org admin or owner, not on the plan, already so) run in describeSettingsProposal,
      // which the gate calls before it files a card; a throw there files nothing and is mapped back below. The resume
      // never reaches the describer: executeAction checks the approver's role and HS.apply re-checks the plan.
      let clean = null;
      try { clean = cleanSettingsUpdate(input.settings); } catch { /* the describer refuses it before anything is filed */ }
      // Warm the plan verdict the describer reads synchronously (a licence read, nothing written).
      try { await require('./planGate.js').refresh(orgId); } catch { /* an unknown verdict is refused as not entitled */ }
      const gateInput = { action: 'set', settings: clean || input.settings };
      if (input._approvalId) gateInput._approvalId = input._approvalId;
      if (input._resumeToken) gateInput._resumeToken = input._resumeToken;
      const executeAction = async () => {
        const claimed = ctx && ctx._claimedApproval;
        const approver = claimed && typeof claimed.approver === 'string' ? claimed.approver : '';
        if (!claimed || !approver || claimed.approval_id !== gateInput._approvalId || claimed.tool_name !== SETTINGS_TOOL) {
          return { success: false, error: 'human_approval_required', message: 'LUCID settings change only when a person approves the card.' };
        }
        if (!isAdminRole(ctx.approverRole)) {
          return { success: false, refused: true, error: 'admin_required', message: 'Only an org admin or owner can approve a LUCID settings change, so nothing was changed.' };
        }
        if (!clean) return { success: false, error: 'invalid_settings', message: 'The approved card names no valid LUCID setting, so nothing was changed.' };
        try {
          const out = await HS.apply(orgId, clean);
          if (out.refused) return refusalResult(out.refused);
          return { success: true, applied_by: approver, changed: settingsWords(clean), settings: out.settings };
        } catch (e) {
          return { success: false, error: (e && e.code) || (e && e.message) || String(e), message: e && e.message };
        }
      };
      try {
        return await gate()(SETTINGS_TOOL, gateInput, executeAction, ctx);
      } catch (e) {
        const r = e && e.settingsRefusal;
        if (r && r.code === 'not_on_plan') return refusalResult(r.refusal);
        if (r && r.code === 'unchanged') return { success: true, unchanged: true, settings: r.settings, message: r.message };
        if (r && r.code === 'admin_required') return { success: false, refused: true, error: 'admin_required', message: r.message };
        if (r) return { success: false, error: r.code, message: r.message };
        return { success: false, error: (e && e.message) || String(e) };
      }
    },
  },

  lucid_goals: {
    name: 'lucid_goals',
    description: "What the person is trying to do, in their own words: their goals, initiatives and open decisions from LUCID's World Model, with whether each was confirmed by them or only proposed. Use it to judge what matters before answering 'what's important' or 'what should I do'. Read-only. Never present a proposed item as the person's goal.",
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['goal', 'initiative', 'decision', 'dependency', 'actor'], description: 'Optional: one kind only.' },
        history_of: { type: 'string', description: "Optional: one item's id (from a list read) to get every version of it, oldest first, with who changed it and what it was: for 'how has it changed', 'what was it before'." },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      try {
        const W = require('./intelligence/worldStore.js');
        const wc = worldCtx(ctx);
        if (!W.isReady()) return { success: false, error: 'world model storage is not ready' };
        // proof lucid/chatgen-lucid-goals-history: an item's versions, under the same scope as the list (a row the
        // person cannot see fails in W.history), like `quox lucid goals history <id>`.
        if (input && typeof input.history_of === 'string' && input.history_of) {
          const id = input.history_of.slice(0, 80);
          const versions = W.history(wc, id);
          return {
            success: true,
            item: goalCard(W.get(wc, id)),
            history: versions.map((h) => {
              const c = goalCard(h.entity);
              return { version: h.version, change: h.op, by: h.actor_kind, at: h.at, what: c.what, priority: c.priority, deadline: c.deadline, done_when: c.done_when };
            }),
          };
        }
        const kind = input && typeof input.kind === 'string' ? input.kind : undefined;
        const items = W.list(wc, { kind }).map(goalCard);
        return {
          success: true,
          items,
          confirmed: items.filter((x) => x.standing === 'confirmed by the person').length,
          proposed: items.filter((x) => x.standing !== 'confirmed by the person').length,
          note: items.length ? undefined : 'The person has not told LUCID what they are working towards yet. Ask them; do not guess.',
        };
      } catch (e) {
        return { success: false, error: e.message };
      }
    },
  },

  lucid_propose_goal: {
    name: 'lucid_propose_goal',
    description: "Propose a goal, initiative or decision for the person's World Model, when they have said what they want but not recorded it. It is saved as PROPOSED, never confirmed: tell the person it is waiting for them and that they confirm it with `quox lucid goals confirm <id>`. Priority may only be normal or low; the person sets anything higher.",
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['goal', 'initiative', 'decision'], description: 'What to propose (default goal).' },
        text: { type: 'string', description: 'In the person\'s own words: the outcome (goal), title (initiative) or question (decision).' },
        priority: { type: 'string', enum: ['normal', 'low'] },
        deadline: { type: 'string', description: 'Optional date, e.g. 2026-11-30, only if the person said one.' },
        done_when: { type: 'string', description: 'Optional: how the person said they will know it is done.' },
      },
      required: ['text'],
    },
    execute: async (input, ctx) => {
      try {
        const W = require('./intelligence/worldStore.js');
        const wc = worldCtx(ctx);
        if (!W.isReady()) return { success: false, error: 'world model storage is not ready' };
        const kind = PROPOSE_TEXT_FIELD[input && input.kind] ? input.kind : 'goal';
        const text = input && typeof input.text === 'string' ? input.text.trim().slice(0, 500) : '';
        if (!text) return { success: false, error: 'text is required' };
        const body = { kind, [PROPOSE_TEXT_FIELD[kind]]: text, scope: 'user', source_ref: `agent:${wc.actorId}` };
        if (input.priority === 'normal' || input.priority === 'low') body.priority = input.priority;
        if (typeof input.deadline === 'string' && input.deadline.trim()) body.deadline = input.deadline.trim().slice(0, 40);
        if (typeof input.done_when === 'string' && input.done_when.trim()) body.success_criteria = input.done_when.trim().slice(0, 500);
        if (kind === 'decision') body.status = 'open';
        const e = W.create(wc, body);
        return { success: true, proposed: goalCard(e), confirm_with: `quox lucid goals confirm ${e.id}` };
      } catch (e) {
        return { success: false, error: e.message };
      }
    },
  },

  lucid_situation: {
    name: 'lucid_situation',
    description: "LUCID's situational awareness for this org: a one-line briefing, what needs the person (who/what/why/when/how, names not ids), the state of each area, and what LUCID cannot see (silent or unconnected sources). Read-only, free, never moves a read cursor. Always report cannot_see; never say a bare 'all clear'. Not the first call when the person asks what needs them today: that is lucid_brief with profile 'office'; use this for the org's operations or when they ask for more detail. needs_you_total is LUCID's count of what needs the person. It carries no changed total: for what changed since the person last looked, run `quox lucid since-last`; for what LUCID has told them, use lucid_told.",
    input_schema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: "Optional window for 'what changed': 'last' (default), a journal seq, or a window like '3h' / '1d'." },
        surface: { type: 'string', description: 'Optional surface name the read cursor is kept per (default "agent").' },
        at: { type: 'string', description: "Optional past moment to replay what LUCID knew then (rebuilt from its journal, like `quox lucid replay --at`): HH:MM today (London), an ISO time or epoch ms. Omit for now." },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      try {
        const orgId = requireOrg(ctx);
        const { since, surface, at } = input || {};
        // proof lucid/chatgen-lucid-replay-noon: a past moment is replayed from the journal (lib/lucid/replay.js), never
        // estimated from today's items.
        let replayedAt;
        let r;
        if (at != null && at !== '') {
          const replay = require('./replay.js');
          const T = replay.parseAt(at, Date.now());
          if (T == null) return { success: false, error: `'${String(at).slice(0, 40)}' is not a time: use HH:MM today, an ISO time or epoch ms.` };
          r = replay.situationAt(orgId, T);
          replayedAt = new Date(T).toISOString();
        } else {
          r = situationFor(orgId, { since, viewer: 'owner', surface: typeof surface === 'string' && surface ? surface.slice(0, 40) : 'agent', advance: false });
        }
        const s = r.situation;
        return {
          success: true,
          ...(replayedAt ? { replayed_at: replayedAt, replay_note: 'Rebuilt from the LUCID journal for that moment.' } : {}),
          briefing: s.L0,
          text: r.text,
          needs_you: (s.needs_you || []).slice(0, NEEDS_LIMIT).map(trimNeed),
          needs_you_total: (s.needs_you || []).length,
          // stats: the area's own counts (open, waiting, problems...), numbers only, so a count is read, never inferred
          // (proof lucid/chatgen-lucid-area-messages: "no open items" was said beside an area reporting 18 open).
          areas: (s.areas || []).map((a) => ({
            area: a.area, L0: a.L0, state: a.state,
            stats: Object.fromEntries(Object.entries(a.stats || {}).filter(([, v]) => typeof v === 'number')),
          })),
          // Proof lucid/lucid-feed-coverage: the feed count the question asks for, stated outright (live of expected, and which are missing).
          coverage: s.coverage,
          cannot_see: s.cannot_see,
        };
      } catch (e) {
        return { success: false, error: e.message };
      }
    },
  },

  // quox#2165 (proof lucid/chatgen-lucid-told ev_mxdwj352_e6bc1e): "what has LUCID told me lately" was answered from
  // lucid_situation (what needs you now), a different record. Same read and window as `quox lucid told` (replay.toldAt).
  lucid_told: {
    name: 'lucid_told',
    description: "What LUCID has told the person: each step it took to tell them something (in plain words, gist) and how many briefings it gave, over a window (default the last 24 hours, like `quox lucid told`). Use it for 'what has LUCID told me', 'what did LUCID tell me today'. 'Lately' or 'recently' is the default window: leave since unset. This is LUCID's record of what it said, not what is waiting on the person (that is lucid_situation). Name things by their gist as written. Read-only, free.",
    input_schema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: "Optional window, set only when the person names a window ('this week' is 7d, 'today' is 24h): '24h' (default), '6h', '30m', '2d'." },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      try {
        const orgId = requireOrg(ctx);
        const since = (input && typeof input.since === 'string' && input.since.trim()) || '24h';
        const m = /^(\d+)\s*(m|h|d)$/.exec(since);
        if (!m) return { success: false, error: `'${since.slice(0, 40)}' is not a window: use 24h, 6h, 30m or 2d.` };
        const to = Date.now();
        const from = to - Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2]];
        const r = require('./replay.js').toldAt(orgId, from, to);
        return {
          success: true,
          window: since,
          // ev_mxeqffvt_f58860: every step was paraphrased; the gist is already in plain words.
          answer_rule: 'Name a few of the things LUCID told the person by quoting their gist word for word, and give the briefing count for this window.',
          counts: r.counts,
          told: r.told.map((x) => (x.type === 'herald_step'
            ? { type: x.type, at: new Date(x.ts).toISOString(), status: x.status, gist: x.gist }
            : { type: x.type, at: new Date(x.ts).toISOString(), surface: x.surface, kind: x.kind })),
        };
      } catch (e) {
        return { success: false, error: e.message };
      }
    },
  },

  box_health: {
    name: 'box_health',
    description: "The dev box's health as LUCID sees it (the box watchdog 'sentry' plus units, hosts, containers, sites, services): plain cards for each current systems item (who/what/why/how, urgency, since) and whether each feed (vital, units, sentry, containers, sites) is live, silent, failing or unwired. Read-only, free, never moves a read cursor. Always report the feed liveness; a silent feed means blind, not healthy.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (_input, ctx) => {
      try {
        const orgId = requireOrg(ctx);
        const r = situationFor(orgId, { viewer: 'owner', surface: 'agent', advance: false });
        const s = r.situation;
        const sys = (s.areas || []).find((a) => a.area === 'systems');
        const seen = new Set();
        const cards = [];
        for (const it of [...((sys && sys.L1 && sys.L1.needs) || []), ...((sys && sys.L1 && sys.L1.open) || [])]) {
          const ref = it.ref || it.subject;
          if (!ref || seen.has(ref) || !BOX_PREFIXES.some((p) => ref.startsWith(p))) continue;
          seen.add(ref);
          cards.push(boxCard(it));
        }
        cards.sort((a, b) => (URGENCY_ORDER[a.urgency] ?? 9) - (URGENCY_ORDER[b.urgency] ?? 9));
        const cs = s.cannot_see || {};
        const failing = new Map((cs.failing || []).map((x) => [x.feed, x]));
        const silent = new Map((cs.silent || []).map((x) => [x.feed, x]));
        const unwired = new Set(cs.unwired || []);
        const feeds = BOX_FEEDS.map((f) => {
          if (failing.has(f)) return { feed: f, state: 'failing', error: failing.get(f).error };
          if (silent.has(f)) return { feed: f, state: 'silent', silent_ms: silent.get(f).silent_ms };
          if (unwired.has(f)) return { feed: f, state: 'unwired' };
          const inArea = sys && sys.feeds && (sys.feeds.live || []).includes(f);
          return { feed: f, state: inArea ? 'live' : 'unwired' };
        });
        return {
          success: true,
          state: sys ? sys.state : 'unknown',
          summary: sys ? sys.L0 : 'Systems area not available.',
          items: cards.slice(0, BOX_CARD_LIMIT),
          items_total: cards.length,
          feeds,
        };
      } catch (e) {
        return { success: false, error: e.message };
      }
    },
  },

  lucid_item: {
    name: 'lucid_item',
    description: "One LUCID item with its full account (the why), its evidence trail and the measures that can be taken. Read-only, free. ref is an item reference from lucid_situation (e.g. approval:123, unit:foo.service).",
    input_schema: {
      type: 'object',
      properties: { ref: { type: 'string', description: 'The item reference from lucid_situation needs_you[].ref.' } },
      required: ['ref'],
    },
    execute: async (input, ctx) => {
      try {
        const orgId = requireOrg(ctx);
        const ref = input && typeof input.ref === 'string' ? input.ref.trim() : '';
        if (!ref) return { success: false, error: 'ref is required' };
        const item = itemFor(orgId, ref);
        if (!item) return { success: false, error: 'not found' };
        return { success: true, item: strip(item) };
      } catch (e) {
        return { success: false, error: e.message };
      }
    },
  },
};

module.exports = { LUCID_TOOLS, VALUE_REASONS_RULE, OFFICE_RANKING_NOTE, describeFeedbackProposal, canonicalFeedbackInput, describeSettingsProposal, _setGateForTest };
