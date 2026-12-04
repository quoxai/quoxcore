/**
 * Org-scoped Wazuh deploy history (wazuh.db deploy_log). Rows carry org_id (migration 001); reads
 * filter by the caller's org and never return rows with a NULL org_id (legacy rows predate scoping).
 */
'use strict';

function createDeployLog(db) {
  return {
    log(orgId, hostname, ip, sshUser, success, message) {
      if (!db) return;
      try {
        db.prepare('INSERT INTO deploy_log (hostname, ip, ssh_user, success, message, org_id) VALUES (?, ?, ?, ?, ?, ?)')
          .run(hostname, ip, sshUser || 'unknown', success ? 1 : 0, (message || '').slice(0, 500), orgId || null);
      } catch (err) {
        console.error('[Wazuh DB] Failed to log deploy:', err.message);
      }
    },
    history(orgId, limit = 200, host = null) {
      if (!db || !orgId) return [];
      try {
        if (host) {
          return db.prepare(
            'SELECT hostname, ip, ssh_user, success, message, deployed_at FROM deploy_log WHERE org_id = ? AND hostname = ? ORDER BY deployed_at DESC, id DESC LIMIT ?'
          ).all(orgId, host, limit);
        }
        return db.prepare(
          'SELECT hostname, ip, ssh_user, success, message, deployed_at FROM deploy_log WHERE org_id = ? ORDER BY deployed_at DESC LIMIT ?'
        ).all(orgId, limit);
      } catch (err) {
        console.error('[Wazuh DB] Failed to read deploy log:', err.message);
        return [];
      }
    },
    /**
     * WAZ P7: this org's deploys since an ISO time, for incident context. STRICT: an absent db or a failed read
     * THROWS, so a broken store is reported as `unavailable`, never as "no deploys".
     */
    since(orgId, sinceIso, limit = 500) {
      if (!db) throw new Error('wazuh deploy log not initialised');
      if (!orgId) throw new Error('orgId required');
      const s = new Date(sinceIso);
      if (Number.isNaN(s.getTime())) throw new Error('since must be an ISO time');
      // deployed_at is SQLite CURRENT_TIMESTAMP ('YYYY-MM-DD HH:MM:SS', UTC).
      const floor = s.toISOString().replace('T', ' ').slice(0, 19);
      return db.prepare('SELECT hostname, ip, success, deployed_at FROM deploy_log WHERE org_id = ? AND deployed_at >= ? ORDER BY deployed_at DESC LIMIT ?')
        .all(orgId, floor, Math.min(Math.max(parseInt(limit, 10) || 500, 1), 1000));
    },
    latestPerHost(orgId, host = null) {
      if (!db || !orgId) return [];
      try {
        // WAZ-11: optional exact hostname filter (SEER case reach-mon-wazuh-deploy-history).
        return db.prepare(`
          SELECT d.hostname, d.ip, d.ssh_user, d.success, d.message, d.deployed_at
          FROM deploy_log d
          INNER JOIN (SELECT hostname, MAX(id) AS max_id FROM deploy_log WHERE org_id = ?${host ? ' AND hostname = ?' : ''} GROUP BY hostname) latest
          ON d.id = latest.max_id
          ORDER BY d.deployed_at DESC
        `).all(...(host ? [orgId, host] : [orgId]));
      } catch (err) {
        console.error('[Wazuh DB] Failed to read latest deploys:', err.message);
        return [];
      }
    },
  };
}

/** GET deploy-history handler. The org comes from the authenticated principal only. */
function deployHistoryRoute(deployLog) {
  return (req, res) => {
    const orgId = req.user && (req.user.org_id || req.user.orgId);
    if (!orgId) return res.status(403).json({ success: false, error: 'organisation required', error_code: 'org_required' });
    const mode = req.query.mode || 'latest';
    const limit = Math.min(parseInt(req.query.limit) || 200, 1000);
    // WAZ-11: ?host=<exact hostname>; anything outside [A-Za-z0-9._-] is refused, never matched loosely.
    const rawHost = req.query.host;
    let host = null;
    if (rawHost !== undefined && rawHost !== '') {
      if (typeof rawHost !== 'string' || rawHost.length > 253 || !/^[A-Za-z0-9._-]+$/.test(rawHost)) {
        return res.status(400).json({ success: false, error: 'host must be a hostname (letters, digits, . _ -)', error_code: 'bad_host' });
      }
      host = rawHost;
    }
    if (mode === 'all') return res.json({ success: true, deploys: deployLog.history(orgId, limit, host) });
    return res.json({ success: true, deploys: deployLog.latestPerHost(orgId, host) });
  };
}

module.exports = { createDeployLog, deployHistoryRoute };
