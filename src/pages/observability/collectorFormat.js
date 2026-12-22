/**
 * Pure formatters for the Observability > Collector page (COLLECTOR-RES P4).
 *
 * They mirror `quox collector status | jobs` (quox-dashboard-cli
 * cli/lib/commands/collector.js) so the dashboard and the CLI say the same
 * thing about the same GET /api/v1/collector/runtime answer. No fetching, no
 * React: this module is unit-tested on its own.
 */

/** Boot state -> chip tone, same mapping as the CLI's STATE_STATUS. */
export const STATE_TONE = {
  serving: 'ok',
  catching_up: 'busy',
  booting: 'busy',
  degraded: 'warn',
}

export function stateTone(state) {
  return STATE_TONE[state] || 'unknown'
}

export function stateLabel(state) {
  switch (state) {
    case 'serving': return 'Serving'
    case 'catching_up': return 'Catching up'
    case 'booting': return 'Booting'
    case 'degraded': return 'Degraded'
    default: return state ? String(state) : 'Unknown'
  }
}

/** Milliseconds -> "123 ms", "-" when unknown. */
export function fmtMs(v) {
  if (v == null || Number.isNaN(Number(v))) return '-'
  return `${Math.round(Number(v))} ms`
}

/** Milliseconds -> "4.2 s", "-" when unknown. */
export function fmtSecs(ms) {
  if (ms == null || Number.isNaN(Number(ms))) return '-'
  return `${(Number(ms) / 1000).toFixed(1)} s`
}

/** Epoch ms -> ISO time, "-" when unknown. */
export function fmtIso(ms) {
  if (ms == null || Number.isNaN(Number(ms))) return '-'
  const d = new Date(Number(ms))
  return Number.isNaN(d.getTime()) ? '-' : d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, 'Z')
}

/** Epoch ms -> short "12:34:56Z" for table rows. */
export function fmtClock(ms) {
  if (ms == null || Number.isNaN(Number(ms))) return '-'
  const d = new Date(Number(ms))
  return Number.isNaN(d.getTime()) ? '-' : d.toISOString().slice(11, 19) + 'Z'
}

/** The running job, as the CLI prints it (another org's job stays anonymous). */
export function jobLabel(j) {
  if (!j) return 'none'
  if (j.other_org) return `a job for another organisation (${j.age_ms ?? '?'} ms)`
  const org = j.org_id || j.org
  return `${j.name}${org ? ` org=${org}` : ''} (${j.age_ms ?? '?'} ms)`
}

/** Run outcome -> chip tone. */
export function outcomeTone(outcome) {
  switch (outcome) {
    case 'ok': return 'ok'
    case 'skipped': return 'muted'
    case 'error': return 'warn'
    case 'timeout': return 'warn'
    default: return 'muted'
  }
}

/**
 * One human line per degraded reason, or the reason the state is not
 * degraded. The server already writes reasons in plain words; this only
 * guards the shapes (missing array, non-string entries).
 */
export function degradedReasons(data) {
  const list = data && Array.isArray(data.degraded_reasons) ? data.degraded_reasons : []
  return list.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim())
}

/**
 * Loop lag rows for the 1m / 5m / 60m windows. The route puts the 1 minute
 * numbers at loop.p50_ms etc and every window under loop.windows; a missing
 * window renders as dashes, never as zero.
 */
export function loopRows(loop) {
  const w = (loop && loop.windows) || {}
  return ['1m', '5m', '60m'].map((key) => {
    const win = w[key] || (key === '1m' && loop ? { p50_ms: loop.p50_ms, p99_ms: loop.p99_ms, max_ms: loop.max_ms, samples: loop.samples } : null) || {}
    return {
      window: key,
      p50: fmtMs(win.p50_ms),
      p99: fmtMs(win.p99_ms),
      max: fmtMs(win.max_ms),
      samples: win.samples == null ? '-' : String(win.samples),
    }
  })
}

/**
 * Error text for a non-2xx answer. An error body is not data: the page shows
 * the status and the server's own `error` or `message` and renders nothing
 * else from that answer.
 */
export function describeHttpError(status, body) {
  const detail = (body && (body.message || body.error)) || ''
  if (status === 401) return `Not signed in (HTTP 401)${detail ? `: ${detail}` : ''}`
  if (status === 403) return `The collector runtime is readable by an org admin or the instance operator (HTTP 403)${detail ? `: ${detail}` : ''}`
  return `GET /api/v1/collector/runtime failed with HTTP ${status}${detail ? `: ${detail}` : ''}`
}
