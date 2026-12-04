/**
 * Widget knowledge purge sweeper (FND_01M85A96NQ5XCD6317PMJ56PDM, VULCAN).
 *
 * A widget delete whose Qdrant purge failed used to leave the collection
 * behind forever: the widget row was gone and nothing read the
 * widget.knowledge.purge_failed audit row. The delete route now enqueues the
 * widget here (migration 143) and this sweeper retries it.
 *
 * The scheduler triad (house rule):
 *   (a) failure accounting: every tick logs due, purged, failed and retired,
 *       and an empty tick is logged as empty, never as a failure;
 *   (b) backoff: per row, 1 minute doubling, capped at 6 hours; a tick with
 *       nothing due touches nothing;
 *   (c) retirement: after PURGE_MAX_ATTEMPTS failures the row is retired, an
 *       audit row widget.knowledge.purge_retired is written and the org's
 *       owners and admins get an inbox alert.
 *
 * The tick is exported and takes its clock, purge function and logger as
 * arguments so tests drive it without timers.
 */

import { prepare } from '../db/index.js';
import { ulid, createAuditEvent } from '../utils/helpers.js';
import { emitItemCreated, emitStatsUpdate } from '../utils/inboxEvents.js';

export const PURGE_MAX_ATTEMPTS = 8;
export const PURGE_BATCH_SIZE = 20;
export const PURGE_BASE_DELAY_MS = 60_000;
export const PURGE_MAX_DELAY_MS = 6 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

// quox#1963: the purge reason shown to the caller and stored in the queue.
// Plain words, at most 200 chars, with every address shape masked so an
// internal address never leaves the service. Moved here from routes/widgets.js
// (which re-exports it) so the queue and the sweeper share one masker.
export function publicPurgeReason(reason) {
  // VULCAN 11-23: mask every address shape, not only URLs with a scheme.
  const cleaned = String(reason || '')
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[internal address]')
    .replace(/\[?[0-9a-f]*:[0-9a-f:]*:[0-9a-f]*\]?(?::\d{1,5})?/gi, (m) => (m.split(':').length > 2 ? '[internal address]' : m))
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, '[internal address]')
    .replace(/\b[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9-]+)*:\d{2,5}\b/g, '[internal address]')
    .replace(/\s+/g, ' ')
    .trim();
  const text = cleaned || 'the knowledge store did not confirm the purge';
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

/** Delay before the next try after `attempts` failures (0 = first try). */
export function purgeBackoffMs(attempts) {
  const n = Math.max(0, Number(attempts) || 0);
  if (n >= 30) return PURGE_MAX_DELAY_MS;
  return Math.min(PURGE_BASE_DELAY_MS * 2 ** n, PURGE_MAX_DELAY_MS);
}

const iso = (ms) => new Date(ms).toISOString();

/**
 * Queue a widget's knowledge purge for retry. One row per widget: a second
 * call for the same widget leaves the existing row as it is.
 */
export function enqueueWidgetKnowledgePurge({ orgId, widgetId, collection = null, reason, now = Date.now() }) {
  const ts = iso(now);
  const result = prepare(`
    INSERT INTO widget_knowledge_purge_queue
      (id, org_id, widget_id, collection, attempts, last_error, next_attempt_at, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, ?, ?, 'queued', ?, ?)
    ON CONFLICT(widget_id) DO NOTHING
  `).run(ulid(), orgId, widgetId, collection, publicPurgeReason(reason), iso(now + purgeBackoffMs(0)), ts, ts);
  return { queued: result.changes === 1 };
}

/** Rows an org admin should see: anything not yet cleared. */
export function listWidgetKnowledgePurges(orgId) {
  return prepare(`
    SELECT id, widget_id, collection, attempts, last_error, next_attempt_at, status, created_at, updated_at, retired_at
    FROM widget_knowledge_purge_queue
    WHERE org_id = ? AND status IN ('queued', 'retired')
    ORDER BY created_at DESC
    LIMIT 500
  `).all(orgId);
}

function alertOrgAdmins(row, reason) {
  const admins = prepare(`
    SELECT user_id FROM org_memberships
    WHERE org_id = ? AND role IN ('owner', 'admin') AND status = 'active'
  `).all(row.org_id);
  const title = `Deleted widget knowledge could not be cleared: ${row.widget_id}`;
  const body = `The stored knowledge of deleted widget **${row.widget_id}** could not be cleared after ${PURGE_MAX_ATTEMPTS} tries, so it was retired from automatic retry.\n\nLast reason: ${reason}\n\nSee it with \`quox quoxchat purges\`. The knowledge store still holds this widget's content and needs manual cleanup.`;
  let sent = 0;
  for (const { user_id } of admins) {
    let inbox = prepare(`SELECT id FROM inboxes WHERE org_id = ? AND owner_id = ? AND inbox_type = 'personal'`).get(row.org_id, user_id);
    if (!inbox) {
      inbox = { id: ulid() };
      prepare(`INSERT INTO inboxes (id, org_id, inbox_type, name, owner_id) VALUES (?, ?, 'personal', 'Personal Inbox', ?)`).run(inbox.id, row.org_id, user_id);
    }
    const itemId = ulid();
    // created_by stays NULL (system actor): it references users(id).
    prepare(`
      INSERT INTO inbox_items (id, org_id, inbox_id, kind, priority, title, body_md, payload_json, status, created_at, updated_at)
      VALUES (?, ?, ?, 'incident', 'high', ?, ?, ?, 'open', datetime('now'), datetime('now'))
    `).run(itemId, row.org_id, inbox.id, title, body, JSON.stringify({
      source_type: 'widget_knowledge_purge_sweeper', source_id: row.id, widget_id: row.widget_id, collection: row.collection,
    }));
    emitItemCreated(row.org_id, { id: itemId, kind: 'incident', priority: 'high', title, status: 'open' });
    sent++;
  }
  if (sent) emitStatsUpdate(row.org_id);
  return sent;
}

let isRunning = false;

/**
 * One sweep. Returns { due, purged, failed, retired, empty, skipped }.
 * Never swallows a failure into an empty result.
 */
export async function runWidgetKnowledgePurgeTick({
  now = () => Date.now(),
  purgeFn,
  batchSize = PURGE_BATCH_SIZE,
  maxAttempts = PURGE_MAX_ATTEMPTS,
  logger = console,
} = {}) {
  if (typeof purgeFn !== 'function') throw new Error('runWidgetKnowledgePurgeTick needs a purgeFn');
  if (isRunning) {
    logger.log('[WidgetKnowledgePurge] tick skipped: previous tick still running');
    return { due: 0, purged: 0, failed: 0, retired: 0, empty: false, skipped: true };
  }
  isRunning = true;
  const stats = { due: 0, purged: 0, failed: 0, retired: 0, empty: false, skipped: false };
  try {
    const rows = prepare(`
      SELECT * FROM widget_knowledge_purge_queue
      WHERE status = 'queued' AND next_attempt_at <= ?
      ORDER BY next_attempt_at ASC
      LIMIT ?
    `).all(iso(now()), batchSize);
    stats.due = rows.length;
    if (rows.length === 0) {
      stats.empty = true;
      logger.log('[WidgetKnowledgePurge] tick empty: nothing due');
      return stats;
    }

    for (const row of rows) {
      let result;
      try {
        result = await purgeFn(row.widget_id);
      } catch (err) {
        result = { ok: false, reason: `purge threw: ${err?.message || err}` };
      }
      const t = now();
      if (result && result.ok) {
        prepare(`UPDATE widget_knowledge_purge_queue SET status = 'done', attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ?`)
          .run(iso(t), row.id);
        createAuditEvent({
          orgId: row.org_id, actorType: 'system', actorId: 'widget_knowledge_purge_sweeper', action: 'widget.knowledge.purged',
          targetType: 'widget', targetId: row.widget_id,
          metadata: { collection: result.collection || row.collection, deleted: result.deleted, via: 'retry', attempts: row.attempts + 1 },
        });
        stats.purged++;
        continue;
      }

      stats.failed++;
      const attempts = row.attempts + 1;
      const reason = publicPurgeReason(result?.reason);
      logger.error(`[WidgetKnowledgePurge] retry ${attempts}/${maxAttempts} FAILED for widget=${row.widget_id} collection=${row.collection || 'unknown'}: ${result?.reason || 'no reason given'}`);
      if (attempts >= maxAttempts) {
        prepare(`UPDATE widget_knowledge_purge_queue SET status = 'retired', attempts = ?, last_error = ?, updated_at = ?, retired_at = ? WHERE id = ?`)
          .run(attempts, reason, iso(t), iso(t), row.id);
        createAuditEvent({
          orgId: row.org_id, actorType: 'system', actorId: 'widget_knowledge_purge_sweeper', action: 'widget.knowledge.purge_retired',
          targetType: 'widget', targetId: row.widget_id, status: 'failure',
          metadata: { collection: row.collection, attempts, reason },
        });
        let alerted = 0;
        try {
          alerted = alertOrgAdmins(row, reason);
        } catch (err) {
          logger.error(`[WidgetKnowledgePurge] admin alert FAILED for widget=${row.widget_id}: ${err.message}`);
        }
        logger.error(`[WidgetKnowledgePurge] RETIRED widget=${row.widget_id} org=${row.org_id} after ${attempts} tries; ${alerted} admin(s) alerted; manual cleanup required`);
        stats.retired++;
      } else {
        prepare(`UPDATE widget_knowledge_purge_queue SET attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?`)
          .run(attempts, reason, iso(t + purgeBackoffMs(attempts)), iso(t), row.id);
      }
    }
    logger.log(`[WidgetKnowledgePurge] tick: due=${stats.due} purged=${stats.purged} failed=${stats.failed} retired=${stats.retired}`);
    return stats;
  } finally {
    isRunning = false;
  }
}

let sweepTimer = null;

/** Start the periodic sweep. The timer is unref'd so it never holds the process open. */
export function startWidgetKnowledgePurgeSweeper({ purgeFn, intervalMs = SWEEP_INTERVAL_MS, logger = console } = {}) {
  if (sweepTimer) return;
  logger.log(`[WidgetKnowledgePurge] Starting (interval ${intervalMs}ms, batch ${PURGE_BATCH_SIZE}, retire after ${PURGE_MAX_ATTEMPTS} tries)`);
  sweepTimer = setInterval(() => {
    runWidgetKnowledgePurgeTick({ purgeFn, logger }).catch((err) => {
      logger.error(`[WidgetKnowledgePurge] tick FAILED: ${err.message}`);
    });
  }, intervalMs);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
}

export function stopWidgetKnowledgePurgeSweeper() {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}
