/**
 * QLLAMA P10: page-visibility-aware polling for one host. Every few seconds,
 * while the tab is visible, it reads the P2 status probe and the hardware feed
 * through the QLLAMA client, and appends the newest snapshot's numbers to small
 * client-side rings that feed the live braille graphs.
 *
 * The rings are DISPLAY ONLY: nothing here is stored, and a fresh tab shows the
 * same page (the hour-long sparklines come from the server's per-minute history).
 * A hidden tab stops polling; it resumes, with an immediate read, on return.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { pushRing, cpuLoad, gpuSummary, powerSummary, windowStats, spoolSummary } from './lib/telemetry'

export const POLL_MS = 4000
export const RING_SIZE = 96

const EMPTY_RINGS = { package_w: [], cpu: [], gpu: [], tps: [], max_c: [], busy: [] }

function isVisible() {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

export function useQllamaLive(client, hostId, { intervalMs = POLL_MS } = {}) {
  const [state, setState] = useState({ loading: true, status: null, statusError: null, hw: null, hwError: null, updatedAt: null })
  const [rings, setRings] = useState(EMPTY_RINGS)
  const [visible, setVisible] = useState(isVisible)
  const lastTs = useRef(null)
  const timer = useRef(null)
  const alive = useRef(true)

  const tick = useCallback(async () => {
    if (!client || !hostId) return
    const [st, hw] = await Promise.allSettled([client.status(hostId), client.hw(hostId)])
    if (!alive.current) return
    const statusRow = st.status === 'fulfilled' ? (st.value?.hosts || []).find((h) => h.id === hostId) || st.value?.hosts?.[0] || null : null
    setState((prev) => ({
      loading: false,
      status: st.status === 'fulfilled' ? statusRow : prev.status,
      statusError: st.status === 'rejected' ? st.reason : null,
      hw: hw.status === 'fulfilled' ? hw.value : prev.hw,
      hwError: hw.status === 'rejected' ? hw.reason : null,
      updatedAt: Date.now(),
    }))
    const snap = hw.status === 'fulfilled' && hw.value?.available ? hw.value.latest : null
    if (snap && snap.ts !== lastTs.current) {
      lastTs.current = snap.ts
      const p = powerSummary(snap)
      const g = gpuSummary(snap)
      const w = windowStats(snap, '5m')
      const sp = spoolSummary(snap)
      setRings((r) => ({
        package_w: pushRing(r.package_w, p.package_w, RING_SIZE),
        cpu: pushRing(r.cpu, cpuLoad(snap), RING_SIZE),
        gpu: pushRing(r.gpu, g.active, RING_SIZE),
        tps: pushRing(r.tps, w?.gen_tps ?? 0, RING_SIZE),
        max_c: pushRing(r.max_c, snap?.hw?.temps?.summary?.max_c ?? null, RING_SIZE),
        busy: pushRing(r.busy, sp?.busy_slots ?? null, RING_SIZE),
      }))
    }
  }, [client, hostId])

  // New host: clear the rings so one machine's graph never continues another's.
  useEffect(() => {
    lastTs.current = null
    setRings(EMPTY_RINGS)
    setState({ loading: true, status: null, statusError: null, hw: null, hwError: null, updatedAt: null })
  }, [hostId])

  useEffect(() => {
    const onVis = () => setVisible(isVisible())
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis)
    return () => { if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis) }
  }, [])

  useEffect(() => {
    alive.current = true
    if (!visible || !client || !hostId) return () => { alive.current = false }
    let cancelled = false
    const loop = async () => {
      await tick()
      if (!cancelled) timer.current = setTimeout(loop, intervalMs)
    }
    loop()
    return () => {
      cancelled = true
      alive.current = false
      if (timer.current) clearTimeout(timer.current)
    }
  }, [visible, client, hostId, intervalMs, tick])

  return { ...state, rings, live: visible, refresh: tick }
}

export default useQllamaLive
