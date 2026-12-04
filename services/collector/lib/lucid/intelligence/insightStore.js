'use strict';

/**
 * LUCID-INTELLIGENCE LI-2 insight store + shadow worker. Shares lucid-world.db with the World
 * Model. SHADOW: nothing here notifies anyone, touches the Herald, or changes what LUCID says.
 *
 * The worker obeys the scheduler triad (house rule, 2026-08-30 CPU incident):
 *   - failure accounting: a failed org run is counted as a FAILURE, distinct from "no change"
 *     and "nothing found", and the last error is kept;
 *   - backoff: consecutive failures push the org's next run out (capped);
 *   - retirement: a checkpoint (journal seq + World Model version) means an org with nothing
 *     new is skipped without any work, so duplicate heartbeats cost nothing.
 * Retraction: an insight that is no longer produced (problem resolved, goal archived or
 * unlinked) is marked `retracted`, kept for history, and hidden from the default read.
 */

const W = require('./worldStore.js');
const { deriveInsights } = require('./insightEngine.js');

const BACKOFF_BASE_MS = 60 * 1000;
const BACKOFF_MAX_MS = 30 * 60 * 1000;

function db() { return W.handle(); }

function ensureInsightTables(d = db()) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS world_insights (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      user_id TEXT,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      body TEXT NOT NULL,
      first_seen INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      retracted_at INTEGER,
      PRIMARY KEY (org_id, id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS world_insights_fp ON world_insights (org_id, fingerprint);
    CREATE INDEX IF NOT EXISTS world_insights_status ON world_insights (org_id, status);
    CREATE TABLE IF NOT EXISTS world_insight_runs (
      org_id TEXT PRIMARY KEY,
      journal_seq INTEGER NOT NULL DEFAULT 0,
      world_version TEXT NOT NULL DEFAULT '',
      runs INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      last_run_at INTEGER,
      next_run_at INTEGER NOT NULL DEFAULT 0,
      last_found INTEGER NOT NULL DEFAULT 0,
      last_rejected INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function runRow(orgId) {
  return db().prepare('SELECT * FROM world_insight_runs WHERE org_id = ?').get(orgId)
    || { org_id: orgId, journal_seq: 0, world_version: '', runs: 0, skipped: 0, failures: 0, consecutive_failures: 0, last_error: null, last_run_at: null, next_run_at: 0, last_found: 0, last_rejected: 0 };
}

function saveRun(r) {
  db().prepare(`INSERT INTO world_insight_runs (org_id, journal_seq, world_version, runs, skipped, failures, consecutive_failures, last_error, last_run_at, next_run_at, last_found, last_rejected)
    VALUES (@org_id, @journal_seq, @world_version, @runs, @skipped, @failures, @consecutive_failures, @last_error, @last_run_at, @next_run_at, @last_found, @last_rejected)
    ON CONFLICT(org_id) DO UPDATE SET journal_seq=excluded.journal_seq, world_version=excluded.world_version, runs=excluded.runs, skipped=excluded.skipped,
      failures=excluded.failures, consecutive_failures=excluded.consecutive_failures, last_error=excluded.last_error, last_run_at=excluded.last_run_at,
      next_run_at=excluded.next_run_at, last_found=excluded.last_found, last_rejected=excluded.last_rejected`).run(r);
}

/** Upsert produced insights, retract the ones no longer produced. Returns counts. */
function reconcile(orgId, insights, now) {
  const d = db();
  const produced = new Set(insights.map((i) => i.fingerprint));
  let added = 0; let refreshed = 0; let retracted = 0;
  d.transaction(() => {
    for (const i of insights) {
      const prev = d.prepare('SELECT id, status, first_seen FROM world_insights WHERE org_id = ? AND fingerprint = ?').get(orgId, i.fingerprint);
      if (!prev) {
        d.prepare(`INSERT INTO world_insights (org_id, id, fingerprint, scope_type, user_id, type, status, body, first_seen, updated_at, retracted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(orgId, i.id, i.fingerprint, i.scope.type, i.scope.user_id || null, i.type, i.status, JSON.stringify(i), now, now);
        added++;
      } else {
        d.prepare('UPDATE world_insights SET status = ?, type = ?, body = ?, updated_at = ?, retracted_at = NULL, scope_type = ?, user_id = ? WHERE org_id = ? AND id = ?')
          .run(i.status, i.type, JSON.stringify(i), now, i.scope.type, i.scope.user_id || null, orgId, prev.id);
        refreshed++;
      }
    }
    for (const r of d.prepare("SELECT id, fingerprint, body FROM world_insights WHERE org_id = ? AND status != 'retracted'").all(orgId)) {
      if (produced.has(r.fingerprint)) continue;
      // LI-4: a retracted insight's source is no longer a live problem, so it stops claiming the
      // source's safety urgency. Old rows without the field are left as they are.
      let body = r.body;
      try { const b = JSON.parse(r.body); if (b && b.safety !== undefined) { delete b.safety; body = JSON.stringify(b); } } catch { /* unparseable body: keep it untouched, the read path already skips it */ }
      d.prepare("UPDATE world_insights SET status = 'retracted', retracted_at = ?, updated_at = ?, body = ? WHERE org_id = ? AND id = ?").run(now, now, body, orgId, r.id);
      retracted++;
    }
  })();
  return { added, refreshed, retracted };
}

/**
 * One shadow pass for one org. deps: { journal } (the LUCID journal module), so tests inject.
 * Returns { ran, reason?, found, rejected, added, refreshed, retracted }.
 */
function runOrg(orgId, { journal, now = Date.now(), force = false } = {}) {
  ensureInsightTables();
  const r = runRow(orgId);
  if (!force && r.next_run_at && now < r.next_run_at) return { ran: false, reason: 'backoff' };
  try {
    const seq = journal.latestSeq(orgId);
    const wv = W.worldVersion(orgId);
    if (!force && seq === r.journal_seq && wv === r.world_version) {
      saveRun({ ...r, skipped: r.skipped + 1 });
      return { ran: false, reason: 'no_change' };
    }
    const subjects = journal.listOpenSubjects(orgId);
    const entities = W.listActiveForOrg(orgId);
    const resolveRef = (ref) => {
      const m = /^journal:(\d+)$/.exec(String(ref || ''));
      if (!m) return false;
      const row = journal.getJournalRow(Number(m[1]));
      return !!row && row.org_id === orgId;
    };
    const { insights, rejected } = deriveInsights({ orgId, subjects, entities, resolveRef, now });
    const counts = reconcile(orgId, insights, now);
    saveRun({ ...r, journal_seq: seq, world_version: wv, runs: r.runs + 1, consecutive_failures: 0, last_error: null, last_run_at: now, next_run_at: 0, last_found: insights.length, last_rejected: rejected.length });
    return { ran: true, found: insights.length, rejected: rejected.length, ...counts };
  } catch (err) {
    const n = r.consecutive_failures + 1;
    const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (n - 1));
    try { saveRun({ ...r, failures: r.failures + 1, consecutive_failures: n, last_error: String((err && err.message) || err).slice(0, 300), last_run_at: now, next_run_at: now + wait }); } catch { /* the store itself is down; the caller logs the failure */ }
    return { ran: false, reason: 'failed', error: err && err.message, retry_in_ms: wait };
  }
}

function visible(ctx, row) {
  if (row.org_id !== ctx.orgId) return false;
  return row.scope_type === 'org' || (!!ctx.userId && row.user_id === ctx.userId);
}

/** Read for a caller: their own and org-shared insights. Default hides retracted ones. */
function listInsights(ctx, { status, includeRetracted = false, limit = 100 } = {}) {
  if (!ctx || !ctx.orgId) throw new W.WorldError('org_context_required', 400, 'an authenticated org is required');
  ensureInsightTables();
  const where = ['org_id = ?', "(scope_type = 'org' OR user_id = ?)"];
  const args = [ctx.orgId, ctx.userId || '\u0000'];
  if (status) { where.push('status = ?'); args.push(String(status)); } else if (!includeRetracted) where.push("status != 'retracted'");
  const n = Math.max(1, Math.min(500, Number(limit) || 100));
  return db().prepare(`SELECT * FROM world_insights WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ${n}`).all(...args)
    .map((row) => ({ ...JSON.parse(row.body), status: row.status, first_seen: new Date(row.first_seen).toISOString(), updated_at: new Date(row.updated_at).toISOString(), retracted_at: row.retracted_at ? new Date(row.retracted_at).toISOString() : null }));
}

function getInsight(ctx, id) {
  ensureInsightTables();
  const row = db().prepare('SELECT * FROM world_insights WHERE org_id = ? AND id = ?').get(ctx.orgId, String(id || ''));
  if (!row || !visible(ctx, row)) throw new W.WorldError('not_found', 404, 'not found');
  return { ...JSON.parse(row.body), status: row.status, retracted_at: row.retracted_at ? new Date(row.retracted_at).toISOString() : null };
}

/** Worker health for an org, the failure-accounting half of the triad, readable by operators. */
function runStatus(orgId) {
  ensureInsightTables();
  const r = runRow(orgId);
  return { ...r, last_run_at: r.last_run_at ? new Date(r.last_run_at).toISOString() : null, next_run_at: r.next_run_at ? new Date(r.next_run_at).toISOString() : null };
}

/** Erasure: a user's personal insights go with their World Model. */
function eraseForUser(orgId, userId) {
  ensureInsightTables();
  // LI-4: a person's feedback (with any correction they typed) goes with them; the count returned stays the insights.
  ensureFeedbackTable();
  db().prepare('DELETE FROM world_insight_feedback WHERE org_id = ? AND user_id = ?').run(orgId, userId);
  return db().prepare("DELETE FROM world_insights WHERE org_id = ? AND scope_type = 'user' AND user_id = ?").run(orgId, userId).changes;
}

/**
 * Start the shadow worker. orgsFn() lists the orgs to visit. Server-side interval, never a
 * browser timer; unref'd so it never holds the process open. Returns { stop }.
 */
function startShadowWorker({ journal, orgsFn, intervalMs = 60 * 1000, log = console } = {}) {
  let busy = false;
  const tick = () => {
    if (busy || !W.isReady() || !journal.isReady()) return;
    busy = true;
    try {
      for (const orgId of orgsFn()) {
        const r = runOrg(orgId, { journal });
        if (r.reason === 'failed') log.warn(`[LUCID insights] shadow run failed for an org (retry in ${Math.round(r.retry_in_ms / 1000)}s): ${r.error}`);
      }
    } catch (err) {
      log.warn('[LUCID insights] shadow tick failed:', err && err.message);
    } finally { busy = false; }
  };
  const h = setInterval(tick, intervalMs);
  if (h.unref) h.unref();
  return { stop: () => clearInterval(h), tick };
}

// LI-4 (first slice, 2026-11-14): durable feedback on an insight, so "was it acted on / was it right" is measurable.
// A person only (agents refused, like deciding a proposed link); one row per person per insight, latest wins. It is
// kept BESIDE the insight and never changes it, so "wrong" cannot lower a safety urgency or retract anything.
const FEEDBACK = ['useful', 'not_useful', 'wrong'];
function ensureFeedbackTable(d = db()) {
  d.exec(`CREATE TABLE IF NOT EXISTS world_insight_feedback (
    org_id TEXT NOT NULL, insight_id TEXT NOT NULL, user_id TEXT NOT NULL, verdict TEXT NOT NULL,
    note TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (org_id, insight_id, user_id))`);
}
function recordFeedback(ctx, insightId, verdict, { note = null, now = Date.now() } = {}) {
  if (!ctx || ctx.actorKind !== 'human' || !ctx.userId) throw new W.WorldError('human_required', 403, 'only a person can give feedback on an insight');
  if (!FEEDBACK.includes(verdict)) throw new W.WorldError('invalid', 422, 'verdict must be useful, not_useful or wrong');
  const insight = getInsight(ctx, insightId);
  ensureFeedbackTable();
  const n = note == null ? null : String(note).replace(/\s+/g, ' ').trim().slice(0, 500) || null;
  db().prepare(`INSERT INTO world_insight_feedback (org_id, insight_id, user_id, verdict, note, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(org_id, insight_id, user_id) DO UPDATE SET verdict = excluded.verdict, note = excluded.note, created_at = excluded.created_at`)
    .run(ctx.orgId, insight.id, ctx.userId, verdict, n, now);
  return { insight_id: insight.id, verdict, note: n, at: new Date(now).toISOString() };
}
function feedbackFor(ctx, insightId) {
  const insight = getInsight(ctx, insightId);
  ensureFeedbackTable();
  const rows = db().prepare('SELECT user_id, verdict, note, created_at FROM world_insight_feedback WHERE org_id = ? AND insight_id = ?').all(ctx.orgId, insight.id);
  const counts = { useful: 0, not_useful: 0, wrong: 0 };
  for (const r of rows) counts[r.verdict] += 1;
  const m = rows.find((r) => r.user_id === ctx.userId);
  return { insight_id: insight.id, counts, mine: m ? { verdict: m.verdict, note: m.note, at: new Date(m.created_at).toISOString() } : null };
}
/** LI-4: this person's own verdicts, {insight_id: verdict}, for the Value scorer. No person, no feedback. */
function myFeedback(ctx) {
  if (!ctx || !ctx.orgId || !ctx.userId) return {};
  ensureFeedbackTable();
  const out = {};
  for (const r of db().prepare('SELECT insight_id, verdict FROM world_insight_feedback WHERE org_id = ? AND user_id = ?').all(ctx.orgId, ctx.userId)) out[r.insight_id] = r.verdict;
  return out;
}
function feedbackSummary(orgId) {
  ensureFeedbackTable();
  const out = { useful: 0, not_useful: 0, wrong: 0, insights_with_feedback: 0 };
  for (const r of db().prepare('SELECT verdict, COUNT(*) AS n FROM world_insight_feedback WHERE org_id = ? GROUP BY verdict').all(orgId)) out[r.verdict] = r.n;
  out.insights_with_feedback = db().prepare('SELECT COUNT(DISTINCT insight_id) AS n FROM world_insight_feedback WHERE org_id = ?').get(orgId).n;
  return out;
}

module.exports = { ensureInsightTables, runOrg, reconcile, listInsights, getInsight, runStatus, eraseForUser, startShadowWorker, recordFeedback, feedbackFor, myFeedback, feedbackSummary, BACKOFF_BASE_MS, BACKOFF_MAX_MS };
