'use strict';

/**
 * devServerRegistryStore.js — per-org dev-server registry (DEVFLEET). Same DI shape as agentFetchAllowlistStore.
 * Every function is bound to an org; rows never cross orgs. Upsert is additive: unspecified fields are kept.
 */

const FIELDS = ['purpose', 'project', 'repo', 'workdir', 'ci', 'user', 'jump', 'lastDeploy'];
const COLUMN = { lastDeploy: 'last_deploy' };
const NAME_RE = /^[A-Za-z0-9._@:\/~+-]{1,128}$/;
const col = (f) => COLUMN[f] || f;

function toEntry(row) {
  const e = {};
  for (const f of FIELDS) if (row[col(f)] != null && row[col(f)] !== '') e[f] = row[col(f)];
  return e;
}

function createDevServerRegistryStore({ getDb, now = () => new Date().toISOString() }) {
  function list({ orgId }) {
    if (!orgId) throw new Error('orgId required');
    const rows = getDb().prepare('SELECT * FROM dev_server_registry WHERE org_id = ? ORDER BY name').all(orgId);
    const servers = {};
    for (const r of rows) servers[r.name] = toEntry(r);
    return servers;
  }
  function upsert({ orgId, name, fields = {}, updatedBy = null }) {
    if (!orgId) throw new Error('orgId required');
    if (!name || !NAME_RE.test(String(name))) return { ok: false, reason: `invalid server name: ${name}` };
    const db = getDb();
    const cur = db.prepare('SELECT * FROM dev_server_registry WHERE org_id = ? AND name = ?').get(orgId, name);
    const next = cur ? toEntry(cur) : {};
    for (const f of FIELDS) {
      const v = fields[f];
      if (v != null && v !== '') next[f] = String(v).slice(0, 1024);
    }
    db.prepare(`INSERT INTO dev_server_registry (org_id, name, purpose, project, repo, workdir, ci, user, jump, last_deploy, updated_by, updated_at)
      VALUES (@org_id, @name, @purpose, @project, @repo, @workdir, @ci, @user, @jump, @last_deploy, @updated_by, @updated_at)
      ON CONFLICT(org_id, name) DO UPDATE SET purpose=@purpose, project=@project, repo=@repo, workdir=@workdir, ci=@ci,
        user=@user, jump=@jump, last_deploy=@last_deploy, updated_by=@updated_by, updated_at=@updated_at`).run({
      org_id: orgId, name, purpose: next.purpose ?? null, project: next.project ?? null, repo: next.repo ?? null,
      workdir: next.workdir ?? null, ci: next.ci ?? null, user: next.user ?? null, jump: next.jump ?? null,
      last_deploy: next.lastDeploy ?? null, updated_by: updatedBy, updated_at: now(),
    });
    return { ok: true, entry: next, created: !cur };
  }
  function remove({ orgId, name }) {
    if (!orgId) throw new Error('orgId required');
    const r = getDb().prepare('DELETE FROM dev_server_registry WHERE org_id = ? AND name = ?').run(orgId, name);
    return { removed: r.changes > 0 };
  }
  return { list, upsert, remove };
}

module.exports = { createDevServerRegistryStore, FIELDS };
