// The heavy brain-level READS (GET /brain/graph, GET /brain/sources, the
// /brain/context sparse leg), as one
// executor shared by the read-pool workers and the main thread's inline
// fallback, so both paths run the exact same store call with the exact same
// scope parameters (QORTEX-VNEXT). Read-only: nothing here may write.
import { getDatabase } from './db.js'
import * as store from './vaultStore.js'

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
  if (op === 'firstMentions') return { value: store.firstMentions(args.org_id, args.user_id, args.first) }
  if (op === 'clearCaches') { store.clearGraphTotalsCache(); return { value: true } }
  throw new Error(`unknown brain read op: ${op}`)
}
