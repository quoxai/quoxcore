// qortexPerfBaseline.mjs, QORTEX-VNEXT P0: store-level performance baseline
// for the Brain graph and lexical search, against the deterministic fictional
// corpus from eval/fixtures/qortex-corpus/generate.mjs.
//
// For each size it generates the corpus into a temp dir, indexes it into a
// THROWAWAY temp SQLite DB with the same store APIs the retrieval eval uses
// (initDatabase, store.createVault, indexVault), then times:
//   - store.getBrainGraph(org, null, { limit: 800 })   (the default limit)
//   - store.searchChunks(org, null, { query, limit: 20 }) for 10 fixed queries
// over RUNS timed runs each (after one warm-up), reporting p50/p95, plus index
// time, DB size, and the graph's node/edge counts. Lexical only: no network,
// no embeddings. Temp DB and corpus are removed on every exit path.
//
// Each size runs in its own child process so module-level caches and SQLite
// page cache never carry between sizes.
//
// Usage (from services/quoxbrain):
//   node eval/qortexPerfBaseline.mjs [--sizes 10,1000,10000,100000] [--runs 20] [--seed 42]
// Output: a markdown report on stdout and one `QORTEX_PERF_JSON {...}` line.

import { mkdtempSync, rmSync, statSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir, cpus, totalmem, hostname } from 'os'
import { spawnSync } from 'child_process'
import { performance } from 'perf_hooks'

const __filename = fileURLToPath(import.meta.url)
const ORG = 'qortex-perf'

export const QUERIES = [
  'sourdough',                                  // single theme term
  'oven',                                       // single theme term
  'the',                                        // single common word
  'starter feeding schedule',                   // multi-word, one theme
  'wholesale cafe invoice terms',               // multi-word, one theme
  'allergen label sesame',                      // multi-word, one theme
  'the and of to bakery',                       // common-word-heavy
  'delivery van route monday',                  // multi-word, two themes
  'what did we decide about the flour supplier', // natural question, common-heavy
  'pos refund bug'                              // short multi-word with a miss term
]

function argValue(name) {
  const i = process.argv.indexOf(name)
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1]
  const eq = process.argv.find((a) => a.startsWith(name + '='))
  return eq ? eq.slice(name.length + 1) : null
}

function pct(sorted, p) {
  if (sorted.length === 0) return null
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

function timeIt(fn, runs) {
  fn() // warm-up, not counted
  const ms = []
  let last
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now()
    last = fn()
    ms.push(performance.now() - t0)
  }
  ms.sort((a, b) => a - b)
  return { p50: pct(ms, 50), p95: pct(ms, 95), min: ms[0], max: ms[ms.length - 1], last }
}

function fileSize(p) { return existsSync(p) ? statSync(p).size : 0 }

/** Child: one size end to end, prints `QORTEX_SIZE_JSON {...}`. */
async function runOneSize(size, runs, seed) {
  const { generateCorpus } = await import('./fixtures/qortex-corpus/generate.mjs')
  const { initDatabase, closeDatabase, getDatabase } = await import('../lib/db.js')
  const store = await import('../lib/vaultStore.js')
  const { indexVault } = await import('../lib/ingest.js')

  const vaultRoot = mkdtempSync(join(tmpdir(), 'qortex-perf-vaultroot-'))
  const dbDir = mkdtempSync(join(tmpdir(), 'qortex-perf-db-'))
  const orgDir = join(vaultRoot, ORG)
  const dbPath = join(dbDir, 'perf.db')
  process.env.QUOXBRAIN_VAULT_ROOT = vaultRoot
  const result = { size, seed, runs }
  try {
    let t0 = performance.now()
    const gen = generateCorpus({ size, outDir: orgDir, seed })
    result.generateMs = performance.now() - t0
    result.files = gen.files
    result.wikilinksWritten = gen.links

    initDatabase(dbPath)
    const vault = store.createVault({ org_id: ORG, name: 'Larkspur (perf)', source_type: 'local', source_path: orgDir })
    t0 = performance.now()
    const indexed = await indexVault(vault)
    result.indexMs = performance.now() - t0
    result.notes = indexed.note_count
    result.resolvedLinks = indexed.edge_count

    const db = getDatabase()
    result.chunks = db.prepare('SELECT COUNT(*) AS c FROM note_chunks').get().c
    // Which generated folders actually made it in (the filesystem walk stops at
    // QUOXBRAIN_INGEST_MAX_FILES, default 20000, in readdir order).
    result.notesByFolder = Object.fromEntries(db.prepare(
      "SELECT substr(rel_path, 1, instr(rel_path, '/') - 1) AS k, COUNT(*) AS c FROM notes GROUP BY k ORDER BY k").all().map((r) => [r.k, r.c]))
    db.pragma('wal_checkpoint(TRUNCATE)')
    result.dbBytes = fileSize(dbPath) + fileSize(dbPath + '-wal') + fileSize(dbPath + '-shm')

    const g = timeIt(() => store.getBrainGraph(ORG, null, { limit: 800 }), runs)
    result.graph = {
      p50: g.p50, p95: g.p95, min: g.min, max: g.max,
      nodes: g.last.nodes.length, edges: g.last.edges.length, edgesTotal: g.last.edgesTotal, total: g.last.total,
      // edges whose BOTH endpoints are among the returned nodes (what a client can draw without dangling ends)
      edgesWithinPage: (() => { const ids = new Set(g.last.nodes.map((n) => n.id)); return g.last.edges.filter((e) => ids.has(e.source) && ids.has(e.target)).length })(),
      payloadBytes: Buffer.byteLength(JSON.stringify(g.last))
    }

    result.search = QUERIES.map((query) => {
      const s = timeIt(() => store.searchChunks(ORG, null, { query, limit: 20 }), runs)
      return { query, p50: s.p50, p95: s.p95, max: s.max, hits: s.last.length }
    })
  } finally {
    closeDatabase()
    rmSync(vaultRoot, { recursive: true, force: true })
    rmSync(dbDir, { recursive: true, force: true })
    result.tempCleaned = !existsSync(vaultRoot) && !existsSync(dbDir)
  }
  console.log('QORTEX_SIZE_JSON ' + JSON.stringify(result))
}

const f1 = (v) => (v == null ? 'n/a' : v.toFixed(1))
const f2 = (v) => (v == null ? 'n/a' : v.toFixed(2))

function renderMarkdown(rows, meta) {
  const ok = rows.filter((r) => !r.error)
  const out = []
  out.push(`# QORTEX perf baseline (store level, lexical only)`)
  out.push('')
  out.push(`Host: ${meta.host}, ${meta.cpus} vCPU, ${meta.memGb} GB RAM, node ${meta.node}. Seed ${meta.seed}, ${meta.runs} timed runs per measurement after one warm-up. Times in ms. QUOXBRAIN_INGEST_MAX_FILES=${meta.ingestMaxFiles}.`)
  out.push('')
  out.push('## Index and graph')
  out.push('')
  out.push('| size | files | notes | chunks | wikilinks written | resolved links | gen s | index s | DB MB | graph nodes | graph edges returned | edgesTotal | edges within page | graph payload KB | getBrainGraph p50 | p95 |')
  out.push('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const r of ok) {
    out.push(`| ${r.size} | ${r.files} | ${r.notes}${r.notes < r.files ? ' (TRUNCATED)' : ''} | ${r.chunks} | ${r.wikilinksWritten} | ${r.resolvedLinks} | ${f1(r.generateMs / 1000)} | ${f1(r.indexMs / 1000)} | ${f1(r.dbBytes / 1048576)} | ${r.graph.nodes} | ${r.graph.edges} | ${r.graph.edgesTotal} | ${r.graph.edgesWithinPage} | ${f1(r.graph.payloadBytes / 1024)} | ${f2(r.graph.p50)} | ${f2(r.graph.p95)} |`)
  }
  for (const r of rows.filter((x) => x.error)) out.push(`| ${r.size} | FAILED: ${r.error} |`)
  out.push('')
  out.push('## searchChunks (limit 20), p50 / p95 ms (hits)')
  out.push('')
  out.push('| query | ' + ok.map((r) => `size ${r.size}`).join(' | ') + ' |')
  out.push('|---|' + ok.map(() => '---:').join('|') + '|')
  for (let i = 0; i < QUERIES.length; i++) {
    out.push(`| \`${QUERIES[i]}\` | ` + ok.map((r) => `${f2(r.search[i].p50)} / ${f2(r.search[i].p95)} (${r.search[i].hits})`).join(' | ') + ' |')
  }
  return out.join('\n')
}

async function main() {
  const runs = Number(argValue('--runs') || 20)
  const seed = Number(argValue('--seed') || 42)
  const childSize = argValue('--child-size')
  if (childSize) return runOneSize(Number(childSize), runs, seed)

  const sizes = (argValue('--sizes') || '10,1000,10000,100000').split(',').map(Number)
  const timeoutMs = Number(argValue('--timeout-min') || 90) * 60000
  const rows = []
  for (const size of sizes) {
    const t0 = performance.now()
    const r = spawnSync(process.execPath, [__filename, '--child-size', String(size), '--runs', String(runs), '--seed', String(seed)],
      { cwd: join(dirname(__filename), '..'), encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('QORTEX_SIZE_JSON '))
    if (line) {
      rows.push(JSON.parse(line.slice('QORTEX_SIZE_JSON '.length)))
      console.error(`[qortex-perf] size ${size} done in ${((performance.now() - t0) / 1000).toFixed(1)}s`)
    } else {
      const why = r.error ? r.error.message : `exit ${r.status} signal ${r.signal}`
      rows.push({ size, error: why, stderrTail: (r.stderr || '').slice(-2000) })
      console.error(`[qortex-perf] size ${size} FAILED (${why})\n${(r.stderr || '').slice(-2000)}`)
    }
  }
  const meta = { host: hostname(), cpus: cpus().length, memGb: Math.round(totalmem() / 1073741824), node: process.version, seed, runs, ingestMaxFiles: process.env.QUOXBRAIN_INGEST_MAX_FILES || 'unset (default 20000)' }
  console.log(renderMarkdown(rows, meta))
  console.log('')
  console.log('QORTEX_PERF_JSON ' + JSON.stringify({ meta, queries: QUERIES, rows }))
  if (rows.some((r) => r.error)) process.exitCode = 1
}

main().catch((err) => { console.error('[qortex-perf] crashed:', err); process.exitCode = 1 })
