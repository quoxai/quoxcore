/**
 * DevboxUsageCard: DEVSUITE-TERMINAL P12 item 7. Mirrors Metron (5h block usage, whether subagents are blocked) and
 * Precompacticus (context pressure per session) in the Dev Suite Sessions tab: the same data `quox devbox usage`
 * reads (GET /api/v1/devbox/usage). Owner of the instance operator org only; for anyone else the collector refuses
 * and the card renders nothing. Read-only, polls while the tab is visible.
 */
import { useDevboxFeed, devboxErrorText, isDevboxRefusal, utcStamp } from '../../lib/useDevboxFeed'

const GaugeIcon = (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d="M4 16a8 8 0 1 1 16 0" strokeLinecap="round" />
    <path d="M12 16l4-5" strokeLinecap="round" />
  </svg>
)

function MetronLine({ m }) {
  if (!m || m.present === false) return <div data-testid="usage-metron-absent">Metron: no state on this box (metron has not run).</div>
  if (m.error) return <div data-testid="usage-metron-error">Metron: state could not be read ({m.error}).</div>
  const b = m.block || {}
  const sb = m.subagent_block || {}
  return (
    <div className="qx-row qx-row--tight" style={{ flexWrap: 'wrap', alignItems: 'center' }} data-testid="usage-metron">
      <span>5h block</span>
      <span className={`qx-pill qx-pill--sm ${b.calibrated ? (b.pct >= 85 ? 'qx-pill--warn' : 'qx-pill--info') : 'qx-pill--ghost'}`} data-testid="usage-block-pct">
        {b.calibrated ? `${b.pct}% of last limit${b.limit_is_lower_bound ? ' (lower bound)' : ''}` : 'uncalibrated'}
      </span>
      <span style={{ fontSize: 13 }}>resets {utcStamp(b.resets_at)}{b.ended ? ' (block over)' : ''}</span>
      <span
        className={`qx-pill qx-pill--sm ${sb.on ? 'qx-pill--danger' : 'qx-pill--online'}`}
        data-testid="usage-subagents"
        data-on={sb.on ? 'true' : 'false'}
      >
        {sb.on ? `Subagents blocked (${sb.reason === 'limit_hit' ? 'limit hit' : 'cooldown'}) until ${utcStamp(sb.until)}` : 'Subagents allowed'}
      </span>
    </div>
  )
}

function PressureRows({ p }) {
  if (!p || p.present === false) return <div data-testid="usage-pc-absent">Precompacticus: no session state on this box.</div>
  const sessions = p.sessions || []
  if (!sessions.length) return <div data-testid="usage-pc-empty">Precompacticus: no sessions recorded yet.</div>
  return (
    <table className="qx-table qx-table--dense" data-testid="usage-pc-table">
      <thead><tr><th>Session</th><th>Context</th><th>Snapshot</th><th>Updated</th></tr></thead>
      <tbody>
        {sessions.map((s) => {
          const tone = s.pct == null ? 'qx-pill--ghost' : s.pct >= p.snap_pct ? 'qx-pill--danger' : s.pct >= p.warn_pct ? 'qx-pill--warn' : 'qx-pill--online'
          return (
            <tr key={s.session} data-testid="usage-pc-row">
              <td><code className="qx-code">{s.session}</code></td>
              <td><span className={`qx-pill qx-pill--xs ${tone}`}>{s.pct == null ? '?' : `${s.pct}%`}</span></td>
              <td>{s.snapshotted ? 'saved' : '-'}</td>
              <td>{utcStamp(s.updated_at, { date: true })}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

export default function DevboxUsageCard({ intervalMs = 30000 }) {
  const { data, error, loading } = useDevboxFeed('/api/v1/devbox/usage', intervalMs)
  if (loading || isDevboxRefusal(error)) return null
  return (
    <div className="qx-card" data-testid="devbox-usage" style={{ marginBottom: 16, minWidth: 0 }}>
      <div className="qx-row qx-row--tight" style={{ alignItems: 'center', marginBottom: 12 }}>
        {GaugeIcon}
        <h3 style={{ margin: 0 }}>Usage</h3>
        {data?.precompacticus?.present && (
          <span style={{ fontSize: 12 }}>warn {data.precompacticus.warn_pct}% · snapshot {data.precompacticus.snap_pct}%</span>
        )}
      </div>
      {error && (
        <div className="qx-empty" data-testid="devbox-usage-error">
          <div className="qx-empty__title">Usage unavailable</div>
          <div className="qx-empty__body">{devboxErrorText(error)}</div>
        </div>
      )}
      {data && (
        <div className="qx-stack" style={{ gap: 12, minWidth: 0 }}>
          <MetronLine m={data.metron} />
          <PressureRows p={data.precompacticus} />
        </div>
      )}
    </div>
  )
}
