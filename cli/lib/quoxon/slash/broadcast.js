/**
 * QUOXON-BROADCAST: pure helpers for /broadcast, /page and /ack (and `quox slot broadcast`).
 * No I/O. v1 scope: all held slots or --slots, --priority urgent, --ack, /page. Scheduling, voice,
 * fleet and org reach, bulletins and drafting are not built.
 */
export const BROADCAST_USAGE = 'Usage: /broadcast [--slots a,b] [--agents a,b] [--priority urgent] [--ack] [--active] [--dry-run] <text>';
export const PAGE_USAGE = 'Usage: /page <slot>[,<slot>...] <text>  (several slots: a,b,c or a b c)';
const NOT_YET = new Set(['--fleet', '--org', '--voice', '--at']);

/**
 * -> { ok:true, text, slots|null, priority, ack } | { ok:false, message }.
 * Flags may come before the text; `--all` is accepted (the default). `--priority=urgent` also works.
 */
export function parseBroadcastArgs(arg) {
  const toks = String(arg || '').trim().split(/\s+/).filter(Boolean);
  let slots = null; let agents = null; let priority = 'normal'; let ack = false; let active = false; let dryRun = false;
  let i = 0;
  for (; i < toks.length && toks[i].startsWith('--'); i += 1) {
    const [flag, inline] = toks[i].split(/=(.*)/s);
    if (NOT_YET.has(flag)) return { ok: false, message: `${flag} is not available yet (v1 sends to held slots in this org: --slots, --priority, --ack).` };
    if (flag === '--all') { slots = null; continue; }
    if (flag === '--ack') { ack = true; continue; }
    if (flag === '--active') { active = true; continue; }
    if (flag === '--dry-run') { dryRun = true; continue; }
    const val = inline !== undefined ? inline : toks[++i];
    if (flag === '--slots') {
      const list = String(val || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (!list.length) return { ok: false, message: '--slots needs a comma-separated list, e.g. --slots provisioner,quox2' };
      slots = list; continue;
    }
    if (flag === '--agents') { // AS-5: session or agent names; the caller resolves each to its bound slot
      const list = [...new Set(String(val || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
      if (!list.length) return { ok: false, message: '--agents needs a comma-separated list of session or agent names, e.g. --agents vulcan,seer' };
      agents = list; continue;
    }
    if (flag === '--priority') {
      if (val !== 'urgent' && val !== 'normal') return { ok: false, message: '--priority is urgent or normal' };
      priority = val; continue;
    }
    return { ok: false, message: `unknown flag ${flag}. ${BROADCAST_USAGE}` };
  }
  const text = toks.slice(i).join(' ');
  if (!text) return { ok: false, message: BROADCAST_USAGE };
  return { ok: true, text, slots, ...(agents ? { agents } : {}), priority, ack, ...(active ? { active: true } : {}), ...(dryRun ? { dryRun: true } : {}) };
}

/** QuoxGlyph announce line for a broadcast to active sessions: { reached, skipped, dryRun }. */
export function activeLine({ reached = 0, skipped = 0, dryRun = false } = {}) {
  return `\u{1F4CD} QUOXSLOTS \u2502 broadcast to active \u2502 ${reached} ${dryRun ? 'would reach' : 'reached'} \u00B7 ${skipped} skipped dormant \u2714`;
}

/**
 * TUI-WAKE-MULTI (owner 2026-11-08): the leading slot names of a /page or /wake line, then the message.
 * The first name is always a target. A name joined by a tight comma (seer,quoxon) is always a target, known or not,
 * so an unknown one is reported per slot by the server. A name after a space, or after ", ", is a target only when
 * it is in `known` (the org's slot names); the first word that is not starts the message, kept exactly as typed.
 * With no `known` list only the tight comma list is targets. -> { slots: [lowercase, deduped], text } | null.
 */
export function splitTargets(arg, known = null) {
  const set = known ? new Set([...known].map((x) => String(x).toLowerCase())) : null;
  const slots = []; let rest = String(arg || '').trim(); let tight = true;
  for (;;) {
    const m = /^\s*([^\s,]+)/.exec(rest);
    if (!m) break;
    const name = m[1].toLowerCase();
    if (!slots.length && name.startsWith('--')) return null;
    if (!tight && !(set && set.has(name))) break;
    slots.push(name); rest = rest.slice(m[0].length);
    const c = /^\s*,(\s*)/.exec(rest);
    tight = Boolean(c && !c[1]);
    if (c) rest = rest.slice(c[0].length);
  }
  return slots.length ? { slots: [...new Set(slots)], text: rest.trim() } : null;
}

/** `/page <slot>[,<slot>...| <known slot>...] <text>` -> urgent, ack-required, every named recipient. */
export function parsePageArgs(arg, known = null) {
  const t = splitTargets(arg, known);
  if (!t || !t.text) return { ok: false, message: PAGE_USAGE };
  return { ok: true, text: t.text, slots: t.slots, priority: 'urgent', ack: true };
}

const plural = (n) => (n === 1 ? 'session' : 'sessions');
const NAMES_SHOWN = 5;
const okSlots = (r) => (r.deliveries || []).filter((d) => d.status === 'delivered' || d.status === 'queued'); // RESTORE-TUI: queued has it (older servers)
const badSlots = (r) => (r.deliveries || []).filter((d) => d.status === 'failed' || d.status === 'unknown');
const roomC = (r) => ({ sent: 0, sending: 0, failed: 0, ...(r?.counts?.room || {}) });
const isAck = (r) => !!(r?.ack ?? r?.ack_required);
const namesRow = (r) => {
  const n = okSlots(r).map((d) => d.slot);
  return n.length > NAMES_SHOWN ? `${n.slice(0, NAMES_SHOWN).join(' ')} +${n.length - NAMES_SHOWN}` : n.join(' ');
};
const roomText = (rc, sep) => [rc.sent && `${rc.sent} sent`, rc.sending && `${rc.sending} sending`, rc.failed && `${rc.failed} failed`].filter(Boolean).join(sep);
const failText = (d) => `${d.slot}: ${d.status}${d.detail ? ` (${d.detail})` : ''}`;
const titleWord = (r) => {
  const c = r?.counts || {};
  if (!c.total) return 'not sent';
  if (!c.delivered) return 'not sent';
  return c.failed ? 'partly sent' : 'sent';
};

/**
 * The sender's delivery card as data: { title, tone, rows: [[[text, role], ...], ...], foot }.
 * Roles are theme roles: ok (green), warn (gold), error (red), prose. Rendered by render.js (framed) or
 * flattened to text. "delivered" means the line is in the slot; the chat-room copy is its own row.
 */
export function broadcastCard(r, { kind = 'broadcast' } = {}) {
  const c = r?.counts || {};
  const rc = roomC(r);
  const rows = [];
  if (!c.total) rows.push([[r?.skipped_dormant ? `\u26A0 no active sessions to hear it \u00B7 ${r.skipped_dormant.length} dormant skipped` : '\u26A0 no held slots in this org to hear it', 'warn']]);
  else if (c.delivered) {
    const act = r?.skipped_dormant ? 'active ' : ''; // --active: say who was left alone
    rows.push([[`\u2714 ${c.delivered} ${act}${c.delivered === 1 ? 'session has' : 'sessions have'} it${r?.skipped_dormant ? ` \u00B7 ${c.dormant_skipped ?? r.skipped_dormant.length} dormant skipped` : ''}`, 'ok']]);
    if (namesRow(r)) rows.push([[namesRow(r), 'prose']]); // an older server sends no per-slot list: no empty row
  }
  for (const d of badSlots(r).slice(0, 3)) rows.push([[`\u2716 ${failText(d)}`, 'error']]);
  if (badSlots(r).length > 3) rows.push([[`\u2716 +${badSlots(r).length - 3} more failed`, 'error']]);
  if (c.delivered && roomText(rc, ' ')) rows.push([[`chat rooms: ${roomText(rc, ' \u00B7 ')}`, rc.failed ? 'error' : rc.sending ? 'warn' : 'ok']]);
  if (isAck(r) && c.delivered) rows.push([[`acknowledged ${c.acknowledged || 0} / ${c.delivered}`, c.awaiting ? 'warn' : 'ok']]);
  const tone = !c.total || (!c.delivered && !c.failed) ? 'warn' : c.failed || !c.delivered ? 'error' : 'ok';
  return {
    title: `\u{1F4E3} ${kind === 'page' ? 'PAGE' : 'BROADCAST'} ${titleWord(r)}`,
    tone, rows, foot: `${r.id} \u00B7 /broadcast status <id>`,
    narrow: broadcastNarrow(r),
  };
}

/** One line for narrow terminals. */
export function broadcastNarrow(r) {
  const c = r?.counts || {};
  const rc = roomC(r);
  if (!c.total) return '\u{1F4E3} no held slots to hear it \u26A0';
  const rooms = `(rooms ${rc.sent}/${c.delivered})`;
  if (c.failed) return `\u{1F4E3} sent to ${c.delivered} of ${c.total} ${plural(c.total)} \u2716 ${c.failed} failed ${rooms}`;
  const ack = isAck(r) ? ` \u00B7 acked ${c.acknowledged || 0}/${c.delivered}` : '';
  return `\u{1F4E3} sent to ${c.delivered} ${plural(c.delivered)} \u2714 ${rooms}${ack}`;
}

/** The same facts as plain text lines [[text, tone]] (CLI output, and the TUI when no card surface is wired). */
export function broadcastSummary(r) {
  const c = r?.counts || {};
  const rc = roomC(r);
  const lines = [];
  if (!c.total && r.skipped_dormant) return [[`Broadcast ${r.id}: no active sessions to hear it \u00B7 ${r.skipped_dormant.length} dormant skipped${r.skipped_dormant.length ? ` (${r.skipped_dormant.join(', ')})` : ''}.`, 'warn']];
  if (!c.total) return [[`Broadcast ${r.id}: no held slots in this org to hear it.`, 'warn']];
  if (r.skipped_dormant) { // --active: say who was left alone
    const dn = r.skipped_dormant;
    lines.push([`Broadcast ${r.id} ${titleWord(r)}: ${(c.delivered || 0) + (c.queued || 0)} active have it${okSlots(r).length ? ` (${okSlots(r).map((d) => d.slot).join(', ')})` : ''} \u00B7 ${dn.length} dormant skipped${dn.length ? ` (${dn.join(', ')})` : ''}`, c.failed ? 'warn' : 'plain']);
  } else
  lines.push([`Broadcast ${r.id} ${titleWord(r)}: ${(c.delivered || 0) + (c.queued || 0)} of ${c.total} ${plural(c.total)} have it${okSlots(r).length ? ` (${okSlots(r).map((d) => d.slot).join(', ')})` : ''}`, c.failed ? 'warn' : 'plain']);
  if (c.delivered && roomText(rc, ', ')) lines.push([`  chat rooms: ${roomText(rc, ', ')}`, rc.failed ? 'warn' : 'plain']);
  for (const d of badSlots(r)) lines.push([`  ${failText(d)}`, 'warn']);
  if (isAck(r) && c.delivered) lines.push([`  acknowledged ${c.acknowledged || 0} / ${c.delivered}. Check: quox slot broadcast-status ${r.id}`, 'plain']);
  return lines;
}

/** The sender's live line: "Broadcast delivery: delivered N / acknowledged M / awaiting K". */
export function deliveryLine(st) {
  const c = st?.counts || {};
  const base = `Broadcast delivery: delivered ${(c.delivered || 0) + (c.queued || 0)}`; // RESTORE-TUI: an older server still counts queued separately; queued has it too
  return st?.ack_required ? `${base} / acknowledged ${c.acknowledged || 0} / awaiting ${c.awaiting || 0}` : base;
}

/** `/broadcast status <id>` -> { id } | null (anything else after "status" is just message text). */
export function parseStatusArgs(arg) {
  const m = /^status\s+(bc_[0-9a-f]+)\s*$/.exec(String(arg || '').trim());
  return m ? { id: m[1] } : null;
}

const BC_RE = /^(\u{1F6A8} URGENT|\u{1F4E3}) BROADCAST from ([^\n]*?): ([\s\S]*?)(?:\n\(ack with \/ack (bc_[0-9a-f]+)\))?$/u;
/** Recognise a broadcast line in the slot stream -> { urgent, sender, text, ackId } | null. */
export function parseBroadcastText(text) {
  const m = BC_RE.exec(String(text || ''));
  return m ? { urgent: m[1] !== '\u{1F4E3}', sender: m[2], text: m[3], ackId: m[4] || null } : null;
}

export const ACK_USAGE = 'Usage: /ack <broadcast id>';
export function parseAckArgs(arg) {
  const id = String(arg || '').trim();
  return /^bc_[0-9a-f]+$/.test(id) ? { ok: true, id } : { ok: false, message: ACK_USAGE };
}
