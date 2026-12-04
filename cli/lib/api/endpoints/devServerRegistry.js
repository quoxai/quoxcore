/**
 * 'devServerRegistry.*' endpoints: the org-scoped dev-server registry behind `quox server list|mark|go`
 * and the TUI server chip (DEVFLEET). Collector-owned (services/collector/lib/devServerRegistryRoutes.js).
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const devServerRegistry = {
  'devServerRegistry.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/dev-server-registry`,
    tags: ['live-safe'],
  },
  'devServerRegistry.put': {
    method: 'PUT',
    service: 'collector',
    path: ({ name }) => `/api/v1/dev-server-registry/${encodeURIComponent(name)}`,
  },
  'devServerRegistry.remove': {
    method: 'DELETE',
    service: 'collector',
    path: ({ name }) => `/api/v1/dev-server-registry/${encodeURIComponent(name)}`,
  },
};
