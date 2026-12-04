/**
 * GovernedActivityPanel — the org's governed write history, shared shape.
 * YT-O-5b, generalised from src/components/tiktok/ActivityPanel.jsx.
 *
 * Reads the REAL approval trail (the card trail IS the ledger). The caller
 * maps its plugin's /activity items to rows:
 *   { approval_id, status, kind_label, title, lines?: string[], error?,
 *     agent_id?, created_at?, link?: url }
 * and passes brand: { name, accent } plus the copy for the link and empty
 * state. Only YouTube consumes this today; the other four plugins keep their
 * own panels until a coordinated bundle re-sign (see STATUS_AND_LIMITS).
 */

import './governed-activity.css'

const STATUS_STYLES = {
  awaiting_approval: { label: 'Awaiting approval', color: 'rgba(251, 191, 36, 0.9)' },
  executing: { label: 'Executing', color: 'rgba(96, 165, 250, 0.9)' },
  published: { label: 'Approved and done', color: 'rgba(52, 211, 153, 0.9)' },
  denied: { label: 'Denied', color: 'rgba(148, 163, 184, 0.9)' },
  failed: { label: 'Failed', color: 'rgba(248, 113, 113, 0.9)' },
}

export default function GovernedActivityPanel({
  rows = [],
  loading = false,
  error = null,
  linkLabel = 'Open',
  emptyText = 'No governed writes yet.',
  brand = {},
  onRefresh,
}) {
  const accent = brand.accent || 'rgba(255, 255, 255, 0.9)'
  return (
    <div className="ga-panel" style={{ '--ga-accent': accent }}>
      <div className="ga-panel__header">
        <h3 className="ga-panel__title">{'\u{1F4DC}'} Activity</h3>
        <div className="ga-panel__meta">
          <span>
            {rows.length} governed write{rows.length === 1 ? '' : 's'}
          </span>
          {onRefresh && (
            <button className="ga-panel__action" onClick={onRefresh} title="Refresh">&#8635;</button>
          )}
        </div>
      </div>
      <div className="ga-panel__body">
        {loading && rows.length === 0 ? (
          <p className="ga-loading">Loading activity...</p>
        ) : error ? (
          <p className="ga-error">{error}</p>
        ) : rows.length === 0 ? (
          <p className="ga-empty">{emptyText}</p>
        ) : (
          rows.map((row) => {
            const s = STATUS_STYLES[row.status] || { label: row.status, color: 'rgba(255,255,255,0.7)' }
            return (
              <div key={row.approval_id} className="ga-row">
                <div className="ga-row__head">
                  <span className="ga-chip" style={{ color: s.color }}>
                    <span className="ga-chip__dot" style={{ background: s.color }} />
                    {s.label}
                  </span>
                  <span className="ga-row__kind">
                    {row.kind_label}
                    {row.agent_id ? ` · via ${row.agent_id}` : ''}
                    {row.created_at ? ` · ${new Date(row.created_at).toLocaleString()}` : ''}
                  </span>
                </div>
                <div className="ga-row__title">{row.title || '(untitled)'}</div>
                {(row.lines || []).map((line, i) => (
                  <div key={i} className="ga-row__line">{line}</div>
                ))}
                {row.error && <div className="ga-row__error">{row.error}</div>}
                {row.link && (
                  <a className="ga-row__link" href={row.link} target="_blank" rel="noopener noreferrer">
                    {linkLabel}
                  </a>
                )}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
