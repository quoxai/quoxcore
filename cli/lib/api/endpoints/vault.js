/**
 * 'vault.*' endpoints — extracted from the former monolithic
 * cli/lib/api/endpoints.js as part of the per-domain fragment split.
 * See cli/lib/api/endpoints/index.js for aggregation + the fragment convention.
 */

export const vault = {
  'vault.activity.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/activity`,
    tags: ['live-safe'],
  },
  // VAULT-INTEG P6: agent-credential-assignments (services/auth/routes/
  // agent-credentials.js) is NOT under the /vault/ namespace alias — the
  // real route already lives at this exact path, no server-side rewrite.
  'vault.agent-assignments.create': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/agent-credential-assignments`,
    tags: ['live-write'],
  },
  'vault.agent-assignments.delete': {
    method: 'DELETE',
    service: 'auth',
    path: ({ orgId, id }) => `/api/orgs/${orgId}/agent-credential-assignments/${id}`,
    tags: ['live-write'],
  },
  'vault.agent-assignments.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/agent-credential-assignments`,
    tags: ['live-safe'],
  },
  // VAULT-OAUTH P3: one-person connect links. Not under /vault/ on the server; the person mints,
  // an agent is refused (403 human_required). The ticket itself only ever rides in the url.
  'vault.connect-tickets.create': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/connect/tickets`,
    tags: ['live-write'],
  },
  'vault.connect-tickets.get': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, id }) => `/api/orgs/${orgId}/connect/tickets/${id}`,
    tags: ['live-safe'],
  },
  // VAULT-OAUTH P6: the org's OAuth app (Google client id + secret, the secret held in the vault). Org admin,
  // a person only (an agent gets 403 human_required); reads never carry the secret.
  'vault.oauth-apps.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/connect/oauth-apps`,
    tags: ['live-safe'],
  },
  'vault.oauth-apps.get': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, app }) => `/api/orgs/${orgId}/connect/oauth-apps/${encodeURIComponent(app)}`,
    tags: ['live-safe'],
  },
  'vault.oauth-apps.set': {
    method: 'PUT',
    service: 'auth',
    path: ({ orgId, app }) => `/api/orgs/${orgId}/connect/oauth-apps/${encodeURIComponent(app)}`,
    tags: ['live-write'],
  },
  'vault.oauth-apps.delete': {
    method: 'DELETE',
    service: 'auth',
    path: ({ orgId, app }) => `/api/orgs/${orgId}/connect/oauth-apps/${encodeURIComponent(app)}`,
    tags: ['live-write'],
  },
  'vault.create': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault`,
    tags: ['live-write'],
  },
  // VAULT-OAUTH: copy a credential from another org the caller belongs to into :orgId (the alias of
  // /integrations/copy-from). secrets.write is needed in both orgs; the secret is never returned.
  'vault.copy-from': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, id }) => `/api/orgs/${orgId}/vault/copy-from/${id}`,
    tags: ['live-write'],
  },
  'vault.cross-org.list': {
    method: 'GET',
    service: 'auth',
    // VAULT-INTEG P6: /me/cross-org-credentials — no orgId in the path at
    // all (it looks up every org the CALLER belongs to), so this is the one
    // vault.* entry with no {orgId} param.
    path: () => '/api/me/cross-org-credentials',
    tags: ['live-safe'],
  },
  'vault.default': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, id }) => `/api/orgs/${orgId}/vault/${id}/default`,
    tags: ['live-write'],
  },
  'vault.delete': {
    method: 'DELETE',
    service: 'auth',
    path: ({ orgId, id }) => `/api/orgs/${orgId}/vault/${id}`,
    tags: ['live-write'],
  },
  'vault.expiring.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/expiring`,
    tags: ['live-safe'],
  },
  'vault.folders.create': {
    method: 'POST',
    service: 'auth',
    // Rewritten server-side: /orgs/:orgId/vault/folders -> /orgs/:orgId/credential-folders
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/folders`,
    tags: ['live-write'],
  },
  'vault.folders.delete': {
    method: 'DELETE',
    service: 'auth',
    path: ({ orgId, folderId }) => `/api/orgs/${orgId}/vault/folders/${folderId}`,
    tags: ['live-write'],
  },
  'vault.folders.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/folders`,
    tags: ['live-safe'],
  },
  'vault.folders.update': {
    method: 'PUT',
    service: 'auth',
    path: ({ orgId, folderId }) => `/api/orgs/${orgId}/vault/folders/${folderId}`,
    tags: ['live-write'],
  },
  'vault.get': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, id }) => `/api/orgs/${orgId}/vault/${id}`,
    tags: ['live-safe'],
  },
  // VAULT-INTEG P6: GET /internal/vault-health — service-key gated (checks
  // raw `x-service-key` header against INTERNAL_SERVICE_KEY), NOT a user
  // Bearer route. No orgId path param; org scoping is an optional query
  // string (`org_id`, server default 'default'). See vault.js's `vault
  // health` command doc comment for the auth caveat.
  'vault.health': {
    method: 'GET',
    service: 'auth',
    path: () => '/api/internal/vault-health',
    tags: ['skip-live'],
  },
  'vault.health-scan': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/health-scan`,
    tags: ['live-write'],
  },
  // FND_01M7TZYBYHEN2H8SFWHDV18VD1: the org lease switch (services/auth/routes/vault-lease-enforcement.js).
  'vault.lease-enforcement.set': {
    method: 'PUT',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/lease-enforcement`,
    tags: ['live-write'],
  },
  'vault.lease-enforcement.show': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/lease-enforcement`,
    tags: ['live-safe'],
  },
  'vault.leases.approve': {
    method: 'POST',
    service: 'auth',
    // Rewritten server-side: /orgs/:orgId/vault/leases/... -> /orgs/:orgId/integrations/leases/...
    path: ({ orgId, leaseId }) => `/api/orgs/${orgId}/vault/leases/${encodeURIComponent(leaseId)}/approve`,
    tags: ['live-write'],
  },
  'vault.leases.deny': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, leaseId }) => `/api/orgs/${orgId}/vault/leases/${encodeURIComponent(leaseId)}/deny`,
    tags: ['live-write'],
  },
  'vault.leases.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/leases`,
    tags: ['live-safe'],
  },
  'vault.leases.show': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, leaseId }) => `/api/orgs/${orgId}/vault/leases/${encodeURIComponent(leaseId)}`,
    tags: ['live-safe'],
  },
  'vault.leases.request': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/leases/request`,
    tags: ['live-write'],
  },
  'vault.leases.revoke': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, leaseId }) => `/api/orgs/${orgId}/vault/leases/${encodeURIComponent(leaseId)}/revoke`,
    tags: ['live-write'],
  },
  'vault.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault`,
    tags: ['live-safe'],
  },
  'vault.rotate': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, id, testQuery }) => `/api/orgs/${orgId}/vault/${id}/rotate${testQuery}`,
    tags: ['live-write'],
  },
  'vault.test': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, id }) => `/api/orgs/${orgId}/vault/${id}/test`,
    tags: ['live-write'],
  },
  // VAULT-INTEG P6: POST /integrations/test-credentials — pre-save test,
  // nothing is persisted either way. Rewritten server-side the same as
  // every other /vault/* alias.
  'vault.test-credentials': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/test-credentials`,
    tags: ['live-write'],
  },
  'vault.types.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/types`,
    tags: ['live-safe'],
  },
  'vault.update': {
    method: 'PUT',
    service: 'auth',
    path: ({ orgId, id }) => `/api/orgs/${orgId}/vault/${id}`,
    tags: ['live-write'],
  },
  'vault.vault-stats.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/vault/vault-stats`,
    tags: ['live-safe'],
  },
};
