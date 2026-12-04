'use strict';
/**
 * COLLECTOR-RES Phase 3 slice 2: the read model parity check (design section 6).
 *
 * For each sampled READY org, the OLD statements and the summary SQL run side by side, ONE probe-worker batch with
 * { snapshot: true } (lane aee-parity) PER FAMILY (2026-11-28: one batch for the whole org died on the lane cap for
 * the 3M-row org, whose old scan SQL takes 47 to 300 s per family, so nothing was compared). Each family has its own
 * timeout and its own snapshot, the loop gets a paced yield between families, and each family is recorded as it
 * completes (families: [{ family, checks, mismatches, ms, error }]; the org-level checks, mismatches and error are
 * aggregated from them). A family that times out records its own error and the others still run; an org is marked
 * stale only on a real mismatch, never on a timeout. The checks:
 *   every family (Chats with and without the noise rule), pages 1 and 2 of 100 plus the total; the legacy list;
 *   the dashboard conv/success for 24 h and 168 h; the corrs whose strict-org (intent, type, n) differ from
 *   conversation_intent_counts (both directions, capped); and the legacy divergence (corrs that also hold NULL-org
 *   or other-org rows, which the old unscoped groupedByCorr counted; expected, reported, not a mismatch).
 * Lists compare corr, count, first_ts and last_ts exactly; order inside an equal last_ts group is compared as a set
 * (the old ORDER BY left it undefined), and a tie group cut by the page limit only needs the same size.
 *
 * Results (counts plus at most 5 mismatching corr ids per org) go to collector-runtime.db (operator-only reads).
 * On a mismatch the org is marked 'stale' (reads fall back at once) and the backfill rebuilds it on its next tick.
 * Sample: the 3 orgs with the most rows backfilled plus 5 random ready orgs.
 */
const { randomUUID } = require('node:crypto');
const { runProbeBatch: defaultRunProbeBatch } = require('../sqliteProbeWorker.js');
const { createPacedYield } = require('../bootYield.js');
const rs = require('./readSql.js');
const { SUMMARY_TABLE, INTENT_COUNTS_TABLE, BACKFILL_TABLE, DIRTY_TABLE, DELTA_TABLE, CORR_RECOMPUTE_SQL, CORR_INTENTS_SQL } = require('./sql.js');

const FAMILY_KEYS = ['chats', 'chatsAll', 'objectives', 'workflows', 'governance', 'tools', 'rooms', 'system'];
const PAGE = 100;
// One probe batch each, in this order: the 8 families, then the legacy list + divergence, the dashboard numbers and
// the intent counts.
const PARITY_FAMILIES = [...FAMILY_KEYS, 'legacy', 'dashboard', 'intents'];

function intentDiffSql() {
  const strict = 'SELECT corr, intent, type, COUNT(*) AS n FROM envelopes WHERE org_id = ? GROUP BY corr, intent, type';
  const model = `SELECT corr, intent, type, n FROM ${INTENT_COUNTS_TABLE} WHERE org_id = ?`;
  return `SELECT corr FROM (${strict} EXCEPT ${model}) UNION SELECT corr FROM (${model} EXCEPT ${strict}) LIMIT 50`;
}
const LEGACY_DIVERGENCE_SQL = `SELECT COUNT(DISTINCT e.corr) AS n FROM envelopes e
  WHERE e.corr IN (SELECT corr FROM ${SUMMARY_TABLE} WHERE org_id = ?) AND (e.org_id IS NULL OR e.org_id <> ?)`;

// COLLECTOR-RES P3 corr-sample (opt-in through createConvSummaryParity({ corrSample })): N corrs picked from the org's
// summary rows, each recomputed from envelopes in ONE snapshot batch (sql.js CORR_RECOMPUTE_SQL and CORR_INTENTS_SQL,
// seeks on idx_envelopes_org_corr_ts) and compared with the stored summary and intent count rows. Cheap for any org
// size, so it is the evidence for a big org whose whole-page scans cannot finish.
const CORR_SAMPLE_FAMILY = 'corr-sample';
const CORR_FIELDS = ['count', 'first_ts', 'last_ts', 'error_count', 'last_error_ts'];
const CORR_CHECKS_PER_CORR = CORR_FIELDS.length + 1; // + the intent counts
const BIG_ORG_SKIP = 'skipped: big org, whole-page parity not attempted';
// The pick (VULCAN 2026-11-28: never number the org's rows). Round 1 reads the first N + 1 corrs: at most N means a
// small org and every corr is checked. Otherwise round 2 seeks the org's lowest and highest corr and, for each seeded
// fraction u, the first corr at or after a cut string between them: one primary-key seek per pick, no scan, no sort,
// whatever the org's size. Picks are deduplicated, so a big org yields at most N distinct corrs.
const CORR_PICK_HEAD_SQL = `SELECT corr FROM ${SUMMARY_TABLE} WHERE org_id = ? ORDER BY corr LIMIT ?`;
// Two statements, one aggregate each: SQLite turns a lone MIN or MAX over the leftmost index column into one seek
// on the (org_id, corr) primary key, but a statement asking BOTH walks the whole org range instead (live run
// 7c96f7bc, 2026-11-30: 60 s and the lane budget gone on a 3M-row org before a single corr was sampled).
const CORR_PICK_LO_SQL = `SELECT MIN(corr) AS lo FROM ${SUMMARY_TABLE} WHERE org_id = ?`;
const CORR_PICK_HI_SQL = `SELECT MAX(corr) AS hi FROM ${SUMMARY_TABLE} WHERE org_id = ?`;
const CORR_PICK_AT_SQL = `SELECT corr FROM ${SUMMARY_TABLE} WHERE org_id = ? AND corr >= ? ORDER BY corr LIMIT 1`;
// A cut string between lo and hi for fraction u in [0, 1): the shared prefix, one character spread across the differing
// range, then a second character from the remainder so cuts spread inside a prefix group too.
function cutAt(lo, hi, u) {
  lo = String(lo || ''); hi = String(hi || '');
  let i = 0;
  while (i < lo.length && i < hi.length && lo[i] === hi[i]) i++;
  const a = i < lo.length ? lo.charCodeAt(i) : 32;
  const b = i < hi.length ? hi.charCodeAt(i) : 126;
  const range = Math.max(1, b - a + 1);
  const x = Math.min(0.999999, Math.max(0, Number(u) || 0)) * range;
  const c1 = a + Math.floor(x);
  const c2 = 48 + Math.floor((x - Math.floor(x)) * 75); // '0'.. 'z'
  return lo.slice(0, i) + String.fromCharCode(c1) + String.fromCharCode(c2);
}
const CORR_STATE_SQL = `SELECT state FROM ${BACKFILL_TABLE} WHERE org_id = ?`;
// bind (orgId, corrs JSON)
const CORR_STORED_SQL = `SELECT corr, ${CORR_FIELDS.join(', ')} FROM ${SUMMARY_TABLE}
  WHERE org_id = ? AND corr IN (SELECT value FROM json_each(?))`;
const CORR_STORED_INTENTS_SQL = `SELECT corr, intent, type, n FROM ${INTENT_COUNTS_TABLE}
  WHERE org_id = ? AND corr IN (SELECT value FROM json_each(?)) ORDER BY corr, intent, type`;
// The corrs whose summary is not yet final: a delta still in the outbox, or a last_error_ts repair queued.
// bind (orgId, corrs JSON, orgId, corrs JSON)
// Every corr of the org with a delta still in the outbox or a dirty row: not final in this snapshot. The page families
// read it in their own batch (same snapshot) so an unfolded tail counts as pending, never as a mismatch (live runs
// eb0574ca / b45935a4, 2026-11-30: the newest-first system pages of a busy org were all unfolded corrs). Capped: a
// corr past the cap is simply compared, so the cap can only ADD mismatches, never hide one.
// The org's backfill row, read in the SAME snapshot as the family: a stale org is rebuilt by deleting every summary row
// and refilling them chunk by chunk with no deltas (backfill.js rebuildOrg), so a family compared while the org is not
// ready sees missing rows that nothing explains, marks the org stale again, and the loop feeds itself (orgs
// 01M50FWN7T8XG9 and the scratch org, 2026-12-01). Such a family is skipped with the state named, never compared.
const ORG_STATE_SQL = `SELECT state, generation FROM ${BACKFILL_TABLE} WHERE org_id = ?`;
const STUCK_RUNS = 3; // consecutive runs an org may be skipped as not ready before the run record and tick log flag it
const NOT_READY_SKIP = (st) => `skipped: org ${st && st.state ? st.state : 'has no backfill row'} in this snapshot, whole-page parity not attempted`;
const ORG_PENDING_SQL = `SELECT corr FROM ${DELTA_TABLE} WHERE org_id = ? UNION SELECT corr FROM ${DIRTY_TABLE} WHERE org_id = ? LIMIT 10000`;
const CORR_PENDING_SQL = `SELECT corr FROM ${DELTA_TABLE} WHERE org_id = ? AND corr IN (SELECT value FROM json_each(?))
  UNION SELECT corr FROM ${DIRTY_TABLE} WHERE org_id = ? AND corr IN (SELECT value FROM json_each(?))`;

const key = (r) => `${r.corr}\u0000${r.first_ts}\u0000${r.last_ts}\u0000${r.count}`;

// For a mismatched corr, what each side says (old vs new row, or absent): the parity record otherwise names the
// corr and nothing else, so three live runs on 2026-11-30 could not say whether count, a bound or membership
// differed. At most SAMPLE_PAIRS per family; read-only, from rows the batch already holds.
const SAMPLE_PAIRS = 3;
const slim = (r) => (r ? { first_ts: r.first_ts, last_ts: r.last_ts, count: r.count } : null);
function samplePairs(oldRows, newRows, corrs) {
  const a = new Map((oldRows || []).map((r) => [r.corr, r])); const b = new Map((newRows || []).map((r) => [r.corr, r]));
  const out = [];
  for (const c of corrs) {
    if (out.length >= SAMPLE_PAIRS) break;
    if (typeof c !== 'string' || c.startsWith('(')) continue;
    out.push({ corr: c, old: slim(a.get(c)), new: slim(b.get(c)) });
  }
  return out;
}

// -> mismatching corr ids ([] = equal). Rows are in last_ts DESC order (old: ties undefined; new: ties by corr).
function compareRows(oldRows, newRows, limit) {
  const a = oldRows || []; const b = newRows || [];
  const bad = new Set();
  if (a.length !== b.length) {
    const ka = new Set(a.map(key)); const kb = new Set(b.map(key));
    for (const r of a) if (!kb.has(key(r))) bad.add(r.corr);
    for (const r of b) if (!ka.has(key(r))) bad.add(r.corr);
    if (!bad.size) bad.add('(row count)');
    return [...bad];
  }
  const groups = (rows) => {
    const out = [];
    for (const r of rows) {
      const g = out[out.length - 1];
      if (g && g.ts === r.last_ts) g.rows.push(r); else out.push({ ts: r.last_ts, rows: [r] });
    }
    return out;
  };
  const ga = groups(a); const gb = groups(b);
  if (ga.length !== gb.length) {
    const ka = new Set(a.map(key)); const kb = new Set(b.map(key));
    for (const r of a) if (!kb.has(key(r))) bad.add(r.corr);
    for (const r of b) if (!ka.has(key(r))) bad.add(r.corr);
    if (!bad.size) bad.add('(order)');
    return [...bad];
  }
  for (let i = 0; i < ga.length; i++) {
    const cut = i === ga.length - 1 && a.length === limit; // the last tie group may continue past the page
    if (ga[i].ts !== gb[i].ts || ga[i].rows.length !== gb[i].rows.length) { for (const r of [...ga[i].rows, ...gb[i].rows]) bad.add(r.corr); continue; }
    if (cut) continue;
    const kb = new Set(gb[i].rows.map(key));
    for (const r of ga[i].rows) if (!kb.has(key(r))) bad.add(r.corr);
    const ka = new Set(ga[i].rows.map(key));
    for (const r of gb[i].rows) if (!ka.has(key(r))) bad.add(r.corr);
  }
  return [...bad];
}

/**
 * opts: dbPath, oldSql: { family(key) -> { list, count }, legacyList, dashboardConv }, backfill (markStale, orgStates),
 *       store (recordParity -> row id, updateParity, recentParityAllOrgs), runProbeBatch, now, random, timeoutMs (per
 *       family), yieldFactory (between families), runJob (wraps a started pass)
 */
function createConvSummaryParity({
  dbPath,
  oldSql,
  backfill,
  store = null,
  runProbeBatch = defaultRunProbeBatch,
  now = () => Date.now(),
  random = Math.random,
  timeoutMs = 300000, // per family batch (the lane cap); one family timing out never stops the others
  yieldFactory = () => createPacedYield(),
  runJob = (fn) => fn(), // server.js attributes the whole pass to the conv-summary-parity job
  log = (m) => console.warn(m),
  onStale = () => {},
  // COLLECTOR-RES P3: null (off) or { n = 200, random, timeoutMs = 60000, bigOrgRows = 500000 }. On: corr-sample runs
  // first for every org; an org with rows_done above bigOrgRows skips the page families (recorded, error BIG_ORG_SKIP,
  // big_org: true) instead of running scans that cannot finish, so its corr-sample is its evidence.
  corrSample = null,
} = {}) {
  const cs = corrSample ? { n: 200, random, timeoutMs: 60000, bigOrgRows: 500000, ...corrSample } : null;
  function sample() {
    const ready = backfill.orgStates().filter((r) => r.state === 'ready' && r.org_id !== '*');
    const top = [...ready].sort((x, y) => (y.rows_done || 0) - (x.rows_done || 0)).slice(0, 3);
    const rest = ready.filter((r) => !top.includes(r));
    const picks = [];
    while (picks.length < 5 && rest.length) picks.push(rest.splice(Math.floor(random() * rest.length), 1)[0]);
    return [...top, ...picks].map((r) => r.org_id);
  }

  // The probe batch for one family (tags as before, so the comparison below reads them by name).
  function queriesFor(family, orgId, t) {
    const q = [];
    if (FAMILY_KEYS.includes(family)) {
      const k = family;
      const o = oldSql.family(k);
      const n = rs.conversationSql(k === 'chatsAll' ? 'chats' : k, k === 'chatsAll');
      for (const off of [0, PAGE]) {
        q.push({ tag: `${k}:old:${off}`, sql: o.list, params: [orgId, PAGE, off], mode: 'all' });
        q.push({ tag: `${k}:new:${off}`, sql: n.list, params: [orgId, PAGE, off], mode: 'all' });
      }
      q.push({ tag: `${k}:old:total`, sql: o.count, params: [orgId], mode: 'get' });
      q.push({ tag: `${k}:new:total`, sql: n.count, params: [orgId], mode: 'get' });
      q.push({ tag: `${k}:state`, sql: ORG_STATE_SQL, params: [orgId], mode: 'get' });
      q.push({ tag: `${k}:pending`, sql: ORG_PENDING_SQL, params: [orgId, orgId], mode: 'all' });
    } else if (family === 'legacy') {
      q.push({ tag: 'legacy:old', sql: oldSql.legacyList, params: [orgId, PAGE, 0], mode: 'all' });
      q.push({ tag: 'legacy:new', sql: rs.listSql, params: [orgId, PAGE, 0], mode: 'all' });
      q.push({ tag: 'legacyDivergence', sql: LEGACY_DIVERGENCE_SQL, params: [orgId, orgId], mode: 'get' });
    } else if (family === 'dashboard') {
      for (const h of [24, 168]) {
        const since = new Date(t - h * 3600000).toISOString();
        q.push({ tag: `dash${h}:old`, sql: oldSql.dashboardConv, params: [orgId, since], mode: 'get' });
        q.push({ tag: `dash${h}:new`, sql: rs.dashboardConvSql, params: [since, orgId, since], mode: 'get' });
      }
      q.push({ tag: 'dashboard:state', sql: ORG_STATE_SQL, params: [orgId], mode: 'get' });
    } else if (family === 'intents') {
      q.push({ tag: 'intents', sql: intentDiffSql(), params: [orgId, orgId, orgId, orgId], mode: 'all' });
      q.push({ tag: 'intents:state', sql: ORG_STATE_SQL, params: [orgId], mode: 'get' });
    }
    return q;
  }

  // Compare one family's answers -> { checks, bad: Set of corr ids, legacyDivergence }
  function compareFamily(family, by) {
    const bad = new Set();
    const samples = [];
    let checks = 0;
    let pending = 0;
    let legacyDivergence;
    if (FAMILY_KEYS.includes(family)) {
      const k = family;
      // Corrs not final in this snapshot (a delta in the outbox or a dirty row): pending, not mismatched. The page
      // totals and row counts differ legitimately while corrs are pending, but only by as many rows as there are
      // pending corrs (VULCAN 2026-11-30): a larger gap is rows dropped or doubled in the fold, a real mismatch even
      // under traffic, otherwise a busy org could hide a total divergence on every run.
      const notFinal = new Set((by[`${k}:pending`] || []).map((r) => r.corr));
      const explained = (gap) => notFinal.size > 0 && Math.abs(gap) <= notFinal.size;
      const add = (c, gap = Infinity) => {
        if (notFinal.has(c) || ((c === '(row count)' || c === `(${k} total)`) && explained(gap))) pending++; else bad.add(c);
      };
      for (const off of [0, PAGE]) {
        checks++;
        const a0 = by[`${k}:old:${off}`] || []; const b0 = by[`${k}:new:${off}`] || [];
        // Live run d9584cd7 (2026-11-30): every "mismatched" row was identical on both sides. A pending corr present on
        // one page and not the other shifts every later row by one place, and the positional compare then flags the
        // whole page. So the pending corrs leave both pages first (each counted once as pending), the rest is
        // compared, and a row present on ONE side only is the shift's tail: pending while there are no more such
        // rows than pending corrs, a real mismatch beyond that. A corr on BOTH sides that differs is always real.
        const strip = (rows) => rows.filter((r) => !notFinal.has(r.corr));
        const a = strip(a0); const b = strip(b0);
        pending += (a0.length - a.length) + (b0.length - b.length);
        const diff = compareRows(a, b, PAGE);
        const inA = new Set(a.map((r) => r.corr)); const inB = new Set(b.map((r) => r.corr));
        const oneSide = (c) => !c.startsWith('(') && inA.has(c) !== inB.has(c);
        const remnants = diff.filter(oneSide);
        const shiftExplained = remnants.length <= notFinal.size;
        for (const c of diff) { if (oneSide(c) && shiftExplained) pending++; else add(c, a0.length - b0.length); }
        if (samples.length < SAMPLE_PAIRS) samples.push(...samplePairs(a, b, diff.filter((c) => !(oneSide(c) && shiftExplained))).slice(0, SAMPLE_PAIRS - samples.length));
      }
      checks++;
      const oldTotal = (by[`${k}:old:total`] || {}).total; const newTotal = (by[`${k}:new:total`] || {}).total;
      if (oldTotal !== newTotal) add(`(${k} total)`, (oldTotal || 0) - (newTotal || 0));
    } else if (family === 'legacy') {
      checks++;
      for (const c of compareRows(by['legacy:old'], by['legacy:new'], PAGE)) bad.add(c);
      legacyDivergence = (by.legacyDivergence || {}).n ?? null;
    } else if (family === 'dashboard') {
      for (const h of [24, 168]) {
        checks++;
        const a = by[`dash${h}:old`] || {}; const b = by[`dash${h}:new`] || {};
        if ((a.conversations || 0) !== (b.conversations || 0) || (a.success_conversations || 0) !== (b.success_conversations || 0)) {
          bad.add(`(dashboard ${h}h)`);
          // Both sides' numbers (counts only): run fd0fb175, 2026-12-01, differed on a quiet org and the marker alone
          // could not say which way or by how much.
          samples.push({ window: `${h}h`, old: { conversations: a.conversations || 0, success: a.success_conversations || 0 }, new: { conversations: b.conversations || 0, success: b.success_conversations || 0 } });
        }
      }
    } else if (family === 'intents') {
      checks++;
      for (const r of by.intents || []) bad.add(r.corr);
    }
    return { checks, bad, pending, samples, legacyDivergence };
  }

  // The corr-sample family for one org -> { entry, bad: Set of corr ids }.
  async function corrSampleFamily(orgId, bigOrg) {
    const f0 = now();
    const bad = new Set();
    const entry = { family: CORR_SAMPLE_FAMILY, sampled: 0, checks: 0, mismatches: 0, skipped: 0, mismatch_corrs: [], ms: 0, error: null, big_org: bigOrg };
    try {
      const fractions = Array.from({ length: cs.n }, () => cs.random());
      const head = [
        { tag: 'corr-sample:pick', sql: CORR_PICK_HEAD_SQL, params: [orgId, cs.n + 1], mode: 'all' },
        { tag: 'corr-sample:pick-lo', sql: CORR_PICK_LO_SQL, params: [orgId], mode: 'get' },
        { tag: 'corr-sample:pick-hi', sql: CORR_PICK_HI_SQL, params: [orgId], mode: 'get' },
      ];
      const [first, loRow, hiRow] = await runProbeBatch(dbPath, head, { lane: 'aee-parity', timeoutMs: cs.timeoutMs, snapshot: true });
      const edges = { lo: loRow && loRow.lo, hi: hiRow && hiRow.hi };
      let corrs = (first || []).map((r) => r.corr);
      if (corrs.length > cs.n) {
        // a big org: one seek per seeded cut between the lowest and highest corr, deduplicated
        const cuts = fractions.map((u) => ({ tag: 'corr-sample:pick-at', sql: CORR_PICK_AT_SQL, params: [orgId, cutAt(edges && edges.lo, edges && edges.hi, u)], mode: 'get' }));
        const hits = await runProbeBatch(dbPath, cuts, { lane: 'aee-parity', timeoutMs: cs.timeoutMs, snapshot: true });
        corrs = [...new Set((hits || []).filter((r) => r && r.corr).map((r) => r.corr))].sort();
      }
      entry.sampled = corrs.length;
      if (corrs.length) {
        const list = JSON.stringify(corrs);
        const q = [
          { tag: 'corr-sample:state', sql: CORR_STATE_SQL, params: [orgId], mode: 'get' },
          { tag: 'corr-sample:stored', sql: CORR_STORED_SQL, params: [orgId, list], mode: 'all' },
          { tag: 'corr-sample:storedIntents', sql: CORR_STORED_INTENTS_SQL, params: [orgId, list], mode: 'all' },
          { tag: 'corr-sample:pending', sql: CORR_PENDING_SQL, params: [orgId, list, orgId, list], mode: 'all' },
        ];
        corrs.forEach((c, i) => {
          q.push({ tag: `corr-sample:row:${i}`, sql: CORR_RECOMPUTE_SQL, params: [orgId, c], mode: 'get' });
          q.push({ tag: `corr-sample:intents:${i}`, sql: CORR_INTENTS_SQL, params: [orgId, c], mode: 'all' });
        });
        const res = await runProbeBatch(dbPath, q, { lane: 'aee-parity', timeoutMs: cs.timeoutMs, snapshot: true });
        const [state, stored, storedIntents, pending] = res;
        if (!state || state.state !== 'ready') throw new Error(`org not ready (${state ? state.state : 'no backfill row'})`);
        const storedBy = new Map((stored || []).map((r) => [r.corr, r]));
        const intentsBy = new Map();
        for (const r of storedIntents || []) {
          if (!intentsBy.has(r.corr)) intentsBy.set(r.corr, []);
          intentsBy.get(r.corr).push([r.intent, r.type, r.n]);
        }
        const notFinal = new Set((pending || []).map((r) => r.corr));
        let compared = 0;
        corrs.forEach((c, i) => {
          const s = storedBy.get(c);
          // Gone since the pick (deleted), or not final yet (a pending delta or repair): skipped, never a mismatch.
          if (!s || notFinal.has(c)) { entry.skipped += 1; return; }
          compared += 1;
          const want = res[4 + 2 * i] || {};
          const wantIntents = (res[5 + 2 * i] || []).map((r) => [r.intent, r.type, r.n]);
          const fieldBad = CORR_FIELDS.some((k) => s[k] !== want[k]);
          if (fieldBad || JSON.stringify(intentsBy.get(c) || []) !== JSON.stringify(wantIntents)) bad.add(c);
        });
        entry.checks = compared * CORR_CHECKS_PER_CORR;
      }
    } catch (err) {
      entry.checks = 0;
      bad.clear();
      entry.error = String((err && err.message) || err).slice(0, 200);
    }
    entry.mismatches = bad.size;
    entry.mismatch_corrs = [...bad].slice(0, 5);
    entry.ms = now() - f0;
    return { entry, bad };
  }

  // Per-family progress needs a store that can update a row; any other store gets the final record only.
  const canUpdate = () => !!store && typeof store.recordParity === 'function' && typeof store.updateParity === 'function';
  function recordProgress(state, r) {
    if (!canUpdate()) return;
    try {
      if (state.rowId == null) state.rowId = store.recordParity(r);
      else store.updateParity(state.rowId, r);
    } catch { /* never breaks the run */ }
  }

  async function checkOrg(orgId, runId, { yieldFn = yieldFactory(), progress = null } = {}) {
    const t0 = now();
    const families = [];
    const bad = new Set();
    let legacyDivergence = null;
    let pendingTotal = 0;
    let snapState = null;
    let snapGeneration = null;
    let bigOrg = false;
    if (cs) {
      const st = (backfill.orgStates() || []).find((r) => r.org_id === orgId);
      bigOrg = !!st && (st.rows_done || 0) > cs.bigOrgRows;
    }
    const snapshot = () => {
      // A big org's skipped page families are expected, not errors.
      const errs = families.filter((f) => f.error && f.error !== BIG_ORG_SKIP && !f.not_ready).map((f) => `${f.family}: ${f.error}`);
      const mismatchCorrs = [...bad];
      return {
        run_id: runId, at: t0, org_id: orgId, checks: families.reduce((n, f) => n + f.checks, 0), mismatches: mismatchCorrs.length,
        mismatch_corrs: mismatchCorrs.slice(0, 5), pending: pendingTotal, legacy_divergence: legacyDivergence, org_state: snapState, generation: snapGeneration, ms: now() - t0,
        action: null, error: errs.length ? errs.join('; ').slice(0, 300) : null, families: families.map((f) => ({ ...f })),
        ...(cs ? { big_org: bigOrg } : {}),
      };
    };
    if (cs) {
      const c = await corrSampleFamily(orgId, bigOrg);
      for (const x of c.bad) bad.add(x);
      families.push(c.entry);
      if (progress) progress(snapshot());
    }
    for (let i = 0; i < PARITY_FAMILIES.length; i++) {
      const family = PARITY_FAMILIES[i];
      if (bigOrg) {
        // The old scan over a big org's envelopes is the work Phase 3 replaces: it cannot finish under the lane cap.
        families.push({ family, checks: 0, mismatches: 0, ms: 0, error: BIG_ORG_SKIP, big_org: true });
        if (progress) progress(snapshot());
        continue;
      }
      if (i > 0 || cs) await yieldFn();
      const f0 = now();
      const q = queriesFor(family, orgId, t0);
      let entry;
      try {
        const res = await runProbeBatch(dbPath, q, { lane: 'aee-parity', timeoutMs, snapshot: true });
        const by = Object.fromEntries(q.map((x, j) => [x.tag, res[j]]));
        const stRow = by[`${family}:state`];
        const stateKnown = !!(stRow && typeof stRow.state === 'string');
        if (stateKnown) { snapState = stRow.state; snapGeneration = stRow.generation; }
        if (stateKnown && stRow.state !== 'ready') {
          families.push({ family, checks: 0, mismatches: 0, ms: now() - f0, error: NOT_READY_SKIP(stRow), not_ready: true });
          if (progress) progress(snapshot());
          continue;
        }
        const c = compareFamily(family, by);
        for (const x of c.bad) bad.add(x);
        if (c.legacyDivergence !== undefined) legacyDivergence = c.legacyDivergence;
        pendingTotal += c.pending || 0;
        entry = { family, checks: c.checks, mismatches: c.bad.size, pending: c.pending || 0, ms: now() - f0, error: null, ...(c.samples && c.samples.length ? { samples: c.samples } : {}) };
      } catch (err) {
        // A timeout (or any failure) of one family is that family's error only: nothing is compared, nothing is stale.
        entry = { family, checks: 0, mismatches: 0, ms: now() - f0, error: String((err && err.message) || err).slice(0, 200) };
      }
      families.push(entry);
      if (progress) progress(snapshot());
    }
    const result = snapshot();
    // Scheduler triad (VULCAN 2026-12-01): an org that is never ready would be skipped on every run forever and parity
    // would never look at it. When every family of this run was skipped as not ready, count the org's consecutive
    // earlier runs with the same shape (the stored families carry not_ready); at STUCK_RUNS the run record and the
    // tick log say so, so a rebuild that never finishes is seen, not silently skipped.
    // "Skipped as not ready" = at least one family found the org not ready in its snapshot (the legacy family reads no
    // state, so "every family" can never hold; a run that compared nothing but legacy is a skipped run).
    const notReadyRun = (fams) => Array.isArray(fams) && fams.some((f) => f && f.not_ready);
    if (notReadyRun(families)) {
      let streak = 1;
      for (const prev of recent(200)) {
        if (prev.org_id !== orgId || prev.run_id === runId) continue;
        if (notReadyRun(prev.families)) streak++;
        else break;
      }
      result.not_ready_runs = streak;
      if (streak >= STUCK_RUNS) {
        result.action = 'stuck_not_ready';
        log(`[ConvSummary] parity org=${orgId} skipped as not ready for ${streak} consecutive runs (state ${result.org_state || 'unknown'}, generation ${result.generation == null ? 'unknown' : result.generation}): a rebuild that is not finishing, look at the backfill`);
      }
    }
    if (result.mismatches) {
      result.action = backfill.markStale(orgId, `parity ${runId}: ${result.mismatches} mismatches`) ? 'stale_rebuild_queued' : 'not_ready';
      log(`[ConvSummary] parity mismatch org=${orgId}: ${result.mismatches} (${result.mismatch_corrs.join(', ')}); ${result.action}`);
      try { onStale(orgId); } catch { /* ignore */ }
    }
    return result;
  }

  let active = null; // the pass in progress: { run_id, started_at, orgs_done, orgs_total }

  // One pass, serial (one snapshot at a time). -> { run_id, results }. Each org row is written after its first family
  // and updated after each further one, so a long org shows its progress in recent().
  async function run({ orgs = null, runId = randomUUID(), onProgress = () => {} } = {}) {
    const list = Array.isArray(orgs) ? orgs : sample();
    const results = [];
    const yieldFn = yieldFactory();
    onProgress({ orgs_done: 0, orgs_total: list.length });
    for (const orgId of list) {
      const state = { rowId: null };
      let r;
      try { r = await checkOrg(orgId, runId, { yieldFn, progress: (p) => recordProgress(state, p) }); } catch (err) {
        r = { run_id: runId, at: now(), org_id: orgId, checks: 0, mismatches: 0, mismatch_corrs: [], legacy_divergence: null, ms: null, action: null, error: String(err.message || err).slice(0, 300), families: [] };
      }
      results.push(r);
      if (state.rowId != null) recordProgress(state, r);
      else if (store && typeof store.recordParity === 'function') { try { store.recordParity(r); } catch { /* never breaks the run */ } }
      onProgress({ orgs_done: results.length, orgs_total: list.length });
    }
    return { run_id: runId, results };
  }

  // Start a pass unless one is running. -> { started: true, run_id, done } | { started: false, running }
  function start({ orgs = null } = {}) {
    if (active) return { started: false, running: { ...active } };
    const runId = randomUUID();
    const list = Array.isArray(orgs) ? orgs : sample();
    active = { run_id: runId, started_at: now(), orgs_done: 0, orgs_total: list.length };
    const me = active;
    const done = Promise.resolve()
      .then(() => runJob(() => run({ orgs: list, runId, onProgress: (p) => { me.orgs_done = p.orgs_done; me.orgs_total = p.orgs_total; } })))
      .finally(() => { if (active === me) active = null; });
    return { started: true, run_id: runId, done };
  }

  function running() { return active ? { ...active } : null; }

  function recent(limit = 50) {
    if (!store || typeof store.recentParityAllOrgs !== 'function') return [];
    try { return store.recentParityAllOrgs(limit); } catch { return []; }
  }

  return { run, start, running, recent, sample, checkOrg };
}

module.exports = { cutAt, CORR_PICK_AT_SQL, CORR_PICK_LO_SQL, CORR_PICK_HI_SQL, createConvSummaryParity, compareRows, FAMILY_KEYS, PARITY_FAMILIES, CORR_SAMPLE_FAMILY, BIG_ORG_SKIP };
