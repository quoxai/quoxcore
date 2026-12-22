/**
 * oculus: QUOXIDENTITY AS-13 slice A (docs/OCULUS_AGENT_CONTRACT.md "Lane contract" b and c). Two reads for the OCULUS
 * lane, no model in either:
 *
 *   GET /api/v1/oculus/feed?since=<cursor>&limit=<n>   rows only: needs_owner, stall, answer, run_request
 *   GET /api/v1/oculus/held-slot[?session=<window>]    the slot this person's window holds, else route owner-decider
 *
 * Who may read, and AS WHOM (hard lines 5 and 7, the same rules lib/oculusGuard.js applies to the OCULUS tools):
 *   - a direct human login reads as that person; an OCULUS attach lease reads as its holder (holder_user_id from the
 *     signed attach token), never as the token subject;
 *   - the service key, a resident, an agent token with no lease, an agent-operated session, a qmcp token, a per-turn
 *     tool token and another agent's attach lease are refused before anything is read;
 *   - the org is the token's org only (a different org_id in the query is refused), and the person must be an active
 *     member of it, read live from auth (any failure refuses).
 *
 * Rows (each {id, kind, at, title, detail, source, ref}):
 *   needs_owner  open approval, override_required and question items in the person's OWN inbox queue (auth evaluates
 *                the queue as that user, so a member never sees the owner's)
 *   stall        LUCID session items that need the person, and LUCID session subjects that went quiet: the same
 *                situation the oculus lucid_situation tool reads. LUCID's situation is the org owner's view, so stall
 *                rows are for an owner only
 *   run_request  pending, unexpired run requests this person decides (held-slot decider), plus owner-decided ones for
 *                an owner (never their own)
 *   answer       a run request this person sent that has been decided (declined or ran)
 * A source that could not be read is listed in cannot_see, never shown as an empty queue.
 *
 * Cursor: opaque and monotonic ("oc1." + base64url of {t, ids}); since=<cursor> returns only rows newer than it,
 * oldest first, `limit` at a time with more=true while rows remain. since=start pages from the oldest row. With no
 * since, the page is the newest `limit` rows.
 */

'use strict';

const express = require('express');

const AGENT_ID = 'oculus';
const FEED_DEFAULT_LIMIT = 100;
const FEED_MAX_LIMIT = 500;
const NEEDS_OWNER_KINDS = new Set(['approval', 'override_required', 'question']);
const ANSWER_STATUSES = new Set(['declined', 'ran']);
const CURSOR_IDS_MAX = 500;

function refuse(res, status, code, error) {
  return res.status(status).json({ success: false, error_code: code, error });
}

/** -> { holder, identities } | { status, code, error } from VERIFIED request fields only (never the query or body). */
function callerOf(req) {
  if (req.service === true) return { status: 403, code: 'service_key', error: 'OCULUS reads are for a person (your own login or an OCULUS attach you hold), not a service key. Nothing was read.' };
  if (req.mcpToken) return { status: 403, code: 'unattached', error: 'OCULUS reads are for a person (your own login or an OCULUS attach you hold), not an MCP token. Nothing was read.' };
  const u = req.user;
  if (!u) return { status: 401, code: 'authentication_required', error: 'Sign in first.' };
  if (u.resident_host) return { status: 403, code: 'resident', error: 'OCULUS reads are for a person, not a resident agent. Nothing was read.' };
  if (u.attach_lease_id) {
    if (String(u.agent_id || '').toLowerCase() !== AGENT_ID) return { status: 403, code: 'not_oculus', error: 'This attach is for another agent; only an OCULUS attach reads the OCULUS feed. Nothing was read.' };
    if (!u.holder_user_id) return { status: 403, code: 'no_holder', error: 'This OCULUS attach names no person holding it. Attach it as yourself with `quox agent attach oculus`. Nothing was read.' };
    return { holder: String(u.holder_user_id), identities: [`user:${u.holder_user_id}`] };
  }
  if (u.agent_id || u.agent_ops || (u.actor_type && u.actor_type !== 'human') || u.turn_id) {
    return { status: 403, code: 'unattached', error: 'OCULUS reads are for a person: your own login, or an OCULUS attach you hold (`quox agent attach oculus`). Nothing was read.' };
  }
  if (!u.id) return { status: 401, code: 'authentication_required', error: 'Sign in first.' };
  return { holder: String(u.id), identities: [u.email, `user:${u.id}`].filter((x) => typeof x === 'string' && x) };
}

/** The gate both routes share: who, which org, and the person's live role. Sets req.oculusReader. */
function readerGate(deps) {
  return async (req, res, next) => {
    const c = callerOf(req);
    if (c.code) return refuse(res, c.status, c.code, c.error);
    const orgId = req.user && (req.user.org_id || req.user.orgId);
    if (!orgId) return refuse(res, 403, 'no_org', 'This login names no organisation. Nothing was read.');
    const asked = req.query.org_id;
    if (asked !== undefined && String(asked) !== String(orgId)) return refuse(res, 403, 'cross_org', 'OCULUS reads only your own organisation. Nothing was read.');
    let m;
    try { m = await deps.memberRole(orgId, c.holder); } catch (err) {
      return refuse(res, 503, 'holder_unverified', `Could not confirm your membership of this organisation (${err && err.message ? err.message : 'auth did not answer'}). Nothing was read; try again.`);
    }
    if (!m || m.active !== true || !m.role) return refuse(res, 403, 'holder_not_member', 'You are not an active member of this organisation. Nothing was read.');
    req.oculusReader = { orgId: String(orgId), holder: c.holder, identities: c.identities, role: String(m.role).toLowerCase() };
    return next();
  };
}

// ---------------------------------------------------------------- time + cursor
/** epoch ms from an ISO string, a SQLite UTC "YYYY-MM-DD HH:MM:SS" string, or a number; NaN when none. */
function toMs(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string' || !v) return NaN;
  const s = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v) ? `${v.replace(' ', 'T')}Z` : v;
  return Date.parse(s);
}

function encodeCursor(t, ids) {
  return `oc1.${Buffer.from(JSON.stringify({ t, ids: ids.slice(-CURSOR_IDS_MAX) }), 'utf8').toString('base64url')}`;
}
/** -> { t, ids } | null (malformed). 'start' = before every row. */
function decodeCursor(s) {
  if (s === 'start') return { t: -Infinity, ids: [] };
  if (typeof s !== 'string' || !s.startsWith('oc1.')) return null;
  try {
    const o = JSON.parse(Buffer.from(s.slice(4), 'base64url').toString('utf8'));
    if (!o || !Number.isFinite(o.t) || !Array.isArray(o.ids) || !o.ids.every((x) => typeof x === 'string')) return null;
    return { t: o.t, ids: o.ids };
  } catch { return null; }
}

// ---------------------------------------------------------------- rows
const clip = (s, n) => { const t = s == null ? '' : String(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
function row(kind, id, atMs, title, detail, source, ref) {
  return { id, kind, at: new Date(atMs).toISOString(), title: clip(title, 300), detail: clip(detail, 600), source, ref: String(ref) };
}

function needsOwnerRows(items) {
  const out = [];
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || !NEEDS_OWNER_KINDS.has(String(it.kind)) || (it.status && it.status !== 'open')) continue;
    const at = toMs(it.created_at);
    if (!Number.isFinite(at)) continue;
    out.push(row('needs_owner', `needs_owner:${it.id}`, at, it.title || `${it.kind} waiting on you`, it.excerpt || '', 'inbox', it.id));
  }
  return out;
}

// quox#2222 (owner 2026-12-14): an older session hook still posts every Claude Code Notification as waiting, including
// "Claude Code login successful" after /login. A finished notice is not a stall (the CLI twin: lucid.js isFinishedNotice).
const FINISHED_NOTICE = /\blog(?:in|ged in)\s+(?:was\s+)?successful(?:ly)?\b|\blogged in successfully\b/i;

function stallRows(situation) {
  const s = situation && situation.situation ? situation.situation : situation;
  const out = [];
  for (const it of (s && Array.isArray(s.needs_you) ? s.needs_you : [])) {
    const ref = String(it.ref || it.subject || '');
    const at = toMs(it.since);
    if (!ref.startsWith('session:') || !Number.isFinite(at)) continue;
    if (FINISHED_NOTICE.test(String((it.L1 && it.L1.what) || it.ask || ''))) continue;
    out.push(row('stall', `stall:${ref}:${at}`, at, it.L0 || it.summary || ref, (it.L1 && it.L1.what) || it.summary || '', 'lucid', ref));
  }
  const stale = s && s.cannot_see && Array.isArray(s.cannot_see.stale) ? s.cannot_see.stale : [];
  for (const it of stale) {
    const ref = String(it.subject || '');
    const at = toMs(it.last_heard);
    if (!ref.startsWith('session:') || !Number.isFinite(at)) continue;
    out.push(row('stall', `stall:${ref}:quiet:${at}`, at, it.summary || `${ref} stopped reporting`, 'stopped reporting', 'lucid', ref));
  }
  return out;
}

function runRows(list, reader, now) {
  const ids = new Set(reader.identities);
  const out = [];
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || r.org_id !== reader.orgId) continue;
    const mineToDecide = r.decider_identity ? ids.has(r.decider_identity)
      : (r.decider_role === 'owner' && reader.role === 'owner' && r.requester_user_id !== reader.holder);
    const pending = r.status === 'pending' && toMs(r.expires_at) > now;
    if (pending && mineToDecide) {
      const at = toMs(r.created_at);
      if (Number.isFinite(at)) {
        out.push(row('run_request', `run_request:${r.id}`, at,
          `${r.requester_label || r.requester_identity || 'A session'} asks to run a command in ${r.slot_name}`,
          `${r.cmd}${r.why ? ` (${r.why})` : ''}`, 'run_request', r.id));
      }
      continue;
    }
    const mineAsked = ids.has(r.requester_identity) || (r.requester_user_id && r.requester_user_id === reader.holder);
    if (mineAsked && ANSWER_STATUSES.has(r.status)) {
      const at = toMs(r.finished_at || r.decided_at);
      if (!Number.isFinite(at)) continue;
      const ran = r.status === 'ran';
      out.push(row('answer', `answer:${r.id}:${r.status}`, at,
        `Your run request in ${r.slot_name} was ${ran ? 'run' : 'declined'}`,
        ran ? `exit ${r.exit_code == null ? 'unknown' : r.exit_code}: ${r.ran_cmd || r.cmd}` : r.cmd, 'run_request', r.id));
    }
  }
  return out;
}

function byTime(a, b) {
  const d = Date.parse(a.at) - Date.parse(b.at);
  return d !== 0 ? d : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** -> { rows, cursor, more } for one page. `since` is a decoded cursor or null. */
function page(all, since, sinceRaw, limit) {
  const sorted = [...all].sort(byTime);
  let pick;
  let more = false;
  if (since) {
    const seen = new Set(since.ids);
    const newer = sorted.filter((r) => { const t = Date.parse(r.at); return t > since.t || (t === since.t && !seen.has(r.id)); });
    pick = newer.slice(0, limit);
    more = newer.length > limit;
  } else {
    pick = sorted.slice(-limit);
  }
  if (!pick.length) {
    const keep = since && Number.isFinite(since.t) ? sinceRaw : encodeCursor(0, []);
    return { rows: [], cursor: keep, more: false };
  }
  const lastT = Date.parse(pick[pick.length - 1].at);
  const atLast = pick.filter((r) => Date.parse(r.at) === lastT).map((r) => r.id);
  const carried = since && since.t === lastT ? since.ids : [];
  return { rows: pick, cursor: encodeCursor(lastT, [...new Set([...carried, ...atLast])]), more };
}

// ---------------------------------------------------------------- default sources (the running collector)
function defaultDeps({ listSlots, runRequests } = {}) {
  return {
    memberRole: (orgId, userId) => require('../lib/orgOwnerLookup.js').memberRole(orgId, userId),
    inboxQueue: async ({ orgId, userId }) => {
      const { HITL_TRIAGE_TOOLS } = require('../lib/hitlTriageTools.js');
      const r = await HITL_TRIAGE_TOOLS.hitl_queue.execute({ status: 'open', sort: 'newest', limit: 200 }, { orgId, userId, agentId: AGENT_ID });
      if (!r || r.success !== true) throw new Error((r && r.error) || 'the inbox queue did not answer');
      return r.items || [];
    },
    situation: (orgId) => require('../lib/lucid/routes.js').situationFor(orgId, { viewer: 'owner', surface: 'oculus-feed', advance: false }),
    runRequests: runRequests || (() => { throw new Error('run requests are not wired'); }),
    listSlots: listSlots || (() => { throw new Error('slots are not wired'); }),
    now: () => Date.now(),
  };
}

function createOculusRouter({ deps, listSlots, runRequests } = {}) {
  const d = deps || defaultDeps({ listSlots, runRequests });
  const router = express.Router();
  router.use(readerGate(d));

  router.get('/feed', async (req, res) => {
    const reader = req.oculusReader;
    let limit = FEED_DEFAULT_LIMIT;
    if (req.query.limit !== undefined) {
      limit = Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > FEED_MAX_LIMIT) return refuse(res, 400, 'invalid_limit', `limit must be a whole number from 1 to ${FEED_MAX_LIMIT}.`);
    }
    let since = null;
    if (req.query.since !== undefined && req.query.since !== '') {
      since = decodeCursor(String(req.query.since));
      if (!since) return refuse(res, 400, 'invalid_cursor', 'since must be a cursor this feed returned (or start).');
    }
    const now = d.now();
    const rows = [];
    const cannotSee = [];
    try { rows.push(...needsOwnerRows(await d.inboxQueue({ orgId: reader.orgId, userId: reader.holder }))); } catch (err) {
      cannotSee.push({ source: 'inbox', error: err && err.message ? err.message : 'the inbox queue did not answer' });
    }
    if (reader.role === 'owner') {
      try { rows.push(...stallRows(await d.situation(reader.orgId))); } catch (err) {
        cannotSee.push({ source: 'lucid', error: err && err.message ? err.message : 'LUCID did not answer' });
      }
    }
    try { rows.push(...runRows(await d.runRequests({ orgId: reader.orgId }), reader, now)); } catch (err) {
      cannotSee.push({ source: 'run_requests', error: err && err.message ? err.message : 'run requests could not be read' });
    }
    const p = page(rows, since, req.query.since, limit);
    return res.json({ success: true, rows: p.rows, cursor: p.cursor, more: p.more, cannot_see: cannotSee, ...(reader.role === 'owner' ? {} : { note: 'Stall rows come from LUCID, the org owner\'s view, so they are shown to an owner only.' }) });
  });

  router.get('/held-slot', async (req, res) => {
    const reader = req.oculusReader;
    const session = typeof req.query.session === 'string' && req.query.session ? req.query.session : null;
    let list;
    try { list = await d.listSlots({ orgId: reader.orgId }); } catch (err) {
      return refuse(res, 503, 'slots_unavailable', `Slots could not be read (${err && err.message ? err.message : 'no answer'}); nothing is known about your held slot.`);
    }
    const ids = new Set(reader.identities);
    const held = (Array.isArray(list) ? list : [])
      .filter((s) => s && s.org_id === reader.orgId && s.state === 'held' && s.holder_session && ids.has(s.holder_identity) && (!session || s.holder_session === session))
      .sort((a, b) => (toMs(b.last_heartbeat_at) || 0) - (toMs(a.last_heartbeat_at) || 0));
    if (!held.length) return res.json({ success: true, slot: null, route: 'owner-decider', also_held: [] });
    const s = held[0];
    return res.json({
      success: true, route: 'slot',
      slot: { name: s.name, holder_session: s.holder_session, checked_out_at: s.checked_out_at || null, last_heartbeat_at: s.last_heartbeat_at || null },
      also_held: held.slice(1).map((x) => x.name),
    });
  });

  return router;
}

module.exports = { createOculusRouter, _callerOf: callerOf, _decodeCursor: decodeCursor, _encodeCursor: encodeCursor, _stallRows: stallRows };
