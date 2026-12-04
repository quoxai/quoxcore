/**
 * 'router.*' endpoints: RouterOS identity (quoxai/quox#1236).
 * Collector route: GET /api/v1/mikrotik/tls-fingerprint (requireServiceOrUserAuth).
 * Handshake only: the collector reads the certificate the configured router
 * endpoint presents and sends NO credentials. Nothing is stored or pinned.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const router = {
  'router.tlsFingerprint': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/mikrotik/tls-fingerprint`,
    tags: ['live-safe'],
  },
  // quoxai/quox#1752: this org's own TLS pin. GET any member; PUT/DELETE a human org admin (audited).
  'router.tlsPin.show': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/mikrotik/tls-pin`,
    tags: ['live-safe'],
  },
  'router.tlsPin.set': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/mikrotik/tls-pin`,
  },
  'router.tlsPin.clear': {
    method: 'DELETE',
    service: 'collector',
    path: () => `/api/v1/mikrotik/tls-pin`,
  },
  // VULCAN FND_01M84P0TYH9PZZH51GWA7DC92D: the org's router connection. GET any member (never the
  // password); PUT a human org admin only, test-connected before it is saved, audited.
  'router.config.show': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/mikrotik/config`,
    tags: ['live-safe'],
  },
  'router.config.set': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/mikrotik/config`,
  },
};
