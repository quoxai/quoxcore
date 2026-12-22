/**
 * Briefs tab (CO-P8): GET /briefs (newest first) and GET /briefs/:id for the one
 * open brief. A brief is the structured ask a person or SCRIBE stored before
 * drafting; drafting from it is `quox content draft --brief-id <id>` or SCRIBE.
 */
import { useState } from 'react';
import { contentApi } from '../lib/api.js';
import { useLoad, LoadError } from '../lib/useLoad.jsx';
import { when } from '../lib/receipt.js';

const FIELDS = [
  ['brand', 'Brand'], ['format', 'Format'], ['channel', 'Channel'], ['audience', 'Audience'],
  ['length', 'Length'], ['cta', 'Call to action'], ['ingredient', 'Human ingredient'],
];

function BriefDetail({ id, onLoaded }) {
  const { loading, error, data } = useLoad(async (o) => {
    const d = await contentApi.getBrief(id, o);
    onLoaded?.(d && d.brief ? d.brief : null);
    return d;
  }, [id]);
  if (loading) return <div className="qx-hint">Loading brief…</div>;
  if (error) return <LoadError error={error} what="this brief" />;
  const b = data && data.brief;
  if (!b) return <div className="qx-hint">No brief.</div>;
  return (
    <div className="qx-stack qx-stack--compact" data-testid="contentq-brief-detail">
      <strong>{b.topic}</strong>
      <div className="qx-kv">
        {FIELDS.map(([k, label]) => (
          <div key={k} className="qx-stat-row">
            <span>{label}</span>
            <span>{b[k] || (k === 'ingredient' ? 'none given' : 'not set')}</span>
          </div>
        ))}
        <div className="qx-stat-row">
          <span>Keywords</span>
          <span>{(b.keywords || []).length ? b.keywords.join(', ') : 'none'}</span>
        </div>
      </div>
      <div className="qx-hint qx-hint--sm">{b.id} · {when(b.created_at)}</div>
      <div className="qx-hint qx-hint--sm">
        Draft from it: <code className="qx-code">quox content draft --brief-id {b.id}</code> or ask SCRIBE.
      </div>
    </div>
  );
}

export default function BriefsView({ onFocus }) {
  const [openId, setOpenId] = useState(null);
  const { loading, error, data } = useLoad((o) => contentApi.listBriefs({ limit: 100 }, o), []);
  const briefs = (data && data.briefs) || [];
  return (
    <div className="qx-stack" data-testid="contentq-briefs">
      {error && <LoadError error={error} what="briefs" />}
      {loading && <div className="qx-hint">Loading briefs…</div>}
      {!loading && !error && briefs.length === 0 && (
        <div className="qx-empty">
          <div className="qx-empty__title">No briefs yet</div>
          <div className="qx-empty__body">
            Tell SCRIBE what you want written, or run <code className="qx-code">quox content brief "topic" --format blog</code>.
          </div>
        </div>
      )}
      {briefs.length > 0 && (
        <div className="qx-card qx-split qx-split--master">
          <table className="qx-table qx-table--dense">
            <thead><tr><th>Topic</th><th>Format</th><th>Created</th></tr></thead>
            <tbody>
              {briefs.map((b) => (
                <tr key={b.id} className={openId === b.id ? 'qx-table__row--active' : undefined}
                  onClick={() => setOpenId(b.id)} style={{ cursor: 'pointer' }} data-testid="contentq-brief-row">
                  <td>{b.topic}</td>
                  <td>{b.format || 'any'}</td>
                  <td>{when(b.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div>
            {openId
              ? <BriefDetail id={openId} onLoaded={(b) => onFocus?.({ brief: b })} />
              : <div className="qx-hint">Pick a brief to see it in full.</div>}
          </div>
        </div>
      )}
    </div>
  );
}
