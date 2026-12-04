'use strict';
/**
 * QUOXON update_workflow gate (2026-11-05): the server-side record of which workflows a chat conversation created.
 *
 * update_workflow replaces a workflow's whole nodes/edges graph, which can be as destructive as a delete, so the
 * reference monitor's destructive default gate holds it (referenceMonitor.js). The ONE narrow exemption is chat
 * repairing a draft it just made: the draft must have been created by THIS conversation (same org, same user), never
 * armed by chat (activate_workflow / execute_workflow) and never run (QuoxFlow has no execution for it). That last
 * point is asked of QuoxFlow live because a schedule or a dashboard run fires outside chat.
 *
 * Why a record of our own: QuoxFlow inserts EVERY workflow with active = true and auto-registers its triggers on
 * create, so its `active` flag cannot tell a fresh draft from a live one, and its metadata is caller-writable. This
 * table is written only by the collector, at create time, keyed on the conversation from ctx (never tool input).
 * Arming is permanent: deactivate_workflow never clears it, so deactivate + update + activate stays held.
 *
 * Fail closed everywhere: no database, no conversation key, no row, a different conversation or user, an armed row,
 * or QuoxFlow unable to answer whether it ran all mean "not an unheld draft", and the gate raises the card.
 */

let _db = null;

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_workflow_drafts (
      org_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      user_id TEXT,
      created_at INTEGER NOT NULL,
      armed_at INTEGER,
      PRIMARY KEY (org_id, workflow_id)
    )
  `);
}

function setDatabase(db) {
  _db = db || null;
  if (_db) {
    try { ensureSchema(_db); } catch (err) { console.warn(`[ChatWorkflowDrafts] schema init failed (update_workflow stays held): ${err.message}`); _db = null; }
  }
}

// The conversation binding is the same key the direct-request and pending-approval registries use.
function conversationKey(ctx) {
  const k = ctx && (ctx.conversationId || ctx.session_id);
  return (typeof k === 'string' && k) ? k : null;
}

/** create_workflow succeeded: this conversation now owns a fresh draft. Replaces any stale row for the same id. */
function recordCreated(orgId, workflowId, ctx) {
  const conv = conversationKey(ctx);
  if (!_db || !orgId || !workflowId || !conv) return false;
  try {
    _db.prepare(`INSERT OR REPLACE INTO chat_workflow_drafts (org_id, workflow_id, conversation_id, user_id, created_at, armed_at)
      VALUES (?, ?, ?, ?, ?, NULL)`).run(String(orgId), String(workflowId), conv, ctx && ctx.userId ? String(ctx.userId) : null, Date.now());
    return true;
  } catch (err) {
    console.warn(`[ChatWorkflowDrafts] record failed for ${workflowId} (its updates stay held): ${err.message}`);
    return false;
  }
}

/** activate_workflow / execute_workflow was called on it: it is no longer a draft, permanently. */
function markArmed(orgId, workflowId) {
  if (!_db || !orgId || !workflowId) return;
  try {
    _db.prepare('UPDATE chat_workflow_drafts SET armed_at = COALESCE(armed_at, ?) WHERE org_id = ? AND workflow_id = ?')
      .run(Date.now(), String(orgId), String(workflowId));
  } catch (err) {
    // A lost arming mark must not leave an armed workflow exempt: drop the row so its updates are held.
    try { _db.prepare('DELETE FROM chat_workflow_drafts WHERE org_id = ? AND workflow_id = ?').run(String(orgId), String(workflowId)); } catch { /* row unusable either way */ }
    console.warn(`[ChatWorkflowDrafts] arm mark failed for ${workflowId}: ${err.message}`);
  }
}

/**
 * Is this update_workflow call chat repairing its own fresh draft? Only then does the gate let it run unheld.
 * `hasRun(orgId, workflowId)` asks QuoxFlow and must resolve true/false; anything else (throw, non-boolean) is "ran".
 */
async function isUnheldOwnDraft(toolName, input, ctx, { hasRun } = {}) {
  if (toolName !== 'update_workflow') return false;
  const orgId = ctx && ctx.orgId;
  const conv = conversationKey(ctx);
  const workflowId = input && typeof input.workflow_id === 'string' ? input.workflow_id : null;
  if (!_db || !orgId || !conv || !workflowId || typeof hasRun !== 'function') return false;
  let row;
  try {
    row = _db.prepare('SELECT conversation_id, user_id, armed_at FROM chat_workflow_drafts WHERE org_id = ? AND workflow_id = ?')
      .get(String(orgId), workflowId);
  } catch { return false; }
  if (!row || row.conversation_id !== conv || row.armed_at != null) return false;
  if (row.user_id && String(row.user_id) !== String((ctx && ctx.userId) || '')) return false;
  try {
    return (await hasRun(String(orgId), workflowId)) === false;
  } catch { return false; }
}

module.exports = { setDatabase, ensureSchema, conversationKey, recordCreated, markArmed, isUnheldOwnDraft };
