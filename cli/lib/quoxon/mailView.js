/**
 * TUI-MAIL (owner 2026-10-30): read triaged InboxQ mail in the terminal. Pure helpers, read only; app.js owns the calls.
 * Same data as `quox mail list` (GET /api/v1/inboxq/messages) and the message read behind `quox notes from-email`.
 */
import { ageOf } from './inboxView.js';
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t; };
const pad = (s, n) => { const t = clip(s, n); return t + ' '.repeat(Math.max(0, n - [...t].length)); };
export const MAIL_ZONES = ['focus', 'fyi', 'auto', 'screened'];
export const MAIL_USAGE = 'Usage: /mail | /mail focus|fyi|auto|screened (one zone) | /mail N (read one). Read only.';
export const BODY_MAX_LINES = 40;

const whenMs = (m) => { const v = Number(m?.dateTs); if (Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v; const t = Date.parse(m?.createdAt || ''); return Number.isFinite(t) ? t : 0; };
const fromOf = (m) => m.fromName || m.fromAddr || 'unknown';
const newestFirst = (items) => [...(Array.isArray(items) ? items : [])].filter((m) => m && m.id).sort((a, b) => whenMs(b) - whenMs(a));
export { newestFirst as mailNewestFirst };

/** '' | list | N | #N | show N | <zone> -> { kind:'list', zone? } | { kind:'show', n } | { kind:'usage' } */
export function parseMail(arg) {
  const a = String(arg || '').trim().toLowerCase();
  if (!a || a === 'list' || a === 'latest') return { kind: 'list' };
  if (MAIL_ZONES.includes(a)) return { kind: 'list', zone: a };
  const m = /^(?:show\s+)?#?(\d+)$/.exec(a);
  if (m && Number(m[1]) >= 1) return { kind: 'show', n: Number(m[1]) };
  return { kind: 'usage' };
}

/** No mailbox connected: one line, the exact command, no secret asked for here. */
export const noMailboxLines = () => [{ text: 'No mailbox connected. Connect one with: quox mail connect --provider gmail --email you@example.com --password-env MAIL_PASSWORD (the password is read from that env var, not typed here).', tone: 'warn' }];

/** The newest messages as a table. -> [{ text, tone }] */
export function mailTable(items, now = Date.now(), cols = 100, max = 10) {
  const rows = newestFirst(items).slice(0, max);
  if (!rows.length) return [{ text: 'No triaged mail yet.', tone: 'dim' }];
  const tw = Math.max(16, Math.min(60, cols - 44));
  const out = [{ text: `  ${pad('#', 3)}${pad('when', 6)}${pad('from', 18)}${pad('subject', tw)} zone`, tone: 'dim' }];
  rows.forEach((m, i) => out.push({ text: `${m.seen === false ? '●' : ' '} ${pad(i + 1, 3)}${pad(ageOf(whenMs(m) ? new Date(whenMs(m)).toISOString() : '', now), 6)}${pad(fromOf(m), 18)}${pad(m.subject || '(no subject)', tw)} ${m.zone || '?'}`, tone: m.seen === false ? 'accent' : 'dim' }));
  out.push({ text: '/mail N read one · /mail focus|fyi|auto|screened filter · full list: quox mail list', tone: 'dim' });
  return out;
}

const htmlToText = (h) => String(h)
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
  .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\n{3,}/g, '\n\n');

/** One message: from, to, date, subject, a plain-text body excerpt, the triage reason. -> [{ text, tone }] */
export function mailDetail(m, now = Date.now(), n = 0) {
  const from = m.fromName && m.fromAddr ? `${m.fromName} <${m.fromAddr}>` : fromOf(m);
  const t = whenMs(m);
  const to = m.toAddr || m.toAddrs || m.to;
  const out = [{ text: m.subject || '(no subject)', tone: 'accent' },
    { text: `from ${from}`, tone: 'dim' }];
  if (to) out.push({ text: `to ${Array.isArray(to) ? to.join(', ') : to}`, tone: 'dim' });
  out.push({ text: `${t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'date unknown'} (${t ? ageOf(new Date(t).toISOString(), now) + ' ago' : '?'})`, tone: 'dim' });
  const bits = [`triage: ${m.zone || 'untriaged'}`];
  if (m.classifiedBy) bits.push(`by ${m.classifiedBy}`);
  if (typeof m.confidence === 'number') bits.push(`${Math.round(m.confidence * 100)}% sure`);
  if (Array.isArray(m.flags) && m.flags.length) bits.push(`flags: ${m.flags.join(', ')}`);
  if (m.phishingRisk > 0) bits.push('phishing risk flagged');
  out.push({ text: bits.join(' · '), tone: 'dim' });
  let body = typeof m.bodyText === 'string' && m.bodyText.trim() ? m.bodyText : (typeof m.bodyHtml === 'string' && m.bodyHtml.trim() ? htmlToText(m.bodyHtml) : '');
  if (body) {
    const lines = body.trim().split('\n');
    for (const l of lines.slice(0, BODY_MAX_LINES)) out.push({ text: l.replace(/\s+$/, ''), tone: 'text' });
    if (lines.length > BODY_MAX_LINES) out.push({ text: `… ${lines.length - BODY_MAX_LINES} more lines. Full message: quox mail list -o json`, tone: 'dim' });
  } else if (m.snippet) {
    out.push({ text: m.snippet, tone: 'text' });
    out.push({ text: '(preview only: the full body has not been fetched from the mailbox yet)', tone: 'dim' });
  } else out.push({ text: '(no body stored)', tone: 'dim' });
  if (n) out.push({ text: `/mail for the list · read only: nothing is sent, moved or deleted here`, tone: 'dim' });
  return out;
}
