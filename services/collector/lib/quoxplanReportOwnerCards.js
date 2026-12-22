'use strict';

/**
 * quoxplanReportOwnerCards.js: the owner-cards line of the QuoxPlan Monday
 * report (QUOXPLAN-TERMINAL P16, QINTEL plan-report contract 2026-12-12).
 *
 * The report has ONE reader: GET /api/v1/quoxplan/roadmaps/:id/report at the
 * collector proxy. QuoxPlan computes everything it owns; owner cards live in
 * the approvals inbox, which QuoxPlan cannot see, so the proxy adds them here
 * and `quox plan report` and QuoxReports' plan-report both read the result.
 *
 * Owner cards = active approval items waiting for a human in the caller's org
 * (the inbox's org-wide `awaiting_human=true` list). Read WITH THE CALLER'S
 * OWN SESSION, so nobody sees a card they could not already see in their
 * inbox (non-admins get the inbox's redacted rows). A caller with no user
 * session gets `available: false` and the reason, never a silent 0.
 *
 * fetchImpl is injected so this is unit-tested with no auth service contact.
 */

const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

function toMs(value) {
  if (value == null) return NaN;
  let s = String(value);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = `${s.replace(' ', 'T')}Z`;
  return new Date(s).getTime();
}

async function readOwnerCards({ orgId, authorization, authBaseUrl, fetchImpl = fetch, now = new Date() }) {
  if (!authorization) {
    return { available: false, reason: 'owner cards are read with a user session; this caller has none' };
  }
  if (!orgId) {
    return { available: false, reason: 'no organisation on this request' };
  }
  const nowMs = new Date(now).getTime();
  const items = [];
  let total = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `${authBaseUrl}/api/orgs/${encodeURIComponent(orgId)}/inbox?awaiting_human=true&limit=${PAGE_SIZE}&page=${page}`;
    let res;
    try {
      res = await fetchImpl(url, { headers: { Authorization: authorization, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    } catch (err) {
      return { available: false, reason: `inbox unreachable: ${err.message}` };
    }
    if (!res.ok) {
      return { available: false, reason: `inbox answered ${res.status}` };
    }
    let body;
    try {
      body = await res.json();
    } catch {
      return { available: false, reason: 'inbox answered a body that is not JSON' };
    }
    const rows = Array.isArray(body && body.items) ? body.items : null;
    if (!rows) return { available: false, reason: 'inbox answered with no items list' };
    if (body.pagination && Number.isFinite(body.pagination.total)) total = body.pagination.total;
    for (const it of rows) {
      const ms = toMs(it.created_at);
      items.push({
        id: it.id,
        title: it.title ?? null,
        priority: it.priority ?? null,
        created_at: it.created_at ?? null,
        age_days: Number.isFinite(ms) ? Math.floor((nowMs - ms) / DAY_MS) : null,
      });
    }
    const more = body.pagination ? body.pagination.has_more === true : rows.length >= PAGE_SIZE;
    if (!more || rows.length === 0) break;
  }
  const count = total ?? items.length;
  items.sort((a, b) => (b.age_days ?? -1) - (a.age_days ?? -1) || String(a.id).localeCompare(String(b.id)));
  return {
    available: true,
    definition: 'active approval items waiting for a human in this org (inbox awaiting_human), as the caller can see them',
    count,
    listed: items.length,
    truncated: items.length < count,
    items,
  };
}

/** True for the report route, on the QuoxPlan-relative path ("/roadmaps/:id/report"). */
function isReportPath(relPath) {
  return /^\/roadmaps\/[^/]+\/report$/.test(relPath);
}

module.exports = { readOwnerCards, isReportPath };
