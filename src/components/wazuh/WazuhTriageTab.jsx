/**
 * Triage tab (WAZ-5 + P7 context): alerts grouped by rule, computed by the indexer.
 * Same route and columns as `quox wazuh triage [--since --level --limit]`.
 */

import { useState, useEffect, useCallback } from 'react'
import { getTriage } from '../../services/wazuhClient'
import { agoText, levelSeverity } from '../../services/wazuhFormat'
import { WzIcon } from './WazuhIcons'
import { WzLoading, WzError, WzEmpty } from './WazuhStates'
import { ContextFlags } from './WazuhIncidentsTab'

const WINDOWS = ['1h', '24h', '7d', '30d']
const LEVELS = [3, 5, 7, 10, 12]

export default function WazuhTriageTab() {
  const [since, setSince] = useState('24h')
  const [level, setLevel] = useState(7)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setData(await getTriage({ since, level, limit: 20 }))
    } catch (err) {
      setError(err)
      setData(null)
    } finally {
      setLoading(false)
    }
  }, [since, level])

  useEffect(() => { load() }, [load])

  const groups = data?.groups || []
  const withCtx = groups.some((g) => g.context)

  return (
    <div className="qx-stack">
      <div className="qx-row qx-row--apart qx-row--wrap">
        <div className="qx-row qx-row--wrap">
          <select className="qx-select" value={since} onChange={(e) => setSince(e.target.value)} aria-label="Window">
            {WINDOWS.map((w) => <option key={w} value={w}>Last {w}</option>)}
          </select>
          <select className="qx-select" value={level} onChange={(e) => setLevel(Number(e.target.value))} aria-label="Minimum level">
            {LEVELS.map((l) => <option key={l} value={l}>Level {l}+</option>)}
          </select>
        </div>
        <div className="qx-row qx-row--tight">
          {data && <span>{groups.length} rule group{groups.length === 1 ? '' : 's'}, {data.total_alerts ?? 0} alert{data.total_alerts === 1 ? '' : 's'} (level {data.min_level}+, last {data.window})</span>}
          <button type="button" className="qx-btn qx-btn--sm" onClick={load} disabled={loading}>
            <WzIcon name="refresh" /> Refresh
          </button>
        </div>
      </div>

      {loading && <WzLoading label="Grouping alerts by rule" />}
      <WzError error={error} onRetry={load} />

      {!loading && !error && data && groups.length === 0 && (
        <WzEmpty icon="✓" title="No alert groups in this window" body={`No alerts at level ${data.min_level}+ in the last ${data.window}.`} />
      )}

      {!error && groups.length > 0 && (
        <table className="qx-table">
          <thead>
            <tr>
              <th>Level</th><th>Count</th><th>Rule</th><th>MITRE</th><th>Agents</th><th>Last seen</th>
              {withCtx && <th>Context</th>}
              <th>Description</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.rule_id}>
                <td><span className={`qx-severity qx-severity--${levelSeverity(g.level)}`}>{g.level ?? '-'}</span></td>
                <td>{g.count}</td>
                <td><code className="qx-code">{g.rule_id}</code></td>
                <td>{((g.mitre && g.mitre.ids) || []).join(', ') || '-'}</td>
                <td>{(g.agents || []).slice(0, 3).map((a) => `${a.name} (${a.count})`).join(', ') || '-'}</td>
                <td title={g.last_seen || ''}>{agoText(g.last_seen)}</td>
                {withCtx && <td><ContextFlags context={g.context} /></td>}
                <td>{g.description || '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
