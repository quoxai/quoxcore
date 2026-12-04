import { lastActiveText } from '../core/sessionLastActive.js';

/**
 * /roster text for the two things that are not work rows: attached agents (org lease list) and this box's live
 * `claude --resume` processes. Pure; the process list and the attach list are injected by the caller.
 */

const age = (sec) => {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};

const sinceText = (iso, now) => {
  const t = Date.parse(iso || '');
  return Number.isNaN(t) ? '?' : age((now - t) / 1000);
};

/** attached agents -> one line each: agent, splinter, session, lease id, heartbeat age, expiry. */
export function attachLines(items, now = Date.now()) {
  if (!items || !items.length) return ['  attached agents: none'];
  return items.map((a) => `  ${a.agent_id} ${a.splinter || 'S1'} · ${a.session_label || '(no label)'} · lease ${a.lease_id} · heartbeat ${sinceText(a.last_heartbeat_at, now)} ago · expires ${a.expires_at || '?'}`);
}

const where = (p) => (p.tmux ? `tmux ${p.tmux}` : `not in tmux${p.tty && p.tty !== '?' ? ` ${p.tty}` : ''}`);
// AS-13: name and where first, then when it last did real work (only when it was read: last_active_at present).
const one = (p, now) => `${p.pid} ${where(p)} ${age(p.ageSec || 0)}${p && 'last_active_at' in p ? ` · last active ${lastActiveText(p.last_active_at, now)}` : ''}`;

/** live claude processes -> lines, grouped by name case-insensitively; a name held more than once is flagged. */
export function sessionLines(procs, now = Date.now()) {
  if (!procs || !procs.length) return ["  this box's sessions: none"];
  const groups = new Map();
  for (const p of procs) {
    const k = String(p.name).toLowerCase();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  const out = [];
  for (const g of groups.values()) {
    const name = g[0].name;
    if (g.length === 1) out.push(`  ${name}: ${one(g[0], now)}`);
    else out.push(`  ⚠ ${name} x${g.length}: ${g.map((p) => one(p, now)).join(', ')}`);
  }
  return out;
}
