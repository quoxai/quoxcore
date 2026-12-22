'use strict';

/**
 * Report kind proposals-summary (PRAXIS): the proposals in the caller's org, optionally inside a window (since, until:
 * when the proposal was made) and from one producer (who made revision 1, e.g. scout or praxis).
 *
 *   Counts      one line per effective state (lib/proposals/store.js EFFECTIVE_STATES), then, when any, how many still
 *               waiting for a decision expire within EXPIRING_SOON_MS of when the report was built, then the total
 *   Proposals   one item per proposal: title, effective state, risk, producer, and who decided it and when if it is
 *               approved or rejected, and when a waiting one expires. Cites { kind: proposal, id, rev: current_revision } and every decision receipt
 *               on it as { kind: decision_receipt, id, rev: the revision the receipt decided }.
 *   unknowns    a decided proposal with no matching receipt, a missing producer, or a truncated read
 *
 * Reads only, through lib/proposals/store.js listProposals / revisionRow / listReceipts, with the org from ctx only:
 * the subject carries a window and a producer, never an org.
 *
 * Visibility (VULCAN condition 2): the report takes the STRICTEST visibility of its cited sources. Proposals have no
 * private visibility today (every member of the org reads every proposal in it: the store filters on org only), so
 * the loader marks each one 'org' and the report is org-visible. The rule is still applied in build(): any source
 * not marked 'org' (or not marked at all) makes the whole report private.
 */

const { ReportError, inert } = require('../common.js');
const { allowlisted } = require('./subject.js');

const KIND = 'proposals-summary';
const SUBJECT_KEYS = Object.freeze(['since', 'until', 'producer']);
const PAGE = 500;
const MAX_PROPOSALS = 2000;
const MAX_PRODUCER = 200;
const MAX_RECEIPTS_SHOWN = 20;
// QINTEL R5 chat rung (owner: "report for approval or decisions"): a proposal still waiting for a person that expires
// within this window counts as expiring soon. The waiting states are the ones a person can still decide.
const EXPIRING_SOON_MS = 72 * 3600000;
const WAITING_STATES = Object.freeze(['pending', 'deferred', 'changes_requested']);

const iso = (ms) => new Date(ms).toISOString();
const bad = (message) => new ReportError('invalid_input', 400, message);

function timeOf(v, what) {
  if (v === undefined || v === null) return null;
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() ? Date.parse(v.trim()) : NaN);
  if (!Number.isFinite(n) || n <= 0) throw bad(`${what} must be a date or timestamp`);
  return Math.floor(n);
}

function parseSubject(raw) {
  const s = allowlisted(raw, SUBJECT_KEYS, KIND);
  const since = timeOf(s.since, 'since');
  const until = timeOf(s.until, 'until');
  if (since !== null && until !== null && since > until) throw bad('since must not be after until');
  let producer = null;
  if (s.producer !== undefined) {
    if (typeof s.producer !== 'string' || !s.producer.trim() || s.producer.length > MAX_PRODUCER) throw bad('producer must be a producer id (for example scout or praxis)');
    producer = s.producer.trim();
  }
  return { since, until, producer };
}

/** The proposals, their producers and receipts, read with the org from ctx only. */
async function load(ctx, subject, deps) {
  const P = deps.P;
  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  const db = deps.proposalsDb();
  const total = P.countProposals(db, ctx, { now });
  const rows = [];
  for (let off = 0; off < Math.min(total, MAX_PROPOSALS); off += PAGE) {
    const page = P.listProposals(db, ctx, { now, limit: PAGE, offset: off });
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  const proposals = [];
  for (const p of rows) {
    if (subject.since !== null && p.created_at < subject.since) continue;
    if (subject.until !== null && p.created_at > subject.until) continue;
    const first = P.revisionRow(db, ctx.orgId, p.id, 1);
    const prod = first ? { kind: first.created_by_kind, id: first.created_by } : null;
    if (subject.producer !== null && (!prod || prod.id !== subject.producer)) continue;
    proposals.push({
      id: p.id,
      title: p.title,
      effective_state: p.effective_state,
      current_revision: p.current_revision,
      risk: p.risk,
      producer: prod,
      created_at: p.created_at,
      expires_at: Number.isFinite(p.expires_at) ? p.expires_at : null,
      receipts: P.listReceipts(db, ctx, p.id).map((r) => ({ receipt_id: r.receipt_id, revision: r.revision, verb: r.verb, decided_by: r.decided_by, decided_at: r.decided_at })),
      // No private visibility exists for proposals (see the header): every one is org-visible.
      visibility: 'org',
    });
  }
  return { orgId: ctx.orgId, subject, proposals, now, total, truncated: total > MAX_PROPOSALS, states: P.EFFECTIVE_STATES || [] };
}

function subjectOf(orgId, subject) {
  const out = [{ kind: 'org', id: orgId }];
  if (subject.since !== null || subject.until !== null) {
    out.push({ kind: 'window', id: `${subject.since !== null ? iso(subject.since) : 'start'}..${subject.until !== null ? iso(subject.until) : 'now'}` });
  }
  if (subject.producer !== null) out.push({ kind: 'producer', id: subject.producer });
  return out;
}
function subjectKeyOf(subject) {
  const parts = [];
  if (subject.since !== null) parts.push(`since=${iso(subject.since)}`);
  if (subject.until !== null) parts.push(`until=${iso(subject.until)}`);
  if (subject.producer !== null) parts.push(`producer=${subject.producer}`);
  return parts.length ? parts.join('&') : 'org';
}

const DECIDING_VERB = { approved: 'approve', rejected: 'reject' };

function build(src) {
  const subject = src.subject || { since: null, until: null, producer: null };
  const proposals = src.proposals || [];
  const unknowns = [];
  if (src.truncated) unknowns.push({ text: `cannot determine whether the summary is complete: the org has ${src.total} proposals and only the newest ${MAX_PROPOSALS} were read` });

  const byState = new Map((src.states || []).map((s) => [s, []]));
  const items = [];
  const expiring = [];
  const builtAt = Number.isFinite(src.now) ? src.now : null;
  for (const p of proposals) {
    const cite = { kind: 'proposal', id: p.id, rev: p.current_revision };
    const receipts = (p.receipts || []).slice(0, MAX_RECEIPTS_SHOWN);
    const cites = [cite, ...receipts.map((r) => ({ kind: 'decision_receipt', id: r.receipt_id, rev: r.revision }))];
    const about = { kind: 'proposal', id: p.id };
    const parts = [
      p.title ? `"${inert(p.title, 200)}"` : 'untitled',
      `state ${p.effective_state}`,
      `risk ${p.risk || 'not recorded'}`,
      p.producer ? `produced by ${inert(p.producer.kind, 20)} ${inert(p.producer.id, 80)} at ${iso(p.created_at)}` : 'producer not recorded',
    ];
    if (!p.producer) unknowns.push({ about, text: `cannot determine who produced proposal ${p.id}: its first revision is not recorded` });
    const verb = DECIDING_VERB[p.effective_state];
    if (verb) {
      const r = [...(p.receipts || [])].reverse().find((x) => x.verb === verb);
      if (r) parts.push(`decided: ${verb} by ${inert(r.decided_by, 80)} at ${iso(r.decided_at)} (receipt ${r.receipt_id})`);
      else unknowns.push({ about, text: `cannot determine who decided proposal ${p.id}: it is ${p.effective_state} but no ${verb} receipt is recorded` });
    }
    if (WAITING_STATES.includes(p.effective_state) && Number.isFinite(p.expires_at)) {
      parts.push(`expires ${iso(p.expires_at)}`);
      if (builtAt !== null && p.expires_at > builtAt && p.expires_at - builtAt <= EXPIRING_SOON_MS) expiring.push(cite);
    }
    const other = (p.receipts || []).filter((x) => x.verb !== verb).length;
    if (other) parts.push(`${other} other receipt(s)`);
    items.push({ text: parts.join(' · '), cites });
    if (!byState.has(p.effective_state)) byState.set(p.effective_state, []);
    byState.get(p.effective_state).push(cite);
  }

  const counts = [];
  for (const [state, cs] of byState) if (cs.length) counts.push({ text: `${cs.length} ${state}`, cites: cs });
  if (expiring.length) counts.push({ text: `${expiring.length} expiring within ${EXPIRING_SOON_MS / 3600000} hours`, cites: expiring });
  counts.push({ text: `${proposals.length} total`, cites: [] });

  // Strictest visibility of every cited source: anything not marked org makes the report private.
  const visibility = proposals.every((p) => p.visibility === 'org') ? 'org' : 'private';

  return {
    kind: KIND,
    visibility,
    note_scopes: [],
    subject_key: subjectKeyOf(subject),
    subject: subjectOf(src.orgId, subject),
    sections: [{ title: 'Counts', items: counts }, { title: `Proposals (${items.length})`, items }],
    unknowns,
  };
}

module.exports = { kind: KIND, subjectKeys: SUBJECT_KEYS, parseSubject, load, build, EXPIRING_SOON_MS, WAITING_STATES };
