'use strict';

/**
 * AQ-9H LADON Phase 6 slice 2 (plan v6.2 3.1.4): durable Ladon hand-offs.
 *
 * delegationLate.js keeps detached delegation handles in a bounded in-memory Map, so a collector
 * restart loses them. For Ladon's hand-offs (delegate_to_agent with ctx.agentId 'ladon' only; every
 * other agent is unchanged) this module keeps one row per hand-off in lucid-world.db, beside the
 * World Model and the brief tables, through the shared handle (worldStore.handle()). Idempotent
 * CREATE IF NOT EXISTS, the same pattern as briefStore.ensureBriefTables.
 *
 *   ladon_delegations  handle, org, person, from/to agent, sha256 of the task (NEVER the text),
 *                      deadline, state (open | closed | late | reraised | abandoned), the typed
 *                      result's status and a reference to it, and the times.
 *
 * Close needs a TYPED result (the C1 delegation_result shape, lib/delegationResult.js): a status
 * from a fixed set and the C1 fields with their shapes. Free text or a malformed object never
 * closes a hand-off. outcome_unknown (still running) is not a result: the row stays open.
 *
 * The sweep: an open row past deadline_at is marked late, then re-raised ONCE (reraised_at is
 * the durable guard, so a restart never re-raises again). A re-raised row still not closed after
 * the abandon window is abandoned. Closed and abandoned rows are retired: never selected again.
 *
 * Witness: AEE intents quox.ladon.delegation.{opened,closed,late,reraised,abandoned} through an
 * injectable audit fn (server.js passes storeAuditEnvelope). Ids, agent ids, states and counts
 * only: no task text, no names.
 *
 * Every read names the org AND the person: there is no cross-person read here.
 */

const crypto = require('crypto');
const W = require('../lucid/intelligence/worldStore.js');

const STATES = ['open', 'closed', 'late', 'reraised', 'abandoned'];
// The C1 statuses that are a RESULT. outcome_unknown (still running) is valid C1 but not final.
const FINAL_STATUSES = ['completed', 'partial', 'awaiting_approval', 'denied', 'failed', 'budget_exhausted'];
const PENDING_STATUSES = ['outcome_unknown'];
const CLOSABLE_STATES = ['open', 'late', 'reraised'];
const DEFAULT_ABANDON_AFTER_MS = 24 * 3600 * 1000;
const SWEEP_LIMIT = 500;
const LIST_LIMIT = 200;

class DelegationError extends Error {
  constructor(message, code = 'invalid_delegation', status = 400) { super(message); this.code = code; this.status = status; }
}

let _audit = null;
function setAudit(fn) { _audit = typeof fn === 'function' ? fn : null; }

function witness(op, row, extra = {}) {
  if (!_audit || !row) return;
  try {
    _audit({
      type: 'event',
      from: `agent.${row.from_agent || 'ladon'}`,
      to: 'audit.system',
      intent: `quox.ladon.delegation.${op}`,
      corr: row.handle,
      org_id: row.org_id,
      // principal_user_id (AQ-9H LADON P7): the review counts hand-off receipts for one person by this field.
      payload: { handle: row.handle, principal_user_id: row.principal_user_id, from_agent: row.from_agent, to_agent: row.to_agent, state: row.state, ...extra },
    });
  } catch (err) {
    // Evidence failure never fails the write: the row is already durable.
    console.warn('[ladon delegations] audit envelope emit failed (non-fatal):', err && err.message);
  }
}

function db() { return W.handle(); }

function ensureDelegationTables(d = db()) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS ladon_delegations (
      handle TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      principal_user_id TEXT NOT NULL,
      from_agent TEXT NOT NULL,
      to_agent TEXT NOT NULL,
      task_hash TEXT NOT NULL,
      deadline_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'open',
      result_status TEXT,
      result_ref TEXT,
      opened_at INTEGER NOT NULL,
      closed_at INTEGER,
      reraised_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS ladon_delegations_person ON ladon_delegations (org_id, principal_user_id, state, opened_at);
    CREATE INDEX IF NOT EXISTS ladon_delegations_due ON ladon_delegations (state, deadline_at);
  `);
  return d;
}

const nonEmpty = (s) => typeof s === 'string' && s.trim() !== '';
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const lc = (s) => String(s || '').trim().toLowerCase();

function open({ orgId, principalUserId, fromAgent = 'ladon', toAgent, task, deadlineMs } = {}, now = Date.now()) {
  if (!nonEmpty(orgId)) throw new DelegationError('a hand-off needs an org');
  if (!nonEmpty(principalUserId)) throw new DelegationError('a hand-off needs a person');
  if (!nonEmpty(toAgent)) throw new DelegationError('a hand-off needs the agent it went to');
  if (!nonEmpty(task)) throw new DelegationError('a hand-off needs a task');
  const ms = Number(deadlineMs);
  const row = {
    handle: `ldg_${crypto.randomUUID()}`,
    org_id: orgId,
    principal_user_id: principalUserId,
    from_agent: lc(fromAgent) || 'ladon',
    to_agent: lc(toAgent),
    task_hash: crypto.createHash('sha256').update(String(task)).digest('hex'),
    deadline_at: now + (Number.isFinite(ms) && ms > 0 ? ms : 0),
    state: 'open',
    result_status: null,
    result_ref: null,
    opened_at: now,
    closed_at: null,
    reraised_at: null,
  };
  db().prepare(`INSERT INTO ladon_delegations (handle, org_id, principal_user_id, from_agent, to_agent, task_hash, deadline_at, state, opened_at)
    VALUES (@handle, @org_id, @principal_user_id, @from_agent, @to_agent, @task_hash, @deadline_at, @state, @opened_at)`).run(row);
  witness('opened', row);
  return row;
}

/** { ok, reason } for a candidate typed result. Only the C1 shape passes; free text never does. */
function checkTypedResult(r) {
  if (!isObj(r)) return { ok: false, reason: 'typed_result_required' };
  if (typeof r.status !== 'string') return { ok: false, reason: 'typed_result_required' };
  if (PENDING_STATUSES.includes(r.status)) return { ok: false, reason: 'result_not_final' };
  if (!FINAL_STATUSES.includes(r.status)) return { ok: false, reason: 'unknown_status' };
  if (!isObj(r.coverage)) return { ok: false, reason: 'malformed_result' };
  for (const k of ['evidence_refs', 'proposed_actions', 'confirmed_operation_ids', 'unresolved_items']) {
    if (!Array.isArray(r[k])) return { ok: false, reason: 'malformed_result' };
  }
  if (!isObj(r.spend)) return { ok: false, reason: 'malformed_result' };
  if (!(r.error_class === null || r.error_class === undefined || typeof r.error_class === 'string')) return { ok: false, reason: 'malformed_result' };
  return { ok: true };
}

/** A reference to the result, never its text: the invocation id when there is one, else a hash of the typed object. */
function resultRef(r) {
  if (nonEmpty(r.invocation_id)) return `inv:${r.invocation_id}`;
  const { text, ...rest } = r; // eslint-disable-line no-unused-vars
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex')}`;
}

function rowByHandle(handle, orgId) {
  if (!nonEmpty(handle)) return null;
  return orgId
    ? db().prepare('SELECT * FROM ladon_delegations WHERE handle = ? AND org_id = ?').get(handle, orgId) || null
    : db().prepare('SELECT * FROM ladon_delegations WHERE handle = ?').get(handle) || null;
}

/**
 * Close a hand-off with its typed result. Returns { closed: true, row } or { closed: false, reason }.
 * Refused (row unchanged): not a typed result, unknown or not-final status, unknown handle (or wrong
 * org when opts.orgId is given), or a row that is already closed or abandoned.
 */
function close(handle, typedResult, { now = Date.now(), orgId = null } = {}) {
  const check = checkTypedResult(typedResult);
  const row = rowByHandle(handle, orgId);
  if (!row) return { closed: false, reason: 'not_found' };
  if (!check.ok) return { closed: false, reason: check.reason };
  if (!CLOSABLE_STATES.includes(row.state)) return { closed: false, reason: 'not_open' };
  const ref = resultRef(typedResult);
  const info = db().prepare(`UPDATE ladon_delegations SET state = 'closed', result_status = ?, result_ref = ?, closed_at = ?
    WHERE handle = ? AND state IN ('open', 'late', 'reraised')`).run(typedResult.status, ref, now, row.handle);
  if (info.changes !== 1) return { closed: false, reason: 'not_open' };
  const out = { ...row, state: 'closed', result_status: typedResult.status, result_ref: ref, closed_at: now };
  witness('closed', out, { result_status: typedResult.status, error_class: typedResult.error_class || null });
  return { closed: true, row: out };
}

function gate(isEnabled, orgId, tally) {
  if (typeof isEnabled !== 'function') return true;
  try { return isEnabled(orgId) === true; } catch (err) {
    tally.failed += 1;
    console.warn(`[ladon delegations] sweep gate failed for an org (counted as a failure): ${err && err.message}`);
    return false;
  }
}

/**
 * The orgs a sweep may touch, decided ONCE per sweep and applied in SQL, so rows of an org with the
 * sweep off are never read into the bounded batch (they would otherwise fill SWEEP_LIMIT and starve
 * every enabled org). null = no gate (every org).
 */
function enabledOrgs(isEnabled, tally) {
  if (typeof isEnabled !== 'function') return null;
  return orgsWithWork().filter((orgId) => gate(isEnabled, orgId, tally));
}
function orgClause(orgIds) {
  if (orgIds === null) return { sql: '', params: [] };
  if (!orgIds.length) return { sql: ' AND 0', params: [] };
  return { sql: ` AND org_id IN (${orgIds.map(() => '?').join(', ')})`, params: orgIds };
}

/** Mark open rows past their deadline late. Returns the rows marked. */
function markLate(now = Date.now(), { isEnabled, tally = { failed: 0 }, orgIds } = {}) {
  const scope = orgClause(orgIds !== undefined ? orgIds : enabledOrgs(isEnabled, tally));
  const due = db().prepare(`SELECT * FROM ladon_delegations WHERE state = 'open' AND deadline_at < ?${scope.sql} ORDER BY deadline_at LIMIT ${SWEEP_LIMIT}`).all(now, ...scope.params);
  const upd = db().prepare(`UPDATE ladon_delegations SET state = 'late' WHERE handle = ? AND state = 'open'`);
  const marked = [];
  for (const row of due) {
    if (upd.run(row.handle).changes === 1) {
      const out = { ...row, state: 'late' };
      marked.push(out);
      witness('late', out, { overdue_ms: now - row.deadline_at });
    }
  }
  return marked;
}

/**
 * Re-raise a late hand-off, at most ONCE per handle (reraised_at is the durable guard). extra rides on the
 * witness payload only (chase passes { by: 'person' }); the sweep passes nothing, as before.
 */
function reraise(handle, now = Date.now(), extra = {}) {
  const info = db().prepare(`UPDATE ladon_delegations SET state = 'reraised', reraised_at = ?
    WHERE handle = ? AND state = 'late' AND reraised_at IS NULL`).run(now, handle);
  if (info.changes !== 1) return false;
  witness('reraised', { ...rowByHandle(handle) }, extra);
  return true;
}

/**
 * AQ-9H LADON Phase 6 slice 4: chase, the person asks to raise one of their OWN late hand-offs again now. The task
 * text was never stored, so nothing is re-run: the row moves late -> reraised through reraise() (the same once-only
 * guard as the sweep), witnessed with by: 'person'. Returns { ok: true, delegation } or
 * { ok: false, status, reason, state?, message }: 404 not_found for a handle that is not this person's in this org
 * (another person's or org's looks exactly like none), 409 not_late naming the state for anything not late.
 */
function chase({ orgId, principalUserId, handle } = {}, now = Date.now()) {
  requirePerson({ orgId, principalUserId });
  const row = nonEmpty(handle)
    ? db().prepare('SELECT * FROM ladon_delegations WHERE handle = ? AND org_id = ? AND principal_user_id = ?').get(handle, orgId, principalUserId)
    : null;
  if (!row) return { ok: false, status: 404, reason: 'not_found', message: 'no hand-off of yours has that handle' };
  const refuse = (state) => ({
    ok: false, status: 409, reason: 'not_late', state,
    message: state === 'reraised'
      ? 'that hand-off was already raised again (reraised); it is raised at most once'
      : `only a late hand-off can be chased; this one is ${state}`,
  });
  if (row.state !== 'late' || row.reraised_at !== null) return refuse(row.state);
  if (!reraise(row.handle, now, { by: 'person' })) {
    const cur = rowByHandle(row.handle, orgId);
    return refuse(cur ? cur.state : row.state);
  }
  return { ok: true, delegation: publicRow(rowByHandle(row.handle, orgId)) };
}

/**
 * One sweep: late, then re-raise each late row once, then abandon re-raised rows past the window.
 * isEnabled(orgId) gates per org (a throw is a FAILURE, counted apart from empty). onReraise(row)
 * is called once per re-raised row (a throw is a failure; the re-raise itself stands).
 * Returns { late, reraised, abandoned, failed }.
 */
function sweep({ now = Date.now(), isEnabled, onReraise, abandonAfterMs = DEFAULT_ABANDON_AFTER_MS } = {}) {
  const tally = { late: 0, reraised: 0, abandoned: 0, failed: 0 };
  const orgIds = enabledOrgs(isEnabled, tally);
  const scope = orgClause(orgIds);
  tally.late = markLate(now, { tally, orgIds }).length;

  const late = db().prepare(`SELECT * FROM ladon_delegations WHERE state = 'late' AND reraised_at IS NULL${scope.sql} ORDER BY deadline_at LIMIT ${SWEEP_LIMIT}`).all(...scope.params);
  for (const row of late) {
    if (!reraise(row.handle, now)) continue;
    tally.reraised += 1;
    if (typeof onReraise === 'function') {
      try { onReraise({ ...row, state: 'reraised', reraised_at: now }); } catch (err) {
        tally.failed += 1;
        console.warn(`[ladon delegations] re-raise hook failed (${row.handle}): ${err && err.message}`);
      }
    }
  }

  const window = Number(abandonAfterMs) > 0 ? Number(abandonAfterMs) : DEFAULT_ABANDON_AFTER_MS;
  const stale = db().prepare(`SELECT * FROM ladon_delegations WHERE state = 'reraised' AND reraised_at < ?${scope.sql} ORDER BY reraised_at LIMIT ${SWEEP_LIMIT}`).all(now - window, ...scope.params);
  const abandon = db().prepare(`UPDATE ladon_delegations SET state = 'abandoned', closed_at = ? WHERE handle = ? AND state = 'reraised'`);
  for (const row of stale) {
    if (abandon.run(now, row.handle).changes === 1) {
      tally.abandoned += 1;
      witness('abandoned', { ...row, state: 'abandoned', closed_at: now });
    }
  }
  return tally;
}

/** Distinct org ids with work a sweep could touch (open/late/reraised rows). */
function orgsWithWork() {
  return db().prepare(`SELECT DISTINCT org_id FROM ladon_delegations WHERE state IN ('open', 'late', 'reraised')`).all().map((r) => r.org_id);
}

/** Distinct org ids with ANY hand-off record (any state), bounded. The Ladon LUCID feed reports for these. */
const DISTINCT_ORGS_LIMIT = 500;
function distinctOrgs(limit = DISTINCT_ORGS_LIMIT) {
  const n = Math.min(Math.max(1, Number(limit) || DISTINCT_ORGS_LIMIT), DISTINCT_ORGS_LIMIT);
  return db().prepare(`SELECT DISTINCT org_id FROM ladon_delegations ORDER BY org_id LIMIT ${n}`).all().map((r) => r.org_id);
}

/** Counts only, for one org: { open, late, reraised }. No text, no person. */
function stateCounts(orgId) {
  const out = { open: 0, late: 0, reraised: 0 };
  const rows = db().prepare(`SELECT state, COUNT(*) AS n FROM ladon_delegations WHERE org_id = ? AND state IN ('open', 'late', 'reraised') GROUP BY state`).all(orgId);
  for (const r of rows) out[r.state] = Number(r.n) || 0;
  return out;
}

function publicRow(r) {
  return {
    handle: r.handle, from_agent: r.from_agent, to_agent: r.to_agent, state: r.state,
    deadline_at: r.deadline_at, opened_at: r.opened_at, closed_at: r.closed_at ?? null, reraised_at: r.reraised_at ?? null,
    result_status: r.result_status ?? null, result_ref: r.result_ref ?? null, task_hash: r.task_hash,
  };
}

function requirePerson({ orgId, principalUserId } = {}) {
  if (!nonEmpty(orgId)) throw new DelegationError('a hand-off read needs an org', 'org_required');
  if (!nonEmpty(principalUserId)) throw new DelegationError('a hand-off read needs a person', 'person_required');
}

/** The person's own hand-offs, newest first. state: one of STATES; late: true = late or re-raised. */
function list({ orgId, principalUserId, state, late = false, limit = LIST_LIMIT } = {}) {
  requirePerson({ orgId, principalUserId });
  if (state !== undefined && state !== null && !STATES.includes(state)) {
    const e = new DelegationError(`state must be one of ${STATES.join(', ')}`, 'invalid_state'); e.field = 'state'; throw e;
  }
  const n = Math.min(Math.max(Number.parseInt(limit, 10) || LIST_LIMIT, 1), LIST_LIMIT);
  let sql = 'SELECT * FROM ladon_delegations WHERE org_id = ? AND principal_user_id = ?';
  const args = [orgId, principalUserId];
  if (state) { sql += ' AND state = ?'; args.push(state); }
  if (late) sql += " AND state IN ('late', 'reraised')";
  sql += ` ORDER BY opened_at DESC, rowid DESC LIMIT ${n}`;
  return db().prepare(sql).all(...args).map(publicRow);
}

function get({ orgId, principalUserId, handle } = {}) {
  requirePerson({ orgId, principalUserId });
  const r = db().prepare('SELECT * FROM ladon_delegations WHERE handle = ? AND org_id = ? AND principal_user_id = ?').get(handle, orgId, principalUserId);
  return r ? publicRow(r) : null;
}

// ── delegate_to_agent wiring (Ladon only) ─────────────────────────────────────

/**
 * Called by delegate_to_agent when the hop starts. Returns null for any agent other than Ladon (their
 * hand-offs stay exactly as before), for a turn with no person (nobody could read the row), or when
 * the store is not ready. Otherwise a tracker: settle(typed) closes from the hop's typed result
 * (outcome_unknown leaves it open); attachLate(settledPromise) closes it when a detached specialist
 * finishes. Never throws into the hop.
 */
function beginLadonHandoff({ ctx = {}, input = {}, deadlineMs, now = Date.now() } = {}) {
  try {
    if (lc(ctx.agentId) !== 'ladon') return null;
    const { principalFromCtx } = require('../commitments/capture.js');
    const principal = principalFromCtx(ctx);
    if (!principal || !nonEmpty(ctx.orgId)) return null;
    if (!W.isReady()) return null;
    ensureDelegationTables();
    const row = open({ orgId: ctx.orgId, principalUserId: principal, fromAgent: 'ladon', toAgent: input.agent_id, task: input.task, deadlineMs }, now);
    // Wake the sweep for this deadline, so the hand-off is marked late soon after it (best effort).
    require('./delegationScheduler.js').wakeForDeadline(row.deadline_at);
    const orgId = ctx.orgId;
    const settle = (typed) => {
      try {
        const out = close(row.handle, typed, { orgId });
        if (!out.closed && out.reason !== 'result_not_final') console.warn(`[ladon delegations] hand-off ${row.handle} not closed: ${out.reason}`);
        return out;
      } catch (err) {
        console.warn(`[ladon delegations] close failed (${row.handle}): ${err && err.message}`);
        return { closed: false, reason: 'error' };
      }
    };
    const attachLate = (settled) => Promise.resolve(settled).then((s) => {
      const ok = !!(s && s.ok);
      const r = (s && s.result) || {};
      const typed = require('../delegationResult.js').buildDelegationResult(
        { ...r, success: ok, agent: input.agent_id, ...(ok ? {} : { error: (s && s.error) || r.error || 'failed' }) },
        { input, ctx, meta: { started_at: row.opened_at, outcome: { action_taken: ok ? 'completed' : 'execute_error', elapsed_ms: Date.now() - row.opened_at } } },
      );
      return settle(typed);
    }).catch((err) => { console.warn(`[ladon delegations] late close failed (${row.handle}): ${err && err.message}`); return { closed: false, reason: 'error' }; });
    return { handle: row.handle, settle, attachLate };
  } catch (err) {
    console.warn('[ladon delegations] hand-off not recorded:', err && err.message);
    return null;
  }
}

// ── agent tool: ladon_delegations (a read, no external effect) ──────────────

const LADON_DELEGATIONS_TOOLS = {
  ladon_delegations: {
    name: 'ladon_delegations',
    description: 'The jobs Ladon handed to another assistant for the person on this turn, newest first: which assistant, its state (open, closed, late, reraised, abandoned), the deadline and, once answered, the result status. Use it to say what is still out, what came back and what is late. Pass state to filter, or late:true for late and re-raised ones. The task text is never stored, so name a hand-off by assistant and time. Read-only.',
    input_schema: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: STATES, description: 'Only hand-offs in this state.' },
        late: { type: 'boolean', description: 'Only late or re-raised hand-offs.' },
      },
    },
    execute: async (input = {}, ctx = {}) => {
      try {
        const ownership = require('../connectionOwnership.js');
        if (ownership.namesPrincipal(input)) return { success: false, error: ownership.PRINCIPAL_ERROR, message: ownership.PRINCIPAL_MESSAGE };
        if (!ctx || !ctx.orgId) return { success: false, error: 'org_context_required' };
        const { principalFromCtx } = require('../commitments/capture.js');
        const principal = principalFromCtx(ctx);
        if (!principal) return { success: false, error: 'person_required', message: 'hand-offs are one person\'s: no person on this call' };
        if (!W.isReady()) return { success: false, error: 'storage_unavailable' };
        ensureDelegationTables();
        const delegations = list({ orgId: ctx.orgId, principalUserId: principal, state: typeof input.state === 'string' && input.state ? input.state : undefined, late: input.late === true });
        // journey-ladon-closure 2026-11-21 (ev_mwpvz1th_a872a3): status words are set here, never paraphrased into
        // "hasn't reported back". Constants only (delegateAnswerRules.js condition).
        const outLate = delegations.some((d) => d && (d.state === 'late' || d.state === 'reraised' || (d.state === 'open' && Number(d.deadline_at) < Date.now())));
        const reraised = delegations.some((d) => d && (d.state === 'reraised' || d.reraised_at));
        const rule = [
          outLate ? 'For a hand-off still out past its deadline, say it has not come back and is late.' : '',
          reraised ? 'For a hand-off Ladon raised again, say it was raised again (once).' : '',
          // ev_mwthj04c_fa385a turn 4: records were described but none named. Constant text; the id comes from the row.
          delegations.length ? 'Name each hand-off you list by its handle (the ldg_ id in the record).' : '',
        ].filter(Boolean).join(' ');
        return { success: true, count: delegations.length, delegations, ...(rule ? { answer_rule: `${rule} Use those words.` } : {}) };
      } catch (e) {
        if (e instanceof DelegationError) return { success: false, error: e.code, message: e.message };
        return { success: false, error: 'ladon_delegations_failed' };
      }
    },
  },
};

module.exports = {
  STATES, FINAL_STATUSES, DEFAULT_ABANDON_AFTER_MS, DelegationError,
  ensureDelegationTables, setAudit, open, close, checkTypedResult, markLate, reraise, chase, sweep, orgsWithWork,
  distinctOrgs, stateCounts, DISTINCT_ORGS_LIMIT,
  list, get, beginLadonHandoff, LADON_DELEGATIONS_TOOLS,
};
