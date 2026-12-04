// noteCoCited.js: QORTEX-VNEXT P2, inferred `co_cited` edges (migration 040).
//
// Two notes are co-cited when one answer cited both: citation_events.cited_note_ids, written by the collector after
// an answer that followed a quoxbrain search. For one org layout key (`org:<orgId>`), the same note set as the similar
// edges (this org's org-scope notes plus shared notes, knowledge layer; personal notes never feed org edges):
//   1. read this org's citation events only (citation_events.org_id), skipping the run when none arrived since the
//      last one (note_edge_state.co_cited_cursor holds the newest event rowid read);
//   2. count pairs, using at most the first CO_CITED_EVENT_CAP notes of each answer and only notes in the layout set;
//   3. keep a pair only when it is in BOTH ends' top CO_CITED_KEEP partners, so no note ever has more than
//      CO_CITED_KEEP co_cited edges (a hub cited with everything cannot flood its neighbourhood); score = answers citing both;
//   4. rewrite the org's co_cited rows (pairs stored once, src < dst) in batched transactions.
// Pure computation over a better-sqlite3 handle: production runs it in the edge worker after the similar edges, never
// on the main thread.

import { orgScopeKey, EDGE_WRITE_BATCH } from './noteEdges.js'

export const CO_CITED_KEEP = 8
export const CO_CITED_EVENT_CAP = 10
export const CO_CITED_METHOD = 'citation-events-pair-count'

const CANDIDATES = `notes n JOIN vaults v ON v.id = n.vault_id
  WHERE ((n.scope = 'org' AND n.org_id = ?) OR n.scope = 'shared') AND COALESCE(v.layer, 'knowledge') = 'knowledge'`

const yieldTurn = () => new Promise((r) => setImmediate(r))

export async function computeCoCitedEdges(db, { orgId, batchSize = EDGE_WRITE_BATCH, now = () => new Date().toISOString() } = {}) {
  if (!orgId) throw new Error('computeCoCitedEdges: orgId required')
  const t0 = Date.now()
  const scopeKey = orgScopeKey(orgId)
  const stats = { status: 'ok', events: 0, pairs: 0, edgesWritten: 0, edgesDeleted: 0, ms: 0 }
  const done = () => { stats.ms = Date.now() - t0; return stats }

  db.prepare('INSERT INTO note_edge_state (scope_key, org_id) VALUES (?, ?) ON CONFLICT(scope_key) DO NOTHING').run(scopeKey, orgId)
  const cursor = db.prepare('SELECT co_cited_cursor AS c FROM note_edge_state WHERE scope_key = ?').get(scopeKey)?.c ?? null
  const newest = db.prepare('SELECT MAX(rowid) AS r FROM citation_events WHERE org_id = ?').get(orgId)?.r ?? null
  if (newest === null || (cursor !== null && newest <= cursor)) { stats.status = 'no_change'; return done() }

  const inLayout = new Set(db.prepare(`SELECT n.id FROM ${CANDIDATES}`).all(orgId).map((r) => r.id))
  const counts = new Map()
  for (const ev of db.prepare('SELECT cited_note_ids AS ids FROM citation_events WHERE org_id = ? AND rowid <= ?').iterate(orgId, newest)) {
    stats.events++
    let ids
    try { ids = JSON.parse(ev.ids || '[]') } catch { continue }
    if (!Array.isArray(ids)) continue
    const use = [...new Set(ids.filter((x) => typeof x === 'string').slice(0, CO_CITED_EVENT_CAP))].filter((x) => inLayout.has(x))
    for (let i = 0; i < use.length; i++) {
      for (let j = i + 1; j < use.length; j++) {
        const [a, b] = use[i] < use[j] ? [use[i], use[j]] : [use[j], use[i]]
        const k = `${a}|${b}`
        counts.set(k, (counts.get(k) || 0) + 1)
      }
    }
  }
  stats.pairs = counts.size

  // Top CO_CITED_KEEP partners per note; a pair is kept only when BOTH ends rank it in their top, which bounds every
  // note's degree at CO_CITED_KEEP.
  const byNote = new Map()
  for (const [k, c] of counts) {
    const [a, b] = k.split('|')
    for (const n of [a, b]) { if (!byNote.has(n)) byNote.set(n, []); byNote.get(n).push([k, c]) }
  }
  const votes = new Map()
  for (const list of byNote.values()) {
    list.sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
    for (const [k] of list.slice(0, CO_CITED_KEEP)) votes.set(k, (votes.get(k) || 0) + 1)
  }
  const keep = new Set([...votes].filter(([, n]) => n === 2).map(([k]) => k))

  const stamp = now()
  const rows = [...keep].map((k) => { const [a, b] = k.split('|'); return [a, b, counts.get(k)] })
  const del = db.prepare("DELETE FROM note_edges WHERE scope_key = ? AND type = 'co_cited'")
  const ins = db.prepare(`INSERT INTO note_edges (scope_key, org_id, src_note_id, dst_note_id, type, score, method, computed_at)
    VALUES (?, ?, ?, ?, 'co_cited', ?, ?, ?)`)
  // One transaction for the delete plus the first batch keeps a reader from seeing an empty set; later batches follow.
  const first = rows.slice(0, batchSize)
  db.transaction(() => {
    stats.edgesDeleted = del.run(scopeKey).changes
    for (const [a, b, s] of first) ins.run(scopeKey, orgId, a, b, s, CO_CITED_METHOD, stamp)
  })()
  for (let i = batchSize; i < rows.length; i += batchSize) {
    await yieldTurn()
    const slice = rows.slice(i, i + batchSize)
    db.transaction(() => { for (const [a, b, s] of slice) ins.run(scopeKey, orgId, a, b, s, CO_CITED_METHOD, stamp) })()
  }
  stats.edgesWritten = rows.length
  db.prepare('UPDATE note_edge_state SET co_cited_cursor = ? WHERE scope_key = ?').run(newest, scopeKey)
  return done()
}
