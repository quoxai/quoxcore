/**
 * 'browser.*' endpoints — BrowserQ saved sequences and recorded videos (gripe quox#1886).
 *
 * Backend: services/screencap (lib/sequenceRoutes.js, server.js GET /api/browser-q/videos,
 * lib/videoRoutes.js DELETE). Reached the same way the dashboard reaches it: through the
 * edge's nginx `/screencap/` passthrough, so `service: 'screencap'` has no SERVICE_PORTS
 * entry and resolves to the profile's base (edge) URL. Every /api/browser-q route is behind
 * requireUserOrServiceAuth(): the org is the VERIFIED token's org, never a client value.
 * Deletes are person-approved server-side: an agent principal gets 403 human_required.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

const enc = (v) => encodeURIComponent(String(v));

export const browser = {
  'browser.sequences.list': {
    method: 'GET',
    service: 'screencap',
    path: () => `/screencap/api/browser-q/sequences`,
    tags: ['live-safe'],
  },
  'browser.sequences.delete': {
    method: 'DELETE',
    service: 'screencap',
    path: ({ id }) => `/screencap/api/browser-q/sequences/${enc(id)}`,
    tags: ['live-write'],
  },
  'browser.videos.list': {
    method: 'GET',
    service: 'screencap',
    path: () => `/screencap/api/browser-q/videos`,
    tags: ['live-safe'],
  },
  'browser.videos.delete': {
    method: 'DELETE',
    service: 'screencap',
    path: ({ id }) => `/screencap/api/browser-q/videos/${enc(id)}`,
    tags: ['live-write'],
  },
  // BROWSERQ-P1: the person-only Act plane (services/collector/lib/browserActPersonRoute.js). A verified person's
  // browser-q Act tool call; the collector picks the agent (browser-q) and the org (the token's), holds writes for
  // approval exactly as /api/v1/tools/execute does, and refuses agents, leases, MCP, turn tokens and the service key.
  'browser.act.execute': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/browser/act/execute`,
    tags: ['live-write'],
  },
};
