/**
 * 'trust.*' endpoints: TRUST-LAYER AUDITUS-A, `quox trust audit`.
 * Collector-native (services/collector/lib/trustAudit/routes.js, mounted from server.js). The org is derived
 * server-side from the authenticated caller, never sent by the CLI.
 * TRUST-LAYER P1: the served key set and the trust settings (services/collector/lib/trust/trustRoutes.js).
 * TRUST-LAYER P2: the signer status and sign log (same file).
 * TRUST-LAYER-PQC: OpenTimestamps anchors of WARD tips (services/ward/api-cjs.cjs, mounted on the collector).
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const trust = {
  'trust.audit.run': {
    method: 'POST',
    service: 'collector',
    path: () => '/api/trust/audit',
    tags: ['live-write'],
  },
  'trust.audit.runs': {
    method: 'GET',
    service: 'collector',
    path: () => '/api/trust/audit/runs',
    tags: ['live-safe'],
  },
  'trust.audit.get': {
    method: 'GET',
    service: 'collector',
    path: ({ runId }) => `/api/trust/audit/runs/${encodeURIComponent(runId)}`,
    tags: ['live-safe'],
  },
  // The signed key set, unauthenticated (allowlisted in the collector auth gate).
  'trust.keyset.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/.well-known/quox-keyset.json`,
    tags: ['live-safe'],
  },
  // ward.chain_hash_version: any signed-in caller reads; set is human instance admin only.
  'trust.wardformat.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/admin/trust/ward-format`,
    tags: ['live-safe'],
  },
  'trust.wardformat.set': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/admin/trust/ward-format`,
    tags: ['live-write'],
  },
  // trust.keyset_path + trust.root_public_key: human instance admin only.
  'trust.keysetconfig.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/admin/trust/keyset-config`,
    tags: ['live-safe'],
  },
  'trust.keysetconfig.set': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/admin/trust/keyset-config`,
    tags: ['live-write'],
  },
  // TRUST-LAYER P2: trust.signer_mode. Any signed-in caller reads; set is human instance admin only, and signer is
  // refused unless a verified key set and a ready signer key per purpose exist.
  'trust.signermode.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/admin/trust/signer-mode`,
    tags: ['live-safe'],
  },
  'trust.signermode.set': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/admin/trust/signer-mode`,
    tags: ['live-write'],
  },
  // TRUST-LAYER P2: the signer boundary, human instance admin only.
  'trust.signer.status': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/admin/trust/signer/status`,
    tags: ['live-safe'],
  },
  'trust.signer.log': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/admin/trust/signer/log`,
    tags: ['live-safe'],
  },
  // TRUST-LAYER-PQC: OpenTimestamps anchors (hash-only, Bitcoin proof of work). Chain-scoped like every WARD read.
  'trust.anchors.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/ward/tips/anchors`,
    tags: ['live-safe'],
  },
  'trust.anchors.export': {
    method: 'GET',
    service: 'collector',
    path: ({ tipId }) => `/ward/tips/${encodeURIComponent(tipId)}/ots`,
    tags: ['live-safe'],
  },
  // One-off, human instance admin: anchors the latest tip of every chain without a proof (calls the public calendars).
  'trust.anchors.backfill': {
    method: 'POST',
    service: 'collector',
    path: () => `/ward/tips/ots-backfill`,
    tags: ['live-write'],
  },
};
