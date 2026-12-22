import { facetSummary, displayValue, shortDigest } from '../lib/brandShape.js';
import CliCommand from '../CliCommand.jsx';

/** Overview: the brand record, current revision + digest, domains, language, facets (confirmed vs guessed). */
export default function OverviewTab({ detail }) {
  const { brand, revision, digest, definition } = detail;
  const facets = facetSummary(definition);
  const language = definition?.language;
  const domains = Array.isArray(brand.domains) ? brand.domains : [];
  const confirmed = facets.reduce((n, f) => n + f.confirmed, 0);
  const guessed = facets.reduce((n, f) => n + f.guessed, 0);

  return (
    <div className="qx-stack" data-testid="brandq-overview">
      <div className="qx-card qx-stack qx-stack--compact">
        <div className="qx-row qx-row--apart qx-row--wrap">
          <div className="qx-row qx-row--tight qx-row--wrap" style={{ alignItems: 'center' }}>
            <strong>{brand.name}</strong>
            <span className="qx-chip qx-chip--xs">{brand.slug}</span>
            {brand.is_default && <span className="qx-pill qx-pill--success qx-pill--xs">default</span>}
            {brand.archived && <span className="qx-pill qx-pill--degraded qx-pill--xs">archived</span>}
          </div>
          <span className="qx-pill qx-pill--ghost qx-pill--xs" title={digest || ''}>
            revision {revision} · sha256 {shortDigest(digest)}
          </span>
        </div>
        <div className="qx-kv">
          <div className="qx-stat-row"><span>Domains</span><span>{domains.length ? domains.join(', ') : 'none recorded'}</span></div>
          <div className="qx-stat-row">
            <span>Language</span>
            <span>{language?.spelling ? `${language.spelling}${language.source ? ` (${language.source})` : ''}` : 'not set (no spelling rule)'}</span>
          </div>
          <div className="qx-stat-row"><span>Facet values</span><span>{confirmed} confirmed · {guessed} guessed</span></div>
          <div className="qx-stat-row"><span>Last change</span><span>{brand.updated_at || 'unknown'}</span></div>
        </div>
        {!brand.is_default && (
          <CliCommand command={`quox brand default ${brand.slug}`}>Make this the organisation default (an admin or CLI action):</CliCommand>
        )}
      </div>

      {facets.length === 0 ? (
        <div className="qx-empty">
          <div className="qx-empty__title">No facets recorded yet</div>
          <div className="qx-empty__body">
            This brand has no identity, voice or visual values yet. Ask BRANDO in the sidebar to start, or see the Gaps tab for the next questions.
          </div>
        </div>
      ) : (
        <div className="qx-grid-auto qx-grid-auto--start">
          {facets.map((f) => (
            <div key={f.facet} className="qx-card qx-card--compact qx-stack qx-stack--tight" data-testid="brandq-facet">
              <div className="qx-row qx-row--apart">
                <strong style={{ textTransform: 'capitalize' }}>{f.facet}</strong>
                <span className="qx-row qx-row--tight">
                  <span className="qx-pill qx-pill--success qx-pill--xs">{f.confirmed} confirmed</span>
                  <span className="qx-pill qx-pill--degraded qx-pill--xs">{f.guessed} guessed</span>
                </span>
              </div>
              <div className="qx-kv">
                {f.keys.map((k) => (
                  <div key={k.key} className="qx-stat-row">
                    <span>{k.key}</span>
                    <span>
                      {k.status === 'empty' ? <em>empty</em> : displayValue(k.value)}
                      {k.status === 'guessed' && <span className="qx-chip qx-chip--xs" style={{ marginLeft: 8 }}>guess{k.source?.kind ? ` from ${k.source.kind}` : ''}</span>}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
