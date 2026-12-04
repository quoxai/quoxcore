'use strict';

/**
 * researchProvenanceStore.js (QINTEL-3): the durable, org-scoped half of researchProvenance.js.
 *
 * The in-process registry forgets a conversation after about 2h and on every collector restart, so a URL a search
 * returned in turn 1 was refused in a resumed conversation. This store keeps the SAME four facts the registry keeps
 * (hosts the user named, exact sourced URLs, hosts of pages already read, whether a search has run) and one row per
 * successful web_read, with org_id on every row and every query (fail closed: no org or no conversation means no
 * write and no match). It never widens the gate: it answers only for the same org AND the same conversation.
 *
 * Retention: rows older than retentionMs are retired by sweep(), and the total row count is capped (oldest first).
 * sweep() reports { ok: true, deleted } or { ok: false, error }: a failure is never reported as an empty sweep.
 * startProvenanceSweeper runs it with failure accounting and capped backoff (loop hygiene rules, 2026-08-30).
 */

const crypto = require('node:crypto');

const KINDS = Object.freeze(['user_host', 'url', 'read_host', 'searched']);
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ROWS = 200000;
// VULCAN (QINTEL-3 review): a per-org cap, so one tenant over its share only ever evicts its OWN oldest rows.
const PER_ORG_MAX_ROWS = 20000;
const PER_CONV_CAP = 400; // the in-memory registry's MAX_URLS, per org + conversation + kind
const VALUE_MAX = 2048;
const LIST_MAX = 500;

const clip = (v, n) => (v == null ? null : String(v).slice(0, n));
const key = (v) => (v == null ? '' : String(v).trim());

function createResearchProvenanceStore({ db, now = () => Date.now(), retentionMs = RETENTION_MS, maxRows = MAX_ROWS, perConvCap = PER_CONV_CAP, perOrgMaxRows = PER_ORG_MAX_ROWS } = {}) {
  if (!db) throw new Error('createResearchProvenanceStore requires a better-sqlite3 db handle');
  db.exec(`
    CREATE TABLE IF NOT EXISTS research_provenance_sources (
      org_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('user_host','url','read_host','searched')),
      value TEXT NOT NULL,
      agent_id TEXT,
      user_id TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, conversation_id, kind, value)
    );
    CREATE INDEX IF NOT EXISTS idx_research_prov_sources_created ON research_provenance_sources(created_at);
    CREATE TABLE IF NOT EXISTS research_reads (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      turn_id TEXT,
      agent_id TEXT,
      user_id TEXT,
      url TEXT NOT NULL,
      final_url TEXT,
      envelope_id TEXT,
      content_hash TEXT,
      fetched_at TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_research_reads_created ON research_reads(created_at);
  `);
  // A table created before user scoping (dev only) gains the column; existing rows stay NULL and are never listed.
  for (const t of ['research_provenance_sources', 'research_reads']) {
    if (!db.prepare(`PRAGMA table_info(${t})`).all().some((c) => c.name === 'user_id')) db.exec(`ALTER TABLE ${t} ADD COLUMN user_id TEXT`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_research_reads_conv_user ON research_reads(org_id, user_id, conversation_id, created_at)');

  const st = {
    count: db.prepare('SELECT COUNT(*) AS n FROM research_provenance_sources WHERE org_id = ? AND conversation_id = ? AND kind = ?'),
    ins: db.prepare('INSERT OR IGNORE INTO research_provenance_sources (org_id, conversation_id, kind, value, agent_id, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    has: db.prepare('SELECT 1 FROM research_provenance_sources WHERE org_id = ? AND conversation_id = ? AND kind = ? AND value = ? LIMIT 1'),
    insRead: db.prepare(`INSERT INTO research_reads (id, org_id, conversation_id, turn_id, agent_id, user_id, url, final_url, envelope_id, content_hash, fetched_at, created_at)
      VALUES (@id, @org_id, @conversation_id, @turn_id, @agent_id, @user_id, @url, @final_url, @envelope_id, @content_hash, @fetched_at, @created_at)`),
    getRead: db.prepare('SELECT * FROM research_reads WHERE id = ?'),
    listReads: db.prepare(`SELECT id, org_id, user_id, conversation_id, turn_id, agent_id, url, final_url, envelope_id, content_hash, fetched_at
      FROM research_reads WHERE org_id = ? AND conversation_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`),
    listUserReads: db.prepare(`SELECT id, org_id, user_id, conversation_id, turn_id, agent_id, url, final_url, envelope_id, content_hash, fetched_at
      FROM research_reads WHERE org_id = ? AND user_id = ? AND conversation_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`),
    delOldSources: db.prepare('DELETE FROM research_provenance_sources WHERE created_at < ?'),
    delOldReads: db.prepare('DELETE FROM research_reads WHERE created_at < ?'),
    countSources: db.prepare('SELECT COUNT(*) AS n FROM research_provenance_sources'),
    countReads: db.prepare('SELECT COUNT(*) AS n FROM research_reads'),
    // Every trim is WHERE org_id = ?: a tenant's rows are only ever evicted by that tenant's own volume (VULCAN, QINTEL-3).
    orgCountsSources: db.prepare('SELECT org_id, COUNT(*) AS n FROM research_provenance_sources GROUP BY org_id ORDER BY n DESC'),
    orgCountsReads: db.prepare('SELECT org_id, COUNT(*) AS n FROM research_reads GROUP BY org_id ORDER BY n DESC'),
    trimSources: db.prepare('DELETE FROM research_provenance_sources WHERE rowid IN (SELECT rowid FROM research_provenance_sources WHERE org_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?)'),
    trimReads: db.prepare('DELETE FROM research_reads WHERE rowid IN (SELECT rowid FROM research_reads WHERE org_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?)'),
  };

  // userId on a sources row is attribution only: the gate's rules (same org, same conversation) are unchanged.
  function addSources({ orgId, conversationId, kind, values, agentId = null, userId = null } = {}) {
    if (!KINDS.includes(kind)) throw new Error(`unknown provenance kind: ${kind}`);
    const org = key(orgId); const conv = key(conversationId);
    if (!org || !conv) return 0;
    const list = (Array.isArray(values) ? values : [values]).map((v) => clip(key(v), VALUE_MAX)).filter(Boolean);
    if (!list.length) return 0;
    let added = 0;
    db.transaction(() => {
      let n = st.count.get(org, conv, kind).n;
      for (const v of list) {
        if (n >= perConvCap) break;
        const r = st.ins.run(org, conv, kind, v, agentId ? clip(agentId, 120) : null, userId ? clip(userId, 200) : null, now());
        if (r.changes) { n += 1; added += 1; }
      }
    })();
    return added;
  }

  return {
    KINDS,
    addSources,
    markSearched({ orgId, conversationId, agentId = null, userId = null } = {}) {
      return addSources({ orgId, conversationId, kind: 'searched', values: ['1'], agentId, userId });
    },
    has({ orgId, conversationId, kind, value } = {}) {
      const org = key(orgId); const conv = key(conversationId); const v = key(value);
      if (!org || !conv || !v || !KINDS.includes(kind)) return false;
      return !!st.has.get(org, conv, kind, v);
    },
    searched({ orgId, conversationId } = {}) {
      const org = key(orgId); const conv = key(conversationId);
      if (!org || !conv) return false;
      return !!st.has.get(org, conv, 'searched', '1');
    },
    recordRead({ orgId, conversationId, userId = null, turnId = null, agentId = null, url, finalUrl = null, envelopeId = null, contentHash = null, fetchedAt = null } = {}) {
      const org = key(orgId); const conv = key(conversationId); const u = clip(key(url), VALUE_MAX);
      if (!org || !conv || !u) return null;
      const row = {
        id: `RR_${Date.now().toString(36)}${crypto.randomBytes(6).toString('hex')}`,
        org_id: org,
        conversation_id: conv,
        turn_id: turnId ? clip(turnId, 200) : null,
        agent_id: agentId ? clip(agentId, 120) : null,
        user_id: userId ? clip(userId, 200) : null, // a read with no user (a system turn) is never listed
        url: u,
        final_url: finalUrl ? clip(finalUrl, VALUE_MAX) : null,
        envelope_id: envelopeId ? clip(envelopeId, 200) : null,
        content_hash: contentHash ? clip(contentHash, 100) : null,
        fetched_at: fetchedAt ? clip(fetchedAt, 40) : new Date(now()).toISOString(),
        created_at: now(),
      };
      st.insRead.run(row);
      const { created_at: _c, ...out } = st.getRead.get(row.id);
      return out;
    },
    // Internal, org-wide view of one conversation (every user's reads). Never served to a caller: the route uses listUserReads.
    listReads({ orgId, conversationId, limit = LIST_MAX } = {}) {
      const org = key(orgId); const conv = key(conversationId);
      if (!org || !conv) return [];
      const n = Math.min(Math.max(parseInt(limit, 10) || LIST_MAX, 1), LIST_MAX);
      return st.listReads.all(org, conv, n);
    },
    // Scoped to the conversation's USER as well as its org: no user id means no rows; a read with no user is never listed.
    listUserReads({ orgId, userId, conversationId, limit = LIST_MAX } = {}) {
      const org = key(orgId); const user = key(userId); const conv = key(conversationId);
      if (!org || !user || !conv) return [];
      const n = Math.min(Math.max(parseInt(limit, 10) || LIST_MAX, 1), LIST_MAX);
      return st.listUserReads.all(org, user, conv, n);
    },
    sweep() {
      try {
        let deleted = 0;
        db.transaction(() => {
          const cutoff = now() - retentionMs;
          deleted += st.delOldSources.run(cutoff).changes;
          deleted += st.delOldReads.run(cutoff).changes;
          for (const [counts, trim, total] of [[st.orgCountsSources, st.trimSources, st.countSources], [st.orgCountsReads, st.trimReads, st.countReads]]) {
            // 1. per org: an org over its cap trims its own oldest rows.
            for (const { org_id: org, n } of counts.all()) if (n > perOrgMaxRows) deleted += trim.run(org, n - perOrgMaxRows).changes;
            // 2. global backstop: while over the ceiling, trim the LARGEST org down (never a smaller tenant first).
            let over = total.get().n - maxRows;
            while (over > 0) {
              const rows = counts.all();
              if (!rows.length) break;
              // Level the largest orgs down together: every org tied at the top loses the same share in one pass
              // (VULCAN: one row per pass across many tied orgs could stall the loop inside this transaction).
              const top = rows[0].n;
              const tied = rows.filter((r) => r.n === top);
              const next = rows.find((r) => r.n < top);
              const room = next ? top - next.n : top - 1;
              const per = Math.max(1, Math.min(room > 0 ? room : 1, Math.ceil(over / tied.length)));
              let cut = 0;
              for (const r of tied) {
                if (over - cut <= 0) break;
                cut += trim.run(r.org_id, Math.min(per, over - cut)).changes;
              }
              if (!cut) break;
              deleted += cut; over -= cut;
            }
          }
        })();
        return { ok: true, deleted };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err).slice(0, 200) };
      }
    },
  };
}

/**
 * Run store.sweep() on a timer. Failures are counted apart from empty sweeps; a zero-progress tick (empty or failed)
 * doubles the delay up to maxBackoffMs, and a sweep that retires rows resets it. The timer is unref'd.
 */
function startProvenanceSweeper({ store, intervalMs = 6 * 60 * 60 * 1000, maxBackoffMs = 24 * 60 * 60 * 1000, log = console } = {}) {
  const stats = { ticks: 0, deleted: 0, empty: 0, failures: 0, lastError: null, nextDelayMs: intervalMs };
  let timer = null;
  let stopped = false;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(tick, stats.nextDelayMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };
  function tick() {
    stats.ticks += 1;
    let r;
    try { r = store.sweep(); } catch (err) { r = { ok: false, error: String((err && err.message) || err) }; }
    if (!r || r.ok !== true) {
      stats.failures += 1;
      stats.lastError = (r && r.error) || 'unknown';
      stats.nextDelayMs = Math.min(stats.nextDelayMs * 2, maxBackoffMs);
      try { log.warn(`[researchProvenance] sweep FAILED (${stats.failures} failures, ${stats.empty} empty): ${stats.lastError}; next in ${stats.nextDelayMs}ms`); } catch { /* logging only */ }
    } else if (!r.deleted) {
      stats.empty += 1;
      stats.nextDelayMs = Math.min(stats.nextDelayMs * 2, maxBackoffMs);
    } else {
      stats.deleted += r.deleted;
      stats.nextDelayMs = intervalMs;
      try { log.log(`[researchProvenance] sweep retired ${r.deleted} rows`); } catch { /* logging only */ }
    }
    schedule();
  }
  schedule();
  return {
    stats: () => ({ ...stats }),
    stop() { stopped = true; if (timer) clearTimeout(timer); },
  };
}

/**
 * GET /api/v1/research/reads?conversation=<id>: the web_read rows recorded for one conversation of the CALLER's org
 * AND user (another user in the same org reads as empty, like another org).
 * Org resolution is the house rule (feedApiHandlers.resolveOrgId, inlined below): a JWT caller's own org always wins; only an
 * authenticated service may name one. Another org's conversation reads as an empty list (existence across an org
 * boundary is itself information). No durable store is a 503, never an empty success.
 */
// The caller's org AND user. A JWT caller's own claims always win (the feedApiHandlers.resolveOrgId rule, inlined:
// that module pulls in httpAuth, which needs JWT_SECRET at load). Only an authenticated service may name them, by
// x-org-id + x-user-id (headers only, never the query string); a service that names an org but no user is a 400.
function resolveCaller(req) {
  const hdr = (n) => (req.headers && (req.headers[n] || req.headers[n.toLowerCase()])) || null;
  if (req.user && req.user.org_id) return { orgId: req.user.org_id, userId: req.user.id || null };
  if (req.service) {
    // Trusted headers only (VULCAN): a query string never names the org or user.
    return { orgId: hdr('x-org-id') || null, userId: hdr('x-user-id') || null, service: true };
  }
  return { orgId: null, userId: null };
}

function createResearchReadsHandler({ getStore } = {}) {
  return async function researchReadsHandler(req, res) {
    const { orgId, userId, service } = resolveCaller(req);
    if (!orgId) return res.status(401).json({ error: 'org_required', message: 'An org-scoped credential is required.' });
    if (!userId && service) return res.status(400).json({ error: 'user_required', message: 'A service caller naming an org must also pass x-user-id.' });
    const conversationId = key(req.query && (req.query.conversation || req.query.conversation_id));
    if (!conversationId) return res.status(400).json({ error: 'conversation_required', message: 'Pass ?conversation=<id>.' });
    const store = typeof getStore === 'function' ? getStore() : null;
    if (!store) return res.status(503).json({ error: 'research_provenance_unavailable', message: 'The research provenance store is not available on this collector.' });
    if (!userId) return res.status(401).json({ error: 'user_required', message: 'A user credential is required.' });
    let rows;
    try { rows = store.listUserReads({ orgId, userId, conversationId, limit: req.query && req.query.limit }); } catch (err) {
      return res.status(500).json({ error: 'research_reads_failed', message: String((err && err.message) || err).slice(0, 200) });
    }
    const reads = rows.map(({ org_id: _o, user_id: _u, ...r }) => r);
    return res.json({ conversation_id: conversationId, count: reads.length, reads });
  };
}

module.exports = { createResearchProvenanceStore, startProvenanceSweeper, createResearchReadsHandler, KINDS, RETENTION_MS, MAX_ROWS, PER_ORG_MAX_ROWS };
