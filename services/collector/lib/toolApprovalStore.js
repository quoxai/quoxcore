/**
 * toolApprovalStore.js — HITL approve→execute bridge (native tool approvals).
 *
 * Durable, server-side state for a gated native tool call (proxmox_vm_action,
 * docker_fleet_container_action, ...) that tripped `withApprovalGate`
 * (approvalGate.js). Today that gate returns `pending` with an `approvalId`
 * but nothing re-executes on human approval. This store + toolResume.js
 * close that loop, mirroring the PROVEN QLUSTER-LOOP-B idiom
 * (qlusterDelegationStore.js / qlusterDelegate.js):
 *
 *   1. createApprovalRequest (approvalGate.js) mints a crypto-random
 *      `resume_token` and writes a `pending` row here keyed by approval_id,
 *      alongside the STRIPPED tool input (no `_approvalId`/`_resumeToken`
 *      keys) needed to replay the exact call.
 *   2. A human resolves the inbox item minted alongside it. The auth service
 *      posts to the collector's internal resume endpoint (toolResume.js),
 *      which:
 *        a. claimForResume(approval_id) — a CONDITIONAL update that flips
 *           pending → resuming. This is the idempotency lock: a second
 *           concurrent/duplicated resume sees no rows changed and no-ops, so
 *           an approval can never be replayed to execute twice.
 *        b. re-executes the stored tool call carrying
 *           {_approvalId, _resumeToken: row.resume_token} so
 *           withApprovalGate's token-verified branch runs it directly.
 *        c. finalize(approval_id, ...) records the terminal outcome.
 *
 * SECURITY: resume_token is a crypto-random secret
 * (crypto.randomBytes(24).toString('hex')). It is stored ONLY in this table,
 * NEVER returned to any client/LLM/HTTP response, and is read ONLY by the
 * service-key-gated internal resume endpoint (toolResume.js) and the
 * withApprovalGate token-verification branch it feeds. Presence of
 * `_approvalId`/`_resumeToken` on a tool input is NOT sufficient to execute —
 * the token must match the stored row via verifyToken().
 *
 * better-sqlite3, synchronous (mirrors qlusterDelegationStore.js). Unlike
 * that module's `createDelegationStore(db)` factory, this store binds its db
 * handle at `ensure(db)` time and exposes flat module functions — callers
 * (approvalGate.js, toolResume.js) `require('./toolApprovalStore.js')` and
 * call the methods directly, matching the single-collector-process /
 * single-aeeDb topology (there is only ever one db handle to bind).
 */

const { redactApprovalInputJson } = require('./approvalInputRedact.js'); // FND_01M7MXX8DE070R4ADTY8KY7W6C

const VALID_STATUSES = new Set([
  'pending',
  'resuming',
  'approved',
  'denied',
  'error',
  'withdrawn', // the requester took its own hold back (auth POST .../withdraw): never executable, not a denial
  'expired', // QUOXTRUST T-AUTH (FND_..SRMA): a claimed approval past its TTL, refused at resume
]);

// Statuses that verifyToken() considers "still executable". `resuming` is
// included deliberately: the real caller of verifyToken is
// withApprovalGate's token-verified branch, invoked by toolResume.js's
// resume handler AFTER claimForResume() has already flipped the row to
// `resuming` (the idempotency lock runs first, before the tool is
// re-executed). `pending` covers a not-yet-claimed row (defensive); `denied`
// and `error` are excluded — never executable.
const VERIFIABLE_STATUSES = new Set(['pending', 'resuming', 'approved']);

let _db = null;

/**
 * Create the table if it does not exist, and bind the db handle used by all
 * other exports. Called next to qlusterDelegationStore's ensure() in
 * server.js, with the SAME aeeDb handle.
 */
function ensure(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_approvals (
      approval_id   TEXT PRIMARY KEY,
      org_id        TEXT,
      agent_id      TEXT,
      user_id       TEXT,
      tool_name     TEXT NOT NULL,
      input_json    TEXT,
      resume_token  TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending',
      result_json   TEXT,
      conversation_id TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tool_approvals_org ON tool_approvals(org_id);
  `);
  // QUOXHAT #657 (H1): the approval-resume hat recheck must re-resolve the
  // CONVERSATION's bound hat, not the org default — so persist which
  // conversation gated the tool. Older DBs predate the column; add it
  // idempotently (SQLite throws "duplicate column name" if it already exists).
  try { db.exec('ALTER TABLE tool_approvals ADD COLUMN conversation_id TEXT'); }
  catch (e) { if (!/duplicate column name/i.test(e.message)) throw e; }
  // QUOXON-ASK lane J: a caller-session tool's human approval, recorded while the row
  // stays pending until the caller's own turn runs it (see CALLER_SESSION_RESUME_TOOLS).
  // quox#1748: the decision facts of that approval (from the auth inbox respond, never tool input) and which
  // policy held the call, so a policy-held caller-session retry binds to the same human decision and the same hold.
  for (const col of ['caller_approved_by TEXT', 'caller_approved_at INTEGER', 'caller_approved_is_human INTEGER', 'caller_approved_step_up INTEGER', 'hold_policy_id TEXT']) {
    try { db.exec(`ALTER TABLE tool_approvals ADD COLUMN ${col}`); }
    catch (e) { if (!/duplicate column name/i.test(e.message)) throw e; }
  }
  // DS-009: who decided the approval, from where. Written once, at decision time, from the
  // auth service's inbox respond (it alone knows the authenticated decider).
  // FND_01M7MXX8DE070R4ADTY8KY7W6C: the fingerprint of the RAW input, kept when a decided row's input is
  // redacted, so the poll / caller-session path still binds an approved call to what was approved.
  try { db.exec('ALTER TABLE tool_approvals ADD COLUMN input_fingerprint TEXT'); }
  catch (e) { if (!/duplicate column name/i.test(e.message)) throw e; }
  for (const col of ['decided_by TEXT', 'decided_by_name TEXT', 'decided_actor_type TEXT', 'decided_at TEXT', 'decided_method TEXT', 'decided_channel TEXT', 'decided_is_human INTEGER', 'decided_step_up INTEGER']) {
    try { db.exec(`ALTER TABLE tool_approvals ADD COLUMN ${col}`); }
    catch (e) { if (!/duplicate column name/i.test(e.message)) throw e; }
  }
  _db = db;
}

function requireDb() {
  if (!_db) throw new Error('toolApprovalStore.ensure(db) must be called before use');
  return _db;
}

/**
 * Insert (or refresh) a pending row for a gated tool call awaiting approval.
 */
function putPending({ approval_id, org_id, agent_id, user_id, tool_name, input_json, resume_token, conversation_id, hold_policy_id }) {
  if (!approval_id) throw new Error('putPending requires approval_id');
  if (!resume_token) throw new Error('putPending requires resume_token');
  const db = requireDb();
  const t = Date.now();
  db.prepare(`
    INSERT INTO tool_approvals
      (approval_id, org_id, agent_id, user_id, tool_name, input_json, resume_token, conversation_id, hold_policy_id, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    ON CONFLICT(approval_id) DO UPDATE SET
      org_id          = excluded.org_id,
      agent_id        = excluded.agent_id,
      user_id         = excluded.user_id,
      tool_name       = excluded.tool_name,
      input_json      = excluded.input_json,
      resume_token    = excluded.resume_token,
      conversation_id = excluded.conversation_id,
      hold_policy_id  = excluded.hold_policy_id,
      status          = 'pending',
      updated_at      = excluded.updated_at
    -- MCP-14: refresh only a still-pending row. A claimed or finalized approval is never re-armed with a new token.
    WHERE tool_approvals.status = 'pending'
  `).run(
    approval_id,
    org_id || null,
    agent_id || null,
    user_id || null,
    tool_name || null,
    input_json || null,
    resume_token,
    conversation_id || null,
    hold_policy_id || null,
    t,
    t
  );
  const row = getByApprovalId(approval_id);
  require('./lucid/emit.js').approvalEvent(row, 'pending');
  return row;
}

/**
 * APPROVAL-SPAM 2/6: an identical PENDING proposal (same org, tool, stripped
 * input and conversation) created within `withinMs`, or null. Scoped to a
 * conversation on purpose: with no conversation id nothing is ever merged, so
 * unrelated callers can never end up sharing one approval.
 */
function findPendingDuplicate({ org_id, tool_name, input_json, conversation_id, withinMs = 60 * 60 * 1000 }) {
  if (!_db || !org_id || !tool_name || !conversation_id) return null;
  return _db.prepare(`
    SELECT * FROM tool_approvals
    WHERE status = 'pending' AND org_id = ? AND tool_name = ? AND conversation_id = ?
      AND input_json IS ? AND created_at >= ?
    ORDER BY created_at DESC LIMIT 1
  `).get(org_id, tool_name, conversation_id, input_json ?? null, Date.now() - withinMs) || null;
}

/**
 * Org-wide variant of findPendingDuplicate for writes whose identity is the tool + canonical input alone (the
 * NQ-KUMA writes): a person approving "pause monitor 4" twice would run it twice, so a second proposal from
 * ANY route (chat, `quox agent exec`, another session) joins the pending one. Same org, tool and stripped input only.
 */
function findPendingDuplicateOrgWide({ org_id, tool_name, input_json, withinMs = 60 * 60 * 1000 }) {
  if (!_db || !org_id || !tool_name) return null;
  return _db.prepare(`
    SELECT * FROM tool_approvals
    WHERE status = 'pending' AND org_id = ? AND tool_name = ? AND input_json IS ? AND created_at >= ?
    ORDER BY created_at DESC LIMIT 1
  `).get(org_id, tool_name, input_json ?? null, Date.now() - withinMs) || null;
}

/** QINTEL proposals_request_decision: every pending row of one tool in one org (one card per proposal + round). */
function listPendingForTool({ org_id, tool_name, limit = 500 }) {
  if (!_db || !org_id || !tool_name) return [];
  return _db.prepare(`
    SELECT approval_id, org_id, tool_name, input_json, created_at FROM tool_approvals
    WHERE status = 'pending' AND org_id = ? AND tool_name = ?
    ORDER BY created_at DESC LIMIT ?
  `).all(org_id, tool_name, limit);
}

/** APPROVAL-SPAM 3/6: stale pending rows for the given tools, oldest first. */
function listExpirable({ tools, olderThan, limit = 200 }) {
  if (!_db || !tools || tools.length === 0) return [];
  const ph = tools.map(() => '?').join(',');
  return _db.prepare(`
    SELECT approval_id, org_id, tool_name, created_at FROM tool_approvals
    WHERE status = 'pending' AND tool_name IN (${ph}) AND created_at < ?
    ORDER BY created_at ASC LIMIT ?
  `).all(...tools, olderThan, limit);
}

/** Every stale pending row regardless of tool, oldest first (one approval lifetime for all). */
function listStalePending({ olderThan, limit = 200 }) {
  if (!_db) return [];
  return _db.prepare(`
    SELECT approval_id, org_id, tool_name, created_at FROM tool_approvals
    WHERE status = 'pending' AND created_at < ?
    ORDER BY created_at ASC LIMIT ?
  `).all(olderThan, limit);
}

/**
 * journey-server-trouble (SITE-CLI 2026-10-17): how many approval rows this org+user raised since a time, any status.
 * null when the store is not open (unknown is never read as "none were filed").
 */
function countCreatedSince({ org_id, user_id, since }) {
  if (!_db || !org_id || !user_id || !Number.isFinite(Number(since))) return null;
  try {
    const row = _db.prepare('SELECT COUNT(*) AS n FROM tool_approvals WHERE org_id = ? AND user_id = ? AND created_at >= ?').get(org_id, user_id, Number(since));
    return row ? Number(row.n) : null;
  } catch { return null; }
}

/**
 * 2026-11-09 (boot-jobs-guard): the sweeper's candidates from ONE walk of tool_approvals on a
 * rowid cursor, in bounded chunks with a paced yield between them. listStalePending and
 * listCloseRetries filter on status, which has no index (only idx_tool_approvals_org), so each
 * was one unbounded synchronous full scan; the likely 41 s loop block after the 2026-11-09 boot.
 * No index is added: the live row count could not be checked before choosing to build one.
 *
 * Returns { stale (pending, created_at < olderThan, oldest first, <= limit), closeRetries
 * (<= limit), floorRowid, walked, complete }. floorRowid is where the next walk may start
 * (exclusive): just below the lowest row still in a live status (pending / resuming /
 * expire_close_failed), or the last row walked when none was live. Rows below it are terminal
 * (nothing moves a row back to pending: putPending only refreshes a still-pending row).
 */
const SWEEP_LIVE_STATUSES = new Set(['pending', 'resuming', 'expire_close_failed']);
// QORTEX-VNEXT P7: a long-lived tool (approvalTtl.approvalMaxAgeFor, e.g. the gardener's 7 d) is not a stale
// candidate until its own age, so open gardener cards never fill the batch and starve other tools' expiry.
function longLivedExtraMs(toolName) {
  const { APPROVAL_MAX_AGE_MS, approvalMaxAgeFor } = require('./approvalTtl.js');
  return Math.max(0, approvalMaxAgeFor(toolName) - APPROVAL_MAX_AGE_MS);
}

async function scanSweepCandidates({ olderThan, fromRowid = 0, chunk = 500, limit = 200, yieldFn = null } = {}) {
  const empty = { stale: [], closeRetries: [], floorRowid: Number(fromRowid) || 0, walked: 0, complete: true };
  if (!_db) return empty;
  const size = Math.max(1, Number(chunk) | 0);
  const stmt = _db.prepare(`
    SELECT rowid AS rid, approval_id, org_id, tool_name, status, created_at FROM tool_approvals
    WHERE rowid > ? ORDER BY rowid LIMIT ?
  `);
  const pause = typeof yieldFn === 'function' ? yieldFn : require('./bootYield.js').createPacedYield();
  const stale = []; const closeRetries = [];
  let cur = Number(fromRowid) || 0; let minLive = null; let walked = 0; let complete = false;
  for (;;) {
    const rows = stmt.all(cur, size);
    for (const r of rows) {
      walked += 1; cur = r.rid;
      if (SWEEP_LIVE_STATUSES.has(r.status) && minLive == null) minLive = r.rid;
      if (r.status === 'pending' && r.created_at < olderThan - longLivedExtraMs(r.tool_name) && stale.length < limit) {
        stale.push({ approval_id: r.approval_id, org_id: r.org_id, tool_name: r.tool_name, created_at: r.created_at });
      } else if (r.status === 'expire_close_failed' && closeRetries.length < limit) {
        closeRetries.push({ approval_id: r.approval_id, org_id: r.org_id, tool_name: r.tool_name });
      }
    }
    if (rows.length < size) { complete = true; break; }
    if (stale.length >= limit || closeRetries.length >= limit) break;
    await pause();
  }
  stale.sort((x, y) => x.created_at - y.created_at);
  return { stale, closeRetries, floorRowid: minLive != null ? minLive - 1 : cur, walked, complete };
}

/** Rows whose expiry landed but whose card close failed; retried each tick. */
function listCloseRetries({ limit = 200 } = {}) {
  if (!_db) return [];
  return _db.prepare(`
    SELECT approval_id, org_id, tool_name FROM tool_approvals
    WHERE status = 'expire_close_failed' ORDER BY updated_at ASC LIMIT ?
  `).all(limit);
}

/** Mark the card-close outcome for an expired row (never back to pending). */
function setExpiryCloseState(approval_id, closed) {
  requireDb().prepare(`
    UPDATE tool_approvals SET status = ?, updated_at = ?
    WHERE approval_id = ? AND status IN ('expired', 'expire_close_failed')
  `).run(closed ? 'expired' : 'expire_close_failed', Date.now(), approval_id);
}

/** Compare-and-swap pending -> expired. Returns true only if THIS call expired it. */
function expirePending(approval_id) {
  const info = requireDb().prepare(`
    UPDATE tool_approvals SET status = 'expired', updated_at = ?
    WHERE approval_id = ? AND status = 'pending'
  `).run(Date.now(), approval_id);
  if (info.changes === 1) require('./lucid/emit.js').approvalEvent(getByApprovalId(approval_id), 'expired');
  return info.changes === 1;
}

/**
 * QUOXON-ASK lane J: tools whose approved execution must run in the requesting user's
 * own session (their bearer). The async resume records the human approval here and
 * leaves the row pending; withApprovalGate's poll branch honours it on the caller's
 * next turn, then claims the row single-use as for any approval.
 * CONTENT-OPS (VULCAN 2026-12-08): brand_record and brand_create write through the auth brand routes with the caller's
 * bearer (ORG_MANAGE_SETTINGS), so they run the same way.
 */
const CALLER_SESSION_RESUME_TOOLS = new Set(['quox_cli_write', 'brand_record', 'brand_create']);

/**
 * Record a human approval on a still-pending caller-session row. -> true when recorded.
 * quox#1748: `decision` is the auth inbox respond's descriptor (is_human, step_up_verified), recorded so a
 * policy-held retry can require a proven human decision. Absent facts are stored as NULL (never human).
 */
function markCallerApproved(approval_id, approver, decision = null) {
  const db = requireDb();
  const d = decision && typeof decision === 'object' ? decision : {};
  const isHuman = d.is_human === true ? 1 : d.is_human === false ? 0 : null;
  const stepUp = d.step_up_verified === true ? 1 : d.step_up_verified === false ? 0 : null;
  const info = db.prepare(`
    UPDATE tool_approvals
    SET caller_approved_by = ?, caller_approved_at = ?, caller_approved_is_human = ?, caller_approved_step_up = ?, updated_at = ?
    WHERE approval_id = ? AND status = 'pending'
  `).run(approver ? String(approver) : 'approver', Date.now(), isHuman, stepUp, Date.now(), approval_id);
  return info.changes === 1;
}

/** DS-009: record who decided a tool approval (first decision wins). -> true when recorded. */
function recordDecision(approval_id, d = {}, { orgId } = {}) {
  // Never pre-seedable: only a row that already left 'pending' (the resume claim moved it), and only in the caller's org.
  if (!approval_id || !d || !d.by || !orgId) return false;
  const info = requireDb().prepare(`
    UPDATE tool_approvals
    SET decided_by = ?, decided_by_name = ?, decided_actor_type = ?, decided_at = ?, decided_method = ?, decided_channel = ?, decided_is_human = ?, decided_step_up = ?
    WHERE approval_id = ? AND decided_at IS NULL AND status <> 'pending' AND org_id = ?
  `).run(String(d.by), d.name ? String(d.name) : null, d.actor_type ? String(d.actor_type) : 'user',
    d.decided_at ? String(d.decided_at) : new Date().toISOString(),
    d.method ? String(d.method) : null, d.channel ? String(d.channel) : null,
    d.is_human === true ? 1 : 0, d.step_up_verified === true ? 1 : 0, approval_id, String(orgId));
  return info.changes === 1;
}

function getByApprovalId(approval_id) {
  if (!_db) return null;
  return _db.prepare('SELECT * FROM tool_approvals WHERE approval_id = ?').get(approval_id) || null;
}

/**
 * Verify a caller-supplied resume_token against the stored row for
 * approval_id. Returns the row ONLY when the token matches EXACTLY (never on
 * presence alone) AND the row's status is still executable (see
 * VERIFIABLE_STATUSES). Returns null on any mismatch, unknown id, or
 * terminal-denied/error row.
 */
function verifyToken(approval_id, resume_token) {
  if (!approval_id || !resume_token || !_db) return null;
  const row = getByApprovalId(approval_id);
  if (!row) return null;
  // Constant-time compare (MCP-14): the token is the only secret on this path.
  const a = Buffer.from(String(row.resume_token || ''));
  const b = Buffer.from(String(resume_token));
  if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) return null;
  if (!VERIFIABLE_STATUSES.has(row.status)) return null;
  return row;
}

/**
 * The idempotency lock. Conditionally flip pending → resuming. Returns the
 * (now-resuming) row on the FIRST claim, or null on any later claim (row
 * already resuming/terminal, or unknown approval_id). The resume executor
 * MUST call this first and no-op when it returns null.
 */
function claimForResume(approval_id) {
  const db = requireDb();
  const info = db.prepare(`
    UPDATE tool_approvals
    SET status = 'resuming', updated_at = ?
    WHERE approval_id = ? AND status = 'pending'
  `).run(Date.now(), approval_id);
  if (info.changes === 0) return null;
  const row = getByApprovalId(approval_id);
  require('./lucid/emit.js').approvalEvent(row, 'resuming');
  return row;
}

/**
 * Fleet standing grants (2026-10-13): a call a standing grant covers runs
 * without a human click, but it still lands here so approvals history shows
 * every use. Inserted straight into `resuming` (NEVER `pending`: a pending row
 * raises an owner ask in LUCID), then finalize() records the outcome. The
 * resume token is random and never returned, so the row cannot be resumed.
 */
function recordStandingGrantUse({ approval_id, org_id, agent_id, user_id, tool_name, input_json, conversation_id }) {
  if (!approval_id) throw new Error('recordStandingGrantUse requires approval_id');
  const db = requireDb();
  const t = Date.now();
  db.prepare(`
    INSERT INTO tool_approvals
      (approval_id, org_id, agent_id, user_id, tool_name, input_json, resume_token, conversation_id, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'resuming', ?, ?)
  `).run(
    // FND_01M7MXX8DE070R4ADTY8KY7W6C: a standing-grant use is history only (the call runs from the caller's
    // own input), so its row stores the redacted shape from the start.
    approval_id, org_id || null, agent_id || null, user_id || null, tool_name, redactApprovalInputJson(tool_name, input_json || null),
    require('crypto').randomBytes(32).toString('hex'), conversation_id || null, t, t
  );
  return getByApprovalId(approval_id);
}

/**
 * Record a terminal outcome for a gated tool call.
 *
 * MCP-14: only a row that has not reached an outcome yet (pending or resuming) moves. A row already
 * approved/denied/error/withdrawn/expired is never overwritten, so a late or duplicate finalize cannot
 * rewrite history. Returns the number of rows changed (1 = this call recorded the outcome, 0 = it did not).
 * The one exception is the sweeper's own placeholder (error with reason 'stuck_resuming'): a run that
 * outlived the stuck bound still records its real outcome over it.
 */
const FINALIZABLE_STATUSES = ['pending', 'resuming'];
const TERMINAL_STATUSES = new Set(['approved', 'denied', 'error', 'withdrawn', 'expired']);

function redactStoredInput(approval_id) {
  const db = requireDb();
  const cur = db.prepare('SELECT tool_name, input_json FROM tool_approvals WHERE approval_id = ?').get(approval_id);
  if (!cur || cur.input_json === null || cur.input_json === undefined) return;
  const redacted = redactApprovalInputJson(cur.tool_name, cur.input_json);
  if (redacted !== cur.input_json) {
    let fingerprint = null;
    try { fingerprint = require('./approvalGate.js').computeInputFingerprint(JSON.parse(cur.input_json)); } catch { fingerprint = null; }
    db.prepare('UPDATE tool_approvals SET input_json = ?, input_fingerprint = COALESCE(input_fingerprint, ?) WHERE approval_id = ?').run(redacted, fingerprint, approval_id);
  }
}
const STUCK_RESUMING_REASON = 'stuck_resuming';
function finalize(approval_id, status, result_json = null, { from = FINALIZABLE_STATUSES, updatedBefore = null, replacePlaceholder = true } = {}) {
  if (!VALID_STATUSES.has(status)) {
    throw new Error(`finalize: invalid status '${status}'`);
  }
  const allowed = from.filter((s) => FINALIZABLE_STATUSES.includes(s));
  if (allowed.length === 0) return 0;
  const db = requireDb();
  const ph = allowed.map(() => '?').join(',');
  const ageClause = Number.isFinite(updatedBefore) ? ' AND updated_at < ?' : '';
  // A run that outlived STUCK_RESUMING_MS was parked by the sweeper as error/stuck_resuming. That
  // placeholder (and only it) yields to the real outcome when it arrives; the sweeper itself
  // (replacePlaceholder false) never takes this path. Checked atomically in the same UPDATE.
  const placeholderClause = replacePlaceholder && allowed.includes('resuming')
    ? ` OR (status = 'error' AND CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.reason') END = '${STUCK_RESUMING_REASON}')`
    : '';
  const info = db.prepare(`
    UPDATE tool_approvals
    SET status = ?, result_json = ?, updated_at = ?
    WHERE approval_id = ? AND (status IN (${ph})${placeholderClause})${ageClause}
  `).run(status, result_json, Date.now(), approval_id, ...allowed, ...(ageClause ? [updatedBefore] : []));
  if (info.changes) {
    // VULCAN FND_01M7MXX8DE070R4ADTY8KY7W6C: the raw input is kept only while the hold can still run
    // (pending / resuming). Once decided, secret-bearing strings are replaced by { len, sha256 }.
    if (TERMINAL_STATUSES.has(status)) redactStoredInput(approval_id);
    const row = getByApprovalId(approval_id);
    require('./lucid/emit.js').approvalEvent(row, status);
    for (const fn of finalizeListeners) {
      try {
        const r = fn(row, status, result_json);
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } catch (_) { /* a listener must never break finalize */ }
    }
  }
  return info.changes;
}

/**
 * MCP-14: rows claimed for resume (or recorded as a standing-grant use) whose outcome never landed,
 * because the process died between claim and finalize. Oldest first, bounded.
 */
function listStuckResuming({ olderThan, limit = 200 }) {
  if (!_db) return [];
  return _db.prepare(`
    SELECT approval_id, org_id, tool_name, updated_at FROM tool_approvals
    WHERE status = 'resuming' AND updated_at < ?
    ORDER BY updated_at ASC LIMIT ?
  `).all(olderThan, limit);
}

/**
 * Compare-and-swap a stuck resuming row to 'error' with reason 'stuck_resuming'. The action may or
 * may not have run, so the result says outcome unknown, never a plain failure. True only if THIS call moved it.
 */
function failStuckResuming(approval_id, { olderThan, stuckMs = null } = {}) {
  const result = JSON.stringify({
    success: false,
    reason: STUCK_RESUMING_REASON,
    outcome_unknown: true,
    error: 'No outcome was recorded for this approved action (the collector stopped while it was running). It may or may not have run; check before retrying.',
    stuckMs,
  });
  return finalize(approval_id, 'error', result, { from: ['resuming'], updatedBefore: olderThan, replacePlaceholder: false }) === 1;
}

const finalizeListeners = [];
/** Register a listener called as fn(row, status, result_json) after a terminal outcome is stored. */
function onFinalized(fn) {
  if (typeof fn === 'function' && !finalizeListeners.includes(fn)) finalizeListeners.push(fn);
}

/**
 * LI-OVERHAUL P11 — org-scoped read of recent gated-tool history, the data
 * behind the LinkedIn Activity tab (and any future per-plugin activity
 * surface). Read-only; never returns resume_token.
 */
function listRecentByOrg(org_id, { toolPrefix = '', limit = 50 } = {}) {
  const db = requireDb();
  const cappedLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  return db.prepare(`
    SELECT approval_id, agent_id, user_id, tool_name, input_json, status,
           result_json, created_at, updated_at
    FROM tool_approvals
    WHERE org_id = ? AND tool_name LIKE ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(org_id, `${toolPrefix}%`, cappedLimit);
}

module.exports = {
  recordDecision,
  CALLER_SESSION_RESUME_TOOLS,
  countCreatedSince,
  markCallerApproved,
  listCloseRetries,
  setExpiryCloseState,
  listExpirable,
  listStalePending,
  scanSweepCandidates,
  expirePending,
  findPendingDuplicate,
  findPendingDuplicateOrgWide,
  listPendingForTool,
  ensure,
  putPending,
  recordStandingGrantUse,
  getByApprovalId,
  verifyToken,
  claimForResume,
  finalize,
  listStuckResuming,
  failStuckResuming,
  onFinalized,
  listRecentByOrg,
  VALID_STATUSES,
};
