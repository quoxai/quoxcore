'use strict';

/**
 * One-time COMMANDERQ P8 migration into commitments.db (AQ-9H LADON Phase 1a, plan v6.2
 * section 3.1.1 "P8 migration", owner S7).
 *
 * Source: volt.db commitment_ledger (lib/artifacts/commitmentLedger.js). Read only; the
 * volt ledger and the signed P8 artifacts are never modified (append-only chain).
 * Target: commitments.db rows with direction='agent_promise', capture_mode='p8_migrated',
 * source_kind='agent_turn', source_ref='volt:<artifact_id>', source_quote=<promise>,
 * commitment_id kept (so the P8 id still resolves), principal = the org's OWNER user,
 * supplied by the operator per org (P8 rows have no person; never guessed). Status:
 * open -> open, fulfilled -> done, cancelled -> dropped, escalated -> escalated.
 *
 * planP8Migration is the dry run: a report with counts and ids only (no promise text), no
 * writes. applyP8Migration writes, in one transaction per run, and is idempotent (a row
 * already present by commitment_id is counted, not rewritten). Rows whose org has no
 * principal are listed under missing_principal and skipped.
 *
 * Runs on the real org ONLY in the owner's section 11 sitting (scripts/commitments-migrate-p8.js).
 */

const store = require('./store.js');

const STATUS_MAP = { open: 'open', fulfilled: 'done', cancelled: 'dropped', escalated: 'escalated' };

function readLedger(voltDb) {
  return voltDb.prepare('SELECT * FROM commitment_ledger ORDER BY created_at ASC, commitment_id ASC').all();
}

function classify(voltDb, principals) {
  const rows = readLedger(voltDb);
  const db = store._db();
  const plan = { rows, toInsert: [], present: [], missing: new Map(), byStatus: {}, unknownStatus: [] };
  for (const r of rows) {
    const principal = principals && typeof principals[r.org_id] === 'string' && principals[r.org_id] ? principals[r.org_id] : null;
    if (!principal) {
      const m = plan.missing.get(r.org_id) || [];
      m.push(r.commitment_id);
      plan.missing.set(r.org_id, m);
      continue;
    }
    const status = STATUS_MAP[r.status];
    if (!status) { plan.unknownStatus.push(r.commitment_id); continue; }
    if (db.prepare('SELECT 1 FROM commitments WHERE commitment_id = ?').get(r.commitment_id)) { plan.present.push(r.commitment_id); continue; }
    plan.toInsert.push({ row: r, principal, status });
    plan.byStatus[status] = (plan.byStatus[status] || 0) + 1;
  }
  return plan;
}

function report(plan, extra = {}) {
  return {
    total: plan.rows.length,
    would_insert: plan.toInsert.length,
    already_present: plan.present.length,
    by_status: plan.byStatus,
    missing_principal: [...plan.missing.entries()].map(([org_id, ids]) => ({ org_id, rows: ids.length, commitment_ids: ids })),
    unknown_status: plan.unknownStatus,
    ...extra,
  };
}

/** Dry run: what would move, by org and status; ids only. */
function planP8Migration(voltDb, { principals = {} } = {}) {
  return report(classify(voltDb, principals), { dry_run: true });
}

/** Apply. Idempotent. Returns the report plus inserted / already_present counts. */
function applyP8Migration(voltDb, { principals = {} } = {}) {
  const plan = classify(voltDb, principals);
  const db = store._db();
  let inserted = 0;
  db.transaction(() => {
    for (const { row: r, principal, status } of plan.toInsert) {
      const ref = `volt:${r.artifact_id || r.commitment_id}`;
      const fields = store.validateAddInput({
        direction: 'agent_promise',
        what: String(r.promise || '').trim() || '(empty P8 promise)',
        source_kind: 'agent_turn',
        source_ref: ref,
        source_quote: String(r.promise || '').trim() || '(empty P8 promise)',
        due_at: r.due_at || null,
      }, { allowAgentPromise: true });
      const closed = status === 'done' || status === 'dropped';
      store._insert({ orgId: r.org_id, principalUserId: principal, actor: { id: 'service.p8-migration', kind: 'service' } }, fields, {
        commitment_id: r.commitment_id,
        status,
        capture_mode: 'p8_migrated',
        quote_verified: false,
        created_by: r.owner ? `p8:${String(r.owner).slice(0, 80)}` : 'p8:unknown',
        created_at: r.created_at,
        closed_at: closed ? (r.resolved_at || r.created_at) : null,
        close_note: r.resolution_note || null,
        artifact_id: r.artifact_id || null,
        op: 'migrate',
        intent: 'migrated',
        history: { from: 'volt.commitment_ledger', p8_status: r.status },
      });
      inserted += 1;
    }
  })();
  return report(plan, { dry_run: false, inserted, already_present: plan.present.length });
}

module.exports = { planP8Migration, applyP8Migration, STATUS_MAP };
