/**
 * 'ladon.*' endpoints: Ladon's status (AQ-9H LADON Phase 2), served by the collector at
 * /api/v1/ladon/status (services/collector/lib/ladon/statusApi.js). Org and person come from
 * the signed-in user server-side; no org segment in the URL.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const ladon = {
  'ladon.status': { method: 'GET', service: 'collector', path: () => '/api/v1/ladon/status', tags: ['live-safe'] },
  // Phase 3: the office brief for the signed-in person, composed now (a read).
  'ladon.brief': { method: 'GET', service: 'collector', path: () => '/api/v1/ladon/brief', tags: ['live-safe'] },
  // Phase 3 tranche 2: the scheduled daily brief. The person's own schedule and their stored briefs.
  'ladon.brief.settings.get': { method: 'GET', service: 'collector', path: () => '/api/v1/ladon/brief/settings', tags: ['live-safe'] },
  'ladon.brief.settings.set': { method: 'PUT', service: 'collector', path: () => '/api/v1/ladon/brief/settings', tags: ['live-write'] },
  // T2c: register an approval card for watching; a PERSON's pick on it is applied to their own schedule.
  'ladon.briefSettingsAsks': { method: 'POST', service: 'collector', path: () => '/api/v1/ladon/brief/settings/asks', tags: ['live-write'] },
  'ladon.briefSettingsAsk': { method: 'POST', service: 'collector', path: () => '/api/v1/ladon/brief/settings/ask', tags: ['live-write'] },
  // Phase 5: the person's pending approval cards, with which may be approved together (a read; deciding is `quox approvals approve`).
  'ladon.approvals': { method: 'GET', service: 'collector', path: () => '/api/v1/ladon/approvals', tags: ['live-safe'] },
  // Phase 6: meeting prep for one occurrence (?event=<key> or ?next=1), a read with every item cited.
  'ladon.prep': { method: 'GET', service: 'collector', path: () => '/api/v1/ladon/prep', tags: ['live-safe'] },
  'ladon.brief.history': { method: 'GET', service: 'collector', path: () => '/api/v1/ladon/brief/history', tags: ['live-safe'] },
  // Phase 6 slice 2: the person's durable hand-offs (a read; ?state=open or ?late=1).
  // Phase 6 slice 3: meeting notes to proposed commitments (a write of proposals only; nothing becomes open).
  'ladon.debrief': { method: 'POST', service: 'collector', path: () => '/api/v1/ladon/debrief', tags: ['live-write'] },
  'ladon.delegations': { method: 'GET', service: 'collector', path: () => '/api/v1/ladon/delegations', tags: ['live-safe'] },
  // Phase 7 slice 1: the daily close (?date=YYYY-MM-DD) and the weekly review (?week=YYYY-Www), composed only from receipts (reads).
  'ladon.close': { method: 'GET', service: 'collector', path: () => '/api/v1/ladon/close', tags: ['live-safe'] },
  'ladon.review': { method: 'GET', service: 'collector', path: () => '/api/v1/ladon/review', tags: ['live-safe'] },
  // Phase 7 slice 2: when the scheduled daily close and weekly review arrive (the person's own; PUT is human only).
  'ladon.rhythm.settings.get': { method: 'GET', service: 'collector', path: () => '/api/v1/ladon/rhythm/settings', tags: ['live-safe'] },
  'ladon.rhythm.settings.set': { method: 'PUT', service: 'collector', path: () => '/api/v1/ladon/rhythm/settings', tags: ['live-write'] },
  // Phase 7: file the rhythm-settings card for the caller; a PERSON's pick on it is applied to their own close and review.
  'ladon.rhythmSettingsAsk': { method: 'POST', service: 'collector', path: () => '/api/v1/ladon/rhythm/settings/ask', tags: ['live-write'] },
  // Phase 6 slice 4: chase, the person raises one of their own late hand-offs again now (a write; nothing is re-run).
  'ladon.delegations.chase': { method: 'POST', service: 'collector', path: ({ handle }) => `/api/v1/ladon/delegations/${encodeURIComponent(handle)}/chase`, tags: ['live-write'] },
};
