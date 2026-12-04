// noteMentions.js: QORTEX-VNEXT P2, the grounded entity mention index (migration 041) and `entity` edges.
//
// For one org (`org:<orgId>` layout, the same note set as the other org edges: this org's org-scope notes,
// knowledge layer; personal notes, other orgs and the systems layer are never scanned):
//   1. keep only entities a mention can be trusted for: a person, organisation or place, a name of 4+ characters
//      that is not on the junk list (mirrors the memory service's entityLinker.isJunkEntityName: this service cannot
//      import that file);
//   2. scan the org's chunks for each name as a whole phrase (word boundaries, case-insensitive), at most
//      MENTION_CAP_PER_ENTITY chunks per entity per run, and rewrite the org's entity_mentions rows;
//   3. entity edges: two notes that both mention the same ORG-WIDE entity (owner __org__); score = shared entities;
//      kept only when in both ends' top ENTITY_KEEP partners. A member's own entity never creates an org edge.
// Pure computation over a better-sqlite3 handle: production runs it in the edge worker, never on the main thread.

import { orgScopeKey, EDGE_WRITE_BATCH } from './noteEdges.js'

export const ORG_WIDE_OWNER = '__org__'
export const MENTION_CAP_PER_ENTITY = 200
export const ENTITY_KEEP = 8
export const MENTION_METHOD = 'exact-name-word-boundary'
export const ENTITY_EDGE_METHOD = 'shared-org-entity-mentions'
const MENTION_TYPES = new Set(['person', 'organization', 'organisation', 'company', 'location', 'place'])
const JUNK = new Set(['with', 'or', 'if', 'the', 'and', 'name', 'key', 'table', 'status', 'a', 'an', 'of', 'to', 'in', 'on',
  'for', 'is', 'are', 'was', 'were', 'be', 'been', 'this', 'that', 'these', 'those', 'it', 'its', 'as', 'by', 'at', 'from',
  'not', 'but', 'so', 'no', 'yes', 'ok', 'true', 'false', 'null', 'none', 'n/a', 'na', 'unknown', 'value', 'type', 'data',
  'info', 'item', 'list', 'id', 'row', 'col', 'field', 'record'])

const CHUNKS = `SELECT c.id AS chunkId, c.note_id AS noteId, c.text AS text
  FROM note_chunks c JOIN notes n ON n.id = c.note_id JOIN vaults v ON v.id = n.vault_id
  WHERE n.org_id = ? AND n.scope = 'org' AND COALESCE(v.layer, 'knowledge') = 'knowledge'`

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const yieldTurn = () => new Promise((r) => setImmediate(r))

/** True when a mention of this entity can be trusted: a person, organisation or place with a real name. */
export function isMentionableEntity(e) {
  if (!e || typeof e.name !== 'string' || !e.id) return false
  const name = e.name.trim()
  if (name.length < 4 || !/[a-zA-Z]/.test(name) || JUNK.has(name.toLowerCase())) return false
  return MENTION_TYPES.has(String(e.entity_type || '').toLowerCase())
}

export async function computeEntityMentions(db, { orgId, entities = [], batchSize = EDGE_WRITE_BATCH, now = () => new Date().toISOString() } = {}) {
  if (!orgId) throw new Error('computeEntityMentions: orgId required')
  const t0 = Date.now()
  const stats = { status: 'ok', entities: 0, chunks: 0, mentions: 0, edgesWritten: 0, edgesDeleted: 0, ms: 0 }
  const usable = (Array.isArray(entities) ? entities : []).filter(isMentionableEntity)
  stats.entities = usable.length
  const matchers = usable.map((e) => ({ e, re: new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(e.name.trim())}(?![\\p{L}\\p{N}])`, 'iu'), n: 0 }))

  const rows = []
  for (const c of db.prepare(CHUNKS).iterate(orgId)) {
    stats.chunks++
    for (const m of matchers) {
      if (m.n >= MENTION_CAP_PER_ENTITY) continue
      const hit = m.re.exec(c.text)
      if (!hit) continue
      m.n++
      rows.push([m.e, c.noteId, c.chunkId, hit[0]])
    }
  }
  stats.mentions = rows.length

  const stamp = now()
  const del = db.prepare('DELETE FROM entity_mentions WHERE org_id = ?')
  const ins = db.prepare(`INSERT OR REPLACE INTO entity_mentions (org_id, owner_user_id, entity_id, entity_name, entity_type, note_id, chunk_id, matched_text, method, computed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const put = ([e, noteId, chunkId, text]) => ins.run(orgId, String(e.user_id || ORG_WIDE_OWNER), String(e.id), e.name.trim(), String(e.entity_type).toLowerCase(), noteId, chunkId, text, MENTION_METHOD, stamp)
  db.transaction(() => { del.run(orgId); for (const r of rows.slice(0, batchSize)) put(r) })()
  for (let i = batchSize; i < rows.length; i += batchSize) {
    await yieldTurn()
    const slice = rows.slice(i, i + batchSize)
    db.transaction(() => { for (const r of slice) put(r) })()
  }

  // Entity edges: notes sharing an ORG-WIDE entity only.
  const notesByEntity = new Map()
  for (const [e, noteId] of rows) {
    if (String(e.user_id || ORG_WIDE_OWNER) !== ORG_WIDE_OWNER) continue
    if (!notesByEntity.has(e.id)) notesByEntity.set(e.id, new Set())
    notesByEntity.get(e.id).add(noteId)
  }
  const counts = new Map()
  for (const set of notesByEntity.values()) {
    const ids = [...set].sort()
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const k = `${ids[i]}|${ids[j]}`
      counts.set(k, (counts.get(k) || 0) + 1)
    }
  }
  const byNote = new Map()
  for (const [k, c] of counts) for (const n of k.split('|')) { if (!byNote.has(n)) byNote.set(n, []); byNote.get(n).push([k, c]) }
  const votes = new Map()
  for (const list of byNote.values()) {
    list.sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
    for (const [k] of list.slice(0, ENTITY_KEEP)) votes.set(k, (votes.get(k) || 0) + 1)
  }
  const keep = [...votes].filter(([, n]) => n === 2).map(([k]) => k)
  const scopeKey = orgScopeKey(orgId)
  const delE = db.prepare("DELETE FROM note_edges WHERE scope_key = ? AND type = 'entity'")
  const insE = db.prepare(`INSERT INTO note_edges (scope_key, org_id, src_note_id, dst_note_id, type, score, method, computed_at)
    VALUES (?, ?, ?, ?, 'entity', ?, ?, ?)`)
  db.transaction(() => {
    stats.edgesDeleted = delE.run(scopeKey).changes
    for (const k of keep) { const [a, b] = k.split('|'); insE.run(scopeKey, orgId, a, b, counts.get(k), ENTITY_EDGE_METHOD, stamp) }
  })()
  stats.edgesWritten = keep.length
  stats.ms = Date.now() - t0
  return stats
}
