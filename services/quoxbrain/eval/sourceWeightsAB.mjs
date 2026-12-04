// sourceWeightsAB.mjs: QORTEX-VNEXT P4 source-weight A/B on the SPARSE (FTS) leg.
//
//   node eval/sourceWeightsAB.mjs --dir eval/heldout-blind7 [--out ab.json] [--md ab.md] [--arms baseline,c1]
//
// Embeddings are paused, so every arm runs POST /brain/search with retrieval 'fts' (rerank and
// expand off, exactly like compare.mjs's fts arm) and scores it with compare.mjs's own runArm, so
// recall@5 / MRR / abstention mean the same thing as in compare reports. Each arm is one source
// prior table sent through the existing service-key-only kindPriors override, so the live service
// measures a candidate without a deploy. Context latency: every question (paraphrases and
// near-misses) also goes through POST /brain/context with the same table, timed client side, and
// p50/p95 are reported per arm.
//
// The candidate tables are DECLARED HERE, before any run (2026-11-16), and never chosen by reading
// per-query results: blind7 is a held-out set, not a tuning set. Report every arm, win or lose.
// The override REPLACES the built-in table, so each candidate restates the shipped defaults
// (transcript_session 0.7, git_commit 0.7) for the kinds it does not change.
//
// Env (values never printed): BRAIN_URL (default http://127.0.0.1:3106) INTERNAL_SERVICE_KEY
// EVAL_ORG_ID EVAL_USER_ID. Read-only: POST /brain/search, POST /brain/context, GET /notes/:id.

import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { runArm } from './compare.mjs'
import { loadHeldout, filterByOverlap, DEFAULT_OVERLAP } from './heldout.mjs'

const SYSTEMS = ['git_commit', 'commit', 'code', 'quoxplan_note', 'quoxplan_plan', 'quoxplan_stream']
const table = ({ curated = 1, transcripts = 0.7, systems = null }) => {
  const t = { '*': curated, transcript_session: transcripts, ai_history_conversation: 1 }
  for (const k of SYSTEMS) t[k] = systems ?? (k === 'git_commit' ? 0.7 : 1)
  return t
}

export const ARMS = Object.freeze({
  baseline: { label: 'baseline (shipped defaults, no override)', kindPriors: undefined },
  c1: { label: 'C1 transcripts 0.5', kindPriors: table({ transcripts: 0.5 }) },
  c2: { label: 'C2 systems 0.7', kindPriors: table({ systems: 0.7 }) },
  c3: { label: 'C3 curated 1.2', kindPriors: table({ curated: 1.2 }) },
  c4: { label: 'C4 curated 1.2 + transcripts 0.5 + systems 0.7', kindPriors: table({ curated: 1.2, transcripts: 0.5, systems: 0.7 }) },
  // Added after the first run as a REFERENCE only (is the shipped 0.7 prior doing anything?), never a flip candidate.
  neutral: { label: 'reference: every weight 1.0 (no source prior)', kindPriors: { '*': 1 } }
})

export function percentile(values, p) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!v.length) return null
  const idx = Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))
  return v[idx]
}

function http(base, key, orgId, userId) {
  return async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'X-Service-Key': key, 'X-Org-Id': orgId, 'X-User-Id': userId },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(90_000)
    })
    if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}`)
    return res.json()
  }
}

async function targetText(call, noteId) {
  try {
    const n = await call('GET', `/notes/${encodeURIComponent(noteId)}`)
    const t = n.text ?? n.content ?? n.body
    if (typeof t === 'string' && t.trim()) return `${n.title || ''}\n${t}`
  } catch { /* reported as no-target-text by filterByOverlap */ }
  return undefined
}

async function contextTimes(call, questions, kindPriors) {
  const ms = []
  const paths = {}
  let errors = 0
  for (const q of questions) {
    const t0 = Date.now()
    try {
      const r = await call('POST', '/brain/context', { query: q, tokenBudget: 800, ...(kindPriors ? { kindPriors } : {}) })
      ms.push(Date.now() - t0)
      paths[r.retrieval || 'unknown'] = (paths[r.retrieval || 'unknown'] || 0) + 1
    } catch { errors += 1 }
  }
  return { n: ms.length, errors, p50: percentile(ms, 50), p95: percentile(ms, 95), max: percentile(ms, 100), retrievalPaths: paths }
}

async function main() {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : null }
  const base = (process.env.BRAIN_URL || 'http://127.0.0.1:3106').replace(/\/+$/, '')
  const key = process.env.INTERNAL_SERVICE_KEY || ''
  const orgId = process.env.EVAL_ORG_ID || ''
  if (!key || !orgId) { console.error('INTERNAL_SERVICE_KEY and EVAL_ORG_ID are required'); process.exit(2) }
  const call = http(base, key, orgId, process.env.EVAL_USER_ID || 'service')
  const set = loadHeldout(arg('--dir') || undefined)
  const items = []
  for (const p of set.paraphrases) items.push({ ...p, targetText: await targetText(call, p.noteId) })
  const { kept, rejected } = filterByOverlap(items, DEFAULT_OVERLAP)
  const questionSet = { paraphrases: kept, nearMisses: set.nearMisses }
  const allQuestions = [...kept.map((p) => p.question), ...set.nearMisses.map((n) => n.query)]
  const want = (arg('--arms') || Object.keys(ARMS).join(',')).split(',')
  const out = { generatedAt: new Date().toISOString(), files: set.files, kept: kept.length, rejected: rejected.length, nearMisses: set.nearMisses.length, arms: {} }
  for (const id of want) {
    const a = ARMS[id]
    if (!a) { console.error(`unknown arm ${id}`); process.exit(2) }
    const search = (query) => call('POST', '/brain/search', { query, limit: 10, retrieval: 'fts', rerank: false, expand: false, ...(a.kindPriors ? { kindPriors: a.kindPriors } : {}) })
    const arm = await runArm('fts', search, questionSet)
    const ctx = await contextTimes(call, allQuestions, a.kindPriors)
    out.arms[id] = { label: a.label, kindPriors: a.kindPriors ?? 'default', retrieval: arm.retrieval, retrievalLenient: arm.retrievalLenient, abstention: arm.abstention, retrievalPaths: arm.retrievalPaths, validity: arm.validity, context: ctx }
    const f = (v) => (v === null || v === undefined ? 'n/a' : Number(v).toFixed(3))
    console.log(`${id}: recall@5 ${f(arm.retrieval.recallAt5)} MRR ${f(arm.retrieval.mrr)} abstainR ${f(arm.abstention.recall)} abstainP ${f(arm.abstention.precision)} ctx p95 ${ctx.p95}ms (${JSON.stringify(ctx.retrievalPaths)}, errors ${ctx.errors})`)
  }
  const rows = Object.entries(out.arms).map(([id, a]) => `| ${id} | ${a.label} | ${a.retrieval.recallAt5?.toFixed(3)} | ${a.retrieval.mrr?.toFixed(3)} | ${a.retrievalLenient.recallAt5?.toFixed(3)} | ${a.abstention.recall?.toFixed(3) ?? 'n/a'} | ${a.abstention.precision?.toFixed(3) ?? 'n/a'} | ${a.context.p95 ?? 'n/a'} |`)
  const md = ['# Source-weight A/B (FTS leg)', '', `Generated ${out.generatedAt}. ${out.kept} paraphrases kept (${out.rejected} rejected for overlap), ${out.nearMisses} near-misses.`, '',
    '| Arm | Table | recall@5 | MRR | recall@5 lenient | abstention recall | abstention precision | context p95 ms |', '|---|---|---|---|---|---|---|---|', ...rows, ''].join('\n')
  writeFileSync(arg('--out') || 'source-weights-ab.json', JSON.stringify(out, null, 2) + '\n')
  writeFileSync(arg('--md') || 'source-weights-ab.md', md)
  console.log(md)
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error(`source-weights-ab ERROR: ${e.message}`); process.exit(2) })
}
