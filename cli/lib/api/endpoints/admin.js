/**
 * 'admin.*' endpoints — extracted from the former monolithic
 * cli/lib/api/endpoints.js as part of the per-domain fragment split.
 * See cli/lib/api/endpoints/index.js for aggregation + the fragment convention.
 */

export const admin = {
  // DEVSUITE-TERMINAL P8: browser terminal sessions in the quox-webterm sandbox. Human instance admin only.
  'admin.webterm.sessions': {
    method: 'GET',
    service: 'collector',
    path: () => '/terminal/webterm/sessions',
    tags: ['live-safe'],
  },
  'admin.webterm.kill': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/terminal/webterm/sessions/${encodeURIComponent(id)}/kill`,
    tags: ['admin-write'],
  },
  // DEVSUITE-TERMINAL P13: the caller org's web terminal SSH host allowlist + pinned host keys. Writes: instance owner.
  'admin.webterm.ssh_hosts.list': {
    method: 'GET',
    service: 'collector',
    path: () => '/terminal/webterm/ssh-hosts',
    tags: ['live-safe'],
  },
  'admin.webterm.ssh_hosts.pin': {
    method: 'PUT',
    service: 'collector',
    path: ({ hostId }) => `/terminal/webterm/ssh-hosts/${encodeURIComponent(hostId)}`,
    tags: ['admin-write'],
  },
  'admin.webterm.ssh_hosts.unpin': {
    method: 'DELETE',
    service: 'collector',
    path: ({ hostId }) => `/terminal/webterm/ssh-hosts/${encodeURIComponent(hostId)}`,
    tags: ['admin-write'],
  },
  // PROTECTED-HOSTS step 5: the one protected-host list (owner devices are watch only). Collector routes in
  // lib/protectedHostsRoutes.cjs: read = instance owner or operator-org admin; add/remove = instance owner + step-up PIN.
  'admin.protected_hosts.list': {
    method: 'GET',
    service: 'collector',
    path: () => '/api/v1/protected-hosts',
    tags: ['live-safe'],
  },
  'admin.protected_hosts.add': {
    method: 'POST',
    service: 'collector',
    path: () => '/api/v1/protected-hosts',
    tags: ['admin-write'],
  },
  'admin.protected_hosts.remove': {
    method: 'DELETE',
    service: 'collector',
    path: ({ label }) => `/api/v1/protected-hosts/${encodeURIComponent(label)}`,
    tags: ['admin-write'],
  },
  'admin.config.list': {
    method: 'GET',
    service: 'auth',
    path: () => `/api/admin/config`,
    tags: ['live-safe'],
  },
  'admin.agent_identity.mint': {
    method: 'POST',
    service: 'auth',
    path: () => '/api/admin/agent-identities',
    tags: ['admin-write'],
  },
  // ADMIN-VERIFY-EMAIL: instance-admin + human + step-up (scope override). Served by services/auth/routes/admin.js.
  'admin.users.verify_email': {
    method: 'POST',
    service: 'auth',
    path: () => '/api/admin/users/verify-email',
    tags: ['admin-write'],
  },
  // AS-ORGDEL: instance-admin org delete. Human + step-up (scope override) + reason; KEEP list refuses (409).
  // Served by services/auth/routes/admin.js; same effects as the owner path DELETE /api/orgs/:orgId.
  'admin.orgs.delete': {
    method: 'DELETE',
    service: 'auth',
    path: ({ orgId }) => `/api/admin/orgs/${encodeURIComponent(orgId)}`,
    tags: ['admin-write'],
  },
  // Instance basics after setup (app URL etc). Served by services/auth/routes/admin-instance.js.
  'admin.instance.basics.get': {
    method: 'GET',
    service: 'auth',
    path: () => '/api/admin/instance/basics',
    tags: ['live-safe'],
  },
  'admin.instance.basics.set': {
    method: 'PUT',
    service: 'auth',
    path: () => '/api/admin/instance/basics',
    tags: ['admin-write'],
  },
  // LAN integration targets gate (allow_lan_integration_targets). Served by services/auth/routes/admin-instance.js.
  'admin.instance.lan_targets.get': {
    method: 'GET',
    service: 'auth',
    path: () => '/api/admin/instance/lan-targets',
    tags: ['live-safe'],
  },
  'admin.instance.lan_targets.set': {
    method: 'PUT',
    service: 'auth',
    path: () => '/api/admin/instance/lan-targets',
    tags: ['admin-write'],
  },
  // SECURITY containment (2026-10-26): orgs allowed to run QLoop loops in-server (core-local). Served by
  // services/auth/routes/admin-instance.js; writes are instance-admin only.
  'admin.instance.core_local_orgs.list': {
    method: 'GET',
    service: 'auth',
    path: () => '/api/admin/instance/core-local-orgs',
    tags: ['live-safe'],
  },
  'admin.instance.core_local_orgs.add': {
    method: 'POST',
    service: 'auth',
    path: () => '/api/admin/instance/core-local-orgs',
    tags: ['admin-write'],
  },
  'admin.instance.core_local_orgs.remove': {
    method: 'DELETE',
    service: 'auth',
    path: ({ orgId }) => `/api/admin/instance/core-local-orgs/${orgId}`,
    tags: ['admin-write'],
  },
  // VULCAN #447 slice 2: when auth refuses an unproven human decision claim at the internal inbox resolve
  // (instance_config approval_decisions.human_proof_enforced_since). Served by services/auth/routes/admin-instance.js;
  // instance admin only, enforce-now only ever brings it earlier.
  'admin.instance.human_proof.get': {
    method: 'GET',
    service: 'auth',
    path: () => '/api/admin/instance/human-proof',
    tags: ['live-safe'],
  },
  'admin.instance.human_proof.enforce_now': {
    method: 'POST',
    service: 'auth',
    path: () => '/api/admin/instance/human-proof/enforce-now',
    tags: ['admin-write'],
  },
  'admin.config.update': {
    method: 'PATCH',
    service: 'auth',
    path: ({ key }) => `/api/admin/config/${key}`,
    tags: ['live-write'],
  },
  // LICENSE-LAUNCH LL-6b — enforcement posture + break-glass. Served by
  // services/auth/routes/setup.js; read is any authenticated user, both
  // writes are instance-admin only.
  'admin.enforcement.list': {
    method: 'GET',
    service: 'auth',
    path: () => `/api/setup/enforcement`,
    tags: ['live-safe'],
  },
  'admin.enforcement.break_glass.open': {
    method: 'POST',
    service: 'auth',
    path: () => `/api/setup/enforcement/break-glass`,
    tags: ['admin-write'],
  },
  'admin.enforcement.break_glass.clear': {
    method: 'DELETE',
    service: 'auth',
    path: ({ flag }) => `/api/setup/enforcement/break-glass/${flag}`,
    tags: ['admin-write'],
  },
  'admin.email.status': {
    method: 'GET',
    service: 'auth',
    path: () => `/api/admin/email/status`,
    tags: ['live-safe'],
  },
  'admin.email.smtp': {
    method: 'PUT',
    service: 'auth',
    path: () => `/api/admin/email/smtp`,
    tags: ['live-write'],
  },
  'admin.email.test': {
    method: 'POST',
    service: 'auth',
    path: () => `/api/admin/email/test`,
    tags: ['live-write'],
  },
  'admin.keys.create': {
    method: 'POST',
    service: 'auth',
    path: () => `/api/admin/keys`,
    tags: ['live-write'],
  },
  'admin.keys.delete': {
    method: 'DELETE',
    service: 'auth',
    path: ({ keyId }) => `/api/admin/keys/${keyId}`,
    tags: ['live-write'],
  },
  'admin.keys.list': {
    method: 'GET',
    service: 'auth',
    path: () => `/api/admin/keys`,
    tags: ['live-safe'],
  },
  'admin.keys.test': {
    method: 'POST',
    service: 'auth',
    path: ({ keyId }) => `/api/admin/keys/${keyId}/test`,
    tags: ['live-write'],
  },
  'admin.logs.list': {
    method: 'GET',
    service: 'auth',
    path: () => `/api/admin/logs`,
    tags: ['live-safe'],
  },
  'admin.retention.cleanup': {
    method: 'POST',
    service: 'auth',
    path: () => `/api/admin/retention/cleanup`,
    tags: ['live-write'],
  },
  'admin.retention.config.list': {
    method: 'GET',
    service: 'auth',
    path: () => `/api/admin/retention/config`,
    tags: ['live-safe'],
  },
  'admin.retention.stats.list': {
    method: 'GET',
    service: 'auth',
    path: () => `/api/admin/retention/stats`,
    tags: ['live-safe'],
  },
  'admin.services.list': {
    method: 'GET',
    service: 'auth',
    path: () => `/api/admin/services`,
    tags: ['live-safe'],
  },
  'admin.stats.list': {
    method: 'GET',
    service: 'auth',
    path: () => `/api/admin/stats`,
    tags: ['live-safe'],
  },
  // AQ-9H LADON-P1B: the scratch-org registry (fixture mail/calendar providers load only for a marked org, and
  // only while the instance setting "Fixture data for test orgs" is on). Collector routes, human instance admin
  // only, enforced server-side by requireInstanceAdminMw (services/collector/server.js).
  'admin.scratch_orgs.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/admin/scratch-orgs`,
    tags: ['live-safe'],
  },
  'admin.scratch_orgs.mark': {
    method: 'PUT',
    service: 'collector',
    path: ({ orgId }) => `/api/v1/admin/scratch-orgs/${encodeURIComponent(orgId)}`,
    tags: ['admin-write'],
  },
  'admin.scratch_orgs.unmark': {
    method: 'DELETE',
    service: 'collector',
    path: ({ orgId }) => `/api/v1/admin/scratch-orgs/${encodeURIComponent(orgId)}`,
    tags: ['admin-write'],
  },
  // HYPERION-NEXT P12: org infra egress exceptions (instance setting; env PROXMOX_ORG_INFRA_EXCEPTIONS is the seed)
  // and the read-only infra CIDRs. Collector routes in lib/proxmoxEgressExceptionRoutes.js: instance admin, human
  // only; add/remove also need a step-up PIN (scope override).
  'admin.egress.exceptions.list': {
    method: 'GET',
    service: 'collector',
    path: () => '/api/v1/admin/egress/exceptions',
    tags: ['live-safe'],
  },
  'admin.egress.exceptions.add': {
    method: 'POST',
    service: 'collector',
    path: () => '/api/v1/admin/egress/exceptions',
    tags: ['admin-write'],
  },
  'admin.egress.exceptions.remove': {
    method: 'DELETE',
    service: 'collector',
    path: () => '/api/v1/admin/egress/exceptions',
    tags: ['admin-write'],
  },
  'admin.egress.cidrs': {
    method: 'GET',
    service: 'collector',
    path: () => '/api/v1/admin/egress/cidrs',
    tags: ['live-safe'],
  },
  // The instance switch "Fixture data for test orgs" (FIXTURE_PROVIDERS): body { enabled: true|false }.
  'admin.fixture_providers.set': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/admin/fixture-providers`,
    tags: ['admin-write'],
  },
};
