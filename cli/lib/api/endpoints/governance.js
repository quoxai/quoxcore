/**
 * 'governance.*' endpoints — OPGOV quox#582: the governance compiler's
 * draft-review-arm flow on the collector. Compile is deterministic
 * (lib/governance/ruleCompiler.js); arming requires a logged-in human, so a
 * service-key session can compile and list but never arm. Enforcement is
 * phase 3 and NOT wired yet; nothing here claims otherwise.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const governance = {
  // Pre-existing incident endpoints (from the monolithic endpoints.js split).
  'governance.incidents.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/governance/incidents/${id}`,
    tags: ['live-safe'],
  },
  'governance.incidents.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/governance/incidents`,
    tags: ['live-safe'],
  },
  // WAZ P11 slice 1b: the witnessed lifecycle move (claim = self, status with a resolution for terminal states).
  // Collector: lib/governanceIncidentLifecycle.js. Writes, so not live-safe.
  'governance.incidents.transition': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/governance/incidents/${encodeURIComponent(id)}/transition`,
  },
  // QUOXON incidents-tui: hand an incident to a slot (notified there) or a registered agent. Same door rules as
  // transition (signed-in person, org from the principal, witnessed). Collector: lib/governanceIncidentLifecycle.js.
  'governance.incidents.assign': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/governance/incidents/${encodeURIComponent(id)}/assign`,
  },
  // VULCAN (owner 2026-11-17): bulk close of qtrust:integrity evidence_mismatch incidents, dry run by default.
  // Human owner/admin of the instance operator org only; one witnessed batch envelope per real run.
  // Collector: lib/governanceIncidentBulkResolve.js. Writes, so not live-safe.
  'governance.incidents.resolveBulk': {
    method: 'POST',
    service: 'collector',
    path: () => `/governance/incidents/resolve-bulk`,
  },
  'governance.policy.compile': {
    method: 'POST',
    service: 'collector',
    path: (p) => `/orgs/${p.orgId}/governance/policies/compile`,
  },
  'governance.policy.list': {
    method: 'GET',
    service: 'collector',
    path: (p) => `/orgs/${p.orgId}/governance/policies${p.state ? `?state=${encodeURIComponent(p.state)}` : ''}`,
    tags: ['live-safe'],
  },
  'governance.policy.arm': {
    method: 'POST',
    service: 'collector',
    path: (p) => `/orgs/${p.orgId}/governance/policies/${p.id}/arm`,
  },
};

export default governance;
