/**
 * WazuhPanel - Main Wazuh SIEM Panel
 *
 * WAZ P8: every tab reads the SAME collector route the matching `quox wazuh` verb
 * reads, and every write goes through the same governed tool the CLI uses (held for
 * a human approval: the UI says "sent for approval", never "done").
 *
 * - Overview:        quox wazuh status          GET /manager/status + GET /agents
 * - Agents:          quox wazuh agents          GET /agents; active-response / remove (governed)
 * - Setup:           quox wazuh deploy          wazuh_deploy_agent (governed) + GET /deploy-history
 * - Alerts:          quox wazuh alerts          GET /alerts
 * - Incidents:       quox wazuh incidents       /incidents (show, close, diagnose, escalate)
 * - Triage:          quox wazuh triage          GET /alerts/triage
 * - Coverage:        quox wazuh coverage        GET /coverage
 * - Vulnerabilities: quox wazuh vulns [--priority]  GET /vulnerabilities, GET /vulnerabilities/priority
 * - FIM:             quox wazuh fim             wazuh_fim
 * - Compliance:      quox wazuh sca             wazuh_sca
 * - Reports:         quox wazuh report          /reports (generate, list, show, verify)
 * - Alert hooks:     quox wazuh hooks list      GET /hooks
 */

import { useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  getOverview,
  getAgents,
  getAlerts,
  getVulnerabilities,
  getFim,
  getSca,
  getDeployHistory,
  requestActiveResponse,
  requestAgentRemove,
  requestAgentDeploy,
  ACTIVE_RESPONSE_COMMANDS,
} from '../../services/wazuhClient'
import { OPTIONAL_DAEMONS, agoText, levelSeverity } from '../../services/wazuhFormat'
import { listHosts } from '../../services/bastionClient'
import { WzIcon } from './WazuhIcons'
import { WzLoading, WzError, WzEmpty, WzWriteResult } from './WazuhStates'
import WazuhIncidentsTab from './WazuhIncidentsTab'
import WazuhTriageTab from './WazuhTriageTab'
import WazuhCoverageTab from './WazuhCoverageTab'
import WazuhPriorityVulns from './WazuhPriorityVulns'
import WazuhReportsTab from './WazuhReportsTab'
import WazuhHooksTab from './WazuhHooksTab'
import './wazuh-panel.css'

const TABS = [
  { id: 'overview', label: 'Overview', icon: '◉' },
  { id: 'agents', label: 'Agents', icon: '◈' },
  { id: 'setup', label: 'Setup', icon: '⚙' },
  { id: 'alerts', label: 'Alerts', icon: '▲' },
  { id: 'incidents', label: 'Incidents', icon: '◆' },
  { id: 'triage', label: 'Triage', icon: '≡' },
  { id: 'coverage', label: 'Coverage', icon: '▣' },
  { id: 'vulnerabilities', label: 'Vulnerabilities', icon: '⊘' },
  { id: 'fim', label: 'FIM', icon: '◫' },
  { id: 'compliance', label: 'Compliance', icon: '✓' },
  { id: 'reports', label: 'Reports', icon: '▤' },
  { id: 'hooks', label: 'Alert hooks', icon: '⇲' },
]

const SOFT = { fontSize: 12, color: 'rgba(255,255,255,0.8)' }

function severityToQxDot(status) {
  const map = {
    active: 'qx-dot--online',
    running: 'qx-dot--online',
    disconnected: 'qx-dot--offline',
    stopped: 'qx-dot--offline',
    failed: 'qx-dot--offline',
    never_connected: 'qx-dot--idle',
    pending: 'qx-dot--degraded',
  }
  return map[status] || 'qx-dot--idle'
}

function StatusDot({ status }) {
  return <span className={`qx-dot qx-dot--sm ${severityToQxDot(status)}`} title={status} />
}

/** A per-agent picker shared by the per-agent tabs. */
function AgentPicker({ agents, value, onChange, disabled }) {
  const agentList = agents?.data?.affected_items || []
  return (
    <div className="qx-field" style={{ flex: 1 }}>
      <label className="qx-field__label">Select agent</label>
      <select value={value || ''} onChange={(e) => e.target.value && onChange(e.target.value)} className="qx-select" disabled={disabled}>
        <option value="">Choose an agent...</option>
        {agentList.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.id})</option>)}
      </select>
    </div>
  )
}

// ── Overview Tab (quox wazuh status) ────────────────────

function OverviewTab({ data, loading, error, onRetry }) {
  if (loading && !data) return <WzLoading label="Reading manager status" />
  if (error) return <WzError error={error} onRetry={onRetry} />
  if (!data) return <WzEmpty icon="◉" title="No data yet" body="Refresh to read the manager status." />

  const { manager, agents } = data
  const entries = Object.entries(manager.daemons)
  const coreDaemons = entries.filter(([name, status]) => !(OPTIONAL_DAEMONS.has(name) && status !== 'running'))
  const optionalStopped = entries.filter(([name, status]) => OPTIONAL_DAEMONS.has(name) && status !== 'running')

  return (
    <div className="qx-stack">
      <div className="qx-card qx-card--compact">
        <div className="qx-section-title" style={{ marginBottom: 12 }}>Manager health</div>
        <div className="wz-daemon-grid">
          {coreDaemons.map(([name, status]) => (
            <div key={name} className="qx-host-row">
              <StatusDot status={status} />
              <span style={{ flex: 1, fontSize: 13 }}>{name.replace('wazuh-', '')}</span>
              <span style={SOFT}>{status}</span>
            </div>
          ))}
        </div>
        {optionalStopped.length > 0 && (
          <details className="qx-disclosure" style={{ marginTop: 8 }}>
            <summary className="qx-disclosure__head">{optionalStopped.length} optional services stopped (normal unless the feature is on)</summary>
            <div className="qx-disclosure__body wz-daemon-grid">
              {optionalStopped.map(([name, status]) => (
                <div key={name} className="qx-host-row">
                  <StatusDot status={status} />
                  <span style={{ flex: 1, fontSize: 13 }}>{name.replace('wazuh-', '')}</span>
                  <span style={SOFT}>{status} (optional)</span>
                </div>
              ))}
            </div>
          </details>
        )}
        {!manager.healthy && (
          <div className="qx-banner qx-banner--warn" style={{ marginTop: 12 }}>
            Manager unhealthy. Not running: {manager.stoppedCore.join(', ')}. Check the manager host's service logs.
          </div>
        )}
      </div>

      <div className="qx-grid-4">
        <div className="qx-stat"><span className="qx-stat__value">{agents.total}</span><span className="qx-stat__label">Total agents</span></div>
        <div className="qx-stat"><span className="qx-stat__value" style={{ color: '#22c55e' }}>{agents.active}</span><span className="qx-stat__label">Active</span></div>
        <div className="qx-stat"><span className="qx-stat__value" style={{ color: '#ef4444' }}>{agents.disconnected}</span><span className="qx-stat__label">Disconnected</span></div>
        <div className="qx-stat"><span className="qx-stat__value">{agents.neverConnected}</span><span className="qx-stat__label">Never connected</span></div>
      </div>
      {agents.total > agents.counted && (
        <p style={{ ...SOFT, margin: 0 }}>Counted the first {agents.counted} of {agents.total} agents.</p>
      )}
    </div>
  )
}

// ── Agents Tab (quox wazuh agents) ───────────────────────

function AgentsTab({ agents, loading, error, onRetry }) {
  const [arTarget, setArTarget] = useState(null)
  const [rmTarget, setRmTarget] = useState(null)

  if (loading && !agents) return <WzLoading label="Loading agents" />
  if (error) return <WzError error={error} onRetry={onRetry} />

  const agentList = agents?.data?.affected_items || []
  if (agentList.length === 0) {
    return <WzEmpty icon="◈" title="No agents" body="No Wazuh agents enrolled. Use the Setup tab to deploy agents to your fleet." />
  }

  return (
    <>
      <table className="qx-table">
        <thead>
          <tr>
            <th>ID</th><th>Name</th><th>IP</th><th>Status</th><th>OS</th><th>Version</th><th>Last seen</th>
            <th style={{ width: 1, whiteSpace: 'nowrap' }}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {agentList.map((agent) => (
            <tr key={agent.id}>
              <td><code className="qx-code">{agent.id}</code></td>
              <td>{agent.name}</td>
              <td><span style={{ fontFamily: 'var(--qx-font-mono)', fontSize: 12 }}>{agent.ip || '-'}</span></td>
              <td><span className="qx-row" style={{ gap: 6 }}><StatusDot status={agent.status} />{agent.status}</span></td>
              <td>{agent.os?.name || agent.os?.platform || '-'}</td>
              <td>{String(agent.version || '-').replace(/^Wazuh /, '')}</td>
              <td title={agent.lastKeepAlive || ''}>{agent.id === '000' ? 'manager (local)' : agoText(agent.lastKeepAlive)}</td>
              <td>
                <div className="qx-row qx-row--tight qx-row--nowrap">
                  <button type="button" className="qx-btn qx-btn--sm" disabled={agent.status !== 'active'}
                    onClick={() => setArTarget({ id: agent.id, name: agent.name })}
                    title={agent.status === 'active' ? 'Ask for an active response on this agent (held for approval)' : 'Active response needs an active agent'}>
                    <WzIcon name="bolt" /> Active response
                  </button>
                  {agent.id !== '000' && (
                    <button type="button" className="qx-btn qx-btn--sm qx-btn--danger" onClick={() => setRmTarget({ id: agent.id, name: agent.name })}
                      title="Remove this agent from the manager (held for approval)">
                      <WzIcon name="trash" /> Remove
                    </button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {arTarget && <ActiveResponseModal agent={arTarget} onClose={() => setArTarget(null)} />}
      {rmTarget && <RemoveAgentModal agent={rmTarget} onClose={() => setRmTarget(null)} />}
    </>
  )
}

// ── Active Response (quox wazuh active-response): governed wazuh_active_response, held for approval

function ActiveResponseModal({ agent, onClose }) {
  const [command, setCommand] = useState(ACTIVE_RESPONSE_COMMANDS[0].id)
  const [reason, setReason] = useState('')
  const [srcIp, setSrcIp] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [result, setResult] = useState(null)

  const cmdMeta = ACTIVE_RESPONSE_COMMANDS.find((c) => c.id === command) || ACTIVE_RESPONSE_COMMANDS[0]
  const reasonOk = reason.trim().length >= 10
  const ipOk = !cmdMeta.requiresIp || /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(srcIp.trim())
  const canSubmit = !submitting && reasonOk && ipOk && agent?.id && !(result && !result.error)

  async function handleSubmit() {
    setSubmitting(true)
    setResult(null)
    try {
      const args = cmdMeta.requiresIp ? [srcIp.trim()] : []
      const r = await requestActiveResponse([agent.id], command, reason.trim(), args)
      setResult(r.pending
        ? { pending: true, approvalId: r.approvalId }
        : { message: r.result?.note || `${command} delivered to ${agent.name || agent.id}` })
    } catch (err) {
      setResult({ error: err })
    } finally {
      setSubmitting(false)
    }
  }

  const done = result && !result.error

  return (
    <div className="qx-modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="qx-modal" style={{ maxWidth: 520 }}>
        <div className="qx-modal__header">
          <h3>Active response: {agent.name || agent.id}</h3>
          <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" onClick={onClose} title="Close"><WzIcon name="close" /> Close</button>
        </div>
        <div className="qx-modal__body qx-stack">
          <WzWriteResult result={result} what={`${command} on ${agent.name || agent.id}`} />

          {!done && (
            <>
              <div className="qx-field">
                <label className="qx-field__label">Command</label>
                <select className="qx-select" value={command} onChange={(e) => setCommand(e.target.value)} disabled={submitting}>
                  {ACTIVE_RESPONSE_COMMANDS.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                </select>
              </div>
              {cmdMeta.requiresIp && (
                <div className="qx-field">
                  <label className="qx-field__label">Source IP to block</label>
                  <input className="qx-input" type="text" value={srcIp} onChange={(e) => setSrcIp(e.target.value)} placeholder="203.0.113.9" disabled={submitting} />
                  {srcIp && !ipOk && <span className="qx-field__error">Must be a valid IPv4 address.</span>}
                </div>
              )}
              <div className="qx-field">
                <label className="qx-field__label">Reason (at least 10 characters, shown to the approver)</label>
                <textarea className="qx-textarea" value={reason} onChange={(e) => setReason(e.target.value)} rows={3} disabled={submitting}
                  placeholder="Why this action: the approver reads this on the card." />
                <span className="qx-field__hint">{reason.trim().length}/10 minimum characters.</span>
              </div>
              <div className="qx-banner qx-banner--info" style={{ fontSize: 12 }}>
                Held for a human approval: submitting files an approval, it does not run the command. It runs only after a person approves it in the inbox.
              </div>
            </>
          )}

          <div className="qx-modal__actions">
            <button type="button" className="qx-btn qx-btn--ghost" onClick={onClose} disabled={submitting}><WzIcon name="close" /> {done ? 'Close' : 'Cancel'}</button>
            {!done && (
              <button type="button" className="qx-btn qx-btn--primary" onClick={handleSubmit} disabled={!canSubmit}>
                <WzIcon name="send" /> {submitting ? 'Sending…' : 'Send for approval'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Remove agent (quox wazuh remove): governed wazuh_agent_remove, held for approval

function RemoveAgentModal({ agent, onClose }) {
  const [submitting, setSubmitting] = useState(false)
  const [result, setResult] = useState(null)
  const done = result && !result.error

  async function handleSubmit() {
    setSubmitting(true)
    setResult(null)
    try {
      const r = await requestAgentRemove(agent.id)
      setResult(r.pending ? { pending: true, approvalId: r.approvalId } : { message: `agent ${r.result?.agentId || agent.id} removed` })
    } catch (err) {
      setResult({ error: err })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="qx-modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="qx-modal" style={{ maxWidth: 480 }}>
        <div className="qx-modal__header">
          <h3>Remove agent {agent.name || agent.id}</h3>
          <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" onClick={onClose} title="Close"><WzIcon name="close" /> Close</button>
        </div>
        <div className="qx-modal__body qx-stack">
          <WzWriteResult result={result} what={`Remove agent ${agent.id}`} />
          {!done && (
            <p style={{ margin: 0 }}>
              The host stops being monitored and has to be enrolled again to return. This is irreversible once approved.
              Submitting files an approval; nothing is removed until a person approves it.
            </p>
          )}
          <div className="qx-modal__actions">
            <button type="button" className="qx-btn qx-btn--ghost" onClick={onClose} disabled={submitting}><WzIcon name="close" /> {done ? 'Close' : 'Cancel'}</button>
            {!done && (
              <button type="button" className="qx-btn qx-btn--danger" onClick={handleSubmit} disabled={submitting}>
                <WzIcon name="send" /> {submitting ? 'Sending…' : 'Send removal for approval'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Setup Tab (quox wazuh deploy | deploy-bulk | deploy-history) ────────

function SetupTab({ wazuhAgents }) {
  const [fleetHosts, setFleetHosts] = useState([])
  const [fleetLoading, setFleetLoading] = useState(true)
  const [fleetError, setFleetError] = useState(null)
  const [history, setHistory] = useState({})
  const [historyError, setHistoryError] = useState(null)
  const [deploying, setDeploying] = useState({})
  const [results, setResults] = useState({})
  const [bulkDeploying, setBulkDeploying] = useState(false)

  useEffect(() => {
    let cancelled = false
    async function fetchHosts() {
      setFleetLoading(true)
      setFleetError(null)
      setHistoryError(null)
      const [hostsR, historyR] = await Promise.allSettled([listHosts(), getDeployHistory('latest')])
      if (cancelled) return
      if (hostsR.status === 'fulfilled') {
        // Filter out non-Linux hosts and the Wazuh server itself (deploying an agent there removes the manager)
        const NON_LINUX_TAGS = ['router', 'switch', 'firewall', 'appliance', 'windows']
        const EXCLUDED_IDS = ['mikrotik-router', 'prtg01', 'wazuh01']
        const linuxHosts = (hostsR.value || []).filter((h) => {
          const tags = h.tags || []
          const id = h.id || h.alias || ''
          return !tags.some((t) => NON_LINUX_TAGS.includes(t)) && !EXCLUDED_IDS.includes(id)
        })
        setFleetHosts(linuxHosts.map((h) => ({
          hostname: h.alias || h.hostname || h.id,
          ip: h.ip || h.address,
          sshUser: h.ssh?.user || 'control',
          sshPort: h.ssh?.port || 22,
          role: h.tags?.includes('proxmox') ? 'proxmox'
            : h.tags?.includes('docker') ? 'docker'
            : h.tags?.includes('bastion') ? 'bastion'
            : h.tags?.includes('security') ? 'security'
            : h.group || 'host',
        })))
      } else {
        setFleetError(hostsR.reason?.message || 'Failed to fetch fleet hosts')
      }
      if (historyR.status === 'fulfilled') {
        const byHost = {}
        for (const d of historyR.value.deploys || []) byHost[d.hostname] = d
        setHistory(byHost)
      } else {
        setHistoryError(historyR.reason?.message || 'Deploy history failed')
      }
      setFleetLoading(false)
    }
    fetchHosts()
    return () => { cancelled = true }
  }, [])

  const wazuhItems = wazuhAgents?.data?.affected_items || []
  const enrolledNames = new Set(wazuhItems.map((a) => a.name?.toLowerCase()))
  const enrolledIPs = new Set(wazuhItems.map((a) => a.ip).filter(Boolean))
  const hostsWithStatus = fleetHosts.map((host) => ({
    ...host,
    enrolled: enrolledNames.has(String(host.hostname).toLowerCase()) || enrolledIPs.has(host.ip),
  }))
  const unenrolledHosts = hostsWithStatus.filter((h) => !h.enrolled)
  const enrolledHosts = hostsWithStatus.filter((h) => h.enrolled)

  async function deployOne(host) {
    setDeploying((prev) => ({ ...prev, [host.hostname]: true }))
    setResults((prev) => ({ ...prev, [host.hostname]: null }))
    let out
    try {
      const r = await requestAgentDeploy({ hostname: host.hostname, hostIp: host.ip, sshUser: host.sshUser, sshPort: host.sshPort })
      out = r.pending ? { pending: true, approvalId: r.approvalId } : { message: r.result?.message || `deployed to ${host.hostname}` }
    } catch (err) {
      out = { error: err }
    }
    setResults((prev) => ({ ...prev, [host.hostname]: out }))
    setDeploying((prev) => ({ ...prev, [host.hostname]: false }))
  }

  // deploy-bulk: one governed call and one approval per host, like the CLI.
  async function handleBulkDeploy() {
    setBulkDeploying(true)
    for (const h of unenrolledHosts) {
      await deployOne(h)
    }
    setBulkDeploying(false)
  }

  return (
    <div className="qx-stack">
      <div className="qx-card qx-card--compact">
        <div className="qx-section-title" style={{ marginBottom: 8 }}>Fleet agent deployment</div>
        <p style={{ margin: 0, lineHeight: 1.5 }}>
          Install the Wazuh agent on fleet hosts over SSH. Each deploy is held for a human approval: it files an approval,
          and the install runs only after a person approves it in the inbox.
        </p>
      </div>

      {fleetLoading && <WzLoading label="Loading fleet hosts" />}
      {fleetError && <WzError error={`Could not fetch fleet hosts: ${fleetError}`} />}
      {historyError && <WzError error={`Deploy history could not be read (it is unknown, not empty): ${historyError}`} />}

      {!fleetLoading && !fleetError && fleetHosts.length === 0 && (
        <WzEmpty icon="⚙" title="No fleet hosts" body="Ensure QuoxBastion is running and has hosts registered." />
      )}

      {unenrolledHosts.length > 0 && (
        <div className="qx-card qx-card--compact">
          <div className="qx-row qx-row--apart" style={{ marginBottom: 12 }}>
            <div className="qx-section-title" style={{ margin: 0 }}>
              Hosts without Wazuh
              <span className="qx-pill qx-pill--ghost qx-pill--sm" style={{ marginLeft: 8 }}>{unenrolledHosts.length}</span>
            </div>
            <button type="button" className="qx-btn qx-btn--primary qx-btn--sm" onClick={handleBulkDeploy} disabled={bulkDeploying}>
              <WzIcon name="send" /> {bulkDeploying ? 'Sending…' : 'Send all for approval'}
            </button>
          </div>
          <div className="wz-deploy-grid">
            {unenrolledHosts.map((host) => {
              const last = history[host.hostname]
              return (
                <div key={host.hostname} className="qx-card qx-card--compact qx-stack qx-stack--tight" style={{ padding: 14 }}>
                  <div className="qx-row qx-row--apart">
                    <span style={{ fontSize: 14, fontWeight: 600 }}>{host.hostname}</span>
                    <span className="qx-pill qx-pill--ghost qx-pill--xs">{host.role}</span>
                  </div>
                  <div style={{ ...SOFT, fontFamily: 'var(--qx-font-mono)' }}>{host.sshUser}@{host.ip}</div>
                  {last && (
                    <div style={SOFT}>
                      Last deploy: {last.success ? 'ok' : `failed${last.message ? `: ${String(last.message).slice(0, 80)}` : ''}`} ({agoText(last.deployed_at || last.deployedAt)})
                    </div>
                  )}
                  <WzWriteResult result={results[host.hostname]} what={`Deploy to ${host.hostname}`} />
                  <button type="button" className="qx-btn qx-btn--primary qx-btn--sm" style={{ width: '100%', justifyContent: 'center' }}
                    onClick={() => deployOne(host)} disabled={deploying[host.hostname] || results[host.hostname]?.pending}>
                    <WzIcon name="play" /> {deploying[host.hostname] ? 'Sending…' : results[host.hostname]?.pending ? 'Awaiting approval' : 'Deploy agent'}
                  </button>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {enrolledHosts.length > 0 && (
        <div className="qx-card qx-card--compact">
          <div className="qx-section-title" style={{ marginBottom: 8 }}>
            Already enrolled
            <span className="qx-pill qx-pill--ghost qx-pill--sm" style={{ marginLeft: 8 }}>{enrolledHosts.length}</span>
          </div>
          <div className="qx-stack qx-stack--tight">
            {enrolledHosts.map((host) => (
              <div key={host.hostname} className="qx-host-row">
                <StatusDot status="active" />
                <span style={{ flex: 1 }}>{host.hostname}</span>
                <span style={{ ...SOFT, fontFamily: 'var(--qx-font-mono)' }}>{host.ip}</span>
                <span className="qx-pill qx-pill--ghost qx-pill--xs">{host.role}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

// ── Alerts Tab (quox wazuh alerts) ───────────────────────

function AlertsTab({ alerts, loading, error, onRetry }) {
  if (loading) return <WzLoading label="Loading alerts" />
  if (error) return <WzError error={error} onRetry={onRetry} />
  if (!alerts) return null
  if (alerts.length === 0) {
    return <WzEmpty icon="▲" title="No alerts found" body="The indexer returned no alerts. If agents are enrolled, check the manager and indexer." />
  }

  return (
    <div className="qx-stack qx-stack--tight">
      {alerts.map((alert, i) => {
        const mitre = alert.rule?.mitre
        return (
          <div key={alert.id || i} className="qx-card qx-card--compact">
            <div className="qx-row" style={{ marginBottom: 6 }}>
              <span className={`qx-severity qx-severity--${levelSeverity(alert.rule?.level)}`}>{alert.rule?.level ?? '-'}</span>
              <span style={{ fontSize: 13, fontWeight: 500, flex: 1 }}>{alert.rule?.description || 'Unknown'}</span>
              <span style={{ ...SOFT, whiteSpace: 'nowrap' }} title={alert.timestamp || ''}>{alert.timestamp ? agoText(alert.timestamp) : '-'}</span>
            </div>
            <div className="qx-row qx-row--wrap" style={{ gap: 16, ...SOFT }}>
              <span>Agent: {alert.agent?.name || '-'}</span>
              <span>Rule: {alert.rule?.id || '-'}</span>
              {[].concat(mitre?.id || []).length > 0 && <span>MITRE: {[].concat(mitre.id).join(', ')}</span>}
            </div>
            {alert.full_log && (
              <div className="qx-code-block" style={{ fontSize: 11, maxHeight: 80, overflowY: 'auto', marginTop: 6, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                {alert.full_log}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

// ── Vulnerabilities Tab (quox wazuh vulns [--priority]) ──

function VulnsTab({ agents }) {
  const navigate = useNavigate()
  const [selectedAgent, setSelectedAgent] = useState(null)
  const [vulns, setVulns] = useState(null)
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  async function loadVulns(agentId) {
    setSelectedAgent(agentId)
    setLoading(true)
    setError(null)
    try {
      const data = await getVulnerabilities(agentId)
      setVulns(data.data)
      setTotal(data.total ?? data.data.length)
    } catch (err) {
      setError(err)
      setVulns(null)
    } finally {
      setLoading(false)
    }
  }

  const severityCounts = {}
  for (const v of vulns || []) {
    const sev = v.vulnerability?.severity || 'Unknown'
    severityCounts[sev] = (severityCounts[sev] || 0) + 1
  }

  return (
    <div className="qx-stack">
      <WazuhPriorityVulns agents={agents} />

      <div className="qx-card qx-card--compact qx-stack">
        <div className="qx-section-title">Per agent</div>
        <div className="qx-row qx-row--apart" style={{ alignItems: 'flex-end' }}>
          <AgentPicker agents={agents} value={selectedAgent} onChange={loadVulns} disabled={loading} />
          <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" style={{ whiteSpace: 'nowrap' }}
            onClick={() => navigate('/workflow-builder?seed=wazuh.vulnerabilities')}
            title="Open workflow builder pre-seeded with a recurring vulnerability scan">
            <WzIcon name="calendar" /> Schedule recurring scan
          </button>
        </div>

        {loading && <WzLoading label="Loading vulnerabilities" />}
        <WzError error={error} onRetry={selectedAgent ? () => loadVulns(selectedAgent) : undefined} />

        {vulns && vulns.length === 0 && <WzEmpty icon="✓" title="No vulnerabilities" body="No CVEs found on this agent." />}

        {vulns && vulns.length > 0 && (
          <>
            <div className="qx-grid-4">
              <div className="qx-stat"><span className="qx-stat__value">{total}</span><span className="qx-stat__label">Total CVEs</span></div>
              <div className="qx-stat"><span className="qx-stat__value" style={{ color: '#ef4444' }}>{severityCounts.Critical || 0}</span><span className="qx-stat__label">Critical</span></div>
              <div className="qx-stat"><span className="qx-stat__value" style={{ color: '#f97316' }}>{severityCounts.High || 0}</span><span className="qx-stat__label">High</span></div>
              <div className="qx-stat"><span className="qx-stat__value" style={{ color: '#eab308' }}>{severityCounts.Medium || 0}</span><span className="qx-stat__label">Medium</span></div>
            </div>
            {total > vulns.length && <p style={{ ...SOFT, margin: 0 }}>Showing {vulns.length} of {total}, highest score first.</p>}
            <table className="qx-table">
              <thead><tr><th>Severity</th><th>Score</th><th>CVE</th><th>Package</th><th>Description</th></tr></thead>
              <tbody>
                {vulns.map((v, i) => {
                  const vuln = v.vulnerability || {}
                  const pkg = v.package || {}
                  return (
                    <tr key={`${vuln.id}-${i}`}>
                      <td><span className={`qx-severity qx-severity--${vuln.severity?.toLowerCase() || 'info'}`}>{vuln.severity || 'Unknown'}</span></td>
                      <td>{vuln.score?.base ?? '-'}</td>
                      <td><code className="qx-code">{vuln.id || '-'}</code></td>
                      <td style={{ fontSize: 12 }}>{pkg.name || '-'} {pkg.version || ''}</td>
                      <td style={{ fontSize: 12, maxWidth: 300 }}>
                        {vuln.description ? (vuln.description.length > 150 ? `${vuln.description.slice(0, 150)}...` : vuln.description) : '-'}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  )
}

// ── FIM Tab (quox wazuh fim --agent) ─────────────────────

function FIMTab({ agents }) {
  const [selectedAgent, setSelectedAgent] = useState(null)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  async function loadFIM(agentId) {
    setSelectedAgent(agentId)
    setLoading(true)
    setError(null)
    try {
      setData(await getFim(agentId, { limit: 20 }))
    } catch (err) {
      setError(err)
      setData(null)
    } finally {
      setLoading(false)
    }
  }

  const events = data?.events
  return (
    <div className="qx-stack">
      <AgentPicker agents={agents} value={selectedAgent} onChange={loadFIM} disabled={loading} />
      {loading && <WzLoading label="Reading syscheck entries" />}
      <WzError error={error} onRetry={selectedAgent ? () => loadFIM(selectedAgent) : undefined} />
      {events && events.length === 0 && <WzEmpty icon="◫" title="No syscheck entries" body="Wazuh has recorded no watched files for this agent." />}
      {events && events.length > 0 && (
        <>
          {data.total > events.length && <p style={{ ...SOFT, margin: 0 }}>Showing {events.length} of {data.total}.</p>}
          <table className="qx-table">
            <thead><tr><th>When</th><th>Type</th><th>Size</th><th>Owner</th><th>Perm</th><th>File</th></tr></thead>
            <tbody>
              {events.map((f, i) => {
                const when = f.date || f.mtime
                return (
                  <tr key={`${f.file}-${i}`}>
                    <td title={when || ''}>{agoText(when)}</td>
                    <td>{f.type || '-'}</td>
                    <td>{f.size ?? '-'}</td>
                    <td>{f.uname || f.gname ? `${f.uname || '-'}:${f.gname || '-'}` : '-'}</td>
                    <td>{f.perm || '-'}</td>
                    <td style={{ fontFamily: 'var(--qx-font-mono)', fontSize: 12 }}>{f.file || '-'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </>
      )}
    </div>
  )
}

// ── Compliance Tab (quox wazuh sca --agent [--policy]) ───

function ComplianceTab({ agents }) {
  const navigate = useNavigate()
  const [selectedAgent, setSelectedAgent] = useState(null)
  const [policies, setPolicies] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [checks, setChecks] = useState(null) // { policyId, loading, list, total, error }

  async function loadSCA(agentId) {
    setSelectedAgent(agentId)
    setLoading(true)
    setError(null)
    setChecks(null)
    try {
      setPolicies((await getSca(agentId)).policies)
    } catch (err) {
      setError(err)
      setPolicies(null)
    } finally {
      setLoading(false)
    }
  }

  async function loadChecks(policyId) {
    setChecks({ policyId, loading: true })
    try {
      const r = await getSca(selectedAgent, { policyId })
      setChecks({ policyId, list: r.failedChecks || [], total: r.failedTotal })
    } catch (err) {
      setChecks({ policyId, error: err })
    }
  }

  return (
    <div className="qx-stack">
      <div className="qx-row qx-row--apart" style={{ alignItems: 'flex-end' }}>
        <AgentPicker agents={agents} value={selectedAgent} onChange={loadSCA} disabled={loading} />
        <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" style={{ whiteSpace: 'nowrap' }}
          onClick={() => navigate('/workflow-builder?seed=wazuh.compliance')}
          title="Open workflow builder pre-seeded with a recurring compliance scan">
          <WzIcon name="calendar" /> Schedule recurring scan
        </button>
      </div>

      {loading && <WzLoading label="Reading SCA policies" />}
      <WzError error={error} onRetry={selectedAgent ? () => loadSCA(selectedAgent) : undefined} />

      {policies && policies.length === 0 && <WzEmpty icon="✓" title="No SCA policies scanned" body="No compliance assessments found for this agent." />}

      {policies && policies.length > 0 && (
        <div className="qx-stack">
          {policies.map((policy) => {
            const total = (policy.pass || 0) + (policy.fail || 0) + (policy.invalid || 0)
            const score = typeof policy.score === 'number' ? policy.score : (total > 0 ? Math.round(((policy.pass || 0) / total) * 100) : 0)
            const progressMod = score >= 80 ? 'qx-progress--success' : score >= 50 ? 'qx-progress--warn' : 'qx-progress--crit'
            const open = checks?.policyId === policy.policy_id
            return (
              <div key={policy.policy_id || policy.name} className="qx-card qx-card--compact qx-stack qx-stack--tight">
                <div className="qx-row qx-row--apart">
                  <span style={{ fontSize: 14, fontWeight: 500 }}>{policy.name || policy.policy_id || '-'}</span>
                  <span className="qx-percent-value" style={{ color: score >= 80 ? '#22c55e' : score >= 50 ? '#eab308' : '#ef4444', fontSize: 18 }}>
                    {score}<i>%</i>
                  </span>
                </div>
                <div className={`qx-progress ${progressMod}`}><div style={{ width: `${score}%` }} /></div>
                <div className="qx-row qx-row--wrap" style={{ gap: 16, fontSize: 12 }}>
                  <span>{policy.pass ?? '-'} pass</span>
                  <span>{policy.fail ?? '-'} fail</span>
                  <span>{policy.invalid ?? '-'} N/A</span>
                  <span>scanned {agoText(policy.end_scan)}</span>
                  {(policy.fail || 0) > 0 && (
                    <button type="button" className="qx-btn qx-btn--sm" onClick={() => (open ? setChecks(null) : loadChecks(policy.policy_id))}>
                      <WzIcon name="eye" /> {open ? 'Hide failed checks' : 'Failed checks'}
                    </button>
                  )}
                </div>
                {policy.description && <p style={{ ...SOFT, margin: 0 }}>{policy.description}</p>}
                {open && checks.loading && <WzLoading label="Loading failed checks" />}
                {open && <WzError error={checks.error} />}
                {open && checks.list && (
                  checks.list.length === 0 ? <p style={{ margin: 0 }}>No failed checks.</p> : (
                    <table className="qx-table qx-table--dense">
                      <thead><tr><th>ID</th><th>Result</th><th>Title</th><th>Remediation</th></tr></thead>
                      <tbody>
                        {checks.list.map((c) => (
                          <tr key={c.id}>
                            <td>{c.id ?? '-'}</td>
                            <td>{c.result || 'failed'}</td>
                            <td>{c.title || c.description || '-'}</td>
                            <td style={{ fontSize: 12 }}>{c.remediation || '-'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ── Main Panel ───────────────────────────────────────────

export default function WazuhPanel({ activeTab: activeTabProp, onTabChange }) {
  const [internalTab, setInternalTab] = useState('overview')
  const activeTab = activeTabProp ?? internalTab
  const setActiveTab = onTabChange ?? setInternalTab
  const [overview, setOverview] = useState(null)
  const [overviewError, setOverviewError] = useState(null)
  const [agents, setAgents] = useState(null)
  const [agentsError, setAgentsError] = useState(null)
  const [alerts, setAlerts] = useState(null)
  const [alertsError, setAlertsError] = useState(null)
  const [alertsLoading, setAlertsLoading] = useState(false)
  const [loading, setLoading] = useState(true)
  const [lastRefresh, setLastRefresh] = useState(null)

  const fetchData = useCallback(async () => {
    setLoading(true)
    const [o, a] = await Promise.allSettled([getOverview(), getAgents({ limit: '500' })])
    if (o.status === 'fulfilled') { setOverview(o.value); setOverviewError(null) } else { setOverviewError(o.reason); setOverview(null) }
    if (a.status === 'fulfilled') { setAgents(a.value); setAgentsError(null) } else { setAgentsError(a.reason); setAgents(null) }
    setLastRefresh(new Date())
    setLoading(false)
  }, [])

  const fetchAlerts = useCallback(async () => {
    setAlertsLoading(true)
    setAlertsError(null)
    try {
      const data = await getAlerts({ limit: '50' })
      setAlerts(data.data)
    } catch (err) {
      setAlertsError(err)
      setAlerts(null)
    } finally {
      setAlertsLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchData()
    const interval = setInterval(fetchData, 60000)
    return () => clearInterval(interval)
  }, [fetchData])

  useEffect(() => {
    if (activeTab === 'alerts' && !alerts && !alertsLoading && !alertsError) fetchAlerts()
  }, [activeTab, alerts, alertsLoading, alertsError, fetchAlerts])

  function refresh() {
    fetchData()
    if (activeTab === 'alerts') fetchAlerts()
  }

  return (
    <div className="wz-panel">
      <div className="qx-section-title wz-header-row">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#00a9e5" strokeWidth="1.5" aria-hidden="true">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </svg>
        Wazuh SIEM
        {overview?.manager && (
          <span className={`qx-pill qx-pill--sm ${overview.manager.healthy ? 'qx-pill--online' : 'qx-pill--critical'}`}>
            {overview.manager.healthy ? '● Healthy' : '● Unhealthy'}
          </span>
        )}
        {overviewError && <span className="qx-pill qx-pill--sm qx-pill--danger">● Status unreadable</span>}
        <span className="wz-header-spacer" />
        {lastRefresh && <span className="wz-last-refresh">Updated {lastRefresh.toLocaleTimeString()}</span>}
        <button type="button" className="qx-btn qx-btn--sm" onClick={refresh} title="Refresh">
          <WzIcon name="refresh" /> Refresh
        </button>
      </div>

      <div className="qx-tabs qx-tabs--underline qx-tabs--wrap">
        {TABS.map((tab) => (
          <button type="button" key={tab.id} className={`qx-tab${activeTab === tab.id ? ' qx-tab--active' : ''}`} onClick={() => setActiveTab(tab.id)}>
            <span>{tab.icon}</span>
            {tab.label}
          </button>
        ))}
      </div>

      <div className="wz-content">
        {activeTab === 'overview' && <OverviewTab data={overview} loading={loading} error={overviewError} onRetry={fetchData} />}
        {activeTab === 'agents' && <AgentsTab agents={agents} loading={loading} error={agentsError} onRetry={fetchData} />}
        {activeTab === 'setup' && <SetupTab wazuhAgents={agents} />}
        {activeTab === 'alerts' && <AlertsTab alerts={alerts} loading={alertsLoading} error={alertsError} onRetry={fetchAlerts} />}
        {activeTab === 'incidents' && <WazuhIncidentsTab />}
        {activeTab === 'triage' && <WazuhTriageTab />}
        {activeTab === 'coverage' && <WazuhCoverageTab />}
        {activeTab === 'vulnerabilities' && <VulnsTab agents={agents} />}
        {activeTab === 'fim' && <FIMTab agents={agents} />}
        {activeTab === 'compliance' && <ComplianceTab agents={agents} />}
        {activeTab === 'reports' && <WazuhReportsTab agents={agents} />}
        {activeTab === 'hooks' && <WazuhHooksTab />}
      </div>
    </div>
  )
}
