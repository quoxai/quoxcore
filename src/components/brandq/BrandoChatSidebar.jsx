/**
 * BrandoChatSidebar: thin AgentChatSidebar wrapper for the BrandQ page (CO P8).
 *
 * Follows ScoutChatSidebar.jsx: contextBuilder only, pass-through
 * collapsed/onToggle. BRANDO talks through the shared ChatEngine /
 * collector chat dispatch (agentId 'brando', src/config/entities/assistants/
 * brando.json); its brand_* tools read and record through the governed
 * collector path, never through this page.
 */

import { useCallback } from 'react'
import { AgentChatSidebar } from '../chat/AgentChatSidebar'

const BRANDO_SUGGESTIONS = [
  'What is missing from this brand profile?',
  'Ask me the next questions to fill the gaps',
  'Which rules apply on this channel?',
  'Is this paragraph on brand?',
]

export function BrandoChatSidebar({ brand, revision, digest, tab, collapsed, onToggle }) {
  const contextBuilder = useCallback(async () => ({
    surface: 'brandq',
    page: brand ? `/brand?brand=${brand.slug}&tab=${tab}` : '/brand',
    panel: `BrandQ: ${tab}`,
    focus: brand ? `${brand.name} (${brand.slug}), revision ${revision ?? brand.current_revision}` : 'no brand selected',
    evidence: {
      brand: brand ? { id: brand.id, slug: brand.slug, name: brand.name, is_default: brand.is_default, domains: brand.domains } : null,
      revision: revision ?? null,
      digest: digest ?? null,
      tab,
    },
    instructions: 'Answer from what your brand_* tools return this turn, citing where each value came from. This page is read-only: rule changes, archive and the default brand are made with the quox brand CLI or by an admin.',
  }), [brand, revision, digest, tab])

  return (
    <AgentChatSidebar
      agentId="brando"
      agentName="BRANDO"
      agentColor="#f59e0b"
      agentRole="Brand Strategist"
      contextBuilder={contextBuilder}
      suggestions={BRANDO_SUGGESTIONS}
      sessionPrefix={brand ? `BRANDO_${brand.slug}` : 'BRANDO'}
      collapsed={collapsed}
      onToggle={onToggle}
      placeholder="Ask BRANDO about this brand, its gaps or its rules..."
    />
  )
}

export default BrandoChatSidebar
