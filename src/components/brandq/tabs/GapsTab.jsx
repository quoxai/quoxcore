import { useEffect, useState } from 'react';
import { getCoverage, describeError } from '../lib/api.js';
import { displayValue } from '../lib/brandShape.js';
import CliCommand from '../CliCommand.jsx';

const DEPTHS = ['quick', 'fine-tune', 'deep'];

function progressVariant(pct) {
  if (pct >= 80) return 'qx-progress--success';
  if (pct >= 40) return 'qx-progress--warn';
  return 'qx-progress--crit';
}

/** Gaps: coverage from GET .../coverage: overall percent, per-facet known/guessed/missing, the top next questions. */
export default function GapsTab({ authFetch, orgId, brand }) {
  const [depth, setDepth] = useState('quick');
  const [state, setState] = useState({ loading: true, error: null, cov: null });

  useEffect(() => {
    let cancelled = false;
    setState((s) => ({ ...s, loading: true, error: null }));
    getCoverage(authFetch, orgId, brand.slug, { depth })
      .then((d) => { if (!cancelled) setState({ loading: false, error: null, cov: d }); })
      .catch((err) => { if (!cancelled) setState({ loading: false, error: describeError(err), cov: null }); });
    return () => { cancelled = true; };
  }, [authFetch, orgId, brand.slug, depth]);

  const cov = state.cov;
  const facets = cov?.facets ? Object.entries(cov.facets) : [];
  const next = Array.isArray(cov?.next) ? cov.next : [];

  return (
    <div className="qx-stack" data-testid="brandq-gaps">
      <div className="qx-card qx-card--bar qx-row qx-row--apart qx-row--wrap">
        <div className="qx-seg" role="group" aria-label="Coverage depth">
          {DEPTHS.map((d) => (
            <button key={d} type="button" className={`qx-seg__btn${depth === d ? ' qx-seg__btn--active' : ''}`} aria-pressed={depth === d} onClick={() => setDepth(d)}>
              {d}
            </button>
          ))}
        </div>
        {cov && <span className="qx-pill qx-pill--ghost qx-pill--xs">revision {cov.revision}</span>}
      </div>

      {state.error && <div className="qx-banner qx-banner--error">{state.error}</div>}
      {state.loading && !cov && <div className="qx-skeleton qx-skeleton--block" aria-label="Loading coverage" />}

      {cov && (
        <>
          <div className="qx-card qx-stack qx-stack--compact">
            <div className="qx-row qx-row--apart">
              <strong>Coverage ({cov.depth})</strong>
              <span data-testid="brandq-coverage-overall">{cov.overall}% known</span>
            </div>
            <div
              className={`qx-progress qx-progress--tall ${progressVariant(cov.overall)}`}
              style={{ '--qx-progress': Math.max(0, Math.min(100, Number(cov.overall) || 0)) / 100 }}
              role="progressbar"
              aria-valuenow={cov.overall}
              aria-valuemin={0}
              aria-valuemax={100}
            />
          </div>

          {facets.length > 0 && (
            <div className="qx-card">
              <table className="qx-table">
                <thead><tr><th>Facet</th><th>Known</th><th>Guessed</th><th>Missing</th><th>Coverage</th></tr></thead>
                <tbody>
                  {facets.map(([facet, f]) => (
                    <tr key={facet} data-testid="brandq-gap-facet">
                      <td style={{ textTransform: 'capitalize' }}>{facet}</td>
                      <td>{f.known}</td>
                      <td>{f.guessed}</td>
                      <td>{f.missing}</td>
                      <td>{f.percent}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="qx-card qx-stack qx-stack--compact">
            <strong>Next questions</strong>
            {next.length === 0 ? (
              <span className="qx-hint">Nothing to ask at this depth: every question is answered or waits on an earlier answer.</span>
            ) : (
              <ol className="qx-stack qx-stack--tight" style={{ margin: 0, paddingLeft: 20 }}>
                {next.map((q) => (
                  <li key={q.id} data-testid="brandq-next-question">
                    <div className="qx-stack qx-stack--tight">
                      <span>{q.prompt}</span>
                      <span className="qx-row qx-row--tight qx-row--wrap">
                        <span className="qx-chip qx-chip--xs">{q.facet}.{q.key}</span>
                        <span className="qx-chip qx-chip--xs">{q.reason}</span>
                        {q.current !== undefined && <span className="qx-chip qx-chip--xs">current guess: {displayValue(q.current)}</span>}
                      </span>
                    </div>
                  </li>
                ))}
              </ol>
            )}
            <CliCommand command={`quox brand discover ${brand.slug} --depth ${depth}`}>Answer them in a terminal, or ask BRANDO in the sidebar:</CliCommand>
          </div>
        </>
      )}
    </div>
  );
}
