/**
 * DoneEngineBoard: the estate scoreboard and can-ship gate inside the Dev Suite DoneEngine tab
 * (DEVSUITE-TERMINAL P12). The mirror of `quox done board`; the can-ship verdict is left to `quox done check`.
 *
 * Data: GET /collector/api/v1/doneengine/board (the host timer's board reading, org-gated) and
 * GET /collector/api/v1/doneengine/packs/launch-spine (the subjects `quox done check` judges by default, owner org only).
 * Both are reads of files the engine already wrote; nothing is re-measured here. Mapping lives in
 * ./doneEngineScoreboard.js. Composition only, qx classes, no bespoke CSS.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { scoreboardRows, boardSummary } from './doneEngineScoreboard.js'

const CHECK_PACK = 'launch-spine'

const RUNG_PILL = { pass: ['qx-pill--ok', 'pass'], fail: ['qx-pill--danger', 'fail'], unknown: ['qx-pill--warn', 'unknown'] }

function Rung({ rung, title }) {
  const [cls, label] = RUNG_PILL[rung.state] || RUNG_PILL.unknown
  return <span className={`qx-pill qx-pill--sm ${cls}`} title={title}>{label}</span>
}

function ageLabel(ms) {
  if (ms == null) return 'unknown age'
  const m = Math.floor(ms / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  return h < 48 ? `${h}h ${m % 60}m ago` : `${Math.floor(h / 24)}d ago`
}

async function readJson(url) {
  const res = await fetch(url)
  const body = await res.json().catch(() => null)
  if (!res.ok) return { error: { status: res.status, message: body?.message || body?.error || `HTTP ${res.status}` } }
  return { body }
}

export default function DoneEngineBoard() {
  const [board, setBoard] = useState(null)
  const [pack, setPack] = useState(null)
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState('blocked')
  const gen = useRef(0)

  const load = useCallback(async () => {
    const mine = gen.current
    const [b, p] = await Promise.all([
      readJson('/collector/api/v1/doneengine/board').catch((err) => ({ error: { status: 0, message: err.message } })),
      readJson(`/collector/api/v1/doneengine/packs/${CHECK_PACK}`).catch((err) => ({ error: { status: 0, message: err.message } })),
    ])
    if (gen.current !== mine) return
    setBoard(b)
    setPack(p)
    setLoading(false)
  }, [])

  useEffect(() => {
    gen.current++
    load()
    const t = setInterval(load, 60000) // the board timer writes hourly
    return () => { gen.current++; clearInterval(t) }
  }, [load])

  const data = board?.body
  const rows = useMemo(() => scoreboardRows(data?.board), [data])
  const summary = useMemo(() => boardSummary(data?.board), [data])
  const spec = pack?.body?.pack || null
  const shown = filter === 'blocked' ? rows.filter((r) => r.blockers.length || r.rungs.build.state !== 'pass' || r.rungs.deploy.state !== 'pass') : rows

  if (loading) return <div className="qx-skeleton qx-skeleton--line-md" style={{ width: '60%', marginTop: 16 }} data-testid="doneengine-board-loading" />

  return (
    <div style={{ marginTop: 20 }} data-testid="doneengine-board">
      <div className="qx-row qx-row--apart" style={{ marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
        <h4 style={{ margin: 0 }}>Estate scoreboard</h4>
        {data && <span className="qx-hint">board read {ageLabel(data.age_ms)} · mirrors <code className="qx-code">quox done board</code></span>}
      </div>

      {board?.error && (
        <div className="qx-empty" data-testid="doneengine-board-error">
          <div className="qx-empty__title">{board.error.status === 404 ? 'No board reading' : 'Board unavailable'}</div>
          <div className="qx-empty__body">{board.error.message}</div>
        </div>
      )}

      {data && (
        <>
          {data.stale && (
            <div className="qx-banner qx-banner--warn" style={{ marginBottom: 12 }} data-testid="doneengine-board-stale">
              This board reading is {ageLabel(data.age_ms)} old. Run <code className="qx-code">quox done board</code> for a live one.
            </div>
          )}

          <div className="qx-card qx-card--compact" style={{ marginBottom: 14 }} data-testid="doneengine-canship">
            <div className="qx-row qx-row--apart" style={{ marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
              <strong>Can it ship?</strong>
              <span className="qx-hint">pack {spec?.id || CHECK_PACK}{spec?.version ? ` v${spec.version}` : ''}</span>
            </div>
            <div className="qx-hint" data-testid="doneengine-canship-command">
              The verdict comes from the engine only: run <code className="qx-code">quox done check</code> for
              {' '}the whole pack. No reading on this host carries it, so this tab does not work one out.
            </div>
            {pack?.error && <div className="qx-hint" data-testid="doneengine-canship-error">Pack unavailable: {pack.error.message}</div>}
            {spec && spec.subjects.length > 0 && (
              <ul className="qx-hint" style={{ margin: '8px 0 0', paddingLeft: 18 }} data-testid="doneengine-canship-subjects">
                {spec.subjects.map((sub) => (
                  <li key={sub.surface}><code className="qx-code">quox done check {sub.surface}</code></li>
                ))}
              </ul>
            )}
          </div>

          <div className="qx-stat-row" style={{ marginBottom: 14 }} data-testid="doneengine-board-summary">
            <div className="qx-stat">
              <div className="qx-stat__value">{summary.surfaces}</div>
              <div className="qx-stat__label">surfaces · mean score {summary.mean_score ?? '-'} ({summary.rated} rated)</div>
            </div>
            {['build', 'deploy', 'prove'].map((k) => (
              <div className="qx-stat" key={k}>
                <div className="qx-stat__value">{summary[k].pass}/{summary.surfaces}</div>
                <div className="qx-stat__label">{k.toUpperCase()} pass · {summary[k].fail} fail · {summary[k].unknown} unknown</div>
              </div>
            ))}
          </div>

          <div className="qx-seg" role="tablist" style={{ marginBottom: 10 }}>
            <button type="button" role="tab" aria-selected={filter === 'blocked'} className={`qx-seg__btn${filter === 'blocked' ? ' qx-seg__btn--active' : ''}`} onClick={() => setFilter('blocked')}>
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true"><path d="M12 9v4M12 17h.01" /><circle cx="12" cy="12" r="10" /></svg>
              Not done ({rows.filter((r) => r.blockers.length || r.rungs.build.state !== 'pass' || r.rungs.deploy.state !== 'pass').length})
            </button>
            <button type="button" role="tab" aria-selected={filter === 'all'} className={`qx-seg__btn${filter === 'all' ? ' qx-seg__btn--active' : ''}`} onClick={() => setFilter('all')}>
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" /></svg>
              All ({rows.length})
            </button>
          </div>

          <table className="qx-table" data-testid="doneengine-board-surfaces">
            <thead>
              <tr><th>Surface</th><th>Score</th><th>BUILD</th><th>DEPLOY</th><th>PROVE</th><th>Blockers</th></tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.surface}>
                  <td><code className="qx-code">{r.surface}</code>{r.repo && <div className="qx-hint">{r.repo}</div>}</td>
                  <td>{r.score ?? 'unrated'}</td>
                  <td>
                    <Rung rung={r.rungs.build} title={`attested ${r.rungs.build.attested.passed}/${r.rungs.build.attested.total} · machine ${r.rungs.build.machine.passed}/${r.rungs.build.machine.total}, never summed`} />
                    {r.rungs.build.unknown.length > 0 && <div className="qx-hint">{r.rungs.build.unknown.join('; ')}: no evidence</div>}
                  </td>
                  <td>
                    <Rung rung={r.rungs.deploy} title={r.rungs.deploy.services.join(', ') || 'no services mapped'} />
                    <div className="qx-hint">{r.rungs.deploy.status || 'not mapped'}{r.rungs.deploy.evidence ? ` · ${r.rungs.deploy.evidence}` : ''}</div>
                  </td>
                  <td><Rung rung={r.rungs.prove} title={r.rungs.prove.label} /></td>
                  <td className="qx-hint">{r.blockers.length ? r.blockers.join('; ') : 'none'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  )
}
