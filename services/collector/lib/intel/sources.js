'use strict';

/**
 * QINTEL-INTEL phase 2: watched sources and on-demand refresh (owner card 01M9XEHRR4VYBACE82R4ZDABMW, option a:
 * intel may fetch competitors' public pricing pages through the governed web reader, keeping a saved copy as
 * evidence).
 *
 * A watched source is a page a PERSON (or agent) added for one target and one catalogued variable, optionally with an
 * anchor (literal page text the value follows). refreshTarget reads every live source of a target through the SAME
 * governed reader `quox research` uses (lib/webResearch.js webRead: egress guard on every hop, DNS pinning, size and
 * type caps, a quox.research.read envelope), records the read as a research_reads row (lib/researchProvenance.js
 * recordRead, the row `quox research` cites), keeps the page text it read as an intel_snapshots row (the saved copy,
 * with the read's content hash; the page text itself is kept once per distinct version, and only the newest
 * MAX_COPIES_PER_SOURCE versions per source keep it), extracts the value (lib/intel/extract.js), and appends an observation citing the
 * research_read. When the value differs from the newest earlier live value, an intel_changes row is appended.
 *
 * The egress gate is the org's trusted research list (RESEARCH_TRUSTED_DOMAINS, `quox research domains add`), the
 * allowlist web_read already uses; it is checked when a source is added and again on every read. A URL it refuses
 * is a refusal with the reason, never an empty result. Nothing here is a fetcher of its own.
 *
 * Every table is org-scoped and append-only (store.js schema); a source is removed by appending a removal row.
 */

const I = require('./store.js');
const { extractValue } = require('./extract.js');
const provenance = require('../researchProvenance.js');

const { requireCtx, str, newId, witness, liveSql, targetRow, assertNotWithdrawn, actorOf, iso, catalogueRow, isPersonAdmin } = I._h;
const { IntelError } = I;
const MAX_SOURCES_PER_TARGET = 20;
/** Distinct page versions per source whose text is kept; older text is pruned, its snapshot row and citation stay. */
const MAX_COPIES_PER_SOURCE = 10;
const READ_MAX_CHARS = 50000;
const REFUSED_READ = new Set(['unsourced_url', 'blocked_host', 'invalid_url', 'bad_redirect', 'too_many_redirects']);

const liveSource = (alias) => `NOT EXISTS (SELECT 1 FROM intel_source_removals r WHERE r.org_id = ${alias}.org_id AND r.source_id = ${alias}.id)`;

function hostOfUrl(u) { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } }

/** The trusted-list gate: { ok } or { ok: false, error, reason } naming the host and the verb that adds it. */
function gate(url, trusted) {
  if (provenance.isTrustedResearchUrl(url, trusted)) return { ok: true };
  const host = hostOfUrl(url).replace(/^www\./, '');
  return {
    ok: false,
    error: 'not_on_trusted_list',
    reason: `${host || url} is not on your org's trusted research list, so it was not read; an org admin can add it with: quox research domains add ${host || '<host>'}`,
  };
}

function checkUrl(raw) {
  const url = str(raw, 'url', 2048, { required: true });
  let u;
  try { u = new URL(url); } catch { u = null; }
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) throw new IntelError('invalid_input', 400, 'url must be an http(s) url');
  if (u.username || u.password) throw new IntelError('invalid_input', 400, 'url must not carry a user name or password');
  u.hash = '';
  return u.toString();
}

const sourceView = (r, last) => ({
  id: r.id, target_id: r.target_id, url: r.url, variable: r.variable, anchor: r.anchor,
  created_by_kind: r.created_by_kind, created_by: r.created_by, created_at: iso(r.created_at),
  last_snapshot: last ? { id: last.id, research_read_id: last.research_read_id, content_hash: last.content_hash, fetched_at: last.fetched_at } : null,
});

function sourceRow(db, ctx, id) {
  const r = db.prepare('SELECT * FROM intel_sources WHERE org_id = ? AND id = ?').get(ctx.orgId, String(id || ''));
  if (!r) throw new IntelError('not_found', 404, 'no such watched source');
  return r;
}

/** Watch one page for one catalogued variable of one target. trusted is the org's trusted research list (null = default). */
function addSource(db, ctx, targetId, input, { trusted = null, now = Date.now() } = {}) {
  requireCtx(ctx);
  const body = input || {};
  const t = targetRow(db, ctx, targetId);
  assertNotWithdrawn(db, ctx, 'target', t.id);
  const url = checkUrl(body.url);
  const variable = str(body.variable, 'variable', 120, { required: true });
  const anchor = str(body.anchor, 'anchor', 200);
  const def = catalogueRow(db, ctx, variable);
  if (!def) throw new IntelError('undefined_variable', 422, `${variable} is not in your variable catalogue; define it first with quox intel variable define ${variable} --type <type>`, { variable });
  const g = gate(url, trusted);
  if (!g.ok) throw new IntelError(g.error, 422, g.reason, { url });
  const id = newId('src');
  db.transaction(() => {
    const dup = db.prepare(`SELECT id FROM intel_sources s WHERE s.org_id = ? AND s.target_id = ? AND s.url = ? AND s.variable = ? AND ${liveSource('s')}`).get(ctx.orgId, t.id, url, variable);
    if (dup) throw new IntelError('already_watched', 409, `that page is already watched for ${variable} on this target (${dup.id})`, { source_id: dup.id });
    const n = db.prepare(`SELECT COUNT(*) AS n FROM intel_sources s WHERE s.org_id = ? AND s.target_id = ? AND ${liveSource('s')}`).get(ctx.orgId, t.id).n;
    if (n >= MAX_SOURCES_PER_TARGET) throw new IntelError('too_many_sources', 409, `a target watches at most ${MAX_SOURCES_PER_TARGET} sources; remove one first`);
    db.prepare('INSERT INTO intel_sources (org_id, id, target_id, url, variable, anchor, created_by_kind, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.orgId, id, t.id, url, variable, anchor, ctx.actorKind, actorOf(ctx), now);
  }).immediate();
  witness(ctx, 'quox.intel.source.add', { target_id: t.id, source_id: id });
  return sourceView(sourceRow(db, ctx, id), null);
}

function lastSnapshot(db, ctx, sourceId) {
  return db.prepare('SELECT id, research_read_id, content_hash, fetched_at FROM intel_snapshots WHERE org_id = ? AND source_id = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1').get(ctx.orgId, sourceId) || null;
}

/** The org's live watched sources, or one target's. */
function listSources(db, ctx, { targetId } = {}) {
  requireCtx(ctx);
  if (targetId !== undefined) targetRow(db, ctx, targetId);
  const rows = targetId !== undefined
    ? db.prepare(`SELECT * FROM intel_sources s WHERE s.org_id = ? AND s.target_id = ? AND ${liveSource('s')} ORDER BY s.created_at, s.rowid`).all(ctx.orgId, targetId)
    : db.prepare(`SELECT * FROM intel_sources s WHERE s.org_id = ? AND ${liveSource('s')} ORDER BY s.created_at, s.rowid LIMIT 500`).all(ctx.orgId);
  return rows.map((r) => sourceView(r, lastSnapshot(db, ctx, r.id)));
}

/** Stop watching a source: appends a removal row (the source, its snapshots and observations are kept). Only whoever
 *  added it, or a person whose live role is owner or admin (ctx.role, set by the route). */
function removeSource(db, ctx, sourceId, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const s = sourceRow(db, ctx, sourceId);
  const reason = str((input || {}).reason, 'reason', 2000, { required: true });
  const own = s.created_by_kind === ctx.actorKind && s.created_by === actorOf(ctx);
  if (!own && !isPersonAdmin(ctx)) throw new IntelError('not_your_record', 403, 'only the person or agent that added this source, or an org owner or admin, can remove it');
  const id = newId('srm');
  try {
    db.prepare('INSERT INTO intel_source_removals (org_id, id, source_id, reason, actor_kind, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.orgId, id, s.id, reason, ctx.actorKind, actorOf(ctx), now);
  } catch (err) {
    if (err && /UNIQUE/.test(String(err.message))) throw new IntelError('already_removed', 409, 'this source is already removed');
    throw err;
  }
  witness(ctx, 'quox.intel.source.remove', { target_id: s.target_id, source_id: s.id, removal_id: id, own });
  return { id, source_id: s.id, target_id: s.target_id, reason, removed_by_kind: ctx.actorKind, removed_by: actorOf(ctx), removed_at: iso(now) };
}

/**
 * Keep this read's page text as the source's newest version (once per distinct content hash), then drop the text of
 * versions past MAX_COPIES_PER_SOURCE, oldest last-seen first. Returns how many versions lost their text.
 */
function keepBody(db, ctx, sourceId, contentHash, content, now) {
  db.prepare(`INSERT INTO intel_snapshot_bodies (org_id, source_id, content_hash, content, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (org_id, source_id, content_hash) DO UPDATE SET last_seen_at = excluded.last_seen_at`).run(ctx.orgId, sourceId, contentHash, content, now, now);
  return db.prepare(`DELETE FROM intel_snapshot_bodies WHERE org_id = ? AND source_id = ? AND content_hash NOT IN (
    SELECT content_hash FROM intel_snapshot_bodies WHERE org_id = ? AND source_id = ? ORDER BY last_seen_at DESC, rowid DESC LIMIT ?)`)
    .run(ctx.orgId, sourceId, ctx.orgId, sourceId, MAX_COPIES_PER_SOURCE).changes;
}

/**
 * One saved copy: what the reader returned for that read, with its research_read id and content hash. A copy older
 * than the retention cap returns content null and content_pruned true; its research read and hash still cite it.
 */
function getSnapshot(db, ctx, id) {
  requireCtx(ctx);
  const r = db.prepare('SELECT * FROM intel_snapshots WHERE org_id = ? AND id = ?').get(ctx.orgId, String(id || ''));
  if (!r) throw new IntelError('not_found', 404, 'no such snapshot');
  // Copies saved before the cap, and reads recorded without a hash, carry their text on the row itself.
  const onRow = !!r.content || !r.content_hash;
  const body = onRow ? null : db.prepare('SELECT content FROM intel_snapshot_bodies WHERE org_id = ? AND source_id = ? AND content_hash = ?')
    .get(ctx.orgId, r.source_id, r.content_hash);
  const content = onRow ? r.content : (body ? body.content : null);
  return {
    id: r.id, source_id: r.source_id, target_id: r.target_id, research_read_id: r.research_read_id, url: r.url, final_url: r.final_url,
    title: r.title, content_hash: r.content_hash, truncated: !!r.truncated, envelope_id: r.envelope_id, fetched_at: r.fetched_at,
    recorded_by_kind: r.recorded_by_kind, recorded_by: r.recorded_by, recorded_at: iso(r.recorded_at), content, content_pruned: content === null, copies_kept: MAX_COPIES_PER_SOURCE,
  };
}

/** Change events, newest first: the org's, or one target's. */
function listChanges(db, ctx, { targetId } = {}) {
  requireCtx(ctx);
  if (targetId !== undefined) targetRow(db, ctx, targetId);
  const rows = targetId !== undefined
    ? db.prepare('SELECT * FROM intel_changes WHERE org_id = ? AND target_id = ? ORDER BY at DESC, rowid DESC LIMIT 500').all(ctx.orgId, targetId)
    : db.prepare('SELECT * FROM intel_changes WHERE org_id = ? ORDER BY at DESC, rowid DESC LIMIT 500').all(ctx.orgId);
  return rows.map((c) => ({
    id: c.id, target_id: c.target_id, variable: c.variable, source_id: c.source_id, snapshot_id: c.snapshot_id,
    from_state_id: c.from_state_id, to_state_id: c.to_state_id, from_value: c.from_value, to_value: c.to_value, at: iso(c.at),
  }));
}

function latestLiveState(db, ctx, targetId, variable) {
  return db.prepare(`SELECT s.id, s.value FROM intel_states s JOIN intel_variables v ON v.org_id = s.org_id AND v.id = s.variable_id
    WHERE s.org_id = ? AND s.target_id = ? AND v.name = ? AND ${liveSql('s', 'state')}
    ORDER BY s.observed_at DESC, s.recorded_at DESC, s.rowid DESC LIMIT 1`).get(ctx.orgId, targetId, variable) || null;
}

/**
 * Read every live source of one target now. deps: trusted (the org's trusted research list, null = default),
 * webRead (lib/webResearch.js webRead), webReadDeps (extra reader deps, tests only), recordRead (the research_reads
 * writer, lib/researchProvenance.js recordRead). Each source gets one result: recorded (first value), unchanged,
 * changed (with the change event), not_found (read and saved, no value on the page), refused (the gate or the
 * reader's egress guard said no, with the reason) or failed (with the reason). Nothing is ever observed without a
 * recorded research_read to cite.
 */
async function refreshTarget(db, ctx, targetId, deps = {}) {
  requireCtx(ctx);
  const t = targetRow(db, ctx, targetId);
  assertNotWithdrawn(db, ctx, 'target', t.id);
  const webRead = deps.webRead || require('../webResearch.js').webRead;
  const recordRead = deps.recordRead || provenance.recordRead;
  const trusted = deps.trusted || null;
  const sources = db.prepare(`SELECT * FROM intel_sources s WHERE s.org_id = ? AND s.target_id = ? AND ${liveSource('s')} ORDER BY s.created_at, s.rowid`).all(ctx.orgId, t.id);
  const results = [];
  let copiesPruned = 0;
  for (const src of sources) {
    const base = { source_id: src.id, url: src.url, variable: src.variable };
    const g = gate(src.url, trusted);
    if (!g.ok) { results.push({ ...base, status: 'refused', error: g.error, reason: g.reason }); continue; }
    const def = catalogueRow(db, ctx, src.variable);
    if (!def) { results.push({ ...base, status: 'failed', error: 'undefined_variable', reason: `${src.variable} is no longer in the variable catalogue` }); continue; }
    let rr = null;
    let rrError = null;
    let r;
    try {
      r = await webRead({ url: src.url, maxChars: READ_MAX_CHARS }, {
        orgId: ctx.orgId,
        deps: {
          ...(deps.webReadDeps || {}),
          agentId: 'intel-refresh',
          userId: ctx.userId || null,
          // The reader's own provenance hook: only the registered page, and only while it is on the trusted list.
          authorizeUrl: (u) => gate(u, trusted).ok,
          onReadRecord: (rec) => {
            try {
              rr = recordRead({ ...rec, orgId: ctx.orgId, conversationId: `intel-refresh:${src.id}`, agentId: 'intel-refresh', userId: ctx.userId || null });
            } catch (err) { rrError = err; }
          },
        },
      });
    } catch (err) {
      results.push({ ...base, status: 'failed', error: 'read_failed', reason: String((err && err.message) || err).slice(0, 200) });
      continue;
    }
    if (!r || r.success !== true) {
      const code = (r && r.error) || 'read_failed';
      results.push({ ...base, status: REFUSED_READ.has(code) ? 'refused' : 'failed', error: code, reason: String((r && (r.message || r.error)) || 'the page could not be read').slice(0, 300) });
      continue;
    }
    // The reader gates only the first url; a redirect that lands off the trusted list is refused here, before anything is kept.
    if (r.final_url && !gate(r.final_url, trusted).ok) {
      let host = ''; try { host = new URL(r.final_url).hostname; } catch { host = String(r.final_url).slice(0, 120); }
      results.push({ ...base, status: 'refused', error: 'redirect_off_trusted_list', reason: `${src.url} redirected to ${host}, which is not on your org's trusted research list, so nothing was kept; an org admin can add it with: quox research domains add ${host}` });
      continue;
    }
    if (!rr || !rr.id) {
      results.push({ ...base, status: 'failed', error: 'read_not_recorded', reason: `the page was read but the research read could not be recorded${rrError ? ` (${String(rrError.message || rrError).slice(0, 120)})` : ''}, so nothing was observed` });
      continue;
    }
    const content = String(r.content_markdown || '');
    const snapshotId = newId('snap');
    const now = Date.now();
    const contentHash = rr.content_hash || '';
    // The row records the read; the text goes to intel_snapshot_bodies, once per version, under the retention cap. A read
    // recorded without a content hash has no version key, so its text stays on its own row (never shared, never pruned).
    db.transaction(() => {
      db.prepare(`INSERT INTO intel_snapshots (org_id, id, source_id, target_id, research_read_id, url, final_url, title, content_hash, content, truncated, envelope_id, fetched_at, recorded_by_kind, recorded_by, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(ctx.orgId, snapshotId, src.id, t.id, rr.id, src.url, r.final_url || null, r.title || null, contentHash, contentHash ? '' : content, r.truncated ? 1 : 0,
          r.envelope_id || rr.envelope_id || null, r.fetched_at || rr.fetched_at || new Date().toISOString(), ctx.actorKind, actorOf(ctx), now);
      const pruned = contentHash ? keepBody(db, ctx, src.id, contentHash, content, now) : 0;
      if (pruned) {
        copiesPruned += pruned;
        witness(ctx, 'quox.intel.snapshot.prune', { target_id: t.id, source_id: src.id, copies_pruned: pruned, kept: MAX_COPIES_PER_SOURCE });
      }
    })();
    const cited = { ...base, research_read_id: rr.id, snapshot_id: snapshotId };
    const ex = extractValue(content, { type: def.type, currency: def.currency, anchor: src.anchor });
    if (!ex.found) { results.push({ ...cited, status: 'not_found', reason: ex.reason }); continue; }
    const prev = latestLiveState(db, ctx, t.id, src.variable);
    let state;
    try {
      state = I.observe(db, { ...ctx, verifiedRefs: new Set() }, t.id, {
        variable: src.variable, value: ex.value, observed_at: r.fetched_at, evidence: [{ kind: 'research_read', ref: rr.id }],
      });
    } catch (err) {
      results.push({ ...cited, status: 'failed', error: (err && err.code) || 'observe_failed', reason: String((err && err.message) || err).slice(0, 200) });
      continue;
    }
    const out = { ...cited, state_id: state.id, value: state.value, excerpt: ex.excerpt };
    if (prev && prev.value !== state.value) {
      const changeId = newId('chg');
      db.prepare(`INSERT INTO intel_changes (org_id, id, target_id, variable, source_id, snapshot_id, from_state_id, to_state_id, from_value, to_value, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(ctx.orgId, changeId, t.id, src.variable, src.id, snapshotId, prev.id, state.id, prev.value, state.value, Date.now());
      witness(ctx, 'quox.intel.change.detect', { target_id: t.id, change_id: changeId, source_id: src.id, state_id: state.id });
      results.push({ ...out, status: 'changed', previous_value: prev.value, change_id: changeId });
    } else {
      results.push({ ...out, status: prev ? 'unchanged' : 'recorded' });
    }
  }
  const counts = { recorded: 0, unchanged: 0, changed: 0, not_found: 0, refused: 0, failed: 0 };
  for (const x of results) counts[x.status] += 1;
  witness(ctx, 'quox.intel.refresh', { target_id: t.id, sources: results.length, ...counts, copies_pruned: copiesPruned });
  return { target_id: t.id, refreshed_at: new Date().toISOString(), sources: results.length, counts, copies_pruned: copiesPruned, results };
}

module.exports = { addSource, listSources, removeSource, getSnapshot, listChanges, refreshTarget, gate, MAX_SOURCES_PER_TARGET, MAX_COPIES_PER_SOURCE };
