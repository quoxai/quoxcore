/**
 * CastReplay: read-only replay of a shell session recording (asciicast v2, output only, redacted server-side).
 * DEVSUITE-TERMINAL P11. SnapshotViewer is a routed page (useParams, its pane is not exported), so the Bastion
 * Recordings list replays here instead of touching it. No input is ever wired: the terminal has stdin disabled.
 */
import { useEffect, useRef, useState, useCallback } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { replayDelayMs } from './bastionTerminalModel'

const PlayIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4v16l13-8z" /></svg>
)
const PauseIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 4h4v16H6zM14 4h4v16h-4z" /></svg>
)
const RestartIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" />
  </svg>
)
const SpeedIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path d="M5 18l7-6-7-6zM13 18l7-6-7-6z" />
  </svg>
)

const SPEEDS = [1, 2, 4, 8]

export default function CastReplay({ cast, title, truncated = false }) {
  const containerRef = useRef(null)
  const termRef = useRef(null)
  const timerRef = useRef(null)
  const indexRef = useRef(0)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [position, setPosition] = useState(0)
  const events = cast?.events || []
  const header = cast?.header || {}

  const stop = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
  }, [])

  useEffect(() => {
    if (!containerRef.current) return undefined
    const term = new Terminal({
      cursorBlink: false,
      disableStdin: true,
      fontSize: 13,
      fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
      cols: header.width || 80,
      rows: header.height || 24,
      scrollback: 5000,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(containerRef.current)
    termRef.current = term
    indexRef.current = 0
    setPosition(0)
    setPlaying(events.length > 0)
    return () => {
      stop()
      term.dispose()
      termRef.current = null
    }
  }, [cast]) // eslint-disable-line react-hooks/exhaustive-deps

  const step = useCallback(() => {
    const term = termRef.current
    const i = indexRef.current
    if (!term || i >= events.length) { setPlaying(false); return }
    const [, type, data] = events[i]
    if (type === 'o') term.write(data)
    else if (type === 'r') {
      const m = /^(\d+)x(\d+)$/.exec(data)
      if (m) { try { term.resize(Number(m[1]), Number(m[2])) } catch { /* out of range */ } }
    }
    indexRef.current = i + 1
    setPosition(i + 1)
    if (i + 1 >= events.length) { setPlaying(false); return }
    timerRef.current = setTimeout(step, replayDelayMs(events[i][0], events[i + 1][0], speed))
  }, [events, speed])

  useEffect(() => {
    stop()
    if (playing) timerRef.current = setTimeout(step, 0)
    return stop
  }, [playing, step, stop])

  const restart = () => {
    stop()
    try { termRef.current?.reset() } catch { /* disposed */ }
    indexRef.current = 0
    setPosition(0)
    setPlaying(events.length > 0)
  }

  const nextSpeed = () => setSpeed((s) => SPEEDS[(SPEEDS.indexOf(s) + 1) % SPEEDS.length])

  return (
    <div className="qx-stack" data-testid="cast-replay">
      <div className="qx-row">
        <strong>{title}</strong>
        <span className="qx-pill">read only</span>
        {truncated && <span className="qx-pill">truncated at the size cap</span>}
        <span className="qx-badge">{position} / {events.length}</span>
        <button type="button" className="qx-btn qx-btn--sm qx-btn--ghost" onClick={() => setPlaying((p) => !p)} disabled={!events.length}>
          {playing ? <PauseIcon /> : <PlayIcon />} {playing ? 'Pause' : 'Play'}
        </button>
        <button type="button" className="qx-btn qx-btn--sm qx-btn--ghost" onClick={restart} disabled={!events.length}>
          <RestartIcon /> Restart
        </button>
        <button type="button" className="qx-btn qx-btn--sm qx-btn--ghost" onClick={nextSpeed} title="Replay speed (idle gaps over 2s are shortened)">
          <SpeedIcon /> {speed}x
        </button>
      </div>
      {!events.length && <div className="qx-banner qx-banner--info">This recording has no output.</div>}
      <div className="bastion-cli-terminal">
        <div ref={containerRef} className="bastion-cli-embed" />
      </div>
    </div>
  )
}
