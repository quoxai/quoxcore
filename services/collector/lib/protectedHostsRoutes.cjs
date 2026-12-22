'use strict';
/**
 * PROTECTED-HOSTS step 5: the instance owner manages the one protected-host list (lib/protectedHosts.js), and Bastion
 * asks it before touching a host (`quox admin protected-hosts list|add|remove`). Owner card 01M95XY11QS5G18V0F1V14PXCD:
 * an owner device is WATCH ONLY.
 *   GET    /api/v1/protected-hosts          the instance owner or an operator-org admin, human only
 *   POST   /api/v1/protected-hosts          { label, policy, fingerprints, tailscale_node_ids, hostnames, ips, host_keys }
 *                                           the INSTANCE OWNER only, human only, AND a verified step-up PIN
 *   DELETE /api/v1/protected-hosts/:label   same as POST (removing the last entry needs the PIN too: it always does)
 *   GET    /api/v1/protected-hosts/check?ip=&hostname=&fingerprint=&tailscale_node_id=&action=
 *                                           SERVICE callers only (the verified INTERNAL_SERVICE_KEY): { allowed, reason }.
 *                                           Bastion fails closed on it; an unreadable list answers allowed=false.
 *                                           ip is REQUIRED (VULCAN, step 7b): Bastion sends the dialed IP (QuoxBastion
 *                                           5a4d444). An ask with no valid ip is never ALLOWED on strings alone: if a
 *                                           given name or fingerprint already matches it is refused (allowed=false),
 *                                           otherwise it answers 400 { error: 'ip required' }. The reason for a match
 *                                           is the generic 'protected device', never the entry label.
 * Instance owner = isInstanceOwner (role owner in the instance operator org), the rule sshHostAllowlistRoutes uses,
 * from the verified token. The step-up check is the collector's existing one (utils/stepUp.js requireStepUp, scope
 * 'override', always enforced), the same gate the RouterOS TLS pin and egress exception writes use. Every write is
 * audited through auditOp (an AEE envelope) with the label and identifier COUNTS only, never the identifier values.
 */
const { isInstanceOwner } = require('./shellSshPolicy.cjs');
const {
  POLICIES, readProtectedHosts, addProtectedHost, removeProtectedHost, decide, fingerprintOfKeyLine, normaliseIp,
} = require('./protectedHosts.js');

const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FP_RE = /^(SHA256:)?[A-Za-z0-9+/]{20,}={0,3}$/;
const NODE_RE = /^[A-Za-z0-9._-]{1,128}$/;
const HOSTNAME_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,62})(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}))*\.?$/;
const MAX_IDS = 64;
const READ_ROLES = new Set(['owner', 'admin']);
const STEP_UP_OPTS = Object.freeze({
  scope: 'override',
  alwaysEnforce: true,
  message: 'Changing the protected-host list must be confirmed by the instance owner with their step-up PIN',
});

function defaultRequireStepUp(...a) { return require('../utils/stepUp.js').requireStepUp(...a); }

function counts(e) {
  return {
    fingerprints: (e.fingerprints || []).length,
    tailscale_node_ids: (e.tailscale_node_ids || []).length,
    hostnames: (e.hostnames || []).length,
    ips: (e.ips || []).length,
  };
}

/** Body -> { entry } or { error }: every identifier is validated; host_keys become SHA256 fingerprints. */
function parseEntry(body) {
  const b = body && typeof body === 'object' ? body : {};
  const label = typeof b.label === 'string' ? b.label.trim() : '';
  if (!LABEL_RE.test(label)) return { error: 'label must be 1-64 characters of A-Z, a-z, 0-9, ., _ or -, starting with a letter or digit' };
  const policy = b.policy === undefined || b.policy === null || b.policy === '' ? 'watch_only' : b.policy;
  if (!POLICIES.has(policy)) return { error: `unknown policy (allowed: ${[...POLICIES].join(', ')})` };
  const arr = (k) => (b[k] === undefined || b[k] === null ? [] : b[k]);
  const fields = ['fingerprints', 'tailscale_node_ids', 'hostnames', 'ips', 'host_keys'];
  for (const k of fields) {
    const v = arr(k);
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) return { error: `${k} must be a list of non-empty strings` };
    if (v.length > MAX_IDS) return { error: `${k} may hold at most ${MAX_IDS} values` };
  }
  const fingerprints = [];
  for (const f of arr('fingerprints')) {
    if (!FP_RE.test(f.trim())) return { error: 'a fingerprint is not an OpenSSH SHA256 fingerprint ("SHA256:<base64>")' };
    fingerprints.push(f.trim());
  }
  for (const line of arr('host_keys')) {
    const fp = fingerprintOfKeyLine(line);
    if (!fp) return { error: 'a host key is not one OpenSSH public key line ("<type> <base64>")' };
    fingerprints.push(fp);
  }
  const tailscale_node_ids = arr('tailscale_node_ids').map((n) => n.trim());
  if (tailscale_node_ids.some((n) => !NODE_RE.test(n))) return { error: 'a Tailscale node id is not valid' };
  const hostnames = arr('hostnames').map((h) => h.trim());
  if (hostnames.some((h) => h.length > 253 || !HOSTNAME_RE.test(h))) return { error: 'a hostname is not a valid host or DNS name' };
  const ips = arr('ips').map((ip) => ip.trim());
  if (ips.some((ip) => !normaliseIp(ip))) return { error: 'an ip is not a valid IPv4 or IPv6 address' };
  const entry = { label, policy, fingerprints: [...new Set(fingerprints)], tailscale_node_ids, hostnames, ips };
  if (!Object.values(counts(entry)).some((n) => n > 0)) return { error: 'a protected host needs at least one identifier' };
  return { entry };
}

function registerProtectedHostsRoutes(app, {
  requireAuth, serviceOrUserAuth, getDb, resolveOperatorOrg, auditOp, deriveActorType, requireStepUp = defaultRequireStepUp,
}) {
  const human = (req) => deriveActorType(req) === 'human';
  const orgOf = (req) => (req.user && (req.user.orgId || req.user.org_id)) || null;
  const roleOf = (req) => (req.user && req.user.dashboardRole) || null;

  async function operatorOrg() {
    try { return await resolveOperatorOrg(); } catch { return undefined; }
  }
  // -> null when allowed, else [status, body]
  async function ownerRefusal(req) {
    if (!human(req)) return [403, { error: 'The protected-host list is changed by a person, not an agent or a service', hint: 'the instance owner has to run this, signed in, with their step-up PIN.' }];
    const op = await operatorOrg();
    if (op === undefined) return [503, { error: 'Could not confirm the instance operator org, so nothing was changed' }];
    if (!isInstanceOwner({ role: roleOf(req), orgId: orgOf(req) }, op)) {
      return [403, { error: 'Only the instance owner may change the protected-host list' }];
    }
    return null;
  }
  const actorOf = (req) => (req.user && req.user.id) || null;
  const auditFrom = (req) => ({ from: `human.${actorOf(req) || 'unknown'}` });

  app.get('/api/v1/protected-hosts', requireAuth({ required: true }), async (req, res) => {
    if (!human(req) || !READ_ROLES.has(roleOf(req))) return res.status(403).json({ error: 'The instance owner or an operator-org admin reads this list' });
    const op = await operatorOrg();
    if (op === undefined) return res.status(503).json({ error: 'Could not confirm the instance operator org' });
    if (!op || orgOf(req) !== op) return res.status(403).json({ error: 'The instance owner or an operator-org admin reads this list' });
    let r;
    try { r = readProtectedHosts(getDb()); } catch (e) { r = { ok: false, error: e && e.message }; }
    if (!r.ok) return res.status(503).json({ error: 'protected_hosts_unreadable', detail: 'The protected-host list could not be read; every guarded action is refused until it is repaired.' });
    return res.json({ entries: r.list.map((e) => ({ ...e, counts: counts(e) })) });
  });

  app.post('/api/v1/protected-hosts', requireAuth({ required: true }), async (req, res) => {
    const refusal = await ownerRefusal(req);
    if (refusal) return res.status(refusal[0]).json(refusal[1]);
    if (!requireStepUp(req, res, STEP_UP_OPTS)) return undefined;
    const parsed = parseEntry(req.body);
    if (parsed.error) return res.status(400).json({ error: 'invalid_entry', detail: parsed.error });
    let saved;
    try {
      saved = addProtectedHost(getDb(), parsed.entry, { actor: actorOf(req) });
    } catch {
      return res.status(500).json({ error: 'Could not store the protected-host list' });
    }
    auditOp('quox.protected_hosts.added', { label: saved.label, policy: saved.policy, counts: counts(saved), actor: actorOf(req) }, auditFrom(req));
    return res.json({ entry: { ...saved, counts: counts(saved) } });
  });

  app.delete('/api/v1/protected-hosts/:label', requireAuth({ required: true }), async (req, res) => {
    const refusal = await ownerRefusal(req);
    if (refusal) return res.status(refusal[0]).json(refusal[1]);
    if (!requireStepUp(req, res, STEP_UP_OPTS)) return undefined;
    const label = String(req.params.label || '');
    if (!LABEL_RE.test(label)) return res.status(400).json({ error: 'invalid_label' });
    let changes; let remaining;
    try {
      const db = getDb();
      changes = removeProtectedHost(db, label, { actor: actorOf(req) });
      const r = readProtectedHosts(db);
      remaining = r.ok ? r.list.length : null;
    } catch {
      return res.status(500).json({ error: 'Could not store the protected-host list' });
    }
    if (!changes) return res.status(404).json({ error: 'not_listed', detail: `"${label}" is not on the protected-host list` });
    auditOp('quox.protected_hosts.removed', { label, remaining, actor: actorOf(req) }, auditFrom(req));
    return res.json({ label, removed: true, remaining });
  });

  app.get('/api/v1/protected-hosts/check', serviceOrUserAuth(), (req, res) => {
    if (req.service !== true) return res.status(403).json({ error: 'The protected-host check answers internal services only' });
    const q = req.query || {};
    const str = (v) => (typeof v === 'string' && v ? v : undefined);
    const ctx = { ip: str(q.ip), hostname: str(q.hostname), fingerprint: str(q.fingerprint), tailscaleNodeId: str(q.tailscale_node_id) };
    let list;
    try { list = readProtectedHosts(getDb()); } catch (e) { list = { ok: false, error: e && e.message }; }
    const d = decide(list, ctx, str(q.action) || '(none)');
    if (d.allowed !== true) return res.json({ allowed: false, reason: d.entry ? 'protected device' : (d.reason || null) });
    // An ALLOW needs the dialed ip: a decision on names or fingerprints alone misses a protected device under a new name.
    if (!ctx.ip || !normaliseIp(ctx.ip)) return res.status(400).json({ error: 'ip required', allowed: false });
    return res.json({ allowed: true, reason: null });
  });
}

module.exports = { registerProtectedHostsRoutes, parseEntry };
