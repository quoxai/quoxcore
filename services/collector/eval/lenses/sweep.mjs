#!/usr/bin/env node
/**
 * sweep — QUOXLENS P4 sweep mode.
 *
 * The phase the owner actually asked for: point the honesty Lens at a set of
 * pages on a schedule and get told only what changed. Everything up through
 * P3 (lensComposer, lensContract, lensFindings) already exists; this file
 * wires them into a repeatable, scheduled run over a named set of targets
 * (a "sweep", defined in sweeps/<name>.json) instead of a one-off eval
 * corpus.
 *
 * Reuses runEval.mjs's buildLensPrompt/parseModelJson/runModel rather than
 * re-implementing prompt shape or model invocation — the output contract a
 * model is held to must not drift between the eval harness and the thing
 * that runs unattended against production pages.
 *
 * Safety posture: dry-run is the default. A sweep that fires unattended on a
 * schedule and silently spends money every week is exactly the failure mode
 * this module exists to prevent — the cost estimate is always computable and
 * always printed before a single model call happens.
 *
 * Consensus mode (`--runs N`): running a Lens once over unchanged content
 * measurably does not produce the same findings twice — model run-to-run
 * variance, not remediation, was what an earlier sweep's lifecycle reported
 * as "13 remediated, 13 new" between two runs over identical pages. `--runs`
 * puts the same content to the model N times and only a fingerprint reported
 * by at least `--min-agreement` (default majority) of those runs reaches the
 * lifecycle. N runs cost N times as much, and the dry-run estimate reflects
 * that before any call is made. Consensus reduced the noise entering the
 * lifecycle; the lifecycle itself no longer reads a disappearance as a fix
 * either, since `remediated` now requires a changed artifact hash and
 * everything else lands in `lapsed`.
 */

'use strict';

import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import * as cheerio from 'cheerio';
import { runModel, parseModelJson, buildLensPrompt } from './runEval.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// CJS libs, same interop pattern as runEval.mjs (see that file's header for why
// these are dependency-free CommonJS rather than ESM).
const { loadLens, applyLenses } = require('../../lib/lensComposer.js');
const { enforceContract, depthProfile } = require('../../lib/lensContract.js');
const { reconcile, summarise, STATES } = require('../../lib/lensFindings.js');
// SSRF guard already used by every other server-side fetch of a URL the
// collector does not fully control (see quoxchatToolExecutors.js). A sweep
// target list is owner-authored, not user input, but the guard costs nothing
// to apply and a typo'd internal URL in a sweep config should not be able to
// turn a scheduled job into an internal-network probe.
const { validateOutboundUrl } = require('../../lib/channels/baseDriver.js');

const SWEEPS_DIR = join(__dirname, 'sweeps');
const FINDINGS_ROOT = join(__dirname, 'findings');
const DEFAULT_MODEL = 'sonnet';

// ───────────────────────────────────────────────────────────────────────────
// Sweep config
// ───────────────────────────────────────────────────────────────────────────

/**
 * Load a named sweep definition from sweeps/<name>.json.
 *
 * A target is either a fetched URL (subject to the SSRF egress guard, for
 * pages already live somewhere) or a local file (subject to the root/path
 * containment in resolveTargetPath, for pages not yet published anywhere).
 * Exactly one of "url" / "path" must be set per target — neither, or both,
 * is a config error reported here at load time, not a target silently
 * skipped or scored as clean later.
 *
 * @param {string} name
 * @returns {{name: string, lens_id: string, depth?: string, budget?: object, root?: string, targets: Array<{id: string, url?: string, path?: string}>}}
 */
export function loadSweepConfig(name) {
  const path = join(SWEEPS_DIR, `${name}.json`);
  if (!existsSync(path)) {
    throw new Error(`loadSweepConfig: no sweep definition at sweeps/${name}.json`);
  }
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed.targets) || parsed.targets.length === 0) {
    throw new Error(`loadSweepConfig: sweep "${name}" declares no targets`);
  }

  const configErrors = [];
  let hasPathTarget = false;
  for (const t of parsed.targets) {
    const hasUrl = typeof t.url === 'string' && t.url.length > 0;
    const hasPath = typeof t.path === 'string' && t.path.length > 0;
    if (hasUrl && hasPath) {
      configErrors.push(`target "${t.id}": declares both "url" and "path", pick one`);
    } else if (!hasUrl && !hasPath) {
      configErrors.push(`target "${t.id}": declares neither "url" nor "path"`);
    } else if (hasPath) {
      hasPathTarget = true;
    }
  }
  if (hasPathTarget && !(typeof parsed.root === 'string' && parsed.root.length > 0)) {
    configErrors.push('sweep declares a "path" target but no "root" to resolve it against');
  }
  if (configErrors.length > 0) {
    throw new Error(`loadSweepConfig: sweep "${name}" has invalid target config:\n  ${configErrors.join('\n  ')}`);
  }

  return { name: parsed.name || name, ...parsed };
}

// ───────────────────────────────────────────────────────────────────────────
// Cost estimation — dry-run's entire job. Uses the lens's own depth profile
// (already the ceiling enforceContract/budgetGuard hold a live run to) as the
// per-target estimate rather than inventing a separate tokenizer: this is the
// same number the lens already promises not to exceed, so quoting it as the
// estimate is an honest upper bound, not a guess.
// ───────────────────────────────────────────────────────────────────────────

/**
 * Majority: more than half the runs must agree. `Math.ceil(N/2)` so 3 runs
 * needs 2, 4 runs needs 2 (a tie is not a majority... but ceil(4/2)=2, which
 * IS only half — deliberately still the floor here, since requiring 3-of-4
 * would make an even run count strictly harder to pass than the closest odd
 * count below it. Callers who want a strict majority on an even N should
 * pass --min-agreement explicitly.
 *
 * @param {number} runs
 * @returns {number}
 */
export function defaultMinAgreement(runs) {
  return Math.ceil(runs / 2);
}

/**
 * @param {object} lens - loaded lens (see lensComposer.loadLens)
 * @param {object} sweepConfig
 * @param {number} [runs] - consensus mode: N runs cost N times as much, so the
 *   estimate (and anything it feeds, like the budget check below) is
 *   multiplied by `runs` rather than quoting a single-run figure a
 *   `--runs 3` invocation would then exceed unannounced.
 * @returns {{depth: string, evidence_bar: string, runs: number, perTarget: Array, totals: {estimated_tokens: number, estimated_usd: number}, budget: object, overBudget: boolean}}
 */
export function estimateSweep(lens, sweepConfig, runs = 1) {
  const depth = sweepConfig.depth || 'standard';
  const profile = depthProfile(lens, depth);
  const runCount = Number.isInteger(runs) && runs > 0 ? runs : 1;

  const perTarget = sweepConfig.targets.map((t) => ({
    id: t.id,
    url: t.url || null,
    path: t.path || null,
    estimated_tokens: profile.max_tokens * runCount,
    estimated_usd: profile.max_usd * runCount,
  }));

  const totals = perTarget.reduce(
    (acc, t) => ({
      estimated_tokens: acc.estimated_tokens + t.estimated_tokens,
      estimated_usd: acc.estimated_usd + t.estimated_usd,
    }),
    { estimated_tokens: 0, estimated_usd: 0 },
  );

  const budget = sweepConfig.budget || {};
  const overBudget =
    (typeof budget.max_usd === 'number' && totals.estimated_usd > budget.max_usd) ||
    (typeof budget.max_tokens === 'number' && totals.estimated_tokens > budget.max_tokens);

  return { depth, evidence_bar: profile.evidence_bar, runs: runCount, perTarget, totals, budget, overBudget };
}

// ───────────────────────────────────────────────────────────────────────────
// Fetch + extract — the same plain-text view any reader/browser would get,
// scripts and styles stripped, evidence quotes kept checkable against it.
// This extraction is shared by fetched URLs AND local file targets below —
// a pre-publish HTML file gets exactly the same reduction a live fetch of
// that same file would get once it is published, so the Lens sees one
// consistent view regardless of which side of publish it is reviewing.
// ───────────────────────────────────────────────────────────────────────────

/**
 * Reduce raw HTML to the plain text a reader (or crawler) would see: scripts,
 * styles and markup gone, just the words.
 * @param {string} html
 * @returns {string}
 */
export function extractTextFromHtml(html) {
  const $ = cheerio.load(html);

  /* noscript is UNWRAPPED, not removed. On a client-rendered site the noscript
     block is often the only text served, and it is exactly what search engines and
     AI crawlers index. quox.ai is a live example: its SOC 2 claim and its agent
     count live ONLY in a noscript SEO fallback, invisible to a browser user but
     read by every crawler. Stripping it audits nothing and reports a clean page.

     This means one document has two views: the crawler view (here) and the rendered
     view a human sees, which can make different claims. Findings record which view
     they came from so the two never get confused. */
  $('noscript').each((_, el) => { $(el).replaceWith($(el).html() || ''); });
  $('script, style, template, svg, link, meta').remove();
  return $('body')
    .text()
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Fetch a target URL and strip it to the plain text a reader would see.
 * @param {string} url
 * @param {{fetchImpl?: Function, timeoutMs?: number}} [options]
 * @returns {Promise<string>}
 */
export async function fetchAndExtractTarget(url, options = {}) {
  const { fetchImpl = fetch, timeoutMs = 20000 } = options;

  const check = validateOutboundUrl(url);
  if (!check.valid) {
    throw new Error(`blocked by egress guard: ${check.error}`);
  }

  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'QuoxLens-Sweep/1.0 (+https://quox.ai)' },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }

  const html = await res.text();
  const text = extractTextFromHtml(html);
  if (!text) {
    throw new Error('extracted text is empty after stripping scripts/styles/markup');
  }
  return text;
}

// ───────────────────────────────────────────────────────────────────────────
// Local file targets — reviewing a page BEFORE it is published, which a
// fetch cannot do: a pre-publish page either doesn't exist on any host yet,
// or exists only on a private host the egress guard correctly refuses to
// reach. Reading a file the sweep config names is a different operation
// from fetching a URL, so it gets its own containment rather than routing
// around the guard.
// ───────────────────────────────────────────────────────────────────────────

// A promo page is a few hundred KB at most; this is a sanity ceiling against
// a misconfigured target pointing at something huge, not a real limit.
const MAX_PATH_TARGET_BYTES = 2 * 1024 * 1024;

/**
 * Resolve a sweep target's declared "path" against the sweep's declared
 * "root", refusing anything that escapes it: an absolute-path override,
 * "../" traversal, or a symlink that resolves outside root. This is the
 * whole point of the root/path split — an owner-authored sweep config still
 * cannot be typo'd or tricked into reading outside the directory it names.
 * @param {string} root
 * @param {string} relPath
 * @returns {string} the real, resolved, in-bounds file path
 */
export function resolveTargetPath(root, relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new Error('path target: empty or missing path');
  }
  if (isAbsolute(relPath)) {
    throw new Error(`path escapes root: "${relPath}" is an absolute path, expected relative to root`);
  }
  if (!existsSync(root)) {
    throw new Error(`sweep root does not exist: ${root}`);
  }
  const rootReal = realpathSync(root);
  const rootWithSep = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  const candidate = resolve(rootReal, relPath);
  if (candidate !== rootReal && !candidate.startsWith(rootWithSep)) {
    throw new Error(`path escapes root: "${relPath}" resolves outside ${rootReal}`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`path target not found: ${relPath}`);
  }
  // Resolves symlinks; a symlink inside root pointing outside it must still fail.
  const realTarget = realpathSync(candidate);
  if (realTarget !== rootReal && !realTarget.startsWith(rootWithSep)) {
    throw new Error(`path escapes root: "${relPath}" is a symlink resolving outside ${rootReal}`);
  }
  const stat = statSync(realTarget);
  if (!stat.isFile()) {
    throw new Error(`path target is not a regular file: ${relPath}`);
  }
  if (stat.size > MAX_PATH_TARGET_BYTES) {
    throw new Error(`path target exceeds size cap (${stat.size} bytes > ${MAX_PATH_TARGET_BYTES}): ${relPath}`);
  }
  return realTarget;
}

/**
 * Read a local file target and reduce it the same way a fetched page is:
 * HTML stripped to the reader/crawler text view, anything else read as
 * plain text. The content is UNTRUSTED once read — it reaches a model
 * prompt exactly like fetched HTML does, so the same prompt-injection
 * posture applies unchanged.
 * @param {{id: string, path: string}} target
 * @param {string} root
 * @returns {Promise<string>}
 */
export async function readAndExtractFileTarget(target, root) {
  const resolved = resolveTargetPath(root, target.path);
  const raw = readFileSync(resolved, 'utf8');
  const isHtml = /\.html?$/i.test(resolved);
  const text = isHtml ? extractTextFromHtml(raw) : raw.trim();
  if (!text) {
    throw new Error('extracted text is empty after stripping scripts/styles/markup');
  }
  return text;
}

// ───────────────────────────────────────────────────────────────────────────
// Consensus — running the same Lens N times against the SAME unchanged
// content surfaces the model's own run-to-run variance: two sweeps on an
// unmodified page produced 2 confirmed findings both runs agreed on, plus
// 13 that only one run reported and the reconciler then read as
// "remediated" (gone from the second run) or "new" (absent from the first).
// That was never remediation, it was noise reported as if it were signal.
//
// This aggregates by the SAME stable fingerprint lensContract.enforceContract
// already computes (lens id + artifact id + finding class + normalised
// location + first evidence quote) — no second identity scheme. A fingerprint
// reported in at least `minAgreement` of `runs` model calls is consensus and
// proceeds to the lifecycle; anything under that bar is real model output
// that did not reach agreement, and is reported (not dropped) so a reader can
// still see it.
// ───────────────────────────────────────────────────────────────────────────

/**
 * @param {Array<{findings: Array<object>}>} runResults - one enforceContract
 *   result per model run against the same artifact
 * @param {number} runs - how many runs were performed (== runResults.length)
 * @param {number} minAgreement - minimum number of runs a fingerprint must
 *   appear in to be treated as consensus
 * @returns {{ findings: Array<object>, belowThreshold: Array<object> }} both
 *   arrays hold raw findings (fingerprint/class/etc, same shape enforceContract
 *   produces) with an added `agreement: { seen, runs }`. `findings` is what
 *   consensus reached and is safe to feed to reconcile(); `belowThreshold`
 *   never reaches reconcile() and must still be surfaced, in the digest, not
 *   silently discarded.
 */
export function aggregateConsensus(runResults, runs, minAgreement) {
  const byFingerprint = new Map();

  for (const enforced of Array.isArray(runResults) ? runResults : []) {
    const runFindings = Array.isArray(enforced && enforced.findings) ? enforced.findings : [];
    for (const finding of runFindings) {
      if (!finding || !finding.fingerprint) continue;
      const existing = byFingerprint.get(finding.fingerprint);
      if (existing) {
        existing.seen += 1;
      } else {
        // First occurrence wins as the representative finding text — the
        // fingerprint already guarantees class/location/evidence-quote match
        // across occurrences, so only cosmetic fields (claim wording,
        // rationale) could differ, and picking any one run's copy is fine.
        byFingerprint.set(finding.fingerprint, { finding, seen: 1 });
      }
    }
  }

  const findings = [];
  const belowThreshold = [];

  for (const { finding, seen } of byFingerprint.values()) {
    const withAgreement = { ...finding, agreement: { seen, runs } };
    if (seen >= minAgreement) {
      findings.push(withAgreement);
    } else {
      belowThreshold.push(withAgreement);
    }
  }

  return { findings, belowThreshold };
}

// ───────────────────────────────────────────────────────────────────────────
// Persistence — findings/<sweep>/<target-slug>.json. Deliberately not reusing
// lensFindings.loadFindings/saveFindings: those key by a single flat "scope"
// string with no subdirectory, and a sweep needs one file per target nested
// under the sweep name. The lifecycle records themselves are still produced
// by lensFindings.reconcile/summarise unchanged — this is I/O only.
// ───────────────────────────────────────────────────────────────────────────

/**
 * @param {string} sweepName
 * @param {string} targetId
 * @returns {Array<object>} lifecycle records from the previous run, or [] on first run
 */
export function loadSweepFindings(sweepName, targetId) {
  return loadSweepFindingsAt(FINDINGS_ROOT, sweepName, targetId);
}

/**
 * Same as loadSweepFindings, against an explicit findings root. QINTEL 2b:
 * the platform owner org keeps FINDINGS_ROOT (the legacy layout); every
 * other org's findings live under FINDINGS_ROOT/orgs/<org_id>, and the
 * collector route resolves which root a caller may touch before calling this.
 *
 * @param {string} root
 * @param {string} sweepName
 * @param {string} targetId
 * @returns {Array<object>}
 */
export function loadSweepFindingsAt(root, sweepName, targetId) {
  const path = join(root, sweepName, `${targetId}.json`);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(parsed.findings) ? parsed.findings : [];
  } catch {
    // A corrupted findings file must not crash a scheduled sweep or silently
    // wipe history; treat as "no prior state" and let this run re-establish it.
    return [];
  }
}

/**
 * @param {string} sweepName
 * @param {string} targetId
 * @param {Array<object>} findings - merged lifecycle records from reconcile()
 * @param {{url?: string, verdict?: object|null, artifactText?: string, lastRun?: string}} [meta]
 * @returns {object} the persisted record
 */
export function saveSweepFindings(sweepName, targetId, findings, meta = {}) {
  return saveSweepFindingsAt(FINDINGS_ROOT, sweepName, targetId, findings, meta);
}

/**
 * Same as saveSweepFindings, against an explicit findings root (see
 * loadSweepFindingsAt). The caller owns containment: this writes exactly
 * root/<sweep>/<target>.json.
 *
 * @param {string} root
 * @param {string} sweepName
 * @param {string} targetId
 * @param {Array<object>} findings
 * @param {{url?: string, verdict?: object|null, artifactText?: string, lastRun?: string}} [meta]
 * @returns {object} the persisted record
 */
export function saveSweepFindingsAt(root, sweepName, targetId, findings, meta = {}) {
  const path = join(root, sweepName, `${targetId}.json`);
  mkdirSync(dirname(path), { recursive: true });
  const record = {
    sweep: sweepName,
    target: targetId,
    url: meta.url || null,
    lastRun: meta.lastRun || new Date().toISOString(),
    verdict: meta.verdict || null,
    // Kept alongside the findings, not just referenced, so a finding's
    // evidence quote can be re-checked against the artifact later without
    // needing the page to still say the same thing (or exist at all).
    artifactText: meta.artifactText || '',
    findings,
  };
  writeFileSync(path, JSON.stringify(record, null, 2));
  return record;
}

// ───────────────────────────────────────────────────────────────────────────
// Digest — leads with needsAttention (new + regressed + expired acceptances),
// never re-lists confirmed findings. Re-reporting known problems every run is
// what makes a sweep get ignored.
// ───────────────────────────────────────────────────────────────────────────

function needsAttention(record, now) {
  if (record.state === 'new' || record.state === 'regressed') return true;
  // `lapsed` is deliberately absent from this list: a finding that simply
  // was not reported again is an open question, not an alarm. It is counted
  // and printed separately by printDigest so it can never be mistaken for a
  // repair, nor silently dropped.
  if (record.state === 'accepted-risk') {
    const active = !!(record.acceptance && record.acceptance.until && new Date(record.acceptance.until).getTime() > new Date(now).getTime());
    return !active; // lapsed exemption needs a human again
  }
  return false;
}

/**
 * @param {string} sweepName
 * @param {Array<{id: string, url: string, findings: Array<object>, belowThreshold?: Array<object>}>} results - one entry per successfully-swept target
 * @param {Array<{id: string, url: string, error: string}>} failedTargets
 * @param {string} now
 * @param {{runs?: number, minAgreement?: number}} [consensus] - run count and
 *   agreement threshold this sweep was invoked with. Always stamped onto the
 *   digest (defaulting to a single, unanimous run) so a reader can never
 *   mistake a single-run sweep for a consensus one just because a digest
 *   happens to look similar.
 * @returns {object}
 */
export function buildDigest(sweepName, results, failedTargets, now, consensus = {}) {
  const runs = consensus.runs || 1;
  const minAgreement = consensus.minAgreement || 1;
  const counts = STATES.reduce((acc, s) => ({ ...acc, [s]: 0 }), {});
  const attention = [];
  const lapsed = [];
  const belowThreshold = [];
  let total = 0;

  for (const target of results) {
    for (const record of target.findings) {
      total += 1;
      if (Object.prototype.hasOwnProperty.call(counts, record.state)) counts[record.state] += 1;
      // Listed in full, not just counted. A lapsed finding is one this run
      // could not speak to either way, and the failure mode being fixed
      // here is precisely that such findings used to be reported as fixed.
      if (record.state === 'lapsed') {
        lapsed.push({
          target: target.id,
          url: target.url || target.path,
          fingerprint: record.fingerprint,
          state: record.state,
          class: record.finding.class,
          severity: record.finding.severity,
          claim: record.finding.claim,
          location: record.finding.location,
          lastSeen: record.lastSeen || null,
        });
      }
      if (needsAttention(record, now)) {
        attention.push({
          target: target.id,
          url: target.url || target.path,
          fingerprint: record.fingerprint,
          state: record.state,
          class: record.finding.class,
          severity: record.finding.severity,
          claim: record.finding.claim,
          location: record.finding.location,
          agreement: record.finding.agreement || null,
        });
      }
    }

    // Below-agreement findings never reached reconcile(), so they have no
    // lifecycle state — surfaced here, separately, precisely so run-to-run
    // model variance cannot be silently dropped the way it was before
    // consensus mode existed.
    for (const bt of target.belowThreshold || []) {
      belowThreshold.push({
        target: target.id,
        url: target.url || target.path,
        fingerprint: bt.fingerprint,
        class: bt.class,
        severity: bt.severity,
        claim: bt.claim,
        location: bt.location,
        agreement: bt.agreement,
      });
    }
  }

  return {
    sweep: sweepName,
    generatedAt: now,
    runs,
    minAgreement,
    targetsSwept: results.length,
    targetsFailed: failedTargets.length,
    total,
    counts,
    needsAttention: attention,
    lapsed,
    belowAgreementThreshold: belowThreshold,
    failedTargets: failedTargets.map((f) => ({ id: f.id, url: f.url || f.path, error: f.error })),
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Orchestration — every dependency injectable so tests never fetch a real
// page, call a real model, or touch the real findings/ directory.
// ───────────────────────────────────────────────────────────────────────────

/**
 * Run a sweep for real: fetch each target, apply the lens (N times, in
 * consensus mode), enforce the contract, reconcile against the previous run,
 * persist, and build a digest. A target whose fetch fails is recorded in
 * failedTargets and is NOT reconciled — reconciling a fetch failure as "zero
 * findings" would read as "everything got fixed", which is a worse lie than
 * just not knowing.
 *
 * Consensus mode (`runs > 1`): the SAME fetched/read content is put to the
 * model `runs` times, and only fingerprints reported by at least
 * `minAgreement` of those runs are treated as real findings and fed to
 * reconcile(). This is upstream filtering of which findings the model
 * chooses to report on a given call — it changes nothing about
 * lensFindings.reconcile()'s state machine or lensContract's fingerprint.
 *
 * @param {object} sweepConfig - see loadSweepConfig
 * @param {object} [options]
 * @param {number} [options.runs] - how many times to run the Lens per
 *   target in this invocation. Default 1 — existing single-run behaviour is
 *   unchanged when omitted.
 * @param {number} [options.minAgreement] - minimum number of runs a
 *   fingerprint must appear in to count as consensus. Default: majority,
 *   `Math.ceil(runs / 2)`.
 * @returns {Promise<{sweep: string, model: string, depth: string, runs: number, minAgreement: number, results: Array, failedTargets: Array, digest: object}>}
 */
export async function runSweepLive(sweepConfig, options = {}) {
  const {
    model = DEFAULT_MODEL,
    loadLensFn = loadLens,
    applyLensesFn = applyLenses,
    fetchFn = fetchAndExtractTarget,
    readFileFn = readAndExtractFileTarget,
    runModelFn = runModel,
    parseModelJsonFn = parseModelJson,
    buildLensPromptFn = buildLensPrompt,
    enforceContractFn = enforceContract,
    reconcileFn = reconcile,
    summariseFn = summarise,
    loadFindingsFn = loadSweepFindings,
    saveFindingsFn = saveSweepFindings,
    targetIds = null, // optional allowlist, e.g. ['homepage'] for a single-target run
    now = new Date().toISOString(),
    runs = 1,
    minAgreement,
  } = options;

  const runCount = Number.isInteger(runs) && runs > 0 ? runs : 1;
  const agreementThreshold = Number.isInteger(minAgreement) && minAgreement > 0
    ? minAgreement
    : defaultMinAgreement(runCount);

  const lens = loadLensFn(sweepConfig.lens_id);
  const depth = sweepConfig.depth || 'standard';
  const targets = Array.isArray(targetIds)
    ? sweepConfig.targets.filter((t) => targetIds.includes(t.id))
    : sweepConfig.targets;

  const results = [];
  const failedTargets = [];

  for (const target of targets) {
    let text;
    try {
      // A "path" target is reviewed off disk (pre-publish); a "url" target is
      // fetched (already live somewhere). loadSweepConfig already guarantees
      // exactly one of the two is set, per target. Fetched/read ONCE even in
      // consensus mode — consensus is about the model's run-to-run reporting
      // variance on unchanged content, not about re-fetching a page that
      // might have genuinely changed mid-sweep.
      text = target.path
        ? await readFileFn(target, sweepConfig.root)
        : await fetchFn(target.url);
    } catch (err) {
      failedTargets.push({ id: target.id, url: target.url || null, path: target.path || null, error: String((err && err.message) || err) });
      continue;
    }

    const label = target.url || target.path;
    const artifact = { id: target.id, title: label, text };
    const prompt = buildLensPromptFn(lens, artifact, applyLensesFn);

    const runResults = [];
    for (let i = 0; i < runCount; i++) {
      const raw = await runModelFn(prompt, model);
      const parsed = parseModelJsonFn(raw, target.id);
      runResults.push(enforceContractFn(
        lens,
        { artifact_id: target.id, verdict: parsed.verdict, findings: parsed.findings },
        text,
      ));
    }

    // Single-run path is a straight pass-through of enforceContract's output
    // — no agreement metadata invented for a run count where "agreement"
    // between runs is meaningless. This keeps `runs: 1` byte-for-byte
    // identical to pre-consensus behaviour.
    let currentFindings;
    let belowThreshold = [];
    let verdict;
    let violations;
    let droppedCount;

    if (runCount <= 1) {
      const [enforced] = runResults;
      currentFindings = enforced.findings;
      verdict = enforced.verdict;
      violations = enforced.violations;
      droppedCount = enforced.dropped;
    } else {
      const consensus = aggregateConsensus(runResults, runCount, agreementThreshold);
      currentFindings = consensus.findings;
      belowThreshold = consensus.belowThreshold;
      // No single "the" verdict across N runs; the last run's is reported
      // alongside the findings, same as any other per-run field that isn't
      // fingerprint-aggregated.
      verdict = runResults[runResults.length - 1].verdict;
      violations = runResults.flatMap((r) => r.violations);
      droppedCount = runResults.reduce((sum, r) => sum + r.dropped, 0);
    }

    const previous = loadFindingsFn(sweepConfig.name, target.id);
    // The artifact text goes in with the findings so reconcile() can tell a
    // finding that disappeared because the page was fixed from one that
    // disappeared because the model did not mention it this time. Without
    // it every disappearance is unknown and lands in `lapsed`.
    const merged = reconcileFn(previous, currentFindings, now, { artifactText: text });
    saveFindingsFn(sweepConfig.name, target.id, merged, {
      url: target.url || target.path,
      verdict,
      artifactText: text,
      lastRun: now,
    });

    results.push({
      id: target.id,
      url: target.url || null,
      path: target.path || null,
      findings: merged,
      verdict,
      violations,
      droppedCount,
      belowThreshold,
      summary: summariseFn(merged, now),
    });
  }

  const digest = buildDigest(sweepConfig.name, results, failedTargets, now, { runs: runCount, minAgreement: agreementThreshold });
  return { sweep: sweepConfig.name, model, depth, runs: runCount, minAgreement: agreementThreshold, results, failedTargets, digest };
}

// ───────────────────────────────────────────────────────────────────────────
// CLI
// ───────────────────────────────────────────────────────────────────────────

function fmtUsd(n) {
  return `$${n.toFixed(4)}`;
}

function printDryRun(sweepConfig, estimate) {
  console.log('');
  console.log(`=== QuoxLens sweep (DRY RUN — no model calls) ===`);
  console.log(`sweep: ${sweepConfig.name}   lens: ${sweepConfig.lens_id}   depth: ${estimate.depth} (evidence_bar=${estimate.evidence_bar})`);
  console.log(
    estimate.runs > 1
      ? `runs: ${estimate.runs} (consensus mode — cost below is ${estimate.runs}x a single run)`
      : `runs: ${estimate.runs} (single run, no consensus)`,
  );
  console.log('');
  console.log('target'.padEnd(28) + 'url / path'.padEnd(52) + 'est. tokens'.padEnd(14) + 'est. cost');
  for (const t of estimate.perTarget) {
    const label = t.url || t.path || '';
    console.log(t.id.padEnd(28) + label.padEnd(52) + String(t.estimated_tokens).padEnd(14) + fmtUsd(t.estimated_usd));
  }
  console.log('');
  console.log(`totals: ${estimate.perTarget.length} target(s), ${estimate.totals.estimated_tokens} tokens, ${fmtUsd(estimate.totals.estimated_usd)}`);
  if (estimate.budget && (estimate.budget.max_usd !== undefined || estimate.budget.max_tokens !== undefined)) {
    console.log(`configured budget: ${estimate.budget.max_usd !== undefined ? fmtUsd(estimate.budget.max_usd) : 'n/a'} / ${estimate.budget.max_tokens !== undefined ? `${estimate.budget.max_tokens} tokens` : 'n/a'}`);
    if (estimate.overBudget) console.log('[sweep] WARNING: estimated total exceeds the configured budget');
  }
  console.log('');
  console.log('[sweep] this was a dry run: no pages were fetched, no model was called. Pass --live to fire it for real.');
}

function printDigest(result) {
  const { digest } = result;
  console.log('');
  console.log(`=== QuoxLens sweep: ${digest.sweep} (model=${result.model}, depth=${result.depth}) ===`);
  // Stated plainly on every digest so a reader can never mistake a
  // single-run sweep for a consensus one — the run count and the threshold
  // a finding had to clear to be trusted are not implied, they are printed.
  console.log(
    digest.runs > 1
      ? `runs: ${digest.runs}   min-agreement: ${digest.minAgreement} (a finding needed ${digest.minAgreement} of ${digest.runs} runs to be trusted)`
      : `runs: ${digest.runs} (single run — no consensus, this digest is one model call's opinion)`,
  );
  console.log(`swept ${digest.targetsSwept} target(s), ${digest.targetsFailed} failed, ${digest.total} finding(s) tracked`);
  console.log('');
  if (digest.needsAttention.length === 0) {
    console.log('needsAttention: none — nothing new, nothing regressed, no expired acceptance.');
  } else {
    console.log(`needsAttention (${digest.needsAttention.length}):`);
    for (const f of digest.needsAttention) {
      const agreement = f.agreement ? ` [agreement ${f.agreement.seen}/${f.agreement.runs}]` : '';
      console.log(`  [${f.state}]${agreement} ${f.target} — ${f.class} (${f.severity}): ${f.claim}`);
      console.log(`      ${f.location}  ${f.url}`);
    }
  }
  console.log('');
  console.log(
    `other states — confirmed: ${digest.counts.confirmed}  accepted-risk: ${digest.counts['accepted-risk']}  ` +
      `remediated: ${digest.counts.remediated} (artifact provably changed)  lapsed: ${digest.counts.lapsed} (not reported this run, artifact unchanged or unknown)`,
  );
  if (digest.lapsed && digest.lapsed.length > 0) {
    console.log('');
    console.log(
      `lapsed (${digest.lapsed.length}) — NOT reported this run, and the artifact did not demonstrably change, ` +
        `so this is NOT a claim that anything was fixed:`,
    );
    for (const f of digest.lapsed) {
      console.log(`  ${f.target} — ${f.class} (${f.severity}): ${f.claim}`);
      console.log(`      ${f.location}  ${f.url}  last seen ${f.lastSeen || 'unknown'}`);
    }
  }
  if (digest.belowAgreementThreshold && digest.belowAgreementThreshold.length > 0) {
    console.log('');
    console.log(
      `below agreement threshold (${digest.belowAgreementThreshold.length}) — reported by SOME but not enough runs, ` +
        `NOT persisted, NOT part of the lifecycle above; shown so model variance is never mistaken for silence:`,
    );
    for (const f of digest.belowAgreementThreshold) {
      console.log(`  [${f.agreement.seen}/${f.agreement.runs}] ${f.target} — ${f.class} (${f.severity}): ${f.claim}`);
      console.log(`      ${f.location}  ${f.url}`);
    }
  }
  if (digest.failedTargets.length > 0) {
    console.log('');
    console.log(`failed targets (${digest.failedTargets.length}) — reported broken, NOT silently scored as zero findings:`);
    for (const f of digest.failedTargets) console.log(`  ${f.id} (${f.url}): ${f.error}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const opts = { sweepName: 'website', live: false, json: false, model: DEFAULT_MODEL, target: null, runs: 1, minAgreement: null };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--live') opts.live = true;
    else if (args[i] === '--dry-run') opts.live = false;
    else if (args[i] === '--json') opts.json = true;
    else if (args[i] === '--model') opts.model = args[++i];
    else if (args[i] === '--target') opts.target = args[++i];
    else if (args[i] === '--runs') opts.runs = parseInt(args[++i], 10);
    else if (args[i] === '--min-agreement') opts.minAgreement = parseInt(args[++i], 10);
    else positional.push(args[i]);
  }
  if (positional[0]) opts.sweepName = positional[0];

  const runs = Number.isInteger(opts.runs) && opts.runs > 0 ? opts.runs : 1;
  const minAgreement = Number.isInteger(opts.minAgreement) && opts.minAgreement > 0
    ? opts.minAgreement
    : defaultMinAgreement(runs);

  const sweepConfig = loadSweepConfig(opts.sweepName);

  if (!opts.live) {
    // Safe default posture: print the plan and its cost, make no calls.
    const lens = loadLens(sweepConfig.lens_id);
    const estimate = estimateSweep(lens, sweepConfig, runs);
    if (opts.json) {
      console.log(JSON.stringify({ mode: 'dry-run', sweep: sweepConfig.name, lens_id: sweepConfig.lens_id, minAgreement, estimate }, null, 2));
    } else {
      printDryRun(sweepConfig, estimate);
    }
    return;
  }

  const targetIds = opts.target ? [opts.target] : null;
  const result = await runSweepLive(sweepConfig, { model: opts.model, targetIds, runs, minAgreement });

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printDigest(result);
  }

  if (result.digest.needsAttention.length > 0) process.exitCode = 1;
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
    console.error('[sweep] crashed:', err);
    process.exitCode = 1;
  });
}
