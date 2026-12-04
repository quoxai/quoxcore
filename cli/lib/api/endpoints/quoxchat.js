/**
 * 'quoxchat.*' endpoints — QuoxChat website-widget management (auth service,
 * services/auth/routes/widgets.js, mounted at plain `/api`, requireOrgMembership).
 *
 * Covers the QuoxChat Pro operator availability surface: `operator_online` and
 * `office_hours_json` live on the widget row and are toggled via the widget
 * PATCH route (plan-gated fields return 402 `plan_upgrade_required`).
 *
 * Live-support desk parity (QuoxChat Pro /live-support view): conversations
 * list/transcript come from services/auth/routes/widgets.js; operator-reply
 * comes from the separate org-authed router in
 * services/auth/routes/internal-widget-matrix.js (widgetConversationOrgRouter,
 * mounted at plain `/api` in server.js), which derives sender identity
 * server-side and 409s when the conversation isn't `handed_off`.
 */

// An id goes into the URL path as ONE segment: only the id shape (letters, digits, _ and -) is accepted, then it is
// percent-encoded. A '..' or '/' in an id (say, injected through chat into quox_cli_write) could otherwise make the URL
// normalise onto another route, e.g. DELETE /widgets/.. becoming DELETE /api/orgs/<org> (ROADY review, 2026-11-21).
export function pathId(id, what = 'id') {
  const v = String(id ?? '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(v)) {
    const e = new Error(`That ${what} is not valid: use the id exactly as quox quoxchat widgets or conversations prints it.`);
    e.code = 'invalid_id';
    throw e;
  }
  return encodeURIComponent(v);
}

export const quoxchat = {
  'quoxchat.widgets.get': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}`,
    tags: ['live-safe'],
  },
  'quoxchat.widgets.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets`,
    tags: ['live-safe'],
  },
  'quoxchat.widgets.create': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets`,
    tags: ['live-write'],
  },
  'quoxchat.widgets.delete': {
    method: 'DELETE',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}`,
    tags: ['live-write'],
  },
  'quoxchat.widgets.update': {
    method: 'PATCH',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}`,
    tags: ['live-write'],
  },
  'quoxchat.conversations.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/conversations`,
    tags: ['live-safe'],
  },
  'quoxchat.conversations.messages.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, widgetId, conversationId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/conversations/${pathId(conversationId, 'conversation id')}/messages`,
    tags: ['live-safe'],
  },
  'quoxchat.conversations.reply.create': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, widgetId, conversationId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/conversations/${pathId(conversationId, 'conversation id')}/operator-reply`,
    tags: ['live-write'],
  },
  'quoxchat.knowledge.sources.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/knowledge/sources`,
    tags: ['live-safe'],
  },
  // FND_01M85A96: deleted widgets whose stored knowledge is still queued for
  // a purge retry, or retired after the retries ran out (org admin read).
  'quoxchat.knowledge.purges.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/knowledge-purges`,
    tags: ['live-safe'],
  },
  'quoxchat.knowledge.qa.create': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/knowledge/qa`,
    tags: ['live-write'],
  },
  'quoxchat.simulate.create': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/simulate`,
    tags: ['live-write'],
  },
  'quoxchat.knowledge.upload': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/knowledge/upload`,
    tags: ['live-write'],
  },
  'quoxchat.knowledge.sources.delete': {
    method: 'DELETE',
    service: 'auth',
    path: ({ orgId, widgetId, sourceId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/knowledge/sources/${pathId(sourceId, 'source id')}`,
    tags: ['live-write'],
  },
  'quoxchat.publish.readiness.get': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/publish-readiness`,
    tags: ['live-safe'],
  },
  'quoxchat.publish.create': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/publish`,
    tags: ['live-write'],
  },
  // quox#2040: a widget's go-live security and test scenarios (services/auth/routes/widget-scenarios.js). Seeded rows
  // (is_seed) are read-only server side: PATCH and DELETE on one answer 403.
  'quoxchat.scenarios.list': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/scenarios`,
    tags: ['live-safe'],
  },
  'quoxchat.scenarios.get': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, widgetId, scenarioId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/scenarios/${pathId(scenarioId, 'scenario id')}`,
    tags: ['live-safe'],
  },
  'quoxchat.scenarios.create': {
    method: 'POST',
    service: 'auth',
    path: ({ orgId, widgetId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/scenarios`,
    tags: ['live-write'],
  },
  'quoxchat.scenarios.update': {
    method: 'PATCH',
    service: 'auth',
    path: ({ orgId, widgetId, scenarioId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/scenarios/${pathId(scenarioId, 'scenario id')}`,
    tags: ['live-write'],
  },
  'quoxchat.scenarios.delete': {
    method: 'DELETE',
    service: 'auth',
    path: ({ orgId, widgetId, scenarioId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/scenarios/${pathId(scenarioId, 'scenario id')}`,
    tags: ['live-write'],
  },
  'quoxchat.publish.jobs.get': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId, widgetId, jobId }) => `/api/orgs/${encodeURIComponent(orgId)}/widgets/${pathId(widgetId, 'widget id')}/publish/jobs/${pathId(jobId, 'job id')}`,
    tags: ['live-safe'],
  },
};
