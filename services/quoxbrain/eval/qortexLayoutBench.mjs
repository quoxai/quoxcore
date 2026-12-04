// qortexLayoutBench.mjs, QORTEX-VNEXT P2: wall time and peak RSS of the
// semantic layout job (lib/noteLayout.js computeLayout), plus /brain/map
// store-level latency, at a given note count.
//
// Each size runs as two child processes on one THROWAWAY temp SQLite DB:
//   1. prepare: n synthetic knowledge notes (themes = noisy unit vectors,
//      dim 64, one chunk each) through the store APIs, then the similar-edge
//      job (full) so note_edge_knn holds the k=15 neighbour lists;
//   2. layout: a fresh process that only opens the DB and runs computeLayout
//      (fresh, full build), so its peak RSS (process.resourceUsage().maxRSS)
//      is the layout's, not the preparation's. Then times getBrainMap.
// The layout runs in-process here (the service runs the same function in a
// worker thread with a 1024 MB heap cap). Temp DB removed on every exit path.
//
// Usage (from services/quoxbrain):
//   node eval/qortexLayoutBench.mjs [--sizes 3000,10000] [--runs 20]
// Output: one `QORTEX_LAYOUT_JSON {...}` line per size.

import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir, cpus } from 'os'
import { spawnSync } from 'child_process'
import { performance } from 'perf_hooks'

const __filename = fileURLToPath(import.meta.url)
const ORG = 'qortex-layout-bench'
const DIM = 64

function arg(name, dflt) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt
}

function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

async function prepare(dbPath, n) {
  process.env.DB_PATH = dbPath
  const { initDatabase, getDatabase } = await import('../lib/db.js')
  initDatabase(dbPath)
  const store = await import('../lib/vaultStore.js')
  const { computeSimilarEdges } = await import('../lib/noteEdges.js')
  const r = rng(42)
  const gauss = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r())
  const themes = Array.from({ length: 24 }, () => Array.from({ length: DIM }, gauss))
  const v = store.createVault({ org_id: ORG, name: 'Bench notes', source_type: 'push', source_path: 'push:bench', scope: 'org' })
  const ins = getDatabase().prepare(`INSERT OR REPLACE INTO chunk_embeddings (chunk_id, org_id, model, dim, vector, updated_at) VALUES (?, ?, 'bench', ?, ?, '2026-01-01')`)
  const t0 = performance.now()
  for (let i = 0; i < n; i++) {
    const th = i % themes.length
    const vec = themes[th].map((x) => x + 0.9 * gauss())
    const id = store.upsertNote({ vault_id: v.id, org_id: ORG, rel_path: `t${th}/n${i}.md`, title: `theme${th} topic${i % 7} note ${i}`, frontmatter: '{}', body: `b${i}`, occurred_at: '2026-01-01T00:00:00.000Z', scope: 'org', owner_user_id: null })
    store.replaceNoteChunks(id, v.id, ORG, [{ ordinal: 0, headingPath: null, text: `b${i}`, charStart: 0, charEnd: 1, tokenCount: 1, contentHash: `h${i}` }], `t${th}/n${i}.md`, { scope: 'org', owner_user_id: null })
    const cid = getDatabase().prepare('SELECT id FROM note_chunks WHERE note_id = ?').get(id).id
    ins.run(cid, ORG, DIM, Buffer.from(new Float32Array(vec).buffer))
  }
  const ingestMs = performance.now() - t0
  const t1 = performance.now()
  const edges = await computeSimilarEdges(getDatabase(), { orgId: ORG, floor: 0.6, full: true })
  console.log(JSON.stringify({ ingestMs: Math.round(ingestMs), edgeMs: Math.round(performance.now() - t1), edgeStatus: edges.status, embedded: edges.embedded }))
}

async function layout(dbPath, runs) {
  const rssBefore = process.resourceUsage().maxRSS
  const { default: Database } = await import('better-sqlite3')
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  const { computeLayout } = await import('../lib/noteLayout.js')
  const rssOpen = process.resourceUsage().maxRSS
  const t0 = performance.now()
  const stats = await computeLayout(db, { orgId: ORG, fresh: true })
  const wallMs = performance.now() - t0
  const rssPeak = process.resourceUsage().maxRSS
  db.close()
  // /brain/map at store level, through the same module the route uses.
  process.env.DB_PATH = dbPath
  const { initDatabase } = await import('../lib/db.js')
  initDatabase(dbPath)
  const store = await import('../lib/vaultStore.js')
  const time = (fn) => {
    fn()
    const xs = []
    for (let i = 0; i < runs; i++) { const t = performance.now(); fn(); xs.push(performance.now() - t) }
    xs.sort((a, b) => a - b)
    return { p50: +xs[Math.floor(runs * 0.5)].toFixed(1), p95: +xs[Math.min(runs - 1, Math.ceil(runs * 0.95) - 1)].toFixed(1) }
  }
  const map = {}
  if (typeof store.getBrainMap === 'function') {
    map.clusters = time(() => store.getBrainMap(ORG, 'bench-user', { lod: 'clusters' }))
    map.notesCluster0 = time(() => store.getBrainMap(ORG, 'bench-user', { lod: 'notes', cluster: 0, limit: 500 }))
    map.notesAll = time(() => store.getBrainMap(ORG, 'bench-user', { lod: 'notes', limit: 2000 }))
  }
  if (typeof store.getBrainTimeline === 'function') {
    map.timelineMonth = time(() => store.getBrainTimeline(ORG, 'bench-user', { bucket: 'month' }))
  }
  console.log(JSON.stringify({
    status: stats.status, placed: stats.placed, clusters: stats.clusters, wallMs: Math.round(wallMs), layoutMs: stats.layoutMs, clusterMs: stats.clusterMs,
    rssMbBaseline: Math.round(rssOpen / 1024), rssMbPeak: Math.round(rssPeak / 1024), rssMbLayoutDelta: Math.round((rssPeak - Math.max(rssBefore, rssOpen)) / 1024), map
  }))
}

const mode = process.argv[2]
if (mode === 'prepare') await prepare(process.argv[3], Number(process.argv[4]))
else if (mode === 'layout') await layout(process.argv[3], Number(arg('--runs', '20')))
else {
  const sizes = String(arg('--sizes', '3000,10000')).split(',').map(Number)
  const runs = arg('--runs', '20')
  for (const n of sizes) {
    const dir = mkdtempSync(join(tmpdir(), 'qortex-layout-bench-'))
    try {
      const db = join(dir, 'bench.db')
      const p = spawnSync(process.execPath, [__filename, 'prepare', db, String(n)], { encoding: 'utf8', maxBuffer: 1 << 26 })
      if (p.status !== 0) throw new Error(`prepare ${n} failed: ${p.stderr.slice(-2000)}`)
      const prep = JSON.parse(p.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop())
      const l = spawnSync(process.execPath, [__filename, 'layout', db, '--runs', runs], { encoding: 'utf8', maxBuffer: 1 << 26 })
      if (l.status !== 0) throw new Error(`layout ${n} failed: ${l.stderr.slice(-2000)}`)
      const res = JSON.parse(l.stdout.trim().split('\n').filter((x) => x.startsWith('{')).pop())
      console.log('QORTEX_LAYOUT_JSON ' + JSON.stringify({ notes: n, cpus: cpus().length, node: process.version, prep, ...res }))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
