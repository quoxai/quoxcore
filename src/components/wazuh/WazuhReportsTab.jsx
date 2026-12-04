/**
 * Reports tab (WAZ P5): signed, offline-verifiable Wazuh posture reports.
 * Same routes and words as `quox wazuh report generate|list|show|verify`.
 * The download is the exact bundle `report show --out` writes, so
 * `quox wazuh report verify <file> --public-key <ward key>` checks it offline.
 */

import { useState, useEffect, useCallback } from 'react'
import { listReports, generateReport, getReport, verifyReport } from '../../services/wazuhClient'
import { reportSectionRows, reportBundle, verifyVerdictLine, formatEpss, kevLabel } from '../../services/wazuhFormat'
import { WzIcon } from './WazuhIcons'
import { WzLoading, WzError, WzEmpty } from './WazuhStates'

function downloadBundle(d) {
  const blob = new Blob([`${JSON.stringify(reportBundle(d), null, 2)}\n`], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `wazuh-posture-${d.report_id}.json`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function ReportView({ d }) {
  const r = d.report || {}
  const rows = reportSectionRows(r)
  const v = r.sections?.vulnerabilities
  const unavailable = r.sections_unavailable || []
  return (
    <div className="qx-stack">
      <div className="qx-kv">
        <div className="qx-stat-row"><span>Report</span><span><code className="qx-code">{d.report_id}</code></span></div>
        <div className="qx-stat-row"><span>sha256</span><span style={{ wordBreak: 'break-all' }}><code className="qx-code">{d.report_sha256}</code></span></div>
        <div className="qx-stat-row"><span>Scope</span><span>{r.scope}</span></div>
        <div className="qx-stat-row"><span>Manager</span><span>{r.wazuh_manager || 'unknown'}</span></div>
        <div className="qx-stat-row"><span>Generated</span><span>{r.generated_at}</span></div>
      </div>
      {unavailable.length > 0 && (
        <div className="qx-banner qx-banner--warn">{unavailable.length} section{unavailable.length === 1 ? '' : 's'} unavailable: {unavailable.join(', ')}. Unavailable is not zero.</div>
      )}
      <table className="qx-table qx-table--dense">
        <thead><tr><th>Section</th><th>Source</th><th>Summary</th></tr></thead>
        <tbody>
          {rows.map(([name, st, text]) => (
            <tr key={name}>
              <td>{name}</td>
              <td><span className={`qx-pill qx-pill--xs ${st === 'unavailable' ? 'qx-pill--critical' : 'qx-pill--online'}`}>{st}</span></td>
              <td>{text}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {v && v.status !== 'unavailable' && Array.isArray(v.items) && v.items.length > 0 && (
        <>
          <div className="qx-section-title">Top CVEs</div>
          <table className="qx-table qx-table--dense">
            <thead><tr><th>CVE</th><th>KEV</th><th>EPSS</th><th>CVSS</th><th>Hosts</th></tr></thead>
            <tbody>
              {v.items.map((it) => (
                <tr key={it.cve}>
                  <td><code className="qx-code">{it.cve}</code></td>
                  <td>{kevLabel(it.kev, it.kev_ransomware)}</td>
                  <td>{formatEpss(it.epss)}</td>
                  <td>{it.cvss ?? '-'}</td>
                  <td>{it.agents_affected ?? '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {Array.isArray(r.not_included) && r.not_included.length > 0 && (
        <p style={{ margin: 0 }}>Not included: {r.not_included.map((n) => `${n.section} (${n.reason})`).join('; ')}</p>
      )}
      {Array.isArray(r.cannot_establish) && r.cannot_establish.length > 0 && (
        <div>
          <div className="qx-section-title">Cannot establish</div>
          <ul style={{ margin: 0, paddingLeft: 20 }}>{r.cannot_establish.map((x) => <li key={x}>{x}</li>)}</ul>
        </div>
      )}
    </div>
  )
}

export default function WazuhReportsTab({ agents }) {
  const [reports, setReports] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [agent, setAgent] = useState('')
  const [generating, setGenerating] = useState(false)
  const [genError, setGenError] = useState(null)
  const [generated, setGenerated] = useState(null)
  const [shown, setShown] = useState(null) // { id, data, loading, error }
  const [verdicts, setVerdicts] = useState({}) // id -> { loading, data, error }

  const agentList = agents?.data?.affected_items || []

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setReports((await listReports()).reports)
    } catch (err) {
      setError(err)
      setReports(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  async function generate() {
    setGenerating(true)
    setGenError(null)
    setGenerated(null)
    try {
      const d = await generateReport({ agent: agent || undefined })
      setGenerated(d)
      load()
    } catch (err) {
      setGenError(err)
    } finally {
      setGenerating(false)
    }
  }

  async function show(id) {
    setShown({ id, loading: true })
    try {
      setShown({ id, data: await getReport(id) })
    } catch (err) {
      setShown({ id, error: err })
    }
  }

  async function verify(id) {
    setVerdicts((v) => ({ ...v, [id]: { loading: true } }))
    try {
      const data = await verifyReport(id)
      setVerdicts((v) => ({ ...v, [id]: { data } }))
    } catch (err) {
      setVerdicts((v) => ({ ...v, [id]: { error: err } }))
    }
  }

  async function download(id) {
    try {
      const d = shown?.id === id && shown.data ? shown.data : await getReport(id)
      downloadBundle(d)
    } catch (err) {
      setVerdicts((v) => ({ ...v, [id]: { error: err } }))
    }
  }

  return (
    <div className="qx-stack">
      <div className="qx-card qx-card--compact qx-stack">
        <div className="qx-section-title">Generate a posture report</div>
        <p style={{ margin: 0 }}>Manager, coverage, CVE priority and 24h alert triage, signed with the WARD key and stored. Scoping to one agent adds its SCA.</p>
        <div className="qx-row qx-row--wrap" style={{ alignItems: 'flex-end' }}>
          <div className="qx-field" style={{ flex: 1, minWidth: 200 }}>
            <label className="qx-field__label">Scope</label>
            <select className="qx-select" value={agent} onChange={(e) => setAgent(e.target.value)} disabled={generating}>
              <option value="">Whole fleet</option>
              {agentList.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.id})</option>)}
            </select>
          </div>
          <button type="button" className="qx-btn qx-btn--sm qx-btn--primary" onClick={generate} disabled={generating}>
            <WzIcon name="plus" /> {generating ? 'Generating…' : 'Generate report'}
          </button>
        </div>
        {generating && <WzLoading label="Building and signing the report" detail="Reads every section live; up to 3 minutes on a large fleet." />}
        <WzError error={genError} />
        {generated && (
          <div className="qx-stack">
            {generated.trust_anchored
              ? <div className="qx-banner qx-banner--success">Signed with the WARD key and witnessed.</div>
              : <div className="qx-banner qx-banner--warn">Signed with an ephemeral key (no persistent WARD key on this collector): integrity only, not trust anchored.</div>}
            <ReportView d={generated} />
            <div className="qx-row">
              <button type="button" className="qx-btn qx-btn--sm" onClick={() => verify(generated.report_id)}><WzIcon name="verify" /> Verify</button>
              <button type="button" className="qx-btn qx-btn--sm" onClick={() => downloadBundle(generated)}><WzIcon name="download" /> Download bundle JSON</button>
            </div>
          </div>
        )}
      </div>

      <div className="qx-row qx-row--apart">
        <div className="qx-section-title" style={{ margin: 0 }}>Stored reports</div>
        <button type="button" className="qx-btn qx-btn--sm" onClick={load} disabled={loading}><WzIcon name="refresh" /> Refresh</button>
      </div>

      {loading && <WzLoading label="Loading reports" />}
      <WzError error={error} onRetry={load} />
      {!loading && !error && reports && reports.length === 0 && (
        <WzEmpty icon="◫" title="No reports yet" body="Generate one above, or run: quox wazuh report generate" />
      )}

      {!error && reports && reports.length > 0 && (
        <table className="qx-table">
          <thead><tr><th>Report</th><th>Scope</th><th>Created</th><th>sha256</th><th>Verified</th><th style={{ width: 1, whiteSpace: 'nowrap' }}>Actions</th></tr></thead>
          <tbody>
            {reports.map((r) => {
              const v = verdicts[r.report_id]
              return (
                <tr key={r.report_id}>
                  <td><code className="qx-code">{r.report_id}</code></td>
                  <td>{r.scope}</td>
                  <td>{r.created_at}</td>
                  <td><code className="qx-code">{String(r.report_sha256).slice(0, 16)}</code></td>
                  <td style={{ fontSize: 12 }}>
                    {v?.loading && 'verifying…'}
                    {v?.error && <span className="qx-pill qx-pill--xs qx-pill--danger" title={v.error.message}>error: {v.error.message}</span>}
                    {v?.data && (
                      <span>
                        <span className={`qx-pill qx-pill--xs ${v.data.valid ? 'qx-pill--online' : 'qx-pill--critical'}`}>{v.data.valid ? 'verified' : `NOT verified: ${v.data.reason}`}</span>{' '}
                        {verifyVerdictLine(v.data)}{v.data.warning ? ` · warning: ${v.data.warning}` : ''}
                      </span>
                    )}
                    {!v && '-'}
                  </td>
                  <td>
                    <div className="qx-row qx-row--tight qx-row--nowrap">
                      <button type="button" className="qx-btn qx-btn--sm" onClick={() => show(r.report_id)}><WzIcon name="eye" /> Show</button>
                      <button type="button" className="qx-btn qx-btn--sm" onClick={() => verify(r.report_id)} disabled={v?.loading}><WzIcon name="verify" /> Verify</button>
                      <button type="button" className="qx-btn qx-btn--sm" onClick={() => download(r.report_id)}><WzIcon name="download" /> Bundle</button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      {shown && (
        <div className="qx-modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setShown(null) }}>
          <div className="qx-modal" style={{ maxWidth: 820 }}>
            <div className="qx-modal__header">
              <h3>Report {shown.id}</h3>
              <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" onClick={() => setShown(null)}><WzIcon name="close" /> Close</button>
            </div>
            {shown.loading && <WzLoading label="Loading report" />}
            <WzError error={shown.error} />
            {shown.data && (
              <div className="qx-modal__body qx-stack">
                <ReportView d={shown.data} />
                <div className="qx-row">
                  <button type="button" className="qx-btn qx-btn--sm" onClick={() => verify(shown.id)}><WzIcon name="verify" /> Verify</button>
                  <button type="button" className="qx-btn qx-btn--sm" onClick={() => downloadBundle(shown.data)}><WzIcon name="download" /> Download bundle JSON</button>
                </div>
                {verdicts[shown.id]?.data && <p style={{ margin: 0 }}>{verifyVerdictLine(verdicts[shown.id].data)}</p>}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
