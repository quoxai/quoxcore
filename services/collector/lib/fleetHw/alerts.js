'use strict';

/**
 * Fleet hardware alerts (HYPERION-NEXT P10 slice 2).
 *
 * After a collection (the poller or a manual refresh), a finding that is NEW against the host's previous stored
 * report becomes ONE notification for the whole collection, through the collector's existing alert fan-out
 * (inboxMint, the same path Kuma alerts use; the inbox routes it on to the owner's channels).
 *
 *   alertable  severity fault, or the kernel machine-check warning (cpu:kernel-mce) when its count RISES
 *   new        not in the previous non-unknown report for that host, by host + component + title
 *              (an unreachable "unknown" report in between is not a clear, so it never re-arms an alert;
 *              a real report without the fault IS a clear, so a fault that returns alerts again)
 *
 * OFF unless FLEET_HW_ALERTS=1 (envRegistry). Operator org only: the hardware is the instance operator's, so a
 * collection for any other org never posts. The message is plain English: host, what broke, what it means, what
 * to do, and the command for the detail.
 */

const MCE_KEY = 'cpu:kernel-mce';
// A steady trickle of corrected machine checks raised the rolling count almost every collection, and each rise was a
// HIGH incident (owner, 2026-11-23). A host's machine-check warning now alerts at most once per this window.
const MCE_ALERT_COOLDOWN_MS = 7 * 86400000;

// VULCAN follow-up on f0411289f: inside the cooldown a machine-check count that has GROWN at least this many times
// over (and by at least MCE_JUMP_MIN more) since the last alert is news and alerts again (2 -> 20, 1 -> 11; not 1 -> 10 or 1 -> 3).
const MCE_JUMP_FACTOR = 10;
const MCE_JUMP_MIN = 10;

/**
 * Apply the machine-check cooldown for one host. `findings` = newAlertFindings(prev, report); `prev` = the previous
 * stored report (carries mce_alerted_at and mce_count_at_alert). Returns the findings to alert on and the
 * mce_alerted_at / mce_count_at_alert to store (reset whenever a machine-check alert is sent, carried otherwise).
 */
function applyMceCooldown(findings, prev, nowMs) {
  const last = prev && prev.mce_alerted_at ? Date.parse(prev.mce_alerted_at) : NaN;
  const carried = Number.isFinite(last) ? prev.mce_alerted_at : null;
  const prevCount = prev && Number.isFinite(Number(prev.mce_count_at_alert)) && prev.mce_count_at_alert !== null ? Number(prev.mce_count_at_alert) : null;
  const carriedCount = carried ? prevCount : null;
  const list = findings || [];
  const mce = list.find((f) => f.key === MCE_KEY);
  if (!mce) return { findings: list, mce_alerted_at: carried, mce_count_at_alert: carriedCount };
  const count = Number(mce.count) || 0;
  if (Number.isFinite(last) && nowMs - last < MCE_ALERT_COOLDOWN_MS) {
    const jumped = prevCount !== null && count >= prevCount * MCE_JUMP_FACTOR && count - prevCount >= MCE_JUMP_MIN;
    if (!jumped) return { findings: list.filter((f) => f.key !== MCE_KEY), mce_alerted_at: carried, mce_count_at_alert: carriedCount };
  }
  return { findings: list, mce_alerted_at: new Date(nowMs).toISOString(), mce_count_at_alert: count };
}

function alertsEnabled(env = process.env) { return env.FLEET_HW_ALERTS === '1'; }

const ident = (f) => `${f.component}|${f.title}`;
const isFault = (f) => f && f.severity === 'fault';

/** The findings in `report` that warrant an alert given the previous stored report for the same host. */
function newAlertFindings(prev, report) {
  if (!report || report.overall === 'unknown') return [];
  const prevFindings = prev && prev.overall !== 'unknown' ? prev.findings || [] : [];
  const prevFaults = new Set(prevFindings.filter(isFault).map(ident));
  const prevMce = prevFindings.find((f) => f.key === MCE_KEY && f.severity === 'warn');
  const out = [];
  for (const f of report.findings || []) {
    if (isFault(f)) {
      if (!prevFaults.has(ident(f))) out.push(f);
    } else if (f.key === MCE_KEY && f.severity === 'warn') {
      if ((Number(f.count) || 0) > (prevMce ? Number(prevMce.count) || 0 : 0)) out.push(f);
    }
  }
  return out;
}

/** One message for a collection: [{ host, findings }] -> { title, bodyMd } in plain English (no markup). */
function alertMessage(groups) {
  const items = [];
  for (const g of groups || []) for (const f of g.findings || []) items.push({ host: g.host, f });
  const hosts = [...new Set(items.map((i) => i.host))];
  const title = items.length === 1
    ? `${items[0].host}: ${items[0].f.title}`
    : `${items.length} new hardware problems on ${hosts.join(', ')}`;
  const blocks = items.map(({ host, f }) => [
    `${host}: ${f.title}${f.severity === 'fault' ? '' : ' (warning)'}`,
    `What it means: ${f.meaning}`,
    `What to do: ${f.action}`,
  ].join('\n'));
  const detail = hosts.map((h) => `quox fleet hw ${h}`).join('\n');
  const bodyMd = `${blocks.join('\n\n')}\n\nFull detail:\n${detail}`;
  return { title, bodyMd };
}

/**
 * Post ONE notification for the collection when anything is new. Never throws.
 * @returns {Promise<{ sent: boolean, count: number, reason?: string, error?: string, item_id?: string }>}
 */
async function postAlerts(orgId, groups, { collectionId, notify, operatorOrg } = {}) {
  const live = (groups || []).filter((g) => g.findings && g.findings.length);
  const count = live.reduce((n, g) => n + g.findings.length, 0);
  if (!count) return { sent: false, count: 0, reason: 'nothing new' };
  let op;
  try { op = await (operatorOrg || require('../fleetOperatorOrg.js').resolveFleetOperatorOrgId)(); } catch { op = undefined; }
  if (!op || op !== orgId) return { sent: false, count, reason: op === undefined ? 'operator org could not be confirmed' : 'not the instance operator org' };
  const { title, bodyMd } = alertMessage(live);
  const send = notify || require('../inboxMint.js').mintInboxItem;
  try {
    const r = await send({
      // faults are urgent; a notification that carries only warnings (machine checks) is not
      orgId, title, bodyMd, kind: 'incident', priority: live.some((g) => g.findings.some(isFault)) ? 'high' : 'normal',
      ...(collectionId ? { aeeCorrelationId: collectionId } : {}),
      payload: {
        type: 'fleet_hw_alert',
        collection_id: collectionId || null,
        findings: live.flatMap((g) => g.findings.map((f) => ({ host: g.host, severity: f.severity, component: f.component, key: f.key, title: f.title }))),
      },
    });
    if (r && r.ok === false) return { sent: false, count, error: String(r.error || 'notification failed').slice(0, 240) };
    return { sent: true, count, ...(r && r.itemId ? { item_id: r.itemId } : {}) };
  } catch (e) {
    return { sent: false, count, error: String((e && e.message) || e).slice(0, 240) };
  }
}

module.exports = { alertsEnabled, newAlertFindings, applyMceCooldown, MCE_ALERT_COOLDOWN_MS, alertMessage, postAlerts };
