/**
 * SessionMailPanel: DEVSUITE-TERMINAL P12 item 7. A read-only view of the dev box's session-mail inboxes next to
 * Slots: per inbox the unread count (open threads, a post with no reply yet, since session mail has no read
 * receipts) and the latest message headers. The same data `quox devbox mail` reads (GET /api/v1/devbox/session-mail).
 * Owner of the instance operator org only; for anyone else the collector refuses and the panel renders nothing.
 * Nothing here posts, replies or marks anything: replying stays in the terminal (`session-mail reply`).
 */
import { useState } from 'react'
import { useDevboxFeed, devboxErrorText, isDevboxRefusal, utcStamp } from '../../lib/useDevboxFeed'

const MailIcon = (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="M3 7l9 6 9-6" strokeLinejoin="round" />
  </svg>
)

const ChevronIcon = ({ open }) => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"
    style={{ transform: open ? 'rotate(90deg)' : 'none' }}>
    <path d="M9 6l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

function InboxRow({ inbox }) {
  const [open, setOpen] = useState(false)
  return (
    <div data-testid="mail-inbox" data-inbox={inbox.inbox} style={{ borderBottom: '1px solid var(--border, rgba(255,255,255,0.08))', padding: '6px 0', minWidth: 0 }}>
      <button
        type="button"
        className="qx-btn qx-btn--ghost qx-btn--sm"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        data-testid="mail-inbox-toggle"
        style={{ width: '100%', justifyContent: 'space-between' }}
      >
        <span className="qx-row qx-row--tight" style={{ alignItems: 'center', minWidth: 0 }}>
          <ChevronIcon open={open} />
          <code className="qx-code" style={{ overflowWrap: 'anywhere' }}>{inbox.inbox}</code>
        </span>
        <span className="qx-row qx-row--tight" style={{ alignItems: 'center' }}>
          {inbox.unread > 0 && <span className="qx-pill qx-pill--warn qx-pill--xs" data-testid="mail-inbox-unread">{inbox.unread} unread</span>}
          <span style={{ fontSize: 12 }}>{utcStamp(inbox.last_ts, { date: true })}</span>
        </span>
      </button>
      {open && (
        <ul style={{ listStyle: 'none', margin: '6px 0 0 0', padding: 0 }} data-testid="mail-headers">
          {(inbox.latest || []).map((h, i) => (
            <li key={h.id || i} data-testid="mail-header" style={{ fontSize: 13, padding: '3px 0', overflowWrap: 'anywhere' }}>
              <span style={{ fontSize: 12 }}>{utcStamp(h.ts, { date: true })}</span>
              {' · '}<strong>{h.from || '-'}</strong>
              {h.type === 'reply' && <span className="qx-pill qx-pill--ghost qx-pill--xs" style={{ marginLeft: 6 }}>reply</span>}
              {' · '}{h.subject || ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export default function SessionMailPanel({ intervalMs = 30000 }) {
  const { data, error, loading } = useDevboxFeed('/api/v1/devbox/session-mail', intervalMs)
  if (loading || isDevboxRefusal(error)) return null
  const inboxes = data?.inboxes || []
  return (
    <div className="qx-card" data-testid="session-mail" style={{ marginTop: 16, minWidth: 0 }}>
      <div className="qx-row qx-row--apart" style={{ marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
        <div className="qx-row qx-row--tight" style={{ alignItems: 'center' }}>
          {MailIcon}
          <h3 style={{ margin: 0 }}>Session mail</h3>
          <span className="qx-pill qx-pill--ghost qx-pill--xs">read only</span>
        </div>
        {data?.present && (
          <span style={{ fontSize: 13 }} data-testid="session-mail-total">{data.total_unread} unread across {inboxes.length} inboxes</span>
        )}
      </div>
      {error && (
        <div className="qx-empty" data-testid="session-mail-error">
          <div className="qx-empty__title">Session mail unavailable</div>
          <div className="qx-empty__body">{devboxErrorText(error)}</div>
        </div>
      )}
      {data && !data.present && <div data-testid="session-mail-absent">No session-mail directory on this box.</div>}
      {data && data.present && inboxes.length === 0 && <div data-testid="session-mail-empty">No inboxes yet.</div>}
      {data && data.present && inboxes.length > 0 && (
        <div style={{ maxHeight: 420, overflowY: 'auto', minHeight: 0 }}>
          {inboxes.map((i) => <InboxRow key={i.inbox} inbox={i} />)}
        </div>
      )}
      {data && data.present && <div style={{ fontSize: 12, marginTop: 6 }} data-testid="session-mail-note">{data.note}</div>}
    </div>
  )
}
