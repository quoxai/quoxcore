/**
 * AccountHealthPanel — YouTube's own vaulted credential status, the connected
 * channel, and the Google token refresh state. YT-O-5b, mirrors
 * src/components/tiktok/AccountHealthPanel.jsx.
 *
 * The Google access token lives about an hour. Since YT-O-2 the connector
 * refreshes it itself (proactively and on a 401) and writes the new token
 * and expiry back to the vault, so the countdown here rolls forward and the
 * "auto-refreshes" note is true. What can still die is the REFRESH token
 * (revoked, or expired after 7 days on a Google app in TESTING mode), which
 * shows as a rejected credential. Countdown turns amber under 15 minutes and
 * red when expired.
 */

import './youtube.css'

export default function AccountHealthPanel({ credentialHealth, channel, refreshState, onRefresh }) {
  const connected = credentialHealth?.connected
  const reason = credentialHealth?.reason
  const statusColor = connected ? 'rgba(52, 211, 153, 0.9)' : 'rgba(248, 113, 113, 0.9)'
  const statusText = connected ? 'Connected' : 'Not Connected'

  const minutesLeft = refreshState?.minutesLeft
  const expiryColor = minutesLeft == null ? 'rgba(255,255,255,0.9)'
    : minutesLeft <= 0 ? 'rgba(248, 113, 113, 0.9)'
    : minutesLeft <= 15 ? 'rgba(251, 191, 36, 0.9)'
    : 'rgba(52, 211, 153, 0.9)'
  const expiryText = minutesLeft == null
    ? null
    : (minutesLeft <= 0
        ? 'Expired (refreshes on next use)'
        : `${minutesLeft} minute${minutesLeft === 1 ? '' : 's'} left`)

  return (
    <div className="yt-panel">
      <div className="yt-panel__header">
        <h3 className="yt-panel__title">Account Health</h3>
        {onRefresh && (
          <button className="yt-panel__action" onClick={onRefresh} title="Refresh">
            &#8635;
          </button>
        )}
      </div>
      <div className="yt-panel__body">
        <div className="yt-health-grid">
          <div className="yt-health-item">
            <span className="yt-health-label">Status</span>
            <span className="yt-health-value" style={{ color: statusColor }}>
              <span className="yt-health-dot" style={{ background: statusColor }} />
              {statusText}
            </span>
          </div>

          <div className="yt-health-item">
            <span className="yt-health-label">Credential</span>
            <span className="yt-health-value">YouTube's own vaulted Google OAuth credential</span>
          </div>

          {channel?.title && (
            <div className="yt-health-item">
              <span className="yt-health-label">Channel</span>
              <span className="yt-health-value">{channel.title}</span>
            </div>
          )}

          {expiryText && (
            <div className="yt-health-item">
              <span className="yt-health-label">Access token expires</span>
              <span className="yt-health-value" style={{ color: expiryColor }}>{expiryText}</span>
            </div>
          )}

          <div className="yt-health-item">
            <span className="yt-health-label">Auto-refresh</span>
            <span className="yt-health-value">
              Yes, the connector refreshes the hourly access token itself
            </span>
          </div>

          <div className="yt-health-item">
            <span className="yt-health-label">Refresh token</span>
            <span className="yt-health-value">
              {refreshState
                ? 'On file (the vault type requires it)'
                : 'No YouTube credential found in the vault'}
            </span>
          </div>

          <div className="yt-health-item">
            <span className="yt-health-label">Daily quota</span>
            <span className="yt-health-value">
              Google allows about 10,000 units a day; one upload costs about 1,600
            </span>
          </div>

          {credentialHealth?.error && (
            <div className="yt-health-item">
              <span className="yt-health-label">Error</span>
              <span className="yt-health-value yt-health-value--error">{credentialHealth.error}</span>
            </div>
          )}

          {!connected && reason === 'token_rejected' && (
            <div className="yt-health-cta">
              <p>
                Hourly expiry is handled for you, so a hard reject means the refresh token
                itself is dead. Re-authorise the YouTube credential in the Vault. If your
                Google app is in TESTING mode, refresh tokens expire after 7 days; publish
                the app to stop that.
              </p>
            </div>
          )}

          {!connected && reason === 'no_credential' && (
            <div className="yt-health-cta">
              <p>
                Add your YouTube access_token, refresh_token, client_id and client_secret
                (api_key is optional) in the Vault to connect.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
