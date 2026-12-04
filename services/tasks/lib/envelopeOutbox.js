// Durable outbox for envelopes forwarded to the collector AEE store (WARD).
//
// Loop triad: (a) failures are counted distinctly from "nothing to do",
// (b) zero-progress ticks back off (capped), (c) rows are retired once the
// collector acks them; a row past MAX_ATTEMPTS is kept as 'stuck' and surfaced
// (getDeliveryStates) so evidence is never silently NOT_WITNESSED.
import { getDatabase } from '../db/index.js'

export const MAX_ATTEMPTS = 12
const BASE_MS = 5000
const CAP_MS = 5 * 60 * 1000
const BATCH = 50

export function backoffMs(attempts) {
  const n = Math.max(1, Math.min(attempts, 40))
  return Math.min(CAP_MS, BASE_MS * 2 ** (n - 1))
}

const counters = { delivered: 0, failed: 0, stuck: 0 }
let enabled = false
let timer = null
let flushing = false

function collectorUrl() { return process.env.COLLECTOR_URL || 'http://collector:9848' }
function serviceKey() { return process.env.INTERNAL_SERVICE_KEY || '' }

export function enqueueEnvelope(envelope, orgId) {
  try {
    getDatabase().prepare(`
      INSERT OR IGNORE INTO envelope_outbox (envelope_id, org_id, body, status, attempts, next_attempt_at, created_at)
      VALUES (?, ?, ?, 'pending', 0, 0, ?)
    `).run(envelope.id, orgId || null, JSON.stringify(envelope), Date.now())
    scheduleFlush()
  } catch (error) {
    console.error('[EnvelopeOutbox] enqueue failed:', error.message)
  }
}

export function scheduleFlush() {
  if (!enabled) return
  setImmediate(() => { flushOutbox().catch(e => console.error('[EnvelopeOutbox] flush error:', e.message)) })
}

async function postBatch(fetchImpl, org, envelopes, key) {
  const res = await fetchImpl(`${collectorUrl()}/aee/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { 'x-service-key': key } : {}) },
    body: JSON.stringify({ envelopes, ...(org ? { org_id: org } : {}) }),
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) throw new Error(`collector /aee/sync HTTP ${res.status}`)
  let body = {}
  try { body = await res.json() } catch { /* 2xx without a body: treat as acked */ }
  if (body && body.reason && !(body.synced > 0)) throw new Error(`collector declined: ${body.reason}`)
}

/** Deliver due pending rows. Returns { delivered, failed, stuck }. */
export async function flushOutbox({ fetchImpl = fetch, now = Date.now(), serviceKey: key = serviceKey() } = {}) {
  const db = getDatabase()
  const rows = db.prepare(`
    SELECT * FROM envelope_outbox WHERE status = 'pending' AND next_attempt_at <= ?
    ORDER BY created_at ASC LIMIT ?
  `).all(now, BATCH)
  const result = { delivered: 0, failed: 0, stuck: 0 }
  const byOrg = new Map()
  for (const r of rows) {
    const k = r.org_id || ''
    if (!byOrg.has(k)) byOrg.set(k, [])
    byOrg.get(k).push(r)
  }
  const del = db.prepare('DELETE FROM envelope_outbox WHERE envelope_id = ?')
  const fail = db.prepare(`
    UPDATE envelope_outbox SET attempts = ?, last_error = ?, status = ?, next_attempt_at = ? WHERE envelope_id = ?
  `)
  for (const [org, group] of byOrg) {
    try {
      await postBatch(fetchImpl, org, group.map(r => JSON.parse(r.body)), key)
      for (const r of group) del.run(r.envelope_id)
      result.delivered += group.length
    } catch (err) {
      const reason = `${err.code || err.cause?.code || ''} ${err.message}`.trim()
      for (const r of group) {
        const attempts = r.attempts + 1
        const isStuck = attempts >= MAX_ATTEMPTS
        fail.run(attempts, reason.slice(0, 300), isStuck ? 'stuck' : 'pending', now + backoffMs(attempts), r.envelope_id)
        result.failed += 1
        if (isStuck) result.stuck += 1
      }
    }
  }
  counters.delivered += result.delivered
  counters.failed += result.failed
  counters.stuck += result.stuck
  if (result.failed > 0 && process.env.NODE_ENV !== 'test') {
    console.warn(`[EnvelopeOutbox] ${result.failed} envelope(s) not delivered (${result.stuck} newly stuck); will retry with backoff`)
  }
  return result
}

export function getOutboxStats() {
  const db = getDatabase()
  const count = (s) => db.prepare('SELECT COUNT(*) AS c FROM envelope_outbox WHERE status = ?').get(s).c
  return { pending: count('pending'), stuck: count('stuck'), counters: { ...counters } }
}

/** Map of envelope id -> { status, attempts, last_error } for ids still in the outbox. */
export function getDeliveryStates(ids) {
  const out = {}
  if (!ids || ids.length === 0) return out
  const db = getDatabase()
  const q = db.prepare('SELECT envelope_id, status, attempts, last_error FROM envelope_outbox WHERE envelope_id = ?')
  for (const id of ids) {
    const r = q.get(id)
    if (r) out[id] = { status: r.status, attempts: r.attempts, last_error: r.last_error }
  }
  return out
}

/**
 * Re-forward recent envelopes the collector does not have. Idempotent: skips
 * envelopes already queued, and only POSTs those the collector reports 404 for
 * (an envelope the collector already stores is never re-sent, so existing WARD
 * entries are untouched). Collector errors are "unknown", never "missing".
 */
export async function backfillRecentObjectives({ fetchImpl = fetch, windowHours = 48, serviceKey: key = serviceKey(), max = 500 } = {}) {
  const db = getDatabase()
  const cutoff = new Date(Date.now() - windowHours * 3600 * 1000).toISOString()
  const result = { checked: 0, requeued: 0, present: 0, errors: 0, reset: 0 }
  result.reset = db.prepare(`
    UPDATE envelope_outbox SET status='pending', attempts=0, next_attempt_at=0 WHERE status='stuck'
  `).run().changes
  const rows = db.prepare(`
    SELECT e.*, o.org_id AS obj_org FROM envelopes e
    LEFT JOIN objectives o ON o.id = e.objective_id
    WHERE e.created_at >= ? AND e.id NOT IN (SELECT envelope_id FROM envelope_outbox)
    ORDER BY e.created_at ASC LIMIT ?
  `).all(cutoff, max)
  for (const row of rows) {
    result.checked += 1
    const org = row.obj_org || null
    try {
      const res = await fetchImpl(
        `${collectorUrl()}/aee/${encodeURIComponent(row.id)}${org ? `?org_id=${encodeURIComponent(org)}` : ''}`,
        { headers: key ? { 'x-service-key': key } : {}, signal: AbortSignal.timeout(10000) }
      )
      if (res.ok) { result.present += 1; continue }
      if (res.status !== 404) { result.errors += 1; continue }
      enqueueEnvelope({
        v: '1', id: row.id, ts: row.created_at, type: row.type, from: row.from_addr, to: row.to_addr,
        intent: row.intent, corr: row.corr_id, reply_to: null, payload: JSON.parse(row.payload || '{}'),
      }, org)
      result.requeued += 1
    } catch {
      result.errors += 1
    }
  }
  if (process.env.NODE_ENV !== 'test') console.log('[EnvelopeOutbox] backfill', JSON.stringify(result))
  return result
}

export function startOutboxWorker({ intervalMs = 15000 } = {}) {
  if (timer) return
  enabled = true
  timer = setInterval(async () => {
    if (flushing) return
    flushing = true
    try { await flushOutbox() } catch (e) { console.error('[EnvelopeOutbox] tick error:', e.message) } finally { flushing = false }
  }, intervalMs)
  timer.unref?.()
  scheduleFlush()
}

export function stopOutboxWorker() {
  enabled = false
  if (timer) clearInterval(timer)
  timer = null
}
