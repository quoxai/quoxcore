/**
 * loopMail.js: the READ-ONLY mail access a loop's runner has (QLOOP mail watch, 2026-10-26).
 *
 * A core-local loop runs `claude -p` with no MCP, so it cannot read mail. The runner reads it for the loop, two ways:
 *   - ACTION mail_search {from?, subject?, since?, account?, limit}   the model asks (loopActions.js)
 *   - done_check {kind:'mail_arrived', from?, subject?, since?, account?}   the runner verifies an arrival itself (loopTurns.js)
 * Both land in mailSearch() below, which goes through the collector's governed tool path (POST /api/internal/tools/execute:
 * the same executeTool choke, licence gate, hat gate and receipts chat uses), never a side door:
 *   inbox_accounts            the loop org's connected mailboxes (an org's mailboxes are the owner's mailboxes)
 *   inbox_search (per account) stored mail, newest first
 * and reduces every row to sender, subject, received time and a short snippet. Bodies, HTML, attachments, flags and
 * contact data are dropped HERE, so the model never sees more than a triage glance even if the tool returns more.
 *
 * It only ever reads what InboxQ has already synced (the collector's sync scheduler owns when that happens), so a mail
 * can arrive in the mailbox minutes before the loop can see it. Honest: no sync is triggered from here.
 */

const COLLECTOR_URL = process.env.COLLECTOR_URL || 'http://collector:9848'
const INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || ''

export const MAIL_DEFAULT_LIMIT = 5
export const MAIL_MAX_LIMIT = 10
/** How many stored rows per mailbox the runner pulls to filter on sender/since (the collector search cap is 200). */
const FETCH_PER_ACCOUNT = 100
const SNIPPET_CHARS = 160
/** A mail whose Date header is a little before the loop started (transit, clock skew, a sync that lagged) still counts. */
export const MAIL_SINCE_GRACE_MS = 2 * 60 * 1000

const FROM_STOP = new Set(['at', 'from', 'the', 'a', 'an', 'of', 'by', 'team'])

function clip(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** "Jacob at UpCloud" -> ['jacob', 'upcloud']; an address stays whole. Every token must appear in the sender. */
export function fromTokens(from) {
  return String(from || '').toLowerCase().split(/\s+/).map(t => t.replace(/^[<"']+|[>"',.;:]+$/g, '')).filter(t => t && !FROM_STOP.has(t))
}

export function senderMatches(from, m) {
  // a list of senders: any one of them matches
  if (Array.isArray(from)) return from.length === 0 || from.some(f => senderMatches(f, m))
  const tokens = fromTokens(from)
  if (!tokens.length) return true
  const hay = `${m.fromName || ''} ${m.fromAddr || ''}`.toLowerCase()
  return tokens.every(t => hay.includes(t))
}

export function parseSince(since) {
  if (since === undefined || since === null || since === '') return null
  if (typeof since === 'number' && Number.isFinite(since)) return since
  const t = Date.parse(String(since))
  return Number.isNaN(t) ? NaN : t
}

async function callTool(fetchFn, tool, input, { orgId, agentId }) {
  const resp = await (fetchFn || globalThis.fetch)(`${COLLECTOR_URL}/api/internal/tools/execute`, {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: {
      'Content-Type': 'application/json',
      'X-Quox-Source': 'task-service',
      ...(INTERNAL_SERVICE_KEY ? { 'x-service-key': INTERNAL_SERVICE_KEY } : {}),
    },
    body: JSON.stringify({ tool, input: { ...input, org_id: orgId }, org_id: orgId, agent_id: agentId || 'quox' }),
  })
  if (!resp.ok) throw new Error(`the governed tool path answered HTTP ${resp.status} for ${tool}`)
  let body = null
  try { body = await resp.json() } catch { body = null }
  if (!body || typeof body !== 'object') throw new Error(`the governed tool path returned no result for ${tool}`)
  if (body.success === false || body.error) throw new Error(`${tool} failed: ${clip(body.error || body.message || 'the tool reported failure', 200)}`)
  return body
}

/**
 * @param {object} p
 * @param {object} p.args       { from?, subject?, since?, account?, limit? }
 * @param {string} p.orgId      the loop's org: every call is scoped to it
 * @param {string} [p.agentId]
 * @param {Function} [p.fetchFn]
 * @returns {Promise<{ok:boolean, text:string, matches?:object[], total?:number}>}
 *   ok:false is an ERROR or an unusable ask, never "no mail"; ok:true with matches:[] is a real empty answer.
 */
export async function mailSearch({ args = {}, orgId, agentId = 'quox', fetchFn }) {
  const a = args && typeof args === 'object' ? args : {}
  if (!orgId) return { ok: false, text: 'mail_search needs the loop\'s org and has none' }
  const since = parseSince(a.since)
  if (Number.isNaN(since)) return { ok: false, text: `mail_search: since "${clip(a.since, 40)}" is not a date (use an ISO time such as 2026-10-26T14:00:00Z)` }
  const n = Math.floor(Number(a.limit))
  const limit = Number.isFinite(n) && n > 0 ? Math.min(n, MAIL_MAX_LIMIT) : MAIL_DEFAULT_LIMIT

  let accounts
  try {
    const r = await callTool(fetchFn, 'inbox_accounts', {}, { orgId, agentId })
    accounts = Array.isArray(r.accounts) ? r.accounts : []
  } catch (err) {
    return { ok: false, text: `could not list the mailboxes: ${err.message}` }
  }
  if (accounts.length === 0) return { ok: false, text: 'no mailbox is connected for this org, so there is no mail to search (connect one with `quox mail connect`)' }
  if (a.account) {
    const want = String(a.account).trim().toLowerCase()
    accounts = accounts.filter(x => String(x.id || '').toLowerCase() === want || String(x.emailAddress || '').toLowerCase() === want)
    if (accounts.length === 0) return { ok: false, text: `no connected mailbox matches "${clip(a.account, 80)}"` }
  }

  const rows = []
  const syncErrors = []
  try {
    for (const acc of accounts) {
      const r = await callTool(fetchFn, 'inbox_search', {
        accountId: acc.id,
        sync_first: true,
        ...(a.subject ? { subject: String(a.subject) } : {}),
        limit: FETCH_PER_ACCOUNT,
      }, { orgId, agentId })
      if (r.sync_error) syncErrors.push(`${acc.emailAddress || acc.id}: ${clip(r.sync_error, 160)}`)
      for (const m of (Array.isArray(r.messages) ? r.messages : [])) rows.push(m)
    }
  } catch (err) {
    return { ok: false, text: `could not search the mailbox: ${err.message}` }
  }

  const hits = rows
    .filter(m => senderMatches(a.from, m))
    .filter(m => !a.subject || String(m.subject || '').toLowerCase().includes(String(a.subject).toLowerCase()))
    .filter(m => since === null || (Number(m.dateTs) || 0) >= since)
    .sort((x, y) => (Number(y.dateTs) || 0) - (Number(x.dateTs) || 0))
  const matches = hits.slice(0, limit).map(m => ({
    sender: m.fromName ? `${m.fromName} <${m.fromAddr}>` : String(m.fromAddr || ''),
    subject: clip(m.subject, 200),
    received_at: Number.isFinite(Number(m.dateTs)) && m.dateTs ? new Date(Number(m.dateTs)).toISOString() : null,
    snippet: clip(m.snippet, SNIPPET_CHARS),
  }))
  // a failed sync means the store may be stale: never report that as "no mail"
  if (matches.length === 0 && syncErrors.length) return { ok: false, text: `the mailbox could not be synced, so there is no reliable answer (${syncErrors.join('; ')})` }
  const text = matches.length === 0
    ? 'no matching mail in the synced mailbox'
    : `${hits.length} matching, newest first: ${matches.map(m => `[${m.received_at || 'unknown time'}] ${m.sender}: "${m.subject}"${m.snippet ? ` (${m.snippet})` : ''}`).join(' | ')}`
  return { ok: true, text: syncErrors.length ? `${text} (note: the mailbox sync failed, results may be stale: ${syncErrors.join('; ')})` : text, matches, total: hits.length }
}

/** One line a done-check reason / the final-turn prompt can quote: sender, subject and time of the newest match. */
export function describeArrival(match) {
  return `${match.sender}: "${match.subject}", received ${match.received_at || 'at an unknown time'}`
}

/**
 * The runner's own verification of a mail_arrived check. Never throws: a read that fails is NOT an arrival.
 * @returns {Promise<{met:boolean, reason:string, match?:object}>}
 */
export async function verifyMailArrived({ check, orgId, agentId, fetchFn, startedMs }) {
  const explicit = parseSince(check.since)
  const since = Number.isFinite(explicit) ? explicit : (Number.isFinite(startedMs) ? startedMs - MAIL_SINCE_GRACE_MS : null)
  const r = await mailSearch({
    args: { from: check.from, subject: check.subject, account: check.account, since: since === null ? undefined : since, limit: 1 },
    orgId, agentId, fetchFn,
  })
  if (!r.ok) return { met: false, reason: `could not be verified: ${r.text}` }
  if (r.matches.length === 0) return { met: false, reason: 'no matching mail has arrived yet' }
  return { met: true, reason: `mail arrived: ${describeArrival(r.matches[0])}`, match: r.matches[0] }
}
