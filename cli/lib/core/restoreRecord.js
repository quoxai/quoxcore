/**
 * QUOXIDENTITY AS-18 (owner 2026-11-18: "we keep a record of what's active in case of shut down?" and "could it even
 * recognise when there has been a restart and offer to do it"). The client half of the durable restore record:
 *   - procInfo: the cwd and --model of a pane's claude process, so the periodic `quox sessions report` carries them;
 *   - atShutdown / recordRows: the collector's restore points for THIS host -> what was running when the box went down;
 *   - bootFacts / rebootOffer: on the first quox or Quoxon start after a boot (per boot id, remembered under ~/.quox),
 *     the one-line offer "The box restarted at HH:MM; N sessions were running. Restore them? (y / pick / n)".
 * Everything that touches the box is injected, so tests run on fakes. Nothing here starts anything.
 */
import os from 'node:os';
import nodeFs from 'node:fs';
import path from 'node:path';
import { RESUMABLE_NAME } from './savedConversations.js';

const M = 60000;
export const SHUTDOWN_WINDOW_MS = 15 * M; // the report runs every 2 minutes: one missed beat plus slack
export const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/;
const lc = (v) => String(v || '').toLowerCase();
const strip = (v) => String(v ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, '');

/** The model a claude command line asked for (`--model X` or `--model=X`), or null. */
export function modelFromArgs(args) {
  const a = Array.isArray(args) ? args : [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--') break;
    const v = a[i] === '--model' ? a[i + 1] : (String(a[i]).startsWith('--model=') ? String(a[i]).slice(8) : null);
    if (v != null) return MODEL_RE.test(v) ? v : null;
  }
  return null;
}

/** /proc/<pid>/cwd and the --model on /proc/<pid>/cmdline. -> { cwd, model } (each null when unknown). Linux only. */
export function procInfo(pid, { fs = nodeFs } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  let cwd = null; let model = null;
  try { const c = fs.readlinkSync(`/proc/${pid}/cwd`); if (typeof c === 'string' && path.isAbsolute(c)) cwd = c; } catch { /* not ours / gone */ }
  try { model = modelFromArgs(String(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')).split('\0')); } catch { /* gone */ }
  return cwd || model ? { cwd, model } : null;
}

/**
 * The restore points that were running when the box went down: last seen before the boot, within SHUTDOWN_WINDOW_MS of
 * the newest such report. bootMs unknown: within the window of the newest report at all.
 */
export function atShutdown(points, { bootMs = null, windowMs = SHUTDOWN_WINDOW_MS } = {}) {
  const list = (Array.isArray(points) ? points : []).filter((p) => p && Number.isFinite(Date.parse(p.last_seen_at)));
  const before = Number.isFinite(bootMs) ? list.filter((p) => Date.parse(p.last_seen_at) <= bootMs) : list;
  if (!before.length) return [];
  const newest = Math.max(...before.map((p) => Date.parse(p.last_seen_at)));
  return before.filter((p) => Date.parse(p.last_seen_at) >= newest - windowMs);
}

/** Restore points -> engine rows: { name (quox- stripped), sessionId (UUID or null), agent, slot, cwd, model, lastActive, lastSeen }. */
export function recordRows(points) {
  const out = [];
  const seen = new Set();
  for (const p of Array.isArray(points) ? points : []) {
    if (!p) continue;
    const name = strip(p.name).replace(/^quox-/, '');
    if (!RESUMABLE_NAME.test(name) || seen.has(lc(name))) continue;
    seen.add(lc(name));
    const la = Date.parse(p.last_active);
    out.push({
      name,
      sessionId: typeof p.conversation_id === 'string' && SESSION_UUID_RE.test(p.conversation_id) ? p.conversation_id.toLowerCase() : null,
      agent: /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(String(p.agent || '')) ? p.agent : null,
      slot: /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(String(p.slot || '')) ? p.slot : null,
      cwd: typeof p.cwd === 'string' && path.isAbsolute(p.cwd) && !/[\x00-\x1f\x7f]/.test(p.cwd) ? p.cwd : null,
      model: typeof p.model === 'string' && MODEL_RE.test(p.model) ? p.model : null,
      lastActive: Number.isFinite(la) ? la : Date.parse(p.last_seen_at),
      lastSeen: Date.parse(p.last_seen_at),
    });
  }
  return out;
}

/** Boot facts from /proc: { bootId, bootMs } (btime from /proc/stat). Each null when unreadable. */
export function bootFacts({ fs = nodeFs } = {}) {
  let bootId = null; let bootMs = null;
  try { const v = String(fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')).trim(); if (/^[0-9a-f-]{8,64}$/i.test(v)) bootId = v.toLowerCase(); } catch { /* not Linux */ }
  try { const m = /^btime\s+(\d+)/m.exec(String(fs.readFileSync('/proc/stat', 'utf8'))); if (m) bootMs = Number(m[1]) * 1000; } catch { /* not Linux */ }
  return { bootId, bootMs };
}

export const OFFER_PATH = () => path.join(os.homedir(), '.quox', 'restore', 'boot-offer.json');

const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);

/** The one offer line (UTC clock, as the rest of the restore lines). */
export function rebootOfferLine({ bootMs, count }) {
  const at = Number.isFinite(bootMs) ? ` at ${hhmm(bootMs)} UTC` : '';
  return `The box restarted${at}; ${count} session${count === 1 ? ' was' : 's were'} running. Restore them? (y / pick / n)`;
}

/**
 * Once per boot: when the record shows sessions running at shutdown that are not running now, -> { line, names,
 * bootId, bootMs }; else null. The boot id is remembered (0600) the moment an offer is made, so the next start of
 * quox or Quoxon in the same boot stays quiet. Never starts anything. live: lower-case names and conversation ids.
 * points: () => Promise<restore points> (the collector read), only called when this boot has not been offered yet.
 */
export async function rebootOffer({ fs = nodeFs, statePath = OFFER_PATH(), facts = () => bootFacts({ fs }), points, live = () => new Set(), nowMs = Date.now() } = {}) {
  const { bootId, bootMs } = facts() || {};
  if (!bootId) return null;
  try {
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (st && lc(st.boot_id) === lc(bootId)) return null; // already offered (or nothing to offer) this boot
  } catch { /* first start this boot */ }
  let pts;
  try { pts = await points(); } catch { return null; } // the record could not be read: say nothing, try at the next start
  const remember = (offered) => {
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(statePath, JSON.stringify({ boot_id: bootId, checked_at: new Date(nowMs).toISOString(), offered }), { mode: 0o600 });
    } catch { /* best effort */ }
  };
  const L = live() || new Set();
  const rows = recordRows(atShutdown(pts, { bootMs })).filter((r) => !L.has(lc(r.name)) && !(r.sessionId && L.has(lc(r.sessionId))));
  remember(rows.length > 0);
  if (!rows.length) return null;
  return { line: rebootOfferLine({ bootMs, count: rows.length }), names: rows.map((r) => r.name), bootId, bootMs };
}

/** The hitl post for the same offer (posted once, by whoever made the offer). */
export function rebootOfferPost({ host, offer }) {
  return `${strip(host)}: ${offer.line.replace(/ \(y \/ pick \/ n\)$/, '')} (${offer.names.join(', ')}). Restore on that box: quox sessions restore, or /restore in Quoxon.`;
}

/** The answer to the offer: y -> '/restore go', pick -> '/restore' (the list to shape), n -> null with a line. */
export function rebootAnswer(text) {
  const t = String(text || '').trim().toLowerCase();
  if (/^(y|yes)$/.test(t)) return { run: '/restore go' };
  if (/^(p|pick)$/.test(t)) return { run: '/restore' };
  if (/^(n|no)$/.test(t)) return { run: null, line: 'Not restored. /restore shows them any time.' };
  return null;
}

/** Verbs that never carry the offer: the timer's own report, restore itself, and the wrappers that hand the terminal to tmux. */
export const CLI_OFFER_SKIP = /^(?:sessions (?:report|heartbeat|restore|restart)|restore|claude|codex|wrap|tui|login|logout)(?:\s|$)/;

/**
 * AS-18: the same once-per-boot offer on the first interactive `quox <verb>` after a boot (the CLI has no y here, so it
 * names the verb). Only on a terminal (the 2-minute report timer and agents' tool calls never see it, nor use it up).
 * check() -> offer | null (rebootOffer on this box); post(text) sends the hitl line. -> the offer, or null.
 */
export async function cliRebootNotice({ command = '', isTTY = false, host = os.hostname(), check, post, write }) {
  if (!isTTY || CLI_OFFER_SKIP.test(String(command))) return null;
  let offer = null;
  try { offer = await check(); } catch { offer = null; }
  if (!offer) return null;
  write(`Ⓠ QUOX │ restore │ ${offer.line.replace(/ Restore them\? \(y \/ pick \/ n\)$/, '')} Restore them: quox sessions restore (or --dry-run to look first)\n`);
  try { await post(rebootOfferPost({ host, offer })); } catch { /* the line on screen stands */ }
  return offer;
}
