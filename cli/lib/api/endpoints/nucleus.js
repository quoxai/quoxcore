/**
 * 'nucleus.*' endpoints: RepoBrain target registration and setup status through the collector's governed
 * /api/v1/nucleus/* proxy (services/collector/server.js), which licence-gates, org-scopes (quox#2090) and audits
 * every call, records the creating org as a target's owner, and stamps source_config.org_id itself when a private
 * target borrows the org's GitHub credential (auth: 'org_github'). The CLI never reaches the engine directly.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const nucleus = {
  'nucleus.targets.list': { method: 'GET', service: 'collector', path: () => '/api/v1/nucleus/targets', tags: ['live-safe'] },
  // Create + clone + index in one call; answers { target_id, job_id, status: 'in_progress', source_type }.
  'nucleus.targets.setup': { method: 'POST', service: 'collector', path: () => '/api/v1/nucleus/targets/setup', tags: ['live-write'] },
  'nucleus.targets.setupStatus': {
    method: 'GET',
    service: 'collector',
    path: ({ targetId }) => `/api/v1/nucleus/targets/${encodeURIComponent(targetId)}/setup-status`,
    tags: ['live-safe'],
  },
};
