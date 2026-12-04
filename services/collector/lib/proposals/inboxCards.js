'use strict';

/**
 * QUOXPROPOSALS P4: the inbox (and, through the inbox's own notification routing, email) points deciders at the
 * ONE authenticated decision page. A card is NAVIGATION ONLY:
 *
 *   - one card per org + proposal + revision + round, queued in proposal_inbox_cards in the same transaction as
 *     the revision (store.js queueInboxCard), so a replayed create or a re-run never files twice;
 *   - filed through the collector's one inbox mint (lib/inboxMint.js) as kind 'info' with payload.type
 *     'proposal_review' and payload.subject { type: 'proposal_revision', ... }, which auth's P1 guard
 *     (services/auth/lib/proposalSubject.js) refuses to decide on every inbox decision path;
 *   - its link is /proposals/<id>?rev=<r>&round=<n>; rev and round are for display, the page reads the proposal
 *     fresh and a decision bound to an old revision is 409 stale_revision;
 *   - when the proposal is decided, expires or a new revision supersedes it, the card is closed as informational
 *     through auth's cancel-by-execution (status cancelled, never resolved or approved): no decision, no callback.
 *
 * runTick follows the scheduler triad: failures counted apart from empty ticks, exponential backoff per row, and
 * retirement after maxAttempts so a card that cannot be filed is never retried forever.
 */

const S = require('./store.js');

const CARD_TYPE = 'proposal_review';
const PRIORITY_OF_RISK = Object.freeze({ low: 'low', medium: 'normal', high: 'high', critical: 'urgent' });
const CLOSE_RETRY_MS = 5 * 60_000;
const DEFAULTS = Object.freeze({ leaseMs: 60_000, maxAttempts: 8, baseBackoffMs: 30_000, maxBackoffMs: 60 * 60_000, limit: 50 });

function decisionPagePath(proposalId, revision, round) {
  return `/proposals/${encodeURIComponent(String(proposalId))}?rev=${Number(revision)}&round=${Number(round)}`;
}

/** The card's aee_correlation_id: what auth's cancel-by-execution matches to close exactly this card. */
function correlationKey(proposalId, revision, round) {
  return `proposal:${proposalId}:r${Number(revision)}:n${Number(round)}`;
}

function absoluteLink(path, publicUrl) {
  const base = typeof publicUrl === 'string' ? publicUrl.trim().replace(/\/+$/, '') : '';
  return /^https?:\/\//i.test(base) ? `${base}${path}` : path;
}

// Link shapes, matched with no leading word boundary and tolerant of spaces around ':' and '//', so text that
// punctuation stripping glued or split (`_https://`, `*https*://`, `https ://`) is still caught (VULCAN round 3).
const LINK_RULES = [
  /[a-z][a-z0-9+.-]*\s*:\s*\/\s*\/\s*\S*/gi, //            scheme://anything
  /(?:mailto|javascript|vbscript|data|file|tel|sms):\S+/gi, // scheme without slashes (no space: 'data: x' is prose)
  /\b\d{1,3}(?:\.\d{1,3}){3}\b(?::\d+)?(?:\/\S*)?/g, //      bare IPv4 host(:port)(/path); v1.2.3 has only three parts
  /\/\s*\/\s*\S*/g, //                                       scheme-less //host
  /www\s*\.\s*\S*/gi, //                                     www.anything
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b(?:\/\S*)?/gi, // bare domain.tld(/path)
];

/**
 * Producer text as plain words for a card title and body (VULCAN review of 4300898cf): a producing agent must not
 * be able to plant a link, image or heading. URLs (scheme, autolink or www.) are removed, markdown and HTML
 * punctuation is dropped, and whitespace (newlines included) collapses to one space, so the decision page link the
 * server builds is the ONLY link in the card and in any email or chat copy of it.
 */
function plainProducerText(v, max = 160) {
  let s = String(v == null ? '' : v)
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '') //                               zero-width, joiners, bidi: removed FIRST
    .replace(/<[^>]*>/g, '') //                               HTML tags, so `<b>https</b>://` rejoins and is caught
    .replace(/[\u0000-\u001f\u007f[\]()<>*_`~#|!\\]/g, ' '); // markdown and HTML punctuation
  // Run the link rules to a fixpoint: removing one shape must not leave another behind.
  for (let i = 0; i < 8; i += 1) {
    const before = s;
    for (const re of LINK_RULES) s = s.replace(re, ' ');
    if (s === before) break;
  }
  return s.replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

/**
 * The inbox item for one proposal view at its current revision and round. No actions, options or callback:
 * the only thing a reader can do from it is open the decision page.
 */
function cardFor(view, { publicUrl = '' } = {}) {
  const revision = view.current_revision;
  const round = view.current_round;
  const path = decisionPagePath(view.id, revision, round);
  const link = absoluteLink(path, publicUrl);
  const what = plainProducerText(view.title) || 'a proposal';
  const risk = PRIORITY_OF_RISK[view.risk] ? view.risk : 'medium';
  // The proposal id is in the title: auth folds an open card with the same org + title + kind made in the last
  // 30 minutes, so two proposals with the same producer title must never share one card.
  const title = `Proposal to decide: ${what} · revision ${revision} · ${view.id}`;
  const bodyMd = [
    `**${what}** is waiting for an owner or admin to decide it.`,
    '',
    `Risk: ${risk} · revision ${revision} · round ${round}${view.expires_at ? ` · expires ${new Date(Number(view.expires_at)).toISOString()}` : ''}`,
    '',
    `[Open the decision page](${link})`,
    '',
    'This card is for information. Decide on the decision page, where you see the exact action and its hash; it cannot be approved or rejected from the inbox.',
  ].join('\n');
  return {
    kind: 'info',
    priority: PRIORITY_OF_RISK[risk] || 'normal',
    title,
    bodyMd,
    aeeCorrelationId: correlationKey(view.id, revision, round),
    payload: {
      type: CARD_TYPE,
      source: 'quoxproposals',
      subject: { type: 'proposal_revision', proposal_id: view.id, revision, round },
      proposal_id: view.id,
      revision,
      round,
      risk,
      link: path,
      ...(link !== path ? { url: link } : {}),
    },
  };
}

/** Why a queued card should no longer be open, or null while its proposal still waits on this revision and round. */
function closeReason(db, row, now) {
  const p = S.proposalRow(db, row.org_id, row.proposal_id);
  if (!p) return 'missing';
  const rev = S.revisionRow(db, row.org_id, p.id, p.current_revision);
  const state = S.effectiveState(p.state, rev, now);
  if (state !== 'pending') return state;
  if (p.current_revision !== row.revision || p.current_round !== row.round) return 'superseded';
  return null;
}

const REASON_TEXT = {
  approved: 'The proposal was approved on its decision page.',
  rejected: 'The proposal was rejected on its decision page.',
  expired: 'The proposal expired before anyone decided it.',
  superseded: 'A newer revision replaced this one; it has its own card.',
  missing: 'The proposal no longer exists.',
};

function backoffMs(attempts, o) {
  return Math.min(o.baseBackoffMs * 2 ** Math.max(0, attempts - 1), o.maxBackoffMs);
}

function setRow(db, row, fields, now) {
  const cols = Object.keys(fields);
  db.prepare(`UPDATE proposal_inbox_cards SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = @now
    WHERE org_id = @org AND proposal_id = @pid AND revision = @rev AND round = @round`)
    .run({ ...fields, now, org: row.org_id, pid: row.proposal_id, rev: row.revision, round: row.round });
}

/** Close phase: cards whose proposal moved on. Never-filed rows close locally; filed ones are closed in auth. */
async function closeMovedOn(db, { cancel, now, limit }, out) {
  // Only rows whose proposal really moved on (decided, superseded, expired or gone), so open cards never crowd
  // the page; a filed card whose close failed waits for its next_attempt_at.
  const rows = db.prepare(`SELECT c.* FROM proposal_inbox_cards c
    LEFT JOIN proposals p ON p.org_id = c.org_id AND p.id = c.proposal_id
    LEFT JOIN proposal_revisions r ON r.org_id = p.org_id AND r.proposal_id = p.id AND r.revision = p.current_revision
    WHERE c.status IN ('pending','failed','filed')
      AND (c.status <> 'filed' OR c.next_attempt_at IS NULL OR c.next_attempt_at <= @now)
      AND (p.id IS NULL OR p.state <> 'pending' OR p.current_revision <> c.revision OR p.current_round <> c.round
           OR (r.expires_at IS NOT NULL AND r.expires_at <= @now))
    ORDER BY c.updated_at LIMIT @lim`).all({ now, lim: limit });
  for (const row of rows) {
    const reason = closeReason(db, row, now);
    if (!reason) continue;
    if (row.status !== 'filed') {
      setRow(db, row, { status: 'closed', closed_reason: reason, claimed_until: null }, now);
      out.closed += 1;
      continue;
    }
    let r;
    try {
      r = await cancel({ orgId: row.org_id, correlationKey: correlationKey(row.proposal_id, row.revision, row.round), reason: REASON_TEXT[reason] || reason });
    } catch (err) { r = { ok: false, error: err && err.message }; }
    if (r && r.ok) {
      setRow(db, row, { status: 'closed', closed_reason: reason, last_error: null }, now);
      out.closed += 1;
    } else {
      setRow(db, row, { last_error: String((r && r.error) || 'close failed').slice(0, 500), next_attempt_at: now + CLOSE_RETRY_MS }, now);
      out.errors += 1;
    }
  }
}

/** Claim one due row (pending, failed and due, or an abandoned mint whose lease passed). True when this caller owns it. */
function claim(db, row, now, leaseMs) {
  return db.prepare(`UPDATE proposal_inbox_cards SET status = 'minting', claimed_until = ?, attempts = attempts + 1, updated_at = ?
    WHERE org_id = ? AND proposal_id = ? AND revision = ? AND round = ?
      AND (status = 'pending' OR (status = 'failed' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
           OR (status = 'minting' AND claimed_until IS NOT NULL AND claimed_until <= ?))`)
    .run(now + leaseMs, now, row.org_id, row.proposal_id, row.revision, row.round, now, now).changes === 1;
}

async function fileDue(db, { mint, now, publicUrl, limit, ...o }, out) {
  const rows = db.prepare(`SELECT * FROM proposal_inbox_cards
    WHERE status = 'pending' OR (status = 'failed' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
       OR (status = 'minting' AND claimed_until IS NOT NULL AND claimed_until <= ?)
    ORDER BY created_at LIMIT ?`).all(now, now, limit);
  for (const row of rows) {
    if (!claim(db, row, now, o.leaseMs)) continue;
    out.claimed += 1;
    const reason = closeReason(db, row, now);
    if (reason) {
      setRow(db, row, { status: 'closed', closed_reason: reason, claimed_until: null }, now);
      out.closed += 1;
      continue;
    }
    const view = S.getProposal(db, { orgId: row.org_id, actorKind: 'service', actorId: 'proposals-inbox' }, row.proposal_id, { now });
    let r;
    try { r = await mint(cardFor(view, { publicUrl }), row.org_id); } catch (err) { r = { ok: false, error: err && err.message }; }
    const attempts = row.attempts + 1;
    if (r && r.ok && r.itemId) {
      setRow(db, row, { status: 'filed', inbox_item_id: String(r.itemId), claimed_until: null, last_error: null, next_attempt_at: null }, now);
      out.filed += 1;
    } else if (attempts >= o.maxAttempts) {
      setRow(db, row, { status: 'retired', claimed_until: null, last_error: String((r && r.error) || 'mint failed').slice(0, 500) }, now);
      out.retired += 1;
      out.failed += 1;
    } else {
      setRow(db, row, { status: 'failed', claimed_until: null, next_attempt_at: now + backoffMs(attempts, o), last_error: String((r && r.error) || 'mint failed').slice(0, 500) }, now);
      out.failed += 1;
    }
  }
}

/**
 * One pass: close the cards whose proposal moved on, then file the due ones. Closing first means a revision's
 * old card is closed before its new one is filed.
 * deps: { mint(card, orgId) -> { ok, itemId, error }, cancel({ orgId, correlationKey, reason }) -> { ok, error },
 *         now?, publicUrl?, leaseMs?, maxAttempts?, baseBackoffMs?, maxBackoffMs?, limit? }
 * Returns { claimed, filed, failed, retired, closed, errors, progress } (the dispatch scheduler's tick shape).
 */
async function runTick(db, deps = {}) {
  if (typeof deps.mint !== 'function' || typeof deps.cancel !== 'function') throw new Error('inboxCards.runTick needs mint and cancel');
  const o = { ...DEFAULTS, ...Object.fromEntries(Object.entries(deps).filter(([k, v]) => k in DEFAULTS && v !== undefined)) };
  const now = deps.now !== undefined ? deps.now : Date.now();
  const out = { claimed: 0, filed: 0, failed: 0, retired: 0, closed: 0, errors: 0 };
  await closeMovedOn(db, { cancel: deps.cancel, now, limit: o.limit }, out);
  await fileDue(db, { mint: deps.mint, now, publicUrl: deps.publicUrl || '', ...o }, out);
  return { ...out, acked: out.filed, progress: out.filed + out.closed > 0 };
}

/** The real mint: the collector's one inbox mint (auth assigns the card to the org's owners and admins). */
function realMint(card, orgId) {
  const { mintInboxItem } = require('../inboxMint.js');
  return mintInboxItem({ orgId, ...card });
}

/** The real close: auth's cancel-by-execution, matched on the card's aee_correlation_id. Informational, not a decision. */
async function realCancel({ orgId, correlationKey: key, reason }, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const base = process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;
  if (!serviceKey) return { ok: false, error: 'INTERNAL_SERVICE_KEY not configured' };
  try {
    const res = await fetchImpl(`${base}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/cancel-by-execution`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-service-key': serviceKey },
      body: JSON.stringify({ approval_id: key, reason }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, error: `inbox close failed: auth ${res.status}` };
    const data = await res.json().catch(() => ({}));
    return { ok: true, cancelled: Number(data && data.cancelled) || 0 };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

/**
 * A runner for the routes: nudge() runs one tick now unless one is already running (the claim makes overlap safe
 * anyway; this only avoids piling up passes). The boot scheduler drives the same tick for every other producer.
 */
function createInboxCardRunner({ db = () => S.handle(), mint = realMint, cancel = realCancel, publicUrl = () => process.env.QUOX_PUBLIC_URL || '', log = (m) => console.warn(m) } = {}) {
  let running = null;
  const tick = () => runTick(db(), { mint, cancel, publicUrl: publicUrl() });
  return {
    tick,
    nudge() {
      if (running) return running;
      running = tick().catch((err) => { log(`[Proposals] inbox card tick failed: ${err && err.message}`); return null; })
        .finally(() => { running = null; });
      return running;
    },
  };
}

let _shared = null;
/** The collector's one runner (server.js: the boot scheduler and the routes' nudge share it). */
function defaultRunner() {
  if (!_shared) _shared = createInboxCardRunner();
  return _shared;
}

module.exports = { defaultRunner, plainProducerText, CARD_TYPE, PRIORITY_OF_RISK, decisionPagePath, correlationKey, cardFor, closeReason, runTick, realMint, realCancel, createInboxCardRunner };
