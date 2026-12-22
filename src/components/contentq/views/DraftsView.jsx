/**
 * Drafts tab (CO-P8): GET /drafts (newest first) filtered by brand, format and
 * status, and GET /drafts/:id for the one open draft with its brand receipt.
 *
 * The receipt panel shows the check exactly as recorded: passed, failed (hard and
 * soft findings named) or NOT CHECKED, which is never presented as a pass.
 */
import { useMemo, useState } from 'react';
import { contentApi } from '../lib/api.js';
import { useLoad, LoadError } from '../lib/useLoad.jsx';
import { checkVerdict, findingsOf, brandLabel, when } from '../lib/receipt.js';

const FORMATS = ['x', 'linkedin', 'blog', 'newsletter'];
const STATUSES = ['draft', 'discarded'];

function Finding({ r }) {
  const hits = (r.matches || []).map((m) => m.text).filter(Boolean);
  return (
    <li data-testid="contentq-finding">
      <span className={`qx-pill qx-pill--xs ${r.severity === 'hard' ? 'qx-pill--danger' : 'qx-pill--medium'}`}>{r.severity}</span>{' '}
      <code className="qx-code">{r.ruleId}</code> {r.message || r.kind}
      {hits.length > 0 && <span className="qx-hint qx-hint--sm"> found: {hits.slice(0, 3).map((t) => `"${t}"`).join(', ')}</span>}
    </li>
  );
}

export function ReceiptPanel({ draft, revisions }) {
  const receipt = draft.receipt || {};
  const v = checkVerdict(receipt);
  const f = findingsOf(receipt);
  return (
    <section className="qx-card qx-stack qx-stack--compact" aria-label="Brand receipt" data-testid="contentq-receipt">
      <div className="qx-section-title">Brand receipt</div>
      <div className="qx-row qx-row--tight qx-row--wrap">
        <span className={`qx-pill ${v.pill}`} data-testid="contentq-check-verdict">{v.label}</span>
        <span className="qx-pill qx-pill--ghost">{brandLabel(draft)}</span>
        <span className="qx-pill qx-pill--ghost">revision {draft.revision ?? '?'}</span>
        {receipt.ingredient_present
          ? <span className="qx-pill qx-pill--info">human ingredient used</span>
          : <span className="qx-pill qx-pill--degraded" data-testid="contentq-no-ingredient">no human ingredient</span>}
        {receipt.revised && <span className="qx-pill qx-pill--ghost">revised once by the checker</span>}
        {receipt.edited && <span className="qx-pill qx-pill--ghost">edited by a person</span>}
      </div>
      {v.key === 'not_checked' && (
        <div className="qx-banner qx-banner--warn">
          The brand check did not run on this text ({v.reason}). It has not been judged against the brand, so it is not a pass.
        </div>
      )}
      {v.key !== 'not_checked' && (
        <div className="qx-hint">{f.hardFails} hard and {f.softFails} soft finding(s).</div>
      )}
      {(f.hard.length > 0 || f.soft.length > 0) && (
        <ul className="qx-stack qx-stack--tight" style={{ margin: 0, paddingLeft: 18 }}>
          {f.hard.map((r) => <Finding key={`h-${r.ruleId}`} r={r} />)}
          {f.soft.map((r) => <Finding key={`s-${r.ruleId}`} r={r} />)}
        </ul>
      )}
      {!receipt.ingredient_present && (
        <div className="qx-hint qx-hint--sm">Drafted without a story, number or opinion of your own. Ask SCRIBE to redraft with one.</div>
      )}
      {Array.isArray(revisions) && revisions.length > 1 && (
        <div className="qx-hint qx-hint--sm">
          {revisions.length} revisions: {revisions.map((r) => `r${r.revision} ${r.change_reason || ''}`.trim()).join(' · ')}
        </div>
      )}
    </section>
  );
}

function DraftDetail({ id, onLoaded }) {
  const { loading, error, data } = useLoad(async (o) => {
    const d = await contentApi.getDraft(id, o);
    onLoaded?.(d && d.draft ? d.draft : null);
    return d;
  }, [id]);
  if (loading) return <div className="qx-hint">Loading draft…</div>;
  if (error) return <LoadError error={error} what="this draft" />;
  const draft = data && data.draft;
  if (!draft) return <div className="qx-hint">No draft.</div>;
  return (
    <div className="qx-stack" data-testid="contentq-draft-detail">
      <div className="qx-row qx-row--apart">
        <strong>{draft.title || `${draft.format} draft`}</strong>
        <span className="qx-hint qx-hint--sm">{draft.id} · {when(draft.updated_at || draft.created_at)}</span>
      </div>
      <div className="qx-card qx-slate" style={{ whiteSpace: 'pre-wrap' }} data-testid="contentq-draft-body">{draft.body}</div>
      <ReceiptPanel draft={draft} revisions={data.revisions} />
      <div className="qx-hint qx-hint--sm">Brief: {draft.brief}</div>
      {draft.status === 'draft' && (
        <div className="qx-hint qx-hint--sm">
          To queue it: <code className="qx-code">quox content queue {draft.id} --channel {draft.format === 'blog' ? 'blog' : 'x'}</code> or ask HERALD.
        </div>
      )}
    </div>
  );
}

export default function DraftsView({ onFocus }) {
  const [brand, setBrand] = useState('');
  const [format, setFormat] = useState('');
  const [status, setStatus] = useState('draft');
  const [openId, setOpenId] = useState(null);

  // Unfiltered list for the brand choices; the filtered list goes to the route's own brand/format filters.
  const all = useLoad((o) => contentApi.listDrafts({ limit: 100 }, o), []);
  const list = useLoad((o) => contentApi.listDrafts({ brand, format, limit: 100 }, o), [brand, format]);

  const brands = useMemo(() => {
    const m = new Map();
    for (const d of (all.data && all.data.drafts) || []) {
      const slug = d.receipt && d.receipt.brand && d.receipt.brand.slug;
      m.set(slug || d.brand_id, slug || d.brand_id);
    }
    return [...m.keys()].filter(Boolean).sort();
  }, [all.data]);

  // The route has no status filter, so status (draft / discarded) filters the fetched page here.
  const drafts = ((list.data && list.data.drafts) || []).filter((d) => !status || d.status === status);

  return (
    <div className="qx-stack" data-testid="contentq-drafts">
      <div className="qx-row qx-row--tight qx-row--wrap">
        <select className="qx-select" aria-label="Brand" value={brand} onChange={(e) => setBrand(e.target.value)}>
          <option value="">All brands</option>
          {brands.map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
        <select className="qx-select" aria-label="Format" value={format} onChange={(e) => setFormat(e.target.value)}>
          <option value="">All formats</option>
          {FORMATS.map((f) => <option key={f} value={f}>{f}</option>)}
        </select>
        <div className="qx-seg" role="group" aria-label="Status">
          {[['', 'All'], ...STATUSES.map((s) => [s, s])].map(([k, label]) => (
            <button key={label} type="button" className={`qx-seg__btn${status === k ? ' qx-seg__btn--active' : ''}`}
              aria-pressed={status === k} onClick={() => setStatus(k)}>{label}</button>
          ))}
        </div>
      </div>
      {list.error && <LoadError error={list.error} what="drafts" />}
      {list.loading && <div className="qx-hint">Loading drafts…</div>}
      {!list.loading && !list.error && drafts.length === 0 && (
        <div className="qx-empty">
          <div className="qx-empty__title">No drafts{status ? ` with status ${status}` : ''} yet</div>
          <div className="qx-empty__body">
            Ask SCRIBE in the sidebar, or run <code className="qx-code">quox content draft --format x --brief "..."</code>.
          </div>
        </div>
      )}
      {drafts.length > 0 && (
        <div className="qx-card qx-split qx-split--master">
          <table className="qx-table qx-table--dense">
            <thead><tr><th>Draft</th><th>Brand</th><th>Format</th><th>Check</th><th>Status</th></tr></thead>
            <tbody>
              {drafts.map((d) => {
                const v = checkVerdict(d.receipt);
                return (
                  <tr key={d.id} className={openId === d.id ? 'qx-table__row--active' : undefined}
                    onClick={() => setOpenId(d.id)} style={{ cursor: 'pointer' }} data-testid="contentq-draft-row">
                    <td>{d.title || (d.body || '').slice(0, 60)}</td>
                    <td>{brandLabel(d)}</td>
                    <td>{d.format}</td>
                    <td><span className={`qx-pill qx-pill--xs ${v.pill}`}>{v.label}</span></td>
                    <td>{d.status}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div>
            {openId
              ? <DraftDetail id={openId} onLoaded={(d) => onFocus?.({ draft: d })} />
              : <div className="qx-hint">Pick a draft to see its body and brand receipt.</div>}
          </div>
        </div>
      )}
    </div>
  );
}
