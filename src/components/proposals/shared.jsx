/**
 * QUOXPROPOSALS P3: small shared atoms for the proposals pages (risk and state
 * chips, the error banner, button icons). Global .qx-* classes only.
 */

const RISK_HUE = { low: 'green', medium: 'amber', high: 'orange', critical: 'red' };
const STATE_HUE = { pending: 'sky', approved: 'green', rejected: 'red', superseded: 'slate', expired: 'slate' };
const STATE_LABEL = { pending: 'Waiting', approved: 'Approved', rejected: 'Rejected', superseded: 'Replaced', expired: 'Expired' };

export function RiskChip({ risk }) {
  if (!risk) return null;
  return (
    <span className={`qx-chip qx-chip--xs qx-chip--static qx-chip--hue-${RISK_HUE[risk] || 'slate'}`} data-testid="risk-chip">
      {risk} risk
    </span>
  );
}

export function StateChip({ state }) {
  if (!state) return null;
  return (
    <span className={`qx-chip qx-chip--xs qx-chip--static qx-chip--hue-${STATE_HUE[state] || 'slate'}`} data-testid="state-chip">
      {STATE_LABEL[state] || state}
    </span>
  );
}

/** Shows the HTTP status of a failed read: an error body is never shown as data. */
export function ErrorBanner({ error, what, onRetry }) {
  if (!error) return null;
  const status = error.status ? `HTTP ${error.status}` : 'network error';
  return (
    <div className="qx-banner qx-banner--error" role="alert">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
        <span>
          Could not load {what} ({status}{error.code ? `, ${error.code}` : ''}).
          {error.body && error.body.message ? ` ${error.body.message}` : ''}
        </span>
        {onRetry && (
          <button type="button" className="qx-btn qx-btn--sm qx-btn--ghost" onClick={onRetry}>
            <IconReload /> Try again
          </button>
        )}
      </div>
    </div>
  );
}

const svgProps = { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };

export function IconReload() {
  return <svg {...svgProps}><path d="M21 12a9 9 0 1 1-3-6.7" /><polyline points="21 3 21 9 15 9" /></svg>;
}
export function IconCheck() {
  return <svg {...svgProps}><polyline points="20 6 9 17 4 12" /></svg>;
}
export function IconX() {
  return <svg {...svgProps}><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>;
}
export function IconBack() {
  return <svg {...svgProps}><polyline points="15 18 9 12 15 6" /></svg>;
}
export function IconFile() {
  return <svg {...svgProps} width={26} height={26}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><polyline points="9 15 11 17 15 13" /></svg>;
}
