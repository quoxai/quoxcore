/**
 * 'lucid.*' endpoints: LUCID situational-awareness journal (`quox lucid`).
 * Collector routes under /api/v1/lucid (org-scoped, requireServiceOrUserAuth).
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const lucid = {
  'lucid.situation': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/lucid/situation`,
    tags: ['live-safe'],
  },
  'lucid.ack': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/lucid/ack`,
    tags: ['live-write'],
  },
  // QUOXIDENTITY AS-10(a): one Claude Code session event, posted with the caller's own login (never the service key).
  'lucid.events': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/lucid/events`,
    tags: ['live-write'],
  },
  'lucid.subjects': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/lucid/subjects`,
    tags: ['live-safe'],
  },
  'lucid.feeds': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/lucid/feeds`,
    tags: ['live-safe'],
  },
  'lucid.journal': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/lucid/journal`,
    tags: ['live-safe'],
  },
  'lucid.replay': { method: 'GET', service: 'collector', path: () => `/api/v1/lucid/replay`, tags: ['live-safe'] },
  'lucid.told': { method: 'GET', service: 'collector', path: () => `/api/v1/lucid/told`, tags: ['live-safe'] },
  'lucid.item': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/lucid/item`,
    tags: ['live-safe'],
  },
  'lucid.measure': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/lucid/measure`,
    tags: ['live-write'],
  },
  'lucid.lessons': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/lucid/lessons`,
    tags: ['live-safe'],
  },
  'lucid.teach': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/lucid/teach`,
    tags: ['live-write'],
  },
  'lucid.lessons.delete': {
    method: 'DELETE',
    service: 'collector',
    path: ({ id }) => `/api/v1/lucid/lessons/${encodeURIComponent(id)}`,
    tags: ['live-write'],
  },
  'lucid.herald': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/lucid/herald`,
    tags: ['live-safe'],
  },
  'lucid.herald.settings': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/lucid/herald/settings`,
    tags: ['live-write'],
  },
  'lucid.herald.test': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/lucid/herald/test`,
    tags: ['live-safe'],
  },
  // LUCID-INTELLIGENCE World Model (LI-1): goals, initiatives, decisions, links. People confirm; agents propose.
  'lucid.world.list': { method: 'GET', service: 'collector', path: () => `/api/v1/lucid/intelligence/world`, tags: ['live-safe'] },
  'lucid.world.create': { method: 'POST', service: 'collector', path: () => `/api/v1/lucid/intelligence/world`, tags: ['live-write'] },
  'lucid.world.export': { method: 'GET', service: 'collector', path: () => `/api/v1/lucid/intelligence/world/export`, tags: ['live-safe'] },
  'lucid.world.erase': { method: 'DELETE', service: 'collector', path: () => `/api/v1/lucid/intelligence/world/mine`, tags: ['live-write'] },
  'lucid.world.get': { method: 'GET', service: 'collector', path: ({ id }) => `/api/v1/lucid/intelligence/world/${encodeURIComponent(id)}`, tags: ['live-safe'] },
  'lucid.world.amend': { method: 'PATCH', service: 'collector', path: ({ id }) => `/api/v1/lucid/intelligence/world/${encodeURIComponent(id)}`, tags: ['live-write'] },
  'lucid.world.confirm': { method: 'POST', service: 'collector', path: ({ id }) => `/api/v1/lucid/intelligence/world/${encodeURIComponent(id)}/confirm`, tags: ['live-write'] },
  'lucid.world.archive': { method: 'POST', service: 'collector', path: ({ id }) => `/api/v1/lucid/intelligence/world/${encodeURIComponent(id)}/archive`, tags: ['live-write'] },
  'lucid.world.restore': { method: 'POST', service: 'collector', path: ({ id }) => `/api/v1/lucid/intelligence/world/${encodeURIComponent(id)}/restore`, tags: ['live-write'] },
  'lucid.world.history': { method: 'GET', service: 'collector', path: ({ id }) => `/api/v1/lucid/intelligence/world/${encodeURIComponent(id)}/history`, tags: ['live-safe'] },
  // LUCID-INTELLIGENCE LI-2 shadow insights (read-only, except a person deciding a proposed link).
  'lucid.insights.list': { method: 'GET', service: 'collector', path: () => `/api/v1/lucid/intelligence/insights`, tags: ['live-safe'] },
  'lucid.insights.status': { method: 'GET', service: 'collector', path: () => `/api/v1/lucid/intelligence/insights/status`, tags: ['live-safe'] },
  // LI-4: a person's feedback on an insight (useful / not_useful / wrong + optional correction).
  'lucid.insights.feedback': { method: 'POST', service: 'collector', path: ({ id }) => `/api/v1/lucid/intelligence/insights/${encodeURIComponent(id)}/feedback`, tags: ['live-write'] },
  'lucid.insights.decide': { method: 'POST', service: 'collector', path: ({ id, goalId }) => `/api/v1/lucid/intelligence/insights/${encodeURIComponent(id)}/links/${encodeURIComponent(goalId)}`, tags: ['live-write'] },
  'lucid.insights.get': { method: 'GET', service: 'collector', path: ({ id }) => `/api/v1/lucid/intelligence/insights/${encodeURIComponent(id)}`, tags: ['live-safe'] },
  // LUCID-INTELLIGENCE LI-3 brief (read-only, never moves a cursor).
  'lucid.brief': { method: 'GET', service: 'collector', path: () => `/api/v1/lucid/intelligence/brief`, tags: ['live-safe'] },
};
