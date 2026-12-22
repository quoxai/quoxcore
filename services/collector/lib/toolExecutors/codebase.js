/**
 * Codebase Tool Executor
 *
 * Native executor for codebase_query tool.
 * Queries the RepoBrain API for code definitions, patterns, and flows.
 * Returns agent-friendly text with file:line citations.
 */

const { makeTargetVisibility } = require('../nucleusTargetScope')

const REPOBRAIN_API = (process.env.REPOBRAIN_URL || 'http://repobrain:3105') + '/api'
// quox#836: the engine answers a quox-dashboard query in 8.5 to 11s on the dev
// box, so the old 10s abort failed about half of all queries. 30s covers the
// observed range with headroom; the CLI's own request timeout is 60s.
const TIMEOUT_MS = 30000

// FND_01MABBPMXG5K6AJ4WXSFYNMA22: RepoBrain is a licensed plugin. The
// /api/v1/nucleus/* proxy refuses an org without the quox-nucleus licence;
// this tool refuses it the same way (fail closed, same message), so chat and
// POST tools execute cannot reach the engine around the proxy's gate.
const NUCLEUS_PLUGIN_ID = 'quox-nucleus'
const NUCLEUS_UNLICENSED = 'RepoBrain is not licensed for this organisation'
let configuredLicenceCheck = null
// Tests inject a checker; null restores the shared licence gate.
function configureCodebaseLicence(fn) { configuredLicenceCheck = typeof fn === 'function' ? fn : null }
async function nucleusLicensed(orgId) {
  try {
    const check = configuredLicenceCheck || require('../licenseGate.js').isPluginLicensed
    return (await check(orgId, NUCLEUS_PLUGIN_ID)) === true
  } catch {
    return false // fail closed, like the proxy
  }
}

/**
 * codebase_query — search the indexed codebase via RepoBrain
 */
/**
 * QUOXON-ADV: RepoBrain's "Unknown targets: x. Available: a, b, c" 400 -> the real names.
 * Closest = case-insensitive exact, else the one repo whose hyphen-words contain the guess
 * ("dashboard" -> "quox-dashboard"). Ambiguous or no match -> null (never guess between two).
 */
function parseUnknownTarget(body) {
  const m = /Unknown targets?:[^.]*\.\s*Available:\s*([^"}\n]+)/i.exec(body || '')
  return m ? m[1].split(',').map(x => x.trim()).filter(Boolean) : null
}
function closestTarget(guess, available) {
  const g = String(guess || '').toLowerCase()
  const exact = available.filter(a => a.toLowerCase() === g)
  if (exact.length) return exact[0]
  const word = available.filter(a => a.toLowerCase().split(/[-_]/).includes(g))
  return word.length === 1 ? word[0] : null
}

// The engine's "unknown target" answer, with Available cut to what this org
// may see, so a hidden target reads exactly like one that does not exist.
function unknownTargetResult(input, ctx, target, available, isVisible, retried) {
  const visible = available.filter(a => isVisible(a))
  const near = !retried && closestTarget(target, visible)
  if (near && near !== target) return codebaseQuery({ ...input, target: near }, ctx, true)
  return { success: false, error: `Unknown codebase target "${target}". Available targets: ${visible.join(', ')}` }
}

/**
 * quox#2090: ctx.orgId scopes targets (lib/nucleusTargetScope.js). No orgId
 * fails closed for restricted and org-owned targets; shared legacy targets
 * stay visible, as before.
 */
async function codebaseQuery(input, ctx = {}, _retried = false) {
  const question = input.question
  const target = input.target || 'quox-dashboard'
  const maxSnippets = Math.min(parseInt(input.max_snippets) || 4, 10)
  const isVisible = makeTargetVisibility({ orgId: ctx && ctx.orgId })

  // Licence first, before any engine call (a retry already passed it).
  if (!_retried && !(await nucleusLicensed(ctx && ctx.orgId))) {
    return { success: false, error: NUCLEUS_UNLICENSED }
  }

  if (!question || typeof question !== 'string') {
    return { success: false, error: 'Missing required parameter: question' }
  }

  try {
    if (!input.target && !isVisible(target)) {
      // No target named and the default is hidden from this org: ask for
      // one from the visible list rather than querying a hidden default.
      const lr = await fetch(`${REPOBRAIN_API}/targets`, { method: 'GET', signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (!lr.ok) return { success: false, error: `RepoBrain returned ${lr.status}` }
      const list = await lr.json()
      const ids = (Array.isArray(list) ? list : []).map(t => t && t.target_id).filter(x => typeof x === 'string')
      return { success: false, error: `Choose a target. Available targets: ${ids.filter(i => isVisible(i)).sort().join(', ')}` }
    }
    if (!isVisible(target)) {
      // Never send a hidden target to the engine: answer from the visible
      // target list, the same way an unknown target is answered.
      const lr = await fetch(`${REPOBRAIN_API}/targets`, { method: 'GET', signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (!lr.ok) return { success: false, error: `RepoBrain returned ${lr.status}` }
      const list = await lr.json()
      const ids = (Array.isArray(list) ? list : []).map(t => t && t.target_id).filter(x => typeof x === 'string')
      return unknownTargetResult(input, ctx, target, ids.filter(i => i !== target).sort(), isVisible, _retried)
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)

    const res = await fetch(`${REPOBRAIN_API}/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question,
        targets: [target],
        max_snippets: maxSnippets,
      }),
      signal: controller.signal,
    })
    clearTimeout(timer)

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      const available = res.status === 400 ? parseUnknownTarget(errText) : null
      if (available) return unknownTargetResult(input, ctx, target, available, isVisible, _retried)
      return {
        success: false,
        error: `RepoBrain returned ${res.status}: ${errText.substring(0, 200)}`,
      }
    }

    const data = await res.json()
    const results = data.results || data.snippets || []

    if (results.length === 0) {
      return {
        success: true,
        output: `No results found for: "${question}" in ${target}`,
      }
    }

    // Format as agent-friendly text with file:line citations
    const lines = [`Found ${results.length} result${results.length !== 1 ? 's' : ''} in ${target}:\n`]

    for (const r of results.slice(0, maxSnippets)) {
      const file = r.file || r.path || 'unknown'
      const startLine = r.line || r.start_line || r.lineNumber || ''
      const endLine = r.end_line || r.endLine || ''
      // RepoBrain returns the snippet body under `code` and the score under
      // `retrieval.score` — the original chain missed both, so the agent surface
      // showed bare file:line with no bodies (tooling audit, nucleus). Include
      // them so codebase_query delivers the cited snippets its description
      // promises (RepoBrain's whole value over a raw file read).
      const snippet = r.content || r.snippet || r.text || r.code || ''
      const score = r.score || r.relevance || (r.retrieval && r.retrieval.score) || null

      const location = endLine && endLine !== startLine
        ? `${file}:${startLine}-${endLine}`
        : startLine
          ? `${file}:${startLine}`
          : file

      lines.push(location)
      if (snippet) {
        // Indent snippet lines
        const trimmed = snippet.trim()
        const indented = trimmed.split('\n').map(l => `  ${l}`).join('\n')
        lines.push(indented)
      }
      if (score) {
        lines.push(`  (relevance: ${typeof score === 'number' ? score.toFixed(2) : score})`)
      }
      lines.push('') // blank line between results
    }

    return {
      success: true,
      output: lines.join('\n').trim(),
      resultCount: results.length,
      target,
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      return { success: false, error: 'Codebase search timed out (RepoBrain may be unreachable)' }
    }
    return { success: false, error: `Codebase search unavailable: ${err.message}` }
  }
}

module.exports = { codebaseQuery, configureCodebaseLicence }
