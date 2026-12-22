/**
 * 'tui.*' endpoints: TUI SESSION LOG (owner quox#2310, "a proper session log / audit trail that it can reload in full").
 * Collector routes POST/GET /api/v1/tui/session-log/:key, keyed by the authenticated user (lib/tuiSessionLogRoutes.js).
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const tui = {
  'tui.session-log.append': {
    method: 'POST',
    service: 'collector',
    path: ({ key }) => `/api/v1/tui/session-log/${encodeURIComponent(key)}`,
    tags: ['live-write'],
  },
  'tui.session-log.read': {
    method: 'GET',
    service: 'collector',
    path: ({ key }) => `/api/v1/tui/session-log/${encodeURIComponent(key)}`,
    tags: ['live-safe'],
  },
};
