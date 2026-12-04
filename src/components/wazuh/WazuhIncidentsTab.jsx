/**
 * Incidents tab (WAZ P6/P7): Wazuh alerts that became witnessed Quox incidents.
 * Same routes and words as `quox wazuh incidents [--open --since] | show | close | diagnose | escalate`.
 * WAZ P11: each row shows its ONE linked governance incident (id, status, owner), ARGUS's verdict and routing proposal,
 * and Claim / status moves through the same witnessed route as `quox monitoring incidents claim|status`
 * (POST /governance/incidents/:id/transition). The quiet-but-still-open group mirrors the CLI's gov-open (quiet) section.
 */

import { useState, useEffect, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { listIncidents, getIncident, closeIncident, diagnoseIncident, escalateIncident, claimGovernanceIncident, moveGovernanceIncident } from '../../services/wazuhClient'
import {
  agoText, contextFlagList, incidentStateText, incidentContextRows, levelSeverity,
  govStatusPill, govStatusText, ownerLabel, canClaim, govMoveOptions, govMoveError, GOV_NEEDS_RESOLUTION, GOV_RESOLUTION_MAX,
  verdictView, proposalView, quietSection,
} from '../../services/wazuhFormat'
import { WzIcon } from './WazuhIcons'
import { WzLoading, WzError, WzEmpty, WzPendingApproval } from './WazuhStates'

const SINCE_OPTIONS = [
  { id: '', label: 'Any time' },
  { id: '24h', label: 'Last 24h' },
  { id: '7d', label: 'Last 7 days' },
  { id: '30d', label: 'Last 30 days' },
]

export function ContextFlags({ context }) {
  const flags = contextFlagList(context)
  if (!context) return <span>-</span>
  if (!flags.length) return <span>-</span>
  return (
    <span className="qx-row qx-row--tight qx-row--wrap">
      {flags.map((f) => (
        <span key={f} className={`qx-pill qx-pill--xs ${f.endsWith('?') ? 'qx-pill--degraded' : 'qx-pill--info'}`}>{f}</span>
      ))}
    </span>
  )
}

function DiagnosisChecks({ diagnosis }) {
  const checks = diagnosis?.checks || []
  const held = checks.filter((c) => c.approval_id)
  return (
    <div className="qx-stack qx-stack--tight">
      <div className="qx-row qx-row--tight qx-row--wrap">
        <span className={`qx-pill qx-pill--sm ${diagnosis.status === 'ran' ? 'qx-pill--online' : diagnosis.status === 'refused' || diagnosis.status === 'unavailable' ? 'qx-pill--critical' : 'qx-pill--degraded'}`}>{diagnosis.status}</span>
        {diagnosis.host && <span>on {diagnosis.host}</span>}
        {(diagnosis.trigger || diagnosis.mode) && <span>({diagnosis.trigger || diagnosis.mode})</span>}
      </div>
      {diagnosis.summary && <p style={{ margin: 0 }}>{diagnosis.summary}</p>}
      {checks.length > 0 && (
        <table className="qx-table qx-table--dense">
          <thead><tr><th>Check</th><th>Status</th><th>OK</th><th>Detail</th></tr></thead>
          <tbody>
            {checks.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td>
                <td>{c.status}</td>
                <td>{c.ok === true ? 'yes' : c.ok === false ? 'NO' : '-'}</td>
                <td>
                  {c.detail || '-'}
                  {c.approval_id && <> (approval <code className="qx-code">{c.approval_id}</code>)</>}
                  {(c.lines || []).length > 0 && (
                    <pre className="qx-code-block" style={{ fontSize: 11, margin: '6px 0 0', whiteSpace: 'pre-wrap' }}>{c.lines.join('\n')}</pre>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {held.length > 0 && (
        <WzPendingApproval what={`${held.length} host read${held.length === 1 ? '' : 's'} (${held.map((c) => `${c.name}: ${c.approval_id}`).join(', ')})`} />
      )}
    </div>
  )
}

/** The linked governance incident: id + status pill. */
export function GovernanceCell({ incident }) {
  const id = incident?.governance_incident_id
  if (!id) return <span title="Below the notify level, or not linked yet">-</span>
  const g = incident.governance_incident
  return (
    <span className="qx-row qx-row--tight qx-row--wrap">
      <code className="qx-code">{id}</code>
      <span className={`qx-pill qx-pill--xs ${g ? govStatusPill(g.status) : 'qx-pill--ghost'}`}>{g ? govStatusText(g.status) : 'status unavailable'}</span>
    </span>
  )
}

/** Who claimed the governance incident: the display name when the route sent one, else assigned_to; the full id is in the title. */
export function OwnerCell({ assignedTo, name }) {
  const o = ownerLabel(assignedTo, name)
  return o.claimed ? <span title={o.title}>{o.text}</span> : <span className="qx-pill qx-pill--xs qx-pill--ghost" title={o.title}>{o.text}</span>
}

/** ARGUS's rule-based verdict; its reasons open on expand. */
export function VerdictCell({ triage }) {
  const v = verdictView(triage)
  if (!v) return <span title="Not triaged (set when a governance incident is opened)">-</span>
  const pill = <span className={`qx-pill qx-pill--xs ${v.pill}`}>{v.text}</span>
  if (!v.reasons.length) return pill
  return (
    <details className="qx-disclosure" onClick={(e) => e.stopPropagation()}>
      <summary className="qx-disclosure__head">{pill} <span className="qx-disclosure__chev">▸</span></summary>
      <ul className="qx-disclosure__body" style={{ margin: 0, paddingLeft: 18 }}>
        {v.reasons.map((r) => <li key={r}>{r}</li>)}
      </ul>
    </details>
  )
}

/** The routing proposal made from the verdict, and whether anyone acted on it. */
export function ProposalCell({ incident }) {
  const p = proposalView(incident)
  if (!p) return <span>-</span>
  return (
    <span className="qx-row qx-row--tight qx-row--wrap" title={p.command || undefined}>
      <span>{p.text}</span>
      <span className={`qx-pill qx-pill--xs ${p.state === 'done' ? 'qx-pill--online' : 'qx-pill--info'}`}>{p.stateText}</span>
    </span>
  )
}

function witnessText(r) {
  const w = r?.witnessed || {}
  return w.stored ? `witnessed${w.id ? ` (${w.id})` : ''}` : `NOT witnessed (${w.reason || 'no envelope stored'})`
}

/** Claim: `quox monitoring incidents claim <id>`. Only offered while the incident is live and unclaimed. */
export function ClaimButton({ gov, onDone, onError }) {
  const [busy, setBusy] = useState(false)
  if (!canClaim(gov)) return null
  const doClaim = async (e) => {
    e.stopPropagation()
    setBusy(true)
    try {
      const r = await claimGovernanceIncident(gov.id)
      onDone?.(`Claimed ${r.incident.id || gov.id} (${govStatusText(r.incident.status)}), ${witnessText(r)}.`)
    } catch (err) {
      onError?.(err)
    } finally {
      setBusy(false)
    }
  }
  return (
    <button type="button" className="qx-btn qx-btn--sm" onClick={doClaim} disabled={busy}
      title={`Assign governance incident ${gov.id} to you (open or assigned moves to investigating); witnessed`}>
      <WzIcon name="check" /> {busy ? 'Claiming…' : 'Claim'}
    </button>
  )
}

/** Status move: `quox monitoring incidents status <id> <status> [--resolution]`. */
export function GovernanceLifecycle({ gov, onChanged }) {
  const options = govMoveOptions(gov?.status)
  const [picked, setPicked] = useState(options[0] || '')
  // After a move the current status changes; never offer (or send) the status it is already in.
  const status = options.includes(picked) ? picked : (options[0] || '')
  const [resolution, setResolution] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  if (!gov || !gov.id) return <p style={{ margin: 0 }}>No governance incident linked (below the notify level, or not linked yet).</p>
  const owner = ownerLabel(gov.assigned_to, gov.assigned_to_name)
  const needsRes = GOV_NEEDS_RESOLUTION.has(status)
  const invalid = govMoveError(status, resolution)
  const done = (msg) => { setNotice(msg); setError(null); onChanged?.() }
  const doMove = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const r = await moveGovernanceIncident(gov.id, status, resolution)
      const t = r.transition || {}
      done(`Moved ${r.incident.id || gov.id}${t.from && t.to ? ` ${govStatusText(t.from)} -> ${govStatusText(t.to)}` : ` to ${govStatusText(r.incident.status)}`}, ${witnessText(r)}.`)
      setResolution('')
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="qx-stack qx-stack--tight">
      <div className="qx-kv">
        <div className="qx-stat-row"><span>Incident</span><span><code className="qx-code">{gov.id}</code></span></div>
        <div className="qx-stat-row"><span>Status</span><span><span className={`qx-pill qx-pill--sm ${govStatusPill(gov.status)}`}>{govStatusText(gov.status)}</span></span></div>
        <div className="qx-stat-row"><span>Owner</span><span title={owner.title}>{owner.text}</span></div>
      </div>
      <WzError error={error} />
      {notice && <div className="qx-banner qx-banner--success" role="status">{notice}</div>}
      <div className="qx-row qx-row--wrap" style={{ alignItems: 'flex-end' }}>
        <ClaimButton gov={gov} onDone={done} onError={setError} />
        <div className="qx-field">
          <label className="qx-field__label" htmlFor={`gov-move-${gov.id}`}>Move to</label>
          <select id={`gov-move-${gov.id}`} className="qx-select" value={status} onChange={(e) => setPicked(e.target.value)} disabled={busy}>
            {options.map((o) => <option key={o} value={o}>{govStatusText(o)}</option>)}
          </select>
        </div>
        <div className="qx-field" style={{ flex: 1, minWidth: 220 }}>
          <label className={`qx-field__label${needsRes ? ' qx-field__label--required' : ''}`} htmlFor={`gov-res-${gov.id}`}>
            Resolution{needsRes ? ' (what was done)' : ' (optional)'}
          </label>
          <input id={`gov-res-${gov.id}`} className="qx-input" value={resolution} maxLength={GOV_RESOLUTION_MAX}
            onChange={(e) => setResolution(e.target.value)} placeholder="blocked 192.0.2.77 at edge-02" disabled={busy} />
        </div>
        <button type="button" className="qx-btn qx-btn--sm qx-btn--primary" onClick={doMove} disabled={busy || !!invalid} title={invalid || 'Witnessed status move'}>
          <WzIcon name="check" /> {busy ? 'Moving…' : 'Update status'}
        </button>
      </div>
    </div>
  )
}

function IncidentDetail({ id, onClose, onChanged }) {
  const [incident, setIncident] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(null) // 'close' | 'diagnose' | 'escalate'
  const [actionError, setActionError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [reason, setReason] = useState('')
  const [engagement, setEngagement] = useState('')
  const [escalation, setEscalation] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const r = await getIncident(id)
      setIncident(r.incident)
    } catch (err) {
      setError(err)
    } finally {
      setLoading(false)
    }
  }, [id])

  useEffect(() => { load() }, [load])

  async function run(kind, fn) {
    setBusy(kind)
    setActionError(null)
    setNotice(null)
    try {
      await fn()
      onChanged?.()
    } catch (err) {
      setActionError(err)
    } finally {
      setBusy(null)
    }
  }

  const doClose = () => run('close', async () => {
    const r = await closeIncident(id, reason)
    setIncident((prev) => ({ ...(prev || {}), ...r.incident }))
    setNotice(`Closed ${r.incident.id || id}.`)
    setReason('')
  })
  const doDiagnose = () => run('diagnose', async () => {
    const r = await diagnoseIncident(id)
    setIncident((prev) => ({ ...(prev || {}), ...r.incident }))
  })
  const doEscalate = () => run('escalate', async () => {
    const r = await escalateIncident(id, engagement)
    setEscalation(r)
    setIncident((prev) => ({ ...(prev || {}), ...(r.incident || {}) }))
  })

  const i = incident
  const dg = i?.diagnosis
  const es = i?.escalation
  const vv = i ? verdictView(i.triage) : null
  const pv = i ? proposalView(i) : null
  const rows = i ? [
    ['Rule', `${i.rule_id} (level ${i.level}) ${i.rule_description || ''}`],
    ['Agent', `${i.agent_name || '-'} (agent ${i.agent_id}${i.agent_ip ? `, ${i.agent_ip}` : ''})`],
    ['Groups', (i.rule_groups || []).join(', ') || '-'],
    ['MITRE', [...(i.mitre_ids || []), ...(i.mitre_techniques || []), ...(i.mitre_tactics || [])].join(', ') || '-'],
    ['Location', i.location || '-'],
    ['Seen', `${i.count} time(s), first ${i.first_seen}, last ${i.last_seen}`],
    ['Alerted', i.notified ? 'yes (inbox)' : (i.suppressed && i.suppressed.reason === 'maintenance'
      ? `no: suppressed, host was in a Kuma maintenance window (${(i.suppressed.monitors || []).join(', ') || 'monitor'})`
      : 'no (digest only)')],
    ...incidentContextRows(i.context),
    ...(!i.open ? [['Closed', `${i.closed_at}${i.closed_by ? ` by ${i.closed_by}` : ''}${i.close_reason ? `: ${i.close_reason}` : ''}`]] : []),
  ] : []

  return (
    <div className="qx-modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="qx-modal" style={{ maxWidth: 820 }}>
        <div className="qx-modal__header">
          <h3>Incident {id}{i ? ` · ${incidentStateText(i)}` : ''}</h3>
          <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" onClick={onClose} title="Close">
            <WzIcon name="close" /> Close
          </button>
        </div>

        {loading && <WzLoading label="Loading incident" />}
        <WzError error={error} onRetry={load} />

        {i && (
          <div className="qx-modal__body qx-stack">
            <div className="qx-kv">
              {rows.map(([k, v]) => (
                <div key={k} className="qx-stat-row"><span>{k}</span><span>{v}</span></div>
              ))}
            </div>

            {i.log_snippet && <pre className="qx-code-block" style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0 }}>{i.log_snippet}</pre>}

            <div className="qx-section-title">Governance incident</div>
            <GovernanceLifecycle key={i.governance_incident_id || 'none'}
              gov={i.governance_incident_id ? { ...(i.governance_incident || {}), id: i.governance_incident_id, assigned_to_name: i.assigned_to_name } : null}
              onChanged={() => { load(); onChanged?.() }} />

            <div className="qx-section-title">ARGUS verdict</div>
            {vv ? (
              <div className="qx-stack qx-stack--tight">
                <span><span className={`qx-pill qx-pill--sm ${vv.pill}`}>{vv.text}</span> rule-based first pass, no model</span>
                {vv.reasons.length > 0 && (
                  <ul style={{ margin: 0, paddingLeft: 18 }}>{vv.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
                )}
              </div>
            ) : <p style={{ margin: 0 }}>Not triaged (set when a governance incident is opened).</p>}

            <div className="qx-section-title">Proposal</div>
            {pv ? (
              <p style={{ margin: 0 }}>
                <ProposalCell incident={i} />
                {pv.command && <> <code className="qx-code">{pv.command}</code></>}
              </p>
            ) : <p style={{ margin: 0 }}>None (ARGUS proposes nothing for noise, or for an incident that paged nobody).</p>}

            <div className="qx-section-title">Diagnosis</div>
            {dg ? <DiagnosisChecks diagnosis={dg} /> : <p style={{ margin: 0 }}>Not run yet.</p>}

            <div className="qx-section-title">Escalation</div>
            {es && es.finding_id ? (
              <p style={{ margin: 0 }}>
                Finding <code className="qx-code">{es.finding_id}</code> in engagement <code className="qx-code">{es.engagement_id}</code>
                {es.engagement_name ? ` (${es.engagement_name})` : ''}. <Link to="/quox-security">Open QuoxSecurity</Link>
              </p>
            ) : (
              <p style={{ margin: 0 }}>Not escalated.</p>
            )}
            {escalation && (
              <div className="qx-banner qx-banner--success" role="status">
                Filed finding {escalation.finding.id} ({escalation.finding.severity}, {escalation.finding.status}) in {escalation.created_engagement ? 'new ' : ''}engagement {escalation.engagement.name || escalation.engagement.id}.{' '}
                <Link to="/quox-security">Open QuoxSecurity</Link>
              </div>
            )}

            <WzError error={actionError} />
            {notice && <div className="qx-banner qx-banner--success" role="status">{notice}</div>}

            <div className="qx-section-title">Actions</div>
            <div className="qx-row qx-row--wrap">
              <button type="button" className="qx-btn qx-btn--sm" onClick={doDiagnose} disabled={!!busy}
                title="Read-only host reads; allowlisted reads run, the rest are held for a human approval">
                <WzIcon name="diagnose" /> {busy === 'diagnose' ? 'Diagnosing…' : 'Diagnose'}
              </button>
            </div>

            {!(es && es.finding_id) && (
              <div className="qx-row qx-row--wrap" style={{ alignItems: 'flex-end' }}>
                <div className="qx-field" style={{ flex: 1, minWidth: 220 }}>
                  <label className="qx-field__label">Engagement (optional, id or exact name)</label>
                  <input className="qx-input" value={engagement} onChange={(e) => setEngagement(e.target.value)} placeholder={`new: wazuh-incident-${id}`} disabled={!!busy} />
                </div>
                <button type="button" className="qx-btn qx-btn--sm" onClick={doEscalate} disabled={!!busy}>
                  <WzIcon name="escalate" /> {busy === 'escalate' ? 'Escalating…' : 'Escalate to QuoxSecurity'}
                </button>
              </div>
            )}

            {i.open && (
              <div className="qx-row qx-row--wrap" style={{ alignItems: 'flex-end' }}>
                <div className="qx-field" style={{ flex: 1, minWidth: 220 }}>
                  <label className="qx-field__label qx-field__label--required">Close reason (what you found)</label>
                  <input className="qx-input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="known scanner, blocked at edge-02" disabled={!!busy} />
                </div>
                <button type="button" className="qx-btn qx-btn--sm qx-btn--primary" onClick={doClose} disabled={!!busy || !reason.trim()}>
                  <WzIcon name="check" /> {busy === 'close' ? 'Closing…' : 'Close incident'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export default function WazuhIncidentsTab() {
  const [openOnly, setOpenOnly] = useState(true)
  const [since, setSince] = useState('')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [quiet, setQuiet] = useState(null)
  const [selected, setSelected] = useState(null)
  const [rowNotice, setRowNotice] = useState(null)
  const [rowError, setRowError] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const r = await listIncidents({ open: openOnly, since: since || undefined, limit: 50 })
      setData(r.incidents)
      setQuiet(quietSection(r))
    } catch (err) {
      setError(err)
      setData(null)
      setQuiet(null)
    } finally {
      setLoading(false)
    }
  }, [openOnly, since])

  const claimed = (msg) => { setRowError(null); setRowNotice(msg); load() }
  const claimFailed = (err) => { setRowNotice(null); setRowError(err) }

  useEffect(() => { load() }, [load])

  const list = data || []
  const openN = list.filter((i) => i.open).length
  const withCtx = list.some((i) => i.context)
  const withGov = list.some((i) => i.governance_incident_id)
  const withVerdict = list.some((i) => i.triage && i.triage.verdict)
  const withProposal = list.some((i) => i.proposal && i.proposal.proposed_action)
  const qRows = quiet ? quiet.rows : []

  return (
    <div className="qx-stack">
      <div className="qx-row qx-row--apart qx-row--wrap">
        <div className="qx-row qx-row--wrap">
          <label className="qx-row qx-row--tight" style={{ cursor: 'pointer' }}>
            <input type="checkbox" className="qx-checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} />
            Open only
          </label>
          <select className="qx-select" value={since} onChange={(e) => setSince(e.target.value)} aria-label="Last seen since">
            {SINCE_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </div>
        <div className="qx-row qx-row--tight">
          {data && <span>{list.length} shown · {openN} open{quiet?.unknown ? ' · gov-open: unknown' : qRows.length ? ` · ${qRows.length} gov-open (quiet)` : ''}</span>}
          <button type="button" className="qx-btn qx-btn--sm" onClick={load} disabled={loading}>
            <WzIcon name="refresh" /> Refresh
          </button>
        </div>
      </div>

      {loading && <WzLoading label="Loading incidents" />}
      <WzError error={error} onRetry={load} />
      <WzError error={rowError} />
      {rowNotice && <div className="qx-banner qx-banner--success" role="status">{rowNotice}</div>}

      {!loading && !error && data && list.length === 0 && (
        <WzEmpty icon="✓" title={openOnly ? 'No open incidents' : 'No incidents'}
          body="Incidents open when Wazuh posts an alert to this org's alert hook (see the Alert hooks tab). One incident per rule and agent; repeats are counted." />
      )}

      {!error && list.length > 0 && (
        <table className="qx-table">
          <thead>
            <tr>
              <th>ID</th><th>State</th><th>Level</th><th>Agent</th><th>Rule</th><th>Description</th><th>Count</th><th>Last seen</th><th>MITRE</th>
              {withCtx && <th>Context</th>}
              {withGov && <><th>Governance</th><th>Owner</th></>}
              {withVerdict && <th>Verdict</th>}
              {withProposal && <th>Proposal</th>}
              {withGov && <th aria-label="Actions" />}
            </tr>
          </thead>
          <tbody>
            {list.map((i) => (
              <tr key={i.id} onClick={() => setSelected(i.id)} style={{ cursor: 'pointer' }} className={selected === i.id ? 'qx-table__row--active' : undefined}>
                <td><code className="qx-code">{i.id}</code></td>
                <td><span className={`qx-pill qx-pill--xs ${i.open ? 'qx-pill--critical' : 'qx-pill--ghost'}`}>{incidentStateText(i)}</span></td>
                <td><span className={`qx-severity qx-severity--${levelSeverity(i.level)}`}>{i.level}</span></td>
                <td>{i.agent_name || i.agent_id}</td>
                <td>{i.rule_id}</td>
                <td>{String(i.rule_description || '-').slice(0, 80)}</td>
                <td>{i.count ?? '-'}</td>
                <td title={i.last_seen}>{agoText(i.last_seen)}</td>
                <td>{(i.mitre_ids || []).join(', ') || '-'}</td>
                {withCtx && <td><ContextFlags context={i.context} /></td>}
                {withGov && <><td><GovernanceCell incident={i} /></td><td>{i.governance_incident_id ? <OwnerCell assignedTo={i.governance_incident?.assigned_to} name={i.assigned_to_name} /> : '-'}</td></>}
                {withVerdict && <td><VerdictCell triage={i.triage} /></td>}
                {withProposal && <td><ProposalCell incident={i} /></td>}
                {withGov && <td>{i.governance_incident ? <ClaimButton gov={{ ...i.governance_incident, id: i.governance_incident_id }} onDone={claimed} onError={claimFailed} /> : null}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {quiet && (quiet.unknown || qRows.length > 0) && (
        <div className="qx-stack qx-stack--tight">
          <div className="qx-section-title">{quiet.label}{quiet.unknown ? '' : ` (${qRows.length})`}</div>
          {quiet.unknown ? (
            <div className="qx-banner qx-banner--warn" role="status">Still open in governance: unknown ({quiet.error}).</div>
          ) : (
            <table className="qx-table qx-table--dense">
              <thead>
                <tr><th>Governance</th><th>Status</th><th>Severity</th><th>Owner</th><th>Wazuh</th><th>Closed as</th><th>Closed</th><th>Agent</th><th>Rule</th><th aria-label="Actions" /></tr>
              </thead>
              <tbody>
                {qRows.map((g) => (
                  <tr key={g.id} onClick={() => g.wazuh_incident_id && setSelected(g.wazuh_incident_id)} style={{ cursor: g.wazuh_incident_id ? 'pointer' : undefined }}>
                    <td><code className="qx-code">{g.id}</code></td>
                    <td><span className={`qx-pill qx-pill--xs ${govStatusPill(g.status)}`}>{govStatusText(g.status)}</span></td>
                    <td>{g.severity || '-'}</td>
                    <td><OwnerCell assignedTo={g.assigned_to} name={g.assigned_to_name} /></td>
                    <td>{g.wazuh_incident_id ? <code className="qx-code">{g.wazuh_incident_id}</code> : '-'}</td>
                    <td>{g.wazuh_close_reason || '-'}</td>
                    <td title={g.wazuh_closed_at || undefined}>{agoText(g.wazuh_closed_at)}</td>
                    <td>{g.agent_name || g.agent_id || '-'}</td>
                    <td>{g.rule_id || '-'}</td>
                    <td><ClaimButton gov={g} onDone={claimed} onError={claimFailed} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {selected && <IncidentDetail id={selected} onClose={() => setSelected(null)} onChanged={load} />}
    </div>
  )
}
