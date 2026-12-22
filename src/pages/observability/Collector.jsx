/**
 * Observability > Collector (COLLECTOR-RES P4): what the collector is doing
 * right now, READ ONLY. The dashboard face of `quox collector status | jobs`.
 *
 * One GET /api/v1/collector/runtime every 10 s (cookie session via the
 * /collector proxy). The view is decided server-side: the instance operator
 * sees everything (every org's job runs, failing / backing-off / retired jobs,
 * recent blocks, top in-flight requests); an org admin sees the global loop
 * numbers, the boot state and only its own org's runs; a member gets 403.
 *
 * A non-2xx answer is shown as a message with its status and never parsed as
 * data. Nothing on this page writes.
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import { RefreshCw } from 'lucide-react'
import {
  stateTone, stateLabel, fmtMs, fmtSecs, fmtIso, fmtClock,
  jobLabel, outcomeTone, degradedReasons, loopRows, describeHttpError,
} from './collectorFormat'

const RUNTIME_URL = `${window.location.origin}/collector/api/v1/collector/runtime?limit=25`
const POLL_MS = 10000

function Chip({ tone, children }) {
  return <span className={`collector-chip collector-chip--${tone}`}>{children}</span>
}

function Stat({ label, value, tone }) {
  return (
    <div className={`stat-card${tone === 'warn' ? ' stat-card--error' : ''}`}>
      <div className="stat-content">
        <div className={`stat-value${tone === 'warn' ? ' stat-value--danger' : ''}`}>{value}</div>
        <div className="stat-label">{label}</div>
      </div>
    </div>
  )
}

function RunsTable({ runs, showOrg }) {
  if (!runs || !runs.length) {
    return <div className="empty-state">No job runs recorded on this boot yet.</div>
  }
  return (
    <table className="collector-table">
      <thead>
        <tr>
          <th>Started</th>
          <th>Job</th>
          {showOrg && <th>Org</th>}
          <th>Duration</th>
          <th>Outcome</th>
          <th>Error</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((r, i) => (
          <tr key={`${r.name}-${r.started_at}-${i}`}>
            <td className="mono-number">{fmtClock(r.started_at)}</td>
            <td>{r.name}</td>
            {showOrg && <td className="mono-number">{r.org_id || '-'}</td>}
            <td className="mono-number">{fmtMs(r.ms)}</td>
            <td><Chip tone={outcomeTone(r.outcome)}>{r.outcome || '-'}</Chip></td>
            <td className="collector-error-cell">{r.error || ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function JobList({ title, jobs, empty }) {
  return (
    <div className="collector-joblist">
      <h3>{title}</h3>
      {!jobs || !jobs.length ? (
        <div className="collector-muted">{empty}</div>
      ) : (
        <ul>
          {jobs.map((j) => (
            <li key={j.name}>
              <span>{j.name}</span>
              <span className="collector-muted">
                {j.retired ? ' retired' : ''}
                {j.consecutive_failures ? ` ${j.consecutive_failures} consecutive failures` : ''}
                {j.next_allowed_at ? ` next allowed ${fmtClock(j.next_allowed_at)}` : ''}
                {j.last_error ? ` : ${j.last_error}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export default function Collector() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [fetchedAt, setFetchedAt] = useState(null)
  const alive = useRef(true)

  const load = useCallback(async () => {
    setRefreshing(true)
    try {
      const res = await fetch(RUNTIME_URL, { credentials: 'include' })
      if (!res.ok) {
        let body = null
        try { body = await res.json() } catch { body = null }
        if (!alive.current) return
        setError(describeHttpError(res.status, body))
        return
      }
      const json = await res.json()
      if (!alive.current) return
      setData(json)
      setError(null)
      setFetchedAt(Date.now())
    } catch (err) {
      if (!alive.current) return
      setError(`Could not reach the collector: ${err && err.message ? err.message : String(err)}`)
    } finally {
      if (alive.current) { setLoading(false); setRefreshing(false) }
    }
  }, [])

  useEffect(() => {
    alive.current = true
    load()
    const t = setInterval(load, POLL_MS)
    return () => { alive.current = false; clearInterval(t) }
  }, [load])

  if (loading) {
    return <div className="admin-loading">Loading collector runtime...</div>
  }

  const tone = data ? stateTone(data.state) : 'unknown'
  const reasons = degradedReasons(data)
  const isOperator = data && data.view === 'operator'
  const boot = (data && data.boot) || {}
  const loop = (data && data.loop) || {}
  const thresholds = (data && data.thresholds) || {}
  const blocks = (data && data.blocks) || {}
  const requests = (data && data.requests) || {}
  const catchup = (data && data.catchup) || {}
  const jobs = (data && data.jobs) || {}

  return (
    <div className="admin-page collector-page">
      <div className="page-header">
        <div>
          <h1>Collector</h1>
          <p className="page-description">
            What the collector is doing right now. Read only; the same answer as <code>quox collector status</code> and <code>quox collector jobs</code>.
          </p>
        </div>
        <button
          type="button"
          className="btn-secondary"
          onClick={load}
          disabled={refreshing}
          style={{ display: 'flex', alignItems: 'center', gap: 6 }}
        >
          <RefreshCw size={14} className={refreshing ? 'spin' : ''} />
          {refreshing ? 'Refreshing' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div className="error-banner" role="alert">{error}</div>
      )}

      {data && (
        <>
          <section className="section collector-state">
            <div className="collector-state__row">
              <Chip tone={tone}>{stateLabel(data.state)}</Chip>
              <span className="collector-muted">
                view: {data.view || '-'}{data.org_id ? ` (org ${data.org_id})` : ''}
                {' · '}generated {fmtIso(data.generated_at)}
                {fetchedAt ? ` · fetched ${fmtClock(fetchedAt)}` : ''}
              </span>
            </div>
            {data.state === 'degraded' && (
              <ul className="collector-reasons">
                {reasons.length ? reasons.map((r) => <li key={r}>{r}</li>) : <li>degraded, no reason reported</li>}
              </ul>
            )}
          </section>

          <div className="stats-grid">
            <Stat label="loop p99, last minute" value={fmtMs(loop.p99_ms)} tone={loop.p99_ms != null && thresholds.degraded_p99_ms != null && loop.p99_ms > thresholds.degraded_p99_ms ? 'warn' : 'ok'} />
            <Stat label="blocks over 1 s, last hour" value={blocks.last_hour == null ? '-' : String(blocks.last_hour)} tone={blocks.last_hour > 0 ? 'warn' : 'ok'} />
            <Stat label="requests in flight" value={requests.in_flight == null ? '-' : String(requests.in_flight)} />
            <Stat label="parked long-polls" value={requests.waiting_long_poll == null ? '-' : String(requests.waiting_long_poll)} />
            <Stat label="catch-up pending" value={catchup.pending == null ? '-' : String(catchup.pending)} tone={catchup.pending > 0 ? 'busy' : 'ok'} />
            <Stat label="time to serving" value={fmtSecs(boot.time_to_serving_ms)} />
          </div>

          <section className="section">
            <h2 className="section-title">Event loop lag</h2>
            <table className="collector-table collector-table--compact">
              <thead>
                <tr><th>Window</th><th>p50</th><th>p99</th><th>max</th><th>samples</th></tr>
              </thead>
              <tbody>
                {loopRows(loop).map((row) => (
                  <tr key={row.window}>
                    <td>{row.window}</td>
                    <td className="mono-number">{row.p50}</td>
                    <td className="mono-number">{row.p99}</td>
                    <td className="mono-number">{row.max}</td>
                    <td className="mono-number">{row.samples}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="collector-muted">
              serving when p99 stays under {fmtMs(thresholds.serving_p99_ms)} for {fmtSecs(thresholds.serving_sustain_ms)};
              degraded when the last minute's p99 is over {fmtMs(thresholds.degraded_p99_ms)}.
              Blocks since boot: {blocks.total_since_boot == null ? '-' : blocks.total_since_boot}
              {blocks.warn_ms != null ? ` (a block is a stall over ${fmtMs(blocks.warn_ms)})` : ''}.
            </div>
          </section>

          <section className="section">
            <h2 className="section-title">Boot</h2>
            <div className="detail-section">
              <div className="detail-row"><span className="detail-label">started</span><span className="detail-value detail-value--mono">{fmtIso(boot.started_at)}</span></div>
              <div className="detail-row"><span className="detail-label">listening</span><span className="detail-value detail-value--mono">{fmtIso(boot.listening_at)}</span></div>
              <div className="detail-row"><span className="detail-label">serving</span><span className="detail-value detail-value--mono">{fmtIso(boot.serving_at)}</span></div>
              <div className="detail-row"><span className="detail-label">time to serving</span><span className="detail-value detail-value--mono">{fmtSecs(boot.time_to_serving_ms)}</span></div>
            </div>
          </section>

          <section className="section">
            <h2 className="section-title">Jobs</h2>
            <div className="detail-row">
              <span className="detail-label">running now</span>
              <span className="detail-value detail-value--mono">{jobLabel(data.running_job)}</span>
            </div>
            <RunsTable runs={data.runs} showOrg={!!isOperator} />
          </section>

          {isOperator && (
            <section className="section">
              <h2 className="section-title">Job health (operator view)</h2>
              <JobList title="Failing" jobs={jobs.failing} empty="No job has a consecutive failure." />
              <JobList title="Backing off" jobs={jobs.backing_off} empty="No job is backing off." />
              <JobList title="Retired" jobs={jobs.retired} empty="No job is retired." />
              {Array.isArray(requests.top_in_flight) && requests.top_in_flight.length > 0 && (
                <div className="collector-joblist">
                  <h3>Longest in-flight requests</h3>
                  <ul>
                    {requests.top_in_flight.map((r, i) => (
                      <li key={`${r.route || r.path || i}`}>
                        <span>{r.method ? `${r.method} ` : ''}{r.route || r.path || '-'}</span>
                        <span className="collector-muted">{r.age_ms != null ? ` ${fmtMs(r.age_ms)}` : ''}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  )
}
