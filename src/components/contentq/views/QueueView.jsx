/**
 * Queue tab (CO-P8): GET /slots (?status=) and GET /slots/:id, plus the draft
 * behind the open slot (GET /drafts/:id) so the payload a person approves is on
 * screen, with its hash checked here against the slot's recorded payload_sha256.
 *
 * Approve, Schedule and Cancel are HUMAN actions and the buttons call the same
 * governed routes `quox content approve|schedule|cancel` call:
 *   POST /slots/:id/approve   the route requires a plain human token (deriveActorType 'human')
 *                             and records basis 'direct' with the signed-in person as approver;
 *                             the queue re-hashes the draft and refuses (409 payload_changed)
 *                             if it moved, so nothing other than the looked-at text is approved.
 *   POST /slots/:id/schedule  { at } a person only.
 *   POST /slots/:id/cancel    a person only (VULCAN FND_01M98S726K92YG9AHXF0BT3NWN).
 * Approve, Schedule and Cancel each take a confirm step; Approve is disabled while the
 * on-screen text no longer matches the slot hash (the 409 stays the real guard).
 * No step-up PIN or approval card sits on these routes (the card path is the AGENT's
 * content_queue through approvalGate.withApprovalGate), so the dashboard can call
 * them honestly as the person. Nothing here decides; the route and the queue do.
 */
import { useEffect, useState } from 'react';
import { contentApi } from '../lib/api.js';
import { useLoad, LoadError } from '../lib/useLoad.jsx';
import { payloadSha256, shortHash, when, checkVerdict } from '../lib/receipt.js';

export const SLOT_STATUSES = ['queued', 'approved', 'scheduled', 'publishing', 'published', 'submitted', 'failed', 'cancelled'];
const CANCELLABLE = new Set(['queued', 'approved', 'scheduled']);
const SCHEDULABLE = new Set(['approved', 'scheduled']);

const STATUS_PILL = {
  queued: 'qx-pill--info', approved: 'qx-pill--purple', scheduled: 'qx-pill--purple', publishing: 'qx-pill--degraded',
  published: 'qx-pill--online', submitted: 'qx-pill--online', failed: 'qx-pill--offline', cancelled: 'qx-pill--ghost',
};

function StatusPill({ status }) {
  return <span className={`qx-pill qx-pill--xs ${STATUS_PILL[status] || 'qx-pill--ghost'}`} data-testid="contentq-slot-status">{status}</span>;
}

function HashCheck({ draft, slot, onMismatch }) {
  const [state, setState] = useState({ done: false, hash: null });
  useEffect(() => {
    let cancelled = false;
    payloadSha256(draft, slot.channel)
      .then((hash) => { if (!cancelled) setState({ done: true, hash }); })
      .catch(() => { if (!cancelled) setState({ done: true, hash: null }); });
    return () => { cancelled = true; };
  }, [draft, slot.channel]);
  // VULCAN CO-P8 (3): tell the actions when the on-screen text no longer matches the slot hash, so Approve
  // is disabled while the mismatch pill shows. The server's 409 payload_changed stays the real guard.
  const mismatch = state.done && !!state.hash && state.hash !== slot.payload_sha256;
  useEffect(() => { onMismatch?.(mismatch); }, [mismatch]);
  if (!state.done) return null;
  if (!state.hash) return <span className="qx-hint qx-hint--sm">payload hash not verified in this browser</span>;
  return state.hash === slot.payload_sha256
    ? <span className="qx-pill qx-pill--xs qx-pill--online" data-testid="contentq-hash-match">text matches the slot hash</span>
    : <span className="qx-pill qx-pill--xs qx-pill--danger" data-testid="contentq-hash-mismatch">text changed since the hash was taken</span>;
}

function toIsoFromLocal(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function SlotActions({ slot, onDone, textChanged = false }) {
  const [confirm, setConfirm] = useState(null); // 'approve' | 'schedule' | 'cancel'
  const [at, setAt] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  async function run(kind, fn) {
    setBusy(true);
    setResult(null);
    try {
      const out = await fn();
      const now = out && out.slot ? out.slot.status : null;
      setResult({ ok: true, text: `${kind} done${now ? `: the slot is now ${now}` : ''}.` });
      setConfirm(null);
      onDone?.();
    } catch (err) {
      setResult({ ok: false, text: `${kind} refused${err.status ? ` (HTTP ${err.status})` : ''}: ${err.message}` });
    } finally {
      setBusy(false);
    }
  }

  const iso = toIsoFromLocal(at);
  const future = iso && Date.parse(iso) > Date.now();

  return (
    <section className="qx-card qx-stack qx-stack--compact" aria-label="Your decision" data-testid="contentq-slot-actions">
      <div className="qx-section-title">Your decision</div>
      {slot.status === 'queued' && confirm !== 'approve' && (
        <button type="button" className="qx-btn qx-btn--positive" disabled={busy || textChanged} onClick={() => setConfirm('approve')}>Approve</button>
      )}
      {slot.status === 'queued' && textChanged && (
        <span className="qx-hint qx-hint--sm qx-hint--danger" data-testid="contentq-approve-blocked">The text changed since this slot was queued, so it cannot be approved as it stands.</span>
      )}
      {confirm === 'approve' && (
        <div className="qx-banner qx-banner--info qx-stack qx-stack--tight">
          <span>
            Approve exactly the text above, payload <code className="qx-code">{shortHash(slot.payload_sha256)}</code>, as yourself?
            {slot.due_at ? ` It will be scheduled for ${when(slot.due_at)}.` : ' It will be approved with no time set; schedule it after.'}
          </span>
          <div className="qx-row qx-row--tight">
            <button type="button" className="qx-btn qx-btn--positive qx-btn--sm" disabled={busy || textChanged}
              onClick={() => run('Approve', () => contentApi.approveSlot(slot.id))}>Confirm approve</button>
            <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" disabled={busy} onClick={() => setConfirm(null)}>Back</button>
          </div>
        </div>
      )}
      {SCHEDULABLE.has(slot.status) && (
        <div className="qx-row qx-row--tight qx-row--wrap">
          <input type="datetime-local" className="qx-input" aria-label="Publish at" value={at} onChange={(e) => setAt(e.target.value)} />
          {confirm !== 'schedule' && (
            <button type="button" className="qx-btn" disabled={busy || !future}
              onClick={() => setConfirm('schedule')}>Schedule</button>
          )}
          {at && !future && <span className="qx-hint qx-hint--sm qx-hint--danger">Pick a time in the future.</span>}
        </div>
      )}
      {confirm === 'schedule' && SCHEDULABLE.has(slot.status) && (
        <div className="qx-banner qx-banner--info qx-row qx-row--tight qx-row--wrap">
          <span>Schedule this slot to publish at {future ? when(iso) : 'an unset time'}?</span>
          <button type="button" className="qx-btn qx-btn--sm" disabled={busy || !future}
            onClick={() => run('Schedule', () => contentApi.scheduleSlot(slot.id, iso))}>Confirm schedule</button>
          <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" disabled={busy} onClick={() => setConfirm(null)}>Back</button>
        </div>
      )}
      {CANCELLABLE.has(slot.status) && confirm !== 'cancel' && (
        <button type="button" className="qx-btn qx-btn--danger" disabled={busy} onClick={() => setConfirm('cancel')}>Cancel slot</button>
      )}
      {confirm === 'cancel' && (
        <div className="qx-banner qx-banner--warn qx-row qx-row--tight qx-row--wrap">
          <span>Cancel this slot? It will not publish.</span>
          <button type="button" className="qx-btn qx-btn--danger qx-btn--sm" disabled={busy}
            onClick={() => run('Cancel', () => contentApi.cancelSlot(slot.id))}>Confirm cancel</button>
          <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" disabled={busy} onClick={() => setConfirm(null)}>Back</button>
        </div>
      )}
      {!CANCELLABLE.has(slot.status) && <div className="qx-hint">This slot is {slot.status}; there is nothing left to decide.</div>}
      {result && <div className={`qx-banner ${result.ok ? 'qx-banner--success' : 'qx-banner--error'}`} role="status">{result.text}</div>}
      <div className="qx-hint qx-hint--sm">
        Same as <code className="qx-code">quox content approve {slot.id}</code>, <code className="qx-code">quox content schedule {slot.id} --at ...</code>, <code className="qx-code">quox content cancel {slot.id}</code>.
      </div>
    </section>
  );
}

function SlotDetail({ id, onFocus, onChanged }) {
  const slotQ = useLoad((o) => contentApi.getSlot(id, o), [id]);
  const slot = slotQ.data && slotQ.data.slot;
  const draftQ = useLoad((o) => (slot ? contentApi.getDraft(slot.draft_id, o) : Promise.resolve(null)), [slot && slot.draft_id]);
  const draft = draftQ.data && draftQ.data.draft;
  const [textChanged, setTextChanged] = useState(false);

  useEffect(() => { if (slot) onFocus?.({ slot, draft: draft || null }); }, [slot, draft]);

  if (slotQ.loading && !slot) return <div className="qx-hint">Loading slot…</div>;
  if (slotQ.error) return <LoadError error={slotQ.error} what="this slot" />;
  if (!slot) return <div className="qx-hint">No slot.</div>;
  const v = draft ? checkVerdict(draft.receipt) : null;
  const receipt = slot.receipt || null;
  return (
    <div className="qx-stack" data-testid="contentq-slot-detail">
      <div className="qx-row qx-row--tight qx-row--wrap">
        <StatusPill status={slot.status} />
        <span className="qx-pill qx-pill--xs qx-pill--ghost">{slot.channel}</span>
        {slot.pillar && <span className="qx-pill qx-pill--xs qx-pill--ghost">pillar {slot.pillar}</span>}
        <span className="qx-hint qx-hint--sm">{slot.id}</span>
      </div>
      <div className="qx-kv">
        <div className="qx-stat-row"><span>Payload sha256</span><span title={slot.payload_sha256}><code className="qx-code">{shortHash(slot.payload_sha256)}</code></span></div>
        <div className="qx-stat-row"><span>Draft</span><span>{slot.draft_id} r{slot.draft_revision}</span></div>
        <div className="qx-stat-row"><span>Due</span><span>{slot.due_at ? when(slot.due_at) : 'no time set'}</span></div>
        {slot.approved_at && <div className="qx-stat-row"><span>Approved</span><span>{when(slot.approved_at)} by {slot.approved_by} ({slot.approval_basis})</span></div>}
        {slot.initiated_by && <div className="qx-stat-row"><span>Queued by</span><span>{slot.initiated_by}</span></div>}
        {slot.external_url && <div className="qx-stat-row"><span>Published at</span><span><a href={slot.external_url} target="_blank" rel="noreferrer">{slot.external_url}</a></span></div>}
      </div>
      {slot.last_error && <div className="qx-banner qx-banner--warn">{slot.last_error}</div>}
      {receipt && Array.isArray(receipt.always_ask) && receipt.always_ask.length > 0 && (
        <div className="qx-hint qx-hint--sm">Needed a person because: {receipt.always_ask.join(', ')}</div>
      )}
      <section className="qx-stack qx-stack--compact" aria-label="Payload">
        <div className="qx-section-title">The text this slot publishes</div>
        {draftQ.error && <LoadError error={draftQ.error} what="the draft behind this slot" />}
        {draft && (
          <>
            <div className="qx-row qx-row--tight qx-row--wrap">
              <HashCheck draft={draft} slot={slot} onMismatch={setTextChanged} />
              {v && <span className={`qx-pill qx-pill--xs ${v.pill}`}>{v.label}</span>}
              {draft.revision !== slot.draft_revision && <span className="qx-pill qx-pill--xs qx-pill--danger">draft is now r{draft.revision}</span>}
            </div>
            {draft.title && <strong>{draft.title}</strong>}
            <div className="qx-card qx-slate" style={{ whiteSpace: 'pre-wrap' }} data-testid="contentq-slot-payload">{draft.body}</div>
          </>
        )}
      </section>
      <SlotActions slot={slot} textChanged={!!draft && textChanged} onDone={() => { slotQ.reload(); onChanged?.(); }} />
    </div>
  );
}

export default function QueueView({ onFocus }) {
  const [status, setStatus] = useState('queued');
  const [openId, setOpenId] = useState(null);
  const list = useLoad((o) => contentApi.listSlots({ status, limit: 100 }, o), [status]);
  const slots = (list.data && list.data.slots) || [];

  return (
    <div className="qx-stack" data-testid="contentq-queue">
      <div className="qx-tabs qx-tabs--wrap" role="tablist" aria-label="Slot status">
        {[['', 'All'], ...SLOT_STATUSES.map((s) => [s, s])].map(([k, label]) => (
          <button key={label} type="button" role="tab" aria-selected={status === k}
            className={`qx-tab${status === k ? ' qx-tab--active' : ''}`} onClick={() => { setStatus(k); setOpenId(null); }}>
            {label}
          </button>
        ))}
      </div>
      {list.error && <LoadError error={list.error} what="the queue" />}
      {list.loading && <div className="qx-hint">Loading the queue…</div>}
      {!list.loading && !list.error && slots.length === 0 && (
        <div className="qx-empty">
          <div className="qx-empty__title">Nothing {status ? `${status} ` : ''}in the queue</div>
          <div className="qx-empty__body">
            HERALD queues drafts for you to approve, or run <code className="qx-code">quox content queue &lt;draftId&gt; --channel x</code>.
          </div>
        </div>
      )}
      {slots.length > 0 && (
        <div className="qx-card qx-split qx-split--master">
          <table className="qx-table qx-table--dense">
            <thead><tr><th>Slot</th><th>Channel</th><th>Due</th><th>Status</th></tr></thead>
            <tbody>
              {slots.map((s) => (
                <tr key={s.id} className={openId === s.id ? 'qx-table__row--active' : undefined}
                  onClick={() => setOpenId(s.id)} style={{ cursor: 'pointer' }} data-testid="contentq-slot-row">
                  <td>{s.draft_id}{s.pillar ? ` · ${s.pillar}` : ''}</td>
                  <td>{s.channel}</td>
                  <td>{s.due_at ? when(s.due_at) : 'unset'}</td>
                  <td><StatusPill status={s.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div>
            {openId
              ? <SlotDetail id={openId} onFocus={onFocus} onChanged={list.reload} />
              : <div className="qx-hint">Pick a slot to see the exact text and decide.</div>}
          </div>
        </div>
      )}
    </div>
  );
}
