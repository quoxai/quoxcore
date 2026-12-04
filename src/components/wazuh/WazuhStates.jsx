/**
 * Shared loading / error / empty / pending-approval states for the Wazuh panels.
 * An error always shows the collector's own message: an error body is never an empty table.
 */

import { Link } from 'react-router-dom'
import { WzIcon } from './WazuhIcons'

export function WzLoading({ label = 'Loading', detail }) {
  return (
    <div className="qx-stack qx-stack--tight" style={{ alignItems: 'center', padding: '32px 0' }}>
      <div className="qx-spinner" />
      <span>{label}</span>
      {detail && <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.8)' }}>{detail}</span>}
    </div>
  )
}

export function WzError({ error, onRetry }) {
  if (!error) return null
  const text = typeof error === 'string' ? error : (error.message || String(error))
  return (
    <div className="qx-banner qx-banner--error qx-row qx-row--apart" role="alert">
      <span>{text}</span>
      {onRetry && (
        <button type="button" className="qx-btn qx-btn--sm" onClick={onRetry}>
          <WzIcon name="refresh" /> Retry
        </button>
      )}
    </div>
  )
}

export function WzEmpty({ icon = '◉', title, body }) {
  return (
    <div className="qx-empty">
      <span className="qx-empty__icon">{icon}</span>
      <p className="qx-empty__title">{title}</p>
      {body && <p className="qx-empty__body">{body}</p>}
    </div>
  )
}

/**
 * A governed write that was HELD for a human. Nothing has run yet: the copy says
 * "sent for approval", names the approval id, and points at the inbox.
 */
export function WzPendingApproval({ approvalId, what }) {
  return (
    <div className="qx-banner qx-banner--info qx-row qx-row--apart" role="status">
      <span>
        {what ? `${what}: sent for approval.` : 'Sent for approval.'} Nothing has run yet; a person approves it in the inbox
        {approvalId && approvalId !== 'unknown' ? <> (approval <code className="qx-code">{approvalId}</code>)</> : ''}.
      </span>
      <Link className="qx-btn qx-btn--sm" to="/inbox">
        <WzIcon name="inbox" /> Open inbox
      </Link>
    </div>
  )
}

/** The result of a governed write: pending approval, done (the tool's own words), or the error. */
export function WzWriteResult({ result, what }) {
  if (!result) return null
  if (result.error) return <WzError error={result.error} />
  if (result.pending) return <WzPendingApproval approvalId={result.approvalId} what={what} />
  return (
    <div className="qx-banner qx-banner--success" role="status">
      {what ? `${what}: ` : ''}{result.message || 'done'}
    </div>
  )
}
