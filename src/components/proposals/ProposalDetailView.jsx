/**
 * QUOXPROPOSALS P3: /proposals/:proposalId, the authenticated decision page.
 *
 * Shows the current revision exactly as the collector returns it (content, the
 * action being authorised, its sha256, risk, revision, round, expiry, sources)
 * and the receipts timeline. The decision panel sends the revision, round and
 * action_hash that are ON SCREEN (fencing): if the proposal changed since it was
 * read the collector answers 409 and this page says so and offers a reload. It
 * never retries a decision on its own. The POST goes through useStepUp, the same
 * step-up PIN flow the inbox approval card uses, so a high or critical approval
 * asks the person for their PIN and nothing else decides that.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { useStepUp } from '../../hooks/useStepUp.jsx';
import { publishBreadcrumbLeaf } from '../layout/breadcrumbLeaf';
import {
  createProposalsApi, newIdempotencyKey, shortHash, countdownOf, formatWhen, REASON_CODES, RISK_HIGH,
  breadcrumbLabelOf, receiptVerbText, outcomeLineOf,
} from './lib/api.js';
import { RiskChip, StateChip, ErrorBanner, IconBack, IconCheck, IconX, IconReload } from './shared.jsx';

const VERB_LABEL = { approve: 'Approved', reject: 'Rejected' };

/** Plain words for a refused decision. Every branch keeps the HTTP status visible. */
function outcomeOf(err) {
  const status = err && err.status;
  const code = err && err.code;
  const msg = (err && err.body && err.body.message) || (err && err.message) || '';
  if (status === 409 && (code === 'stale_revision' || code === 'action_changed')) {
    return { kind: 'changed', status, text: 'This proposal changed since you opened it. Nothing was decided. Reload to see the current version before you decide.' };
  }
  if (status === 409 && code === 'expired') return { kind: 'expired', status, text: 'This proposal expired before your decision arrived. Nothing was decided.' };
  if (status === 410) return { kind: 'expired', status, text: 'This proposal has expired. Nothing was decided.' };
  if (status === 409) return { kind: 'changed', status, text: `This proposal was already decided or changed since you opened it (${msg || code || 'conflict'}). Reload to see where it stands.` };
  if (status === 403 && code === 'human_required') return { kind: 'human', status, text: 'Only a person can decide a proposal. An agent or service key cannot approve or reject it.' };
  if (status === 403 && code === 'decide_forbidden') return { kind: 'forbidden', status, text: 'Only an owner or admin of this organisation can decide a proposal.' };
  if (status === 403 && code === 'step_up_required') return { kind: 'stepup', status, text: 'This approval needs your step-up PIN. It was not confirmed, so nothing was decided.' };
  return { kind: 'error', status, text: `The decision was not recorded (${status ? `HTTP ${status}` : 'network error'}${code ? `, ${code}` : ''}).${msg && msg !== code ? ` ${msg}` : ''}` };
}

function contentSummary(content) {
  if (!content || typeof content !== 'object') return null;
  for (const k of ['summary', 'description', 'body', 'text', 'detail']) {
    if (typeof content[k] === 'string' && content[k].trim() && content[k] !== content.title) return content[k];
  }
  return null;
}

export default function ProposalDetailView() {
  const { proposalId } = useParams();
  const { pathname } = useLocation();
  const { authFetch } = useAuth();
  const { stepUpFetch, stepUpModal } = useStepUp(authFetch);
  const api = useMemo(() => createProposalsApi({ fetchFn: authFetch, decideFetch: stepUpFetch }), [authFetch, stepUpFetch]);

  const [proposal, setProposal] = useState(null);
  const [receipts, setReceipts] = useState([]);
  const [loadError, setLoadError] = useState(null);
  const [receiptsError, setReceiptsError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [reasonCode, setReasonCode] = useState('');
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(null); // 'approve' | 'reject' | null
  const [outcome, setOutcome] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  // One Idempotency-Key per verb for the version on screen; a reload starts fresh.
  const idemKeys = useRef(new Map());

  const load = useCallback(async ({ keepOutcome = false } = {}) => {
    setLoading(true);
    setLoadError(null);
    setReceiptsError(null);
    if (!keepOutcome) setOutcome(null);
    idemKeys.current = new Map();
    const [p, r] = await Promise.allSettled([api.get(proposalId), api.receipts(proposalId)]);
    if (p.status === 'fulfilled') setProposal(p.value); else { setProposal(null); setLoadError(p.reason); }
    if (r.status === 'fulfilled') setReceipts(r.value); else { setReceipts([]); setReceiptsError(r.reason); }
    setNow(Date.now());
    setLoading(false);
  }, [api, proposalId]);

  useEffect(() => { load(); }, [load]);

  // The header breadcrumb shows the title (truncated), "Proposal" while loading, never the raw id.
  const crumb = breadcrumbLabelOf(proposal);
  useEffect(() => {
    publishBreadcrumbLeaf(pathname, crumb);
    return () => publishBreadcrumbLeaf(pathname, null);
  }, [pathname, crumb]);

  const expiresAt = proposal ? proposal.expires_at : null;
  const isPendingState = !!proposal && proposal.effective_state === 'pending';
  useEffect(() => {
    if (!isPendingState || expiresAt === null || expiresAt === undefined) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [isPendingState, expiresAt]);

  const countdown = proposal ? countdownOf(proposal.expires_at, now) : null;
  const decidable = isPendingState && !(countdown && countdown.expired) && !(outcome && outcome.kind === 'ok');
  const highRisk = !!proposal && RISK_HIGH.has(proposal.risk);

  const decide = async (verb) => {
    if (!proposal || !decidable || submitting) return;
    // The fence is what the person is looking at right now, never a re-read.
    const fence = { revision: proposal.current_revision, round: proposal.current_round, action_hash: proposal.action_hash };
    if (!idemKeys.current.has(verb)) idemKeys.current.set(verb, newIdempotencyKey());
    setSubmitting(verb);
    setOutcome(null);
    try {
      const out = await api.decide(proposal.id, { verb, ...fence, reason_code: reasonCode, comment }, {
        idempotencyKey: idemKeys.current.get(verb),
        subject: { line1: `${verb}: ${proposal.title || `proposal ${proposal.id}`}`, risk: proposal.risk },
      });
      setOutcome({ kind: 'ok', verb, receipt: out.receipt || null, operationId: out.operation_id || null });
      await load({ keepOutcome: true });
    } catch (err) {
      setOutcome(outcomeOf(err));
    } finally {
      setSubmitting(null);
    }
  };

  const summary = proposal ? contentSummary(proposal.content) : null;
  const sources = (proposal && proposal.sources) || [];

  return (
    <div className="qx-view">
      {stepUpModal}
      <div className="qx-card" style={{ padding: 20, flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div>
          <Link to="/proposals" className="qx-btn qx-btn--sm qx-btn--ghost"><IconBack /> All proposals</Link>
        </div>

        <ErrorBanner error={loadError} what="this proposal" onRetry={() => load()} />
        {loading && !proposal && <div className="qx-skeleton qx-skeleton--block" aria-label="Loading proposal" style={{ height: 160 }} />}

        {proposal && (
          <>
            <header style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
              <h2 style={{ margin: 0, overflowWrap: 'anywhere' }} data-testid="proposal-title">{proposal.title || `Proposal ${proposal.id}`}</h2>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                <StateChip state={countdown && countdown.expired && isPendingState ? 'expired' : proposal.effective_state} />
                <RiskChip risk={proposal.risk} />
                <span className="qx-chip qx-chip--xs qx-chip--static" data-testid="revision-round">
                  version {proposal.current_revision} · round {proposal.current_round}
                </span>
                {countdown && (
                  <span className={`qx-chip qx-chip--xs qx-chip--static qx-chip--hue-${countdown.expired ? 'red' : 'amber'}`} data-testid="expiry">
                    {countdown.expired ? 'expired' : countdown.text}
                  </span>
                )}
              </div>
              {summary && <p style={{ margin: 0, overflowWrap: 'anywhere' }} data-testid="proposal-summary">{summary}</p>}
            </header>

            <section style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
              <div className="qx-section-title">What you are authorising</div>
              <pre className="qx-code-block" data-testid="proposal-action" style={{ margin: 0, overflowX: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {JSON.stringify(proposal.action, null, 2)}
              </pre>
              <div style={{ fontSize: 13 }}>
                Action fingerprint <code title={proposal.action_hash || ''} data-testid="action-hash">{shortHash(proposal.action_hash)}</code>
              </div>
            </section>

            {proposal.content && (
              <details>
                <summary>Full proposal content</summary>
                <pre className="qx-code-block" style={{ margin: '8px 0 0', overflowX: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  {JSON.stringify(proposal.content, null, 2)}
                </pre>
              </details>
            )}

            <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="qx-section-title">Where it came from</div>
              {sources.length === 0 ? (
                <p style={{ margin: 0 }}>No sources were attached.</p>
              ) : (
                <ul style={{ margin: 0, paddingLeft: 18 }} data-testid="proposal-sources">
                  {sources.map((s, i) => (
                    <li key={`${s.source_type}-${s.source_ref}-${i}`} style={{ overflowWrap: 'anywhere' }}>
                      {s.source_type}: <code>{s.source_ref}</code>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }} aria-label="Decision">
              <div className="qx-section-title">Your decision</div>
              {!decidable && !(outcome && outcome.kind === 'ok') && (
                <p style={{ margin: 0, fontWeight: 600 }} data-testid="decision-outcome">
                  {outcomeLineOf(countdown && countdown.expired && isPendingState ? 'expired' : proposal.effective_state, receipts)}
                </p>
              )}
              {decidable && (
                <>
                  {highRisk && (
                    <p style={{ margin: 0 }} data-testid="stepup-note">
                      This is {proposal.risk} risk. Approving it asks for your step-up PIN to confirm a person is deciding.
                    </p>
                  )}
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
                    <label className="qx-field" style={{ flex: '1 1 180px', minWidth: 0 }}>
                      <span className="qx-field__label">Reason</span>
                      <select className="qx-select" value={reasonCode} onChange={(e) => setReasonCode(e.target.value)} disabled={!!submitting}>
                        {REASON_CODES.map((r) => <option key={r.id || 'none'} value={r.id}>{r.label}</option>)}
                      </select>
                    </label>
                  </div>
                  <label className="qx-field">
                    <span className="qx-field__label">Comment (optional)</span>
                    <textarea className="qx-textarea" rows={3} maxLength={2000} value={comment} onChange={(e) => setComment(e.target.value)} disabled={!!submitting} />
                  </label>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <button type="button" className="qx-btn qx-btn--positive" onClick={() => decide('approve')} disabled={!!submitting}>
                      <IconCheck /> {submitting === 'approve' ? 'Approving…' : 'Approve'}
                    </button>
                    <button type="button" className="qx-btn qx-btn--danger" onClick={() => decide('reject')} disabled={!!submitting}>
                      <IconX /> {submitting === 'reject' ? 'Rejecting…' : 'Reject'}
                    </button>
                  </div>
                </>
              )}

              {outcome && outcome.kind === 'ok' && (
                <div className="qx-banner qx-banner--success" role="status">
                  <span>
                    {VERB_LABEL[outcome.verb] || 'Decided'}. Your decision is recorded as a receipt
                    {outcome.receipt && outcome.receipt.receipt_id ? ` (${outcome.receipt.receipt_id})` : ''}.
                    {outcome.operationId ? ` The approved action was queued as operation ${outcome.operationId}.` : ''}
                  </span>
                </div>
              )}
              {outcome && outcome.kind !== 'ok' && (
                <div className={`qx-banner ${outcome.kind === 'changed' || outcome.kind === 'stepup' ? 'qx-banner--warn' : 'qx-banner--error'}`} role="alert" data-testid="decision-error">
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                    <span>{outcome.text}{outcome.status ? ` (HTTP ${outcome.status})` : ''}</span>
                    {(outcome.kind === 'changed' || outcome.kind === 'expired') && (
                      <button type="button" className="qx-btn qx-btn--sm" onClick={() => load()}>
                        <IconReload /> Reload
                      </button>
                    )}
                  </div>
                </div>
              )}
            </section>

            <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="qx-section-title">Receipts</div>
              <ErrorBanner error={receiptsError} what="receipts" />
              {!receiptsError && receipts.length === 0 && <p style={{ margin: 0 }}>No decisions yet.</p>}
              {receipts.length > 0 && (
                <ol style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 8 }} data-testid="receipts">
                  {receipts.map((r) => (
                    <li key={r.receipt_id || `${r.decided_at}-${r.verb}`} style={{ overflowWrap: 'anywhere' }}>
                      <strong>{receiptVerbText(r)}</strong> by {r.decided_by || 'unknown'}
                      {r.role ? ` (${r.role})` : ''} on {formatWhen(r.decided_at)}
                      {` · version ${r.revision}, round ${r.round}`}
                      {r.step_up ? ' · confirmed with PIN' : ''}
                      {r.reason_code ? <> · reason <code>{r.reason_code}</code></> : null}
                      {r.comment ? <div>“{r.comment}”</div> : null}
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
