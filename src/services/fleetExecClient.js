/**
 * Governed fleet command for the dashboard.
 *
 * Same collector route and body as `quox fleet exec --tool ssh_exec --host <h>` (cli/lib/commands/fleet.js):
 * POST /collector/api/v1/tools/execute with tool_name ssh_exec. The collector applies policy and the
 * approval gate, and any Bastion grant is minted server-side. The browser never builds or signs a quoxagent
 * job (an unsigned job is rejected by every correctly configured agent).
 */

const TOOLS_EXECUTE = '/collector/api/v1/tools/execute'

function pendingIdOf(data) {
  if (!data || typeof data !== 'object') return null
  const r = data.result && typeof data.result === 'object' ? data.result : null
  const pending = data.pending === true || (r && r.pending === true)
  if (!pending) return null
  return data.approvalId || (data._approval && data._approval.id)
    || (r && (r.approvalId || (r._approval && r._approval.id))) || 'pending'
}

/**
 * Run one command on one fleet host through the governed path.
 * @param {Object} args
 * @param {string} args.hostId
 * @param {string} args.command
 * @param {string} [args.reason] - shown on the approval card if the call is held
 * @returns {Promise<{ ok: boolean, pending: boolean, approvalId: string|null, result: object|null, error: string|null }>}
 */
export async function runFleetCommand({ hostId, command, reason } = {}) {
  if (!hostId || typeof hostId !== 'string') throw new Error('A host is required')
  if (!command || typeof command !== 'string' || !command.trim()) throw new Error('A command is required')

  const res = await fetch(TOOLS_EXECUTE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      tool_name: 'ssh_exec',
      input: { host: hostId, command },
      reason: reason || `Run Command from the fleet panel on ${hostId}`,
    }),
  })
  const data = await res.json().catch(() => null)

  const approvalId = pendingIdOf(data)
  if (approvalId) {
    const r = data.result && typeof data.result === 'object' ? data.result : data
    return { ok: false, pending: true, approvalId, result: r, error: null }
  }
  if (!res.ok) {
    const why = (data && (data.error || data.message)) || 'no error body'
    throw new Error(`Run command failed: HTTP ${res.status}: ${why}`)
  }
  const result = data && data.result !== undefined ? data.result : data
  const failed = (data && data.success === false) || (result && typeof result === 'object' && result.success === false)
  const error = failed ? ((result && result.error) || (data && data.error) || 'the command failed') : null
  return { ok: !failed, pending: false, approvalId: null, result: result && typeof result === 'object' ? result : { output: result }, error }
}
