/**
 * useDevboxFeed: DEVSUITE-TERMINAL P12. Polls one owner-only dev-box mirror route on the collector
 * (/api/v1/devbox/repobrain-feed | usage | session-mail) while the tab is visible, and stops while it is hidden.
 * The collector is the source of truth; this only refreshes the view. An error body is never data: only a 2xx with
 * success true sets data; a refusal keeps its status and error_code so the panel can say "owner only" honestly.
 */
import { useState, useEffect, useCallback, useRef } from 'react'

export function useDevboxFeed(path, intervalMs = 15000) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const genRef = useRef(0)

  const load = useCallback(async () => {
    const gen = genRef.current
    try {
      const res = await fetch(`/collector${path}`)
      const body = await res.json().catch(() => null)
      if (genRef.current !== gen) return
      if (!res.ok || !body || body.success !== true) {
        setError({ status: res.status, code: body?.error_code || null, message: body?.error || `HTTP ${res.status}` })
        setData(null)
      } else {
        setData(body)
        setError(null)
      }
    } catch (err) {
      if (genRef.current === gen) setError({ status: 0, code: null, message: err.message })
    } finally {
      if (genRef.current === gen) setLoading(false)
    }
  }, [path])

  useEffect(() => {
    genRef.current++
    let timer = null
    const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
    const start = () => {
      if (timer || !visible()) return
      timer = setInterval(load, intervalMs)
    }
    const stop = () => { if (timer) { clearInterval(timer); timer = null } }
    const onVis = () => {
      if (visible()) { load(); start() } else stop()
    }
    load()
    start()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      genRef.current++
      stop()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [load, intervalMs])

  return { data, error, loading, reload: load }
}

const REFUSAL_CODES = new Set(['owner_only', 'not_operator', 'operator_org_not_configured', 'no_org'])

/** A refusal (not the operator org's owner): the panels render nothing, so customers never see a dev-box card. */
export function isDevboxRefusal(error) {
  return Boolean(error && (error.status === 401 || REFUSAL_CODES.has(error.code)))
}

/** One line for a failure, the same words on every devbox panel. */
export function devboxErrorText(error) {
  if (!error) return ''
  return `${error.message}${error.status ? ` (HTTP ${error.status})` : ''}`
}

export function utcStamp(iso, { date = false } = {}) {
  const d = new Date(iso)
  if (!iso || Number.isNaN(d.getTime())) return '-'
  const t = `${d.toISOString().slice(11, 16)} UTC`
  return date ? `${d.toISOString().slice(0, 10)} ${t}` : t
}
