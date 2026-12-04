/**
 * 'brain.*' endpoints — Quox Qortex (services/quoxbrain, port 3106).
 * Mirrors the 'memory.*' fragment (./memory.js) convention. See
 * cli/lib/api/endpoints/index.js for aggregation + the fragment convention.
 *
 * Route confirmation (services/quoxbrain/server.js): brain.search.list is a
 * POST (not GET) — the route takes { query, limit, offset, ... } in the
 * request body, not a query string. Response shape: { results, tookMs }.
 */

export const brain = {
  'brain.note.get': {
    method: 'GET',
    service: 'quoxbrain',
    path: ({ id }) => `/notes/${id}`,
    tags: ['live-safe'],
  },
  'brain.search.list': {
    method: 'POST',
    service: 'quoxbrain',
    path: () => `/brain/search`,
    tags: ['live-safe'],
  },
  // ONE-BRAIN CX2: token-budgeted context pack. Body { query, tokenBudget? };
  // shape { passages, tokensUsed, insufficient, relevance, retrieval }.
  'brain.context.pack': {
    method: 'POST',
    service: 'quoxbrain',
    path: () => `/brain/context`,
    tags: ['live-safe'],
  },
  // BRAIN2-V3 A2: capture a note into the caller's NotesQ vault
  // (services/quoxbrain/lib/capture.js). Body { text?, title?, url?, tags? };
  // shape { noteId, status: created|updated|unchanged, title }.
  'brain.capture.create': {
    method: 'POST',
    service: 'quoxbrain',
    path: () => `/brain/capture`,
    tags: ['write'],
  },
  // QORTEX-VNEXT P7: QuoxDream run coverage for the caller's org (GET /brain/dream/status, org from auth).
  'brain.dream.status': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/dream/status`,
    tags: ['live-safe'],
  },
  // QORTEX-VNEXT P7: the caller's own QuoxDream opt-in for their personal notes (default off). GET reads it; PUT
  // { enabled } sets it. User and org come from the credential, never the body; the server refuses agents.
  'brain.dream.personal.get': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/dream/personal`,
    tags: ['live-safe'],
  },
  'brain.dream.personal.set': {
    method: 'PUT',
    service: 'quoxbrain',
    path: () => `/brain/dream/personal`,
    tags: ['write'],
  },
  // QORTEX-VNEXT P7 (2026-11-15): which orgs QuoxDream runs for (instance setting; human instance admin only).
  'brain.dream.orgs.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/admin/quoxdream/orgs`,
    tags: ['live-safe'],
  },
  'brain.dream.orgs.set': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/admin/quoxdream/orgs`,
    tags: ['live-write'],
  },
  'brain.status.list': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/status`,
    tags: ['live-safe'],
  },
  // BRAIN2-AUDIT: the usage ledger (services/quoxbrain/server.js
  // GET /brain/usage, org-scoped by the authenticate middleware) — "is it
  // used?" as a visible number. Shape: { week, total, lastAgentQueryAt,
  // lastSearchAt }, each period carrying per-surface counts plus a
  // byExternalSource breakdown.
  'brain.usage.list': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/usage`,
    tags: ['live-safe'],
  },
  // BRAIN2-W13 A 118: durable per-turn citation records (GET /brain/citations?session=&limit=).
  'brain.citations.list': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/citations`,
    tags: ['live-safe'],
  },
  // ONE-BRAIN CX5: relevance judgements (the labelled eval set).
  'brain.judgements.create': {
    method: 'POST',
    service: 'quoxbrain',
    path: () => `/brain/judgements`,
    tags: ['write'],
  },
  'brain.judgements.list': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/judgements`,
    tags: ['live-safe'],
  },
  // ONE-BRAIN CX6: topic subscriptions ("tell my slot when new notes about X land").
  'brain.subscriptions.create': {
    method: 'POST',
    service: 'quoxbrain',
    path: () => `/brain/subscriptions`,
    tags: ['write'],
  },
  // ONE-BRAIN CX6: the Feed's source registry (collector feedApiHandlers.js).
  'brain.sources.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/feed/sources`,
    tags: ['live-safe'],
  },
  'brain.sources.update': {
    method: 'PUT',
    service: 'collector',
    path: ({ type }) => `/api/feed/sources/${encodeURIComponent(type)}`,
    tags: ['write'],
  },
  'brain.subscriptions.list': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/subscriptions`,
    tags: ['live-safe'],
  },
  'brain.subscriptions.delete': {
    method: 'DELETE',
    service: 'quoxbrain',
    path: ({ id }) => `/brain/subscriptions/${encodeURIComponent(id)}`,
    tags: ['write'],
  },
  // BRAIN2-AUDIT: "Ask Qortex" starter questions generated from the caller's
  // own corpus (services/quoxbrain/lib/suggestions.js, GET /brain/suggestions).
  // Shape: { suggestions:[{question,reason,source,noteId}], message?, generatedAt }.
  'brain.suggestions.list': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/suggestions`,
    tags: ['live-safe'],
  },
  // BRAIN2-V3 B3: daily brief (services/quoxbrain/lib/brief.js, GET /brain/brief?since=24h).
  'brain.brief.get': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/brief`,
    tags: ['live-safe'],
  },
  // BRAIN2-W8: portable export of the caller's visible notes (services/quoxbrain
  // GET /export). ?format=jsonl (default, application/x-ndjson) | markdown (tar).
  'brain.export.get': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/export`,
    tags: ['live-safe'],
  },
  'brain.vaults.list': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/vaults`,
    tags: ['live-safe'],
  },
  // QORTEX-VNEXT P2: typed edges of one note (GET /brain/edges?note=&type=).
  // Shape { note, edges:[{type, inferred, noteId, title, score, direction}] }.
  // QORTEX-VNEXT P2 (migration 041): notes that mention an entity.
  'brain.mentions.get': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/mentions`,
    tags: ['live-safe'],
  },
  'brain.edges.get': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/edges`,
    tags: ['live-safe'],
  },
  // Shape { scopeKey, floor:{key,value,source}, counts:{similarEdges, notesWithSimilar}, job }.
  'brain.edges.status': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/edges/status`,
    tags: ['live-safe'],
  },
  // Org admin: full rebuild in the background worker. 202 { requested, state }.
  'brain.edges.rebuild': {
    method: 'POST',
    service: 'quoxbrain',
    path: () => `/brain/edges/rebuild`,
    tags: ['write'],
  },
  // The similar-edge floor in force: { key, value, source }. Set it with
  // v1.settings.set (BRAIN_SIMILAR_EDGE_FLOOR).
  'brain.edges.threshold.get': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/edges/threshold`,
    tags: ['live-safe'],
  },
  // QORTEX-VNEXT P2 step 3: the org's semantic layout. Shape { scopeKey,
  // version, builtAt, method, counts:{placed, knnPlaced, clusters}, job }.
  'brain.layout.status': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/layout/status`,
    tags: ['live-safe'],
  },
  // Org admin: fresh re-layout in the background worker. 202 { requested, state }.
  'brain.layout.rebuild': {
    method: 'POST',
    service: 'quoxbrain',
    path: () => `/brain/layout/rebuild`,
    tags: ['write'],
  },
  // QORTEX-VNEXT P2 step 4: the brain map (GET /brain/map?lod=&cluster=&limit=&layers=).
  // Shape { lod, layers, layout, counters:{totalNotes, knowledgeNotes, systemsNotes,
  // rendered, filtered, pendingEmbedding, pendingLayout, edges:{link, similar}},
  // clusters | notes+edges+available }.
  'brain.map.get': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/map`,
    tags: ['live-safe'],
  },
  // QORTEX-VNEXT P2 step 5: GET /brain/timeline?bucket=day|week|month&layers=.
  // Shape { bucket, layers, buckets:[{start,total,bySource,byKind}], unknownTime,
  // ingested:{buckets:[{start,total}], unknownTime}, totals:{notes,withTime,unknownTime} }.
  // QORTEX-VNEXT P5: the caller's brain view state (display only). GET ?session=;
  // PUT { session?, state?, replace?, highlightQuery? } -> { session, state, version, updatedAt, updatedBy, dropped, matched? }.
  'brain.view.get': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/view`,
    tags: ['live-safe'],
  },
  'brain.view.put': {
    method: 'PUT',
    service: 'quoxbrain',
    path: () => `/brain/view`,
    tags: ['live-write'],
  },
  'brain.timeline.get': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/timeline`,
    tags: ['live-safe'],
  },
  // QORTEX-VNEXT P7: GET /brain/contradictions?limit= (the contradiction lens). Shape { contradictions:[{ scope,
  // superseded, superseding, newer_id, detected_at, reason, via }], count, limit, scanned, truncated, message? }.
  'brain.contradictions.list': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/contradictions`,
    tags: ['live-safe'],
  },
  // QORTEX-VNEXT P3: GET /brain/first?q=&by=me. Shape { query, by, first, mentions:[{title, author_role,
  // said_at, text}], unknown_role_matches, abstained, reason }.
  'brain.first.get': {
    method: 'GET',
    service: 'quoxbrain',
    path: () => `/brain/first`,
    tags: ['live-safe'],
  },
  // QORTEX-VNEXT P3: import an AI chat export (collector feedApiHandlers.js createIngestAiHistoryHandler). Body
  // { conversations, source: chatgpt|claude|gemini|perplexity, scope?: user|org }, at most 200 conversations per call;
  // shape { pushed, skipped, redacted }. The collector pushes with the service key, so speakers and times are kept.
  'brain.import.chat': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/feed/ai-history`,
    tags: ['write'],
  },
  // QORTEX-VNEXT P2: move a vault between layers. Body { layer: knowledge|systems };
  // shape { id, name, layer, layer_source, previous }. Org admin.
  'brain.vaults.layer.set': {
    method: 'PUT',
    service: 'quoxbrain',
    path: ({ id }) => `/vaults/${encodeURIComponent(id)}/layer`,
    tags: ['write'],
  },
};
