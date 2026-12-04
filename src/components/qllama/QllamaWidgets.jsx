/**
 * QLLAMA P10: small display primitives for the /qllama page, composed from the
 * global qx-* classes (qx-spark, qx-progress, qx-stat-row, qx-section-title).
 * The only bespoke widget is the braille graph, the btop look the owner asked
 * for, whose layout lives in qllama.css.
 */
import { memo } from 'react'
import { brailleGraph, clamp01 } from './lib/telemetry'

const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

const LEVEL_TO_PROGRESS = { ok: 'qx-progress--success', warn: 'qx-progress--warn', crit: 'qx-progress--crit' }
const LEVEL_TO_SPARK = { ok: 'qx-spark--success', warn: 'qx-spark--warn', crit: 'qx-spark--crit' }

/** Gradient defs the qx-spark line/area classes reference by id. Render once per page. */
export function SparkDefs() {
  return (
    <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}>
      <defs>
        <linearGradient id="qx-spark-grad" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#38bdf8" /><stop offset="100%" stopColor="#a855f7" />
        </linearGradient>
        <linearGradient id="qx-spark-area" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#a855f7" stopOpacity="0.45" /><stop offset="100%" stopColor="#38bdf8" stopOpacity="0" />
        </linearGradient>
      </defs>
    </svg>
  )
}

/** qx-spark sparkline over a numeric series (nulls skipped). Fewer than two points draws nothing. */
export const Spark = memo(function Spark({ values, level, size = 'lg', label, max }) {
  const pts = (values || []).map((v, i) => [i, v]).filter(([, v]) => isNum(v))
  if (pts.length < 2) return <span className="qllama-spark-empty">collecting…</span>
  const n = (values || []).length
  const peak = isNum(max) && max > 0 ? max : Math.max(...pts.map(([, v]) => v), 0.0001)
  const xy = pts.map(([i, v]) => [(i / Math.max(1, n - 1)) * 100, 30 - clamp01(v / peak) * 28 - 1])
  const line = xy.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ')
  const area = `0,30 ${line} 100,30`
  const [lx, ly] = xy[xy.length - 1]
  return (
    <span className={`qx-spark qx-spark--${size} ${LEVEL_TO_SPARK[level] || ''}`} role="img" aria-label={label}>
      <svg viewBox="0 0 100 30" preserveAspectRatio="none">
        <polygon className="qx-spark__area" points={area} />
        <polyline className="qx-spark__line" points={line} vectorEffect="non-scaling-stroke" />
        <circle className="qx-spark__dot" cx={lx} cy={ly} r="1.6" />
      </svg>
    </span>
  )
})

/** btop-style filled braille graph; `tone` picks the cyan or violet gradient. */
export const Braille = memo(function Braille({ values, width = 48, height = 3, max, tone = 'cyan', label }) {
  const rows = brailleGraph(values, { width, height, max })
  return (
    <pre className={`qllama-braille qllama-braille--${tone}`} role="img" aria-label={label}>
      {rows.join('\n')}
    </pre>
  )
})

/** Label + qx-progress + value on one line (the btop meter). */
export function Meter({ label, frac, value, level, testId }) {
  return (
    <div className="qllama-meter" data-testid={testId}>
      <span className="qllama-meter__label">{label}</span>
      <div
        className={`qx-progress qx-progress--slim ${LEVEL_TO_PROGRESS[level] || 'qx-progress--brand'}`}
        style={{ '--qx-progress': clamp01(frac) }}
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={isNum(frac) ? Math.round(clamp01(frac) * 100) : undefined}
      />
      <span className="qllama-meter__value">{value}</span>
    </div>
  )
}

/** One panel: qx-card--compact with a section title and an optional right-hand slot. */
export function Panel({ title, right, children, testId, wide }) {
  return (
    <section className={`qx-card qx-card--compact qllama-panel${wide ? ' qllama-panel--wide' : ''}`} data-testid={testId}>
      <div className="qx-row qx-row--apart qllama-panel__head">
        <div className="qx-section-title">{title}</div>
        {right}
      </div>
      <div className="qx-stack qx-stack--tight">{children}</div>
    </section>
  )
}

export function KV({ label, children }) {
  return (
    <div className="qx-stat-row">
      <span className="qx-stat-row__label">{label}</span>
      <span className="qx-stat-row__value">{children}</span>
    </div>
  )
}

export function NotReported({ what }) {
  return <p className="qllama-note">{what} not reported by this host.</p>
}
