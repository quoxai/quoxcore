/**
 * Coverage tab (WAZ-5): Bastion fleet hosts against Wazuh agents.
 * Same route and sections as `quox wazuh coverage`. A source that could not be read
 * is shown as unknown, never as zero.
 */

import { useState, useEffect, useCallback } from 'react'
import { getCoverage } from '../../services/wazuhClient'
import { agoText } from '../../services/wazuhFormat'
import { WzIcon } from './WazuhIcons'
import { WzLoading, WzError } from './WazuhStates'

const num = (v) => (v === null || v === undefined ? 'unknown' : v)

function Section({ title, list, cols, row, empty }) {
  return (
    <div className="qx-card qx-card--compact">
      <div className="qx-section-title">
        {title}
        <span className="qx-pill qx-pill--ghost qx-pill--sm" style={{ marginLeft: 8 }}>{Array.isArray(list) ? list.length : '?'}</span>
      </div>
      {Array.isArray(list) && list.length > 0 ? (
        <table className="qx-table qx-table--dense">
          <thead><tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr></thead>
          <tbody>{list.map((x, i) => <tr key={i}>{row(x).map((v, j) => <td key={j}>{v}</td>)}</tr>)}</tbody>
        </table>
      ) : (
        <p style={{ margin: 0 }}>{empty}</p>
      )}
    </div>
  )
}

export default function WazuhCoverageTab() {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setData(await getCoverage())
    } catch (err) {
      setError(err)
      setData(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const s = data?.summary

  return (
    <div className="qx-stack">
      <div className="qx-row qx-row--apart">
        <span>{s ? (s.covered === null || s.covered === undefined ? 'Fleet unknown' : `${s.covered} of ${s.fleet_hosts} fleet hosts covered`) : ''}</span>
        <button type="button" className="qx-btn qx-btn--sm" onClick={load} disabled={loading}>
          <WzIcon name="refresh" /> Refresh
        </button>
      </div>

      {loading && <WzLoading label="Comparing fleet hosts with Wazuh agents" />}
      <WzError error={error} onRetry={load} />

      {s && (
        <>
          <div className="qx-grid-3">
            <div className="qx-stat"><span className="qx-stat__value">{num(s.fleet_hosts)}</span><span className="qx-stat__label">Fleet hosts</span></div>
            <div className="qx-stat"><span className="qx-stat__value">{s.wazuh_agents}</span><span className="qx-stat__label">Wazuh agents</span></div>
            <div className="qx-stat"><span className="qx-stat__value">{num(s.covered)}</span><span className="qx-stat__label">Covered</span></div>
            <div className="qx-stat"><span className="qx-stat__value">{num(s.missing_agent)}</span><span className="qx-stat__label">Missing agent</span></div>
            <div className="qx-stat"><span className="qx-stat__value">{s.disconnected}</span><span className="qx-stat__label">Disconnected</span></div>
            <div className="qx-stat"><span className="qx-stat__value">{num(s.no_vuln_inventory)}</span><span className="qx-stat__label">No vulnerability inventory</span></div>
          </div>

          {data.fleet_error && (
            <div className="qx-banner qx-banner--warn">Fleet list could not be read ({data.fleet_error}); fleet-side numbers are unknown, not zero.</div>
          )}
          {data.vuln_error && (
            <div className="qx-banner qx-banner--warn">Vulnerability inventory could not be read ({data.vuln_error}); that section is unknown, not empty.</div>
          )}

          <Section title="Fleet hosts with no Wazuh agent" list={data.fleet_error ? null : data.missing_agent} cols={['Host', 'IP']}
            row={(h) => [h.host || '-', h.ip || '-']} empty={data.fleet_error ? 'Unknown: the fleet list could not be read.' : 'Every fleet host has an agent.'} />
          <Section title="Disconnected Wazuh agents" list={data.disconnected} cols={['ID', 'Name', 'Last seen']}
            row={(a) => [a.id, a.name, a.last_seen ? agoText(a.last_seen) : 'never']} empty="No disconnected agents." />
          <Section title="Agents with no vulnerability inventory" list={data.vuln_error ? null : data.no_vuln_inventory} cols={['ID', 'Name']}
            row={(a) => [a.id, a.name]} empty={data.vuln_error ? 'Unknown: the vulnerability inventory could not be read.' : 'Every agent has a vulnerability inventory.'} />
          {Array.isArray(data.unknown_to_fleet) && data.unknown_to_fleet.length > 0 && (
            <Section title="Wazuh agents unknown to fleet" list={data.unknown_to_fleet} cols={['ID', 'Name', 'IP']}
              row={(a) => [a.id, a.name, a.ip || '-']} empty="" />
          )}
        </>
      )}
    </div>
  )
}
