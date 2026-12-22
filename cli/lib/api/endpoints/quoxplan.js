/**
 * 'quoxplan.*' endpoints — QuoxPlan (the productised planning suite,
 * STREAM_QUOXPLAN_PLAN.md), proxied through the collector
 * (services/collector/server.js: app.all('/api/v1/quoxplan/*', ...) rewrites
 * to QUOXPLAN_URL/api/v1/*, port 3107). Collector-direct, no org segment in
 * the URL — same shape as `quoxbox.*`/`traces.*`/`aee.*`/`mon.*`: the proxy
 * applies requireServiceOrUserAuth() server-side, no per-org scoping yet
 * (QuoxPlan is dummy-data-only until the P5 multi-tenant phase).
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const quoxplan = {
  'quoxplan.roadmaps.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/quoxplan/roadmaps`,
    tags: ['live-safe'],
  },
  // Roadmap-create primitive (ONBOARD step 0): there was no `roadmap create`
  // verb, only list. The wizard needs a governed way to give a fresh tenant
  // its own roadmap. Collector proxies POST /api/v1/quoxplan/roadmaps to the
  // QuoxPlan server, same governed path as every other quoxplan.* entry.
  'quoxplan.roadmaps.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/quoxplan/roadmaps`,
    tags: ['live-write'],
  },
  // Read-only free-text search over streams (id, name, summary, notes, plan, phase titles).
  'quoxplan.search': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/quoxplan/search`,
    tags: ['live-safe'],
  },
  'quoxplan.roadmap.streams.list': {
    method: 'GET',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/streams`,
    tags: ['live-safe'],
  },
  // One-screen roadmap brief (QUOXPLAN-TERMINAL): top priorities, needs-you,
  // unblockers, recent movers, stale count. Query: top (1..25), days (1..60).
  'quoxplan.roadmap.brief.get': {
    method: 'GET',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/brief`,
    tags: ['live-safe'],
  },
  'quoxplan.roadmap.timeline.get': {
    method: 'GET',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/timeline`,
    tags: ['live-safe'],
  },
  'quoxplan.roadmap.reprioritise': {
    method: 'POST',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/reprioritise`,
    tags: ['live-write'],
  },
  // QUOXPLAN-TERMINAL P14: bulk park/unpark. The plan is a GET (a dry run
  // that can never mutate); the POST applies it.
  'quoxplan.roadmap.park.plan': {
    method: 'GET',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/park-plan`,
    tags: ['live-safe'],
  },
  'quoxplan.roadmap.park': {
    method: 'POST',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/park`,
    tags: ['live-write'],
  },
  // QUOXPLAN-TERMINAL P16: the Monday x/y report.
  'quoxplan.roadmap.report.get': {
    method: 'GET',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/report`,
    tags: ['live-safe'],
  },
  'quoxplan.roadmap.streams.create': {
    method: 'POST',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/streams`,
    tags: ['live-write'],
  },
  // Archive / unarchive a roadmap (QUOXPLAN-TERMINAL, gripe quoxai/quox#1586):
  // hides it from GET /roadmaps and /search and refuses writes to its streams;
  // reads by id keep working. Both idempotent server-side.
  'quoxplan.roadmap.archive': {
    method: 'POST',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/archive`,
    tags: ['live-write'],
  },
  'quoxplan.roadmap.unarchive': {
    method: 'POST',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/unarchive`,
    tags: ['live-write'],
  },
  'quoxplan.roadmap.export.get': {
    method: 'GET',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/export`,
    tags: ['live-safe'],
  },
  'quoxplan.stream.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/quoxplan/streams/${id}`,
    tags: ['live-safe'],
  },
  'quoxplan.stream.update': {
    method: 'PATCH',
    service: 'collector',
    path: ({ id }) => `/api/v1/quoxplan/streams/${id}`,
    tags: ['live-write'],
  },
  'quoxplan.stream.rename': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/api/v1/quoxplan/streams/${id}/rename`,
    tags: ['live-write'],
  },
  'quoxplan.stream.notes.create': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/api/v1/quoxplan/streams/${id}/notes`,
    tags: ['live-write'],
  },
  'quoxplan.stream.phases.create': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/api/v1/quoxplan/streams/${id}/phases`,
    tags: ['live-write'],
  },
  'quoxplan.phase.update': {
    method: 'PATCH',
    service: 'collector',
    path: ({ phaseId }) => `/api/v1/quoxplan/phases/${phaseId}`,
    tags: ['live-write'],
  },
  'quoxplan.phase.delete': {
    method: 'DELETE',
    service: 'collector',
    path: ({ phaseId }) => `/api/v1/quoxplan/phases/${phaseId}`,
    tags: ['live-write'],
  },
  'quoxplan.stream.plan.put': {
    method: 'PUT',
    service: 'collector',
    path: ({ id }) => `/api/v1/quoxplan/streams/${id}/plan`,
    tags: ['live-write'],
  },
  'quoxplan.stream.plan.versions.list': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/quoxplan/streams/${id}/plan/versions`,
    tags: ['live-safe'],
  },
  // Action items (QUOXPLAN-TERMINAL: the dashboard's action-item panel had no
  // CLI counterpart). Server: quoxplan/server/src/api/actionItems.js. Auto
  // items (kind blocked/decision) are raised by stream status transitions;
  // manual items are added here. Statuses: OPEN | DONE | CANCELLED.
  'quoxplan.roadmap.actionItems.list': {
    method: 'GET',
    service: 'collector',
    path: ({ roadmapId }) => `/api/v1/quoxplan/roadmaps/${roadmapId}/action-items`,
    tags: ['live-safe'],
  },
  'quoxplan.stream.actionItems.list': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/quoxplan/streams/${id}/action-items`,
    tags: ['live-safe'],
  },
  'quoxplan.stream.actionItems.create': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/api/v1/quoxplan/streams/${id}/action-items`,
    tags: ['live-write'],
  },
  'quoxplan.actionItem.update': {
    method: 'PATCH',
    service: 'collector',
    path: ({ actionId }) => `/api/v1/quoxplan/action-items/${actionId}`,
    tags: ['live-write'],
  },
};
