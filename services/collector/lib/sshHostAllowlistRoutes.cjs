'use strict';
/**
 * DEVSUITE-TERMINAL P13: the write path for the web terminal's per-org SSH host allowlist and pinned host keys
 * (`quox admin webterm ssh-hosts | ssh-host-add | ssh-host-remove`).
 *   GET    /terminal/webterm/ssh-hosts            the caller org's own list: a human owner or admin of that org
 *   PUT    /terminal/webterm/ssh-hosts/:hostId    { host_key }: the INSTANCE OWNER only
 *   DELETE /terminal/webterm/ssh-hosts/:hostId    the INSTANCE OWNER only
 * Instance owner is condition (a)'s rule (isInstanceOwner: role owner in the instance operator org), from the
 * verified token, never the body. Agents, attach and agent-operated sessions are refused (deriveActorType). The org
 * written is always the caller's own (req.user.orgId). host_key is one OpenSSH public key line; host_id must exist in
 * the Bastion registry. Every write is audited (auditOp) and leaves an org_platform_settings_history row.
 */
const {
  readOrgSshHostAllowlist, pinOrgSshHost, unpinOrgSshHost, isInstanceOwner, validatePinnedHostKey,
} = require('./shellSshPolicy.cjs');

const HOST_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/;
const READ_ROLES = new Set(['owner', 'admin']);

function registerSshHostAllowlistRoutes(app, { requireAuth, getDb, resolveOperatorOrg, hostExists, auditOp, deriveActorType }) {
  const human = (req) => deriveActorType(req) === 'human';
  const orgOf = (req) => (req.user && (req.user.orgId || req.user.org_id)) || null;

  // -> null when allowed, else [status, body]
  async function instanceOwnerRefusal(req) {
    if (!human(req)) return [403, { error: 'The SSH host list is changed by a person, not an agent', hint: 'a person signed in as the instance owner has to run this; agents cannot change it.' }];
    let op;
    try { op = await resolveOperatorOrg(); } catch { op = undefined; }
    if (op === undefined) return [503, { error: 'Could not confirm the instance operator org, so nothing was changed' }];
    if (!isInstanceOwner({ role: req.user && req.user.dashboardRole, orgId: orgOf(req) }, op)) {
      return [403, { error: 'Only the instance owner may change the web terminal SSH host list', hint: 'ask the instance owner to add or remove the host.' }];
    }
    return null;
  }

  app.get('/terminal/webterm/ssh-hosts', requireAuth({ required: true }), (req, res) => {
    if (!human(req) || !READ_ROLES.has(req.user && req.user.dashboardRole)) return res.status(403).json({ error: 'Owner or admin role required', hint: 'an org owner or admin can read this list.' });
    try {
      const m = readOrgSshHostAllowlist(getDb(), orgOf(req));
      return res.json({ org_id: orgOf(req), hosts: [...m.entries()].map(([host_id, e]) => ({ host_id, host_key: e.hostKey })) });
    } catch {
      return res.status(500).json({ error: 'Could not read the SSH host list' });
    }
  });

  app.put('/terminal/webterm/ssh-hosts/:hostId', requireAuth({ required: true }), async (req, res) => {
    const refusal = await instanceOwnerRefusal(req);
    if (refusal) return res.status(refusal[0]).json(refusal[1]);
    const hostId = String(req.params.hostId || '');
    if (!HOST_ID_RE.test(hostId)) return res.status(400).json({ error: 'invalid_host_id' });
    const raw = req.body && req.body.host_key;
    const hostKey = typeof raw === 'string' ? validatePinnedHostKey(raw) : null;
    if (!hostKey) return res.status(400).json({ error: 'invalid_host_key', detail: 'host_key must be one OpenSSH public key line: "<type> <base64>"' });
    // PROTECTED-HOSTS: an owner-protected device is never pinned for the web terminal, under any host id.
    try {
      require('./protectedHosts.js').assertNotProtected({ hostKey, hostname: hostId }, 'register');
    } catch (e) {
      const unavailable = e && e.code === 'protected_hosts_unavailable';
      return res.status(unavailable ? 503 : 403).json({ error: unavailable ? 'protected_check_failed' : 'protected_host', detail: e && e.message ? e.message : 'refused by the protected-host list' });
    }
    let exists;
    try { exists = await hostExists(hostId); } catch {
      return res.status(502).json({ error: 'bastion_unreachable', detail: 'Bastion could not be reached, so the host was not checked or pinned' });
    }
    if (!exists) return res.status(404).json({ error: 'host_not_found', detail: `Bastion has no host "${hostId}"` });
    const orgId = orgOf(req);
    try {
      pinOrgSshHost(getDb(), orgId, hostId, hostKey, { actorId: req.user.id, actorSource: 'api' });
    } catch {
      return res.status(500).json({ error: 'Could not store the SSH host list' });
    }
    auditOp('quox.webterm.ssh_host.pinned', { org_id: orgId, host_id: hostId, host_key: hostKey, actor: req.user.id }, { from: `human.${req.user.id || 'unknown'}` });
    return res.json({ org_id: orgId, host_id: hostId, host_key: hostKey });
  });

  app.delete('/terminal/webterm/ssh-hosts/:hostId', requireAuth({ required: true }), async (req, res) => {
    const refusal = await instanceOwnerRefusal(req);
    if (refusal) return res.status(refusal[0]).json(refusal[1]);
    const hostId = String(req.params.hostId || '');
    if (!HOST_ID_RE.test(hostId)) return res.status(400).json({ error: 'invalid_host_id' });
    const orgId = orgOf(req);
    let out;
    try {
      out = unpinOrgSshHost(getDb(), orgId, hostId, { actorId: req.user.id, actorSource: 'api' });
    } catch {
      return res.status(500).json({ error: 'Could not store the SSH host list' });
    }
    if (!out) return res.status(404).json({ error: 'not_listed', detail: `"${hostId}" is not on this organisation's SSH host list` });
    auditOp('quox.webterm.ssh_host.unpinned', { org_id: orgId, host_id: hostId, actor: req.user.id }, { from: `human.${req.user.id || 'unknown'}` });
    return res.json({ org_id: orgId, host_id: hostId, removed: true });
  });
}

module.exports = { registerSshHostAllowlistRoutes };
