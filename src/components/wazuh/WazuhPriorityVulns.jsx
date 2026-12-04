/**
 * Exploit priority section (WAZ P5) inside the Vulnerabilities tab: CVEs ranked by
 * CISA KEV, then EPSS, then CVSS, then hosts. Same route and columns as
 * `quox wazuh vulns --priority [--kev-only --agent]`. A full-fleet ranking can take
 * minutes, so the read allows the CLI's 180 s and only runs when asked.
 */

import { useState } from 'react'
import { getVulnPriority } from '../../services/wazuhClient'
import { formatEpss, kevLabel, priorityFeedWarnings, priorityTruncationNote, priorityCoverageLine } from '../../services/wazuhFormat'
import { WzIcon } from './WazuhIcons'
import { WzLoading, WzError, WzEmpty } from './WazuhStates'

export default function WazuhPriorityVulns({ agents }) {
  const [agent, setAgent] = useState('')
  const [kevOnly, setKevOnly] = useState(false)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  const agentList = agents?.data?.affected_items || []

  async function run() {
    setLoading(true)
    setError(null)
    try {
      setData(await getVulnPriority({ limit: 20, kevOnly, agent: agent || undefined }))
    } catch (err) {
      setError(err)
      setData(null)
    } finally {
      setLoading(false)
    }
  }

  const sm = data?.summary
  const warnings = sm ? priorityFeedWarnings(sm) : []
  const trunc = data ? priorityTruncationNote(data.coverage) : null

  return (
    <div className="qx-card qx-card--compact qx-stack">
      <div className="qx-section-title">Exploit priority</div>
      <p style={{ margin: 0 }}>
        Ranks CVEs by real exploit risk: listed in CISA KEV first (known ransomware use first), then EPSS, then CVSS, then hosts affected.
      </p>
      <div className="qx-row qx-row--wrap" style={{ alignItems: 'flex-end' }}>
        <div className="qx-field" style={{ flex: 1, minWidth: 200 }}>
          <label className="qx-field__label">Scope</label>
          <select className="qx-select" value={agent} onChange={(e) => setAgent(e.target.value)} disabled={loading}>
            <option value="">Whole fleet</option>
            {agentList.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.id})</option>)}
          </select>
        </div>
        <label className="qx-row qx-row--tight" style={{ cursor: 'pointer', paddingBottom: 8 }}>
          <input type="checkbox" className="qx-checkbox" checked={kevOnly} onChange={(e) => setKevOnly(e.target.checked)} disabled={loading} />
          CISA KEV only
        </label>
        <button type="button" className="qx-btn qx-btn--sm qx-btn--primary" onClick={run} disabled={loading}>
          <WzIcon name="bolt" /> {loading ? 'Ranking…' : data ? 'Rank again' : 'Rank CVEs'}
        </button>
      </div>

      {loading && <WzLoading label="Ranking CVEs" detail="Two indexer passes plus the CISA KEV and EPSS feeds; a full fleet can take up to 3 minutes." />}
      <WzError error={error} onRetry={run} />

      {data && !loading && (
        <>
          <div className="qx-row qx-row--wrap">
            <span className={`qx-pill qx-pill--sm ${sm.in_kev > 0 ? 'qx-pill--critical' : 'qx-pill--online'}`}>{sm.cves} CVEs</span>
            <span className="qx-pill qx-pill--sm qx-pill--ghost">{sm.in_kev} in CISA KEV</span>
            <span className="qx-pill qx-pill--sm qx-pill--ghost">{sm.epss_over_0_1} with EPSS over 0.1</span>
          </div>
          <div style={{ fontSize: 12 }}>Coverage: {priorityCoverageLine(data.coverage)}</div>
          {warnings.map((w) => <div key={w} className="qx-banner qx-banner--warn">{w}</div>)}
          {trunc && <div className="qx-banner qx-banner--warn">{trunc}</div>}

          {data.items.length === 0 ? (
            <WzEmpty icon="✓" title={kevOnly ? 'No CVEs in CISA KEV' : 'No vulnerabilities'} />
          ) : (
            <table className="qx-table">
              <thead>
                <tr><th>Rank</th><th>CVE</th><th>Severity</th><th>CVSS</th><th>EPSS</th><th>KEV</th><th>Hosts</th><th>Package</th><th>Why</th></tr>
              </thead>
              <tbody>
                {data.items.map((it, i) => (
                  <tr key={it.cve}>
                    <td>{i + 1}</td>
                    <td><code className="qx-code">{it.cve}</code></td>
                    <td>{it.severity ? <span className={`qx-severity qx-severity--${String(it.severity).toLowerCase()}`}>{it.severity}</span> : '-'}</td>
                    <td>{it.cvss ?? '-'}</td>
                    <td>{formatEpss(it.epss)}</td>
                    <td>{it.kev ? <span className={`qx-pill qx-pill--xs ${it.kev.knownRansomwareCampaignUse ? 'qx-pill--danger' : 'qx-pill--critical'}`}>{kevLabel(it.kev)}</span> : 'no'}</td>
                    <td>{it.agents_affected}</td>
                    <td>{(it.packages || []).slice(0, 2).join(', ') || '-'}</td>
                    <td style={{ fontSize: 12, maxWidth: 320 }}>{it.why || '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  )
}
