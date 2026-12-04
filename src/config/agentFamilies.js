// Agent families: the ONE definition of how system agents are grouped.
//
// A family says what an agent DOES. A bundle (agent `bundles: []`) says what a
// customer BUYS, and never decides the family. Every system agent in
// agentRegistry.js and src/config/entities/assistants/*.json carries exactly
// one `family` id from this list; src/test/agentFamilies.test.js fails the
// suite when one is missing, unknown, or the JS and JSON copies disagree.
//
// Display metadata only: family must never feed delegation, permissions or
// tool scope. Approved mapping: docs/AGENT_FAMILY_TAXONOMY_PROPOSAL.md (rev 3).

export const AGENT_FAMILIES = [
  { id: 'command', label: 'Command', order: 1, colour: '#f5c542',
    blurb: 'The orchestrator that routes every request.' },
  { id: 'devops', label: 'DevOps', order: 2, colour: '#3b82f6',
    blurb: 'Deploy, run, network and recover the estate.' },
  { id: 'monitoring', label: 'Monitoring', order: 3, colour: '#06b6d4',
    blurb: 'Watch the estate and say what changed.' },
  { id: 'secops', label: 'SecOps', order: 4, colour: '#ef4444',
    blurb: 'Detect threats and test our own defences.' },
  { id: 'development', label: 'Development', order: 5, colour: '#8b5cf6',
    blurb: 'Build, test and ship code, tools and workflows.' },
  { id: 'assistantq', label: 'AssistantQ · Office & Productivity', order: 6, colour: '#10b981',
    blurb: 'Calendars, inboxes, notes, tasks, contacts and approvals.' },
  { id: 'knowledge', label: 'Knowledge', order: 7, colour: '#f59e0b',
    blurb: 'Research, recall and documents.' },
  { id: 'marketing', label: 'Marketing', order: 8, colour: '#ec4899',
    blurb: 'Social, SEO, media and market signals.' },
  { id: 'voice', label: 'Voice', order: 9, colour: '#14b8a6',
    blurb: 'Phone and live voice.' },
  { id: 'governance', label: 'Governance & Runtime', order: 10, colour: '#84cc16',
    blurb: 'Evidence, settings, plans, the tool catalogue, and the runtime conductors that keep the platform honest.' },
]

export const AGENT_FAMILY_IDS = AGENT_FAMILIES.map(f => f.id)

const BY_ID = Object.fromEntries(AGENT_FAMILIES.map(f => [f.id, f]))

export function getAgentFamily(id) {
  return BY_ID[id] || null
}

export function isAgentFamily(id) {
  return Object.prototype.hasOwnProperty.call(BY_ID, id)
}
