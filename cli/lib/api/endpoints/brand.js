/**
 * 'brand.*' endpoints (stream CO, Brand Canon P0): the org's brand canon.
 * See cli/lib/api/endpoints/index.js for aggregation + the fragment convention.
 *
 * Backend: services/auth/routes/brandCanon.js, mounted beside quoxhat at plain
 * `/api` on the auth service; every route applies requireAuth +
 * requireOrgMembership and the `brandq` plugin licence check.
 * Contract: docs/BRAND_CANON_P0_CONTRACT.md (Auth routes).
 *
 * `brand` path params are an id ('brd_…') or a slug; the route resolves both.
 *
 * P1 (docs/BRAND_CANON_P1_CONTRACT.md): coverage + question bank on auth (same read gates),
 * ingest on the collector (fetch + extract, returns proposals; it never writes the brand).
 */

const base = ({ orgId }) => `/api/orgs/${orgId}/brands`;
const one = (p) => `${base(p)}/${encodeURIComponent(p.brand)}`;

export const brand = {
  'brand.list': {
    method: 'GET',
    service: 'auth',
    path: base,
    tags: ['live-safe'],
  },
  'brand.create': {
    method: 'POST',
    service: 'auth',
    path: base,
  },
  'brand.get': {
    method: 'GET',
    service: 'auth',
    path: one,
    tags: ['live-safe'],
  },
  'brand.definition': {
    method: 'PUT',
    service: 'auth',
    path: (p) => `${one(p)}/definition`,
  },
  'brand.rules.add': {
    method: 'POST',
    service: 'auth',
    path: (p) => `${one(p)}/rules`,
  },
  'brand.rules.disable': {
    method: 'POST',
    service: 'auth',
    path: (p) => `${one(p)}/rules/${encodeURIComponent(p.ruleId)}/disable`,
  },
  'brand.rules.enable': {
    method: 'POST',
    service: 'auth',
    path: (p) => `${one(p)}/rules/${encodeURIComponent(p.ruleId)}/enable`,
  },
  // Soft archive (undoable): hidden from list, refused for resolve/check/drafting; show + history still work.
  'brand.archive': {
    method: 'POST',
    service: 'auth',
    path: (p) => `${one(p)}/archive`,
  },
  'brand.unarchive': {
    method: 'POST',
    service: 'auth',
    path: (p) => `${one(p)}/unarchive`,
  },
  // Move the org default brand (one default per org; an archived brand is refused 409 brand_archived).
  'brand.default': {
    method: 'POST',
    service: 'auth',
    path: (p) => `${one(p)}/default`,
  },
  // Rename: display name only (the slug stays). 409 name_taken / name_is_slug / brand_archived.
  'brand.rename': {
    method: 'POST',
    service: 'auth',
    path: (p) => `${one(p)}/rename`,
  },
  // PERMANENT delete of an ARCHIVED brand, its revisions and rules. Person only, one-shot step-up token (scope override).
  'brand.delete': {
    method: 'DELETE',
    service: 'auth',
    path: one,
  },
  'brand.history': {
    method: 'GET',
    service: 'auth',
    path: (p) => `${one(p)}/history`,
    tags: ['live-safe'],
  },
  'brand.resolve': {
    method: 'GET',
    service: 'auth',
    path: (p) => `${one(p)}/resolve`,
    tags: ['live-safe'],
  },
  // Pure read on the server (no write, no revision): checks text against the effective canon.
  'brand.check': {
    method: 'POST',
    service: 'auth',
    path: (p) => `${one(p)}/check`,
    tags: ['live-safe'],
  },
  // P1: discovery. Coverage map + next questions for a depth (quick|fine-tune|deep).
  'brand.coverage': {
    method: 'GET',
    service: 'auth',
    path: (p) => `${one(p)}/coverage`,
    tags: ['live-safe'],
  },
  'brand.bank': {
    method: 'GET',
    service: 'auth',
    path: ({ orgId }) => `/api/orgs/${orgId}/brand-discovery/bank`,
    tags: ['live-safe'],
  },
  // Collector: fetch/extract a url, file or text and RETURN proposals (model call, metered).
  'brand.ingest': {
    method: 'POST',
    service: 'collector',
    path: () => '/api/v1/brand/ingest',
  },
};
