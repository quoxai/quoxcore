/**
 * DevServersChatSidebar — BOB's resident chat rail for the Dev Suite view.
 *
 * The Dev Suite's own agent is BOB (agentRegistry.js: id `bob`, role "Dev
 * Suite"), already bound to the QuoxAgents InfraChatSidebar as one lane among
 * four. On the Dev Suite view BOB is the ONLY resident, so this is a focused
 * single-agent rail rather than the multi-agent switcher: the agent that owns
 * this surface sits on it.
 *
 * It wraps the shared AgentChatSidebar (the one component behind every agent
 * chat in the dashboard) and gives BOB a Dev-Suite context builder: on each
 * turn it pulls the live dev_servers registry and the recent build receipts
 * the daemon recorded, so BOB's first answer is grounded in what the box
 * actually reports rather than a cold tool call mid-conversation. Same
 * collector routes BOB's own tools use (GET /api/v1/dev-servers, GET
 * /api/v1/build-status) — no new client, no new store.
 */

import { AgentChatSidebar } from '../../chat/AgentChatSidebar'

const BOB = { id: 'bob', name: 'BOB', role: 'Dev Suite', color: '#f59e0b' }

const BOB_SUGGESTIONS = [
  'Which dev servers are registered and verified?',
  'Did the last dashboard build pass?',
  'Any skill packs drifted and needing a sync?',
  'Which hosts have the headless supervisor on?',
  'Verify the collector deploy actually came up',
]

// A single collector GET that fails soft: context grounding is best-effort,
// never a reason to block the turn. BOB's own tools can still fetch live
// mid-conversation if a fetch here misses.
async function getJson(path) {
  try {
    const res = await fetch(`${window.location.origin}/collector${path}`)
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

export default function DevServersChatSidebar() {
  const buildContext = async () => {
    const [serversData, buildData] = await Promise.all([
      getJson('/api/v1/dev-servers'),
      getJson('/api/v1/build-status'),
    ])

    const servers = Array.isArray(serversData?.servers) ? serversData.servers : []
    const verified = servers.filter((s) => s.profile_verified).length
    const provisioned = servers.filter((s) => s.resident_state === 'provisioned').length

    const summary = [
      { label: 'Dev servers registered', value: String(servers.length) },
      { label: 'Profile verified', value: `${verified}/${servers.length}` },
    ]
    if (provisioned > 0) {
      summary.push({ label: 'Resident provisioned', value: `${provisioned} host${provisioned === 1 ? '' : 's'}` })
    }

    const evidence = []
    servers.slice(0, 8).forEach((s) => {
      const caps = (s.enabled_capabilities || [])
        .map((c) => (typeof c === 'string' && c.startsWith('dev.') ? c.slice(4) : c))
      evidence.push({
        label: s.host_id,
        text: [
          s.profile_verified ? 'verified' : 'unverified',
          s.resident_state === 'provisioned' ? 'resident provisioned' : null,
          caps.length ? `caps: ${caps.join(', ')}` : null,
          s.last_seen_at ? `last seen ${new Date(s.last_seen_at).toLocaleString()}` : null,
        ].filter(Boolean).join(' • '),
      })
    })

    const recentBuilds = (buildData?.targets || []).slice(0, 6)
    recentBuilds.forEach((t) => {
      evidence.push({
        label: `${t.target} build`,
        text: [`result ${t.result}`, t.message, t.created_at ? new Date(t.created_at).toLocaleString() : null]
          .filter(Boolean).join(' • '),
      })
    })

    return {
      surface: 'sidebar',
      page: 'Dev Suite',
      panel: 'BOB Dev Suite sidebar',
      focus: {
        type: 'Dev Suite',
        label: 'Dev servers, builds, skill packs, sessions',
        detail: `${servers.length} host${servers.length === 1 ? '' : 's'} registered`,
      },
      summary,
      evidenceTitle: 'Live dev-server registry and recent build receipts',
      evidence,
      instructions: [
        'You are BOB, the Dev Suite\'s own agent: dev servers, builds, skill packs and sessions. ' +
        'Answer from the registry and build receipts in context first, then your own tools. ' +
        'Never call a build green without running bob_verify_deploy first. You are pull-only: ' +
        'never suggest a scheduled or recurring check.',
      ],
    }
  }

  return (
    <AgentChatSidebar
      agentId={BOB.id}
      agentName={BOB.name}
      agentColor={BOB.color}
      agentRole={BOB.role}
      contextBuilder={buildContext}
      suggestions={BOB_SUGGESTIONS}
      sessionPrefix="DEVSUITE_BOB_CHAT"
      vizStorageKey="devsuite-bob-viz-collapsed"
      placeholder="Ask BOB about your dev servers…"
      emptyText="Ask BOB about your dev servers, builds and skill packs…"
      panel={false}
    />
  )
}
