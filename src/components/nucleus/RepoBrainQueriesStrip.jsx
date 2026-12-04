/**
 * RepoBrainQueriesStrip: DEVSUITE-TERMINAL P12 item 6. A live "Queries" strip on /nucleus mirroring the terminal's
 * RepoBrain feed (`quox devbox repobrain-feed`, GET /api/v1/devbox/repobrain-feed). Owner of the instance operator
 * org only; for anyone else the collector refuses and the strip renders nothing (a customer never sees a dev-box card). Read-only, polls while the tab is visible.
 * Columns: time, target, query, hits, cache, ms, error. Fields the feed does not record show as a dash.
 */
import { useDevboxFeed, devboxErrorText, isDevboxRefusal, utcStamp } from '../../lib/useDevboxFeed'

const FeedIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
    <path d="M4 6h16M4 12h10M4 18h6" strokeLinecap="round" />
  </svg>
)

const dash = (v) => (v == null ? '-' : v)

export default function RepoBrainQueriesStrip({ limit = 20, intervalMs = 15000 }) {
  const { data, error, loading } = useDevboxFeed(`/api/v1/devbox/repobrain-feed?limit=${limit}`, intervalMs)
  const entries = data?.entries || []
  const errors = entries.filter((e) => e.error).length
  // Nothing until the first answer, and nothing on a refusal: a non-owner never sees a dev-box card flash up.
  if (loading || isDevboxRefusal(error)) return null

  return (
    <div className="qx-card qx-card--compact" data-testid="rb-queries" style={{ marginTop: 16, minWidth: 0 }}>
      <div className="qx-row qx-row--apart" style={{ marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
        <div className="qx-row qx-row--tight" style={{ alignItems: 'center' }}>
          {FeedIcon}
          <strong>Queries</strong>
          <span className="qx-pill qx-pill--ghost qx-pill--xs">live</span>
        </div>
        {data && data.present && (
          <span className="qx-row qx-row--tight" data-testid="rb-queries-summary">
            <span className="qx-pill qx-pill--info qx-pill--xs">{entries.length} recent</span>
            {errors > 0 && <span className="qx-pill qx-pill--danger qx-pill--xs">{errors} errors</span>}
          </span>
        )}
      </div>

      {error && (
        <div style={{ fontSize: 13 }} data-testid="rb-queries-error" data-code={error.code || ''}>{devboxErrorText(error)}</div>
      )}

      {data && !data.present && (
        <div style={{ fontSize: 13 }} data-testid="rb-queries-absent">No RepoBrain feed on this box yet: the repobrain-feed inbox does not exist.</div>
      )}

      {data && data.present && entries.length === 0 && (
        <div style={{ fontSize: 13 }} data-testid="rb-queries-empty">No RepoBrain queries in the feed yet.</div>
      )}

      {data && data.present && entries.length > 0 && (
        <div style={{ maxHeight: 220, overflowY: 'auto', minHeight: 0 }}>
          <table className="qx-table qx-table--dense" data-testid="rb-queries-table">
            <thead>
              <tr><th>Time</th><th>Target</th><th>Query</th><th>Hits</th><th>Cache</th><th>ms</th><th>Status</th></tr>
            </thead>
            <tbody>
              {entries.map((e, i) => (
                <tr key={e.id || i} data-testid="rb-queries-row" data-error={e.error ? 'true' : 'false'}>
                  <td>{utcStamp(e.ts)}</td>
                  <td><code className="qx-code">{dash(e.target)}</code></td>
                  <td style={{ overflowWrap: 'anywhere' }}>{dash(e.query)}</td>
                  <td>{dash(e.hits)}</td>
                  <td>{e.cache_hit == null ? '-' : e.cache_hit ? 'hit' : 'miss'}</td>
                  <td>{dash(e.ms)}</td>
                  <td>{e.error
                    ? <span className="qx-pill qx-pill--danger qx-pill--xs">{e.error}</span>
                    : dash(e.status)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data && data.present && data.note && (
        <div style={{ fontSize: 12, marginTop: 6 }} data-testid="rb-queries-note">{data.note}</div>
      )}
    </div>
  )
}
