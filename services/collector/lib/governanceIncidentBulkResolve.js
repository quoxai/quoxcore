/**
 * VULCAN (owner 2026-11-17, option a): the governed bulk close for evidence_mismatch incidents raised by the
 * reconciler's integrity pass (corr qtrust:integrity:<chain_id>:<seq>, lib/evidenceReconciler.js).
 *
 * POST /governance/incidents/resolve-bulk
 *   body { corr_prefix, title_contains, witnessed_before (ISO), status: resolved|closed|false_positive,
 *          resolution (required, <=500), dry_run (default TRUE), max (default and ceiling 300000) }
 *
 * This is a one-recipe-defect tool, not a general eraser:
 *   - corr_prefix MUST start with "qtrust:integrity:" (anything else is a 400);
 *   - only rows that are status 'open', incident_type 'evidence_mismatch', in the reconciler's org (incidentOrgId,
 *     the instance-level org the reconciler raises into), whose corr starts with the prefix and title contains the text;
 *   - witnessed_before is checked against the WARD entry's witnessed_at for the (chain_id, seq) parsed from the corr,
 *     NEVER the incident's created_at; a row with no readable WARD entry is never matched (fail closed);
 *   - caller: a signed-in PERSON (agent tokens, residents and the service key refused) with an owner/admin role,
 *     of the instance operator org or an instance admin (isOperator, fail closed). These rows are the instance's
 *     evidence integrity findings, so a tenant admin cannot touch them;
 *   - dry_run is the default; a real run needs dry_run === false;
 *   - a real run changes status, resolution, resolved_at, resolved_by and updated_at only; nothing is deleted. It
 *     updates in chunked transactions with an event-loop yield between chunks, re-checks status='open' per row, and
 *     emits ONE witnessed quox.governance.incidents.bulk_resolved envelope (count, criteria, actor, first/last id,
 *     resolution LENGTH only) instead of one envelope per row. A re-run matches 0.
 */

'use strict';

const { deriveActorType } = require('../utils/actorType.js');
const { TERMINAL_STATUSES, RESOLUTION_MAX } = require('./governanceIncidentLifecycle.js');

const BULK_RESOLVED_INTENT = 'quox.governance.incidents.bulk_resolved';
const REQUIRED_PREFIX = 'qtrust:integrity:';
const MAX_CEILING = 300000;
const TITLE_MAX = 200;
const SAMPLE_SIZE = 5;
const ADMIN_ROLES = new Set(['owner', 'admin']);

const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

// qtrust:integrity:<chain_id>:<seq>; chain ids contain ':' (ward:org/quox/env/production) so split on the LAST one.
function parseIntegrityCorr(corr) {
  if (typeof corr !== 'string' || !corr.startsWith(REQUIRED_PREFIX)) return null;
  const rest = corr.slice(REQUIRED_PREFIX.length);
  const i = rest.lastIndexOf(':');
  if (i <= 0) return null;
  const seqText = rest.slice(i + 1);
  if (!/^\d+$/.test(seqText)) return null;
  return { chainId: rest.slice(0, i), seq: Number(seqText) };
}

let inFlight = false;

function createIncidentBulkResolveHandler({
  getDb, audit, getWardLookup, isOperator, incidentOrgId = 'default', chunkSize = 5000,
} = {}) {
  return async function incidentBulkResolveHandler(req, res) {
    const db = typeof getDb === 'function' ? getDb() : null;
    if (!db) return res.status(503).json({ success: false, error: 'Incident storage not available' });

    const user = req.user;
    if (!user || !user.id || deriveActorType(req) !== 'human' || !ADMIN_ROLES.has(user.dashboardRole)) {
      return res.status(403).json({
        success: false,
        error: 'bulk resolving incidents needs a signed-in person with the owner or admin role; a service key or agent token cannot',
        error_code: 'human_admin_required',
      });
    }
    let operator = false;
    try { operator = typeof isOperator === 'function' ? (await isOperator(req)) === true : false; } catch { operator = false; }
    if (!operator) {
      return res.status(403).json({
        success: false,
        error: 'these are the instance evidence integrity incidents: only an admin of the instance operator org (or an instance admin) can bulk resolve them',
        error_code: 'operator_required',
      });
    }
    const actor = String(user.id);

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const corrPrefix = typeof body.corr_prefix === 'string' ? body.corr_prefix : '';
    if (!corrPrefix.startsWith(REQUIRED_PREFIX) || corrPrefix.length <= REQUIRED_PREFIX.length) {
      return res.status(400).json({
        success: false,
        error: `corr_prefix must start with "${REQUIRED_PREFIX}" and name a chain: this verb closes evidence integrity findings only`,
        error_code: 'corr_prefix_not_allowed',
      });
    }
    const titleContains = typeof body.title_contains === 'string' ? body.title_contains : '';
    if (!titleContains.trim() || titleContains.length > TITLE_MAX) {
      return res.status(400).json({ success: false, error: `title_contains is required (1-${TITLE_MAX} characters)` });
    }
    const cutMs = typeof body.witnessed_before === 'string' ? Date.parse(body.witnessed_before) : NaN;
    if (!Number.isFinite(cutMs)) {
      return res.status(400).json({ success: false, error: 'witnessed_before must be an ISO timestamp' });
    }
    const witnessedBefore = new Date(cutMs).toISOString();
    const status = body.status;
    if (!TERMINAL_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, error: `status must be one of: ${TERMINAL_STATUSES.join(', ')}` });
    }
    const resolution = typeof body.resolution === 'string' ? body.resolution.trim() : '';
    if (!resolution) return res.status(400).json({ success: false, error: 'a resolution is required' });
    if (resolution.length > RESOLUTION_MAX) {
      return res.status(400).json({ success: false, error: `resolution is at most ${RESOLUTION_MAX} characters` });
    }
    let max = MAX_CEILING;
    if (body.max !== undefined && body.max !== null) {
      max = Number(body.max);
      if (!Number.isInteger(max) || max < 1 || max > MAX_CEILING) {
        return res.status(400).json({ success: false, error: `max must be an integer from 1 to ${MAX_CEILING}` });
      }
    }
    const dryRun = body.dry_run !== false;
    if (!dryRun && typeof audit !== 'function') {
      return res.status(503).json({ success: false, error: 'the audit store is unavailable, so a real run would not be witnessed; nothing was changed', error_code: 'audit_unavailable' });
    }

    let lookup = null;
    try { lookup = typeof getWardLookup === 'function' ? await getWardLookup() : null; } catch { lookup = null; }
    if (typeof lookup !== 'function') {
      return res.status(503).json({ success: false, error: 'WARD is unavailable, so witnessed_before cannot be checked; nothing was changed', error_code: 'ward_unavailable' });
    }

    if (inFlight) {
      return res.status(409).json({ success: false, error: 'a bulk resolve is already running; try again when it finishes', error_code: 'bulk_in_flight' });
    }
    inFlight = true;
    try {
      const criteria = {
        corr_prefix: corrPrefix, title_contains: titleContains, witnessed_before: witnessedBefore, status,
        incident_type: 'evidence_mismatch', org_id: incidentOrgId, only_status: 'open',
      };
      const rows = db.prepare(`
        SELECT id, corr FROM governance_incidents
         WHERE org_id = ? AND status = 'open' AND incident_type = 'evidence_mismatch'
           AND substr(corr, 1, ?) = ? AND instr(title, ?) > 0
         ORDER BY created_at, id
      `).all(incidentOrgId, corrPrefix.length, corrPrefix, titleContains);

      const matched = [];
      const skipped = { no_ward_entry: 0, witnessed_after: 0, bad_corr: 0 };
      let oldest = null;
      let newest = null;
      for (let i = 0; i < rows.length; i++) {
        if (i > 0 && i % chunkSize === 0) await yieldLoop();
        const row = rows[i];
        const ref = parseIntegrityCorr(row.corr);
        if (!ref) { skipped.bad_corr++; continue; }
        let entry = null;
        try { entry = lookup(ref.chainId, ref.seq); } catch { entry = null; }
        const wMs = entry && typeof entry.witnessed_at === 'string' ? Date.parse(entry.witnessed_at) : NaN;
        if (!Number.isFinite(wMs)) { skipped.no_ward_entry++; continue; }
        if (wMs >= cutMs) { skipped.witnessed_after++; continue; }
        matched.push(row.id);
        if (!oldest || wMs < oldest.ms) oldest = { ms: wMs, id: row.id, seq: ref.seq, witnessed_at: entry.witnessed_at };
        if (!newest || wMs > newest.ms) newest = { ms: wMs, id: row.id, seq: ref.seq, witnessed_at: entry.witnessed_at };
      }
      const strip = (x) => (x ? { id: x.id, seq: x.seq, witnessed_at: x.witnessed_at } : null);
      const summary = {
        success: true,
        dry_run: dryRun,
        criteria,
        scanned: rows.length,
        matched: matched.length,
        skipped,
        sample: matched.slice(0, SAMPLE_SIZE),
        oldest: strip(oldest),
        newest: strip(newest),
        max,
        capped: matched.length > max,
      };
      if (dryRun) return res.json(summary);

      const todo = matched.slice(0, max);
      const now = new Date().toISOString();
      const upd = db.prepare(`
        UPDATE governance_incidents
           SET status = ?, resolution = ?, resolved_at = COALESCE(resolved_at, ?), resolved_by = ?, updated_at = ?
         WHERE id = ? AND status = 'open'
      `);
      const runChunk = db.transaction((ids) => {
        let n = 0;
        for (const id of ids) n += upd.run(status, resolution, now, actor, now, id).changes;
        return n;
      });
      let resolved = 0;
      let chunks = 0;
      for (let i = 0; i < todo.length; i += chunkSize) {
        const ids = todo.slice(i, i + chunkSize);
        resolved += runChunk(ids);
        chunks++;
        if (i + chunkSize < todo.length) await yieldLoop();
      }

      let witnessed = { stored: false, reason: 'nothing_changed' };
      if (resolved > 0) {
        try {
          const r = audit({
            type: 'event',
            from: `human.${actor}`,
            to: 'system.governance',
            intent: BULK_RESOLVED_INTENT,
            corr: `governance:incidents:bulk_resolve:${todo[0]}`,
            org_id: incidentOrgId,
            payload: {
              org_id: incidentOrgId,
              actor,
              actor_org_id: user.org_id || null,
              count: resolved,
              matched: matched.length,
              criteria,
              to_status: status,
              first_id: todo[0],
              last_id: todo[todo.length - 1],
              chunks,
              resolution_length: resolution.length,
              resolved_at: now,
            },
          });
          witnessed = r && typeof r === 'object' ? r : { stored: Boolean(r) };
        } catch (envErr) {
          console.warn('[MON-GOV] bulk_resolved envelope emit failed:', envErr.message);
          witnessed = { stored: false, reason: 'emit_failed' };
        }
      }

      return res.json({ ...summary, resolved, chunks, witnessed });
    } catch (err) {
      console.error('[MON-GOV] Bulk resolve error:', err);
      return res.status(500).json({ success: false, error: 'Bulk resolve failed' });
    } finally {
      inFlight = false;
    }
  };
}

module.exports = {
  createIncidentBulkResolveHandler,
  parseIntegrityCorr,
  BULK_RESOLVED_INTENT,
  REQUIRED_PREFIX,
  MAX_CEILING,
};
