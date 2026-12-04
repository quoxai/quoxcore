/**
 * QUOXPROPOSALS P3: dashboard client for the collector proposals routes
 * (services/collector/lib/proposals/routes.js), reached through the same-origin
 * `/collector` prefix like NotesQ and ContactsQ. Every call goes through the
 * caller's authenticated fetch (authFetch from AuthContext); the decision POST
 * goes through the step-up fetch (useStepUp) so a high or critical approval asks
 * for the person's PIN exactly as the inbox approval card does.
 *
 * No client cache: the collector is the only source of truth. An error body is
 * never treated as data: a non-2xx always throws ProposalApiError with its status.
 */
export const PROPOSALS_BASE = '/collector/api/v1/proposals';

export const RISK_HIGH = new Set(['high', 'critical']);

/** The list filters the page offers, and how each maps onto the API. */
export const FILTERS = [
  { id: 'pending', label: 'Waiting' },
  { id: 'decided', label: 'Decided' },
  { id: 'all', label: 'All' },
];
const DECIDED_STATES = new Set(['approved', 'rejected']);

/** Reason codes offered on the decision panel (the API accepts any short code). */
export const REASON_CODES = [
  { id: '', label: 'No reason given' },
  { id: 'looks_right', label: 'Looks right' },
  { id: 'needs_changes', label: 'Needs changes' },
  { id: 'wrong_target', label: 'Wrong target' },
  { id: 'too_risky', label: 'Too risky' },
  { id: 'not_needed', label: 'Not needed' },
  { id: 'other', label: 'Other' },
];

/** Carries the HTTP status and parsed body so the UI can branch on 403/404/409/410. */
export class ProposalApiError extends Error {
  constructor(status, body) {
    super((body && (body.message || body.error)) || `HTTP ${status}`);
    this.name = 'ProposalApiError';
    this.status = status;
    this.body = body || null;
    this.code = (body && body.error) || null;
  }
}

async function readJson(res) {
  try { return await res.json(); } catch { return null; }
}

async function expectOk(res) {
  if (!res) throw new ProposalApiError(0, { message: 'no response' });
  const body = await readJson(res);
  if (!res.ok) throw new ProposalApiError(res.status, body);
  return body || {};
}

/** A fresh Idempotency-Key for one decision attempt. */
export function newIdempotencyKey() {
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === 'function') return `dash-${c.randomUUID()}`;
  return `dash-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

const enc = encodeURIComponent;

/**
 * Build the client. `fetchFn` is authFetch; `decideFetch` is the step-up fetch
 * (falls back to fetchFn). Both take (url, init) and resolve to a Response.
 */
export function createProposalsApi({ fetchFn, decideFetch }) {
  const get = async (path) => expectOk(await fetchFn(`${PROPOSALS_BASE}${path}`));
  return {
    /** List proposals for a page filter: pending | decided | all. */
    async list(filter = 'pending') {
      if (filter === 'pending') return (await get('?state=pending')).proposals || [];
      const all = (await get('')).proposals || [];
      if (filter === 'decided') return all.filter((p) => DECIDED_STATES.has(p.effective_state));
      return all;
    },
    async get(id) {
      return (await get(`/${enc(id)}`)).proposal || null;
    },
    async receipts(id) {
      return (await get(`/${enc(id)}/receipts`)).receipts || [];
    },
    /**
     * Decide one proposal. `fence` is { revision, round, action_hash } exactly as
     * shown on screen. Returns { receipt, operation_id }. Never retries.
     */
    async decide(id, { verb, revision, round, action_hash, reason_code, comment }, { idempotencyKey, subject } = {}) {
      const body = { verb, revision, round, action_hash };
      if (reason_code) body.reason_code = reason_code;
      if (comment && comment.trim()) body.comment = comment.trim();
      const doFetch = decideFetch || fetchFn;
      const res = await doFetch(`${PROPOSALS_BASE}/${enc(id)}/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(body),
      }, { scope: 'approve', subject });
      return expectOk(res);
    },
  };
}

/** Short form of a sha256 for display; the full hash stays in a title attribute. */
export function shortHash(h) {
  return typeof h === 'string' && h.length > 12 ? `${h.slice(0, 12)}…` : (h || '');
}

/** "3m", "2h", "4d" since a millisecond timestamp. */
export function ageOf(ms, now = Date.now()) {
  const t = typeof ms === 'number' ? ms : Date.parse(ms);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Time left until expiry in words, or null when there is no expiry. */
export function countdownOf(expiresAt, now = Date.now()) {
  if (expiresAt === null || expiresAt === undefined) return null;
  const t = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
  if (!Number.isFinite(t)) return null;
  const s = Math.floor((t - now) / 1000);
  if (s <= 0) return { expired: true, text: 'expired' };
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const text = d > 0 ? `${d}d ${h}h left` : h > 0 ? `${h}h ${m}m left` : m > 0 ? `${m}m ${sec}s left` : `${sec}s left`;
  return { expired: false, text };
}

export function formatWhen(ms) {
  const t = typeof ms === 'number' ? ms : Date.parse(ms);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toLocaleString();
}

/** The header breadcrumb label for a proposal page: its title, truncated; "Proposal" until it loads. Never the id. */
export const BREADCRUMB_MAX = 40;
export function breadcrumbLabelOf(p) {
  const t = p && typeof p.title === 'string' ? p.title.trim() : '';
  if (!t) return 'Proposal';
  return t.length > BREADCRUMB_MAX ? `${t.slice(0, BREADCRUMB_MAX - 1).trimEnd()}…` : t;
}

/**
 * A receipt's verb in plain words. P0 decides approve|reject; the P5 status verbs
 * (defer, delegate, modify) are mapped ahead of time. Anything else is shown as a
 * neutral "Recorded: <words>", never raw snake_case.
 */
export function receiptVerbText(r) {
  const verb = r && typeof r.verb === 'string' ? r.verb : '';
  switch (verb) {
    case 'approve': return 'Approved';
    case 'reject': return 'Rejected';
    case 'modify':
    case 'request_changes': return 'Asked for changes';
    case 'defer': {
      const until = r.defer_until ?? r.until ?? r.deferred_until;
      const when = until !== undefined && until !== null ? formatWhen(until) : '';
      return when ? `Deferred until ${when}` : 'Deferred';
    }
    case 'delegate': {
      const who = r.delegate_to ?? r.delegated_to ?? r.delegate;
      return who ? `Delegated to ${who}` : 'Delegated';
    }
    default: {
      const words = verb.replace(/[_-]+/g, ' ').trim();
      return words ? `Recorded: ${words}` : 'Recorded';
    }
  }
}

/**
 * The one line shown in place of the decision panel once a proposal is no longer
 * waiting: who decided and when, or that nobody did.
 */
export function outcomeLineOf(state, receipts = []) {
  if (state === 'approved' || state === 'rejected') {
    const verb = state === 'approved' ? 'approve' : 'reject';
    const label = state === 'approved' ? 'Approved' : 'Rejected';
    const mine = (receipts || []).filter((r) => r && r.verb === verb);
    const last = mine.reduce((a, r) => (!a || Number(r.decided_at) >= Number(a.decided_at) ? r : a), null);
    if (!last) return label;
    const who = last.decided_by ? ` by ${last.decided_by}` : '';
    const when = formatWhen(last.decided_at);
    return `${label}${who}${when ? ` on ${when}` : ''}`;
  }
  if (state === 'expired') return 'Expired, nobody decided';
  if (state === 'superseded') return 'Replaced by a newer version, nobody decided this one';
  const words = String(state || '').replace(/[_-]+/g, ' ').trim();
  return words ? `Closed: ${words}` : 'Closed';
}
