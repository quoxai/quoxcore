/**
 * Grants tab (CO-P8): GET /grants (?all=true adds revoked ones), read-only.
 *
 * A standing grant lets HERALD's queue skip the approval card for exactly one
 * brand + channel + pillar (and never past an always-ask rule). Creating and
 * revoking one is an org owner/admin's own action (the routes require
 * ORG_MANAGE_SETTINGS and refuse agents); this page shows the CLI command for it
 * rather than a button.
 */
import { useState } from 'react';
import { contentApi } from '../lib/api.js';
import { useLoad, LoadError } from '../lib/useLoad.jsx';
import { when } from '../lib/receipt.js';

export default function GrantsView() {
  const [all, setAll] = useState(false);
  const { loading, error, data } = useLoad((o) => contentApi.listGrants(all ? { all: 'true' } : {}, o), [all]);
  const grants = (data && data.grants) || [];
  return (
    <div className="qx-stack" data-testid="contentq-grants">
      <div className="qx-row qx-row--apart qx-row--wrap">
        <label className="qx-checkbox">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
          <span className="qx-checkbox__box" aria-hidden="true" />
          <span>Include revoked</span>
        </label>
        <span className="qx-hint qx-hint--sm">
          Create one (owner or admin): <code className="qx-code">quox content grants grant --brand &lt;brand&gt; --channel x --pillar &lt;pillar&gt;</code>
        </span>
      </div>
      {error && <LoadError error={error} what="standing grants" />}
      {loading && <div className="qx-hint">Loading grants…</div>}
      {!loading && !error && grants.length === 0 && (
        <div className="qx-empty">
          <div className="qx-empty__title">No standing grants</div>
          <div className="qx-empty__body">Every slot HERALD queues asks a person first. That is the default and the safe one.</div>
        </div>
      )}
      {grants.length > 0 && (
        <div className="qx-card">
          <table className="qx-table qx-table--dense">
            <thead><tr><th>Brand</th><th>Channel</th><th>Pillar</th><th>Created</th><th>State</th><th>Revoke (CLI)</th></tr></thead>
            <tbody>
              {grants.map((g) => (
                <tr key={g.id} data-testid="contentq-grant-row" className={g.revoked_at ? 'qx-table__row--muted' : undefined}>
                  <td>{g.brand_id}</td>
                  <td>{g.channel}</td>
                  <td>{g.pillar}</td>
                  <td>{when(g.created_at)} by {g.created_by}</td>
                  <td>
                    {g.revoked_at
                      ? <span className="qx-pill qx-pill--xs qx-pill--ghost">revoked {when(g.revoked_at)}</span>
                      : <span className="qx-pill qx-pill--xs qx-pill--online">live</span>}
                  </td>
                  <td>{g.revoked_at ? '' : <code className="qx-code">quox content grants revoke {g.id}</code>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="qx-hint qx-hint--sm">
        Grants are created and revoked from the CLI by an org owner or admin. The routes refuse an agent, and this page has no button for it on purpose.
      </div>
    </div>
  );
}
