/**
 * E5 "While you were away": a factual digest since a moment, from GET /api/v1/away (collector). Every
 * item carries the source that reported it and its time; nothing is summarised by a model. Sources the
 * server could not read, or that went silent, come back in `blind` and are always named ("Can't see"),
 * so an empty list never reads as an all clear it cannot vouch for.
 */
import { seg, fit, hhmm, day, plural, boxWidth, parseTs } from './model.js';

/** Importance: approvals waiting first (they block work), then alerts, failures, then outcomes. */
export const RANK = {
  approval_waiting: 0, alert: 1, turn_failed: 2, objective_failed: 2, workflow_failed: 2,
  approval_resolved: 3, objective_finished: 4, workflow_finished: 4, decision: 5
};
const GLYPH = {
  approval_waiting: ['⚠ ', 'warn'], alert: ['⚠ ', 'warn'], turn_failed: ['✖ ', 'error'], objective_failed: ['✖ ', 'error'],
  workflow_failed: ['✖ ', 'error'], approval_resolved: ['✔ ', 'ok'], objective_finished: ['✔ ', 'ok'],
  workflow_finished: ['✔ ', 'ok'], decision: ['◆ ', 'indigo']
};
const rankOf = (it) => RANK[it?.kind] ?? 6;

export function rankItems(items) {
  return [...(items || [])].sort((a, b) => rankOf(a) - rankOf(b) || (parseTs(b.ts) ?? 0) - (parseTs(a.ts) ?? 0));
}

/** "5h", "45m", "2d" for the away window. */
export function awayFor(sinceTs, now) {
  const t = parseTs(sinceTs);
  if (t == null) return '';
  const m = Math.max(0, Math.round((now - t) / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** Short stamp: the time when it is today, else "Oct 12 09:00" so an old item is never mistaken for a new one. */
export function stamp(ts, now) {
  const t = parseTs(ts);
  if (t == null) return 'time unknown';
  if (day(t) === day(now)) return hhmm(t);
  const d = new Date(t).toISOString();
  return `${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))} ${d.slice(11, 16)}`;
}

/** Who an item is from: its sender when it has one (mail), else the source that reported it. */
const whoOf = (it) => {
  const w = it.sender || it.from || it.source || '?';
  return w === 'lucid' ? 'LUCID' : w;
};
export function breakdown(items) {
  const n = new Map();
  for (const it of items) n.set(whoOf(it), (n.get(whoOf(it)) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).map(([k, c]) => `${k}: ${c}`).join(' · ');
}

/** Newer than the away start (or the last /back) is "since you left"; anything else, or untimed, is old. */
export function splitItems(items, since) {
  const s = parseTs(since);
  const fresh = [], old = [];
  for (const it of items || []) {
    const t = parseTs(it.ts);
    (s == null || (t != null && t >= s) ? fresh : old).push(it);
  }
  return { fresh, old };
}

/** d: { since, items, blind, activity, compact?, max?, now } */
export function awayCard(d, cols) {
  const now = d.now ?? Date.now();
  const w = boxWidth(cols, 96), inner = w - 4;
  const { fresh, old } = splitItems(d.items, d.since);
  const items = rankItems(fresh);
  const max = d.compact ? (d.max ?? 5) : items.length;
  const shown = items.slice(0, max);
  const rows = [];
  const win = awayFor(d.since, parseTs(d.endedAt) ?? now); // endedAt: another window already ended this away, so every window reports the same span
  if (!items.length) rows.push([seg(old.length || (d.standing && d.standing.count > 0) ? 'Nothing new since you left.' : 'Nothing needed you.', 'muted')]);
  else if (old.length) rows.push([seg(fit(`Since you left (${items.length})`, inner), 'value', true)]);
  for (const it of shown) {
    const [g, role] = GLYPH[it.kind] || ['· ', 'muted'];
    const meta = `${it.source || '?'} · ${stamp(it.ts, now)}`;
    if (d.compact) {
      rows.push([seg(g, role), seg(fit(it.title, Math.max(8, inner - 2 - meta.length - 2)), 'value'), seg(`  ${meta}`, 'muted')]);
    } else {
      rows.push([seg(g, role), seg(fit(it.title, inner - 2), 'value', rankOf(it) === 0)]);
      rows.push([seg('  '), seg(fit(meta, inner - 2), 'muted')]);
    }
  }
  if (items.length > shown.length) rows.push([seg(`+${items.length - shown.length} more · /away`, 'muted')]);
  if (items.length) rows.push([seg(fit(breakdown(items), inner), 'muted')]);
  if (old.length) {
    const oldest = old.map(i => parseTs(i.ts)).filter(t => t != null).sort((a, b) => a - b)[0];
    rows.push([seg(fit(`${old.length} still open from before${oldest != null ? ` (oldest ${stamp(oldest, now)})` : ''} · ${breakdown(old)}`, inner), 'muted')]);
  }
  if (d.standing && d.standing.count > 0) rows.push([seg(fit(`${plural(d.standing.count, 'older item')} still need${d.standing.count === 1 ? 's' : ''} you · quox lucid`, inner), 'muted')]);
  const act = d.activity;
  if (act && act.total > 0 && !d.compact) {
    const top = (act.agents || []).slice(0, 4).map(a => `${a.agent} ${a.count}`).join(', ');
    rows.push([seg(' ')]);
    rows.push([seg(fit(`${act.partial ? 'at least ' : ''}${plural(act.total, 'agent action')}${top ? `: ${top}` : ''}${act.source ? ` (${act.source})` : ''}`, inner), 'muted')]);
  }
  const blind = d.blind || [];
  if (blind.length && d.compact) {
    const what = blind.map(b => (b.reason ? `${b.source} (${b.reason})` : b.source)).join(', ');
    rows.push([seg(fit(`Can't see: ${what}`, inner), 'faint')]);
  } else if (blind.length) {
    rows.push([seg("Can't see:", 'faint')]);
    for (const b of blind) rows.push([seg('  '), seg(fit(`${b.source}${b.reason ? `: ${b.reason}` : ''}`, inner - 2), 'faint')]);
  }
  return { box: { width: w, title: `While you were away${win ? ` (${win})` : ''}`, titleRole: 'value', right: d.compact ? '' : `since ${hhmm(d.since)}`, rightRole: 'muted', border: items.some(i => rankOf(i) === 0) ? 'warn' : 'muted' }, rows };
}
