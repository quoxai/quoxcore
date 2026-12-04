/**
 * UptimeKumaChatSidebar: VIGIL (agent id `beacon`), the uptime specialist.
 *
 * Thin AgentChatSidebar wrapper, mirrored from WazuhChatSidebar. Tells the agent
 * which tab is open and the headline counts; the agent reads the rest through its
 * own kuma_* tools. Writes the agent proposes land in the approval inbox, never
 * directly.
 */

import { useCallback } from 'react'
import { AgentChatSidebar } from '../chat/AgentChatSidebar'
import '../activity/activity-chat.css'

const VIGIL_AGENT = { id: 'beacon', name: 'VIGIL', role: 'Uptime specialist', color: '#10b981' }

export const TAB_SUGGESTIONS = {
  status: [
    'What is down right now?',
    'Which monitors have the worst 24h uptime?',
    'Is this status snapshot fresh?',
  ],
  monitors: [
    'List my monitors and what each one checks',
    'Propose a monitor for a new service',
    'Which monitors are paused?',
  ],
  incidents: [
    'Why is the latest incident down?',
    'Diagnose the open incidents',
    'Draft a customer-safe status update for the open incident',
  ],
  coverage: [
    'What am I not watching?',
    'Propose monitors for the unwatched items',
  ],
  reports: [
    'Generate last month\'s SLA report',
    'Verify my latest SLA report',
  ],
  maintenance: [
    'Open a 30 minute maintenance window',
    'Which maintenance windows are active?',
  ],
}

export function UptimeKumaChatSidebar({ orgId, activeTab = 'status', summary, onClose }) {
  const agent = VIGIL_AGENT

  const buildContext = useCallback(async () => {
    const rows = []
    if (summary) {
      rows.push({ label: 'Monitors up', value: summary.up ?? 0 })
      rows.push({ label: 'Monitors down', value: summary.down ?? 0 })
      rows.push({ label: 'Total', value: summary.total ?? 0 })
    }
    return {
      surface: 'sidebar',
      page: 'Uptime Kuma',
      panel: `VIGIL uptime sidebar, ${activeTab} tab`,
      focus: { type: 'Uptime Kuma', label: 'Uptime overview', detail: `Active tab: ${activeTab}` },
      summary: rows,
      instructions: [
        `The user is on the ${activeTab} tab of the Uptime Kuma view. Tailor answers to it.`,
        'Monitor changes, maintenance windows and status-page posts are held for human approval. Say they are awaiting approval, never that they are applied.',
        'Use the kuma_* tools for live data. A stale snapshot (older than 10 minutes) must be reported as stale.',
      ],
    }
  }, [activeTab, summary])

  const headerContent = (
    <div className="acc-header__agent-wrap">
      <button className="acc-header__agent-btn" style={{ '--agent-color': agent.color }} disabled>
        <span className="acc-header__dot" style={{ background: agent.color }} />
        <span className="acc-header__name">{agent.name}</span>
      </button>
      <span className="acc-header__role">{agent.role}</span>
      {onClose && (
        <button className="acc-header__close" onClick={onClose} title="Close sidebar" aria-label="Close sidebar">×</button>
      )}
    </div>
  )

  return (
    <AgentChatSidebar
      agentId="beacon"
      agentName={agent.name}
      agentColor={agent.color}
      agentRole={agent.role}
      headerContent={headerContent}
      contextBuilder={buildContext}
      suggestions={TAB_SUGGESTIONS[activeTab] || TAB_SUGGESTIONS.status}
      sessionPrefix={`KUMA_VIGIL_${orgId || 'NONE'}`}
      vizStorageKey="kuma-vigil-viz-collapsed"
      placeholder="Ask VIGIL about your uptime..."
      emptyText={<span className="kuma-ws__hint">Ask VIGIL what is down, why, and what you are not watching...</span>}
    />
  )
}

export default UptimeKumaChatSidebar
