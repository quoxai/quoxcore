// VULCAN FND_01M7EBKGGYABCE0T6SWBGS5XJN: where an audience-bearing JWT may log in.
//
// The collector mints a short-lived per-turn tools token for its in-collector
// Claude CLI (services/collector/lib/turnToken.js: type 'access', aud
// 'quox:tools-execute', JWT_SECRET). Only the collector enforced the audience,
// so this service accepted it as a full user login on every memory route.
//
// Rule (middleware/auth.js authenticate + server.js optionalAuth): a token with
// ANY `aud` claim is refused unless the audience is exactly TURN_TOKEN_AUDIENCE
// AND the request is one of the (METHOD, path) pairs below, which are exactly
// the calls services/collector/lib/memoryToolHandlers.js makes with the
// caller's forwarded token (memory_save, memory_search, memory_update,
// memory_forget, entity_note) plus memory_history in lib/parityReadTools.js.
// Tokens with no `aud` are unaffected.

export const TURN_TOKEN_AUDIENCE = 'quox:tools-execute'

export const TURN_AUDIENCE_ROUTES = Object.freeze([
  ['POST', '/api/memory'],             // memory_save
  ['GET', '/api/memory'],              // memory_search (recent)
  ['GET', '/api/memory/search'],       // memory_search
  ['GET', '/api/entity/search'],       // memory_search entity lookup
  ['GET', '/api/memory/:id'],          // memory_update read-before-write, memory_forget name lookup
  ['PATCH', '/api/memory/:id'],        // memory_update
  ['DELETE', '/api/memory/:id'],       // memory_forget
  ['GET', '/api/memory/:id/history'],  // memory_history (lib/parityReadTools.js)
  ['POST', '/api/entity'],             // entity_note
  ['POST', '/api/entity/relation'],    // entity_note relations
])

// A :id parameter never matches a literal route name served under /api/memory
// (server.js RESERVED_MEMORY_PATHS plus the other fixed children), so
// GET /api/memory/export or DELETE /api/memory/core cannot ride the
// memory-by-id entries.
const RESERVED_PARAM_VALUES = new Set([
  'search', 'stats', 'export', 'core', 'migration', 'batch', 'consolidate', 'quota',
  'org-users', 'timeline', 'core-set', 'recall', 'identity', 'migrate', 'relation',
])

const COMPILED = TURN_AUDIENCE_ROUTES.map(([method, pattern]) => ({
  method,
  segments: pattern.split('/').slice(1),
}))

function pathSegments(rawPath) {
  let p = String(rawPath || '').split('?')[0]
  if (!p.startsWith('/')) return null
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1)
  const segs = p.split('/').slice(1)
  for (const s of segs) {
    if (!s) return null
    let decoded
    try { decoded = decodeURIComponent(s) } catch { return null }
    if (decoded === '.' || decoded === '..' || decoded.includes('/')) return null
  }
  return segs
}

export function isTurnAudienceRoute(method, rawPath) {
  const segs = pathSegments(rawPath)
  if (!segs) return false
  const m = String(method || '').toUpperCase()
  return COMPILED.some((r) => r.method === m
    && r.segments.length === segs.length
    && r.segments.every((s, i) => (s.startsWith(':')
      ? segs[i].length > 0 && !RESERVED_PARAM_VALUES.has(decodeURIComponent(segs[i]).toLowerCase())
      : s === segs[i])))
}

// No aud: allowed (unchanged). Exactly the turn audience: only on an allowlisted
// route. Any other aud (unknown string, array, null): never.
export function audienceAllowsRequest(payload, method, rawPath) {
  if (!payload || !Object.prototype.hasOwnProperty.call(payload, 'aud') || payload.aud === undefined) return true
  if (payload.aud !== TURN_TOKEN_AUDIENCE) return false
  return isTurnAudienceRoute(method, rawPath)
}
