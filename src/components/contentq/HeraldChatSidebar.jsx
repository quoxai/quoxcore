/**
 * HeraldChatSidebar: thin AgentChatSidebar wrapper for the ContentQ page (CO-P8).
 *
 * HERALD (agent id 'xtwitter', the content lead) queues drafts for publishing.
 * Its content_queue tool goes through the ONE shared approval gate
 * (approvalGate.withApprovalGate) and files a card unless a standing grant covers
 * the slot; approving, scheduling and cancelling a slot stay with a person on the
 * Queue tab or the CLI. Same shared /collector/chat dispatch as every agent.
 */
import { useCallback } from 'react'
import { AgentChatSidebar } from '../chat/AgentChatSidebar'
import { buildContentContext } from './lib/agentContext.js'

const HERALD_SUGGESTIONS = [
  'Queue this draft for X',
  'What is waiting for approval?',
  'Which slots are scheduled this week?',
  'Why does this slot need a person to approve it?',
]

export function HeraldChatSidebar({ tab, draft, brief, slot, collapsed, onToggle, headerExtra }) {
  const contextBuilder = useCallback(
    async () => buildContentContext({ agent: 'herald', tab, draft, brief, slot }),
    [tab, draft, brief, slot],
  )
  return (
    <AgentChatSidebar
      agentId="xtwitter"
      agentName="HERALD"
      agentColor="#1d9bf0"
      agentRole="Content lead"
      contextBuilder={contextBuilder}
      suggestions={HERALD_SUGGESTIONS}
      sessionPrefix={slot ? `HERALD_SLOT_${slot.id}` : 'HERALD_CONTENT'}
      collapsed={collapsed}
      onToggle={onToggle}
      headerExtra={headerExtra}
      placeholder="Ask HERALD to queue a draft or explain the queue..."
    />
  )
}

export default HeraldChatSidebar
