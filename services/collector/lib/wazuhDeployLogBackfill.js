/**
 * WAZ-3: one-time, idempotent backfill for deploy_log rows left org_id NULL by migration 001.
 *
 * Why JS and not an 002 .sql: whether an org "has a Wazuh connection" lives in the credential vault (auth
 * service), not in wazuh.db, so SQL cannot decide it. Rule: if exactly ONE org on this instance can resolve a
 * Wazuh connection, the legacy rows can only have been made by it, so attribute them to it. Zero or several
 * orgs: leave them NULL (never shown to any org, as before).
 * Idempotent: it only touches NULL rows, so once done a rerun updates 0. An org-list failure is reported with
 * retry:true and is NOT treated as "no orgs".
 */
'use strict';

async function backfillDeployLogOrg({ db, listOrgIds, isOrgConfigured, log = console.log }) {
  if (!db) return { updated: 0, reason: 'no_db' };
  const pending = db.prepare('SELECT COUNT(*) AS n FROM deploy_log WHERE org_id IS NULL').get().n;
  if (!pending) return { updated: 0, reason: 'nothing_to_do' };
  const orgIds = await listOrgIds();
  if (!Array.isArray(orgIds)) {
    log(`deploy_log org backfill: could not enumerate orgs, ${pending} legacy rows stay unattributed (will retry)`);
    return { updated: 0, reason: 'orgs_unavailable', retry: true };
  }
  const configured = [];
  for (const o of orgIds) {
    let ok = false;
    try { ok = await isOrgConfigured(o); } catch (err) {
      log(`deploy_log org backfill: Wazuh check failed for org ${o}: ${err.message}`);
      return { updated: 0, reason: 'check_failed', retry: true };
    }
    if (ok) configured.push(o);
  }
  if (configured.length !== 1) {
    const reason = configured.length === 0 ? 'none_configured' : 'ambiguous';
    log(`deploy_log org backfill: ${configured.length} orgs have a Wazuh connection, ${pending} legacy rows left unattributed`);
    return { updated: 0, reason };
  }
  const info = db.prepare('UPDATE deploy_log SET org_id = ? WHERE org_id IS NULL').run(configured[0]);
  log(`deploy_log org backfill: attributed ${info.changes} legacy rows to the only Wazuh org ${configured[0]}`);
  return { updated: info.changes, orgId: configured[0] };
}

module.exports = { backfillDeployLogOrg };
