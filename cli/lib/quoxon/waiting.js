// QUOXON (transcript review 2026-11-14, HIGH fp b6148859798b): ONE source of truth for "what is waiting for you".
// The divider (approvalsIndicator), the do not disturb footer (NotifyBar dndCount), /waiting and the restart line
// ("Still waiting for you") all read this tally, so no two of them can disagree about the same state.
import { raisedByMe } from './events.js';

/**
 * Pure (AS-24, owner transcript HIGH fp b9535716242e: "✔ nothing waiting" beside "⏸ approval Restart the voice
 * bridge"): THE approvals waiting for this person, from one approvals read. Ones you raised wait on someone else and
 * ones the server refused as yours (self_approval_refused) are not yours to answer, so no indicator counts them.
 * Every approval count (the divider, the roster's approval row(s), the notify line, /approvals, /waiting, the restart
 * line) reads this one selector. `items` not a list (no read yet): null, never a false 0.
 */
export function approvalsForMe(items, { userId = null, selfIds = null } = {}) {
  if (!Array.isArray(items)) return null;
  const self = selfIds instanceof Set ? selfIds : new Set(Array.isArray(selfIds) ? selfIds : []);
  return items.filter((it) => it && !raisedByMe(it, userId) && !self.has(it.id) && !notYoursToDecide(it, userId)); // the same test the poll always used (an id of 0 is still an item)
}

// NOT-YOURS-TO-DECIDE (quox#2225, HIGH 2026-12-14): the auth server lets ONLY a promise's principal decide its transition
// card (services/auth/lib/principalOnlyDecide.js); anyone else's y is refused. The same test here, so such a card is never
// offered, counted or auto-opened for someone who cannot decide it. The server's own can_decide:false wins when present.
const PRINCIPAL_ONLY_TOOLS = new Set(['commitments_request_transition']);
export const NOT_YOURS_PROMISE = 'Not yours to decide: only the person who made this promise can close it; it is theirs to approve or deny.';

/** Pure: a reason string when `userId` cannot decide this card, else null. Never guesses without a user id. */
export function notYoursToDecide(it, userId) {
  if (!it) return null;
  if (it.can_decide === false) return `Not yours to decide${it.cannot_decide_reason ? `: ${it.cannot_decide_reason}` : '.'}`;
  const p = it.payload || {};
  const type = it.__payloadType || p.type;
  const principal = typeof p.principal_user_id === 'string' ? p.principal_user_id : '';
  if (type === 'native_tool_approval' && PRINCIPAL_ONLY_TOOLS.has(p.toolName) && principal && userId && principal !== userId) return NOT_YOURS_PROMISE;
  return null;
}

/**
 * Pure. `notify` is the server notify state ({ approvals }); `local` the approval cards on screen; `runs` the run
 * requests ({ open, queued, held, ... } from the app); `asks` local questions open; `collected` what do not disturb
 * collected ({ inbox: [], slots: [] }; a run request held by do not disturb is one of its slot messages).
 * `approvals` is null while the server count is unknown (never a false 0).
 */
export function waitingNow({ notify = {}, local = 0, runs = null, asks = 0, collected = null, serverRuns = null } = {}) {
  const server = typeof notify?.approvals === 'number' ? notify.approvals : null;
  const approvals = server == null ? null : Math.max(server, Number(local) || 0);
  const arrivals = (collected?.inbox?.length || 0) + (collected?.slots?.length || 0);
  const r = runs || {};
  // AS-24 (owner 2026-11-24): run requests pending on the SERVER for this person that this window has not armed
  // (sent before it started, marked seen by the feed cursor, or on a slot it does not listen on) are waiting too.
  // `serverRuns` = { ids, error } from the run-request poll; ids already on screen here are not counted twice.
  const here = new Set(Array.isArray(r.ids) ? r.ids : []);
  const unseen = serverRuns && Array.isArray(serverRuns.ids) ? serverRuns.ids.filter((id) => id && !here.has(id)).length : 0;
  const serverError = serverRuns && serverRuns.error ? String(serverRuns.error) : null;
  const merged = runs || unseen || serverError ? { ...r, server: unseen, serverError } : null;
  const runCount = (Number(r.open) || 0) + (Number(r.queued) || 0) + (Number(r.held) || 0) + unseen;
  const qn = Number(asks) || 0;
  return { approvals, arrivals, runs: merged, runCount, asks: qn, collected: arrivals, total: (approvals || 0) + arrivals + runCount + qn };
}

/**
 * Pure (AS-24): the run-request rows (`quox run-request list --status pending`) that wait for THIS person: pending,
 * not expired, and decided by one of `me` (the identities the server names a human by: email, user:<id>). Matched
 * case-insensitively. No identity known: nothing is claimed as mine.
 */
export function pendingRunsForMe(rows, { me = [], now = Date.now() } = {}) {
  const mine = new Set((Array.isArray(me) ? me : []).filter(Boolean).map((x) => String(x).toLowerCase()));
  if (!mine.size) return [];
  return (Array.isArray(rows) ? rows : []).filter((x) => {
    if (!x || !x.id || x.status !== 'pending' || !x.decider_identity) return false;
    const exp = Date.parse(x.expires_at);
    if (Number.isFinite(exp) && exp <= now) return false;
    return mine.has(String(x.decider_identity).toLowerCase());
  });
}

/** How long an away/sitrep snapshot of other-open / unseen counts may stand on the approvals bar unrefreshed. */
export const SCOPE_TTL_MS = 30 * 60 * 1000;
/** How often the approvals poll re-reads the away digest while those counts are on the bar. */
export const SCOPE_REFRESH_MS = 5 * 60 * 1000;

/** Pure: re-read the away digest now? Only while the bar shows other-open or unseen counts, at most every SCOPE_REFRESH_MS. */
export function scopeRefreshDue(notify = {}, now = Date.now(), lastAt = 0) {
  const shown = (Number(notify?.outstanding) || 0) > 0 || (Number(notify?.blind) || 0) > 0;
  return shown && (!lastAt || now - lastAt >= SCOPE_REFRESH_MS);
}

/** The divider's input (approvalsIndicator) from the tally plus the notify state's error / slow / org fields. */
export function barWaiting(w, notify = {}, signedOut = false, now = Date.now()) {
  // The away/sitrep counts are a stamped snapshot (events.js scopeNotify): past SCOPE_TTL_MS with no fresher read
  // they say nothing (owner 2026-11-23: "never clears"); a fresh one still blocks the all-clear.
  const fresh = !(typeof notify?.scopeAt === 'number' && now - notify.scopeAt > SCOPE_TTL_MS);
  return {
    count: w.approvals == null ? notify?.approvals : w.approvals,
    error: notify?.error, slow: notify?.slow, signedOut: Boolean(signedOut), outstanding: fresh ? notify?.outstanding : undefined, blind: fresh ? notify?.blind : undefined, others: notify?.others,
    runs: w.runs, asks: w.asks, collected: w.collected,
  };
}
