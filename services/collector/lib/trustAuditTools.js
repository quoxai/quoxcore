'use strict';
/**
 * TRUST-LAYER AUDITUS-B: AUDITUS's trust-layer tools (the existing aocl-compliance-suite specialist owns the audit).
 *
 *   trust_audit_history  read   this org's recent `quox trust audit` runs, or one run with every check result
 *   trust_keys_list      read   the served key set: configured or not, verified against the pinned root, the keys
 *   trust_audit_run      write  run every trust check now, store the run and WARD-witness it
 *
 * Same store and path as the routes: runForOrg / listForOrg / getForOrg from lib/trustAudit/routes.js (the handlers
 * mountTrustAuditRoutes built), and keysetSource.loadTrustContext (what GET /.well-known/quox-keyset.json serves). The
 * org is the turn's (ctx.orgId) and nothing else; an org, actor, path or root in the input is never read. Kept beside
 * lib/wazuhReportVerifyTools.js the way that module is: it reads the collector's own store, in-process.
 */

const RUN_ID_RE = /^TAR_[A-Za-z0-9-]{1,64}$/;
const HISTORY_DEFAULT = 10;
const HISTORY_MAX = 50;

let _deps = null;
/** Test-only: override { loadTrustContext, getService }. null restores the real modules. */
function _setDepsForTest(d) { _deps = d || null; }

function getService() {
  if (_deps && typeof _deps.getService === 'function') return _deps.getService();
  return require('./trustAudit/routes.js').getTrustAuditService();
}
function loadTrustContext() {
  if (_deps && typeof _deps.loadTrustContext === 'function') return _deps.loadTrustContext();
  return require('./trust/keysetSource.js').loadTrustContext();
}

const ORG_REQUIRED = { success: false, error: 'org_required', message: 'No organization context, so no trust audit run was read or started.' };
const UNAVAILABLE = { success: false, error: 'trust_audit_unavailable', message: 'The trust audit routes are not loaded on this collector, so nothing was read or run. This is not an empty history.' };

const pct = (score) => (typeof score === 'number' && Number.isFinite(score) ? Math.round(score * 1000) / 10 : null);

/** What chat needs from a stored run: the score plainly, the counts, and whether WARD witnessed it. */
function shapeRun(run, { withChecks }) {
  if (!run) return null;
  const ev = run.evidence || {};
  const out = {
    run_id: run.run_id,
    started_at: run.started_at,
    finished_at: run.finished_at,
    score: run.score,
    score_percent: pct(run.score),
    counts: run.counts,
    witnessed: !!ev.witnessed,
    ward_entry_id: run.ward_entry_id || null,
    envelope_id: run.envelope_id || null,
    results_sha256: run.results_sha256,
    triggered_by: run.triggered_by,
  };
  if (!ev.witnessed && ev.reason) out.witness_reason = ev.reason;
  if (withChecks) {
    out.checks = (run.results || []).map((r) => {
      const c = { id: r.id, title: r.title, phase: r.phase, status: r.status, detail: r.detail };
      if (r.label) c.label = r.label;
      return c;
    });
  }
  return out;
}

const SCORE_NOTE = 'score = (pass + pinned) / (pass + pinned + fail + error); not_built checks are listed with the phase that builds them and are not in the score; pinned means covered by a named regression test, not probed live; an error means the check could not run, never that it passed.';

function failOut(out) {
  return { success: false, error: (out.body && out.body.error) || 'trust_audit_failed', message: (out.body && out.body.detail) || `the trust audit store answered ${out.status}` };
}

const TRUST_AUDIT_TOOLS = {
  trust_audit_history: {
    name: 'trust_audit_history',
    description: "This org's trust-layer audit runs (`quox trust audit history`): newest first with each run's score, pass/fail/error counts and whether WARD witnessed it. Pass run_id for one run with every check result (id, phase, status, detail). Use it for 'how healthy is our trust layer', 'what was the last trust audit score', 'show past trust audit runs'. Read-only: it never starts a run. When there are no runs, say so; that is not a score.",
    input_schema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'A run id such as TAR_<uuid>; omit to list recent runs (the newest is returned as latest with its checks)' },
        limit: { type: 'number', description: `How many runs to list (default ${HISTORY_DEFAULT}, max ${HISTORY_MAX})` },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      const orgId = ctx && ctx.orgId;
      if (!orgId) return ORG_REQUIRED;
      const id = input && typeof input.run_id === 'string' && input.run_id !== '' ? input.run_id : undefined;
      if (id !== undefined && !RUN_ID_RE.test(id)) {
        return { success: false, error: 'invalid_run_id', message: 'A run id looks like TAR_ followed by letters, digits and dashes (see the history list); nothing was read.' };
      }
      const svc = getService();
      if (!svc) return UNAVAILABLE;
      if (id !== undefined) {
        const one = svc.getForOrg(orgId, id);
        if (one.status !== 200) return one.status === 404 ? { success: false, error: 'not_found', message: `No trust audit run ${id} in this organization.` } : failOut(one);
        return { success: true, run: shapeRun(one.body.run, { withChecks: true }), score_rule: SCORE_NOTE };
      }
      const n = Math.min(HISTORY_MAX, Math.max(1, Number.parseInt(input && input.limit, 10) || HISTORY_DEFAULT));
      const list = svc.listForOrg(orgId, { limit: n });
      if (list.status !== 200) return failOut(list);
      const runs = (list.body.runs || []).map((r) => shapeRun(r, { withChecks: false }));
      let latest = null;
      if (runs.length) {
        const full = svc.getForOrg(orgId, runs[0].run_id);
        latest = full.status === 200 ? shapeRun(full.body.run, { withChecks: true }) : runs[0];
      }
      return {
        success: true,
        runs,
        latest,
        ...(runs.length ? {} : { message: 'No trust audit has been run in this organization yet, so there is no score. Running one (trust_audit_run) stores and witnesses a run.' }),
        score_rule: SCORE_NOTE,
      };
    },
  },

  trust_keys_list: {
    name: 'trust_keys_list',
    description: "The key set this instance serves at /.well-known/quox-keyset.json and every verifier resolves signer key ids against: whether one is configured, whether its signature verified against the pinned root key (signed), its issuer, seq and each key's id, purposes, validity window and status (active / retired / revoked). Use it for 'is our key set signed', 'which keys sign our receipts', 'which WARD key is active'. Read-only; no key material is returned. Not configured means verifiers use the single pinned WARD key.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (_input, ctx) => {
      if (!(ctx && ctx.orgId)) return { ...ORG_REQUIRED, message: 'No organization context, so the key set was not read.' };
      let t;
      try { t = loadTrustContext(); } catch (err) {
        return { success: false, signed: false, error: 'keyset_unreadable', message: String((err && err.message) || err).slice(0, 200) };
      }
      if (!t || !t.configured) {
        return { success: true, keyset: 'not configured', signed: false, keys: [],
          message: 'No key set is configured on this instance: verifiers use the single pinned WARD key. An instance admin configures one with `quox trust keys config set --path <file> --root <public key>`.' };
      }
      if (!t.ok) {
        return { success: false, keyset: 'configured', signed: false, error: t.code, message: `The configured key set does not verify (${t.code}): ${t.detail || 'no detail'}. Verifiers refuse it rather than fall back to the single key.` };
      }
      const describeKeys = require('./trust/core.js').describeKeys;
      const keys = describeKeys((t.ctx && t.ctx.keyset) || { keys: [] });
      return {
        success: true,
        keyset: 'configured',
        signed: true,
        verified_against_root: t.root_key_id,
        issuer: t.issuer,
        seq: t.seq,
        issued_at: (t.ctx && t.ctx.keyset && t.ctx.keyset.issued_at) || null,
        keys,
        note: 'signed = the key set signature verified against the root key this instance pins (trust.root_public_key). An outside checker pins that root out of band: `quox trust keys list --root <public key>`.',
      };
    },
  },

  trust_audit_run: {
    name: 'trust_audit_run',
    description: "Run the trust-layer self-audit now (`quox trust audit`): every trust check (public WARD verify, the served WARD key, the TSA-anchored tip, the public facts receipt, public verify failing closed), scored, stored for this org and WARD-witnessed. Returns the run id, score, counts, each check's status and whether WARD witnessed the run. Use it only when someone asks to run, re-run or start a trust audit; for the current or last score read trust_audit_history. It stores a new run; it changes no key, setting or host. Runs are limited to one per organization per minute: inside that window the latest run is returned with reused: true and next_allowed_at, and nothing new is stored or witnessed.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (_input, ctx) => {
      const orgId = ctx && ctx.orgId;
      if (!orgId) return ORG_REQUIRED;
      const svc = getService();
      if (!svc) return UNAVAILABLE;
      const actor = ctx.userId ? `human.${ctx.userId}` : `agent.${ctx.agentId || 'auditus'}`;
      const out = await svc.runForOrg(orgId, actor);
      if (out.status !== 200) return failOut(out);
      if (out.body.reused) {
        // Per-org cooldown (WARD is permanent): the latest run is answered again; nothing new was stored or witnessed.
        return {
          success: true,
          reused: true,
          reused_from: out.body.reused_from,
          next_allowed_at: out.body.next_allowed_at,
          ...shapeRun(out.body.run, { withChecks: true }),
          message: `No new run was started: this organization's latest trust audit (${out.body.reused_from}) is ${out.body.age_seconds} s old, so it is answered again and nothing new was stored or witnessed. The next run is allowed at ${out.body.next_allowed_at}.`,
          score_rule: SCORE_NOTE,
        };
      }
      return { success: true, ...shapeRun(out.body.run, { withChecks: true }), score_rule: SCORE_NOTE };
    },
  },
};

module.exports = { TRUST_AUDIT_TOOLS, _setDepsForTest, RUN_ID_RE };
