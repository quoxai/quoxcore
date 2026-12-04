'use strict';

/**
 * COMMANDERQ P8 compatibility over commitments.db (AQ-9H LADON Phase 1a, plan v6.2 section
 * 3.1.1 "P8 migration", owner S7).
 *
 * The P8 tools commitment_create | commitment_list | commitment_resolve keep their names and
 * input shapes and now write and read `agent_promise` rows in commitments.db (the volt
 * commitment_ledger is the migration SOURCE only, see migrateP8.js). Changes that ride this:
 *   - the principal is the person on the trusted ctx (P8 rows had no person);
 *   - a store write failure fails the call (P8's insert was non-fatal);
 *   - a new signed volt `commitment` artifact carries HASHES ONLY (the promise field holds
 *     `sha256:<hex>`), never the promise text; P8-era artifacts are append-only and keep
 *     the text they were signed with (stated in STATUS);
 *   - the escalation card carries {commitment_id, status, note_len} and a link, never the
 *     note (the note stays in the store, close_note);
 *   - status names map P8 <-> store: fulfilled = done, cancelled = dropped, escalated.
 * An agent may close or escalate only its OWN agent_promise rows (transitions.js p8 lane);
 * i_owe / owed_to_me rows are refused here (human-only).
 */

const crypto = require('crypto');
const store = require('./store.js');
const capture = require('./capture.js');
const { applyTransition } = require('./transitions.js');

let _deps = {};
/** server.js wires { signArtifact(body, ctx) -> {artifact_id}, fileInboxCard(card) }. */
function setP8Deps(deps) { _deps = deps && typeof deps === 'object' ? { ...deps } : {}; }
function fileInboxCard() {
  return typeof _deps.fileInboxCard === 'function' ? _deps.fileInboxCard : require('../commanderqWriteTools.js').fileInboxCard;
}

const TO_STORE = { fulfilled: 'done', cancelled: 'dropped', escalated: 'escalated' };
const TO_P8 = { done: 'fulfilled', dropped: 'cancelled', escalated: 'escalated', open: 'open', at_risk: 'open', proposed: 'open' };
const sha = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

function p8View(r, nowIso) {
  const status = TO_P8[r.status] || r.status;
  const overdue = status === 'open' && !!r.due_at && Date.parse(r.due_at) < Date.parse(nowIso);
  return {
    commitment_id: r.commitment_id,
    org_id: r.org_id,
    promise: r.what,
    owner: r.created_by,
    due_at: r.due_at,
    status,
    created_at: r.created_at,
    resolved_at: r.closed_at,
    artifact_id: r.artifact_id,
    overdue,
  };
}

/** commitment_create. Returns { commitment_id, status:'open' }; throws on any failure. */
async function createAgentPromise(ctx, input = {}) {
  const scope = capture.agentScope(ctx);
  const promise = typeof input.promise === 'string' ? input.promise.trim() : '';
  if (!promise) throw new store.CommitmentError('promise_required', 400, 'promise is required');
  const commitmentId = `cmt_${Date.now().toString(36).padStart(9, '0')}${crypto.randomBytes(10).toString('hex')}`;
  let artifactId = null;
  if (typeof _deps.signArtifact === 'function') {
    const signed = await _deps.signArtifact({
      status: 'open',
      promise: `sha256:${sha(promise)}`,
      owner: scope.actor.id,
      commitment_id: commitmentId,
      org_id: scope.orgId,
      principal_user_id: scope.principalUserId,
      direction: 'agent_promise',
      source_kind: 'agent_turn',
    }, ctx);
    artifactId = signed && signed.artifact_id ? String(signed.artifact_id) : null;
    if (!artifactId) throw new Error('commitment artifact signing returned no artifact id');
  }
  const conv = capture.conversationKey(ctx);
  const fields = store.validateAddInput({
    direction: 'agent_promise',
    what: promise,
    source_kind: 'agent_turn',
    source_ref: artifactId ? `volt:${artifactId}` : (conv ? `turn:${conv}` : `${scope.actor.id}:${commitmentId}`),
    source_quote: promise,
    due_at: input.due_at || null,
  }, { allowAgentPromise: true });
  const row = store._insert(scope, fields, {
    commitment_id: commitmentId, status: 'open', capture_mode: 'p8_wrapper', quote_verified: false,
    artifact_id: artifactId, history: { p8_owner_len: String(input.owner || '').length, channel: input.channel ? String(input.channel).slice(0, 40) : null },
  });
  return { commitment_id: row.commitment_id, status: 'open', artifact_id: row.artifact_id };
}

/** commitment_list: the principal's agent promises in the P8 shape and filters. */
function listAgentPromises(ctx, { filter = 'open', now } = {}) {
  const scope = capture.agentScope(ctx);
  const nowIso = now || new Date().toISOString();
  let rows;
  if (filter === 'all') rows = store.listCommitments(scope, { direction: 'agent_promise', includeClosed: true });
  else if (filter === 'overdue') rows = store.listCommitments(scope, { direction: 'agent_promise', status: ['open', 'at_risk'], dueBefore: nowIso });
  else if (TO_STORE[filter]) rows = store.listCommitments(scope, { direction: 'agent_promise', status: TO_STORE[filter] });
  else rows = store.listCommitments(scope, { direction: 'agent_promise', status: ['open', 'at_risk'] });
  return { filter, count: rows.length, commitments: rows.map((r) => p8View(r, nowIso)) };
}

/**
 * commitment_resolve. status: fulfilled | escalated | cancelled. Escalation files a human
 * card WITHOUT the note. `actor` defaults to the ctx agent.
 */
async function resolveAgentPromise(ctx, { commitment_id: id, status, note } = {}, { actor } = {}) {
  const scope = capture.agentScope(ctx);
  const to = TO_STORE[status];
  if (!to) return { ok: false, error: 'invalid_status' };
  const noteText = typeof note === 'string' ? note : '';
  const r = applyTransition({
    orgId: scope.orgId, principalUserId: scope.principalUserId, commitmentId: id, to,
    actor: actor || scope.actor, p8: true, via: 'p8', note: noteText || (to === 'dropped' ? 'cancelled via commitment_resolve' : ''),
  });
  if (!r.ok) {
    return { ok: false, error: r.error === 'illegal_transition' && r.from && r.from !== 'open' ? 'already_resolved' : r.error, previous_status: r.from ? (TO_P8[r.from] || r.from) : undefined };
  }
  const out = { ok: true, previous_status: 'open', status };
  if (to === 'escalated') {
    out.escalation_filed = false;
    try {
      const card = await fileInboxCard()({
        orgId: scope.orgId,
        kind: 'approval',
        title: 'Commitment escalated',
        bodyMd: `A commitment was escalated and needs a person.\n\n- Commitment: \`${id}\`\n- Status: escalated\n- Note: ${noteText.length} characters, kept in the commitment\n\nOpen it: /commitments/${encodeURIComponent(id)} (or \`quox commitments show ${id}\`).`,
        payload: {
          commitment_id: id,
          status: 'escalated',
          note_len: noteText.length,
          kind_detail: 'commitment_escalation',
          link: `/commitments/${encodeURIComponent(id)}`,
          what: { action: 'decide escalated commitment', target: `commitment ${id}`, summary: `decide on escalated commitment ${id}` },
        },
      });
      out.escalation_filed = !!(card && card.ok);
    } catch (e) {
      console.warn('[commitments] escalation card failed (the commitment IS escalated in the store):', e && e.message);
    }
  }
  return out;
}

module.exports = { setP8Deps, createAgentPromise, listAgentPromises, resolveAgentPromise, TO_STORE, TO_P8 };
