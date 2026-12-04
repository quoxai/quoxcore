/**
 * 'llama.*' endpoints: QLLAMA P2 read-only monitoring of the org's local inference hosts
 * (Ollama, LM Studio, vLLM), served by the collector (services/collector/lib/qllama/routes.js).
 * The org comes from the signed-in user server-side; ?host=<id> narrows to one host.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const llama = {
  'llama.hosts': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/hosts', tags: ['live-safe'] },
  'llama.status': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/status', tags: ['live-safe'] },
  'llama.models': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/models', tags: ['live-safe'] },
  'llama.ps': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/ps', tags: ['live-safe'] },
  // QLLAMA P4: pushed hardware telemetry and host push tokens. Token create/revoke go through v1.tools.execute
  // (approval-gated agent tools llama_token_create / llama_token_revoke); claim hands the requester the token once.
  'llama.hw': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/hw', tags: ['live-safe'] },
  // QLLAMA P4b: that pushed history over the last N minutes, summarised per metric (?host&minutes). Read-only.
  'llama.watch': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/watch', tags: ['live-safe'] },
  'llama.tokens': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/tokens', tags: ['live-safe'] },
  'llama.tokens.claim': { method: 'POST', service: 'collector', path: () => '/api/v1/llama/tokens/claim', tags: ['live-write'] },
  // QLLAMA P6: would a model fit and is it allowed (?host=&model=). warm/unload/pin/unpin/pull/rm go through
  // v1.tools.execute (approval-gated agent tools llama_warm / llama_unload / llama_pin / llama_pull / llama_rm).
  'llama.fit': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/fit', tags: ['live-safe'] },
  // QLLAMA P5: why is this host slow (?host=; no host = the org's first). Read-only.
  'llama.why': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/why', tags: ['live-safe'] },
  // QLLAMA P3: the flight recorder reads (?agent&model&host&kind&since&limit; ?since&by=model|agent|host). Read-only.
  'llama.history': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/history', tags: ['live-safe'] },
  'llama.top': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/top', tags: ['live-safe'] },
  // QLLAMA P7: the admission queues of the org's local Ollama hosts (?host=). Read-only, live in-process state.
  'llama.queue': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/queue', tags: ['live-safe'] },
  // QLLAMA P8: the kept bench results (?host&model&limit) and one bench by id. Running a bench goes through
  // v1.tools.execute (the approval-gated agent tool llama_bench), like warm.
  'llama.benches': { method: 'GET', service: 'collector', path: () => '/api/v1/llama/benches', tags: ['live-safe'] },
  'llama.benches.show': { method: 'GET', service: 'collector', path: (p) => `/api/v1/llama/benches/${encodeURIComponent((p && p.id) || '')}`, tags: ['live-safe'] },
};
