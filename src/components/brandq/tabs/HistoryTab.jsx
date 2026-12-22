import { useEffect, useState } from 'react';
import { getHistory, describeError } from '../lib/api.js';
import { shortDigest } from '../lib/brandShape.js';

/** History: every audited revision, newest first, from GET .../history. */
export default function HistoryTab({ authFetch, orgId, brand }) {
  const [state, setState] = useState({ loading: true, error: null, revisions: [] });

  useEffect(() => {
    let cancelled = false;
    setState({ loading: true, error: null, revisions: [] });
    getHistory(authFetch, orgId, brand.slug)
      .then((d) => { if (!cancelled) setState({ loading: false, error: null, revisions: Array.isArray(d?.revisions) ? d.revisions : [] }); })
      .catch((err) => { if (!cancelled) setState({ loading: false, error: describeError(err), revisions: [] }); });
    return () => { cancelled = true; };
  }, [authFetch, orgId, brand.slug]);

  if (state.loading) return <div className="qx-skeleton qx-skeleton--block" aria-label="Loading history" />;
  if (state.error) return <div className="qx-banner qx-banner--error">{state.error}</div>;
  if (state.revisions.length === 0) {
    return (
      <div className="qx-empty">
        <div className="qx-empty__title">No revisions</div>
        <div className="qx-empty__body">The server returned no revisions for this brand.</div>
      </div>
    );
  }

  return (
    <div className="qx-card" data-testid="brandq-history">
      <table className="qx-table">
        <thead>
          <tr><th>Revision</th><th>When</th><th>By</th><th>Reason</th><th>Digest</th></tr>
        </thead>
        <tbody>
          {state.revisions.map((r) => (
            <tr key={r.revision} className={r.revision === brand.current_revision ? 'qx-table__row--active' : undefined}>
              <td>
                {r.revision}
                {r.revision === brand.current_revision && <span className="qx-pill qx-pill--info qx-pill--xs" style={{ marginLeft: 8 }}>current</span>}
              </td>
              <td>{r.created_at || ''}</td>
              <td>{r.created_by || 'unknown'}</td>
              <td>{r.change_reason || <em>no reason recorded</em>}</td>
              <td title={r.digest}><code className="qx-code">{shortDigest(r.digest)}</code></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
