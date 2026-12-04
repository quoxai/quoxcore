/**
 * QUOXPROPOSALS P3: /proposals, the list of proposals for the current org.
 * Reads GET /api/v1/proposals through the authenticated client. Filters:
 * waiting (pending), decided (approved or rejected), all.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { FILTERS, createProposalsApi, ageOf } from './lib/api.js';
import { RiskChip, StateChip, ErrorBanner, IconFile } from './shared.jsx';

const EMPTY_TEXT = {
  pending: 'Nothing is waiting for a decision.',
  decided: 'Nothing has been approved or rejected yet.',
  all: 'There are no proposals in this organisation yet.',
};

export default function ProposalsView() {
  const { authFetch } = useAuth();
  const api = useMemo(() => createProposalsApi({ fetchFn: authFetch }), [authFetch]);
  const [filter, setFilter] = useState('pending');
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await api.list(filter));
    } catch (err) {
      setItems([]);
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [api, filter]);

  useEffect(() => { load(); }, [load]);

  return (
    <div className="qx-view">
      <div className="qx-card" style={{ padding: 20, flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
        <header style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ minWidth: 0 }}>
            <h2 style={{ margin: 0 }}>Proposals</h2>
            <p style={{ margin: '4px 0 0' }}>Changes an agent or service wants to make. Nothing runs until a person approves it.</p>
          </div>
          <div className="qx-seg" role="tablist" aria-label="Filter proposals">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={filter === f.id}
                className={`qx-seg__btn${filter === f.id ? ' qx-seg__btn--active' : ''}`}
                onClick={() => setFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
        </header>

        <ErrorBanner error={error} what="proposals" onRetry={load} />

        {loading && <div className="qx-skeleton qx-skeleton--block" aria-label="Loading proposals" style={{ height: 120 }} />}

        {!loading && !error && items.length === 0 && (
          <div className="qx-empty" data-testid="proposals-empty">
            <div className="qx-empty__icon"><IconFile /></div>
            <div className="qx-empty__title">{EMPTY_TEXT[filter]}</div>
            <div className="qx-empty__body">
              A proposal is a change an agent or a service asks permission to make, such as sending a message or
              changing a setting. It shows exactly what would run and how risky it is. You approve or reject it here,
              and every decision is kept as a receipt.
            </div>
          </div>
        )}

        {!loading && !error && items.length > 0 && (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }} aria-label="Proposals">
            {items.map((p) => (
              <li key={p.id}>
                <Link
                  to={`/proposals/${encodeURIComponent(p.id)}`}
                  className="qx-action-card"
                  data-testid="proposal-row"
                  style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', textDecoration: 'none', color: 'inherit', minWidth: 0 }}
                >
                  <span style={{ flex: '1 1 200px', minWidth: 0, fontWeight: 600, overflowWrap: 'anywhere' }}>
                    {p.title || `Proposal ${p.id}`}
                  </span>
                  <span style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                    <StateChip state={p.effective_state} />
                    <RiskChip risk={p.risk} />
                    <span className="qx-chip qx-chip--xs qx-chip--static" title="How long ago it was raised">{ageOf(p.created_at)} ago</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
