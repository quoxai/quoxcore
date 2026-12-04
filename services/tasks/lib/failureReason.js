export function getObjectiveFailureReason(db, objectiveId) {
  const failureLog = db.prepare(`
    SELECT message
    FROM task_logs
    WHERE objective_id = ?
      AND level = 'error'
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1
  `).get(objectiveId)

  return failureLog?.message || null
}

// OBJECTIVES (2026-10-25): a bare "fetch failed" tells nobody what to do. When
// a message is a network-transport failure, name the service, the URL class
// and whether it is retryable. The 2026-10-25 journey failed all four steps
// with "fetch failed" because the collector was being recreated (ECONNREFUSED
// at the container address): internal container-to-container URL, transient.
const TRANSPORT_RE = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket hang up|UND_ERR_[A-Z_]+/i

/** Cause code of a Node fetch error (TypeError('fetch failed') hides it in .cause). */
export function fetchErrorText(err) {
  const base = err?.message || String(err)
  const code = err?.cause?.code || err?.code
  const causeMsg = err?.cause?.message
  return [base, code && !base.includes(code) ? code : null, causeMsg && causeMsg !== base ? causeMsg : null].filter(Boolean).join(': ')
}

/**
 * @returns {string|null} a named, actionable sentence, or null when `message`
 * is not a transport failure.
 */
export function describeTransportFailure(message, { service = 'collector', url, objectiveId } = {}) {
  const text = typeof message === 'string' ? message : fetchErrorText(message)
  if (!text || !TRANSPORT_RE.test(text)) return null
  const known = { collector: 'http://collector:9848', QuoxFlow: 'http://quoxflow:3200' }
  const base = url || (service === 'collector' ? (process.env.COLLECTOR_URL || known.collector) : known[service]) || 'an internal service URL'
  const retry = objectiveId ? `quox objective retry ${objectiveId}` : '`quox objective retry <id>`'
  return `${service} unreachable at ${base} (internal container-to-container URL, not a user-facing one): ${text.slice(0, 300)}. Usually a restart or deploy window. Retryable: wait for the service to be healthy, then ${objectiveId ? `\`${retry}\`` : retry}`
}
