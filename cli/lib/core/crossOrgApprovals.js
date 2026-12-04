/**
 * crossOrgApprovals: "N more waiting in <org>" for the orgs the user belongs to OTHER than the active one.
 *
 * Read-only and counts only. orgs.list is scoped to the caller. quox#2037 (owner: the bar said "N more waiting",
 * switching showed nothing): each count is the length of the SAME visibility-scoped set the switched view lists
 * (GET /api/orgs/:orgId/approvals/open, server openApprovals), so the number always equals what switching shows.
 * The org-wide GET /api/orgs/:orgId/inbox/stats awaiting_human (deliberately not visibility-scoped) is read only to
 * say honestly how many more wait there in other people's inboxes, which the caller can neither see nor answer.
 * Both are read with the caller's OWN token: the server checks membership of the URL org
 * in the database, not the token's org claim, so no per-org token is minted (a mint is an auth.org_switch audit
 * event and ~2s each). No card content crosses orgs and nothing here can decide anything; deciding in another org
 * is an explicit `--org <id>` on the verb. Counts (never tokens) are cached 60s in-process.
 */
import { resolveEndpoint } from '../api/endpoints.js';

const listOf = (d) => (Array.isArray(d) ? d : (d?.organizations || d?.orgs || d?.data || []));

const CACHE_MS = 60 * 1000;
const cache = new Map(); // `${userScope}|${currentOrgId}` -> { at, res }
export const _clearCrossOrgCache = () => cache.clear();

/**
 * @param {object} a
 * @param {object} a.client                     the caller's client (lists memberships, reads each org's counts)
 * @param {string|null} a.currentOrgId
 * @param {()=>number} [a.now]
 * @returns {Promise<{ waiting: {id:string,name:string,count:number,hidden:number}[], unseen: {id:string,name:string,count:number}[], failed: number, checked: boolean }>}
 *   waiting: orgs with cards the caller can see and answer (count) plus how many more wait there unseen (hidden).
 *   unseen: orgs where every waiting card is filed to someone else's inbox (nothing the caller can answer).
 *   failed counts orgs that could not be read: an unreadable org is NOT "nothing waiting".
 */
export async function otherOrgsWaiting({ client, currentOrgId, now = Date.now }) {
  if (!client) return { waiting: [], unseen: [], failed: 0, failedIds: [], checked: false };
  const key = `${currentOrgId}`;
  const hit = cache.get(key);
  if (hit && now() - hit.at < CACHE_MS) return hit.res;
  let orgs;
  try { const ep = resolveEndpoint('orgs.list'); orgs = listOf(await client.get(ep.path, { service: ep.service })); }
  catch { return { waiting: [], unseen: [], failed: 1, failedIds: [], listFailed: true, checked: true }; }
  const others = orgs.filter((o) => o?.id && o.id !== currentOrgId);
  const waiting = []; const unseen = []; const failedIds = []; let failed = 0;
  await Promise.all(others.map(async (o) => {
    const name = o.name || o.slug || o.id;
    const open = resolveEndpoint('inbox.approvals.open', { orgId: o.id });
    const stats = resolveEndpoint('inbox.stats.list', { orgId: o.id });
    const [vis, all] = await Promise.allSettled([
      client.get(open.path, { service: open.service, retries: 0 }),
      client.get(stats.path, { service: stats.service, retries: 0 }),
    ]);
    if (vis.status !== 'fulfilled' || !Array.isArray(vis.value?.approvals)) { failed += 1; failedIds.push(o.id); return; } // never guess the visible set
    const count = vis.value.approvals.filter((a) => a?.item).length;
    // An unreadable org-wide count only drops the "cannot see" note; it never changes the visible count.
    const orgWide = all.status === 'fulfilled' ? Number(all.value?.awaiting_human ?? all.value?.pending_approvals ?? 0) : null;
    const hidden = orgWide == null ? 0 : Math.max(0, orgWide - count);
    if (count > 0) waiting.push({ id: o.id, name, count, hidden });
    else if (hidden > 0) unseen.push({ id: o.id, name, count: hidden });
  }));
  waiting.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  unseen.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const res = { waiting, unseen, failed, failedIds, checked: true };
  if (!failed) cache.set(key, { at: now(), res }); // a partial answer is never cached
  return res;
}

/**
 * quox#2037 (no flip): the bar's next other-org list from the previous one and a new read. A failed read is not news
 * that nothing waits: an org that could not be read (or every org, when the org list failed) keeps its previous entry
 * and its previous asOf; an org read fine takes the fresh count (asOf = now), or drops out when nothing waits there.
 */
export function mergeOthers(prev, res, now = Date.now()) {
  const before = Array.isArray(prev) ? prev : [];
  if (!res?.checked) return before;
  if (res.listFailed) return before;
  const fresh = (res.waiting || []).map((w) => ({ ...w, asOf: now }));
  const failed = new Set(res.failedIds || []);
  const kept = before.filter((p) => failed.has(p.id) && !fresh.some((f) => f.id === p.id));
  return [...fresh, ...kept];
}

/** One line per org (plain terminal): the exact command to run. */
const hiddenNote = (n) => (n > 0 ? ` (and ${n} more there in other people's inboxes, which you cannot see or answer)` : '');
const unseenLine = (u) => `${u.count} waiting in ${u.name} ${u.count === 1 ? 'is' : 'are'} in other people's inboxes; you cannot see or answer ${u.count === 1 ? 'it' : 'them'}.`;

export function crossOrgLines(res, verb = 'list') {
  const out = (res?.waiting || []).map((w) => `${w.count} more waiting in ${w.name}: quox approvals ${verb} --org ${w.id}${hiddenNote(w.hidden)}`);
  for (const u of res?.unseen || []) out.push(unseenLine(u));
  if (res?.failed) out.push(`Could not check ${res.failed} other org${res.failed === 1 ? '' : 's'} for waiting approvals; that does not mean nothing is waiting there.`);
  return out;
}

/** TUI wording: switching is the TUI's own move. */
export function crossOrgTuiLines(res) {
  const out = (res?.waiting || []).map((w) => `${w.count} more waiting in ${w.name}: /org switch ${w.name}${hiddenNote(w.hidden)}`);
  for (const u of res?.unseen || []) out.push(unseenLine(u));
  if (res?.failed) out.push(`Could not check ${res.failed} other org${res.failed === 1 ? '' : 's'} for waiting approvals; that does not mean nothing is waiting there.`);
  return out;
}

/** The client for a verb: the profile client for the session org, a minted same-user token client for another. */
export async function clientForTarget({ client, clientForOrg, sessionOrgId, orgId }) {
  if (!orgId || orgId === sessionOrgId || typeof clientForOrg !== 'function') return client;
  return clientForOrg(orgId);
}
