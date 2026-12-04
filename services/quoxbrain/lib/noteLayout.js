// noteLayout.js: QORTEX-VNEXT P2 step 3, the semantic layout of an org's
// knowledge notes (migration 037).
//
// Pure computation over a better-sqlite3 handle (the production path runs it
// in lib/noteLayoutWorker.js, never on the main thread). No provider, no
// qdrant, no new dependency.
//
// Input is the kNN graph the similar-edge job already stored
// (note_edge_knn.neighbors, k = 15 per note, best first); kNN is never
// recomputed here. The layout key is `org:<orgId>`: the org's own notes with
// scope 'org' plus every scope 'shared' note, knowledge layer, selected in
// SQL. Personal notes are never selected, so they cannot move an org
// coordinate or reach a cluster label (design 7.1).
//
// Full build:
//   1. fuzzy kNN graph exactly as UMAP builds it (per-note rho/sigma, then
//      the fuzzy union of the two directions);
//   2. a seeded UMAP-style optimiser in 3D: spectral start (block power
//      iteration on the normalised graph), then attraction along edges and
//      sampled repulsion, a fixed number of epochs (umap-js was measured and
//      rejected: 41 s and 796 MB RSS at 10k notes with a precomputed kNN,
//      because it still builds its own search graph and sparse matrices);
//   3. clusters from the same graph (Louvain modularity, deterministic
//      order; tiny clusters folded into their best-connected neighbour);
//   4. labels: top c-TF-IDF terms of the member titles (no model, no spend);
//   5. Procrustes alignment (rotation/reflection, uniform scale, shift) to
//      the previous version on the notes both share, so the brain does not
//      spin between visits.
// The new version is written under layout_version = previous + 1 in
// transactions of at most 500 rows, and only when every row is down does
// note_layout_state.current_version flip to it; versions older than the last
// two are then pruned. A failed build leaves the last complete version in
// force; its partial rows are cleared by the next build.
//
// Incremental: a note that arrived (or changed) since the build is placed at
// the similarity-weighted mean of its placed neighbours (placed_by 'knn')
// and takes their weighted-majority cluster; no existing note moves. When
// more than LAYOUT_KNN_REBUILD_SHARE of the layout would be knn-placed, the
// run is a full rebuild instead.

import { orgScopeKey } from './noteEdges.js'

export const LAYOUT_SEED = 42
export const LAYOUT_KNN_REBUILD_SHARE = 0.25
export const LAYOUT_KEEP_VERSIONS = 2
export const LAYOUT_WRITE_BATCH = 500
export const LAYOUT_METHOD = 'knn-umap-sgd-3d+louvain'
export const LAYOUT_SCALE = 10
// A rebuild the job decides on (too many knn-placed notes) refines the
// previous layout: warm start from it, a lower learning rate, a third of the
// epochs, so the brain keeps its shape. `quox brain layout rebuild` asks for
// a fresh layout (spectral start), which is deterministic for a given kNN
// graph.
export const WARM_LEARNING_RATE = 0.2
export const WARM_EPOCH_SHARE = 1 / 3
const UMAP_A = 1.577
const UMAP_B = 0.8951
const NEGATIVE_SAMPLE_RATE = 5

// The org layout key's notes, as in noteEdges.js (keep the two in step).
const CANDIDATES = `notes n JOIN vaults v ON v.id = n.vault_id
  WHERE ((n.scope = 'org' AND n.org_id = ?) OR n.scope = 'shared') AND COALESCE(v.layer, 'knowledge') = 'knowledge'`

const maxOf = (arr) => { let m = -Infinity; for (const x of arr) if (x > m) m = x; return m }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const yieldTurn = () => new Promise((r) => setImmediate(r))

/** mulberry32, the same PRNG the fixture generator uses. */
function makeRng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function defaultEpochs(n) {
  return n <= 2000 ? 300 : 200
}

// ---------------------------------------------------------------------------
// graph
// ---------------------------------------------------------------------------

/**
 * Fuzzy symmetric graph from a kNN table (UMAP's construction). nbrIdx /
 * nbrSim are n*k, -1 marks an empty slot; distance = 1 - cosine.
 * Returns { head, tail, weight } (one entry per unordered pair) and CSR
 * adjacency { rowPtr, col, w } with both directions.
 */
export function fuzzyGraph({ n, k, nbrIdx, nbrSim }) {
  const directed = new Map() // i*n+j -> weight (i != j)
  const target = Math.log2(Math.max(2, k))
  for (let i = 0; i < n; i++) {
    const ds = []
    const js = []
    for (let q = 0; q < k; q++) {
      const j = nbrIdx[i * k + q]
      if (j < 0 || j === i) continue
      js.push(j)
      ds.push(Math.max(0, 1 - nbrSim[i * k + q]))
    }
    if (js.length === 0) continue
    let rho = Infinity
    for (const d of ds) if (d > 0 && d < rho) rho = d
    if (!Number.isFinite(rho)) rho = 0
    const meanD = ds.reduce((s, d) => s + d, 0) / ds.length
    let lo = 0
    let hi = Infinity
    let sigma = 1
    const goal = Math.min(target, js.length)
    for (let it = 0; it < 64; it++) {
      let psum = 0
      for (const d of ds) psum += Math.exp(-Math.max(0, d - rho) / sigma)
      if (Math.abs(psum - goal) < 1e-5) break
      if (psum > goal) { hi = sigma; sigma = (lo + hi) / 2 } else { lo = sigma; sigma = hi === Infinity ? sigma * 2 : (lo + hi) / 2 }
    }
    sigma = Math.max(sigma, 1e-3 * (meanD || 1))
    for (let q = 0; q < js.length; q++) {
      const w = Math.exp(-Math.max(0, ds[q] - rho) / sigma)
      const key = i * n + js[q]
      const prev = directed.get(key)
      if (prev === undefined || w > prev) directed.set(key, w)
    }
  }
  const pairs = new Map() // i*n+j (i<j) -> weight
  for (const [key, w] of directed) {
    const i = Math.floor(key / n)
    const j = key - i * n
    const a = Math.min(i, j)
    const b = Math.max(i, j)
    const pk = a * n + b
    if (pairs.has(pk)) continue
    const back = directed.get(j * n + i) || 0
    const fw = i < j ? w : back
    const bw = i < j ? back : w
    pairs.set(pk, fw + bw - fw * bw)
  }
  const keys = [...pairs.keys()].sort((x, y) => x - y)
  const m = keys.length
  const head = new Int32Array(m)
  const tail = new Int32Array(m)
  const weight = new Float64Array(m)
  const deg = new Int32Array(n)
  keys.forEach((pk, e) => {
    const a = Math.floor(pk / n)
    head[e] = a
    tail[e] = pk - a * n
    weight[e] = pairs.get(pk)
    deg[head[e]]++
    deg[tail[e]]++
  })
  const rowPtr = new Int32Array(n + 1)
  for (let i = 0; i < n; i++) rowPtr[i + 1] = rowPtr[i] + deg[i]
  const fill = rowPtr.slice(0, n)
  const col = new Int32Array(2 * m)
  const w = new Float64Array(2 * m)
  for (let e = 0; e < m; e++) {
    col[fill[head[e]]] = tail[e]; w[fill[head[e]]++] = weight[e]
    col[fill[tail[e]]] = head[e]; w[fill[tail[e]]++] = weight[e]
  }
  return { head, tail, weight, rowPtr, col, w }
}

/** Spectral start: three non-trivial leading eigenvectors of the normalised
 * graph D^-1/2 W D^-1/2, by block power iteration on (I + M)/2. */
function spectralInit(n, g, rng, iterations = 120) {
  const deg = new Float64Array(n)
  for (let i = 0; i < n; i++) for (let p = g.rowPtr[i]; p < g.rowPtr[i + 1]; p++) deg[i] += g.w[p]
  const dinv = deg.map((d) => (d > 0 ? 1 / Math.sqrt(d) : 0))
  const u0 = deg.map((d) => Math.sqrt(d))
  const n0 = Math.sqrt(u0.reduce((s, x) => s + x * x, 0)) || 1
  for (let i = 0; i < n; i++) u0[i] /= n0
  const X = [0, 1, 2].map(() => Float64Array.from({ length: n }, () => rng() - 0.5))
  // With n <= 3 there are fewer than three directions orthogonal to u0, so a
  // vector can stay degenerate however often it is redrawn: after a few
  // redraws it becomes zero (that axis is then only the jitter below).
  const orth = () => {
    let redraws = 0
    for (let a = 0; a < 3; a++) {
      const v = X[a]
      let d = 0
      for (let i = 0; i < n; i++) d += v[i] * u0[i]
      for (let i = 0; i < n; i++) v[i] -= d * u0[i]
      for (let b = 0; b < a; b++) {
        let e = 0
        for (let i = 0; i < n; i++) e += v[i] * X[b][i]
        for (let i = 0; i < n; i++) v[i] -= e * X[b][i]
      }
      let norm = 0
      for (let i = 0; i < n; i++) norm += v[i] * v[i]
      norm = Math.sqrt(norm)
      if (norm < 1e-12) {
        if (redraws++ < 8) { for (let i = 0; i < n; i++) v[i] = rng() - 0.5; a--; continue }
        v.fill(0); redraws = 0; continue
      }
      redraws = 0
      for (let i = 0; i < n; i++) v[i] /= norm
    }
  }
  orth()
  const y = new Float64Array(n)
  for (let it = 0; it < iterations; it++) {
    for (let a = 0; a < 3; a++) {
      const v = X[a]
      for (let i = 0; i < n; i++) {
        let s = 0
        for (let p = g.rowPtr[i]; p < g.rowPtr[i + 1]; p++) s += g.w[p] * dinv[g.col[p]] * v[g.col[p]]
        y[i] = 0.5 * (v[i] + dinv[i] * s)
      }
      v.set(y)
    }
    orth()
  }
  const pos = new Float64Array(n * 3)
  for (let a = 0; a < 3; a++) {
    let max = 0
    for (let i = 0; i < n; i++) max = Math.max(max, Math.abs(X[a][i]))
    const s = max > 0 ? LAYOUT_SCALE / max : 1
    for (let i = 0; i < n; i++) pos[i * 3 + a] = X[a][i] * s + (rng() - 0.5) * 1e-4
  }
  return pos
}

/** Warm start from a previous layout: rows with a finite position keep it;
 * the rest start at the mean of their positioned neighbours (or near the
 * origin when none is positioned). */
function warmInit(n, k, nbrIdx, init, rng) {
  const pos = Float64Array.from(init)
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(pos[i * 3])) continue
    const p = [0, 0, 0]
    let c = 0
    for (let q = 0; q < k; q++) {
      const j = nbrIdx[i * k + q]
      if (j < 0 || !Number.isFinite(init[j * 3])) continue
      for (let d = 0; d < 3; d++) p[d] += init[j * 3 + d]
      c++
    }
    for (let d = 0; d < 3; d++) pos[i * 3 + d] = c ? p[d] / c + (rng() - 0.5) * 1e-3 : (rng() - 0.5)
  }
  return pos
}

const clip = (v) => (v > 4 ? 4 : v < -4 ? -4 : v)

/**
 * Seeded UMAP-style layout of a kNN graph in 3D. Deterministic: same input,
 * same seed, same coordinates. Returns Float64Array(n*3).
 */
export function layoutGraph({ n, k, nbrIdx, nbrSim, seed = LAYOUT_SEED, nEpochs = defaultEpochs(n), graph = null, init = null, learningRate = 1 }) {
  if (n === 0) return new Float64Array(0)
  const rng = makeRng(seed)
  if (n === 1) return new Float64Array(3)
  const g = graph || fuzzyGraph({ n, k, nbrIdx, nbrSim })
  const pos = init ? warmInit(n, k, nbrIdx, init, rng) : spectralInit(n, g, rng)
  const m = g.head.length
  if (m === 0) return pos
  let wmax = 0
  for (let e = 0; e < m; e++) wmax = Math.max(wmax, g.weight[e])
  const eps = new Float64Array(m).fill(-1)
  for (let e = 0; e < m; e++) {
    const samples = (g.weight[e] / wmax) * nEpochs
    if (samples >= 1) eps[e] = nEpochs / samples
  }
  const nextSample = Float64Array.from(eps)
  const epsNeg = eps.map((x) => x / NEGATIVE_SAMPLE_RATE)
  const nextNeg = Float64Array.from(epsNeg)
  const a = UMAP_A
  const b = UMAP_B
  for (let epoch = 0; epoch < nEpochs; epoch++) {
    const alpha = learningRate * (1 - epoch / nEpochs)
    for (let e = 0; e < m; e++) {
      if (eps[e] < 0 || nextSample[e] > epoch) continue
      const i = g.head[e]
      const j = g.tail[e]
      const oi = i * 3
      const oj = j * 3
      let d2 = 0
      for (let d = 0; d < 3; d++) { const t = pos[oi + d] - pos[oj + d]; d2 += t * t }
      if (d2 > 0) {
        const pw = Math.pow(d2, b - 1)
        const gc = (-2 * a * b * pw) / (a * pw * d2 + 1)
        for (let d = 0; d < 3; d++) {
          const gd = clip(gc * (pos[oi + d] - pos[oj + d])) * alpha
          pos[oi + d] += gd
          pos[oj + d] -= gd
        }
      }
      nextSample[e] += eps[e]
      const nNeg = Math.max(0, Math.floor((epoch - nextNeg[e]) / epsNeg[e]))
      for (let p = 0; p < nNeg; p++) {
        const kk = Math.floor(rng() * n)
        if (kk === i) continue
        const ok = kk * 3
        let q2 = 0
        for (let d = 0; d < 3; d++) { const t = pos[oi + d] - pos[ok + d]; q2 += t * t }
        const gc = q2 > 0 ? (2 * b) / ((0.001 + q2) * (a * Math.pow(q2, b) + 1)) : 0
        if (gc <= 0) continue
        for (let d = 0; d < 3; d++) pos[oi + d] += clip(gc * (pos[oi + d] - pos[ok + d])) * alpha
      }
      nextNeg[e] += nNeg * epsNeg[e]
    }
  }
  return pos
}

// ---------------------------------------------------------------------------
// clusters
// ---------------------------------------------------------------------------

/** One Louvain local-moving pass set on a weighted CSR graph. Returns
 * community per node (0..c-1, renumbered in first-seen order) and whether
 * anything moved. Self loops (aggregated levels) are in `self`. */
function louvainLevel(n, rowPtr, col, w, self, resolution) {
  const k = new Float64Array(n)
  let m2 = 0
  for (let i = 0; i < n; i++) {
    let s = self[i]
    for (let p = rowPtr[i]; p < rowPtr[i + 1]; p++) s += w[p]
    k[i] = s
    m2 += s
  }
  const comm = Int32Array.from({ length: n }, (_, i) => i)
  if (m2 === 0) return { comm, moved: false }
  const tot = Float64Array.from(k)
  const links = new Float64Array(n)
  const touched = []
  let movedAny = false
  for (let pass = 0; pass < 50; pass++) {
    let moved = 0
    for (let i = 0; i < n; i++) {
      const ci = comm[i]
      for (let p = rowPtr[i]; p < rowPtr[i + 1]; p++) {
        const c = comm[col[p]]
        if (col[p] === i) continue
        if (links[c] === 0) touched.push(c)
        links[c] += w[p]
      }
      tot[ci] -= k[i]
      let best = ci
      let bestGain = (links[ci] || 0) - (resolution * tot[ci] * k[i]) / m2
      for (const c of touched) {
        const gain = links[c] - (resolution * tot[c] * k[i]) / m2
        if (gain > bestGain + 1e-12 || (Math.abs(gain - bestGain) <= 1e-12 && c < best)) { best = c; bestGain = gain }
      }
      tot[best] += k[i]
      if (best !== ci) { comm[i] = best; moved++ }
      for (const c of touched) links[c] = 0
      links[ci] = 0
      touched.length = 0
    }
    if (moved === 0) break
    movedAny = true
  }
  const remap = new Map()
  for (let i = 0; i < n; i++) {
    if (!remap.has(comm[i])) remap.set(comm[i], remap.size)
    comm[i] = remap.get(comm[i])
  }
  return { comm, moved: movedAny }
}

/** Louvain levels at one resolution until no level improves. */
function louvain(n, g, resolution) {
  let label = Int32Array.from({ length: n }, (_, i) => i)
  let rowPtr = g.rowPtr
  let col = g.col
  let w = g.w
  let self = new Float64Array(n)
  let size = n
  for (let level = 0; level < 20; level++) {
    const { comm, moved } = louvainLevel(size, rowPtr, col, w, self, resolution)
    if (!moved) break
    label = label.map((c) => comm[c])
    const c = maxOf(comm) + 1
    const agg = new Map()
    const nextSelf = new Float64Array(c)
    for (let i = 0; i < size; i++) {
      nextSelf[comm[i]] += self[i]
      for (let p = rowPtr[i]; p < rowPtr[i + 1]; p++) {
        const a = comm[i]
        const b = comm[col[p]]
        if (a === b) { nextSelf[a] += w[p]; continue }
        const key = a * c + b
        agg.set(key, (agg.get(key) || 0) + w[p])
      }
    }
    const deg = new Int32Array(c)
    for (const key of agg.keys()) deg[Math.floor(key / c)]++
    const nrp = new Int32Array(c + 1)
    for (let i = 0; i < c; i++) nrp[i + 1] = nrp[i] + deg[i]
    const fill = nrp.slice(0, c)
    const ncol = new Int32Array(agg.size)
    const nw = new Float64Array(agg.size)
    for (const key of [...agg.keys()].sort((x, y) => x - y)) {
      const a = Math.floor(key / c)
      ncol[fill[a]] = key - a * c
      nw[fill[a]++] = agg.get(key)
    }
    rowPtr = nrp; col = ncol; w = nw; self = nextSelf; size = c
    if (c === 1) break
  }
  return label
}

const countOf = (label) => new Set(label).size

/** The cluster count a layout of n notes aims for ("k by size", design
 * section 3): about sqrt(n / 4), at least 8, at most 64 (a small org keeps its natural clusters). */
export function targetClusterCount(n) {
  return Math.max(8, Math.min(64, Math.round(Math.sqrt(n / 4))))
}

/**
 * Deterministic graph clustering of the fuzzy kNN graph: Louvain
 * (modularity). With `targetClusters`, resolution 1 is tried first and, when
 * it yields more clusters than the target, the resolution is bisected
 * (at most 8 more runs) for the count closest to the target; a graph that
 * naturally has fewer clusters keeps them. Clusters smaller than `minSize`
 * are then folded into the cluster they connect to most. Returns
 * Int32Array(n) cluster ids numbered by size (0 = largest).
 */
export function clusterGraph({ n, k, nbrIdx, nbrSim, graph = null, resolution = 1, minSize = null, targetClusters = null }) {
  if (n === 0) return new Int32Array(0)
  const g = graph || fuzzyGraph({ n, k, nbrIdx, nbrSim })
  let label = louvain(n, g, resolution)
  if (targetClusters && countOf(label) > targetClusters) {
    let lo = 0.01
    let hi = resolution
    let best = label
    let bestGap = countOf(label) - targetClusters
    for (let it = 0; it < 8 && bestGap !== 0; it++) {
      const mid = (lo + hi) / 2
      const l = louvain(n, g, mid)
      const c = countOf(l)
      const gap = Math.abs(c - targetClusters)
      if (gap < bestGap || (gap === bestGap && c > countOf(best))) { best = l; bestGap = gap }
      if (c > targetClusters) hi = mid; else lo = mid
    }
    label = best
  }
  // Fold tiny clusters into their best-connected neighbour cluster.
  const floorSize = minSize ?? Math.max(3, Math.floor(n * 0.002))
  for (let round = 0; round < 5; round++) {
    const counts = new Map()
    for (const c of label) counts.set(c, (counts.get(c) || 0) + 1)
    const small = [...counts].filter(([, s]) => s < floorSize).map(([c]) => c).sort((x, y) => counts.get(x) - counts.get(y) || x - y)
    if (small.length === 0 || counts.size <= 1) break
    let changed = false
    for (const sc of small) {
      const conn = new Map()
      for (let i = 0; i < n; i++) {
        if (label[i] !== sc) continue
        for (let p = g.rowPtr[i]; p < g.rowPtr[i + 1]; p++) {
          const c = label[g.col[p]]
          if (c !== sc) conn.set(c, (conn.get(c) || 0) + g.w[p])
        }
      }
      if (conn.size === 0) continue
      const target = [...conn].sort((x, y) => y[1] - x[1] || x[0] - y[0])[0][0]
      for (let i = 0; i < n; i++) if (label[i] === sc) label[i] = target
      changed = true
    }
    if (!changed) break
  }
  // Number clusters by size (largest first), ties by first member.
  const first = new Map()
  const counts = new Map()
  for (let i = 0; i < n; i++) {
    if (!first.has(label[i])) first.set(label[i], i)
    counts.set(label[i], (counts.get(label[i]) || 0) + 1)
  }
  const order = [...counts.keys()].sort((x, y) => counts.get(y) - counts.get(x) || first.get(x) - first.get(y))
  const renum = new Map(order.map((c, i) => [c, i]))
  return Int32Array.from(label, (c) => renum.get(c))
}

/** Adjusted Rand index of two labelings (any label values). */
export function adjustedRandIndex(a, b) {
  const n = a.length
  if (n !== b.length) throw new Error('adjustedRandIndex: length mismatch')
  if (n < 2) return 1
  const c2 = (x) => (x * (x - 1)) / 2
  const table = new Map()
  const ra = new Map()
  const rb = new Map()
  for (let i = 0; i < n; i++) {
    const key = `${a[i]}\u0000${b[i]}`
    table.set(key, (table.get(key) || 0) + 1)
    ra.set(a[i], (ra.get(a[i]) || 0) + 1)
    rb.set(b[i], (rb.get(b[i]) || 0) + 1)
  }
  let index = 0
  for (const v of table.values()) index += c2(v)
  let sa = 0
  for (const v of ra.values()) sa += c2(v)
  let sb = 0
  for (const v of rb.values()) sb += c2(v)
  const expected = (sa * sb) / c2(n)
  const max = (sa + sb) / 2
  if (max === expected) return 1
  return (index - expected) / (max - expected)
}

// ---------------------------------------------------------------------------
// labels
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(('the and for with from that this into onto about over under after before when what which who whom ' +
  'are was were been being has have had not but you your our their its his her they them then than there here ' +
  'can could would should will shall may might must also just only very more most some any all each every per via ' +
  'new old one two three md txt').split(' '))

// P6 follow-up: an id (ULID, hash, run id) is unique to its cluster, so c-TF-IDF ranked it top. A token carrying a
// digit is an id when it is long (7+) or digit-heavy (3+ digits); short real terms (ipv4, k8s, mp3) stay.
const isIdLike = (t) => /\d/.test(t) && (t.length >= 7 || (t.match(/\d/g) || []).length >= 3)

export function titleTerms(title) {
  return String(title || '').toLowerCase().split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t) && !/^\d+$/.test(t) && !isIdLike(t))
}

/**
 * c-TF-IDF over clusters: each cluster's member titles are one class
 * document; weight(t, c) = tf(t, c) / |c| * log(1 + A / f(t)), A = mean
 * terms per class, f(t) = frequency of t across all classes. Returns
 * [{ label, terms }] in cluster order.
 */
export function clusterLabels(titlesByCluster, top = 3) {
  const tfs = titlesByCluster.map((titles) => {
    const tf = new Map()
    let total = 0
    for (const t of titles) for (const term of titleTerms(t)) { tf.set(term, (tf.get(term) || 0) + 1); total++ }
    return { tf, total }
  })
  const f = new Map()
  for (const { tf } of tfs) for (const [t, c] of tf) f.set(t, (f.get(t) || 0) + c)
  const A = tfs.reduce((s, x) => s + x.total, 0) / Math.max(1, tfs.length)
  return tfs.map(({ tf, total }, i) => {
    const scored = [...tf].map(([t, c]) => [t, (c / Math.max(1, total)) * Math.log(1 + A / f.get(t))])
      .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
    const terms = scored.slice(0, top).map(([t]) => t)
    return { label: terms.length ? terms.join(', ') : `cluster ${i + 1}`, terms }
  })
}

// ---------------------------------------------------------------------------
// Procrustes
// ---------------------------------------------------------------------------

/** SVD of a 3x3 matrix by one-sided Jacobi. Returns { U, S, V } with
 * H = U diag(S) V^T (row-major 3x3 arrays). */
function svd3(H) {
  const B = [[H[0], H[1], H[2]], [H[3], H[4], H[5]], [H[6], H[7], H[8]]]
  const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0
    for (let p = 0; p < 2; p++) {
      for (let q = p + 1; q < 3; q++) {
        let alpha = 0; let beta = 0; let gamma = 0
        for (let i = 0; i < 3; i++) { alpha += B[i][p] * B[i][p]; beta += B[i][q] * B[i][q]; gamma += B[i][p] * B[i][q] }
        if (Math.abs(gamma) <= 1e-15 * Math.sqrt(alpha * beta) || gamma === 0) continue
        off = Math.max(off, Math.abs(gamma) / Math.sqrt(alpha * beta))
        const zeta = (beta - alpha) / (2 * gamma)
        const t = (zeta >= 0 ? 1 : -1) / (Math.abs(zeta) + Math.sqrt(1 + zeta * zeta))
        const c = 1 / Math.sqrt(1 + t * t)
        const s = c * t
        for (let i = 0; i < 3; i++) {
          const bp = B[i][p]; const bq = B[i][q]
          B[i][p] = c * bp - s * bq; B[i][q] = s * bp + c * bq
          const vp = V[i][p]; const vq = V[i][q]
          V[i][p] = c * vp - s * vq; V[i][q] = s * vp + c * vq
        }
      }
    }
    if (off < 1e-14) break
  }
  const S = [0, 1, 2].map((j) => Math.hypot(B[0][j], B[1][j], B[2][j]))
  const U = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
  const scale = Math.max(...S) || 1
  const good = []
  for (let j = 0; j < 3; j++) {
    if (S[j] > 1e-12 * scale) { for (let i = 0; i < 3; i++) U[i][j] = B[i][j] / S[j]; good.push(j) }
  }
  // Complete U to an orthonormal basis for (near) zero singular values.
  for (let j = 0; j < 3; j++) {
    if (good.includes(j)) continue
    for (const e of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
      const v = [...e]
      for (const g of good) { const d = v[0] * U[0][g] + v[1] * U[1][g] + v[2] * U[2][g]; for (let i = 0; i < 3; i++) v[i] -= d * U[i][g] }
      const nv = Math.hypot(...v)
      if (nv > 1e-6) { for (let i = 0; i < 3; i++) U[i][j] = v[i] / nv; good.push(j); break }
    }
  }
  return { U, S, V }
}

/**
 * Aligns `pos` (Float64Array n*3) to a previous layout: `idx` lists the
 * rows of `pos` that also exist in the previous version and `prev` holds
 * their previous coordinates in the same order (Float64Array idx.length*3).
 * Fits y = s * (x - ca) R + cb (orthogonal R, uniform scale s) by least
 * squares and applies it to every row. Returns a new Float64Array.
 */
export function procrustesAlign(pos, idx, prev) {
  const m = idx.length
  const out = Float64Array.from(pos)
  if (m < 3) return out
  const ca = [0, 0, 0]; const cb = [0, 0, 0]
  for (let r = 0; r < m; r++) for (let d = 0; d < 3; d++) { ca[d] += pos[idx[r] * 3 + d] / m; cb[d] += prev[r * 3 + d] / m }
  const H = new Array(9).fill(0)
  let normA = 0
  for (let r = 0; r < m; r++) {
    const x = [0, 1, 2].map((d) => pos[idx[r] * 3 + d] - ca[d])
    const y = [0, 1, 2].map((d) => prev[r * 3 + d] - cb[d])
    for (let i = 0; i < 3; i++) { normA += x[i] * x[i]; for (let j = 0; j < 3; j++) H[i * 3 + j] += x[i] * y[j] }
  }
  if (!(normA > 0)) return out
  const { U, S, V } = svd3(H)
  const R = [0, 1, 2].map((i) => [0, 1, 2].map((j) => U[i][0] * V[j][0] + U[i][1] * V[j][1] + U[i][2] * V[j][2]))
  const s = (S[0] + S[1] + S[2]) / normA
  for (let r = 0; r < pos.length / 3; r++) {
    const x = [0, 1, 2].map((d) => pos[r * 3 + d] - ca[d])
    for (let j = 0; j < 3; j++) out[r * 3 + j] = s * (x[0] * R[0][j] + x[1] * R[1][j] + x[2] * R[2][j]) + cb[j]
  }
  return out
}

// ---------------------------------------------------------------------------
// the job body
// ---------------------------------------------------------------------------

function isBusy(err) {
  return Boolean(err) && (String(err.code || '').startsWith('SQLITE_BUSY') || /database is locked/i.test(String(err.message || '')))
}

async function writeTx(db, fn, ctx) {
  for (let attempt = 0; ; attempt++) {
    try {
      db.transaction(fn)()
      return
    } catch (err) {
      if (!isBusy(err)) { err.busy = ctx.busy; throw err }
      ctx.busy++
      if (attempt >= ctx.busyRetries) {
        const e = new Error(`SQLITE_BUSY: database stayed locked after ${attempt + 1} attempts`)
        e.code = 'SQLITE_BUSY'
        e.busy = ctx.busy
        throw e
      }
      await sleep(ctx.busyWaitMs * (attempt + 1))
    }
  }
}

async function writeBatched(db, rows, writeOne, ctx) {
  for (let i = 0; i < rows.length; i += ctx.batchSize) {
    const slice = rows.slice(i, i + ctx.batchSize)
    await writeTx(db, () => { for (const r of slice) writeOne(r) }, ctx)
    ctx.batches++
    if (ctx.failAfterBatches && ctx.batches >= ctx.failAfterBatches) throw new Error('test-injected layout failure part way through the write')
    await yieldTurn()
  }
}

async function deleteBatched(db, table, whereSql, params, ctx) {
  let total = 0
  const sel = db.prepare(`SELECT rowid AS r FROM ${table} WHERE ${whereSql} LIMIT ?`)
  const del = db.prepare(`DELETE FROM ${table} WHERE rowid = ?`)
  for (;;) {
    const ids = sel.all(...params, ctx.batchSize).map((x) => x.r)
    if (ids.length === 0) return total
    await writeTx(db, () => { for (const id of ids) del.run(id) }, ctx)
    total += ids.length
    await yieldTurn()
  }
}

/** Weighted kNN placement of `todo` note ids against `placed` (Map id ->
 * {x,y,z,cluster}). Notes placed in an earlier pass can anchor later ones.
 * Returns Map id -> {x,y,z,cluster} for the notes it could place. */
function interpolate(todo, lists, placed) {
  const out = new Map()
  let pending = [...todo].sort()
  for (let pass = 0; pass < 3 && pending.length; pass++) {
    const still = []
    for (const id of pending) {
      const list = lists.get(id) || []
      let wsum = 0
      const p = [0, 0, 0]
      const votes = new Map()
      for (const [nid, s] of list) {
        const at = placed.get(nid) || out.get(nid)
        if (!at || nid === id) continue
        const w = Math.max(s, 0) ** 4 + 1e-9
        wsum += w
        p[0] += w * at.x; p[1] += w * at.y; p[2] += w * at.z
        if (at.cluster !== null && at.cluster !== undefined) votes.set(at.cluster, (votes.get(at.cluster) || 0) + w)
      }
      if (wsum === 0) { still.push(id); continue }
      const cluster = votes.size ? [...votes].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0] : null
      out.set(id, { x: p[0] / wsum, y: p[1] / wsum, z: p[2] / wsum, cluster })
    }
    if (still.length === pending.length) break
    pending = still
  }
  return out
}

/**
 * Builds or updates the org layout. Async only for yields between write
 * batches.
 * @returns {Promise<object>} stats; status 'ok' | 'idle' | 'no_knn' | 'no_notes'
 */
export async function computeLayout(db, {
  orgId, full = false, fresh = false, seed = LAYOUT_SEED, nEpochs = null, batchSize = LAYOUT_WRITE_BATCH, busyRetries = 3, busyWaitMs = 200,
  testFailAfterBatches = 0, now = () => new Date().toISOString()
} = {}) {
  if (!orgId) throw new Error('computeLayout: orgId required')
  const t0 = Date.now()
  const scopeKey = orgScopeKey(orgId)
  const ctx = { busy: 0, busyRetries, busyWaitMs, batches: 0, failAfterBatches: testFailAfterBatches, batchSize: Math.max(1, Math.min(batchSize, LAYOUT_WRITE_BATCH)) }
  const stats = {
    status: 'ok', mode: 'incremental', scopeKey, method: LAYOUT_METHOD, model: null, candidates: 0, withNeighbors: 0,
    placed: 0, knnPlaced: 0, unplaced: 0, clusters: 0, version: null, aligned: 0, busy: 0, ms: 0, layoutMs: 0, clusterMs: 0
  }
  const done = () => { stats.busy = ctx.busy; stats.ms = Date.now() - t0; return stats }

  const cand = db.prepare(`SELECT n.id, n.ingest_seq AS seq, n.title FROM ${CANDIDATES}`).all(orgId)
  stats.candidates = cand.length
  if (cand.length === 0) { stats.status = 'no_notes'; return done() }
  const candById = new Map(cand.map((r) => [r.id, r]))

  const edgeState = db.prepare('SELECT model, last_full_at FROM note_edge_state WHERE scope_key = ?').get(scopeKey)
  const knnRows = db.prepare("SELECT note_id, neighbors FROM note_edge_knn WHERE scope_key = ? AND status = 'ok' AND neighbors IS NOT NULL").all(scopeKey)
  const lists = new Map()
  for (const r of knnRows) {
    if (!candById.has(r.note_id)) continue
    let list = []
    try { list = JSON.parse(r.neighbors) } catch { list = [] }
    lists.set(r.note_id, list.filter(([id]) => candById.has(id)))
  }
  stats.withNeighbors = lists.size
  stats.model = edgeState?.model || null
  if (!edgeState || !edgeState.last_full_at || lists.size === 0) { stats.status = 'no_knn'; stats.unplaced = cand.length; return done() }

  const state = db.prepare('SELECT * FROM note_layout_state WHERE scope_key = ?').get(scopeKey)
  const cur = state?.current_version ?? null
  const curRows = cur === null ? [] : db.prepare('SELECT note_id, x, y, z, cluster_id, placed_by, ingest_seq FROM note_layout WHERE scope_key = ? AND layout_version = ?').all(scopeKey, cur)
  const placedOld = new Map()
  for (const r of curRows) if (candById.has(r.note_id)) placedOld.set(r.note_id, r)
  const changed = (id) => { const r = placedOld.get(id); return !r || r.ingest_seq !== candById.get(id).seq }
  const todo = [...lists.keys()].filter(changed)
  const todoSet = new Set(todo)
  const knnAfter = [...placedOld.values()].filter((r) => r.placed_by === 'knn' && !todoSet.has(r.note_id)).length + todo.length
  const totalAfter = new Set([...placedOld.keys(), ...todo]).size
  const needFull = full || fresh || cur === null || Boolean(state?.rebuild_requested_at) || (state?.model ?? null) !== stats.model ||
    knnAfter > LAYOUT_KNN_REBUILD_SHARE * totalAfter
  stats.mode = needFull ? 'full' : 'incremental'

  if (!needFull) {
    if (todo.length === 0) { stats.status = 'idle'; stats.version = cur; stats.placed = placedOld.size; return done() }
    const anchors = new Map()
    for (const [id, r] of placedOld) if (!todoSet.has(id)) anchors.set(id, { x: r.x, y: r.y, z: r.z, cluster: r.cluster_id })
    const placed = interpolate(todo, lists, anchors)
    const upsert = db.prepare(`INSERT INTO note_layout (scope_key, layout_version, note_id, x, y, z, cluster_id, cluster_rank, placed_by, ingest_seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'knn', ?)
      ON CONFLICT(scope_key, layout_version, note_id) DO UPDATE SET x = excluded.x, y = excluded.y, z = excluded.z,
        cluster_id = excluded.cluster_id, cluster_rank = NULL, placed_by = 'knn', ingest_seq = excluded.ingest_seq`)
    await writeBatched(db, [...placed], ([id, p]) => upsert.run(scopeKey, cur, id, p.x, p.y, p.z, p.cluster, candById.get(id).seq), ctx)
    stats.knnPlaced = placed.size
    stats.unplaced = cand.length - (anchors.size + placed.size)
    stats.placed = anchors.size + placed.size
    stats.version = cur
    stats.clusters = state?.clusters_at_build ?? 0
    return done()
  }

  // --- full build -----------------------------------------------------------
  const ids = [...lists.keys()].sort()
  const n = ids.length
  const pos = new Map(ids.map((id, i) => [id, i]))
  let k = 0
  for (const list of lists.values()) k = Math.max(k, list.length)
  k = Math.max(k, 1)
  const nbrIdx = new Int32Array(n * k).fill(-1)
  const nbrSim = new Float32Array(n * k)
  ids.forEach((id, i) => {
    lists.get(id).forEach(([nid, s], q) => { nbrIdx[i * k + q] = pos.get(nid); nbrSim[i * k + q] = s })
  })
  const tl = Date.now()
  const graph = fuzzyGraph({ n, k, nbrIdx, nbrSim })
  // Warm start from the previous version unless a fresh layout was asked
  // for, the embedding model changed, or under half the notes have a
  // previous position.
  const prevCount = ids.reduce((c, id) => c + (placedOld.has(id) ? 1 : 0), 0)
  const warm = !fresh && cur !== null && (state?.model ?? null) === stats.model && prevCount >= n / 2
  stats.start = warm ? 'warm' : 'fresh'
  let init = null
  if (warm) {
    init = new Float64Array(n * 3).fill(NaN)
    ids.forEach((id, i) => { const r = placedOld.get(id); if (r) { init[i * 3] = r.x; init[i * 3 + 1] = r.y; init[i * 3 + 2] = r.z } })
  }
  const epochs = nEpochs ?? defaultEpochs(n)
  let coords = layoutGraph({
    n, k, nbrIdx, nbrSim, seed, graph, init,
    nEpochs: warm ? Math.max(10, Math.round(epochs * WARM_EPOCH_SHARE)) : epochs,
    learningRate: warm ? WARM_LEARNING_RATE : 1
  })
  stats.layoutMs = Date.now() - tl
  const tc = Date.now()
  const labels = clusterGraph({ n, k, nbrIdx, nbrSim, graph, targetClusters: targetClusterCount(n) })
  stats.clusterMs = Date.now() - tc

  // Align to the previous version on the notes both hold.
  const common = ids.map((id, i) => [i, placedOld.get(id)]).filter(([, r]) => r)
  if (common.length >= 3) {
    const prev = new Float64Array(common.length * 3)
    common.forEach(([, r], c) => { prev[c * 3] = r.x; prev[c * 3 + 1] = r.y; prev[c * 3 + 2] = r.z })
    coords = procrustesAlign(coords, common.map(([i]) => i), prev)
    stats.aligned = common.length
  }

  const nClusters = n ? maxOf(labels) + 1 : 0
  const members = Array.from({ length: nClusters }, () => [])
  for (let i = 0; i < n; i++) members[labels[i]].push(i)
  const centroids = members.map((ms) => {
    const c = [0, 0, 0]
    for (const i of ms) for (let d = 0; d < 3; d++) c[d] += coords[i * 3 + d] / ms.length
    return c
  })
  const rank = new Int32Array(n)
  members.forEach((ms, c) => {
    const d2 = (i) => (coords[i * 3] - centroids[c][0]) ** 2 + (coords[i * 3 + 1] - centroids[c][1]) ** 2 + (coords[i * 3 + 2] - centroids[c][2]) ** 2
    ms.map((i) => [i, d2(i)]).sort((a, b) => a[1] - b[1] || a[0] - b[0]).forEach(([i], r) => { rank[i] = r })
  })
  const named = clusterLabels(members.map((ms) => ms.map((i) => candById.get(ids[i]).title || '')))

  // Clear the partial rows of a build that died before it flipped.
  const maxRow = db.prepare('SELECT MAX(layout_version) AS v FROM note_layout WHERE scope_key = ?').get(scopeKey).v
  const maxCl = db.prepare('SELECT MAX(layout_version) AS v FROM layout_clusters WHERE scope_key = ?').get(scopeKey).v
  const base = cur ?? 0
  if ((maxRow ?? 0) > base || (maxCl ?? 0) > base) {
    await deleteBatched(db, 'note_layout', 'scope_key = ? AND layout_version > ?', [scopeKey, base], ctx)
    await deleteBatched(db, 'layout_clusters', 'scope_key = ? AND layout_version > ?', [scopeKey, base], ctx)
  }
  const version = base + 1
  const insRow = db.prepare(`INSERT INTO note_layout (scope_key, layout_version, note_id, x, y, z, cluster_id, cluster_rank, placed_by, ingest_seq)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'layout', ?)`)
  const insCl = db.prepare(`INSERT INTO layout_clusters (scope_key, layout_version, cluster_id, label, terms, size, cx, cy, cz)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  await writeBatched(db, members.map((ms, c) => c), (c) => insCl.run(scopeKey, version, c, named[c].label, JSON.stringify(named[c].terms), members[c].length, ...centroids[c]), ctx)
  await writeBatched(db, ids.map((id, i) => i), (i) => insRow.run(scopeKey, version, ids[i], coords[i * 3], coords[i * 3 + 1], coords[i * 3 + 2], labels[i], rank[i], candById.get(ids[i]).seq), ctx)

  const stamp = now()
  await writeTx(db, () => {
    db.prepare(`INSERT INTO note_layout_state (scope_key, org_id, current_version, built_at, model, method, notes_at_build, clusters_at_build, rebuild_requested_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(scope_key) DO UPDATE SET current_version = excluded.current_version, built_at = excluded.built_at, model = excluded.model,
        method = excluded.method, notes_at_build = excluded.notes_at_build, clusters_at_build = excluded.clusters_at_build, rebuild_requested_at = NULL`)
      .run(scopeKey, orgId, version, stamp, stats.model, LAYOUT_METHOD, n, nClusters)
  }, ctx)
  const keepFrom = version - LAYOUT_KEEP_VERSIONS + 1
  await deleteBatched(db, 'note_layout', 'scope_key = ? AND layout_version < ?', [scopeKey, keepFrom], ctx)
  await deleteBatched(db, 'layout_clusters', 'scope_key = ? AND layout_version < ?', [scopeKey, keepFrom], ctx)

  stats.version = version
  stats.placed = n
  stats.clusters = nClusters
  stats.unplaced = cand.length - n
  return done()
}
