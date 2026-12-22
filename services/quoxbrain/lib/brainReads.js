// The heavy brain-level READS (GET /brain/graph, GET /brain/sources, the
// /brain/context sparse leg), as one
// executor shared by the read-pool workers and the main thread's inline
// fallback, so both paths run the exact same store call with the exact same
// scope parameters (QORTEX-VNEXT). Read-only: nothing here may write.
import { getDatabase } from './db.js'
import * as store from './vaultStore.js'
import { annSyncPending } from './annIndex.js'
import { getEmbeddingCoverageCached } from './embeddingStatus.js'

/** The notes table's version, the same signal graphTotalsCache keys on. */
export function notesVersionKey(db = getDatabase()) {
  const v = db.prepare('SELECT MAX(ingest_seq) AS s, COUNT(*) AS c FROM notes').get()
  return `${v.s}:${v.c}`
}

/**
 * @param {'graph'|'sources'|'searchChunks'} op
 * @param {{org_id:string, user_id:string|null, sources?:string[], scopes?:string[], languages?:string[], layers?:string[], limit?:number, offset?:number}} args
 * @param {{withVersion?:boolean, ifVersion?:string|null}} [opts] graph only:
 *   withVersion returns the notes version alongside the value; ifVersion
 *   short-circuits to { unchanged: true } when the version still matches.
 */
export function runBrainRead(op, args, { withVersion = false, ifVersion = null } = {}) {
  if (op === 'graph') {
    const { org_id, user_id, sources, scopes, languages, layers, limit, offset } = args
    const versionKey = withVersion ? notesVersionKey() : null
    if (withVersion && ifVersion && ifVersion === versionKey) return { unchanged: true, versionKey }
    return { versionKey, value: store.getBrainGraph(org_id, user_id, { sources, scopes, languages, layers, limit, offset }) }
  }
  if (op === 'sources') return { value: store.getBrainSources(args.org_id, args.user_id) }
  // The /brain/context sparse leg (FTS). sparsePath is a non-index array property, so it travels beside the rows.
  if (op === 'searchChunks') {
    const rows = store.searchChunks(args.org_id, args.user_id, args.search)
    return { value: { rows: [...rows], sparsePath: rows.sparsePath || null } }
  }
  // The /brain/search snippet pass for the rows that survived the per-note quota (fillChunkSnippets never throws).
  if (op === 'fillSnippets') return { value: store.fillChunkSnippets(args.query, args.rows) }
  // QORTEX-VNEXT F2: notes metadata (and, for /brain/search, snippets) for the rows that survived the quota.
  if (op === 'fillPool') {
    const rows = store.fillNoteMeta(args.rows, { org_id: args.org_id, user_id: args.user_id })
    return { value: args.snippets ? store.fillChunkSnippets(args.query, rows) : rows }
  }
  // GET /brain/status (QORTEX-VNEXT, 2026-12-08: a 36 s status call blocked the loop 28 s): the scope counts, the
  // embedding coverage (cached 60 s per key, now per thread) and the ann sync-pending count (cached 30 s).
  if (op === 'brainStatus') {
    const status = store.getBrainStatus(args.org_id, { ownerUserId: args.user_id })
    if (args.embeddings === 'all') return { value: { status, coverage: getEmbeddingCoverageCached('all-orgs', () => store.getEmbeddingCoverageAllOrgs()) } }
    if (args.embeddings === 'org') return { value: { status, coverage: getEmbeddingCoverageCached(`org:${args.org_id}`, () => store.getEmbeddingCoverage(args.org_id)), annPending: annSyncPending(getDatabase()) } }
    return { value: { status } }
  }
  if (op === 'firstMentions') return { value: store.firstMentions(args.org_id, args.user_id, args.first) }
  if (op === 'clearCaches') { store.clearGraphTotalsCache(); return { value: true } }
  throw new Error(`unknown brain read op: ${op}`)
}
