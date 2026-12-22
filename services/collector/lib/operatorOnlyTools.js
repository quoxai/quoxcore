'use strict';

/**
 * operatorOnlyTools.js — tools that read the INSTANCE OPERATOR's data (HYPERION follow-up,
 * 2026-10-17). proof_status reads the operator's proof board through one operator-set URL, and
 * built-in quox holds it in every org, so on a shared instance any tenant's chat could read it.
 * executeTool asks this before running such a tool: allowed only for the operator's org
 * (instance_config fleet.operator_org_id) or an instance admin. Anything that cannot be confirmed
 * (operator org unreadable, admin check failing, no org) is refused: fail closed.
 * The same rule gates ASSIGNING the tool in auth (routes/agents.js operatorOnlyRefusal).
 * instanceOperatorVerdict is that rule as one predicate; instanceFleetRefusal applies it to the instance fleet.
 */

// VULCAN FND_01M6XNY85C58558TYQ9YMW19JF / FND_01M6XNYA5M3AMX7VNJCZERPZ40 (2026-11-08): the Discord Pro daemon
// is ONE instance-level daemon whose bindings are the operator's Discord servers and channels, so its 4 tools
// (2 reads, 2 approval-gated writes) are the operator's too. Refused here, before any approval card is filed.
const OPERATOR_ONLY_TOOLS = new Set(['proof_status', 'discord_list_bindings', 'discord_diagnose', 'discord_bind_channel', 'discord_unbind_channel']);
const AUTH_SERVICE_URL = () => process.env.AUTH_SERVICE_URL || 'http://auth:3101';

async function isInstanceAdminUser(userId) {
  if (!userId) return false;
  const res = await fetch(`${AUTH_SERVICE_URL()}/api/internal/instance-admin/${encodeURIComponent(userId)}`, {
    headers: { 'x-service-key': process.env.INTERNAL_SERVICE_KEY || '' },
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`auth answered ${res.status}`);
  const body = await res.json();
  // quox#2261: auth says isAdmin for ANY instance_admins row, incl. role 'readonly'. Only admin/superadmin
  // count; a missing or unknown role fails closed.
  return !!(body && body.isAdmin === true && (body.role === 'admin' || body.role === 'superadmin'));
}

/**
 * The one instance-operator predicate. ctx.orgId is the authenticated org (never a model-supplied org_id).
 * -> { verdict: 'operator' } (the operator org, or an instance admin)
 *  | { verdict: 'not_operator' }
 *  | { verdict: 'no_org' }
 *  | { verdict: 'unconfigured' }   (no operator org is set and the caller is not an instance admin: fail closed, and
 *                                   say so, never "no hosts registered")
 *  | { verdict: 'unconfirmed', what: 'operator_org' | 'instance_admin' }   (fail closed: never treated as operator)
 */
async function instanceOperatorVerdict(ctx = {}, deps = {}) {
  const orgId = ctx && ctx.orgId;
  if (!orgId) return { verdict: 'no_org' };
  const resolveOperatorOrg = deps.resolveOperatorOrg || require('./fleetOperatorOrg.js').resolveFleetOperatorOrgId;
  const op = await resolveOperatorOrg();
  if (op === undefined) return { verdict: 'unconfirmed', what: 'operator_org' };
  if (op && op === orgId) return { verdict: 'operator' };
  try {
    if (await (deps.isInstanceAdmin || isInstanceAdminUser)(ctx.userId)) return { verdict: 'operator' };
  } catch {
    return { verdict: 'unconfirmed', what: 'instance_admin' };
  }
  if (!op) return { verdict: 'unconfigured' };
  return { verdict: 'not_operator' };
}

/**
 * The ORG-ONLY form of the predicate (HYPERION-NEXT P13, TRUST-LAYER second review of S2): 'operator' means the caller's
 * org IS the configured operator org. Being an instance admin never makes a member of another org the operator here.
 * Every per-org Bastion decision (fleetBastion resolver, routing, binding set, test) and QuoxSecurity's fleet proof of
 * control use this one, so an instance admin in a BOUND org B reaches B's own Bastion, never the operator's (two
 * Bastions never answer one org). Same verdict shapes as instanceOperatorVerdict; with no operator org set the answer
 * is 'unconfigured' (fail closed) whoever asks.
 */
async function operatorOrgVerdict(ctx = {}, deps = {}) {
  return instanceOperatorVerdict({ orgId: ctx && ctx.orgId }, { ...deps, isInstanceAdmin: async () => false });
}

/** null = allowed; otherwise a plain refusal for the model. */
async function operatorOnlyRefusal(toolName, ctx = {}, deps = {}) {
  if (!OPERATOR_ONLY_TOOLS.has(toolName)) return null;
  const refuse = `${toolName} reads the instance operator's data, so it runs only for the operator's org or an instance admin. Say plainly that this is not available here; do not answer from memory.`;
  const v = await instanceOperatorVerdict(ctx, deps);
  if (v.verdict === 'operator') return null;
  if (v.verdict === 'unconfirmed' && v.what === 'operator_org') return `${toolName} could not confirm the instance operator's org (auth did not answer), so it was not run.`;
  if (v.verdict === 'unconfirmed') return `${toolName} could not confirm instance admin (auth did not answer), so it was not run.`;
  if (v.verdict === 'unconfigured') return `${toolName} was not run: ${OPERATOR_UNCONFIGURED}`;
  return refuse;
}

/**
 * VULCAN FND_01M6M9G55AAPS5DNBMVFRT906Z: the instance's Bastion fleet (fleet_status, the registry roster, the
 * security quoxagent_install membership proof) belongs to the instance operator; same predicate as proof_status.
 * null = the caller may read the instance fleet. Otherwise a result to return INSTEAD of reading it:
 *   - another org: an honest empty fleet (it has no hosts registered on this instance), never the operator's;
 *   - no org, or the operator/admin check could not be confirmed: a failure, never "you have no hosts".
 */
const OPERATOR_UNCONFIGURED = 'the fleet operator org is not configured on this Quox instance (instance_config fleet.operator_org_id), so only an instance admin can read the instance fleet.';
// HYPERION-NEXT P13 S3: the unbound answer names the way to get a fleet (bind the org's own Bastion), in its first
// sentence (the CLI prints the first sentence only), and never reads like a 404.
const NO_FLEET_MESSAGE = 'This organisation has no fleet on this Quox instance (no Bastion is bound to it; an org admin can bind one with quox fleet bastion set), so there is nothing to report. Say so plainly; do not describe hosts from memory or from any other organisation.';

/** The answer instanceFleetRefusal gives for a verdict that is not 'operator' (shared with fleetBastion/orgFleet.js). */
function fleetRefusalForVerdict(v, { host } = {}) {
  if (v.verdict === 'no_org') return { success: false, error: 'The calling organisation could not be established, so no fleet was read.' };
  if (v.verdict === 'unconfigured') return { success: false, error_code: 'fleet_operator_org_not_configured', error: `No fleet was read: ${OPERATOR_UNCONFIGURED}` };
  if (v.verdict !== 'not_operator') {
    return { success: false, error: `Could not confirm ${v.what === 'operator_org' ? "the instance operator's org" : 'instance admin'} (auth did not answer), so no fleet was read.` };
  }
  const askedHost = typeof host === 'string' ? host.trim() : '';
  return {
    success: true,
    no_fleet_for_org: true,
    registry_total: 0,
    reporting_agents: 0,
    by_state: {},
    not_healthy: [],
    not_healthy_counts: {},
    not_active: [],
    hosts: [],
    message: NO_FLEET_MESSAGE,
    ...(askedHost ? { not_found: { requested: askedHost, registered_total: 0, suggestions: [], message: `${askedHost} is not registered to this organisation (0 hosts are). Say so.` } } : {}),
  };
}

/**
 * HYPERION-NEXT P13 S3: an org with its OWN Bastion bound is never answered from the instance fleet. The reads that go
 * to an org Bastion (fleet_status, the roster, docker_fleet_* reads, fleet hw, security failed logins) ask
 * fleetBastion/orgFleet.js orgFleetRoute BEFORE this. Every other door that reaches here for a bound org (an action,
 * host exec, or a read not routed yet) gets a plain failure, never the operator fleet and never "you have no hosts".
 */
async function instanceFleetRefusal(ctx = {}, deps = {}, { host } = {}) {
  const v = await instanceOperatorVerdict(ctx, deps);
  if (v.verdict === 'operator') {
    // The instance-admin override never applies inside a BOUND org (TRUST-LAYER second review of S2): an instance admin
    // whose org has its own Bastion is that org's member here, so its actions are "not routed", never the operator fleet.
    const own = await operatorOrgVerdict(ctx, deps);
    if (own.verdict === 'not_operator' && (deps.hasBinding || require('./fleetBastion/orgFleet.js').hasBinding)(ctx.orgId)) {
      return { success: false, org_bastion: true, error_code: 'org_bastion_not_routed', error: require('./fleetBastion/orgFleet.js').NOT_ROUTED };
    }
    return null;
  }
  if (v.verdict === 'not_operator' && (deps.hasBinding || require('./fleetBastion/orgFleet.js').hasBinding)(ctx.orgId)) {
    return { success: false, org_bastion: true, error_code: 'org_bastion_not_routed', error: require('./fleetBastion/orgFleet.js').NOT_ROUTED };
  }
  return fleetRefusalForVerdict(v, { host });
}

/**
 * VULCAN (PR #1571 review): an ACTION on the instance fleet (docker_fleet_container_action) is refused outright for
 * anyone instanceFleetRefusal does not admit; there is no "empty" form of a container restart.
 * null = allowed; otherwise { success:false, refused:true, error_code, error }.
 */
async function instanceFleetActionRefusal(ctx = {}, deps = {}) {
  const r = await instanceFleetRefusal(ctx, deps);
  if (!r) return null;
  if (r.success === false) return { refused: true, ...r, error_code: r.error_code || 'fleet_operator_unconfirmed' };
  return {
    success: false,
    refused: true,
    error_code: 'not_fleet_operator',
    error: 'This action runs on the instance operator\'s fleet, and this organisation has no fleet hosts on this Quox instance, so it was refused and nothing ran. Say so plainly.',
  };
}

/**
 * VULCAN (PR #1571 review): the same boundary for the collector's HTTP doors to the instance fleet
 * (/api/v1/fleet/status|summary|hosts, /api/v1/agents, /api/v1/agents/:hostId[/logs]). Mounted AFTER the
 * licence gate. Who is asking:
 *   - a user (JWT or qmcp token): req.user.org_id + req.user.id;
 *   - an INTERNAL_SERVICE_KEY call carrying X-Org-Id: acting for that org (the localApiFetch convention), no user;
 *   - an INTERNAL_SERVICE_KEY call with no org: an internal caller (the fleet tools' own loopback reads, which gate
 *     their caller through instanceFleetRefusal before reading), allowed;
 *   - nobody (shadow-mode auth lets an unauthenticated request through): no org, refused.
 * emptyBody(req) -> the route's honest empty body for an org with no fleet here; null -> answer 404 not found
 * (a single-host read must not say whether the operator has that host).
 */
/**
 * The caller an HTTP fleet route acts for: a signed-in user's org and id, a service call's X-Org-Id, else nothing.
 * instanceFleetRouteGate checks this caller, and the route hands the SAME ctx to its fleet tool (the tool's own
 * per-org check, P13 S3, refuses a call with no org), so the gate and the tool always judge one caller.
 */
function fleetCallerCtx(req) {
  if (req.user) return { orgId: req.user.org_id || req.user.orgId, userId: req.user.id };
  const hdr = req.service && req.headers && req.headers['x-org-id'];
  return hdr ? { orgId: String(hdr) } : {};
}

function instanceFleetRouteGate(emptyBody, deps = {}) {
  return async function instanceFleetGate(req, res, next) {
    if (!req.user && req.service && !(req.headers && req.headers['x-org-id'])) return next();
    const ctx = fleetCallerCtx(req);
    let r;
    try {
      r = await instanceFleetRefusal(ctx, deps);
    } catch (e) {
      r = { success: false, error: `The instance fleet boundary could not be checked (${(e && e.message) || e}), so no fleet was read.` };
    }
    if (!r) return next();
    if (r.success === false) {
      const status = !ctx.orgId ? 403 : 503;
      return res.status(status).json({ success: false, error_code: r.error_code || (status === 403 ? 'no_org' : 'fleet_operator_unconfirmed'), error: r.error });
    }
    if (typeof emptyBody !== 'function') return res.status(404).json({ success: false, error: 'Agent not found', host_id: req.params && req.params.hostId });
    return res.json({ ...emptyBody(req), no_fleet_for_org: true, message: r.message });
  };
}

/**
 * VULCAN FND_01M6XNY85C58558TYQ9YMW19JF: an HTTP door to an instance-level resource that has NO per-org form
 * (the Discord Pro daemon's bindings): the operator passes, everyone else is refused outright, before the
 * resource is touched. Caller resolution is the same as instanceFleetRouteGate: a user (JWT or qmcp) by
 * req.user; a service call carrying X-Org-Id acts for that org; a service call with no org is an internal
 * caller (the matching agent tools, which executeTool has already gated through OPERATOR_ONLY_TOOLS), allowed.
 * 403 not_operator for another org; 403 no_org with no caller org; 503 when the verdict cannot be confirmed.
 */
function instanceOperatorRouteGate(what = 'This resource', deps = {}) {
  return async function instanceOperatorGate(req, res, next) {
    let ctx;
    if (req.user) {
      ctx = { orgId: req.user.org_id || req.user.orgId, userId: req.user.id };
    } else if (req.service) {
      const hdr = req.headers && req.headers['x-org-id'];
      if (!hdr) return next();
      ctx = { orgId: String(hdr) };
    } else {
      ctx = {};
    }
    let v;
    try {
      v = await instanceOperatorVerdict(ctx, deps);
    } catch (e) {
      v = { verdict: 'unconfirmed', what: 'operator_org' };
    }
    if (v.verdict === 'operator') return next();
    if (v.verdict === 'no_org') return res.status(403).json({ success: false, error_code: 'no_org', error: 'The calling organisation could not be established, so nothing was read or changed.' });
    if (v.verdict === 'unconfirmed') return res.status(503).json({ success: false, error_code: 'operator_unconfirmed', error: 'Could not confirm the instance operator (auth did not answer), so nothing was read or changed.' });
    if (v.verdict === 'unconfigured') return res.status(403).json({ success: false, error_code: 'operator_org_not_configured', error: `${what} belongs to the instance operator, and the operator org is not configured on this Quox instance, so only an instance admin can use it.` });
    return res.status(403).json({ success: false, error_code: 'not_operator', error: `${what} belongs to the instance operator, so it is not available to this organisation.` });
  };
}

/**
 * VULCAN FND_01M6QA1BS34DXKGEZH23EXAYTD (quox#1587): Proxmox/HYPERION. The instance env token (PROXMOX_URL /
 * PROXMOX_API_TOKEN), the instance Bastion, the disposable VM pool, rehearsals and the VM Doctor all belong to the
 * instance operator. Same predicate as the fleet. For a caller instanceOperatorVerdict does not admit:
 *   - any tool not on PROXMOX_PURE_READS (actions, snapshot, clone, the pool, rehearse, doctor, any unknown proxmox_*
 *     tool) is refused outright, before an approval card or Bastion (instanceFleetActionRefusal shape);
 *   - a pure read runs only when the org has its OWN vault Proxmox credential (and lib/proxmoxApi.js then never falls
 *     back to env or Bastion for it); with none, an honest "no Proxmox is connected for this organisation".
 * Names are tool names (proxmox_vm_action) or bastion tool ids (proxmox.vm.snapshot). null = allowed.
 */
const PROXMOX_PURE_READS = new Set([
  'proxmox_vms', 'proxmox_containers', 'proxmox_cluster_status', 'proxmox_storage', 'proxmox_storage_usage',
  'proxmox_templates_list', 'proxmox_node_resources', 'proxmox_vm_resources', 'proxmox_snapshots_list',
  'proxmox_backup_status', 'proxmox_ha_status', 'proxmox_vm_resolve', 'proxmox_read',
]);
// proxmox_read views that read the instance pool, rehearsals or the doctor store (not the org's own Proxmox).
const PROXMOX_READ_OPERATOR_VIEWS = new Set(['pool', 'rehearsal', 'doctor_report']);
const NO_PROXMOX_MESSAGE = 'No Proxmox is connected for this organisation, so there is nothing to read. Say so plainly; do not describe VMs or nodes from memory or from any other organisation. An org admin can connect one in the Proxmox plugin.';
const PROXMOX_ACTION_REFUSED = 'This runs on the instance operator\'s Proxmox cluster (its pool, rehearsals, VM Doctor or VM actions), and this organisation is not the instance operator, so it was refused and nothing ran. Say so plainly.';

function proxmoxToolName(name) {
  const n = String(name || '').replace(/\./g, '_');
  return n.startsWith('proxmox_') ? n : null;
}

async function defaultResolveOrgProxmox(orgId) {
  const { resolveCredentialForAgent } = require('./agentTools.js');
  return resolveCredentialForAgent(orgId, 'atlas', 'proxmox', { fallbackToInstance: false, fallbackToEnv: false });
}

async function instanceProxmoxRefusal(toolName, input = {}, ctx = {}, deps = {}) {
  const name = proxmoxToolName(toolName);
  if (!name) return null;
  const view = input && typeof input.view === 'string' ? input.view.trim().toLowerCase() : '';
  const pureRead = PROXMOX_PURE_READS.has(name) && !(name === 'proxmox_read' && PROXMOX_READ_OPERATOR_VIEWS.has(view));
  if (!pureRead) {
    const r = await instanceFleetActionRefusal(ctx, deps);
    if (!r) return null;
    return r.error_code === 'not_fleet_operator' ? { ...r, error: PROXMOX_ACTION_REFUSED } : r;
  }
  const v = await instanceOperatorVerdict(ctx, deps);
  if (v.verdict === 'operator') return null;
  if (v.verdict === 'no_org') return { success: false, refused: true, error_code: 'fleet_operator_unconfirmed', error: 'The calling organisation could not be established, so no Proxmox was read.' };
  if (v.verdict === 'unconfirmed') {
    return { success: false, refused: true, error_code: 'fleet_operator_unconfirmed', error: `Could not confirm ${v.what === 'operator_org' ? "the instance operator's org" : 'instance admin'} (auth did not answer), so no Proxmox was read.` };
  }
  // not_operator or unconfigured: the org's own vault credential, or nothing.
  let conn = null;
  try {
    const resolved = await (deps.resolveOrgProxmox || defaultResolveOrgProxmox)(ctx.orgId);
    conn = require('./proxmoxCredentials.js').resolveProxmoxConnection(resolved);
  } catch (e) {
    if (e && e.leaseBlocked) return { success: false, refused: true, error_code: 'lease_blocked', error: `This organisation's Proxmox credential needs a lease (${e.leaseReason || 'lease_required'}), so nothing was read.` };
    return { success: false, refused: true, error_code: 'proxmox_credential_unavailable', error: 'This organisation\'s Proxmox credential could not be resolved, so nothing was read.' };
  }
  if (conn && conn.url && conn.token) return null;
  return { success: false, refused: true, no_proxmox_for_org: true, error_code: 'no_proxmox_for_org', error: NO_PROXMOX_MESSAGE };
}

/**
 * The org-level operator question for the instance Proxmox env fallback (lib/proxmoxApi.js, server.js monitoring
 * defaults). true only on an 'operator' verdict; anything else, including an error, is false (fail closed).
 */
async function proxmoxEnvFallbackAllowed(ctx = {}, deps = {}) {
  try {
    return (await instanceOperatorVerdict(ctx, deps)).verdict === 'operator';
  } catch {
    return false;
  }
}

/**
 * The /api/v1/proxmox/* doors (pool, rehearsals, doctor, activity). Same caller rules as instanceFleetRouteGate:
 * a user by req.user; a service key with X-Org-Id by that org; a service key with no org is internal (allowed);
 * nobody is refused. A non-operator gets 403 not_fleet_operator (these doors read or act on the instance cluster);
 * an unconfirmable verdict 503.
 */
function instanceProxmoxRouteGate(deps = {}) {
  return async function instanceProxmoxGate(req, res, next) {
    let ctx;
    if (req.user) {
      ctx = { orgId: req.user.org_id || req.user.orgId, userId: req.user.id };
    } else if (req.service) {
      const hdr = req.headers && req.headers['x-org-id'];
      if (!hdr) return next();
      ctx = { orgId: String(hdr) };
    } else {
      ctx = {};
    }
    let r;
    try {
      r = await instanceFleetActionRefusal(ctx, deps);
    } catch (e) {
      r = { error_code: 'fleet_operator_unconfirmed', error: `The instance Proxmox boundary could not be checked (${(e && e.message) || e}).` };
    }
    if (!r) return next();
    if (r.error_code === 'not_fleet_operator') {
      return res.status(403).json({ success: false, error_code: 'not_fleet_operator', error: 'This is the instance operator\'s Proxmox cluster; this organisation is not the instance operator.' });
    }
    const status = !ctx.orgId ? 403 : 503;
    return res.status(status).json({ success: false, error_code: status === 403 ? 'no_org' : (r.error_code || 'fleet_operator_unconfirmed'), error: r.error });
  };
}

/**
 * VULCAN FND_01M6M9K01JDMW2C7XXNVK05YT7 (critical, driven live 2026-11-10): the tools that run a command ON a fleet host
 * through the instance Bastion. Every host on that Bastion is the operator's, so another org is refused outright here
 * (the same rule as docker_fleet_container_action), before an approval card is filed or Bastion is reached. Without it
 * another org ran allowlisted reads on the operator's hosts with no card, and could approve its own card for the rest.
 * null = allowed (operator org or instance admin).
 */
// security_audit is NOT host exec: it reads auth's per-org audit log as the caller (toolExecutors/security.js), so a
// tenant reads its own (HYPERION repro run_mwd1gwzt_63dc009e48a2, 2026-11-12).
const INSTANCE_HOST_EXEC_TOOLS = new Set(['ssh_exec', 'system_admin', 'network_check', 'docker_status', 'docker_extended', 'ssl_certificates']);
async function instanceHostExecRefusal(toolName, ctx = {}, deps = {}) {
  if (!INSTANCE_HOST_EXEC_TOOLS.has(toolName)) return null;
  return instanceFleetActionRefusal(ctx, deps);
}

/**
 * quox#2174: the tools that can only ever read the INSTANCE Prometheus (env PROMETHEUS_URL / legacy
 * monitoring-config.json). Prometheus has no per-org setting, so lib/alertmanagerConfig.js resolvePrometheusTarget
 * serves it to the operator ORG only and every other org gets MONITORING_NOT_CONFIGURED_FOR_ORG. Offering them to
 * another org only buys refused calls (monitoring/mon-firing-alerts: two refused metrics_query calls before
 * alerts_active answered). Derived from the code (test/operatorOnlyPrometheusOffer.test.js drift tests):
 *   - metrics_query: lib/toolExecutors/monitoring.js metricsQuery -> prometheusFor -> resolvePrometheusTarget;
 *   - prometheus_query / prometheus_range / prometheus_alerts / prometheus_targets: the prometheus.* entity tools,
 *     run by lib/prometheusExecutor.js (resolvePrometheusTarget first). query and range are retired (#1062) aliases;
 *     listed so a revival cannot reopen the offer.
 * Alertmanager-backed alerts_* tools are NOT here: they resolve the org's own ALERTMANAGER_URL setting.
 * A separate set from OPERATOR_ONLY_TOOLS on purpose: that set also gates ASSIGNING a tool in auth
 * (routes/agents.js) and admits an instance admin of any org, while the Prometheus boundary is the operator ORG
 * only (isMonitoringOperatorOrg); an instance admin in another org is refused there, so must not be offered them.
 */
const OPERATOR_ONLY_PROMETHEUS_TOOLS = new Set(['metrics_query', 'prometheus_query', 'prometheus_range', 'prometheus_alerts', 'prometheus_targets']);

/**
 * The per-turn OFFER question for OPERATOR_ONLY_PROMETHEUS_TOOLS: true only when the caller's org IS the configured
 * operator org (operatorOrgVerdict, the same rule as resolvePrometheusTarget). No org, no operator org set, auth
 * down or any error: false (fail closed).
 */
async function prometheusOfferAllowed(ctx = {}, deps = {}) {
  try {
    return (await operatorOrgVerdict({ orgId: ctx && ctx.orgId }, deps)).verdict === 'operator';
  } catch {
    return false;
  }
}

/**
 * Execute-time defence in depth for OPERATOR_ONLY_PROMETHEUS_TOOLS (executeTool, before the executor): null for an
 * unlisted tool or the operator org; otherwise the executor's own answer (MONITORING_NOT_CONFIGURED_FOR_ORG, which
 * stays the authority), with nothing fetched.
 */
async function operatorOnlyPrometheusRefusal(toolName, ctx = {}, deps = {}) {
  if (!OPERATOR_ONLY_PROMETHEUS_TOOLS.has(toolName)) return null;
  if (await prometheusOfferAllowed(ctx, deps)) return null;
  const { MONITORING_NOT_CONFIGURED_FOR_ORG } = require('./alertmanagerConfig.js');
  return { success: false, error: MONITORING_NOT_CONFIGURED_FOR_ORG, operator_only: true, error_code: 'not_monitoring_operator' };
}

module.exports = { fleetCallerCtx, fleetRefusalForVerdict, NO_FLEET_MESSAGE, isInstanceAdminUser, INSTANCE_HOST_EXEC_TOOLS, instanceHostExecRefusal, OPERATOR_ONLY_TOOLS, operatorOnlyRefusal, instanceOperatorVerdict, operatorOrgVerdict, instanceFleetRefusal, instanceFleetActionRefusal, instanceFleetRouteGate, instanceOperatorRouteGate, PROXMOX_PURE_READS, instanceProxmoxRefusal, proxmoxEnvFallbackAllowed, instanceProxmoxRouteGate, OPERATOR_ONLY_PROMETHEUS_TOOLS, prometheusOfferAllowed, operatorOnlyPrometheusRefusal };
