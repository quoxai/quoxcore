'use strict';

/**
 * GET /traces: list assembled trace summaries with filtering.
 *
 * AEE-ORG-1 (READ-SCOPE): the corr list is org-filtered by buildTraceListQuery
 * (quox#806: index-searchable range, no unbounded COUNT). VULCAN: each summary
 * is also assembled ONLY from the caller org's envelopes and VOLT run on that
 * corr (loadOrgScopedTrace). Corr ids can collide or be caller-supplied, and the
 * per-corr fetch used to be unfiltered, so another org's envelopes leaked into
 * the caller's summary (actor, query preview, outcome, denial/hitl, duration).
 * No resolvable org -> honest empty list, never global.
 *
 * QUOXON (proof runs 2026-11-12): actor / outcome / has_denial / has_hitl and
 * the duration sorts (slowest, fastest) are computed from assembled, decrypted
 * envelopes, so they cannot be SQL WHERE / ORDER BY clauses. They used to run
 * AFTER the newest page was cut to `limit`, so "slowest" was the slowest of the
 * newest N and "denied" missed every denial older than that page. When any of
 * them is requested, the route now scans the org's corrs in SQL order (newest
 * first, or oldest first for sort=oldest), assembles and filters ALL of them,
 * sorts, and only then applies offset/limit. `total` is the true number
 * matched. The scan is bounded by `scanCap` corrs; if the org has more,
 * `scan_truncated: true` says so (narrow with after/before). `limit` (max 200)
 * caps the RESULT size only. Without filters or a duration sort the original
 * SQL-paged path runs unchanged.
 */
const { buildTraceListQuery } = require('./traceListQuery');
const { assembleTrace, assembleTraceSummary } = require('./traceAssembler');
const { loadOrgScopedTrace } = require('./traceOrgScope.js');

const TRACE_LIST_MAX_LIMIT = 200;
const TRACE_FILTER_SCAN_CAP = 5000;
const DURATION_SORTS = new Set(['slowest', 'fastest']);

function createTraceListHandler({ getAeeDb, getScopeDeps, logger = console, scanCap = TRACE_FILTER_SCAN_CAP }) {
  return (req, res) => {
    const aeeDb = getAeeDb();
    if (!aeeDb) return res.status(503).json({ error: 'AEE storage not available' });
    try {
      const limit = Math.min(parseInt(req.query.limit, 10) || 30, TRACE_LIST_MAX_LIMIT);
      const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
      const { after, before, actor, outcome, has_denial, has_hitl, sort } = req.query;
      const orgId = req.user?.org_id || null;

      if (!orgId) {
        return res.json({ traces: [], total: 0, offset, limit });
      }

      const scopeDeps = getScopeDeps();
      const summarize = (corr) => {
        // Only the caller org's envelopes and VOLT run (lightweight: no events for list view).
        const scoped = loadOrgScopedTrace(corr, orgId, scopeDeps);
        // VULCAN 2026-11-15: an oversized corr (tooLarge) is not assembled in a list scan.
        if (!scoped || scoped.tooLarge) return null;
        const trace = assembleTrace(scoped.envelopes, scoped.voltRun, null);
        if (!trace) return null;
        if (actor && trace.actor.id !== actor) return null;
        if (outcome && trace.outcome !== outcome) return null;
        if (has_denial === 'true' && !trace.has_denial) return null;
        if (has_hitl === 'true' && !trace.has_hitl) return null;
        return assembleTraceSummary(trace);
      };

      const durationSort = DURATION_SORTS.has(sort);
      const filtered = !!(actor || outcome || has_denial === 'true' || has_hitl === 'true');

      if (filtered || durationSort) {
        // Filter and sort the whole org-scoped set, THEN window it.
        const q = buildTraceListQuery({ orgId, after, before, sort, limit: scanCap, offset: 0 });
        const probeRows = aeeDb.prepare(q.listSql).all(...q.listParams);
        const scan_truncated = probeRows.length > scanCap;
        const corrRows = scan_truncated ? probeRows.slice(0, scanCap) : probeRows;

        const matched = [];
        for (const row of corrRows) {
          const summary = summarize(row.corr);
          if (summary) matched.push(summary);
        }
        // Array.prototype.sort is stable: equal durations keep SQL (recency) order.
        if (sort === 'slowest') matched.sort((a, b) => b.duration_ms - a.duration_ms);
        else if (sort === 'fastest') matched.sort((a, b) => a.duration_ms - b.duration_ms);

        const traces = matched.slice(offset, offset + limit);
        return res.json({
          traces,
          total: matched.length,
          has_more: matched.length > offset + limit,
          offset,
          limit,
          scanned: corrRows.length,
          scan_truncated,
        });
      }

      const wantCount = req.query.count === '1' || req.query.count === 'true';
      const q = buildTraceListQuery({ orgId, after, before, sort, limit, offset, withCount: wantCount });
      const totalTraces = q.countSql ? aeeDb.prepare(q.countSql).get(...q.countParams).total : null;

      const probeRows = aeeDb.prepare(q.listSql).all(...q.listParams);
      const has_more = probeRows.length > limit;
      const corrRows = has_more ? probeRows.slice(0, limit) : probeRows;

      const traces = [];
      for (const row of corrRows) {
        const summary = summarize(row.corr);
        if (summary) traces.push(summary);
      }

      res.json({ traces, total: totalTraces, has_more, offset, limit });
    } catch (err) {
      logger.error('[TRV] List traces error:', err);
      res.status(500).json({ error: 'Failed to list traces' });
    }
  };
}

module.exports = { createTraceListHandler, TRACE_FILTER_SCAN_CAP, TRACE_LIST_MAX_LIMIT };
