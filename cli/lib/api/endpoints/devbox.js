/**
 * 'devbox.*' endpoints: DEVSUITE-TERMINAL P12. Read-only mirrors of dev-box terminal tools, owner of the instance
 * operator org only (services/collector/routes/devbox.js). `quox devbox repobrain-feed|usage|mail`.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const devbox = {
  'devbox.repobrain-feed': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/devbox/repobrain-feed`,
    tags: ['live-safe'],
  },
  'devbox.usage': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/devbox/usage`,
    tags: ['live-safe'],
  },
  'devbox.session-mail': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/devbox/session-mail`,
    tags: ['live-safe'],
  },
};
