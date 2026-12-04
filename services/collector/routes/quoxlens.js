/**
 * quoxlens — QUOXLENS-UI P0: read-only routes for the dashboard surface.
 *
 * QuoxLens has six built phases of engine (lensComposer, lensContract,
 * unprovenGate, lensFindings, lensPanel, lensEvidence) and, until this
 * route file, no way for the owner to see any of it from the dashboard.
 * This is the read seam only: no route here applies a Lens, mutates a
 * finding's lifecycle, or writes to disk. That is a separate, later phase.
 *
 * Mounted at /api/v1/lens (see server.js), behind requireServiceOrUserAuth()
 * at the mount site, same pattern as routes/agentContracts.js.
 *
 * Data sources, all filesystem, all already produced by the engine phases:
 *   - src/config/lenses/<category>/<id>/LENS.md   — lensComposer.loadLens()
 *   - eval/lenses/unprovenGate.mjs                — isUnproven() ground truth
 *   - eval/lenses/results/<lensId>-<model>.json   — runEval.mjs output
 *   - eval/lenses/findings/<sweep>/<target>.json  — sweep.mjs output (NOT
 *     lensFindings.js's own loadFindings/saveFindings shape — sweep.mjs's own
 *     header explains why it keeps a separate on-disk shape; see sweep.mjs
 *     "Persistence" section).
 *
 * Honesty note (the reason this route file exists): a Lens with no measured
 * lift, or a negative one, must say so. isUnproven() is the single source of
 * truth this file defers to rather than re-deriving the answer — see
 * unprovenGate.mjs's own header.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Router } = require('express');
const { loadLens } = require('../lib/lensComposer.js');
const { STATES, summarise, accept, SEED_FINDINGS_DIR, durableFindingsDir } = require('../lib/lensFindings.js');
const { runPanel, findingTopicKey, sumModelUsage } = require('../lib/lensPanel.js');
const { depthProfile, budgetGuard } = require('../lib/lensContract.js');
const { buildLensEnvelope, buildVoltBundle, attachProvenance } = require('../lib/lensEvidence.js');

const router = Router();

/**
 * Locate src/config/lenses regardless of repo checkout vs container image —
 * duplicated from lensComposer.js's resolveLensRoot() rather than exported
 * from it, matching this codebase's existing convention (lensEvidence.js,
 * lensPanel.js each keep their own tiny copy of normalizeForMatch for the
 * same reason: this is five lines, not worth a new inter-module dependency).
 */
function resolveLensRoot() {
  const candidates = [
    path.join(__dirname, '..', '..', '..', 'src', 'config', 'lenses'), // repo checkout
    path.join(__dirname, '..', 'src', 'config', 'lenses'),             // container image
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

const LENS_ROOT = resolveLensRoot();
const RESULTS_DIR = path.join(__dirname, '..', 'eval', 'lenses', 'results');
// QINTEL (ROADY 2026-11-27): findings have two roots with the same layout.
// Writes ALWAYS go to the durable root (lensFindings.durableFindingsDir(),
// QUOXLENS_FINDINGS_DIR, default /var/lib/quox/lens-findings on the
// collector-data volume). Reads take the durable copy first and fall back to
// the image-baked seed (SEED_FINDINGS_DIR = eval/lenses/findings), so shipped
// seed findings still show and a durable accept-risk wins over the seed copy.
// FINDINGS_DIR below is the seed root; nothing at runtime writes to it.
const FINDINGS_DIR = SEED_FINDINGS_DIR;
// QINTEL 2b: every non-owner org's sweep findings live under <root>/orgs/<org_id>/.
const ORG_FINDINGS_DIRNAME = 'orgs';

/** The owner org's findings scope: durable root for writes and first reads, seed root as the read fallback. */
function ownerFindingsScope() {
  return { root: durableFindingsDir(), seedRoot: FINDINGS_DIR, legacy: true };
}

// ─────────────────────────────────────────────────────────────────────────
// Org scope for findings (QINTEL Phase 2b / QUOXLENS phase 20).
//
// House lenses and eval results are platform-level and readable by every org.
// Findings are produced FROM an artifact and belong to one org:
//   - the platform owner org (resolveQuoxplanOwnerOrgId, the same instance
//     setting QuoxPlan and DoneEngine use) keeps the legacy layout,
//     <root>/<sweep>/<target>.json, so nothing already on disk moves;
//   - every other org reads and writes <root>/orgs/<org_id>/... only.
// (<root> = the durable root for writes; reads also fall back to the seed root.)
// An unresolvable owner org fails closed: the legacy root is then nobody's.
// A caller with no org (user token without org_id, service key without
// x-org-id) is refused. The org never comes from the request body.
// ─────────────────────────────────────────────────────────────────────────
const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

async function defaultOwnerOrgResolver() {
  // Lazy require: quoxplanTools pulls in the inbox minting chain, which the
  // read routes have no other need for at module load.
  return require('../lib/quoxplanTools.js').resolveQuoxplanOwnerOrgId();
}
let _resolveOwnerOrgId = defaultOwnerOrgResolver;

/** Wire a different owner-org resolver (tests; null restores the default). */
function setOwnerOrgResolver(fn) {
  _resolveOwnerOrgId = typeof fn === 'function' ? fn : defaultOwnerOrgResolver;
}

/** The caller's org: the user token's org_id, or x-org-id for a trusted service caller. Null if absent or not a plain id. */
function callerOrgId(req) {
  let orgId = null;
  if (req.user && req.user.org_id) {
    orgId = req.user.org_id;
  } else if (req.service === true) {
    const header = req.headers && req.headers['x-org-id'];
    if (typeof header === 'string') orgId = header.trim();
  }
  return typeof orgId === 'string' && ORG_ID_RE.test(orgId) ? orgId : null;
}

/**
 * The findings root this caller may read and write, or null when the caller
 * has no usable org. `legacy` is true only for the resolved owner org.
 */
async function resolveCallerFindingsRoot(req) {
  const orgId = callerOrgId(req);
  if (!orgId) return null;
  let ownerOrg = null;
  try {
    ownerOrg = (await _resolveOwnerOrgId()) || null;
  } catch {
    ownerOrg = null; // fail closed: the legacy root is shown to nobody
  }
  if (ownerOrg && orgId === ownerOrg) return { orgId, ...ownerFindingsScope() };
  return {
    orgId,
    root: path.join(durableFindingsDir(), ORG_FINDINGS_DIRNAME, orgId),
    seedRoot: path.join(FINDINGS_DIR, ORG_FINDINGS_DIRNAME, orgId),
    legacy: false,
  };
}

function refuseNoOrg(res) {
  res.status(403).json({
    error: 'org_required',
    detail: 'QuoxLens findings belong to an organisation: this call carried no organisation, so it was refused before reading any findings.',
  });
}

/**
 * Validate a findings path made of caller-supplied segments. Each segment is
 * a plain name ([A-Za-z0-9._-], never "." or ".."); in the legacy root the
 * first segment may not be the orgs/ directory, which holds other orgs.
 */
function validScopeSegments(segments, scope) {
  if (!Array.isArray(segments) || segments.length === 0) return false;
  if (!segments.every((seg) => typeof seg === 'string' && SEGMENT_RE.test(seg) && seg !== '.' && seg !== '..')) return false;
  if (scope.legacy && segments[0] === ORG_FINDINGS_DIRNAME) return false;
  return true;
}

// ─────────────────────────────────────────────────────────────────────────
// Dependency injection — same pattern as lib/actionToolHandlers.js's
// setAuditFn(): server.js owns storeAuditEnvelope() (the AEE/WARD choke
// point) and the real voltEmitter (the AEE/WARD choke point for VOLT run
// events), and this router cannot construct either itself without either
// duplicating server.js's DB wiring here or importing server.js (circular).
// Both default to safe no-ops so the read-only routes above keep working
// with zero wiring, and so unit tests never touch a real DB/WARD chain
// unless they explicitly inject a spy.
// ─────────────────────────────────────────────────────────────────────────
let _storeAuditEnvelope = () => {};
let _voltEmitter = null;
// Injectable model runner for POST /apply, purely for tests — production
// code never calls this setter, so runPanel falls back to its own
// defaultRunModel (the real `claude` CLI). See lensPanel.js's runModelFn.
let _runModelFn = null;

/** Wire in server.js's storeAuditEnvelope. Call once at startup. */
function setAuditFn(fn) {
  if (typeof fn === 'function') _storeAuditEnvelope = fn;
}

/** Wire in server.js's real voltEmitter (see lib/voltEmitter.js createVoltEmitter). */
function setVoltEmitter(emitter) {
  _voltEmitter = emitter && typeof emitter.startRun === 'function' ? emitter : null;
}

/** Test-only: inject a fake (prompt, model) => string in place of the real claude CLI call. */
function setRunModelFn(fn) {
  _runModelFn = typeof fn === 'function' ? fn : null;
}

/** <prefix>_<base36 timestamp>_<random> — the stable id for one apply (or,
 * with prefix "LENS_ACCEPT", one accept-risk decision), used as both the
 * AEE envelope's corr and the VOLT run's corr so a single fetch of GET
 * /aee/conversation/:corr/bundle (server.js, already used by QuoxSignal's
 * own evidence trail — see EvidenceTrail.jsx there) reunites the envelope
 * and the bundle for this exact application. */
function generateApplicationId(prefix = 'LENS_APPLY') {
  const timestamp = Date.now().toString(36);
  const random = crypto.randomBytes(4).toString('hex');
  return `${prefix}_${timestamp}_${random}`.toUpperCase();
}

// Cached at require time — dynamic import() of unprovenGate.mjs's ESM module
// from this CommonJS router, resolved once and reused (Node caches ES module
// resolution by URL anyway; this just avoids re-awaiting the import() call
// on every request).
let isUnprovenPromise = null;
let isUnprovenOverride = null;
/** Test seam (like setRunModelFn): replace isUnproven() so the unproven-lens refusal stays testable when every house
 *  Lens is proven. null restores the real gate. */
function setIsUnprovenFn(fn) {
  isUnprovenOverride = typeof fn === 'function' ? fn : null;
}
function getIsUnproven() {
  if (isUnprovenOverride) return Promise.resolve(isUnprovenOverride);
  if (!isUnprovenPromise) {
    isUnprovenPromise = import('../eval/lenses/unprovenGate.mjs').then((mod) => mod.isUnproven);
  }
  return isUnprovenPromise;
}

// Same lazy-dynamic-import pattern as getIsUnproven() above, for the same
// reason: sweep.mjs is ESM and this router is CommonJS. saveSweepFindings is
// sweep.mjs's own exported write helper for findings/<sweep>/<target>.json —
// reused here rather than re-implemented so POST /findings/:sweep/:target/
// accept-risk below writes through the exact same persistence a live sweep
// run does, never a second on-disk shape.
let sweepPersistencePromise = null;
function getSweepPersistence() {
  if (!sweepPersistencePromise) {
    sweepPersistencePromise = import('../eval/lenses/sweep.mjs').then((mod) => ({
      saveSweepFindingsAt: mod.saveSweepFindingsAt,
    }));
  }
  return sweepPersistencePromise;
}

/**
 * Every {id, category} pair under LENS_ROOT that has a LENS.md — the full
 * roster QuoxLens can currently apply (or, for most of them today, cannot
 * yet claim to have proven).
 *
 * @returns {Array<{id: string, category: string}>}
 */
function listLensIds() {
  if (!fs.existsSync(LENS_ROOT)) return [];
  const out = [];
  let categories;
  try {
    categories = fs.readdirSync(LENS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }
  for (const category of categories) {
    const categoryDir = path.join(LENS_ROOT, category.name);
    let lensDirs;
    try {
      lensDirs = fs.readdirSync(categoryDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }
    for (const lensDir of lensDirs) {
      if (fs.existsSync(path.join(categoryDir, lensDir.name, 'LENS.md'))) {
        out.push({ id: lensDir.name, category: category.name });
      }
    }
  }
  return out;
}

/**
 * Every eval result file on disk, newest first. Trims `per_artifact` (the
 * heaviest field — full per-artifact transcripts) from the listing shape;
 * `getResultDetail` below returns it in full for a single result.
 *
 * @returns {Array<object>}
 */
function listResultFiles() {
  if (!fs.existsSync(RESULTS_DIR)) return [];
  let files;
  try {
    files = fs.readdirSync(RESULTS_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const results = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, file), 'utf8'));
      const { per_artifact, ...summary } = parsed;
      results.push({ file, ...summary });
    } catch {
      // A corrupted result file must not take down the whole listing — it is
      // simply omitted, not silently treated as a clean/passing result.
    }
  }
  results.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  return results;
}

/** The most recent eval result for one lens id, across every model evaluated, or null if none exists. */
function latestResultForLens(lensId) {
  const matches = listResultFiles().filter((r) => r.lens_id === lensId);
  return matches.length ? matches[0] : null;
}

/**
 * Every findings file under FINDINGS_DIR, recursively, as
 * {scope, ...meta, summary}. `scope` is the sweep/target path with slashes,
 * matching sweep.mjs's own `${sweepName}/${targetSlug}` on-disk layout —
 * this is the "scope" a caller passes to GET /findings/:scope*.
 *
 * @returns {Array<object>}
 */
const SCOPE_BRIEF_MAX = 20;
function listFindingScopes(scope = ownerFindingsScope()) {
  // Durable root first, then the seed root; a scope already seen in the
  // durable root is the live copy, so its seed twin is skipped.
  const roots = [scope.root];
  if (scope.seedRoot && path.resolve(scope.seedRoot) !== path.resolve(scope.root)) roots.push(scope.seedRoot);
  const out = [];
  const seen = new Set();
  function walk(dir, prefix) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      // The owner's legacy root contains orgs/, which is every other org's
      // findings: never walked as part of the owner's own listing.
      if (entry.isDirectory() && !prefix && scope.legacy && entry.name === ORG_FINDINGS_DIRNAME) continue;
      // quox#2066: archived sweeps (and any dot-directory) never list.
      if (entry.isDirectory() && entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        walk(full, prefix ? `${prefix}/${entry.name}` : entry.name);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        const scope = prefix ? `${prefix}/${entry.name.slice(0, -5)}` : entry.name.slice(0, -5);
        if (seen.has(scope)) continue;
        seen.add(scope);
        try {
          const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
          const findings = Array.isArray(parsed.findings) ? parsed.findings : [];
          out.push({
            scope,
            sweep: parsed.sweep || null,
            target: parsed.target || null,
            url: parsed.url || null,
            lastRun: parsed.lastRun || null,
            verdict: parsed.verdict || null,
            summary: summarise(findings),
            // ROADY 2026-11-30 (ev_mx3te1mt_fc4789): the list names each finding in brief, so a reader of the list
            // (chat's quoxlens_read action=findings) can say WHAT was found; quotes and history stay in GET /findings/<scope>.
            findings: findings.slice(0, SCOPE_BRIEF_MAX).map((f) => {
              const d = (f && f.finding) || {};
              return { fingerprint: f && f.fingerprint ? String(f.fingerprint) : '', state: f && f.state ? String(f.state) : '', severity: d.severity || null, class: d.class || null, claim: d.claim || null };
            }),
            findings_truncated: findings.length > SCOPE_BRIEF_MAX,
          });
        } catch {
          // A corrupted findings file is omitted from the list, not reported
          // as a clean/empty scope — that would hide a real problem.
        }
      }
    }
  }
  for (const root of roots) {
    if (fs.existsSync(root)) walk(root, '');
  }
  return out;
}

/**
 * Resolve a sweep/target pair to its on-disk findings file path, refusing
 * anything that escapes FINDINGS_DIR — same containment style as
 * loadFindingScope below and sweep.mjs's own resolveTargetPath (reject an
 * absolute override, then require the resolved path to stay under the
 * root). Kept as its own function rather than folded into loadFindingScope
 * because a caller here (POST /findings/:sweep/:target/accept-risk) needs
 * to tell "the scope escapes the findings root" (400 — reject the request)
 * apart from "the scope is in-bounds but nothing is there" (404 — a normal,
 * expected miss), and loadFindingScope collapses both into a single null.
 *
 * @param {string} sweep
 * @param {string} target
 * @returns {string|null} the resolved, in-bounds file path, or null if sweep/target escape FINDINGS_DIR
 */
function resolveFindingsRecordPath(sweep, target, scope = ownerFindingsScope()) {
  if (typeof sweep !== 'string' || sweep.length === 0) return null;
  if (typeof target !== 'string' || target.length === 0) return null;
  if (path.isAbsolute(sweep) || path.isAbsolute(target)) return null;
  if (!validScopeSegments([sweep, target], scope)) return null;
  const filePath = path.join(scope.root, sweep, `${target}.json`);
  const resolved = path.resolve(filePath);
  const rootResolved = path.resolve(scope.root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) return null;
  return resolved;
}

/** Load one findings-scope file in full (including every finding and its verbatim evidence quotes). */
function loadFindingScope(scope, orgScope = ownerFindingsScope()) {
  // scope is a caller-supplied path segment sequence; refuse traversal
  // outside the caller's own findings root before touching the filesystem.
  if (typeof scope !== 'string' || !validScopeSegments(scope.split('/'), orgScope)) return null;
  // Durable copy first, then the seed copy: same containment for both roots.
  const roots = orgScope.seedRoot ? [orgScope.root, orgScope.seedRoot] : [orgScope.root];
  for (const root of roots) {
    const resolved = path.resolve(path.join(root, `${scope}.json`));
    if (!resolved.startsWith(path.resolve(root) + path.sep)) return null;
    if (!fs.existsSync(resolved)) continue;
    try {
      return JSON.parse(fs.readFileSync(resolved, 'utf8'));
    } catch {
      return null;
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────

/** Cheap liveness probe for the dashboard's CommandStrip health pill. */
router.get('/health', (req, res) => {
  res.json({ ok: true, version: '1', lens_count: listLensIds().length });
});

/**
 * GET /lenses — every Lens with its declared stance, its measured lift (if
 * any), and its unproven status. unproven is computed via isUnproven(), the
 * one function docs/LENS_CONTRACT.md invariant 4 designates as the source of
 * truth — never re-derived here, and never omitted from the response even
 * when the eval was won.
 */
router.get('/lenses', async (req, res) => {
  const isUnproven = await getIsUnproven();
  const ids = listLensIds();
  const lenses = ids.map(({ id, category }) => {
    let lens;
    try {
      lens = loadLens(id);
    } catch (err) {
      return { id, category, error: err.message };
    }
    const latest = latestResultForLens(id);
    return {
      id: lens.id,
      category,
      name: lens.name || lens.id,
      description: lens.description || null,
      version: lens.version || null,
      kind: lens.kind || null,
      tags: Array.isArray(lens.tags) ? lens.tags : [],
      blind_spots: Array.isArray(lens.blind_spots) ? lens.blind_spots : [],
      declared_unproven: lens.unproven === true,
      unproven: isUnproven(id),
      eval: latest
        ? {
            model: latest.model,
            date: latest.date,
            lens_version: latest.lens_version,
            matches_current_version: latest.lens_version === lens.version,
            artifact_count: latest.artifact_count,
            lift: latest.lift || null,
            baseline: latest.baseline || null,
            lens_stats: latest.lens || null,
            adjudication: latest.adjudication || null,
          }
        : null,
    };
  });
  res.json({ lenses });
});

/** GET /lenses/:id — one Lens in full, including its markdown body. 404 if not found. */
router.get('/lenses/:id', async (req, res) => {
  const isUnproven = await getIsUnproven();
  let lens;
  try {
    lens = loadLens(req.params.id);
  } catch {
    res.status(404).json({ error: `no Lens found for id "${req.params.id}"` });
    return;
  }
  const results = listResultFiles().filter((r) => r.lens_id === lens.id);
  res.json({
    id: lens.id,
    name: lens.name || lens.id,
    description: lens.description || null,
    version: lens.version || null,
    kind: lens.kind || null,
    edition: lens.edition || null,
    author: lens.author || null,
    tags: Array.isArray(lens.tags) ? lens.tags : [],
    finding_classes: Array.isArray(lens.finding_classes) ? lens.finding_classes : [],
    blind_spots: Array.isArray(lens.blind_spots) ? lens.blind_spots : [],
    prohibited: Array.isArray(lens.prohibited) ? lens.prohibited : [],
    declared_unproven: lens.unproven === true,
    unproven: isUnproven(lens.id),
    body: lens.body || '',
    results,
  });
});

/** GET /results — every eval result on disk, newest first, `per_artifact` trimmed. */
router.get('/results', (req, res) => {
  res.json({ results: listResultFiles() });
});

/** GET /results/:file — one result in full, including per-artifact detail. */
router.get('/results/:file', (req, res) => {
  const name = req.params.file.endsWith('.json') ? req.params.file : `${req.params.file}.json`;
  const filePath = path.join(RESULTS_DIR, name);
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(path.resolve(RESULTS_DIR) + path.sep) || !fs.existsSync(resolved)) {
    res.status(404).json({ error: `no eval result file "${name}"` });
    return;
  }
  try {
    res.json(JSON.parse(fs.readFileSync(resolved, 'utf8')));
  } catch {
    res.status(500).json({ error: `result file "${name}" could not be parsed` });
  }
});

/**
 * GET /findings — every findings scope with lifecycle counts, so the
 * dashboard can lead with what needs attention without fetching every scope
 * in full.
 */
router.get('/findings', async (req, res) => {
  const orgScope = await resolveCallerFindingsRoot(req);
  if (!orgScope) return refuseNoOrg(res);
  res.json({ scopes: listFindingScopes(orgScope), states: STATES });
});

/**
 * GET /findings/*scope — one findings scope in full: every finding, its
 * lifecycle state and history, and its verbatim evidence quote(s). Scope may
 * contain slashes (sweep/target), hence the wildcard rather than a single
 * :param.
 */
router.get('/findings/*', async (req, res) => {
  const orgScope = await resolveCallerFindingsRoot(req);
  if (!orgScope) return refuseNoOrg(res);
  const scope = req.params[0];
  const data = loadFindingScope(scope, orgScope);
  if (!data) {
    res.status(404).json({ error: `no findings scope "${scope}"` });
    return;
  }
  const findings = Array.isArray(data.findings) ? data.findings : [];
  res.json({
    scope,
    sweep: data.sweep || null,
    target: data.target || null,
    url: data.url || null,
    lastRun: data.lastRun || null,
    verdict: data.verdict || null,
    findings,
    summary: summarise(findings),
  });
});

/**
 * POST /findings/:sweep/:target/accept-risk — record a human "we know,
 * we accept this, revisit later" decision on one persisted finding.
 *
 * lensFindings.js's lifecycle already models accepted-risk fully (STATES,
 * the acceptance field, isAcceptanceActive's expiry check) — the only
 * missing piece was a route to record the decision. This is that route,
 * and only that route: it never runs a Lens, never fetches a target, and
 * never creates a finding — it moves ONE already-persisted finding,
 * identified by its stable fingerprint plus the sweep/target it belongs
 * to, into accepted-risk.
 *
 * `until` is required and must be a real future date. An acceptance with
 * no expiry (or an already-lapsed one) is exactly the silent-permanent-
 * exemption failure mode lensFindings.accept() and isAcceptanceActive()
 * already guard against — refused here rather than written and left for
 * the library to quietly treat as inactive.
 *
 * Body: { fingerprint: string, reason: string, until: ISO date string }
 */
router.post('/findings/:sweep/:target/accept-risk', async (req, res) => {
  const { sweep, target } = req.params;
  const body = req.body || {};

  const orgScope = await resolveCallerFindingsRoot(req);
  if (!orgScope) return refuseNoOrg(res);

  const resolvedPath = resolveFindingsRecordPath(sweep, target, orgScope);
  if (!resolvedPath) {
    res.status(400).json({
      error: 'invalid scope',
      detail: `sweep "${sweep}" and target "${target}" must be plain names, not paths that escape the findings directory`,
    });
    return;
  }

  if (typeof body.fingerprint !== 'string' || body.fingerprint.length === 0) {
    res.status(400).json({ error: 'invalid request', detail: 'fingerprint is required' });
    return;
  }
  if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
    res.status(400).json({ error: 'invalid request', detail: 'reason is required and must be a non-empty string' });
    return;
  }
  if (typeof body.until !== 'string' || body.until.length === 0) {
    res.status(400).json({
      error: 'invalid request',
      detail: 'until is required: an accepted risk must have an expiry, or it is just a hidden defect nobody is tracking',
    });
    return;
  }
  const untilEpoch = new Date(body.until).getTime();
  if (Number.isNaN(untilEpoch)) {
    res.status(400).json({ error: 'invalid request', detail: `until is not a valid date: "${body.until}"` });
    return;
  }
  const now = new Date();
  if (untilEpoch <= now.getTime()) {
    res.status(400).json({
      error: 'invalid request',
      detail: `until ("${body.until}") must be in the future; an already-expired acceptance would never read as accepted-risk`,
    });
    return;
  }

  // resolvedPath is the durable write path. Read the durable copy when one
  // exists (it carries every earlier lifecycle edit), else the seed copy.
  let readPath = resolvedPath;
  if (!fs.existsSync(readPath)) {
    readPath = orgScope.seedRoot
      ? resolveFindingsRecordPath(sweep, target, { root: orgScope.seedRoot, legacy: orgScope.legacy })
      : null;
  }
  if (!readPath || !fs.existsSync(readPath)) {
    res.status(404).json({ error: 'not found', detail: `no findings scope "${sweep}/${target}"` });
    return;
  }

  let record;
  try {
    record = JSON.parse(fs.readFileSync(readPath, 'utf8'));
  } catch {
    res.status(500).json({ error: 'findings scope could not be parsed', detail: `${sweep}/${target}` });
    return;
  }

  const findings = Array.isArray(record.findings) ? record.findings : [];
  const index = findings.findIndex((f) => f && f.fingerprint === body.fingerprint);
  if (index === -1) {
    res.status(404).json({
      error: 'not found',
      detail: `no finding with fingerprint "${body.fingerprint}" in "${sweep}/${target}"`,
    });
    return;
  }

  const actor = req.user?.id || null;
  let updated;
  try {
    updated = accept(
      findings[index],
      { until: body.until, actor, note: body.reason },
      now.toISOString(),
    );
  } catch (err) {
    res.status(400).json({ error: 'invalid request', detail: err.message });
    return;
  }

  const nextFindings = findings.slice();
  nextFindings[index] = updated;

  const { saveSweepFindingsAt } = await getSweepPersistence();
  // Preserves url/verdict/artifactText/lastRun from the existing record —
  // this is a lifecycle edit to one finding, not a new sweep run, so
  // nothing about when the target was last actually swept should change.
  // Written into the caller's own org root (QINTEL 2b), never another org's,
  // and always the durable root, never the image-baked seed dir.
  saveSweepFindingsAt(orgScope.root, sweep, target, nextFindings, {
    url: record.url || null,
    verdict: record.verdict || null,
    artifactText: record.artifactText || '',
    lastRun: record.lastRun || null,
  });

  res.status(200).json({
    scope: `${sweep}/${target}`,
    finding: updated,
    summary: summarise(nextFindings),
  });

  // Evidence — after the response, never allowed to affect it. Same
  // non-fatal, try/catch-wrapped posture as POST /apply's evidence
  // persistence below: a storage failure must never turn a good decision
  // into a 500.
  try {
    const orgId = orgScope.orgId;
    const envelope = {
      v: '1',
      id: generateApplicationId('LENS_ACCEPT'),
      ts: now.toISOString(),
      type: 'event',
      from: actor ? `human.${actor}` : 'system',
      to: 'audit.lens',
      intent: 'lens.finding.accepted_risk',
      corr: `LENS_ACCEPT_${Date.now()}`,
      reply_to: null,
      payload: {
        sweep,
        target,
        fingerprint: body.fingerprint,
        until: body.until,
        reason: body.reason,
      },
      priority: 'normal',
      org_id: orgId,
    };
    _storeAuditEnvelope(envelope);
  } catch (err) {
    console.warn('[QuoxLens accept-risk] evidence persistence failed (non-fatal):', err.message);
  }
});

/**
 * Resolve the artifact text enforceContract judges against, per the
 * docs/LENS_CONTRACT.md `artifact.kind` union. Only "text" and "record" are
 * supported in this phase — "url" and "file" would require the collector to
 * fetch/parse a caller-supplied resource server-side, which is a distinct
 * SSRF-surface decision (see assertSafeEgressUrl() precedent elsewhere in
 * this collector) deliberately left for a later phase rather than bolted on
 * here without that review. Returns null (not empty string) for a kind this
 * phase cannot resolve, so the caller can tell "no text" apart from
 * "unsupported kind".
 *
 * @param {{kind?: string, content?: string, record?: object}} artifact
 * @returns {string|null}
 */
function resolveArtifactText(artifact) {
  const kind = artifact.kind || 'text';
  if (kind === 'text') return typeof artifact.content === 'string' ? artifact.content : '';
  if (kind === 'record') return JSON.stringify(artifact.record ?? {});
  return null;
}

/**
 * POST /apply — single-lens Lens application (QUOXLENS-P6/EVIDENCE-LIVE).
 *
 * Single-lens mode only in this phase: `mode: "panel"` 400s rather than
 * silently falling back to single, so a caller relying on panel behaviour
 * finds out immediately instead of getting a quietly-wrong verdict.
 *
 * Reuses runPanel() (lensPanel.js, already tested — P5) with a one-lens
 * panel rather than a second enforcement path: enforceContract, budgetGuard
 * and disposition computation all run through the exact same code every
 * multi-lens panel runs through, so "no finding without evidence" and
 * "budget is a ceiling" (invariants 1 and 6) are guaranteed by construction,
 * not re-implemented here and possibly drifted.
 *
 * Evidence (AEE envelope + VOLT bundle) is persisted AFTER the verdict is
 * already known to be response-worthy, wrapped in try/catch so a storage
 * failure never turns a good verdict into a 500 — same non-fatal posture as
 * server.js's emitQuoxplanAEE/emitSignalAEE.
 */
router.post('/apply', async (req, res) => {
  const body = req.body || {};
  const mode = body.mode || 'single';

  if (mode === 'panel') {
    res.status(400).json({
      error: 'panel mode is not supported by this route yet',
      detail: 'POST /api/v1/lens/apply only implements mode: "single". A multi-lens panel with run consensus is POST /api/v1/lens/panel.',
    });
    return;
  }
  if (mode !== 'single') {
    res.status(400).json({ error: 'invalid mode', detail: `mode must be "single" or "panel", got "${mode}"` });
    return;
  }

  if (!body.lens_id || typeof body.lens_id !== 'string') {
    res.status(400).json({ error: 'unknown lens', detail: 'lens_id is required' });
    return;
  }

  let lens;
  try {
    lens = loadLens(body.lens_id);
  } catch {
    res.status(400).json({ error: 'unknown lens', detail: `no Lens found for id "${body.lens_id}"` });
    return;
  }

  const artifactInput = body.artifact;
  if (!artifactInput || typeof artifactInput !== 'object' || !artifactInput.id) {
    res.status(400).json({ error: 'invalid artifact', detail: 'artifact.id is required' });
    return;
  }
  const text = resolveArtifactText(artifactInput);
  if (text === null) {
    res.status(400).json({
      error: 'invalid artifact',
      detail: `artifact.kind "${artifactInput.kind}" is not supported by this route yet; only "text" and "record" are`,
    });
    return;
  }

  const depth = typeof body.depth === 'string' ? body.depth : 'standard';
  const budget = body.budget && typeof body.budget === 'object' ? body.budget : null;
  const artifact = { id: artifactInput.id, title: artifactInput.title || null, text };

  let panelResult;
  try {
    panelResult = await runPanel({
      lenses: [lens],
      artifact,
      rotation: 'blind',
      budget,
      depth,
      runModelFn: _runModelFn || undefined,
    });
  } catch (err) {
    res.status(500).json({ error: 'lens apply failed', detail: err.message });
    return;
  }

  const single = panelResult.verdicts[0] || null;
  const rawVerdict = single && single.verdict;
  const findings = ((single && single.findings) || []).map((finding) =>
    attachProvenance(finding, {
      lensId: lens.id,
      version: lens.version || null,
      model: (single && single.applied && single.applied.model) || null,
    })
  );

  // The panel's own disposition already folds in the budget-tripped ->
  // "inconclusive" rule (lensPanel.js computeOverallDisposition + the
  // budgetTripped check ahead of it) — never recomputed here, so a budget
  // ceiling always wins over whatever the model itself claimed.
  const verdict = {
    summary: (rawVerdict && rawVerdict.summary) || (panelResult.budget_tripped
      ? 'Budget ceiling reached before the Lens could complete its assessment.'
      : 'No verdict was produced.'),
    disposition: panelResult.disposition,
    confidence: typeof (rawVerdict && rawVerdict.confidence) === 'number' ? rawVerdict.confidence : 0,
  };
  const applied = (single && single.applied) || {
    lens_id: lens.id,
    version: lens.version || null,
    model: null,
    depth,
    provider: 'quoxlens',
    unproven: !!lens.unproven,
    blind_spots: Array.isArray(lens.blind_spots) ? lens.blind_spots : [],
  };

  const applicationId = generateApplicationId();

  res.status(200).json({
    verdict,
    findings,
    applied,
    dissent: panelResult.dissent,
    usage: panelResult.usage,
    // Additive field, not part of the frozen v0.1 contract shape: the id a
    // caller (the dashboard's Evidence view) uses to fetch this exact
    // application's AEE envelope + VOLT bundle back via the collector's
    // existing GET /aee/conversation/:corr/bundle.
    evidence: { corr: applicationId },
  });

  // Evidence persistence — after the response, never allowed to affect it.
  // Same governed-boundary posture as emitSignalAEE/persistSignalEvidenceBundle
  // in server.js: this IS the boundary that decides a Lens verdict is worth
  // recording (see lensEvidence.js's own header), so it runs here, once,
  // right after a real apply — not from a second unauthenticated path.
  try {
    const orgId = req.user?.org_id || req.headers['x-org-id'] || null;
    const actor = req.user?.id || null;
    const verdictForEvidence = {
      lens_id: lens.id,
      verdict,
      findings,
      applied,
      violations: (single && single.violations) || [],
      dropped: (single && single.dropped) || 0,
      artifact_id: artifact.id,
      artifact: { id: artifact.id, title: artifact.title, text: artifact.text },
    };

    const envelope = buildLensEnvelope(verdictForEvidence, { orgId, actor, artifact });
    // buildLensEnvelope mints its own time-based corr; overridden here so the
    // AEE envelope and the VOLT run below share the SAME corr as evidence.corr
    // above — that shared corr is what lets a single GET
    // /aee/conversation/:corr/bundle call reunite them later.
    envelope.corr = applicationId;
    _storeAuditEnvelope(envelope);

    if (_voltEmitter) {
      const bundle = buildVoltBundle(verdictForEvidence);
      const runId = _voltEmitter.startRun(applicationId, { org_id: orgId });
      _voltEmitter.emit(runId, 'lens.evidence.recorded', { bundle });
      _voltEmitter.completeRun(runId);
    }
  } catch (err) {
    console.warn('[QuoxLens apply] evidence persistence failed (non-fatal):', err.message);
  }
});

// ─────────────────────────────────────────────────────────────────────────
// POST /panel: the QuoxLens Critic panel (QINTEL Phase 2a item 2).
// ─────────────────────────────────────────────────────────────────────────

const PANEL_DEFAULT_LENSES = ['honesty-and-claims', 'enterprise-compliance-auditor'];
const PANEL_MIN_LENSES = 2;
const PANEL_MAX_LENSES = 5;
const PANEL_MAX_RUNS = 5;
// Cost cap per critique, in the units of the platform's existing lens budget primitive: budgetGuard
// (lensContract.js) over each lens call's declared depth-profile ceiling, the same accounting runPanel
// uses. The default covers the default panel (2 lenses, standard depth) for 3 runs; a request may
// lower either leg, never raise it past the ceiling.
const PANEL_DEFAULT_BUDGET = Object.freeze({ max_tokens: 75000, max_usd: 1.0 });
const PANEL_BUDGET_CEILING = Object.freeze({ max_tokens: 150000, max_usd: 2.0 });
// The CLI and chat speak quick|standard|thorough; the engine's profiles are quick|standard|deep.
const PANEL_DEPTHS = { quick: 'quick', standard: 'standard', deep: 'deep', thorough: 'deep' };
const SEVERITY_RANK = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
const USAGE_SOURCE = 'claude CLI --output-format json';

function panelBadRequest(res, error, detail, extra = {}) {
  res.status(400).json({ error, detail, ...extra });
}

/**
 * Resolve the per-critique cap: missing legs take the default, a requested leg is clamped to the
 * ceiling. A number is read as max_tokens (the chat tool's shape). Returns null for an invalid budget.
 */
function resolvePanelBudget(requested) {
  if (requested === undefined || requested === null) return { cap: { ...PANEL_DEFAULT_BUDGET }, clamped: false };
  const input = typeof requested === 'number' ? { max_tokens: requested } : requested;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const cap = { ...PANEL_DEFAULT_BUDGET };
  let clamped = false;
  for (const leg of ['max_tokens', 'max_usd']) {
    if (input[leg] === undefined) continue;
    const value = input[leg];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
    if (value > PANEL_BUDGET_CEILING[leg]) { cap[leg] = PANEL_BUDGET_CEILING[leg]; clamped = true; } else { cap[leg] = value; }
  }
  return { cap, clamped };
}

function consensusClass(finding) {
  return String((finding && finding.class) || '').trim().toLowerCase();
}

function consensusQuoteWords(finding) {
  const ev = Array.isArray(finding && finding.evidence) && finding.evidence[0] ? finding.evidence[0].quote : '';
  const text = String(ev || (finding && finding.claim) || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ');
  return text.split(/\s+/).filter(Boolean);
}

/** Two quotes name the same passage when one contains the other, or they share at least half their words. */
function quotesOverlap(a, b) {
  if (!a.length || !b.length) return false;
  const sa = a.join(' '); const sb = b.join(' ');
  if (sa.includes(sb) || sb.includes(sa)) return true;
  const A = new Set(a); const B = new Set(b);
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return shared / Math.min(A.size, B.size) >= 0.6 && shared / Math.max(A.size, B.size) >= 0.3;
}

/**
 * Consensus across runs: group every run's findings by findingTopicKey (the cross-lens comparable key
 * the panel's own dissent detection uses), count the DISTINCT runs each topic appeared in, and keep a
 * topic only when that count reaches minAgreement. Severities seen across runs are listed, never
 * averaged; the representative carries the worst one.
 */
function panelConsensus(runResults, minAgreement) {
  const of = runResults.length;
  const groups = new Map();
  // QINTEL 2a live panel: the exact class::location::quote key split one finding into a 1/3 topic per run whenever a
  // run quoted the same line a little differently. A finding joins an existing topic when the class matches and the
  // quotes overlap (containment, or most words shared); otherwise it starts its own.
  const topics = [];
  runResults.forEach((result, runIndex) => {
    for (const finding of result.findings || []) {
      const key = findingTopicKey(finding);
      const cls = consensusClass(finding);
      const words = consensusQuoteWords(finding);
      let group = groups.get(key) || topics.find((t) => t.cls === cls && quotesOverlap(t.words, words));
      if (!group) {
        group = { runs: new Set(), occurrences: [], cls, words };
        topics.push(group);
      }
      groups.set(key, group);
      group.runs.add(runIndex);
      group.occurrences.push(finding);
    }
  });
  groups.clear();
  topics.forEach((t, i) => groups.set(i, t));

  const surviving = [];
  const below = [];
  for (const { runs, occurrences } of groups.values()) {
    const worst = occurrences.reduce((a, b) => ((SEVERITY_RANK[b.severity] ?? -1) > (SEVERITY_RANK[a.severity] ?? -1) ? b : a));
    const lensIds = [...new Set(occurrences.flatMap((f) => (Array.isArray(f.lens_ids) ? f.lens_ids : String(f.lens_id || '').split(',')).filter(Boolean)))];
    const severities = [...new Set(occurrences.map((f) => f.severity))];
    const agreement = { runs: runs.size, of, label: `${runs.size}/${of}` };
    if (runs.size >= minAgreement) {
      const { lens_id: _lensId, lens_ids: _lensIds, agreement: _withinRun, disputed: _disputed, ...rest } = worst;
      surviving.push({ ...rest, lens_ids: lensIds, severities, agreement });
    } else {
      below.push({ class: worst.class, severity: worst.severity, claim: worst.claim, location: worst.location, lens_ids: lensIds, agreement });
    }
  }
  const order = (a, b) => (b.agreement.runs - a.agreement.runs) || ((SEVERITY_RANK[b.severity] ?? -1) - (SEVERITY_RANK[a.severity] ?? -1));
  return { surviving: surviving.sort(order), below: below.sort(order) };
}

/**
 * The panel's disposition from its SURVIVING findings: a critical or high finding is a fail, a medium
 * or low one is concerns, none (or info only) is a pass. Never a pass when no lens produced a verdict
 * at all (a run of malformed model output is not a clean bill), and never anything but inconclusive
 * when the panel stopped early.
 */
function panelDisposition(surviving, runResults, partial) {
  if (partial || runResults.length === 0) return 'inconclusive';
  const anyVerdict = runResults.some((r) => (r.verdicts || []).some((v) => v.verdict && v.verdict.disposition));
  if (!anyVerdict) return 'inconclusive';
  const worst = surviving.reduce((rank, f) => Math.max(rank, SEVERITY_RANK[f.severity] ?? 0), -1);
  if (worst >= SEVERITY_RANK.high) return 'fail';
  if (worst >= SEVERITY_RANK.low) return 'concerns';
  return 'pass';
}

/**
 * POST /panel: several Lenses over one artifact, run `runs` times, with run consensus.
 *
 * Same router as /apply, so the same mount-site gates apply unchanged (requireServiceOrUserAuth +
 * requirePluginEntitlement('quoxlens'), server.js), the same evidence path (AEE envelope + VOLT bundle,
 * org-tagged, sharing one corr), and the same engine (runPanel, blind rotation, enforceContract).
 *
 * Body: { lens_ids?: string[2..5], artifact, depth?, runs?: 1..5, min_agreement?: 1..runs (default the
 * majority of runs), budget?: {max_tokens?, max_usd?} | number, allow_unproven?: boolean }
 */
router.post('/panel', async (req, res) => {
  const body = req.body || {};

  const lensIds = body.lens_ids === undefined ? PANEL_DEFAULT_LENSES.slice() : body.lens_ids;
  if (!Array.isArray(lensIds) || lensIds.length < PANEL_MIN_LENSES || lensIds.length > PANEL_MAX_LENSES
      || !lensIds.every((id) => typeof id === 'string' && id.length > 0)) {
    panelBadRequest(res, 'invalid lens_ids', `lens_ids must list ${PANEL_MIN_LENSES} to ${PANEL_MAX_LENSES} lens ids`);
    return;
  }
  if (new Set(lensIds).size !== lensIds.length) {
    panelBadRequest(res, 'invalid lens_ids', 'lens_ids must be distinct; run a lens more than once with runs, not by repeating it');
    return;
  }

  const runs = body.runs === undefined ? 1 : body.runs;
  if (!Number.isInteger(runs) || runs < 1 || runs > PANEL_MAX_RUNS) {
    panelBadRequest(res, 'invalid runs', `runs must be a whole number from 1 to ${PANEL_MAX_RUNS}`);
    return;
  }
  const minAgreement = body.min_agreement === undefined ? Math.floor(runs / 2) + 1 : body.min_agreement;
  if (!Number.isInteger(minAgreement) || minAgreement < 1 || minAgreement > runs) {
    panelBadRequest(res, 'invalid min_agreement', `min_agreement must be a whole number from 1 to runs (${runs})`);
    return;
  }

  const requestedDepth = body.depth === undefined ? 'standard' : body.depth;
  const depth = typeof requestedDepth === 'string' ? PANEL_DEPTHS[requestedDepth] : undefined;
  if (!depth) {
    panelBadRequest(res, 'invalid depth', `depth must be one of ${Object.keys(PANEL_DEPTHS).join(', ')}`);
    return;
  }

  const budget = resolvePanelBudget(body.budget);
  if (!budget) {
    panelBadRequest(res, 'invalid budget', 'budget must be a positive token count or { max_tokens?, max_usd? } with positive numbers');
    return;
  }

  const lenses = [];
  for (const id of lensIds) {
    try {
      lenses.push(loadLens(id));
    } catch {
      panelBadRequest(res, 'unknown lens', `no Lens found for id "${id}"`);
      return;
    }
  }

  const isUnproven = await getIsUnproven();
  const unprovenLenses = lenses.filter((lens) => isUnproven(lens.id)).map((lens) => lens.id);
  if (unprovenLenses.length && body.allow_unproven !== true) {
    panelBadRequest(
      res,
      'unproven lens',
      `${unprovenLenses.join(', ')} ${unprovenLenses.length === 1 ? 'has' : 'have'} no measured lift over baseline; send allow_unproven: true to run ${unprovenLenses.length === 1 ? 'it' : 'them'} anyway, and the response will say so`,
      { unproven_lenses: unprovenLenses },
    );
    return;
  }

  const artifactInput = body.artifact;
  if (!artifactInput || typeof artifactInput !== 'object' || !artifactInput.id) {
    panelBadRequest(res, 'invalid artifact', 'artifact.id is required');
    return;
  }
  const text = resolveArtifactText(artifactInput);
  if (text === null) {
    panelBadRequest(res, 'invalid artifact', `artifact.kind "${artifactInput.kind}" is not supported by this route yet; only "text" and "record" are`);
    return;
  }
  const artifact = { id: artifactInput.id, title: artifactInput.title || null, text };

  // One run reserves every lens's declared depth-profile ceiling; a run starts only when that
  // reservation still fits under the cap, so the cap is never crossed by a run already in flight.
  const perRun = lenses.reduce((acc, lens) => {
    const profile = depthProfile(lens, depth);
    return { usd: acc.usd + profile.max_usd, tokens: acc.tokens + profile.max_tokens };
  }, { usd: 0, tokens: 0 });

  const runResults = [];
  let reserved = { usd: 0, tokens: 0 };
  let stopReason = null;
  let stopDetail = null;
  for (let i = 0; i < runs; i++) {
    const projected = { usd: reserved.usd + perRun.usd, tokens: reserved.tokens + perRun.tokens };
    if (budgetGuard(projected, budget.cap) === 'exceeded') {
      stopReason = 'budget';
      stopDetail = `run ${i + 1} would reserve ${projected.tokens} tokens / $${projected.usd.toFixed(2)} against a cap of ${budget.cap.max_tokens} tokens / $${budget.cap.max_usd.toFixed(2)}`;
      break;
    }
    let result;
    try {
      result = await runPanel({
        lenses,
        artifact,
        rotation: 'blind',
        budget: { max_tokens: budget.cap.max_tokens - reserved.tokens, max_usd: budget.cap.max_usd - reserved.usd },
        depth,
        runModelFn: _runModelFn || undefined,
      });
    } catch (err) {
      if (runResults.length === 0) {
        res.status(500).json({ error: 'lens panel failed', detail: err.message });
        return;
      }
      stopReason = 'model_error';
      stopDetail = `run ${i + 1} failed: ${err.message}`;
      break;
    }
    reserved = { usd: reserved.usd + result.usage.usd, tokens: reserved.tokens + result.usage.tokens };
    runResults.push(result);
    if (result.budget_tripped) {
      stopReason = 'budget';
      stopDetail = `run ${i + 1} reached the cap before every lens ran`;
      break;
    }
  }
  const partial = runResults.length < runs || runResults.some((r) => r.budget_tripped);

  const { surviving, below } = panelConsensus(runResults, minAgreement);
  const findings = surviving.map((finding) => {
    const lens = lenses.find((l) => finding.lens_ids.includes(l.id)) || null;
    return attachProvenance(finding, {
      lensId: lens ? lens.id : null,
      version: lens ? lens.version || null : null,
      model: (runResults[0] && runResults[0].verdicts[0] && runResults[0].verdicts[0].applied.model) || null,
    });
  });
  const disposition = panelDisposition(surviving, runResults, partial);

  // Real usage: summed across every run's lens calls, or null with the reason (never an estimate).
  const perCall = runResults.flatMap((r) => (r.verdicts || []).map((v) => v.model_usage || null));
  const summed = sumModelUsage(perCall);
  const usage = summed.usage ? { ...summed.usage, source: USAGE_SOURCE } : null;
  const usageReason = summed.reason;

  const summary = runResults.length === 0
    ? `No run started: ${stopDetail}.`
    : `${surviving.length} finding(s) reached agreement in at least ${minAgreement} of ${runResults.length} run(s); ${below.length} below agreement.${partial ? ` PARTIAL: stopped after ${runResults.length} of ${runs} run(s) (${stopDetail}).` : ''}`;
  const verdict = { summary, disposition, usage };
  if (!usage) verdict.usage_reason = usageReason;

  const warnings = [];
  for (const id of unprovenLenses) warnings.push(`${id} is unproven (no measured lift over baseline); its findings are included because allow_unproven was sent`);

  const applicationId = generateApplicationId('LENS_PANEL');
  const lensMeta = lenses.map((lens) => ({
    id: lens.id,
    version: lens.version || null,
    unproven: unprovenLenses.includes(lens.id),
    blind_spots: Array.isArray(lens.blind_spots) ? lens.blind_spots : [],
  }));
  const runsOut = runResults.map((r, i) => ({
    run: i + 1,
    disposition: r.disposition,
    findings_count: (r.findings || []).length,
    dissent: r.dissent,
    lens_verdicts: (r.verdicts || []).map((v) => ({
      lens_id: v.lens_id,
      disposition: (v.verdict && v.verdict.disposition) || null,
      confidence: v.verdict && typeof v.verdict.confidence === 'number' ? v.verdict.confidence : null,
      summary: (v.verdict && v.verdict.summary) || null,
      dropped: v.dropped || 0,
    })),
  }));

  res.status(200).json({
    mode: 'panel',
    verdict,
    lenses: lensMeta,
    depth,
    runs_requested: runs,
    runs_completed: runResults.length,
    min_agreement: minAgreement,
    partial,
    stop_reason: stopReason,
    stop_detail: stopDetail,
    findings,
    below_agreement: below,
    runs: runsOut,
    unproven_lenses: unprovenLenses,
    warnings,
    budget: {
      cap: budget.cap,
      ceiling: { ...PANEL_BUDGET_CEILING },
      clamped: budget.clamped,
      reserved,
      basis: 'each lens call reserves its declared depth-profile ceiling (lensContract budgetGuard); real spend is verdict.usage',
    },
    evidence: { corr: applicationId },
  });

  // Evidence: after the response, never allowed to affect it (same posture as /apply).
  try {
    const orgId = req.user?.org_id || req.headers['x-org-id'] || null;
    const actor = req.user?.id || null;
    const panelRef = `panel:${lensIds.join('+')}`;
    const applied = {
      lens_id: panelRef,
      version: null,
      model: (runResults[0] && runResults[0].verdicts[0] && runResults[0].verdicts[0].applied.model) || null,
      depth,
      provider: 'quoxlens',
      unproven: unprovenLenses.length > 0,
    };
    const violations = runResults.flatMap((r, i) => (r.verdicts || []).flatMap((v) => (v.violations || []).map((violation) => ({ ...violation, lens_id: v.lens_id, run: i + 1 }))));
    const verdictForEvidence = {
      lens_id: panelRef,
      verdict: { summary, disposition, confidence: null },
      findings,
      applied,
      violations,
      dropped: violations.length,
      artifact_id: artifact.id,
      artifact: { id: artifact.id, title: artifact.title, text: artifact.text },
    };
    const panelFacts = {
      lens_ids: lensIds,
      runs_requested: runs,
      runs_completed: runResults.length,
      min_agreement: minAgreement,
      partial,
      stop_reason: stopReason,
      unproven_lenses: unprovenLenses,
      below_agreement_count: below.length,
    };

    const envelope = buildLensEnvelope(verdictForEvidence, { orgId, actor, artifact });
    envelope.corr = applicationId;
    envelope.intent = 'lens.panel.applied';
    envelope.payload = { ...envelope.payload, ...panelFacts };
    _storeAuditEnvelope(envelope);

    if (_voltEmitter) {
      const bundle = buildVoltBundle(verdictForEvidence);
      bundle.panel = { ...panelFacts, below_agreement: below, runs: runsOut, usage, budget: { cap: budget.cap, reserved } };
      const runId = _voltEmitter.startRun(applicationId, { org_id: orgId });
      _voltEmitter.emit(runId, 'lens.evidence.recorded', { bundle });
      _voltEmitter.completeRun(runId);
    }
  } catch (err) {
    console.warn('[QuoxLens panel] evidence persistence failed (non-fatal):', err.message);
  }
});

// ─────────────────────────────────────────────────────────────────────────
// POST /sweeps: a governed lens sweep for the CALLER's org (QINTEL, ROADY
// 2026-11-27). Until this route, findings were only written by the offline
// script eval/lenses/sweep.mjs, so no customer or scratch org could hold any
// and accept-risk could only 404 outside the owner's baked seed scopes.
//
//  - org from the session only (resolveCallerFindingsRoot), never the body;
//  - input allowlist: only the fields below, plain-name sweep and target ids,
//    texts up to SWEEP_LIMITS.max_text_bytes, or http(s) URLs fetched through
//    web_fetch_allowlisted (the org's own fetch allowlist + egress policy +
//    DNS pinning + receipt), never a raw fetch;
//  - one model call per (target, lens) through runPanel with a one-lens panel
//    (same engine, enforceContract, fingerprints as /apply);
//  - cost cap: targets x lenses <= max_model_calls_per_run, the run's reserved
//    depth-profile ceilings <= PANEL_BUDGET_CEILING, and a per-org UTC-day cap
//    of daily_model_calls_per_org, reserved whole BEFORE any call and the
//    unspent part refunded after (no partial runs, no crossing the cap);
//  - findings reconciled (lensFindings.reconcile) against that org's previous
//    record and written by sweep.mjs's saveSweepFindingsAt into the DURABLE
//    root, one file per target and lens: <root>/<sweep>/<target>__<lens>.json
//    (so a lens absent from a later run never reads as "lapsed");
//  - witnessed: one lens.sweep.run AEE envelope (+ VOLT run when wired).
// ─────────────────────────────────────────────────────────────────────────

const SWEEP_LIMITS = Object.freeze({
  max_targets: 5,
  max_lenses: 3,
  // Same order as the panel's default cap, which covers 2 lenses x 3 runs = 6 calls.
  max_model_calls_per_run: 6,
  daily_model_calls_per_org: 30,
  max_text_bytes: 128 * 1024,
});
const SWEEP_BODY_FIELDS = new Set(['sweep', 'targets', 'lenses', 'depth', 'allow_unproven']);
const SWEEP_TARGET_FIELDS = new Set(['id', 'text', 'url', 'title']);
const SWEEP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SWEEP_TARGET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const SWEEP_LENS_SEP = '__';
// Not a .json file, so the findings walker and loadFindingScope never read it as a scope.
const SWEEP_USAGE_FILE = '.sweep-usage.ledger';

async function defaultSweepFetch(url, orgId) {
  const { ALLOWLISTED_FETCH_TOOLS } = require('../lib/allowlistedFetchTool.js');
  return ALLOWLISTED_FETCH_TOOLS.web_fetch_allowlisted.execute({ url }, { orgId, agentId: 'quoxlens-sweep' });
}
let _sweepFetchFn = defaultSweepFetch;
/** Test seam: (url, orgId) => { success, body, content_type, error }. null restores web_fetch_allowlisted. */
function setSweepFetchFn(fn) {
  _sweepFetchFn = typeof fn === 'function' ? fn : defaultSweepFetch;
}
let _sweepNow = () => new Date();
/** Test seam for the daily-cap clock. null restores the real clock. */
function setSweepNowFn(fn) {
  _sweepNow = typeof fn === 'function' ? fn : () => new Date();
}

let sweepModulePromise = null;
function getSweepModule() {
  if (!sweepModulePromise) sweepModulePromise = import('../eval/lenses/sweep.mjs');
  return sweepModulePromise;
}

function sweepUsagePath(orgScope) {
  return path.join(orgScope.root, SWEEP_USAGE_FILE);
}

/** Model calls this org has spent (or reserved) on the given UTC day. */
function readSweepUsage(orgScope, day) {
  try {
    const parsed = JSON.parse(fs.readFileSync(sweepUsagePath(orgScope), 'utf8'));
    return parsed && parsed.day === day && Number.isInteger(parsed.model_calls) ? parsed.model_calls : 0;
  } catch {
    return 0;
  }
}

/** Synchronous read-modify-write: no await between read and write, so concurrent runs in one process cannot both pass the check. */
function adjustSweepUsage(orgScope, day, delta) {
  const next = Math.max(0, readSweepUsage(orgScope, day) + delta);
  fs.mkdirSync(orgScope.root, { recursive: true });
  fs.writeFileSync(sweepUsagePath(orgScope), JSON.stringify({ day, model_calls: next }));
  return next;
}

function sweepBad(res, detail, error = 'invalid request', status = 400, extra = {}) {
  res.status(status).json({ error, detail, ...extra });
}

function defaultTargetId(target, index) {
  if (target.url) {
    try {
      const u = new URL(target.url);
      const slug = `${u.hostname}${u.pathname}`.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
      if (slug && SWEEP_TARGET_ID_RE.test(slug) && !slug.includes(SWEEP_LENS_SEP)) return slug;
    } catch { /* fall through */ }
  }
  if (typeof target.text === 'string') return `text-${crypto.createHash('sha256').update(target.text).digest('hex').slice(0, 12)}`;
  return `t${index + 1}`;
}

/** Validate the body against the allowlist. Returns { error } or { sweep, targets, lensIds, depth, allowUnproven }. */
function parseSweepBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'the body must be a JSON object' };
  const unknown = Object.keys(body).filter((k) => !SWEEP_BODY_FIELDS.has(k));
  if (unknown.length) return { error: `unknown field(s): ${unknown.join(', ')}. Allowed: ${[...SWEEP_BODY_FIELDS].join(', ')}. The organisation always comes from your session.` };
  const sweep = body.sweep;
  if (typeof sweep !== 'string' || !SWEEP_NAME_RE.test(sweep) || sweep === ORG_FINDINGS_DIRNAME) {
    return { error: 'sweep must be a plain name (letters, digits, - and _, up to 64, not "orgs")' };
  }
  const lensIds = body.lenses;
  if (!Array.isArray(lensIds) || lensIds.length < 1 || lensIds.length > SWEEP_LIMITS.max_lenses
      || !lensIds.every((id) => typeof id === 'string' && SEGMENT_RE.test(id) && !id.includes(SWEEP_LENS_SEP))) {
    return { error: `lenses must list 1 to ${SWEEP_LIMITS.max_lenses} lens ids` };
  }
  if (new Set(lensIds).size !== lensIds.length) return { error: 'lenses must be distinct' };
  const rawTargets = body.targets;
  if (!Array.isArray(rawTargets) || rawTargets.length < 1 || rawTargets.length > SWEEP_LIMITS.max_targets) {
    return { error: `targets must list 1 to ${SWEEP_LIMITS.max_targets} targets` };
  }
  const targets = [];
  const ids = new Set();
  for (let i = 0; i < rawTargets.length; i++) {
    const t = rawTargets[i];
    if (!t || typeof t !== 'object' || Array.isArray(t)) return { error: `targets[${i}] must be an object` };
    const bad = Object.keys(t).filter((k) => !SWEEP_TARGET_FIELDS.has(k));
    if (bad.length) return { error: `targets[${i}] has unknown field(s): ${bad.join(', ')}. Allowed: ${[...SWEEP_TARGET_FIELDS].join(', ')}` };
    const hasText = t.text !== undefined;
    const hasUrl = t.url !== undefined;
    if (hasText === hasUrl) return { error: `targets[${i}] needs exactly one of text or url` };
    if (hasText) {
      if (typeof t.text !== 'string' || !t.text.trim()) return { error: `targets[${i}].text must be non-empty text` };
      const bytes = Buffer.byteLength(t.text, 'utf8');
      if (bytes > SWEEP_LIMITS.max_text_bytes) return { error: `targets[${i}].text is ${bytes} bytes; the cap is ${SWEEP_LIMITS.max_text_bytes} bytes` };
    } else {
      let u = null;
      try { u = typeof t.url === 'string' ? new URL(t.url.trim()) : null; } catch { u = null; }
      if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) return { error: `targets[${i}].url must be an absolute http(s) URL` };
    }
    if (t.title !== undefined && (typeof t.title !== 'string' || t.title.length > 200)) return { error: `targets[${i}].title must be text up to 200 characters` };
    const id = t.id === undefined ? defaultTargetId(t, i) : t.id;
    if (typeof id !== 'string' || !SWEEP_TARGET_ID_RE.test(id) || id.includes(SWEEP_LENS_SEP)) {
      return { error: `targets[${i}].id must be a plain name (letters, digits, - and _, up to 48, no "${SWEEP_LENS_SEP}")` };
    }
    if (ids.has(id)) return { error: `target id "${id}" is repeated` };
    ids.add(id);
    targets.push({ id, text: hasText ? t.text : null, url: hasUrl ? t.url.trim() : null, title: t.title || null });
  }
  const requestedDepth = body.depth === undefined ? 'standard' : body.depth;
  const depth = typeof requestedDepth === 'string' ? PANEL_DEPTHS[requestedDepth] : undefined;
  if (!depth) return { error: `depth must be one of ${Object.keys(PANEL_DEPTHS).join(', ')}` };
  if (body.allow_unproven !== undefined && typeof body.allow_unproven !== 'boolean') return { error: 'allow_unproven must be true or false' };
  return { sweep, targets, lensIds, depth, allowUnproven: body.allow_unproven === true };
}

async function resolveSweepTargetText(target, orgId, extractTextFromHtml) {
  if (target.text !== null) return target.text;
  const out = await _sweepFetchFn(target.url, orgId);
  if (!out || out.success !== true) throw new Error((out && out.error) || 'fetch failed');
  if (typeof out.status === 'number' && (out.status < 200 || out.status >= 300)) throw new Error(`HTTP ${out.status}`);
  const body = typeof out.body === 'string' ? out.body : '';
  const isHtml = /html/i.test(out.content_type || '') || /^\s*<(!doctype|html)/i.test(body);
  const text = isHtml ? extractTextFromHtml(body) : body.trim();
  if (!text) throw new Error('the page has no readable text');
  if (Buffer.byteLength(text, 'utf8') > SWEEP_LIMITS.max_text_bytes) {
    throw new Error(`the page text is over the ${SWEEP_LIMITS.max_text_bytes} byte cap`);
  }
  return text;
}

/** The org's sweeps, grouped from its findings scopes (durable first, then seed). */
function listOrgSweeps(orgScope) {
  const bySweep = new Map();
  for (const s of listFindingScopes(orgScope)) {
    const name = s.scope.split('/')[0];
    const entry = bySweep.get(name) || { sweep: name, targets: 0, lastRun: null, counts: {}, needsAttention: 0, total: 0 };
    entry.targets += 1;
    if (s.lastRun && (!entry.lastRun || s.lastRun > entry.lastRun)) entry.lastRun = s.lastRun;
    for (const [state, n] of Object.entries(s.summary.counts)) entry.counts[state] = (entry.counts[state] || 0) + n;
    entry.needsAttention += s.summary.needsAttention;
    entry.total += s.summary.total;
    bySweep.set(name, entry);
  }
  return [...bySweep.values()].sort((a, b) => String(b.lastRun || '').localeCompare(String(a.lastRun || '')));
}

function sweepUsageView(orgScope) {
  const day = _sweepNow().toISOString().slice(0, 10);
  return {
    day,
    model_calls_today: readSweepUsage(orgScope, day),
    daily_cap: SWEEP_LIMITS.daily_model_calls_per_org,
    per_run_cap: SWEEP_LIMITS.max_model_calls_per_run,
  };
}

/** GET /sweeps: the caller org's sweeps with lifecycle counts, plus today's model-call usage against the caps. */
router.get('/sweeps', async (req, res) => {
  const orgScope = await resolveCallerFindingsRoot(req);
  if (!orgScope) return refuseNoOrg(res);
  res.json({ sweeps: listOrgSweeps(orgScope), usage: sweepUsageView(orgScope), limits: SWEEP_LIMITS });
});

/** GET /sweeps/:sweep: every target record of one sweep in full. 404 when the caller org has none (existence is never confirmed). */
/**
 * POST /sweeps/:sweep/archive (quox#2066, ROADY 2026-12-01): an org owner or admin moves the caller org's sweep aside
 * so it stops listing.
 * The durable <sweep>/ directory is MOVED to .archived/<sweep>__<UTC stamp> under the same org root, never deleted;
 * every list skips dot-directories. Another org's sweep, an unknown one and a seed-only one answer 404 (nothing in
 * this org's durable root to move). Witnessed with a lens.sweep.archived AEE envelope after the move.
 */
router.post('/sweeps/:sweep/archive', async (req, res) => {
  const orgScope = await resolveCallerFindingsRoot(req);
  if (!orgScope) return refuseNoOrg(res);
  // VULCAN 2026-12-01: archive HIDES a whole finding set (unlike run and accept-risk, which add records), so only an
  // org owner or admin may do it; checked before the sweep is looked up, so a member learns nothing about which exist.
  const role = req.user && req.user.dashboardRole;
  if (role !== 'owner' && role !== 'admin') {
    res.status(403).json({ error: 'org admin required to archive a sweep', error_code: 'admin_required' });
    return;
  }
  const sweep = String(req.params.sweep || '');
  // Same name rule as POST /sweeps (no dots, so never '.archived' or '..').
  if (!SWEEP_NAME_RE.test(sweep) || (orgScope.legacy && sweep === ORG_FINDINGS_DIRNAME)) {
    res.status(400).json({ error: 'invalid sweep', detail: 'a sweep name is letters, digits, dash or underscore, and starts with a letter or digit' });
    return;
  }
  const from = path.join(orgScope.root, sweep);
  let targets = 0;
  try {
    if (!fs.statSync(from).isDirectory()) throw new Error('not a directory');
    targets = fs.readdirSync(from).filter((f) => f.endsWith('.json')).length;
  } catch {
    res.status(404).json({ error: 'not found', detail: `no sweep "${sweep}" for your org` });
    return;
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const archivedAs = `${sweep}__${stamp}`;
  const to = path.join(orgScope.root, '.archived', archivedAs);
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
  } catch (err) {
    console.warn('[QuoxLens archive] move failed:', err.message);
    res.status(500).json({ error: 'archive failed', detail: 'the sweep could not be moved; nothing was changed' });
    return;
  }
  res.json({ sweep, archived_as: archivedAs, targets });
  try {
    _storeAuditEnvelope({
      v: '1', id: generateApplicationId('LENS_ARCHIVE'), ts: new Date().toISOString(), type: 'event',
      from: req.user?.id ? `human.${req.user.id}` : 'system', to: 'audit.lens', intent: 'lens.sweep.archived',
      corr: `LENS_ARCHIVE_${Date.now()}`, reply_to: null, payload: { sweep, archived_as: archivedAs, targets },
      priority: 'normal', org_id: orgScope.orgId,
    });
  } catch (err) {
    console.warn('[QuoxLens archive] evidence persistence failed (non-fatal):', err.message);
  }
});

router.get('/sweeps/:sweep', async (req, res) => {
  const orgScope = await resolveCallerFindingsRoot(req);
  if (!orgScope) return refuseNoOrg(res);
  const { sweep } = req.params;
  if (!validScopeSegments([sweep], orgScope)) {
    sweepBad(res, `sweep "${sweep}" must be a plain name`, 'invalid scope');
    return;
  }
  const targets = [];
  for (const s of listFindingScopes(orgScope)) {
    if (!s.scope.startsWith(`${sweep}/`)) continue;
    const data = loadFindingScope(s.scope, orgScope);
    if (!data) continue;
    const findings = Array.isArray(data.findings) ? data.findings : [];
    targets.push({
      scope: s.scope,
      target: data.target || null,
      url: data.url || null,
      lastRun: data.lastRun || null,
      verdict: data.verdict || null,
      findings,
      summary: summarise(findings),
    });
  }
  if (!targets.length) {
    res.status(404).json({ error: `no sweep "${sweep}"` });
    return;
  }
  res.json({ sweep, targets });
});

router.post('/sweeps', async (req, res) => {
  const orgScope = await resolveCallerFindingsRoot(req);
  if (!orgScope) return refuseNoOrg(res);

  const parsed = parseSweepBody(req.body);
  if (parsed.error) { sweepBad(res, parsed.error); return; }
  const { sweep, targets, lensIds, depth, allowUnproven } = parsed;

  const lenses = [];
  for (const id of lensIds) {
    try {
      lenses.push(loadLens(id));
    } catch {
      sweepBad(res, `no Lens found for id "${id}"`, 'unknown lens');
      return;
    }
  }
  const isUnproven = await getIsUnproven();
  const unprovenLenses = lenses.filter((lens) => isUnproven(lens.id)).map((lens) => lens.id);
  if (unprovenLenses.length && !allowUnproven) {
    sweepBad(res, `${unprovenLenses.join(', ')} ${unprovenLenses.length === 1 ? 'has' : 'have'} no measured lift over baseline; send allow_unproven: true to sweep with ${unprovenLenses.length === 1 ? 'it' : 'them'} anyway`, 'unproven lens', 400, { unproven_lenses: unprovenLenses });
    return;
  }

  // Containment for every file this run could write, before any call.
  for (const t of targets) {
    for (const lens of lenses) {
      if (!resolveFindingsRecordPath(sweep, `${t.id}${SWEEP_LENS_SEP}${lens.id}`, orgScope)) {
        sweepBad(res, `sweep "${sweep}" / target "${t.id}" escapes the findings directory`, 'invalid scope');
        return;
      }
    }
  }

  // Cost cap, leg 1: per run, in model calls and in reserved depth-profile ceilings.
  const planned = targets.length * lenses.length;
  if (planned > SWEEP_LIMITS.max_model_calls_per_run) {
    sweepBad(res, `this sweep is ${targets.length} target(s) x ${lenses.length} lens(es) = ${planned} model calls; one run may make at most ${SWEEP_LIMITS.max_model_calls_per_run}. Split it into smaller runs.`, 'over_run_cap', 400, { limits: SWEEP_LIMITS });
    return;
  }
  const perTarget = lenses.reduce((acc, lens) => {
    const p = depthProfile(lens, depth);
    return { tokens: acc.tokens + p.max_tokens, usd: acc.usd + p.max_usd };
  }, { tokens: 0, usd: 0 });
  const reservedCeiling = { tokens: perTarget.tokens * targets.length, usd: perTarget.usd * targets.length };
  if (budgetGuard(reservedCeiling, PANEL_BUDGET_CEILING) === 'exceeded') {
    sweepBad(res, `this sweep would reserve ${reservedCeiling.tokens} tokens / $${reservedCeiling.usd.toFixed(2)} against a per-run ceiling of ${PANEL_BUDGET_CEILING.max_tokens} tokens / $${PANEL_BUDGET_CEILING.max_usd.toFixed(2)}. Use fewer targets or lenses, or depth quick.`, 'over_run_cap', 400, { limits: SWEEP_LIMITS });
    return;
  }

  // Cost cap, leg 2: per org per UTC day. Reserve the whole run up front (sync), refund what was not spent.
  const day = _sweepNow().toISOString().slice(0, 10);
  const used = readSweepUsage(orgScope, day);
  if (used + planned > SWEEP_LIMITS.daily_model_calls_per_org) {
    sweepBad(res, `your organisation has used ${used} of ${SWEEP_LIMITS.daily_model_calls_per_org} lens sweep model calls today (UTC ${day}); this run needs ${planned}. The allowance resets at 00:00 UTC.`, 'daily_cap_reached', 429, { usage: { day, model_calls_today: used, daily_cap: SWEEP_LIMITS.daily_model_calls_per_org } });
    return;
  }
  adjustSweepUsage(orgScope, day, planned);

  const sweepMod = await getSweepModule();
  const { reconcile } = require('../lib/lensFindings.js');
  const now = new Date().toISOString();
  const results = [];
  const failedTargets = [];
  let calls = 0;
  const callUsage = [];

  try {
    for (const target of targets) {
      let text;
      try {
        text = await resolveSweepTargetText(target, orgScope.orgId, sweepMod.extractTextFromHtml);
      } catch (err) {
        // A target that could not be read is NOT reconciled: zero findings would read as "everything got fixed".
        failedTargets.push({ id: target.id, url: target.url, error: String((err && err.message) || err) });
        continue;
      }
      const label = target.url || target.title || target.id;
      for (const lens of lenses) {
        const fileTarget = `${target.id}${SWEEP_LENS_SEP}${lens.id}`;
        let panelResult;
        try {
          calls += 1;
          panelResult = await runPanel({
            lenses: [lens],
            artifact: { id: target.id, title: target.title || label, text },
            rotation: 'blind',
            depth,
            runModelFn: _runModelFn || undefined,
          });
        } catch (err) {
          failedTargets.push({ id: target.id, lens_id: lens.id, url: target.url, error: `lens run failed: ${err.message}` });
          continue;
        }
        const single = panelResult.verdicts[0] || null;
        callUsage.push(single ? single.model_usage || null : null);
        const current = (single && single.findings) || [];
        let previous = sweepMod.loadSweepFindingsAt(orgScope.root, sweep, fileTarget);
        const durablePath = path.join(orgScope.root, sweep, `${fileTarget}.json`);
        if (!fs.existsSync(durablePath) && orgScope.seedRoot) previous = sweepMod.loadSweepFindingsAt(orgScope.seedRoot, sweep, fileTarget);
        const merged = reconcile(previous, current, now, { artifactText: text });
        const verdict = (single && single.verdict) || null;
        sweepMod.saveSweepFindingsAt(orgScope.root, sweep, fileTarget, merged, {
          url: label,
          verdict,
          artifactText: text,
          lastRun: now,
        });
        results.push({
          id: fileTarget,
          target: target.id,
          lens_id: lens.id,
          url: label,
          scope: `${sweep}/${fileTarget}`,
          findings: merged,
          verdict,
          summary: summarise(merged, now),
        });
      }
    }
  } finally {
    if (calls < planned) adjustSweepUsage(orgScope, day, calls - planned);
  }

  if (results.length === 0) {
    res.status(422).json({
      error: 'no_target_swept',
      detail: 'no target could be read or swept, so no findings were written',
      failed_targets: failedTargets,
      model_calls: calls,
    });
    return;
  }

  const digest = sweepMod.buildDigest(sweep, results, failedTargets, now);
  const summed = sumModelUsage(callUsage);
  const corr = generateApplicationId('LENS_SWEEP');
  res.status(200).json({
    sweep,
    org_id: orgScope.orgId,
    lenses: lenses.map((l) => ({ id: l.id, version: l.version || null, unproven: unprovenLenses.includes(l.id) })),
    depth,
    model_calls: calls,
    results: results.map(({ findings, ...rest }) => ({ ...rest, findings_count: findings.length })),
    failed_targets: failedTargets,
    digest,
    usage: summed.usage ? { ...summed.usage, source: USAGE_SOURCE } : null,
    ...(summed.usage ? {} : { usage_reason: summed.reason }),
    budget: { reserved_ceiling: reservedCeiling, ceiling: { ...PANEL_BUDGET_CEILING } },
    limits: SWEEP_LIMITS,
    usage_today: sweepUsageView(orgScope),
    evidence: { corr },
  });

  // Evidence: after the response, never allowed to affect it (same posture as /apply and /panel).
  try {
    const actor = req.user?.id || null;
    const payload = {
      sweep,
      lens_ids: lensIds,
      depth,
      targets: targets.map((t) => ({ id: t.id, kind: t.url ? 'url' : 'text', url: t.url || null })),
      model_calls: calls,
      scopes: results.map((r) => r.scope),
      counts: digest.counts,
      needs_attention: digest.needsAttention.length,
      failed_targets: failedTargets.map((f) => ({ id: f.id, lens_id: f.lens_id || null, error: f.error })),
      unproven_lenses: unprovenLenses,
    };
    _storeAuditEnvelope({
      v: '1',
      id: generateApplicationId('LENS_SWEEP_EVT'),
      ts: now,
      type: 'event',
      from: actor ? `human.${actor}` : (req.service === true ? 'service' : 'system'),
      to: 'audit.lens',
      intent: 'lens.sweep.run',
      corr,
      reply_to: null,
      payload,
      priority: 'normal',
      org_id: orgScope.orgId,
    });
    if (_voltEmitter) {
      const runId = _voltEmitter.startRun(corr, { org_id: orgScope.orgId });
      _voltEmitter.emit(runId, 'lens.sweep.recorded', { sweep: payload });
      _voltEmitter.completeRun(runId);
    }
  } catch (err) {
    console.warn('[QuoxLens sweep] evidence persistence failed (non-fatal):', err.message);
  }
});

module.exports = {
  router,
  setAuditFn,
  setVoltEmitter,
  setRunModelFn,
  setIsUnprovenFn,
  setOwnerOrgResolver,
  setSweepFetchFn,
  setSweepNowFn,
  SWEEP_LIMITS,
  PANEL_DEFAULT_BUDGET,
  PANEL_BUDGET_CEILING,
  PANEL_DEFAULT_LENSES,
  // Exported for tests only — pure functions, no request/response coupling.
  panelConsensus,
  listLensIds,
  listResultFiles,
  latestResultForLens,
  listFindingScopes,
  loadFindingScope,
  resolveFindingsRecordPath,
  callerOrgId,
  resolveArtifactText,
  generateApplicationId,
};
