/**
 * DEVSUITE-TERMINAL P11: pure logic for the Bastion page's terminal tab.
 *
 * The tab used to open an SSH session to the jump host and type `bastion tui` into it (the Bastion TUI the CLI
 * stream retired in July). It now offers:
 *   Fleet       the Quox CLI fleet-watch app over /terminal/quox-cli/ws?app=fleet-watch
 *   SSH to host owner/admin only, a recorded mode=ssh session to a host from the Bastion registry
 *   Recordings  the shell recordings the user may read, with a read-only replay
 */

export const FLEET_WATCH_APP = 'fleet-watch'

export const FLEET_REFUSED_MESSAGE =
  'Fleet watch runs in the sandboxed Quox CLI terminal. It opens to builders when the sandboxed terminal ships; ' +
  'until then it is for owners and admins.'

export const SSH_ROLES = new Set(['owner', 'admin'])

function wsBase({ protocol, host }) {
  const proto = protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${host}/collector`
}

/** The Quox CLI fleet-watch app. Auth rides the httpOnly cookie on the upgrade; nothing secret goes in the query. */
export function buildFleetWatchWsUrl(loc) {
  return `${wsBase(loc)}/terminal/quox-cli/ws?app=${encodeURIComponent(FLEET_WATCH_APP)}`
}

/** A recorded SSH session to one host from the Bastion registry. */
export function buildSshWsUrl(loc, hostId) {
  return `${wsBase(loc)}/terminal/shell/ws?mode=ssh&host=${encodeURIComponent(String(hostId || ''))}`
}

export function canOpenSsh(role) {
  return SSH_ROLES.has(role)
}

/** A socket that closed before it ever opened was refused at the upgrade (or never reached); either way, no app. */
export function fleetRefused({ everConnected }) {
  return !everConnected
}

export const RECORDINGS_PATH = '/collector/terminal/shell/recordings'

export function recordingPath(id) {
  return `${RECORDINGS_PATH}/${encodeURIComponent(id)}`
}

/** Parse an asciicast v2 file into { header, events }. Malformed lines are skipped; only o and r events are kept. */
export function parseCast(text) {
  const lines = String(text || '').split('\n')
  let header = null
  const events = []
  for (const line of lines) {
    if (!line.trim()) continue
    let v
    try { v = JSON.parse(line) } catch { continue }
    if (!header) {
      if (v && typeof v === 'object' && !Array.isArray(v) && v.version === 2) header = v
      continue
    }
    if (Array.isArray(v) && typeof v[0] === 'number' && (v[1] === 'o' || v[1] === 'r') && typeof v[2] === 'string') {
      events.push([v[0], v[1], v[2]])
    }
  }
  return { header, events }
}

/** Replay delay before an event, idle gaps clamped so a long pause does not stall the replay. */
export function replayDelayMs(prevT, t, speed = 1, maxIdleS = 2) {
  const gap = Math.max(0, Math.min(t - prevT, maxIdleS))
  return (gap * 1000) / (speed > 0 ? speed : 1)
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

export function recordingTitle(r) {
  return r && r.mode === 'ssh' ? `SSH ${r.hostId || '?'}` : 'Local shell'
}
