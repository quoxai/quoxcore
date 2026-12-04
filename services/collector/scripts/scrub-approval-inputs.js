#!/usr/bin/env node
'use strict';
/**
 * VULCAN FND_01M7MXX8DE070R4ADTY8KY7W6C one-off: redact the stored input of approvals decided before the
 * redaction rule (and of standing-grant use rows), with the same rule finalize now applies. Pending and
 * resuming rows are never touched, nor any row decided in the last 24 h (VULCAN: a scrubbed old row keeps the
 * raw-input fingerprint too, but only rows that can no longer run are scrubbed). Dry run by default: counts only (per org and per tool), never a value.
 * --apply rewrites the changed rows in one transaction.
 * Run inside the collector container: node scripts/scrub-approval-inputs.js [--apply]
 */
const Database = require('better-sqlite3');
const { redactApprovalInputJson } = require('../lib/approvalInputRedact.js');
const { computeInputFingerprint } = require('../lib/approvalGate.js');

const apply = process.argv.includes('--apply');
const dbPath = process.env.AEE_DB_PATH || '/var/lib/quox/aee.db';
const db = new Database(dbPath, apply ? {} : { readonly: true });

const rows = db.prepare(`
  SELECT approval_id, org_id, tool_name, input_json FROM tool_approvals
  WHERE status IN ('approved', 'denied', 'error', 'withdrawn', 'expired') AND input_json IS NOT NULL
    AND updated_at < ?
`).all(Date.now() - 24 * 60 * 60 * 1000);

const totals = { decided_rows: rows.length, rows_changed: 0 };
const perOrg = {};
const perTool = {};
const changes = [];
for (const r of rows) {
  const next = redactApprovalInputJson(r.tool_name, r.input_json);
  if (next === r.input_json) continue;
  totals.rows_changed += 1;
  perOrg[r.org_id || '(none)'] = (perOrg[r.org_id || '(none)'] || 0) + 1;
  perTool[r.tool_name] = (perTool[r.tool_name] || 0) + 1;
  let fp = null;
  try { fp = computeInputFingerprint(JSON.parse(r.input_json)); } catch { fp = null; }
  changes.push([next, fp, r.approval_id]);
}
if (apply && changes.length) {
  const upd = db.prepare('UPDATE tool_approvals SET input_json = ?, input_fingerprint = COALESCE(input_fingerprint, ?) WHERE approval_id = ?');
  db.transaction((list) => { for (const c of list) upd.run(...c); })(changes);
}
console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', totals, per_org: perOrg, per_tool: perTool }, null, 2));
