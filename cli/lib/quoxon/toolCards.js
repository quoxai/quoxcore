/**
 * HITL-INBOX-BAR (owner 2026-10-26: "more programmatic output, so nice and clear"): when a tool's result is a list, the
 * facts are drawn as a table from the tool result, above whatever the model then says. Keyed by tool name; the server
 * puts a bounded `card` on tool.finished (services/collector/lib/conversationToolEvents.js RESULT_CARDS). To add a
 * list answer: add a renderer here and the matching projection there.
 *
 * QUOXON-RENDER (owner 2026-11-16: "kuma could use some styling here... the inbox seems pretty and formatted, kuma
 * output not"): Uptime Kuma status/down/incidents join the registry in the inbox's style. Every string in a card came
 * from the server, so it is made safe (foreignText.js) before it is measured or drawn; widths are terminal cells.
 * A line may carry `tone` ('ok' | 'fail' | 'warn') for its status colour. Lines fit `cols - 4` (render.js indents 4).
 */
import { ageOf, fromOf } from './inboxView.js';
import { safeForeignLine } from './foreignText.js';
import { cellWidth } from './cells.js';
import { graphemes } from './textBuffer.js';

const clip = (s, n) => {
  const t = safeForeignLine(s);
  if (cellWidth(t) <= n) return t;
  let out = ''; let w = 0;
  for (const { text: g } of graphemes(t)) { const gw = cellWidth(g); if (w + gw > Math.max(0, n - 1)) break; out += g; w += gw; }
  return `${out}…`;
};
const pad = (s, n) => { const t = clip(s, n); return t + ' '.repeat(Math.max(0, n - cellWidth(t))); };
const padL = (s, n) => { const t = clip(s, n); return ' '.repeat(Math.max(0, n - cellWidth(t))) + t; };

const KUMA_GLYPH = { up: '✔', down: '✖', pending: '◐', maintenance: '◌', unknown: '?' };
const KUMA_TONE = { up: 'ok', down: 'fail', pending: 'warn', maintenance: 'warn' };
const kumaState = (s) => (Object.hasOwn(KUMA_GLYPH, s) ? s : 'unknown');
const pct = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? '—' : `${Number(v).toFixed(2)}%`);
const ms = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? '—' : `${Math.round(Number(v))} ms`);
const dur = (s) => {
  const n = Math.max(0, Math.round(Number(s) || 0));
  if (n < 60) return `${n}s`;
  if (n < 3600) return `${Math.floor(n / 60)}m${n % 60 ? ` ${n % 60}s` : ''}`;
  if (n < 86400) return `${Math.floor(n / 3600)}h${Math.floor((n % 3600) / 60) ? ` ${Math.floor((n % 3600) / 60)}m` : ''}`;
  return `${Math.floor(n / 86400)}d ${Math.floor((n % 86400) / 3600)}h`;
};
const showing = (card, rows, hint) => (Number.isInteger(card.total) && card.total > rows.length ? [{ head: true, text: `showing ${rows.length} of ${card.total} · ${hint}` }] : []);

/** kuma_status / kuma_down: a summary line, then glyph · monitor · status · uptime 24h · latency. */
function kumaStatus(card, { cols }) {
  const rows = card.rows || [];
  const room = Math.max(30, cols - 4);
  const S = 9, U = 10, L = 8; // status, uptime, latency columns
  const nw = Math.max(8, room - 2 - S - U - L - 3);
  const s = card.summary || {};
  const parts = [['up', 'up'], ['down', 'down'], ['pending', 'pending'], ['maintenance', 'in maintenance']]
    .filter(([k]) => Number(s[k]) > 0).map(([k, label]) => `${KUMA_GLYPH[k]} ${Number(s[k])} ${label}`);
  const sum = [parts.join(' · ') || `${rows.length} monitors`, card.stale ? '⚠ stale snapshot' : null, card.source === 'status_page' ? 'from the public status page' : null].filter(Boolean).join(' · ');
  const out = [{ head: true, text: clip(sum, room) }];
  out.push({ head: true, text: `  ${pad('monitor', nw)} ${pad('status', S)} ${padL('uptime 24h', U)} ${padL('latency', L)}` });
  for (const r of rows) {
    const st = kumaState(r.state);
    out.push({ tone: KUMA_TONE[st], text: `${KUMA_GLYPH[st]} ${pad(r.name || 'monitor', nw)} ${pad(st, S)} ${padL(pct(r.uptime24h), U)} ${padL(ms(r.ping), L)}` });
  }
  return [...out, ...showing(card, rows, 'quox kuma status')];
}

const RENDERERS = {
  /** inbox_pending rows -> `#  when  kind  priority  title  state` */
  inbox_pending(card, { cols, now }) {
    const rows = card.rows || [];
    const tw = Math.max(16, Math.min(60, cols - 46));
    const out = [{ head: true, text: `${pad('#', 3)}${pad('when', 6)}${pad('kind', 10)}${pad('prio', 8)}${pad('title', tw)} state` }];
    rows.forEach((r, i) => out.push({ text: `${pad(i + 1, 3)}${pad(ageOf(r.created_at, now), 6)}${pad(r.kind || fromOf(r), 10)}${pad(r.priority || '', 8)}${pad(r.title || 'untitled', tw)} ${clip(r.status || '', 16)}` }));
    if (Number.isInteger(card.total) && card.total > rows.length) out.push({ head: true, text: `showing ${rows.length} of ${card.total} · /inbox` });
    return out;
  },
  kuma_status: kumaStatus,
  kuma_down: kumaStatus,
  /** kuma_incidents rows -> glyph · monitor · open or how long · since (the server never sends the check message) */
  kuma_incidents(card, { cols, now }) {
    const rows = card.rows || [];
    const room = Math.max(30, cols - 4);
    const D = 9, A = 6;
    const nw = Math.max(8, Math.min(48, room - 2 - D - A - 2));
    const out = [{ head: true, text: `  ${pad('monitor', nw)} ${pad('lasted', D)} since` }];
    for (const r of rows) {
      const open = r.open === true;
      const lasted = open ? 'open' : r.duration_s != null ? dur(r.duration_s) : 'closed';
      out.push({ tone: open ? 'fail' : 'ok', text: `${open ? '✖' : '✔'} ${pad(r.name || 'monitor', nw)} ${pad(lasted, D)} ${ageOf(r.opened_at, now)}`.replace(/\s+$/, '') });
    }
    return [...out, ...showing(card, rows, 'quox kuma incidents')];
  },
};

/** -> [{ text, head?, tone? }] for a settled tool block that carries a card; [] otherwise. Never throws. */
export function toolCardLines(b, cols = 100, now = Date.now()) {
  const fn = b && b.card && Array.isArray(b.card.rows) && Object.hasOwn(RENDERERS, b.tool) && RENDERERS[b.tool];
  if (!fn) return [];
  try { return fn(b.card, { cols, now }); } catch { return []; }
}
export const cardTools = () => Object.keys(RENDERERS);
