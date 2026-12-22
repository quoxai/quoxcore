/**
 * COLLECTOR-RES P0a (VULCAN FND_01M86PAQFYA5H9MREQW6A1FR89, DoS class): the two dashboard reads that froze the
 * whole collector, served off the main thread.
 *
 * 2026-11-24 11:16-11:30Z boot: GET /aee/conversations/enriched blocked the event loop for 625 s, then 168 s
 * (a GROUP BY corr over every CONV_ envelope of the org on the 12.8 GB aee.db, then 2 statements per row, all
 * synchronous); GET /aee/dashboard-summary blocked 30.5 s. Any org member could trigger either, and every tenant's
 * chat, slots and approvals stalled with it.
 *
 * Here every SQL statement runs in a sqliteProbeWorker lane on a read-only connection (aee-convlist,
 * aee-summary). The main thread only decrypts a bounded set (<= 20 envelopes x <= 100 rows) and yields between
 * rows. Results are cached per (org, query) with stale-while-revalidate; one load per key is in flight at a time
 * (single flight), at most ORG_CAP distinct loads per org and GLOBAL_CAP overall; a request that waits past its
 * deadline gets the stale value (200, stale: true) or a 504 with retry_after_s, never a frozen loop. The load
 * itself keeps running (bounded by the probe timeout, which kills the lane worker) and fills the cache.
 *
 * Never use these results for approval or enforcement decisions: the read connection can trail the writer.
 */
'use strict';

const { runProbeBatch: defaultRunProbeBatch } = require('./sqliteProbeWorker.js');
const { createPacedYield } = require('./bootYield.js');

class HeavyReadRefused extends Error {
  constructor(status, body) { super(body.error); this.status = status; this.body = body; }
}

// Moved verbatim (behaviour) from the old synchronous route body: choose the envelope that best describes a
// conversation from its first <= 20 decrypted envelopes.
function pickFirstMessage(corr, decryptedEnvs) {
  let firstChatEnvelope = null;
  let aoclStartEnvelope = null; // fallback for AOCL-only conversations (CHAT_*)
  const isObjective = corr && corr.startsWith('OBJ_');
  const isBrowserQ = corr && corr.startsWith('BQ_');

  for (let i = 0; i < Math.min(decryptedEnvs.length, 20); i++) {
    const decrypted = decryptedEnvs[i];
    if (!decrypted || !decrypted.intent) continue;
    if (decrypted.intent === 'aocl.run.start' && !aoclStartEnvelope) aoclStartEnvelope = decrypted;
    if (!decrypted.intent.startsWith('aocl.')) {
      if (isObjective && decrypted.intent === 'quox.objective.created') { firstChatEnvelope = decrypted; break; }
      if (isBrowserQ && (decrypted.intent === 'quox.browser.objective.created' || decrypted.intent === 'quox.browser.objective.completed')) {
        firstChatEnvelope = decrypted; break;
      }
      const txt = decrypted.payload?.text || decrypted.payload?.query_preview || decrypted.payload?.queryPreview;
      if (txt && String(txt).trim().length > 0) { firstChatEnvelope = decrypted; break; }
      if (!firstChatEnvelope) firstChatEnvelope = decrypted;
    }
  }

  if (firstChatEnvelope && aoclStartEnvelope) {
    const currentText = firstChatEnvelope.payload?.text || firstChatEnvelope.payload?.query_preview;
    const startText = aoclStartEnvelope.payload?.text || aoclStartEnvelope.payload?.queryPreview;
    if ((!currentText || !String(currentText).trim()) && startText && String(startText).trim()) {
      firstChatEnvelope = aoclStartEnvelope;
    }
  }
  if (isObjective && firstChatEnvelope) {
    const title = firstChatEnvelope.payload?.title;
    if (title && !firstChatEnvelope.payload?.text) {
      firstChatEnvelope = { ...firstChatEnvelope, payload: { ...firstChatEnvelope.payload, text: title } };
    }
  }
  if (isBrowserQ && firstChatEnvelope && !firstChatEnvelope.payload?.text) {
    const intent = firstChatEnvelope.payload?.intent;
    if (intent) {
      firstChatEnvelope = { ...firstChatEnvelope, payload: { ...firstChatEnvelope.payload, text: `Browser-Q: ${intent}` } };
    }
  }
  if (!firstChatEnvelope && aoclStartEnvelope) {
    const p = aoclStartEnvelope.payload || {};
    const realText = (p.text || p.queryPreview || '').trim();
    let labelText = realText;
    if (!labelText) {
      const agent = p.agentId || 'agent';
      const model = [p.provider, p.model].filter(Boolean).join('/');
      const qlen = p.queryLength ? `${p.queryLength} char query` : 'query';
      labelText = model ? `${agent} · ${qlen} · ${model}` : `${agent} · ${qlen}`;
    }
    firstChatEnvelope = { ...aoclStartEnvelope, payload: { ...p, text: labelText } };
  }
  return firstChatEnvelope;
}

/**
 * opts:
 *   dbPath                       aee.db path (opened read-only in the worker)
 *   conversationSql(family, includeNoise) -> { list, count }   SQL sources; both bind (orgId[, limit, offset])
 *   firstByCorrSql                                             SQL source; bind (orgId, corr, corr, corr): org-visible rows
 *   groupedByCorrSql                                           SQL source; bind (orgId, corr): strict org
 *   summarySql: { conv, envCount, recent }                     SQL sources; bind (orgId, sinceIso)
 *   listSql                                                    SQL source; bind (orgId, limit, offset)
 *   decryptRow(row) -> envelope | null                         main thread (keys live there)
 *   computeBreakdown(groupedRows), computeSeverity(groupedRows)
 *   readModel (COLLECTOR-RES P3b, optional): { isReady(orgId), mode() -> 'off'|'shadow'|'on', sql, shadowEvery }
 *     sql = lib/conversationSummary/readSql.js. 'on': a READY org is served from the conversation summary (O(page));
 *     any other org, and every org in 'off'/'shadow', from the scan path above. 'shadow': serve the scan result and,
 *     for 1 in shadowEvery loads of a ready org, also run the summary SQL off-thread and log any difference.
 *     Cache keys end in ':rm' or ':scan' so the two sources never mix; results carry source for X-Quox-Read-Source.
 */
function createAeeHeavyReads({
  dbPath,
  conversationSql,
  firstByCorrSql,
  groupedByCorrSql,
  summarySql,
  listSql = null,
  statsSql = null, // GET /aee/stats scan statement (statsOrgScoped); bind (orgId)
  decryptRow,
  computeBreakdown = () => null,
  computeSeverity = () => null,
  runProbeBatch = defaultRunProbeBatch,
  now = () => Date.now(),
  ttlMs = 120000, // fresh window (was 30 s, so every other dashboard poll recomputed)
  maxStaleMs = 600000, // serve a stale value this long past ttl while one refresh runs
  deadlineMs = 8000, // a request never waits longer than this for a load
  probeTimeoutMs = 300000, // hard cap on one worker round trip; the lane worker is killed past it
  orgCap = 2, // distinct loads in flight per org
  globalCap = 16, // distinct loads in flight overall
  maxEntries = 200,
  log = (...a) => console.warn(...a),
  corrBatchSize = 4, // conversations per worker round trip: bounds one result message (deserialised on this thread)
  sliceMs = 10, // main-thread work allowed between timed yields while decrypting
  pacedYieldFactory = createPacedYield,
  readModel = null,
} = {}) {
  let shadowSeq = 0;
  const shadowRuns = [];
  function sourceFor(orgId) {
    if (!readModel) return { source: 'scan', shadow: false };
    let mode = 'off';
    try { mode = readModel.mode(); } catch { mode = 'off'; }
    let ready = false;
    try { ready = !!readModel.isReady(orgId); } catch { ready = false; }
    if (mode === 'on' && ready) return { source: 'rm', shadow: false };
    if (mode === 'shadow' && ready) {
      shadowSeq += 1;
      return { source: 'scan', shadow: shadowSeq % Math.max(1, readModel.shadowEvery || 20) === 0 };
    }
    return { source: 'scan', shadow: false };
  }
  // Fire-and-forget comparison; never changes what is served. Logged, and kept for tests (_shadowRuns).
  function runShadow(what, orgId, served, compute, compare) {
    const p = Promise.resolve().then(compute).then((fresh) => {
      const diff = compare(served, fresh);
      if (diff) log(`[AEE] read model shadow DIFF ${what} org=${orgId}: ${diff}`);
      return { what, orgId, diff };
    }).catch((err) => {
      log(`[AEE] read model shadow ${what} org=${orgId} failed: ${err.message}`);
      return { what, orgId, diff: null, error: err.message };
    });
    shadowRuns.push(p);
    if (shadowRuns.length > 50) shadowRuns.shift();
    return p;
  }
  const canonRows = (rows) => JSON.stringify((rows || []).map((r) => [r.corr, r.first_ts, r.last_ts, r.count])
    .sort((a, b) => (a[2] === b[2] ? (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) : a[2] < b[2] ? 1 : -1)));

  const entries = new Map(); // key -> { value, at }
  const inflight = new Map(); // key -> { promise, orgId }
  const perOrg = new Map(); // orgId -> count
  let total = 0;

  function load(key, orgId, loader) {
    const running = inflight.get(key);
    if (running) return running.promise;
    if ((perOrg.get(orgId) || 0) >= orgCap) {
      throw new HeavyReadRefused(429, { error: 'too many heavy reads in flight for this organisation', retry_after_s: 5 });
    }
    if (total >= globalCap) {
      throw new HeavyReadRefused(503, { error: 'collector is busy with heavy reads', retry_after_s: 5 });
    }
    perOrg.set(orgId, (perOrg.get(orgId) || 0) + 1);
    total++;
    const started = now();
    const promise = Promise.resolve().then(loader).then((value) => {
      entries.set(key, { value, at: now() });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      return value;
    }).finally(() => {
      inflight.delete(key);
      total--;
      const n = (perOrg.get(orgId) || 1) - 1;
      if (n <= 0) perOrg.delete(orgId); else perOrg.set(orgId, n);
      const took = now() - started;
      if (took > deadlineMs) log(`[AEE] heavy read ${key.split(':').slice(1).join(':')} org=${orgId} took ${took}ms (off-thread)`);
    });
    promise.catch(() => {}); // a load nobody awaits any more must not become an unhandled rejection
    inflight.set(key, { promise, orgId });
    return promise;
  }

  // -> { status, body }. Never throws.
  async function serve(key, orgId, loader, decorate) {
    const hit = entries.get(key);
    const age = hit ? now() - hit.at : Infinity;
    if (hit && age < ttlMs) return { status: 200, body: decorate(hit.value, false, hit.at) };
    let promise;
    try {
      promise = load(key, orgId, loader);
    } catch (err) {
      if (hit && age < ttlMs + maxStaleMs) return { status: 200, body: decorate(hit.value, true, hit.at) };
      if (err instanceof HeavyReadRefused) return { status: err.status, body: err.body };
      throw err;
    }
    if (hit && age < ttlMs + maxStaleMs) return { status: 200, body: decorate(hit.value, true, hit.at) }; // refresh runs on
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(DEADLINE), deadlineMs); timer.unref?.(); });
    try {
      const value = await Promise.race([promise, deadline]);
      if (value === DEADLINE) {
        return { status: 504, body: { error: 'still loading, retry shortly', retry_after_s: Math.ceil(deadlineMs / 1000) } };
      }
      return { status: 200, body: decorate(value, false, entries.get(key)?.at ?? now()) };
    } catch (err) {
      log(`[AEE] heavy read failed org=${orgId}: ${err.message}`);
      // A failed load caches nothing. If this key ever had a value, however old, serve it (stale, with the error)
      // rather than a 500: the reader keeps the page it already had (live 2026-11-28 00:41Z probe timeout).
      const last = entries.get(key) || hit;
      if (last) {
        log(`[AEE] heavy read served stale value for ${key.split(':').slice(1).join(':')} org=${orgId} as of ${new Date(last.at).toISOString()} because the load failed: ${err.message}`);
        // the body carries a fixed phrase (worker and SQLite errors can name file paths); err.message stays in the log line
        return { status: 200, body: { ...decorate(last.value, true, last.at), read_error: 'the last refresh failed' } };
      }
      return { status: 500, body: { error: 'heavy read failed' } };
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadConversations({ orgId, family, includeNoise, limit, offset }, source = 'scan') {
    const rm = source === 'rm';
    const { list, count } = rm ? readModel.sql.conversationSql(family, includeNoise) : conversationSql(family, includeNoise);
    const [rows, countRow] = await runProbeBatch(dbPath, [
      { sql: list, params: [orgId, limit, offset], mode: 'all' },
      { sql: count, params: [orgId], mode: 'get' },
    ], { lane: 'aee-convlist', timeoutMs: probeTimeoutMs });
    const listed = (rows || []).filter((r) => r.corr);

    // COLLECTOR-RES P0a3 (live 2026-11-24 19:01:59Z: a 2393 ms loop block as an 85 s off-thread load finished).
    // One round trip for the whole page came back as ONE message (50 corrs x 20 SELECT * rows, each carrying an
    // encrypted payload and an encrypted raw copy), deserialised in one go here, then decrypted 5 corrs at a time.
    // Now: a few corrs per round trip, a TIMED yield between round trips (setImmediate does not time-slice), and
    // a slice check after every decrypted row.
    const pace = pacedYieldFactory();
    let sliceStart = Date.now();
    const yieldIfSliceSpent = async () => {
      if (Date.now() - sliceStart < sliceMs) return;
      await pace();
      sliceStart = Date.now();
    };
    const step = Math.max(1, Number(corrBatchSize) | 0);
    const conversations = [];
    for (let start = 0; start < listed.length; start += step) {
      const chunk = listed.slice(start, start + step);
      const perCorr = await runProbeBatch(dbPath, chunk.flatMap((r) => (rm ? [
        { sql: readModel.sql.previewSql, params: [orgId, r.corr, r.corr, r.corr], mode: 'all' },
        { sql: readModel.sql.intentCountsSql, params: [orgId, r.corr], mode: 'all' },
      ] : [
        // FND_01M87HH77YCXJNXW4AF6Z198FT: the list is org-scoped, so the per-corr reads are too. Another org's rows
        // sharing a corr never reach this org's preview text or badge counts.
        { sql: firstByCorrSql, params: [orgId, r.corr, r.corr, r.corr], mode: 'all' },
        { sql: groupedByCorrSql, params: [orgId, r.corr], mode: 'all' },
      ])), { lane: 'aee-convlist', timeoutMs: probeTimeoutMs });
      await pace(); // the result message was just deserialised on this thread: hand the loop real idle time
      sliceStart = Date.now();

      for (let i = 0; i < chunk.length; i++) {
        const row = chunk[i];
        const firstRows = (perCorr[2 * i] || []).slice(0, 20);
        const grouped = perCorr[2 * i + 1] || [];
        const decrypted = [];
        for (const r of firstRows) {
          decrypted.push(decryptRow(r));
          await yieldIfSliceSpent();
        }
        let breakdown = null;
        let severity = null;
        try {
          breakdown = computeBreakdown(grouped);
          severity = computeSeverity(grouped);
        } catch (brkErr) {
          log('[AEE] breakdown/severity skipped for', row.corr, '-', brkErr.message);
        }
        conversations.push({
          corr: row.corr,
          first_ts: row.first_ts,
          last_ts: row.last_ts,
          count: row.count,
          firstMessage: pickFirstMessage(row.corr, decrypted) || null,
          breakdown,
          severity,
        });
        await yieldIfSliceSpent();
      }
    }
    return { conversations, total: countRow?.total || 0 };
  }

  function conversationsPage({ orgId, family, includeNoise, limit, offset }) {
    const decorate = (v, stale, at) => ({
      count: v.conversations.length, total: v.total, offset, limit, family,
      conversations: v.conversations, stale, as_of: new Date(at).toISOString(),
    });
    if (!orgId) return Promise.resolve({ status: 200, body: decorate({ conversations: [], total: 0 }, false, now()) });
    const { source, shadow } = sourceFor(orgId);
    const key = `conv:${orgId}:${family}:${includeNoise}:${limit}:${offset}:${source}`;
    const args = { orgId, family, includeNoise, limit, offset };
    return serve(key, orgId, async () => {
      const v = await loadConversations(args, source);
      if (shadow) {
        runShadow(`conversations ${family}`, orgId, v, async () => {
          const q = readModel.sql.conversationSql(family, includeNoise);
          const [rows, c] = await runProbeBatch(dbPath, [
            { sql: q.list, params: [orgId, limit, offset], mode: 'all' },
            { sql: q.count, params: [orgId], mode: 'get' },
          ], { lane: 'aee-convlist', timeoutMs: probeTimeoutMs });
          return { conversations: rows || [], total: c?.total || 0 };
        }, (a, b) => {
          const d = [];
          if (a.total !== b.total) d.push(`total scan=${a.total} rm=${b.total}`);
          if (canonRows(a.conversations) !== canonRows(b.conversations)) d.push('page rows differ');
          return d.join('; ') || null;
        });
      }
      return v;
    }, decorate).then((r) => ({ ...r, source }));
  }

  // The plain conversation list (GET /aee/conversations: CLI aee.conversations.list, compliance export). Same GROUP BY
  // corr over the org's whole history as the enriched list: froze the loop 73.5 s live on 2026-11-24 15:18Z.
  function conversationsList({ orgId, limit, offset }) {
    const decorate = (v, stale, at) => ({ count: v.length, conversations: v, stale, as_of: new Date(at).toISOString() });
    if (!orgId) return Promise.resolve({ status: 200, body: decorate([], false, now()) });
    if (!listSql) return Promise.resolve({ status: 503, body: { error: 'conversation list not configured' } });
    const { source, shadow } = sourceFor(orgId);
    const key = `list:${orgId}:${limit}:${offset}:${source}`;
    const read = async (sql) => {
      const [rows] = await runProbeBatch(dbPath, [{ sql, params: [orgId, limit, offset], mode: 'all' }],
        { lane: 'aee-convlist', timeoutMs: probeTimeoutMs });
      return rows || [];
    };
    return serve(key, orgId, async () => {
      const v = await read(source === 'rm' ? readModel.sql.listSql : listSql);
      if (shadow) {
        runShadow('list', orgId, v, () => read(readModel.sql.listSql),
          (a, b) => (canonRows(a) !== canonRows(b) ? `list rows differ (scan ${a.length}, rm ${b.length})` : null));
      }
      return v;
    }, decorate).then((r) => ({ ...r, source }));
  }

  function dashboardSummary({ orgId, windowHours }) {
    const decorate = (v, stale, at) => ({ window_hours: windowHours, ...v, stale, as_of: new Date(at).toISOString() });
    if (!orgId) {
      return Promise.resolve({ status: 200, body: decorate({ total_conversations: 0, success_rate: 0, total_envelopes: 0, recent_events: [] }, false, now()) });
    }
    const { source, shadow } = sourceFor(orgId);
    const key = `summary:${orgId}:${windowHours}:${source}`;
    const rmConv = (since) => ({ sql: readModel.sql.dashboardConvSql, params: [since, orgId, since], mode: 'get' });
    return serve(key, orgId, async () => {
      // The window start is fixed per load; a cached summary is "the window ending at as_of".
      const since = new Date(now() - windowHours * 3600 * 1000).toISOString();
      const [conv, env, recent] = await runProbeBatch(dbPath, [
        source === 'rm' ? rmConv(since) : { sql: summarySql.conv, params: [orgId, since], mode: 'get' },
        { sql: summarySql.envCount, params: [orgId, since], mode: 'get' },
        { sql: summarySql.recent, params: [orgId, since], mode: 'all' },
      ], { lane: 'aee-summary', timeoutMs: probeTimeoutMs });
      const conversations = conv?.conversations || 0;
      const success = conv?.success_conversations || 0;
      if (shadow) {
        runShadow('dashboard', orgId, { conversations, success }, async () => {
          const [c] = await runProbeBatch(dbPath, [rmConv(since)], { lane: 'aee-summary', timeoutMs: probeTimeoutMs });
          return { conversations: c?.conversations || 0, success: c?.success_conversations || 0 };
        }, (a, b) => (a.conversations !== b.conversations || a.success !== b.success
          ? `conv scan=${a.conversations}/${a.success} rm=${b.conversations}/${b.success}` : null));
      }
      return {
        total_conversations: conversations,
        success_rate: conversations > 0 ? Math.round((success / conversations) * 100) : 0,
        total_envelopes: env?.total || 0,
        recent_events: (recent || []).map((r) => ({ corr: r.corr, intent: r.intent, type: r.type, ts: r.ts })),
      };
    }, decorate).then((r) => ({ ...r, source }));
  }

  // GET /aee/stats. The scan (statsOrgScoped) walks every envelope of the org and passed the old 10 s probe timeout
  // on a large org (500, live 2026-12-21); a READY org in mode 'on' reads one summary row per corr instead.
  function stats({ orgId }) {
    const decorate = (v, stale, at) => ({ ...v, stale, as_of: new Date(at).toISOString() });
    if (!orgId) {
      return Promise.resolve({ status: 200, body: decorate({ total_envelopes: 0, conversations: 0, oldest_ts: null, newest_ts: null }, false, now()), source: 'none' });
    }
    const { source, shadow } = sourceFor(orgId);
    const key = `stats:${orgId}:${source}`;
    const shape = (r) => ({ total_envelopes: r?.total || 0, conversations: r?.conversations || 0, oldest_ts: r?.oldest || null, newest_ts: r?.newest || null });
    const probe = async (sql) => {
      const [r] = await runProbeBatch(dbPath, [{ sql, params: [orgId], mode: 'get' }], { lane: 'aee-stats', timeoutMs: probeTimeoutMs });
      return shape(r);
    };
    return serve(key, orgId, async () => {
      const v = await probe(source === 'rm' ? readModel.sql.statsSql : statsSql);
      if (shadow) {
        runShadow('stats', orgId, v, () => probe(readModel.sql.statsSql), (a, b) => (JSON.stringify(a) === JSON.stringify(b)
          ? null : `scan=${JSON.stringify(a)} rm=${JSON.stringify(b)}`));
      }
      return v;
    }, decorate).then((r) => ({ ...r, source }));
  }

  return {
    conversationsPage, conversationsList, dashboardSummary, stats,
    _inflight: () => total, _size: () => entries.size, _keys: () => [...entries.keys()], _shadowRuns: () => Promise.all(shadowRuns),
  };
}

const DEADLINE = Symbol('deadline');

module.exports = { createAeeHeavyReads, pickFirstMessage };
