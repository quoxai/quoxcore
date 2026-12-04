/**
 * QllamaChatSidebar: thin AgentChatSidebar wrapper for the QLLAMA agent (agent id
 * `qllama`, plugin agent of local-inference). The context names the host on
 * screen and the numbers the page is showing, so "why is it slow?" is answered
 * against the same measurements; addresses are never put in the context.
 */
import { useCallback } from 'react'
import { AgentChatSidebar } from '../chat/AgentChatSidebar'
import { powerSummary, gpuSummary, memorySummary, thermalState, powerSource, windowStats, fmtPct, fmtWatts, fmtTps } from './lib/telemetry'

export const QLLAMA_SUGGESTIONS = [
  'Is my Ollama up?',
  'Which models are loaded and how long until they unload?',
  'Why is generation slow right now?',
  'What model would run well on this machine?',
  'Is this host running hot or throttling?',
  'How much memory is left for another model?',
]

export default function QllamaChatSidebar({ host, status, snapshot, collapsed, onToggle }) {
  const contextBuilder = useCallback(async () => {
    const summary = [{ label: 'Host on screen', value: host ? `${host.name || host.id} (${host.engine || 'ollama'}, id ${host.id})` : 'none selected' }]
    const evidence = []
    if (status) {
      summary.push({ label: 'Ollama', value: status.reachable ? `reachable, version ${status.ollama_version || 'unknown'}` : `not reachable${status.error?.message ? `: ${status.error.message}` : ''}` })
      if (Array.isArray(status.loaded)) summary.push({ label: 'Loaded models', value: status.loaded.map((m) => m.name).join(', ') || 'none' })
      if (Array.isArray(status.installed)) summary.push({ label: 'Installed models', value: String(status.installed.length) })
    }
    if (snapshot) {
      const p = powerSummary(snapshot)
      const g = gpuSummary(snapshot)
      const m = memorySummary(snapshot)
      const t = thermalState(snapshot)
      const b = powerSource(snapshot)
      const w = windowStats(snapshot, '5m')
      evidence.push({ label: 'Chip', text: snapshot.host?.chip || snapshot.hw?.chip || 'unknown' })
      evidence.push({ label: 'Power', text: `package ${fmtWatts(p.package_w)}, GPU ${fmtWatts(p.gpu_w)}, CPU ${fmtWatts(p.cpu_w)}` })
      evidence.push({ label: 'GPU', text: `active ${fmtPct(g.active, 1)}` })
      evidence.push({ label: 'Memory', text: `RAM ${fmtPct(m.ram_frac)}, swap ${fmtPct(m.swap_frac)}, pressure ${m.pressure_pct ?? 'n/a'}%` })
      evidence.push({ label: 'Thermal', text: t ? (t.throttled ? 'THROTTLED' : 'not throttled') : 'not reported' })
      if (b) evidence.push({ label: 'Power source', text: b.on_battery ? `ON BATTERY ${b.percent ?? '?'}%` : 'on AC' })
      evidence.push({ label: 'Decode (5 min)', text: fmtTps(w?.gen_tps) })
    } else {
      evidence.push({ label: 'Hardware feed', text: 'none yet for this host (qllama --push not running)' })
    }
    return {
      surface: 'qllama',
      page: '/qllama',
      panel: 'QLLAMA local inference monitor',
      focus: host
        ? { type: 'Local inference host', label: host.name || host.id, id: host.id }
        : { type: 'QLLAMA view', label: 'Local model servers' },
      summary,
      evidenceTitle: 'What the page is showing',
      evidence,
      instructions: [
        'You are QLLAMA. The user is looking at the live monitor for the host above. Use your llama_* read tools to measure before answering, and say what you measured and what you are guessing.',
        host ? `"This host" or "it" means host id ${host.id}.` : 'No host is selected: list the org hosts first.',
      ],
    }
  }, [host, status, snapshot])

  return (
    <AgentChatSidebar
      agentId="qllama"
      agentName="QLLAMA"
      agentColor="#a3e635"
      agentRole="Local Inference"
      contextBuilder={contextBuilder}
      suggestions={QLLAMA_SUGGESTIONS}
      collapsed={collapsed}
      onToggle={onToggle}
      placeholder={host ? `Ask QLLAMA about ${host.name || host.id}...` : 'Ask QLLAMA...'}
      sessionPrefix="QLLAMA_SIDEBAR"
    />
  )
}
