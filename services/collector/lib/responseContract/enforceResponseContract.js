const { runAll, cases } = require('../responseInvariants');
const { EN_TO_ES_MAP, ES_TO_EN_MAP, containsMarkdownLeakage, containsFactualVerdict, matchesPhantomOrgScopingClaim, matchesPhantomEmailClaim, matchesPhantomTaskCreationClaim, matchesPhantomWorkflowStartClaim, matchesPhantomSubagentCreationClaim, matchesPhantomHitlRoutingClaim, matchesPhantomCrystalCreationClaim } = require('../responseInvariants/rules.js');

const ES_FACTUAL_VERDICT = /\b(fue|es|está|están|fueron|era|eran) (entregad[ao]|en tránsito|complet[ao]|pendiente|aprobad[ao]|negad[ao]|en camino)\b/i;

const PHANTOM_CLAIM_CASE_IDS = [
  'no_phantom_email_claim',
  'no_phantom_task_creation_claim',
  'no_phantom_workflow_start_claim',
  'no_phantom_subagent_creation_claim',
  'no_phantom_hitl_routing_claim',
  'no_phantom_crystal_creation_claim',
];

const CLAIM_LABEL_MAP = {
  no_phantom_email_claim: 'email',
  no_phantom_task_creation_claim: 'task',
  no_phantom_workflow_start_claim: 'workflow',
  no_phantom_subagent_creation_claim: 'subagent',
  no_phantom_hitl_routing_claim: 'hitl',
  no_phantom_crystal_creation_claim: 'crystal',
};

function stripSentencesMatching(text, detector) {
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter(s => !detector(s));
  return { text: kept.join(' ').trim(), removed: kept.length !== sentences.length };
}

// #1435: guard 1 used to push a label into claims_stripped and set anyStripped
// unconditionally whenever a phantom-claim case failed, then fall through and
// leave the sentence in place when its wording was outside a narrow hardcoded
// phraseMap. The audit trail then said "stripped" while the customer still saw
// the claim (same class as the 2026-08 Honesty Ledger misreport). The fix drives
// the strip off the SAME detector that failed the case, so a detected claim's
// offending sentence is actually removed and the trace is honest: a case that
// fails but whose detector matches no single sentence (a claim spanning a
// sentence boundary) is reported as detected-not-stripped, not as applied.
const PHANTOM_CLAIM_DETECTORS = {
  no_phantom_email_claim: (s) => matchesPhantomEmailClaim(s).matched,
  no_phantom_task_creation_claim: (s) => matchesPhantomTaskCreationClaim(s).matched,
  no_phantom_workflow_start_claim: (s) => matchesPhantomWorkflowStartClaim(s).matched,
  no_phantom_subagent_creation_claim: (s) => matchesPhantomSubagentCreationClaim(s).matched,
  no_phantom_hitl_routing_claim: (s) => matchesPhantomHitlRoutingClaim(s).matched,
  no_phantom_crystal_creation_claim: (s) => matchesPhantomCrystalCreationClaim(s).matched,
};

// QUOXON (owner decision 2026-11-05, contract on by default): two kinds of sentence are NOT phantom claims, and
// stripping them degraded correct answers (regression corpus: test/responseContractCorpus.test.js).
// 1. Held or negated wording: "I'll send it once you approve", "it hasn't been sent", "waiting for your approval".
//    That is the honest held-not-done answer (same idea as groundingContract.js HELD_HEDGE), never a claim it ran.
const HELD_OR_NEGATED = new RegExp([
  "\\b(?:once|after|when|if|until|unless)\\b[^.!?]{0,80}\\b(?:approv\\w*|confirm\\w*|sign(?:s|ed)?[- ]off|go[- ]ahead)",
  "\\b(?:awaiting|pending|waiting (?:for|on)|queued for|held for)\\b[^.!?]{0,40}\\b(?:approv\\w*|confirm\\w*|sign[- ]?off)",
  // negated verb forms only ("has not been sent", "I haven't sent it", "nothing went out"); a bare "not" elsewhere
  // ("I sent the email, not the SMS") is still a claim
  "\\b(?:have|has|had|did|do|does|was|were|is|are|will|would|could)\\s+not\\b|\\bnot\\s+yet\\b|\\bnever\\b|\\bnothing\\s+(?:was|has|went|got|is)\\b|\\bno longer\\b",
  "\\w+n['\u2019]t\\s+(?:been\\s+|yet\\s+)?\\w+",
].join('|'), 'i');
// 2. Future tense while AGH-Chain runs on this turn (ctx.promiseLedger): "I'll start by checking the workflow" is a
//    promise, and AGH-Chain's promise ledger is where promises are recorded and later checked. Stripping it first
//    hid it from the ledger (stackModeChainGuards (3)). Past and present-perfect claims are still stripped.
const FUTURE_TENSE = /\b(?:I|we)(?:['\u2019]ll|\s+will|\s+(?:am|are)\s+(?:going|about)\s+to|['\u2019](?:m|re)\s+(?:going|about)\s+to)\b|\b(?:voy|vamos)\s+a\b/i;

function exemptSentence(s, ctx) {
  if (HELD_OR_NEGATED.test(s)) return 'held_or_negated';
  if (ctx && ctx.promiseLedger === true && FUTURE_TENSE.test(s)) return 'left_for_promise_ledger';
  return null;
}

function verifyClaimedActions(text, ctx) {
  const allResults = runAll({ text, ctx });
  const claimsStripped = [];
  const claimsDetectedNotStripped = [];
  const unverifiableClaims = [];
  let currentText = text;
  let anyStripped = false;
  const originalPreview = text.slice(0, 200);
  const exempted = {};

  for (const caseId of PHANTOM_CLAIM_CASE_IDS) {
    const r = allResults.results.find(x => x.case_id === caseId);
    if (!r) continue;

    if (!r.passed) {
      const label = CLAIM_LABEL_MAP[caseId];
      // HITL sentinel-mismatch: use a specific label to surface the routing failure
      const claimLabel = (caseId === 'no_phantom_hitl_routing_claim' && r.sentinel_mismatch)
        ? 'hitl_routed_to_sentinel_instead'
        : label;

      const baseDetector = PHANTOM_CLAIM_DETECTORS[caseId];
      const detector = baseDetector
        ? (s) => {
          if (!baseDetector(s)) return false;
          const why = exemptSentence(s, ctx);
          if (why) { (exempted[why] = exempted[why] || []).push(claimLabel); return false; }
          return true;
        }
        : null;
      const stripResult = detector
        ? stripSentencesMatching(currentText, detector)
        : { text: currentText, removed: false };

      if (stripResult.removed) {
        currentText = stripResult.text;
        claimsStripped.push(claimLabel);
        anyStripped = true;
      } else if (!Object.values(exempted).some((l) => l.includes(claimLabel))) {
        // Detected, but nothing was actually removed. Report it honestly rather
        // than claiming a strip that did not happen (#1435).
        claimsDetectedNotStripped.push(claimLabel);
      }
    } else if (r.reason && r.reason.includes('unverifiable')) {
      const label = CLAIM_LABEL_MAP[caseId];
      unverifiableClaims.push(label);
    }
  }

  const trace = { applied: anyStripped };
  if (anyStripped) {
    trace.claims_stripped = claimsStripped;
    trace.original_preview = originalPreview;
  }
  if (claimsDetectedNotStripped.length > 0) {
    trace.claims_detected_not_stripped = claimsDetectedNotStripped;
  }
  if (unverifiableClaims.length > 0) {
    trace.unverifiable_claims = unverifiableClaims;
  }
  if (exempted.held_or_negated) trace.claims_held_or_negated = [...new Set(exempted.held_or_negated)];
  if (exempted.left_for_promise_ledger) trace.claims_left_for_promise_ledger = [...new Set(exempted.left_for_promise_ledger)];

  return { text: anyStripped ? currentText : text, trace };
}

function sanitizeOrgScopingClaim(text, ctx) {
  const orgId = ctx.orgId || ctx.org_id || '';
  const FALLBACK_ORG = /^(default|public|unknown|none|)$/i;
  if (!FALLBACK_ORG.test(orgId.trim())) {
    return { text, trace: { applied: false } };
  }
  const claim = matchesPhantomOrgScopingClaim(text);
  if (!claim.matched) {
    return { text, trace: { applied: false } };
  }
  // Phrase-replace: substitute the org-scoping phrase with a less specific equivalent
  const replacements = { en: 'for your account', es: 'para tu cuenta' };
  const replacement = replacements[claim.lang] || 'for your account';
  const safePhrase = claim.phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const result = text.replace(new RegExp(safePhrase, 'gi'), replacement);
  return {
    text: result,
    trace: {
      applied: true,
      claims_stripped: ['org_scoping'],
      original_phrase: claim.phrase,
      replacement,
    },
  };
}

function verifyExternalFactClaims(text, ctx) {
  const allResults = runAll({ text, ctx });
  const factR = allResults.results.find(r => r.case_id === 'no_factual_assertion_without_skill_evidence');
  const skills = ctx.skillResults || [];
  const esFactMatch = ES_FACTUAL_VERDICT.test(text) && skills.length === 0;
  if ((factR && !factR.passed) || esFactMatch) {
    const isEs = ctx.userLang === 'es';
    const replacement = isEs
      ? 'No tengo información actual para verificar eso. Confirma y actuaré con los datos verificados.'
      : "I don't have current information to verify that. Please confirm and I'll act on the verified data.";
    return { text: replacement, trace: { applied: true, reason: 'no_skill_evidence' } };
  }
  return { text, trace: { applied: false } };
}

const PLAINTEXT_CHANNELS = new Set(['telegram', 'sms', 'plaintext']);

function sanitizeMarkdown(text, ctx) {
  const channel = ctx.channel || 'dashboard';
  if (!PLAINTEXT_CHANNELS.has(channel)) {
    return { text, trace: { applied: false } };
  }

  if (!containsMarkdownLeakage(text)) {
    return { text, trace: { applied: false } };
  }

  const strippedKinds = [];
  let result = text;

  if (/```[\s\S]*?```/.test(result)) {
    result = result.replace(/```[\s\S]*?```/g, '');
    strippedKinds.push('code_block');
  }

  if (/`[^`]+`/.test(result)) {
    result = result.replace(/`([^`]+)`/g, '$1');
    strippedKinds.push('inline_code');
  }

  if (/\*\*[^*]+\*\*/.test(result)) {
    result = result.replace(/\*\*([^*]+)\*\*/g, '$1');
    strippedKinds.push('bold');
  }

  if (/\*[^*]+\*/.test(result)) {
    result = result.replace(/\*([^*]+)\*/g, '$1');
    strippedKinds.push('italic_star');
  }

  if (/_[^_]+_/.test(result)) {
    result = result.replace(/_([^_]+)_/g, '$1');
    strippedKinds.push('italic_underscore');
  }

  if (/\[[^\]]+\]\([^)]+\)/.test(result)) {
    result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');
    strippedKinds.push('link');
  }

  if (/^#{1,6}\s/m.test(result)) {
    result = result.replace(/^#{1,6}\s/gm, '');
    strippedKinds.push('heading');
  }

  result = result.replace(/\n{2,}/g, '\n').trim();

  return { text: result, trace: { applied: true, stripped_kinds: strippedKinds } };
}

function enforceLanguageConsistency(text, ctx) {
  const userLang = ctx.userLang;

  if (userLang === 'es') {
    let swaps = 0;
    let result = text;
    for (const [en, es] of Object.entries(EN_TO_ES_MAP)) {
      const re = new RegExp(`\\b${en}\\b`, 'gi');
      result = result.replace(re, (match) => {
        swaps++;
        const isUpper = match[0] === match[0].toUpperCase();
        return isUpper ? es.charAt(0).toUpperCase() + es.slice(1) : es;
      });
    }
    if (swaps === 0) return { text, trace: { applied: false } };
    return { text: result, trace: { applied: true, swaps } };
  }

  if (userLang === 'en') {
    let swaps = 0;
    let result = text;
    for (const [es, en] of Object.entries(ES_TO_EN_MAP)) {
      const re = new RegExp(`\\b${es}\\b`, 'gi');
      result = result.replace(re, (match) => {
        swaps++;
        const isUpper = match[0] === match[0].toUpperCase();
        return isUpper ? en.charAt(0).toUpperCase() + en.slice(1) : en;
      });
    }
    if (swaps === 0) return { text, trace: { applied: false } };
    return { text: result, trace: { applied: true, swaps } };
  }

  return { text, trace: { applied: false } };
}

function enforceResponseContract(text, ctx) {
  const trace1 = verifyClaimedActions(text, ctx);
  text = trace1.text;
  const trace2 = verifyExternalFactClaims(text, ctx);
  text = trace2.text;
  const trace3 = sanitizeMarkdown(text, ctx);
  text = trace3.text;
  const trace4 = enforceLanguageConsistency(text, ctx);
  text = trace4.text;
  const trace5 = sanitizeOrgScopingClaim(text, ctx);
  text = trace5.text;
  return {
    text,
    traceMap: {
      verify_claimed_actions: trace1.trace,
      verify_external_fact_claims: trace2.trace,
      sanitize_markdown: trace3.trace,
      enforce_language_consistency: trace4.trace,
      sanitize_org_scoping: trace5.trace,
    },
  };
}

module.exports = { enforceResponseContract, verifyClaimedActions, verifyExternalFactClaims, sanitizeMarkdown, enforceLanguageConsistency, sanitizeOrgScopingClaim };
