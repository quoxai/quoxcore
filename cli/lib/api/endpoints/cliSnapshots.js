/**
 * 'cliSnapshots.*' endpoints: QUOXON chatgen-doctor / chatgen-config-profile-list. The person's own allowlisted
 * `quox doctor` and `quox config profile list` snapshots (services/collector/routes/cliSnapshots.js). The POST is made
 * by those two commands on a person's own login; `quox snapshots doctor|profiles` reads it back with its age.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const cliSnapshots = {
  'cliSnapshots.get': {
    method: 'GET',
    service: 'collector',
    path: ({ kind }) => `/api/v1/cli-snapshots/${encodeURIComponent(kind)}`,
    tags: ['live-safe'],
  },
  'cliSnapshots.create': {
    method: 'POST',
    service: 'collector',
    path: ({ kind }) => `/api/v1/cli-snapshots/${encodeURIComponent(kind)}`,
    tags: ['live-write'],
  },
};
