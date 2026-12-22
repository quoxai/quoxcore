'use strict';
/**
 * CLI-QUOXON-13 (Tier B plan 1, "one decision queue"): ONE read model of everything waiting for a person, built from the
 * stores that already own each kind (nothing is migrated, nothing new is stored):
 *   apv:<inbox item>   an approval card          (auth inbox_items, kind approval)
 *   dec:<inbox item>   a quox ask decision       (auth inbox_items, kind question + payload.type decision)
 *   run:<run request>  a command someone asks you to run (collector dev_slot_run_requests)
 *   prm:<session key>  a session stuck on a permission prompt   (kind defined, fed in a later phase)
 *   wake:<slot>        a slot that has not replied (TUI-local)  (kind defined, fed in a later phase)
 *   call:<call sid>    a call-me wait still ringing or missed   (kind defined, fed in a later phase)
 * Items are ordered oldest first (opening order) and numbered 1..N once over the WHOLE list, so a filtered view keeps
 * the numbers a person saw. Each source reports coverage: 'ok', 'error:<msg>' or 'absent'. A source that could not be
 * read is never an empty list: allClear() is true only when every source that was read said ok and nothing is waiting.
 * This module only shapes what the servers returned: it decides nothing and re-implements no gate (step-up, PIN,
 * self-approval and org checks stay on the server). Callers exclude the person's OWN requests before calling
 * (cli/lib/quoxon/waiting.js approvalsForMe and pendingRunsForMe); run rows that are not pending or have expired are
 * dropped here as well, so a stale row can never be offered.
 *
 * Shared by the CLI (`quox waiting`) and, later, the collector: the canonical copy is services/shared/waitingQueue.cjs
 * and cli/lib/quoxon/waitingQueue.cjs is a byte-identical copy (the CLI package cannot reach services/; a drift test
 * pins them). Pure, no dependencies, CommonJS so the collector can require() it and the ESM CLI can import it.
 */

const KINDS = Object.freeze(['apv', 'dec', 'run', 'prm', 'wake', 'call']);
/** Which coverage source feeds which kinds. wake is local to one window, so it has no server coverage line. */
const SOURCES = Object.freeze({ approvals: ['apv', 'dec'], runs: ['run'], prompts: ['prm'], calls: ['call'] });
/**
 * Optional sources: given = a coverage line of their own, not given = no line (they are not part of every reader).
 * owner_queue: the run requests sent to a slot nobody holds, which only an org owner may read (VULCAN: a skipped read
 * is recorded as 'not_checked:<reason>', never folded silently into runs ok).
 */
const OPTIONAL_SOURCES = Object.freeze({ owner_queue: { key: 'ownerQueue', kinds: ['run'] } });
const KIND_LABEL = Object.freeze({ apv: 'approval', dec: 'decision', run: 'run request', prm: 'permission prompt', wake: 'no reply', call: 'call' });
const SOURCE_LABEL = Object.freeze({ approvals: 'approvals', runs: 'run requests', prompts: 'permission prompts', calls: 'calls', owner_queue: 'owner queue' });

const str = (v) => (v == null ? null : String(v));
const oneLine = (v, max = 160) => {
  const s = v == null ? '' : String(v).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
function payloadOf(it) {
  if (it && it.payload && typeof it.payload === 'object') return it.payload;
  if (it && typeof it.payload_json === 'string') { try { const p = JSON.parse(it.payload_json); return p && typeof p === 'object' ? p : {}; } catch { return {}; } }
  return {};
}
const timeOf = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };

/** One inbox approval or decision row (the item from GET /api/orgs/:org/approvals/open) as a WaitingItem without n. */
function fromApproval(it, { org = null } = {}) {
  if (!it || it.id == null || it.id === '') return null;
  const p = payloadOf(it);
  const decision = p.type === 'decision';
  const kind = decision ? 'dec' : 'apv';
  const c = p.approval_context || {};
  const rb = c.requested_by || {};
  const who = p.session || p.agent || rb.agent_label || rb.caller?.name || rb.session_label || c.source_label || it.created_by_name || it.created_by || null;
  const options = decision && Array.isArray(p.options) ? p.options.filter((o) => o && o.key != null).map((o) => ({ key: String(o.key), label: oneLine(o.label, 80) })) : [];
  const native = String(it.id);
  return {
    id: `${kind}:${native}`, kind, native_id: native, n: null,
    title: oneLine(it.title || p.title || (decision ? 'A decision' : 'An approval')),
    who: str(who),
    where: { org: str(it.org_id || org), slot: str(p.slot || null), session: str(p.session || null) },
    created_at: str(it.created_at), expires_at: str(it.due_at || p.expires_at || null),
    privileged: p.privileged === true || c.privileged === true,
    needs: { pin: c.risk === 'high' || p.high_risk === true, step_up: p.privileged === true || c.privileged === true, org_switch: false, terminal: false },
    resolve: decision
      ? { keys: options.map((o) => o.key), options, recommend: p.recommend != null ? String(p.recommend) : null, cli: null, slash: '/approvals' }
      : { keys: ['y', 'n'], cli: `quox approvals approve ${native}`, deny_cli: `quox approvals deny ${native}`, slash: '/approvals' },
    source: 'auth',
  };
}

/** One run-request row (GET /api/v1/run-requests, or /pending for an org owner) as a WaitingItem without n. */
function fromRun(r, { org = null, now = Date.now() } = {}) {
  if (!r || !r.id || r.status !== 'pending') return null;
  const exp = timeOf(r.expires_at);
  if (exp != null && exp <= now) return null; // expired on the clock even if the server has not swept it yet
  const owner = r.owner_queue === true;
  const native = String(r.id);
  return {
    id: `run:${native}`, kind: 'run', native_id: native, n: null,
    title: oneLine(r.why || r.cmd || 'A command to run'),
    who: str(r.requester_label || r.requester_identity || null),
    where: { org: str(r.org_id || org), slot: str(r.slot_name || null), session: str(r.room_session || r.session || null) },
    created_at: str(r.created_at), expires_at: str(r.expires_at || null),
    privileged: owner,
    needs: { pin: owner, step_up: owner, org_switch: false, terminal: true },
    cmd: typeof r.cmd === 'string' ? r.cmd : null,
    resolve: { keys: ['y', 'n'], cli: owner ? `quox run-request decide ${native} y` : null, deny_cli: owner ? `quox run-request decide ${native} n` : null, slash: '/run' },
    source: 'collector',
  };
}

/** A local or later-phase item already in WaitingItem shape (prm / wake / call). Only the id and kind are checked. */
function fromLocal(kind, x) {
  if (!x || x.native_id == null || x.native_id === '') return null;
  const native = String(x.native_id);
  return {
    id: `${kind}:${native}`, kind, native_id: native, n: null,
    title: oneLine(x.title || KIND_LABEL[kind]), who: str(x.who || null),
    where: { org: str(x.where?.org || null), slot: str(x.where?.slot || null), session: str(x.where?.session || null) },
    created_at: str(x.created_at || null), expires_at: str(x.expires_at || null), privileged: x.privileged === true,
    needs: { pin: false, step_up: false, org_switch: false, terminal: false, ...(x.needs || {}) },
    resolve: x.resolve || { keys: [], cli: null, slash: null },
    source: kind === 'wake' ? 'local' : (x.source || 'local'),
  };
}

/**
 * A source read: { rows: [...] } (or a bare array) = ok; { error } = error:<msg>; { notChecked: <reason> } =
 * not_checked:<reason> (deliberately not read, said with why); undefined/null = absent.
 */
function coverageOf(src) {
  if (src == null) return 'absent';
  if (Array.isArray(src)) return 'ok';
  if (src.notChecked != null && src.notChecked !== false && !(src.error != null && src.error !== false)) return `not_checked:${oneLine(src.notChecked, 120) || 'not read'}`;
  if (src.error != null && src.error !== false) return `error:${oneLine(src.error instanceof Error ? src.error.message : src.error, 120) || 'failed'}`;
  return Array.isArray(src.rows) ? 'ok' : 'error:unexpected response';
}
const rowsOf = (src) => (Array.isArray(src) ? src : src && Array.isArray(src.rows) ? src.rows : []);

/** Oldest first; an item with no readable time goes after every dated one; ties by id so the order never flips. */
function compareItems(a, b) {
  const ta = timeOf(a.created_at); const tb = timeOf(b.created_at);
  if (ta != null && tb != null && ta !== tb) return ta - tb;
  if (ta == null && tb != null) return 1;
  if (ta != null && tb == null) return -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Build the Waiting list. sources: { approvals, runs, prompts, calls, wakes } where each is a source read (see
 * coverageOf); wakes is a plain array (local). opts: { now, org }.
 * -> { items: WaitingItem[] numbered 1..N, coverage: { approvals, runs, prompts, calls } }
 */
function buildWaiting(sources = {}, { now = Date.now(), org = null } = {}) {
  const s = sources || {};
  const coverage = {};
  for (const k of Object.keys(SOURCES)) coverage[k] = coverageOf(s[k]);
  for (const [k, o] of Object.entries(OPTIONAL_SOURCES)) if (s[o.key] != null) coverage[k] = coverageOf(s[o.key]);
  const items = [];
  const seen = new Set();
  const add = (it) => { if (it && !seen.has(it.id)) { seen.add(it.id); items.push(it); } };
  if (coverage.approvals === 'ok') for (const r of rowsOf(s.approvals)) add(fromApproval(r, { org }));
  if (coverage.runs === 'ok') for (const r of rowsOf(s.runs)) add(fromRun(r, { org, now }));
  if (coverage.owner_queue === 'ok') for (const r of rowsOf(s.ownerQueue)) add(fromRun(r && { ...r, owner_queue: true }, { org, now }));
  if (coverage.prompts === 'ok') for (const r of rowsOf(s.prompts)) add(fromLocal('prm', r));
  if (coverage.calls === 'ok') for (const r of rowsOf(s.calls)) add(fromLocal('call', r));
  for (const r of Array.isArray(s.wakes) ? s.wakes : []) add(fromLocal('wake', r));
  items.sort(compareItems);
  items.forEach((it, i) => { it.n = i + 1; });
  return { items, coverage };
}

/** Parse a --kind list ("apv,dec" or ["run"]). Unknown kinds throw, so a typo never reads as "nothing waiting". */
function parseKinds(list) {
  if (list == null || list === '') return null;
  const parts = (Array.isArray(list) ? list : String(list).split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  const bad = parts.filter((k) => !KINDS.includes(k));
  if (bad.length) { const e = new Error(`unknown kind ${bad.join(', ')}: use ${KINDS.join(', ')}`); e.code = 'bad_kind'; throw e; }
  return parts.length ? [...new Set(parts)] : null;
}

/** The list narrowed to some kinds. Numbers are kept (they belong to the whole list); coverage keeps only the sources of those kinds. */
function filterKinds(w, kinds) {
  if (!kinds || !kinds.length) return w;
  const want = new Set(kinds);
  const coverage = {};
  for (const [src, ks] of Object.entries(SOURCES)) if (ks.some((k) => want.has(k)) && w.coverage[src] !== undefined) coverage[src] = w.coverage[src];
  for (const [src, o] of Object.entries(OPTIONAL_SOURCES)) if (o.kinds.some((k) => want.has(k)) && w.coverage[src] !== undefined) coverage[src] = w.coverage[src];
  return { items: w.items.filter((it) => want.has(it.kind)), coverage };
}

/** Sources that could not be read: [{ source, label, message }]. */
function coverageErrors(w) {
  return Object.entries(w.coverage || {}).filter(([, v]) => typeof v === 'string' && v.startsWith('error:')).map(([source, v]) => ({ source, label: SOURCE_LABEL[source] || source, message: v.slice(6) }));
}
/** Sources deliberately not read, with why: [{ source, label, reason }]. Not an error, but never hidden. */
function coverageNotChecked(w) {
  return Object.entries(w.coverage || {}).filter(([, v]) => typeof v === 'string' && v.startsWith('not_checked:')).map(([source, v]) => ({ source, label: SOURCE_LABEL[source] || source, reason: v.slice(12) }));
}
/** Sources that were read and answered: their labels. */
const checkedSources = (w) => Object.entries(w.coverage || {}).filter(([, v]) => v === 'ok').map(([k]) => SOURCE_LABEL[k] || k);

/** True only when nothing is waiting AND every source read said ok and at least one was read. An error is never an all-clear. */
function allClear(w) {
  return Boolean(w) && w.items.length === 0 && coverageErrors(w).length === 0 && checkedSources(w).length > 0;
}

/** Resolve a typed id ("run:slotmsg_x") or a display number ("2") against a list. -> the item or null. */
function findItem(w, ref) {
  const r = String(ref == null ? '' : ref).trim();
  if (!r) return null;
  if (/^\d+$/.test(r)) { const n = Number(r); return w.items.find((it) => it.n === n) || null; }
  return w.items.find((it) => it.id === r) || null;
}

module.exports = {
  KINDS, SOURCES, OPTIONAL_SOURCES, KIND_LABEL, SOURCE_LABEL,
  buildWaiting, fromApproval, fromRun, parseKinds, filterKinds, coverageErrors, coverageNotChecked, checkedSources, allClear, findItem, compareItems,
};
