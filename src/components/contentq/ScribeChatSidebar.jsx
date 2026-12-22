/**
 * ScribeChatSidebar: thin AgentChatSidebar wrapper for the ContentQ page (CO-P8).
 *
 * SCRIBE (agent id 'scribe', src/config/entities/assistants/scribe.json) is the
 * contentq writer: briefs, drafts, rewrites and receipt explanations. It talks
 * through the shared ChatEngine / collector /collector/chat dispatch like every
 * other dashboard agent; its tool grant lives server-side (agentTools.js
 * AGENT_TOOLS.scribe) and never includes a queue, approve or grant tool.
 */
import { useCallback } from 'react'
import { AgentChatSidebar } from '../chat/AgentChatSidebar'
import { buildContentContext } from './lib/agentContext.js'

const SCRIBE_SUGGESTIONS = [
  'Explain this draft\'s brand receipt',
  'Rewrite this draft to fix its failed rules',
  'Draft an X post from my latest brief',
  'What would make this piece more mine?',
]

export function ScribeChatSidebar({ tab, draft, brief, slot, collapsed, onToggle, headerExtra }) {
  const contextBuilder = useCallback(
    async () => buildContentContext({ agent: 'scribe', tab, draft, brief, slot }),
    [tab, draft, brief, slot],
  )
  return (
    <AgentChatSidebar
      agentId="scribe"
      agentName="SCRIBE"
      agentColor="#0ea5e9"
      agentRole="Writer"
      contextBuilder={contextBuilder}
      suggestions={SCRIBE_SUGGESTIONS}
      sessionPrefix={draft ? `SCRIBE_DRAFT_${draft.id}` : 'SCRIBE_CONTENT'}
      collapsed={collapsed}
      onToggle={onToggle}
      headerExtra={headerExtra}
      placeholder="Ask SCRIBE to draft, rewrite or explain a receipt..."
    />
  )
}

export default ScribeChatSidebar
