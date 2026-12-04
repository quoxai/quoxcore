/**
 * A finished step's result is stored as the QuoxFlow node output JSON:
 *   { nodeId, agent_id, completion: { type: 'text', value }, tool_calls: [...] , ... }
 * Hand-offs (dependency results), the on_failure fallback and the report-back all want the TEXT. Before this, the next
 * step received the first 1500 characters of escaped JSON (found live 2026-10-26: an article reached the image and
 * publish steps cut off mid-sentence inside a JSON string).
 */
function parse(s) { try { return JSON.parse(s) } catch { return null } }

const idLike = /\b[A-Z][A-Z0-9_]{5,}\b|https?:\/\/\S+/

/** The readable text of a task result: the completion text (plus ok tool results that name an id or URL); else the result as is. */
export function taskResultText(result) {
  if (result == null) return ''
  const raw = String(result)
  if (!raw.trim()) return ''
  const o = raw.trimStart().startsWith('{') ? parse(raw) : null
  const value = o && o.completion && typeof o.completion.value === 'string' ? o.completion.value : null
  if (value == null) return raw
  const calls = Array.isArray(o.tool_calls) ? o.tool_calls : []
  const cited = calls
    .filter(c => c && (c.status === 'ok' || c.success === true))
    .map(c => ({ name: c.name || c.tool, text: String(c.result_summary || c.summary || '').trim() }))
    .filter(c => c.text && idLike.test(c.text) && !value.includes(c.text))
    .map(c => `- ${c.name || 'tool'}: ${c.text.slice(0, 300)}`)
  return cited.length ? `${value}\n\nTool results:\n${cited.join('\n')}` : value
}
