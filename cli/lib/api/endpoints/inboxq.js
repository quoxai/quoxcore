/**
 * 'inboxq.*' endpoints — InboxQ (governed email-management plugin), proxied
 * through the collector (services/collector/server.js:
 * /api/v1/inboxq/* -> InboxQ routes, org resolved server-side from auth).
 * No org segment in the URL — same shape as `quoxplan.*`/`quoxbox.*`.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const inboxq = {
  'inboxq.accounts.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/accounts`,
    tags: ['live-safe'],
  },
  'inboxq.accounts.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/accounts`,
    tags: ['live-write'],
  },
  'inboxq.accounts.delete': {
    method: 'DELETE',
    service: 'collector',
    path: ({ accountId }) => `/api/v1/inboxq/accounts/${accountId}`,
    tags: ['live-write'],
  },
  // AQ-1C part 2: mailbox ownership leaves. share/unshare: the owner (a person) or a human
  // org admin; claim: human org admin only, unclaimed mailboxes only. The server decides.
  'inboxq.accounts.share': {
    method: 'POST',
    service: 'collector',
    path: ({ accountId }) => `/api/v1/inboxq/accounts/${encodeURIComponent(accountId)}/share`,
    tags: ['live-write'],
  },
  'inboxq.accounts.unshare': {
    method: 'POST',
    service: 'collector',
    path: ({ accountId }) => `/api/v1/inboxq/accounts/${encodeURIComponent(accountId)}/unshare`,
    tags: ['live-write'],
  },
  'inboxq.accounts.claim': {
    method: 'POST',
    service: 'collector',
    path: ({ accountId }) => `/api/v1/inboxq/accounts/${encodeURIComponent(accountId)}/claim`,
    tags: ['live-write'],
  },
  // quox#1504: per-account TLS certificate pin (human org admin only).
  'inboxq.accounts.tlsPin': {
    method: 'PUT',
    service: 'collector',
    path: ({ accountId }) => `/api/v1/inboxq/accounts/${encodeURIComponent(accountId)}/tls-pin`,
    tags: ['live-write'],
  },
  'inboxq.syncStatus': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/sync-status`,
    tags: ['live-safe'],
  },
  'inboxq.messages.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/inboxq/messages/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  'inboxq.messages.fetchBody': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/api/v1/inboxq/messages/${encodeURIComponent(id)}/fetch-body`,
    tags: ['live-write'],
  },
  'inboxq.messages.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/messages`,
    tags: ['live-safe'],
  },
  'inboxq.zones.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/zones`,
    tags: ['live-safe'],
  },
  // AQ-9E U2: reversible moves
  'inboxq.moves.recent': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/moves/recent`,
    tags: ['live-safe'],
  },
  // quox#2215: the mailbox's real folder tree (live IMAP LIST, store union when unreachable).
  'inboxq.folders.tree': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/folders/tree`,
    tags: ['live-safe'],
  },
  // AQ-9E CLI parity: the route behind the dashboard move and the inbox_move chat tool (owner/reader-gated).
  'inboxq.messages.moveToFolder': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/messages/move-to-folder`,
    tags: ['live-write'],
  },
  'inboxq.moves.undo': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/moves/undo`,
    tags: ['live-write'],
  },
  'inboxq.sync': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/sync`,
    tags: ['live-write'],
  },
  'inboxq.report.generate': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/report/generate`,
    tags: ['live-write'],
  },
  'inboxq.report.latest': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/report/latest`,
    tags: ['live-safe'],
  },
  'inboxq.watches.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/watches`,
    tags: ['live-safe'],
  },
  'inboxq.watches.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/watches`,
    tags: ['live-write'],
  },
  'inboxq.watches.active': {
    method: 'POST',
    service: 'collector',
    path: ({ watchId }) => `/api/v1/inboxq/watches/${watchId}/active`,
    tags: ['live-write'],
  },
  'inboxq.watches.delete': {
    method: 'DELETE',
    service: 'collector',
    path: ({ watchId }) => `/api/v1/inboxq/watches/${watchId}`,
    tags: ['live-write'],
  },
  // AQ-9E-13a: move-rule bulk cleanup PREVIEW (read-only). Resolves a rule to a
  // matched set + destination and stores a durable preview; moves nothing.
  'inboxq.cleanup.preview': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/cleanup/preview`,
    tags: ['live-safe'],
  },
  // AQ-9E-13b: apply a previewed cleanup (files a human approval card; moves
  // nothing until approved) and undo a whole cleanup run within 7 days.
  'inboxq.cleanup.apply': {
    method: 'POST',
    service: 'collector',
    path: ({ previewId }) => `/api/v1/inboxq/cleanup/apply/${previewId}`,
    tags: ['live-write'],
  },
  'inboxq.cleanup.undo': {
    method: 'POST',
    service: 'collector',
    path: ({ runId }) => `/api/v1/inboxq/cleanup/undo/${runId}`,
    tags: ['live-write'],
  },
  'inboxq.proposals.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/proposals`,
    tags: ['live-safe'],
  },
  'inboxq.proposals.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/proposals`,
    tags: ['live-write'],
  },
  'inboxq.proposals.resolve': {
    method: 'POST',
    service: 'collector',
    path: ({ proposalId }) => `/api/v1/inboxq/proposals/${proposalId}/resolve`,
    tags: ['live-write'],
  },
  // AQ-9E: take back a pending proposal without deciding it.
  'inboxq.proposals.withdraw': {
    method: 'POST',
    service: 'collector',
    path: ({ proposalId }) => `/api/v1/inboxq/proposals/${proposalId}/withdraw`,
    tags: ['live-write'],
  },
  // EMAIL-Q CLI audit (2026-11-09): the sender/junk routes the dashboard already
  // calls (src/components/inboxq/lib/api.js), wrapped by `quox mail block|unblock|
  // blocked|junk|trust`. No new server logic: these are the existing InboxQ routes.
  'inboxq.messages.search': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/messages/search`,
    tags: ['live-safe'],
  },
  // AQ-9E-12: sent mail with no reply after N days (`quox mail waiting`).
  'inboxq.waiting': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/waiting`,
    tags: ['live-safe'],
  },
  'inboxq.messages.confirmJunk': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/messages/confirm-junk`,
    tags: ['live-write'],
  },
  'inboxq.senders.block': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/senders/block`,
    tags: ['live-write'],
  },
  'inboxq.senders.unblock': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/senders/unblock`,
    tags: ['live-write'],
  },
  'inboxq.senders.blocked': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/inboxq/senders/blocked`,
    tags: ['live-safe'],
  },
  'inboxq.senders.trust': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/inboxq/senders/trust`,
    tags: ['live-write'],
  },
};
