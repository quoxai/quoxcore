/**
 * 'loops.*' endpoints: QLOOP-LIVE, observe a loop as it runs.
 * Served by the collector (/api/v1/loops/*), which forwards the caller's identity to the tasks
 * service that owns the durable per-loop event log. Contract: ~/quoxon-work/qloop-live-design.md section 1.
 */

export const loops = {
  'loops.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/loops`,
    tags: ['live-safe'],
  },
  'loops.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/loops/${id}`,
    tags: ['live-safe'],
  },
  'loops.events': {
    method: 'STREAM',
    service: 'collector',
    path: ({ id }) => `/api/v1/loops/${id}/events`,
    tags: ['live-safe'],
  },
};
