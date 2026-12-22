/**
 * 'mon.*' endpoints — monitoring queries, added as part of WP4.3
 * (STREAM_CLI_PARITY_PLAN.md §2.3 #10, the last item in the ranked top-10).
 *
 * Four backend surfaces, all `services/collector/server.js`, all
 * collector-direct (no org segment in the URL — same shape as
 * `traces.*`/`aee.*`):
 *
 *   - Docker fleet (`/docker/*`) — the instance operator's fleet. Every
 *     route needs a login (requireServiceOrUserAuth). The reads run
 *     instanceFleetRouteGate: the operator org or an instance admin sees the
 *     fleet, any other org gets an honest empty list (or 404 for one
 *     container). The start/stop/restart action goes through executeTool and
 *     is refused for any other org (VULCAN FND_01M71D6KXP402M7CE1NGH0GVVZ).
 *   - Wazuh (`/api/v1/wazuh/*`) — gated by `requireServiceOrUserAuth()`.
 *     Reads (manager/status, agents, alerts, vulnerabilities,
 *     deploy-history) are not org-filtered by the Wazuh API itself (the org
 *     is only used to look up which Wazuh manager token to use); the writes
 *     (deploy-agent, deploy-bulk, active-response) are HITL-gated — they
 *     queue an HITL Inbox approval card and return 202, they do not execute
 *     immediately.
 *   - AGH-chain leaderboard (`/api/v1/agh-chain/*`) — gated by
 *     `requireServiceOrUserAuth()` AND org-scoped: the handler reads
 *     `req.user.org_id` and 403s with `{ error: 'org_id required' }` if
 *     absent (server.js:3007-3051). This is the one mon.* surface that is
 *     genuinely tenant-isolated server-side.
 *   - `/metrics` (Prometheus scrape) — NO auth middleware, plain text
 *     response (not JSON — `client.get()` returns `{ success: true, text }`
 *     for non-`application/json` content types).
 *   - Monitoring config/cache (`/api/v1/monitoring/*`) and Grafana config
 *     (`/api/v1/grafana/config`) — `monitoring.config` uses
 *     `requireAuth({ required: false })` (optional auth, works logged-out);
 *     `monitoring.cache.*` and `grafana.config` use
 *     `requireServiceOrUserAuth()` (auth required). None of the three are
 *     org-scoped — single shared config/cache per installation.
 *   - Silences (`/api/v1/monitoring/silences`): requireAuth required and
 *     org-scoped through alertmanagerConfig.resolveAlertmanagerTarget (the
 *     caller org's own Alertmanager, or the instance one for the operator
 *     org only). Read-only.
 */

export const mon = {
  'mon.agh-chain.leaderboard.events.list': {
    method: 'GET',
    service: 'collector',
    path: ({ agentId }) => `/api/v1/agh-chain/leaderboard/${agentId}/events`,
    tags: ['live-safe'],
  },
  'mon.agh-chain.leaderboard.get': {
    method: 'GET',
    service: 'collector',
    path: ({ agentId }) => `/api/v1/agh-chain/leaderboard/${agentId}`,
    tags: ['live-safe'],
  },
  'mon.agh-chain.leaderboard.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/agh-chain/leaderboard`,
    tags: ['live-safe'],
  },
  'mon.config.cache.get': {
    method: 'GET',
    service: 'collector',
    path: ({ service }) => `/api/v1/monitoring/cache/${service}`,
    tags: ['live-safe'],
  },
  'mon.config.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/monitoring/config`,
    tags: ['live-safe'],
  },
  // NQ-KUMA: instance admin only (requireInstanceAdminMw). Never sends body.token: secrets stay off argv.
  'mon.config.set': {
    method: 'PUT',
    service: 'collector',
    path: ({ service }) => `/api/v1/monitoring/config/${encodeURIComponent(service)}`,
    tags: ['live-write'],
  },
  'mon.config.grafana.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/grafana/config`,
    tags: ['live-safe'],
  },
  'mon.silences.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/monitoring/silences`,
    tags: ['live-safe'],
  },
  'mon.docker.containers.action': {
    method: 'POST',
    service: 'collector',
    path: ({ id, action }) => `/docker/containers/${id}/${action}`,
    tags: ['live-write'],
  },
  'mon.docker.containers.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/docker/containers/${id}`,
    tags: ['live-safe'],
  },
  'mon.docker.containers.inspect': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/docker/containers/${id}/inspect`,
    tags: ['live-safe'],
  },
  'mon.docker.containers.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/docker/containers`,
    tags: ['live-safe'],
  },
  'mon.docker.containers.logs': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/docker/containers/${id}/logs`,
    tags: ['live-safe'],
  },
  'mon.docker.containers.stats': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/docker/containers/${id}/stats`,
    tags: ['live-safe'],
  },
  'mon.docker.fleet.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/docker/fleet`,
    tags: ['live-safe'],
  },
  'mon.docker.stacks.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/docker/stacks`,
    tags: ['live-safe'],
  },
  'mon.docker.system-df.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/docker/system-df`,
    tags: ['live-safe'],
  },
  'mon.kuma.monitors.list': {
    method: 'GET',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/monitors`,
    tags: ['live-safe'],
  },
  'mon.kuma.monitors.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/monitors/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  'mon.kuma.monitors.create': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/monitors`,
    tags: ['live-write'],
  },
  'mon.kuma.monitors.update': {
    method: 'PATCH',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/monitors/${encodeURIComponent(id)}`,
    tags: ['live-write'],
  },
  'mon.kuma.monitors.pause': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/monitors/${encodeURIComponent(id)}/pause`,
    tags: ['live-write'],
  },
  'mon.kuma.monitors.resume': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/monitors/${encodeURIComponent(id)}/resume`,
    tags: ['live-write'],
  },
  'mon.kuma.monitors.wire-alerts': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/monitors/${encodeURIComponent(id)}/wire-alerts`,
    tags: ['live-write'],
  },
  'mon.kuma.monitors.delete': {
    method: 'DELETE',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/monitors/${encodeURIComponent(id)}`,
    tags: ['live-write'],
  },
  'mon.kuma.incidents.list': {
    method: 'GET',
    service: 'collector',
    path: ({ open, limit } = {}) => {
      const q = [];
      if (open) q.push('open=1');
      if (limit) q.push(`limit=${encodeURIComponent(limit)}`);
      return `/api/v1/kuma/incidents${q.length ? `?${q.join('&')}` : ''}`;
    },
    tags: ['live-safe'],
  },
  'mon.kuma.incidents.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/incidents/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  'mon.kuma.coverage.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/kuma/coverage`,
    tags: ['live-safe'],
  },
  'mon.kuma.coverage.propose': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/kuma/coverage/propose`,
    tags: ['live-safe'],
  },
  'mon.kuma.maintenance.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/kuma/maintenance`,
    tags: ['live-safe'],
  },
  'mon.kuma.maintenance.open': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/kuma/maintenance`,
    tags: ['live-write'],
  },
  'mon.kuma.maintenance.end': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/maintenance/${encodeURIComponent(id)}/end`,
    tags: ['live-write'],
  },
  'mon.kuma.statusIncident.draft': {
    method: 'GET',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/status-incidents/${encodeURIComponent(id)}/draft`,
    tags: ['live-safe'],
  },
  'mon.kuma.statusIncident.publish': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/status-incidents/${encodeURIComponent(id)}/publish`,
    tags: ['live-write'],
  },
  'mon.kuma.statusIncident.resolve': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/kuma/status-incidents/resolve`,
    tags: ['live-write'],
  },
  'mon.kuma.diagnose.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/kuma/diagnose`,
    tags: ['live-safe'],
  },
  'mon.kuma.sla.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/kuma/sla`,
    tags: ['live-safe'],
  },
  'mon.kuma.sla.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/kuma/sla`,
    tags: ['live-safe'],
  },
  'mon.kuma.sla.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/sla/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  'mon.kuma.sla.verify': {
    method: 'GET',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/sla/${encodeURIComponent(id)}/verify`,
    tags: ['live-safe'],
  },
  'mon.kuma.hooks.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/kuma/hooks`,
    tags: ['live-safe'],
  },
  'mon.kuma.hooks.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/kuma/hooks`,
    tags: ['live-write'],
  },
  'mon.kuma.hooks.delete': {
    method: 'DELETE',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/hooks/${encodeURIComponent(id)}`,
    tags: ['live-write'],
  },
  'mon.kuma.hooks.connect': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/kuma/hooks/${encodeURIComponent(id)}/connect`,
    tags: ['live-write'],
  },
  'mon.kuma.refresh.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/monitoring/uptime-kuma/refresh`,
    tags: ['live-write'],
  },
  'mon.kuma.live.get': {
    method: 'GET',
    service: 'collector',
    path: ({ fresh } = {}) => `/api/v1/kuma/status${fresh ? '?fresh=1' : ''}`,
    tags: ['live-safe'],
  },
  'mon.kuma.board.get': {
    method: 'GET',
    service: 'collector',
    path: ({ limit, fresh } = {}) => {
      const q = [];
      if (limit !== undefined && limit !== null) q.push(`limit=${encodeURIComponent(limit)}`);
      if (fresh) q.push('fresh=1');
      return `/api/v1/kuma/board${q.length ? `?${q.join('&')}` : ''}`;
    },
    tags: ['live-safe'],
  },
  'mon.kuma.status.get': {
    method: 'GET',
    service: 'collector',
    path: ({ slug }) => `/api/v1/monitoring/uptime-kuma/status/${encodeURIComponent(slug)}`,
    tags: ['live-safe'],
  },
  'mon.metrics.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/metrics`,
    tags: ['live-safe'],
  },
  'mon.wazuh.active-response': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/wazuh/active-response`,
    tags: ['live-write'],
  },
  'mon.wazuh.agents.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/wazuh/agents`,
    tags: ['live-safe'],
  },
  'mon.wazuh.read': {
    method: 'GET',
    service: 'collector',
    path: ({ tool }) => `/api/v1/wazuh/read/${tool}`,
    tags: ['live-safe'],
  },
  'mon.wazuh.alerts.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/wazuh/alerts`,
    tags: ['live-safe'],
  },
  'mon.wazuh.alerts.triage': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/wazuh/alerts/triage`,
    tags: ['live-safe'],
  },
  'mon.wazuh.coverage': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/wazuh/coverage`,
    tags: ['live-safe'],
  },
  'mon.wazuh.credential.import-instance-env': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/wazuh/credential/import-instance-env`,
    tags: ['live-write'],
  },
  'mon.wazuh.deploy-agent': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/wazuh/deploy-agent`,
    tags: ['live-write'],
  },
  'mon.wazuh.deploy-bulk': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/wazuh/deploy-bulk`,
    tags: ['live-write'],
  },
  'mon.wazuh.deploy-history.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/wazuh/deploy-history`,
    tags: ['live-safe'],
  },
  'mon.wazuh.manager-status.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/wazuh/manager/status`,
    tags: ['live-safe'],
  },
  'mon.wazuh.reports.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/wazuh/reports`,
    tags: ['live-safe'],
  },
  'mon.wazuh.reports.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/wazuh/reports`,
    tags: ['live-safe'],
  },
  'mon.wazuh.reports.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/wazuh/reports/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  'mon.wazuh.reports.verify': {
    method: 'GET',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/wazuh/reports/${encodeURIComponent(id)}/verify`,
    tags: ['live-safe'],
  },
  // WAZ P6: Wazuh integratord alert hooks (org admin) and the incidents they open.
  'mon.wazuh.hooks.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/wazuh/hooks`,
    tags: ['live-safe'],
  },
  'mon.wazuh.hooks.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/wazuh/hooks`,
    tags: ['live-write'],
  },
  'mon.wazuh.hooks.rotate': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/wazuh/hooks/${encodeURIComponent(id)}/rotate`,
    tags: ['live-write'],
  },
  'mon.wazuh.hooks.delete': {
    method: 'DELETE',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/wazuh/hooks/${encodeURIComponent(id)}`,
    tags: ['live-write'],
  },
  'mon.wazuh.incidents.list': {
    method: 'GET',
    service: 'collector',
    path: ({ open, since, limit } = {}) => {
      const q = [];
      if (open) q.push('open=1');
      if (since) q.push(`since=${encodeURIComponent(since)}`);
      if (limit) q.push(`limit=${encodeURIComponent(limit)}`);
      return `/api/v1/wazuh/incidents${q.length ? `?${q.join('&')}` : ''}`;
    },
    tags: ['live-safe'],
  },
  'mon.wazuh.incidents.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/wazuh/incidents/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  'mon.wazuh.incidents.close': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/wazuh/incidents/${encodeURIComponent(id)}/close`,
    tags: ['live-write'],
  },
  // WAZ P7: read-only host diagnosis (off-list reads are held by the ssh_exec approval gate) and hand-off to QuoxSecurity.
  'mon.wazuh.incidents.diagnose': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/wazuh/incidents/${encodeURIComponent(id)}/diagnose`,
    tags: ['live-write'],
  },
  'mon.wazuh.incidents.escalate': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/wazuh/incidents/${encodeURIComponent(id)}/escalate`,
    tags: ['live-write'],
  },
  // VULCAN: governed exact-version vulnerability exceptions (create/revoke: human org admin + step-up PIN).
  'mon.wazuh.vuln-exceptions.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/wazuh/vuln-exceptions`,
    tags: ['live-safe'],
  },
  'mon.wazuh.vuln-exceptions.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/wazuh/vuln-exceptions`,
    tags: ['live-write'],
  },
  'mon.wazuh.vuln-exceptions.revoke': {
    method: 'POST',
    service: 'collector',
    path: ({ id } = {}) => `/api/v1/wazuh/vuln-exceptions/${encodeURIComponent(id)}/revoke`,
    tags: ['live-write'],
  },
  'mon.wazuh.vulnerabilities.priority': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/wazuh/vulnerabilities/priority`,
    tags: ['live-safe'],
  },
  'mon.wazuh.vulnerabilities.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/wazuh/vulnerabilities`,
    tags: ['live-safe'],
  },
};
