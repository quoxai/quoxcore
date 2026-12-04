// QORTEX-VNEXT P7: the contradiction lens. Read only.
//
// Where the data lives: QuoxDream (lib/quoxDream.js writeBelief) writes beliefs to the MEMORY
// service. On a contradiction it calls POST /api/memory/consolidate, which retires the losing
// belief: valid=false, superseded_by=<winner id>, metadata.contradiction_resolution (the reason)
// and metadata.superseded_at (when). Org beliefs are owned by '__org__', user-scope beliefs by the
// person. Each belief keeps its source brain note id in source_message_id. Nothing here writes.
//
// Isolation: the memory service is asked as the verified caller (X-Org-Id/X-User-Id from
// authenticate, never client input), which returns the caller's org beliefs plus their own. Every
// row is then checked again here (org must match, owner must be the caller or '__org__'), so a
// memory-side bug cannot widen what a person sees. Source note titles come from the brain only
// through scopeClause; a note the caller cannot see is named by neither id nor title.
import { getDatabase } from './db.js'
import { scopeClause } from './vaultStore.js'

export const ORG_OWNER = '__org__'
export const DEFAULT_LIMIT = 20
export const MAX_LIMIT = 50
// Retired beliefs read per request at most (pages of PAGE). Past this the answer says truncated.
export const SCAN_MAX = 1000
const PAGE = 200
const TIMEOUT_MS = 10000
const CONCURRENCY = 10
const EMPTY_MESSAGE = 'No contradictions found: QuoxDream has not marked any of your notes as disagreeing with each other.'

export class ContradictionsError extends Error {
  constructor(message, status) { super(message); this.status = status }
}

export function parseLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_LIMIT
  const s = String(raw).trim()
  if (!/^\d+$/.test(s) || Number(s) < 1) throw new ContradictionsError('limit must be a whole number of at least 1', 400)
  return Math.min(Number(s), MAX_LIMIT)
}

function resolveDeps(deps = {}) {
  return {
    fetchImpl: deps.fetchImpl || fetch,
    memoryUrl: deps.memoryUrl || process.env.MEMORY_URL || `http://${process.env.MEMORY_HOST || 'memory'}:${process.env.MEMORY_PORT || '3103'}`,
    serviceKey: deps.serviceKey !== undefined ? deps.serviceKey : (process.env.INTERNAL_SERVICE_KEY || '')
  }
}

const inScope = (row, orgId, userId) => Boolean(row && row.org_id === orgId && (row.user_id === userId || row.user_id === ORG_OWNER))
const isContradiction = (row) => Boolean(row && !row.valid && row.superseded_by && typeof row.metadata?.contradiction_resolution === 'string')
const detectedAt = (row) => row.metadata?.superseded_at || row.updated_at || null
const datedAt = (row) => row.metadata?.source_occurred_at || row.created_at || ''
const clip = (s, n) => (typeof s === 'string' ? s.slice(0, n) : null)

async function memoryGet(path, { orgId, userId }, d) {
  let res
  try {
    res = await d.fetchImpl(`${d.memoryUrl}${path}`, {
      headers: { 'X-Service-Key': d.serviceKey, 'X-Org-Id': orgId, 'X-User-Id': userId },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
  } catch (err) {
    throw new ContradictionsError(`memory service unreachable: ${err.message}`, 502)
  }
  return res
}

function noteTitles(orgId, userId, noteIds) {
  const ids = [...new Set(noteIds.filter((x) => typeof x === 'string' && x))]
  if (!ids.length) return new Map()
  const scoped = scopeClause(orgId, userId, { alias: 'n' })
  const rows = getDatabase().prepare(`SELECT n.id, n.title FROM notes n WHERE ${scoped.sql} AND n.id IN (${ids.map(() => '?').join(',')})`)
    .all(...scoped.params, ...ids)
  return new Map(rows.map((r) => [r.id, r.title]))
}

/**
 * The caller's contradictions, newest detection first.
 * -> { contradictions:[{ scope, superseded, superseding, newer_id, detected_at, reason, via }], count, limit, scanned, truncated, message? }
 */
export async function listContradictions({ orgId, userId, limit = DEFAULT_LIMIT }, deps = {}) {
  if (!orgId || !userId) throw new ContradictionsError('caller org and user are required', 401)
  const d = resolveDeps(deps)
  const who = { orgId: String(orgId), userId: String(userId) }

  const candidates = []
  let scanned = 0
  let truncated = false
  for (let offset = 0; offset < SCAN_MAX; offset += PAGE) {
    const res = await memoryGet(`/api/memory?valid=false&limit=${PAGE}&offset=${offset}`, who, d)
    if (!res.ok) throw new ContradictionsError(`memory service HTTP ${res.status}`, 502)
    const page = (await res.json().catch(() => ({}))).memories
    if (!Array.isArray(page)) throw new ContradictionsError('memory service returned no memories list', 502)
    scanned += page.length
    for (const r of page) if (inScope(r, who.orgId, who.userId) && isContradiction(r)) candidates.push(r)
    if (page.length < PAGE) break
    if (offset + PAGE >= SCAN_MAX) truncated = true
  }
  candidates.sort((a, b) => String(detectedAt(b) || '').localeCompare(String(detectedAt(a) || '')))

  // Resolve each winner through the belief history (the memory read that sees both the caller's and
  // the org's beliefs). A winner that is missing or outside the caller's scope drops the pair.
  const pairs = []
  for (let i = 0; i < candidates.length && pairs.length < limit; i += CONCURRENCY) {
    const batch = candidates.slice(i, i + CONCURRENCY)
    const found = await Promise.all(batch.map(async (loser) => {
      const res = await memoryGet(`/api/memory/${encodeURIComponent(loser.id)}/history`, who, d)
      if (res.status === 404) return null
      if (!res.ok) throw new ContradictionsError(`memory service HTTP ${res.status}`, 502)
      const history = (await res.json().catch(() => ({}))).history
      const winner = Array.isArray(history) ? history.find((h) => h && h.id === loser.superseded_by) : null
      return inScope(winner, who.orgId, who.userId) ? { loser, winner } : null
    }))
    for (const p of found) if (p && pairs.length < limit) pairs.push(p)
  }

  const titles = noteTitles(who.orgId, who.userId, pairs.flatMap((p) => [p.loser.source_message_id, p.winner.source_message_id]))
  const side = (row) => {
    const visible = titles.has(row.source_message_id)
    return { id: row.id, content: clip(row.content, 300), note_id: visible ? row.source_message_id : null, title: visible ? titles.get(row.source_message_id) : null, dated: datedAt(row) || null }
  }
  const contradictions = pairs.map(({ loser, winner }) => {
    const reason = loser.metadata.contradiction_resolution
    return {
      scope: loser.user_id === ORG_OWNER ? 'org' : 'user',
      superseded: side(loser),
      superseding: side(winner),
      newer_id: String(datedAt(loser)) > String(datedAt(winner)) ? loser.id : winner.id,
      detected_at: detectedAt(loser),
      reason: clip(reason, 400),
      via: (/^contradiction \((\w+)\)/.exec(reason) || [])[1] || null
    }
  })
  return { contradictions, count: contradictions.length, limit, scanned, truncated, ...(contradictions.length ? {} : { message: EMPTY_MESSAGE }) }
}

export function registerContradictionRoutes(app, authenticate, deps = {}) {
  app.get('/brain/contradictions', authenticate, async (req, res) => {
    try {
      const limit = parseLimit(req.query.limit)
      res.json(await listContradictions({ orgId: req.org_id, userId: req.user_id, limit }, deps))
    } catch (err) {
      if (err instanceof ContradictionsError) return res.status(err.status).json({ error: err.message })
      console.error('[brain/contradictions]', err.message)
      res.status(500).json({ error: 'contradictions read failed' })
    }
  })
}
