/**
 * 'content.*' endpoints (stream CO, ContentQ P3): on-brand drafts with brand receipts.
 * See cli/lib/api/endpoints/index.js for aggregation + the fragment convention.
 *
 * Backend: collector routes under /api/v1/content/drafts (requireServiceOrUserAuth +
 * the `contentq` plugin licence; drafting also needs a brandq brand, 409 `no_brand`).
 * Contract: docs/CONTENTQ_P3_CONTRACT.md (Generation + CLI).
 *
 * CO-P4 (docs/CONTENTQ_P4_CONTRACT.md): the governed queue (/api/v1/content/slots) and standing grants
 * (/api/v1/content/grants). approve and schedule are a person's own action; grant and revoke need
 * ORG_MANAGE_SETTINGS (owner/admin); the routes refuse an agent session.
 */

const base = () => '/api/v1/content/drafts';
const one = (p) => `${base()}/${encodeURIComponent(p.draftId)}`;
const slots = () => '/api/v1/content/slots';
const slot = (p, verb) => `${slots()}/${encodeURIComponent(p.slotId)}/${verb}`;
const grants = () => '/api/v1/content/grants';
const briefs = () => '/api/v1/content/briefs';

export const content = {
  // One model call on the org's own keys (metered); returns the saved draft + receipt.
  'content.draft': {
    method: 'POST',
    service: 'collector',
    path: base,
  },
  'content.drafts': {
    method: 'GET',
    service: 'collector',
    path: base,
    tags: ['live-safe'],
  },
  'content.show': {
    method: 'GET',
    service: 'collector',
    path: one,
    tags: ['live-safe'],
  },
  // A human edit: new revision, the check re-runs, the receipt is updated.
  'content.edit': {
    method: 'PATCH',
    service: 'collector',
    path: one,
  },
  'content.discard': {
    method: 'POST',
    service: 'collector',
    path: (p) => `${one(p)}/discard`,
  },
  // ── CO-P3b briefs ──────────────────────────────────────────────────────
  // Stores a structured brief; no model call. POST content.draft { brief_id } drafts from it.
  'content.brief': {
    method: 'POST',
    service: 'collector',
    path: briefs,
  },
  'content.briefs': {
    method: 'GET',
    service: 'collector',
    path: briefs,
    tags: ['live-safe'],
  },
  // ── CO-P4 queue ────────────────────────────────────────────────────────
  // Queues only: never approves or publishes.
  'content.queue': {
    method: 'POST',
    service: 'collector',
    path: slots,
  },
  'content.slots': {
    method: 'GET',
    service: 'collector',
    path: slots,
    tags: ['live-safe'],
  },
  // The caller's own direct approval (freezes the payload hash); a person only.
  'content.approve': {
    method: 'POST',
    service: 'collector',
    path: (p) => slot(p, 'approve'),
  },
  'content.schedule': {
    method: 'POST',
    service: 'collector',
    path: (p) => slot(p, 'schedule'),
  },
  'content.cancel': {
    method: 'POST',
    service: 'collector',
    path: (p) => slot(p, 'cancel'),
  },
  'content.grants.list': {
    method: 'GET',
    service: 'collector',
    path: grants,
    tags: ['live-safe'],
  },
  // ORG_MANAGE_SETTINGS (owner/admin) only.
  'content.grants.grant': {
    method: 'POST',
    service: 'collector',
    path: grants,
  },
  'content.grants.revoke': {
    method: 'POST',
    service: 'collector',
    path: (p) => `${grants()}/${encodeURIComponent(p.grantId)}/revoke`,
  },
};
