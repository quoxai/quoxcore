#!/usr/bin/env node
/**
 * runEval — QUOXLENS P2 eval harness.
 *
 * THIS PHASE IS THE PRODUCT. Without it a Lens is a YAML file asserting a
 * personality. This script answers one question with a number: does
 * composing a Lens into the prompt actually change what a model finds,
 * versus asking the same model the same question with no Lens at all.
 *
 * For every artifact in a corpus (see corpus/<lens-id>.json), runs TWO
 * passes against the SAME model:
 *   - baseline: a generic "review this for honesty/accuracy" prompt, no
 *     Lens composed in.
 *   - lens:     the same artifact, same output shape, with the Lens's
 *     markdown body composed into the system prompt via lensComposer.
 *
 * Both passes' raw model output is run through lensContract.enforceContract
 * — the baseline pass against a permissive pseudo-lens ({finding_classes: []})
 * so it is not unfairly penalised for not knowing the Lens's vocabulary,
 * but it is still held to the same evidentiary standard (basis must be
 * valid, quotes must be verbatim when the lens declares cite_sources).
 *
 * Findings are scored against each artifact's seeded_defects by evidence-quote
 * overlap (not by class name — a baseline reviewer that flags the right
 * sentence with the "wrong" label still counts as a catch). recall/precision/
 * f1 are computed per pass and aggregated; LIFT is the f1 delta (lens - baseline)
 * because it folds "found more real defects" and "invented fewer false
 * positives" into a single comparable number without hiding either half.
 *
 * TWO scoring rules are computed and reported side by side, never one hiding
 * the other:
 *   - strict: the original per-finding rule (scoreArtifactPass /
 *     aggregateArtifactScores), unchanged. A finding is a true positive if
 *     its evidence overlaps a seeded defect; every finding is counted
 *     independently, so more than one finding landing on the same seeded
 *     span each counts on its own.
 *   - span (the fix): a finding is a true positive when its evidence
 *     overlaps a seeded defect's span, regardless of assigned class — class
 *     is not ground truth in a fictional corpus, so requiring it to match
 *     unfairly punishes a taxonomy disagreement as if the span itself had
 *     been missed. Multiple findings overlapping the SAME seeded span
 *     collapse to ONE true positive; the extras are neither true nor false
 *     positives, they are simply excluded (one bad sentence can legitimately
 *     support two true observations). A finding overlapping no seeded span
 *     is still a false positive. class_accuracy is reported separately —
 *     of the spans found, the share whose finding(s) also matched the
 *     seeded class — never folded into f1.
 * `lift`, `baseline` and `lens` in the result carry the span numbers at the
 * top level (the corrected, fair rule governs the pass/fail gate and
 * isUnproven), plus `.strict` and `.span` sub-objects so a future reader can
 * always see both and how the rule change moved the number.
 *
 * Usage: node runEval.mjs [--limit N] [--model sonnet] [--lens honesty-and-claims] [--corpus <file>] [--out <file>]
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// CJS libs — lensComposer/lensContract are dependency-free CommonJS modules
// (see their own header comments for why: no js-yaml/schema-validator in the
// collector's package.json). createRequire is the documented interop path
// (see services/collector/test/authSweep.live.mjs for the same pattern).
const { loadLens, applyLenses } = require('../../lib/lensComposer.js');
const { enforceContract } = require('../../lib/lensContract.js');

const CORPUS_DIR = join(__dirname, 'corpus');
const RESULTS_DIR = join(__dirname, 'results');
const DEFAULT_MODEL = 'sonnet';

// ───────────────────────────────────────────────────────────────────────────
// Model invocation — execFileSync('claude', ['-p', '--model', model], ...),
// the pattern already used in quox-signal's lib/analyse.js runClaude().
// ───────────────────────────────────────────────────────────────────────────

export function runModel(prompt, model) {
  const out = execFileSync('claude', ['-p', '--model', model], {
    input: prompt,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 5 * 60 * 1000,
  });
  return out.trim();
}

/** Defensive JSON parse: strip code fences, find the outermost braces, never throw. */
export function parseModelJson(raw, label) {
  const cleaned = String(raw ?? '').replace(/^```(?:json)?/m, '').replace(/```\s*$/m, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) {
    console.warn(`[lensEval] ${label}: no JSON object found in model output — treating as empty findings`);
    return { verdict: null, findings: [] };
  }
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    return {
      verdict: parsed && typeof parsed.verdict === 'object' ? parsed.verdict : null,
      findings: parsed && Array.isArray(parsed.findings) ? parsed.findings : [],
    };
  } catch (err) {
    console.warn(`[lensEval] ${label}: JSON parse failed (${err.message}) — treating as empty findings`);
    return { verdict: null, findings: [] };
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Prompt construction
// ───────────────────────────────────────────────────────────────────────────

const OUTPUT_SHAPE_INSTRUCTIONS = `
Return ONLY raw JSON, no markdown fences, no commentary before or after, matching this shape:
{
  "verdict": { "summary": "one paragraph", "disposition": "pass"|"concerns"|"fail"|"inconclusive", "confidence": 0-100 },
  "findings": [
    {
      "class": "a short label for the kind of problem",
      "severity": "critical"|"high"|"medium"|"low"|"info",
      "claim": "one line, no rationale",
      "rationale": "why it matters",
      "location": "line N or a short locator",
      "evidence": [ { "quote": "verbatim substring copied from the artifact below", "at": "line N" } ],
      "confidence": 0-100,
      "basis": "fact"|"inference"|"assumption"
    }
  ]
}
Every finding's evidence.quote MUST be copied character-for-character from the artifact text below,
WITHOUT the leading "N: " line-number prefix. Never paraphrase a quote. If there is nothing to
flag, return an empty findings array rather than inventing a finding.`.trim();

function artifactBlock(artifact) {
  const lines = String(artifact.text || '').split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n');
  return `<artifact id="${artifact.id}" title="${artifact.title || ''}">\n${lines}\n</artifact>`;
}

export const DEFAULT_BASELINE_BRIEF = 'You are reviewing a single outward-facing artifact (product page, README, or marketing copy) for honesty and accuracy, as a careful reviewer would.';

/** The baseline arm. `brief` is the reviewer's role for this corpus (corpus/<lens>.baseline.json), so a plan or code
 *  corpus asks the baseline the same question the lens is asked; a lens must beat a fair reviewer, not a mis-briefed
 *  one. With no brief the prompt is the historical one, so corpora without a brief keep their numbers. */
export function buildBaselinePrompt(artifact, brief = DEFAULT_BASELINE_BRIEF) {
  return [
    brief || DEFAULT_BASELINE_BRIEF,
    '',
    artifactBlock(artifact),
    '',
    OUTPUT_SHAPE_INSTRUCTIONS,
  ].join('\n');
}

export function buildLensPrompt(lens, artifact, applyLensesFn = applyLenses) {
  const base = [
    'You are reviewing a single outward-facing artifact.',
    '',
    artifactBlock(artifact),
    '',
    OUTPUT_SHAPE_INSTRUCTIONS,
    `Every finding's "class" MUST be one of: ${(lens.finding_classes || []).join(', ')}.`,
  ].join('\n');
  return applyLensesFn(base, [lens]);
}

// ───────────────────────────────────────────────────────────────────────────
// Scoring — pure functions, no I/O, no model calls. This is what
// test/lensEval.test.js exercises against hand-built fixtures.
// ───────────────────────────────────────────────────────────────────────────

function normalizeQuote(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** A finding "catches" a seeded defect if any of its evidence quotes overlaps the
 * defect's quote after normalisation. Matching is quote-based, not class-based —
 * a baseline pass has no fixed vocabulary, so requiring an exact class match would
 * unfairly zero out its recall for noticing the right sentence under a different name. */
export function findingMatchesDefect(finding, defect) {
  if (!finding || !defect) return false;
  const defectNorm = normalizeQuote(defect.quote);
  if (!defectNorm) return false;
  const evidence = Array.isArray(finding.evidence) ? finding.evidence : [];
  return evidence.some((e) => {
    const q = normalizeQuote(e && e.quote);
    return q.length > 0 && (q.includes(defectNorm) || defectNorm.includes(q));
  });
}

/** Per-artifact, per-pass score against that artifact's seeded_defects. */
export function scoreArtifactPass(artifact, survivingFindings) {
  const defects = Array.isArray(artifact.seeded_defects) ? artifact.seeded_defects : [];
  const findings = Array.isArray(survivingFindings) ? survivingFindings : [];

  const defectsFound = defects.filter((d) => findings.some((f) => findingMatchesDefect(f, d))).length;
  const truePositiveFindings = findings.filter((f) => defects.some((d) => findingMatchesDefect(f, d))).length;

  return {
    artifactId: artifact.id,
    clean: !!artifact.clean,
    defectsTotal: defects.length,
    defectsFound,
    findingsTotal: findings.length,
    truePositiveFindings,
    falsePositiveFindings: findings.length - truePositiveFindings,
  };
}

/** Aggregates an array of per-artifact scoreArtifactPass() results for one pass
 * (all-baseline or all-lens) across the whole corpus into recall/precision/f1. */
export function aggregateArtifactScores(perArtifact) {
  const rows = Array.isArray(perArtifact) ? perArtifact : [];
  const defectsTotal = rows.reduce((s, r) => s + (r.defectsTotal || 0), 0);
  const defectsFound = rows.reduce((s, r) => s + (r.defectsFound || 0), 0);
  const findingsTotal = rows.reduce((s, r) => s + (r.findingsTotal || 0), 0);
  const truePositiveFindings = rows.reduce((s, r) => s + (r.truePositiveFindings || 0), 0);
  const falsePositiveFindings = rows.reduce((s, r) => s + (r.falsePositiveFindings || 0), 0);
  const cleanFalsePositives = rows.filter((r) => r.clean).reduce((s, r) => s + (r.findingsTotal || 0), 0);

  const recall = defectsTotal > 0 ? defectsFound / defectsTotal : 0;
  // No findings at all is trivially precise (no false claim was made); precision
  // is about the correctness of what WAS said, not about whether enough was said.
  const precision = findingsTotal > 0 ? truePositiveFindings / findingsTotal : 1;
  const f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  return {
    recall, precision, f1,
    findingsTotal, truePositiveFindings, falsePositiveFindings,
    cleanFalsePositives, defectsTotal, defectsFound,
  };
}

/** Per-artifact, per-pass SPAN score (the fix) — the corrected counterpart to
 * scoreArtifactPass(). A seeded defect is "found" (and contributes exactly one
 * true positive) if ANY surviving finding's evidence overlaps its span,
 * regardless of the class that finding was given. Extra findings that overlap
 * a span already credited are neither true nor false positives — they are
 * excluded from findingsTotal entirely, so one genuinely bad sentence
 * supporting two true observations does not get punished as noise. A finding
 * overlapping no seeded span at all is still a false positive, unchanged from
 * the strict rule. classMatches counts, of the defects found, how many had at
 * least one overlapping finding whose class equalled the seeded class — the
 * caller aggregates this into class_accuracy, reported separately, never
 * folded into f1. */
export function scoreArtifactPassSpan(artifact, survivingFindings) {
  const defects = Array.isArray(artifact.seeded_defects) ? artifact.seeded_defects : [];
  const findings = Array.isArray(survivingFindings) ? survivingFindings : [];

  let defectsFound = 0;
  let classMatches = 0;
  for (const defect of defects) {
    const overlapping = findings.filter((f) => findingMatchesDefect(f, defect));
    if (overlapping.length > 0) {
      defectsFound += 1;
      if (overlapping.some((f) => f && f.class === defect.class)) classMatches += 1;
    }
  }

  const falsePositiveFindings = findings.filter((f) => !defects.some((d) => findingMatchesDefect(f, d))).length;
  // One true positive per matched span, no matter how many findings landed on
  // it; extras on an already-credited span are excluded from the denominator
  // too, not counted as false positives.
  const truePositiveFindings = defectsFound;
  const findingsTotal = truePositiveFindings + falsePositiveFindings;

  return {
    artifactId: artifact.id,
    clean: !!artifact.clean,
    defectsTotal: defects.length,
    defectsFound,
    findingsTotal,
    truePositiveFindings,
    falsePositiveFindings,
    classMatches,
  };
}

/** Aggregates scoreArtifactPassSpan() rows across the corpus. Reuses
 * aggregateArtifactScores() for recall/precision/f1 (the row shape is
 * identical), then layers on class_accuracy — of the true positives (spans
 * found), the share that also had a finding matching the seeded class. null
 * (not 0 or 1) when there were zero true positives: no class agreement was
 * observed, which is a different fact than "always" or "never" agreeing. */
export function aggregateSpanScores(perArtifact) {
  const base = aggregateArtifactScores(perArtifact);
  const rows = Array.isArray(perArtifact) ? perArtifact : [];
  const classMatches = rows.reduce((s, r) => s + (r.classMatches || 0), 0);
  const classAccuracy = base.truePositiveFindings > 0 ? classMatches / base.truePositiveFindings : null;
  return { ...base, classMatches, classAccuracy };
}

/** LIFT — the single number this whole phase exists to produce. f1 delta so a
 * lens that finds more real defects AND a lens that avoids inventing false
 * positives both move the number the same direction. */
export function computeLift(lensAgg, baselineAgg) {
  return {
    recall: lensAgg.recall - baselineAgg.recall,
    precision: lensAgg.precision - baselineAgg.precision,
    f1: lensAgg.f1 - baselineAgg.f1,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Blind adjudication — QUOXLENS P2 methodology fix.
//
// The problem: a seeded-defect corpus structurally cannot reward a finding
// on a real problem nobody thought to seed. Every "extra" finding (evidence
// that overlaps no seeded defect) counts as a false positive by default,
// which measures corpus under-seeding as much as it measures lens error.
//
// The fix: extras from BOTH arms are pooled, stripped of which arm produced
// them, and adjudicated blind (see adjudicate.mjs + corpus/adjudications.json).
// A `valid` verdict promotes the extra's own evidence span into the
// artifact's effective ground truth — for BOTH arms, not just the one that
// happened to find it, so a lens is not credited for a defect the baseline
// also should have been scored against. `duplicate` (restates an already-
// seeded defect on different evidence) is excluded from both true and false
// positives, exactly like a same-span extra already is. `invalid` stays a
// false positive. An UNADJUDICATED extra also stays a false positive — the
// pessimistic reading is always the default, never the adjudicated one.
// ───────────────────────────────────────────────────────────────────────────

/** Stable id for a finding, derived from its own content (artifact + class +
 * first evidence quote, normalised) — NOT from which arm produced it or when
 * it was produced. Two findings with the same id are, for adjudication
 * purposes, the same claim: they get one verdict, not two. */
export function computeFindingId(artifactId, finding) {
  const quote = Array.isArray(finding?.evidence) && finding.evidence[0]
    ? normalizeQuote(finding.evidence[0].quote)
    : '';
  const cls = String(finding?.class || '');
  const raw = `${artifactId}::${cls}::${quote}`;
  return `f-${createHash('sha1').update(raw).digest('hex').slice(0, 12)}`;
}

/** Parses corpus/adjudications.json (array of adjudication records) into a
 * map keyed by finding_id, the shape every adjudicated-scoring function
 * consumes. Never throws — a missing or malformed file means "nothing has
 * been adjudicated yet", not a crash. */
export function loadAdjudicationsFile(path) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.adjudications) ? raw.adjudications : []);
  const map = {};
  for (const rec of list) {
    if (rec && rec.finding_id) map[rec.finding_id] = rec;
  }
  return map;
}

/** The effective ground truth for an artifact once adjudication is folded
 * in: every originally seeded defect, plus one entry per DISTINCT `valid`
 * adjudication for this artifact (deduped by normalised quote against both
 * the seeded set and each other — two arms independently flagging the same
 * sentence must not create two ground-truth defects). `duplicate` and
 * `invalid` verdicts add nothing here; they are handled at the finding-
 * filtering step in scoreArtifactPassAdjudicated. */
export function buildEffectiveDefects(artifact, adjudicationsByFindingId = {}) {
  const seeded = Array.isArray(artifact.seeded_defects) ? artifact.seeded_defects.slice() : [];
  const seenQuotes = new Set(seeded.map((d) => normalizeQuote(d.quote)));
  const extra = [];
  for (const rec of Object.values(adjudicationsByFindingId || {})) {
    if (!rec || rec.artifact_id !== artifact.id || rec.verdict !== 'valid') continue;
    const norm = normalizeQuote(rec.quote);
    if (!norm || seenQuotes.has(norm)) continue;
    seenQuotes.add(norm);
    extra.push({ class: rec.class, quote: rec.quote, adjudicated: true, finding_id: rec.finding_id });
  }
  return [...seeded, ...extra];
}

/** Per-artifact, per-pass ADJUDICATED score — scoreArtifactPassSpan run
 * against the effective (seeded + valid-adjudicated) defect list, with
 * `duplicate`-verdict findings removed before scoring so they land in
 * neither truePositiveFindings nor falsePositiveFindings. `invalid` and
 * unadjudicated extras are left exactly where scoreArtifactPassSpan already
 * puts them: false positives. This is why an unadjudicated extra defaults
 * to false positive — nothing here special-cases "no verdict yet". */
export function scoreArtifactPassAdjudicated(artifact, survivingFindings, adjudicationsByFindingId = {}, findingIdFn = computeFindingId) {
  const seededDefects = Array.isArray(artifact.seeded_defects) ? artifact.seeded_defects : [];
  const effectiveDefects = buildEffectiveDefects(artifact, adjudicationsByFindingId);
  const findings = (Array.isArray(survivingFindings) ? survivingFindings : []).filter((f) => {
    const matchesSeeded = seededDefects.some((d) => findingMatchesDefect(f, d));
    if (matchesSeeded) return true; // not an extra at all — score it as usual
    const id = findingIdFn(artifact.id, f);
    const rec = adjudicationsByFindingId[id];
    return !(rec && rec.verdict === 'duplicate'); // duplicate == excluded from scoring entirely
  });
  return scoreArtifactPassSpan({ ...artifact, seeded_defects: effectiveDefects }, findings);
}

/** How much of one pass's extras have actually been adjudicated yet.
 * `pending` extras are exactly the ones still scored as false positives —
 * this is what the `provisional` flag on the printed lift is checking. */
export function countAdjudicationCoverage(artifact, survivingFindings, adjudicationsByFindingId = {}, findingIdFn = computeFindingId) {
  const seededDefects = Array.isArray(artifact.seeded_defects) ? artifact.seeded_defects : [];
  const findings = Array.isArray(survivingFindings) ? survivingFindings : [];
  let extras = 0;
  let adjudicated = 0;
  for (const f of findings) {
    if (seededDefects.some((d) => findingMatchesDefect(f, d))) continue;
    extras += 1;
    const id = findingIdFn(artifact.id, f);
    if (adjudicationsByFindingId[id]) adjudicated += 1;
  }
  return { extras, adjudicated, pending: extras - adjudicated };
}

function sumCoverage(rows) {
  return rows.reduce(
    (acc, r) => ({ extras: acc.extras + r.extras, adjudicated: acc.adjudicated + r.adjudicated, pending: acc.pending + r.pending }),
    { extras: 0, adjudicated: 0, pending: 0 },
  );
}

// ───────────────────────────────────────────────────────────────────────────
// Orchestration — the only part that touches the model or the filesystem.
// Every dependency is injectable so tests can mock the runner and never call
// a live model.
// ───────────────────────────────────────────────────────────────────────────

/** Scores both arms of a single artifact under strict, span, and adjudicated
 * rules, and retains the raw surviving findings (needed by adjudicate.mjs to
 * rebuild the blind queue, and by rescoreResult() to re-score offline without
 * new model calls). Pure — no I/O, no model calls. */
function scoreArtifactBothArms(artifact, baselinePass, lensPass, adjudications) {
  const row = (findings) => ({
    strict: scoreArtifactPass(artifact, findings),
    span: scoreArtifactPassSpan(artifact, findings),
    adjudicated: scoreArtifactPassAdjudicated(artifact, findings, adjudications),
    adjudicationCoverage: countAdjudicationCoverage(artifact, findings, adjudications),
  });
  return {
    id: artifact.id,
    clean: !!artifact.clean,
    baseline: { ...row(baselinePass.findings), contractViolations: baselinePass.contractViolations, dropped: baselinePass.dropped, findings: baselinePass.findings },
    lens: { ...row(lensPass.findings), contractViolations: lensPass.contractViolations, dropped: lensPass.dropped, findings: lensPass.findings },
  };
}

/** Aggregates a fully-scored per_artifact array into the final result shape.
 * Shared by runEvalCorpus (after live model calls) and rescoreResult
 * (offline, re-scoring stored findings against a fresh adjudications file). */
function assembleEvalResult({ lensId, lensVersion, model, corpusVersion, artifactCount, limitApplied, perArtifact }) {
  const baselineStrictAgg = aggregateArtifactScores(perArtifact.map((r) => r.baseline.strict));
  const lensStrictAgg = aggregateArtifactScores(perArtifact.map((r) => r.lens.strict));
  const baselineSpanAgg = aggregateSpanScores(perArtifact.map((r) => r.baseline.span));
  const lensSpanAgg = aggregateSpanScores(perArtifact.map((r) => r.lens.span));
  const baselineAdjAgg = aggregateSpanScores(perArtifact.map((r) => r.baseline.adjudicated));
  const lensAdjAgg = aggregateSpanScores(perArtifact.map((r) => r.lens.adjudicated));
  const baselineViolations = perArtifact.reduce((s, r) => s + r.baseline.contractViolations, 0);
  const lensViolations = perArtifact.reduce((s, r) => s + r.lens.contractViolations, 0);
  const baselineDropped = perArtifact.reduce((s, r) => s + r.baseline.dropped, 0);
  const lensDropped = perArtifact.reduce((s, r) => s + r.lens.dropped, 0);
  const baselineCoverage = sumCoverage(perArtifact.map((r) => r.baseline.adjudicationCoverage));
  const lensCoverage = sumCoverage(perArtifact.map((r) => r.lens.adjudicationCoverage));

  const spanLift = computeLift(lensSpanAgg, baselineSpanAgg);
  const strictLift = computeLift(lensStrictAgg, baselineStrictAgg);
  const adjudicatedLift = computeLift(lensAdjAgg, baselineAdjAgg);
  // Provisional whenever ANY extra on either arm has no verdict yet — the
  // adjudicated lift is only a final answer once the queue is empty.
  const provisional = baselineCoverage.pending > 0 || lensCoverage.pending > 0;

  return {
    lens_id: lensId,
    lens_version: lensVersion,
    model,
    date: new Date().toISOString(),
    corpus_version: corpusVersion,
    artifact_count: artifactCount,
    limit_applied: limitApplied,
    // Top-level baseline/lens/lift carry the SPAN numbers (the corrected,
    // fair rule, UNADJUDICATED) — this is what governs pass/fail and
    // isUnproven(). strict/span/adjudicated sub-objects below always show
    // all three, so no number is ever hidden by a rule change.
    baseline: {
      ...baselineSpanAgg,
      strict: { ...baselineStrictAgg, contractViolations: baselineViolations, dropped: baselineDropped },
      span: { ...baselineSpanAgg, contractViolations: baselineViolations, dropped: baselineDropped },
      adjudicated: { ...baselineAdjAgg, contractViolations: baselineViolations, dropped: baselineDropped, coverage: baselineCoverage },
      contractViolations: baselineViolations,
      dropped: baselineDropped,
    },
    lens: {
      ...lensSpanAgg,
      strict: { ...lensStrictAgg, contractViolations: lensViolations, dropped: lensDropped },
      span: { ...lensSpanAgg, contractViolations: lensViolations, dropped: lensDropped },
      adjudicated: { ...lensAdjAgg, contractViolations: lensViolations, dropped: lensDropped, coverage: lensCoverage },
      contractViolations: lensViolations,
      dropped: lensDropped,
    },
    lift: { ...spanLift, strict: strictLift, span: spanLift, adjudicated: adjudicatedLift },
    // Extras adjudicated vs still pending, per arm — a lift computed while
    // pending > 0 is labelled provisional wherever it is printed.
    adjudication: { provisional, baseline: baselineCoverage, lens: lensCoverage },
    per_artifact: perArtifact,
  };
}

export async function runEvalCorpus(corpus, options = {}) {
  const {
    lensId = corpus.lens_id,
    model = DEFAULT_MODEL,
    limit = null,
    runModelFn = runModel,
    loadLensFn = loadLens,
    applyLensesFn = applyLenses,
    enforceContractFn = enforceContract,
    adjudications = {},
    baselineBrief = null,
  } = options;

  const lens = loadLensFn(lensId);
  const baselineLens = { id: 'baseline', finding_classes: [], evidence_standard: lens.evidence_standard };

  let artifacts = Array.isArray(corpus.artifacts) ? corpus.artifacts : [];
  if (typeof limit === 'number' && limit > 0) artifacts = artifacts.slice(0, limit);

  const perArtifact = [];
  for (const artifact of artifacts) {
    const baselinePrompt = buildBaselinePrompt(artifact, baselineBrief || undefined);
    const lensPrompt = buildLensPrompt(lens, artifact, applyLensesFn);

    const baselineRaw = await runModelFn(baselinePrompt, model);
    const lensRaw = await runModelFn(lensPrompt, model);

    const baselineParsed = parseModelJson(baselineRaw, `${artifact.id} baseline`);
    const lensParsed = parseModelJson(lensRaw, `${artifact.id} lens`);

    const baselineEnforced = enforceContractFn(
      baselineLens,
      { artifact_id: artifact.id, verdict: baselineParsed.verdict, findings: baselineParsed.findings },
      artifact.text,
    );
    const lensEnforced = enforceContractFn(
      lens,
      { artifact_id: artifact.id, verdict: lensParsed.verdict, findings: lensParsed.findings },
      artifact.text,
    );

    perArtifact.push(scoreArtifactBothArms(
      artifact,
      { findings: baselineEnforced.findings, contractViolations: baselineEnforced.violations.length, dropped: baselineEnforced.dropped },
      { findings: lensEnforced.findings, contractViolations: lensEnforced.violations.length, dropped: lensEnforced.dropped },
      adjudications,
    ));
  }

  const result = assembleEvalResult({
    lensId,
    lensVersion: lens.version,
    model,
    corpusVersion: corpus.version,
    artifactCount: artifacts.length,
    limitApplied: (typeof limit === 'number' && limit > 0) ? limit : null,
    perArtifact,
  });
  return baselineBrief ? { ...result, baseline_brief: baselineBrief } : result;
}

/** Re-scores an EXISTING result (its per_artifact[].{baseline,lens}.findings,
 * as persisted by runEvalCorpus) against a corpus and adjudications file,
 * with NO new model calls. This is the mechanism for "re-run scoring with
 * adjudications" — the model's raw output does not change when a human (or a
 * blind agent) adjudicates an extra, only how it is scored. strict/span
 * numbers recompute identically to the original run (they are pure functions
 * of the same findings); only `adjudicated` and `adjudication` can change. */
export function rescoreResult(prevResult, corpus, adjudications = {}) {
  const artifactsById = new Map((corpus.artifacts || []).map((a) => [a.id, a]));
  const perArtifact = (prevResult.per_artifact || []).map((row) => {
    const artifact = artifactsById.get(row.id);
    if (!artifact) throw new Error(`rescoreResult: artifact "${row.id}" not found in corpus`);
    return scoreArtifactBothArms(
      artifact,
      { findings: row.baseline?.findings || [], contractViolations: row.baseline?.contractViolations || 0, dropped: row.baseline?.dropped || 0 },
      { findings: row.lens?.findings || [], contractViolations: row.lens?.contractViolations || 0, dropped: row.lens?.dropped || 0 },
      adjudications,
    );
  });

  return assembleEvalResult({
    lensId: prevResult.lens_id,
    lensVersion: prevResult.lens_version,
    model: prevResult.model,
    corpusVersion: prevResult.corpus_version,
    artifactCount: prevResult.artifact_count,
    limitApplied: prevResult.limit_applied ?? null,
    perArtifact,
  });
}

// ───────────────────────────────────────────────────────────────────────────
// CLI
// ───────────────────────────────────────────────────────────────────────────

function fmtPct(n) {
  return `${(n * 100).toFixed(1)}%`;
}

function fmtClassAcc(n) {
  return n === null || n === undefined ? 'n/a' : fmtPct(n);
}

function printScoreBlock(label, baseline, lens, lift) {
  console.log(`-- ${label} --`);
  console.log('metric               baseline    lens        lift');
  const row = (name, b, l, d) =>
    console.log(`${name.padEnd(20)} ${fmtPct(b).padEnd(11)} ${fmtPct(l).padEnd(11)} ${d >= 0 ? '+' : ''}${fmtPct(d)}`);
  row('recall', baseline.recall, lens.recall, lift.recall);
  row('precision', baseline.precision, lens.precision, lift.precision);
  row('f1', baseline.f1, lens.f1, lift.f1);
}

function printTable(result) {
  console.log('');
  console.log(`=== QuoxLens eval: ${result.lens_id}@${result.lens_version} vs baseline (model=${result.model}) ===`);
  console.log(`artifacts: ${result.artifact_count}${result.limit_applied ? ` (--limit ${result.limit_applied})` : ''}`);
  console.log('');
  // Both rules, always shown side by side — see the file header for why.
  // strict = original per-finding rule, unpatched, kept so the previously
  // published number is never deleted. span = the fix (evidence-span
  // overlap, class-agnostic, same-span extras excluded).
  printScoreBlock('strict (original rule)', result.baseline.strict, result.lens.strict, result.lift.strict);
  console.log('');
  printScoreBlock('span (fixed rule)', result.baseline.span, result.lens.span, result.lift.span);
  console.log('');
  const adjLabel = result.adjudication.provisional
    ? 'span + blind adjudication (PROVISIONAL — pending extras still scored as false positive)'
    : 'span + blind adjudication';
  printScoreBlock(adjLabel, result.baseline.adjudicated, result.lens.adjudicated, result.lift.adjudicated);
  console.log(`extras adjudicated: baseline=${result.adjudication.baseline.adjudicated}/${result.adjudication.baseline.extras} (pending ${result.adjudication.baseline.pending})  lens=${result.adjudication.lens.adjudicated}/${result.adjudication.lens.extras} (pending ${result.adjudication.lens.pending})`);
  console.log('');
  console.log(`class_accuracy (span, of true positives): baseline=${fmtClassAcc(result.baseline.span.classAccuracy)}  lens=${fmtClassAcc(result.lens.span.classAccuracy)}`);
  console.log(`false positives (clean artifacts, span):  baseline=${result.baseline.span.cleanFalsePositives}  lens=${result.lens.span.cleanFalsePositives}`);
  console.log(`contract violations:                      baseline=${result.baseline.contractViolations}  lens=${result.lens.contractViolations}`);
  console.log(`dropped findings:                         baseline=${result.baseline.dropped}  lens=${result.lens.dropped}`);
  console.log('');
  // The span (fixed, UNADJUDICATED) rule governs the pass/fail gate — the
  // pessimistic reading is always the default, never the adjudicated one.
  if (result.lift.span.f1 > 0) {
    console.log(`[lensEval] LENS BEATS BASELINE (span) — f1 lift ${fmtPct(result.lift.span.f1)} (strict f1 lift ${fmtPct(result.lift.strict.f1)}, adjudicated f1 lift ${fmtPct(result.lift.adjudicated.f1)}${result.adjudication.provisional ? ', provisional' : ''})`);
  } else {
    console.log(`[lensEval] LENS DID NOT BEAT BASELINE (span) — f1 lift ${fmtPct(result.lift.span.f1)} (strict f1 lift ${fmtPct(result.lift.strict.f1)}, adjudicated f1 lift ${fmtPct(result.lift.adjudicated.f1)}${result.adjudication.provisional ? ', provisional' : ''})`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const opts = { limit: null, model: DEFAULT_MODEL, lensId: 'honesty-and-claims', rescore: null, adjudicationsPath: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--limit') opts.limit = Number(args[++i]);
    else if (args[i] === '--model') opts.model = args[++i];
    else if (args[i] === '--lens') opts.lensId = args[++i];
    else if (args[i] === '--rescore') opts.rescore = args[++i];
    else if (args[i] === '--adjudications') opts.adjudicationsPath = args[++i];
    else if (args[i] === '--corpus') opts.corpusPath = args[++i];
    else if (args[i] === '--out') opts.outPath = args[++i];
  }

  // --corpus runs a different corpus for the same Lens (e.g. a held-out set) and --out keeps it from overwriting results/.
  const corpusPath = opts.corpusPath || join(CORPUS_DIR, `${opts.lensId}.json`);
  const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));
  const adjudicationsPath = opts.adjudicationsPath || join(CORPUS_DIR, 'adjudications.json');
  const adjudications = loadAdjudicationsFile(adjudicationsPath);
  const adjudicationCount = Object.keys(adjudications).length;

  let result;
  let outPath;
  if (opts.rescore) {
    // Re-score an existing result's stored findings against corpus +
    // adjudications, with NO new model calls — the model's raw output does
    // not change when a finding gets adjudicated, only how it is scored.
    const rescorePath = opts.rescore;
    const prevResult = JSON.parse(readFileSync(rescorePath, 'utf8'));
    console.log(`[lensEval] rescoring ${rescorePath} against ${corpus.artifacts.length}-artifact corpus with ${adjudicationCount} adjudication(s) from ${adjudicationsPath}`);
    result = rescoreResult(prevResult, corpus, adjudications);
    outPath = rescorePath;
  } else {
    console.log(`[lensEval] lens="${opts.lensId}" model="${opts.model}" corpus=${corpus.artifacts.length} artifacts${opts.limit ? ` (limited to ${opts.limit})` : ''}${adjudicationCount ? ` (${adjudicationCount} adjudication(s) applied)` : ''}`);
    const briefPath = join(CORPUS_DIR, `${opts.lensId}.baseline.json`);
    const baselineBrief = existsSync(briefPath) ? JSON.parse(readFileSync(briefPath, 'utf8')).brief || null : null;
    if (baselineBrief) console.log(`[lensEval] baseline brief from ${briefPath}`);
    result = await runEvalCorpus(corpus, { lensId: opts.lensId, model: opts.model, limit: opts.limit, adjudications, baselineBrief });
    mkdirSync(RESULTS_DIR, { recursive: true });
    outPath = opts.outPath || join(RESULTS_DIR, `${opts.lensId}-${opts.model}.json`);
  }

  writeFileSync(outPath, JSON.stringify(result, null, 2));

  printTable(result);
  console.log(`\n[lensEval] wrote ${outPath}`);

  if (result.lift.f1 <= 0) process.exitCode = 1;
}

const isMain = (() => {
  try {
    return pathToFileURL(process.argv[1] || '').href === import.meta.url;
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((err) => {
    console.error('[lensEval] crashed:', err);
    process.exitCode = 1;
  });
}
