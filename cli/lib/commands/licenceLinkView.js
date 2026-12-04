/**
 * QUOXON (owner 2026-11-05): the render layer for `quox setup license link`.
 *
 * The owner linked the wrong licence twice in one day (one granting 0
 * plugins) because neither the web page nor the CLI said what was being
 * picked. This view frames the code and link, counts the code down live,
 * and on approval names WHAT was linked: licence id, plan, plugins, seats.
 *
 * Everything here is pure (strings in, strings out) so it is testable without
 * a terminal. Colour comes from the house QuoxGlyph module (lib/core/
 * quoxglyph.js: line grammar, brand gradient, status colours) and the spinner
 * frames from the TUI's house spinner; nothing here invents a parallel style.
 * With colour off every function returns plain lines with no escape codes.
 */

import { line, setColor, GRAD, STATUS, celebrate } from '../core/quoxglyph.js';
import { SPIN_FRAMES } from '../quoxon/slashSpinner.js';
import { motionAllowed } from '../quoxon/motion/clock.js';

const R = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const UNDERLINE = '\x1b[4m';
const fg = ([r, g, b]) => `\x1b[38;2;${r};${g};${b}m`;
const AMBER = STATUS.warn.rgb;
const GREEN = STATUS.ok.rgb;

// eslint-disable-next-line no-control-regex
const ESC = /\x1b\]8;;[^\x07]*\x07|\x1b\[[0-9;]*[A-Za-z]/g;
/** Visible width: escape codes stripped, one column per code point. */
const vis = (s) => [...String(s).replace(ESC, '')].length;
const padTo = (s, w) => s + ' '.repeat(Math.max(0, w - vis(s)));

/** Run a QuoxGlyph render with colour forced on or off, then hand control back to auto. */
function withColor(color, fn) {
  setColor(color);
  try { return fn(); } finally { setColor(null); }
}

/** Should this terminal get colour? Same rule as quoxglyph, decided for an injected stream. */
export function colorFor(term, env = process.env) {
  if (env.QUOX_COLOR === '0') return false;
  if (env.QUOX_COLOR === '1' || env.QUOX_COLOR === '2') return true;
  return Boolean(term && term.isTTY) && !env.NO_COLOR;
}

/** Should the waiting line animate? TTY only, and never under reduced motion. */
export const animateFor = (term, env = process.env) => motionAllowed(Boolean(term && term.isTTY), env);

/** m:ss, floored at 0:00. */
export function fmtCountdown(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** WQXP-7T4K -> "W Q X P - 7 T 4 K". */
export const spacedCode = (code) => [...String(code || '')].join(' ');

/** Paint text in the brand gradient (per visible character), bold. */
function gradient(text) {
  const chars = [...text];
  const last = Math.max(1, chars.length - 1);
  return BOLD + chars.map((ch, i) => (ch === ' ' ? ch
    : fg(GRAD[0].map((v, k) => Math.round(v + (GRAD[1][k] - v) * (i / last)))) + ch)).join('') + R;
}

/** ▰▰▰▱▱ in the brand gradient, for a 0..1 ratio. */
function bar(ratio, width = 10) {
  const filled = Math.max(0, Math.min(width, Math.round(ratio * width)));
  const last = Math.max(1, width - 1);
  let out = '';
  for (let i = 0; i < filled; i++) out += fg(GRAD[0].map((v, k) => Math.round(v + (GRAD[1][k] - v) * (i / last)))) + '▰';
  return out + (filled ? R : '') + DIM + '▱'.repeat(width - filled) + R;
}

/** OSC 8 hyperlink whose visible text is the full URL, so it is clickable either way. */
const hyperlink = (url) => `\x1b]8;;${url}\x07${UNDERLINE}${fg(GRAD[0])}${url}${R}\x1b]8;;\x07`;

/**
 * A rounded frame around rows (already styled). The title sits in the top
 * border. The frame grows to fit its widest row (a URL is never clipped).
 */
function frame(rows, { title = '', cols = 80, tint = null } = {}) {
  const b = (s) => (tint ? fg(tint) + s + R : DIM + s + R);
  const titleText = title ? ` ${title} ` : '';
  const inner = Math.max(44, Math.min(Math.max(44, cols - 6), 76), ...rows.map((r) => vis(r) + 4), vis(titleText) + 4);
  const top = b('╭─') + titleText + b('─'.repeat(Math.max(0, inner - 1 - vis(titleText))) + '╮');
  const body = rows.map((r) => b('│') + padTo(`  ${r}`, inner) + b('│'));
  const bottom = b('╰' + '─'.repeat(inner) + '╯');
  return [top, ...body, bottom].map((l) => `  ${l}`).join('\n');
}

/** Greedy wrap of items into lines no wider than `width`, joined by `sep`. */
function wrapList(items, width, sep = ' · ') {
  const lines = [];
  let cur = '';
  for (const item of items) {
    const next = cur ? cur + sep + item : item;
    if (cur && vis(next) > width) { lines.push(cur); cur = item; } else cur = next;
  }
  if (cur) lines.push(cur);
  return lines;
}

const minutes = (ms) => Math.max(1, Math.round(ms / 60000));

/**
 * The card shown while the code waits for approval.
 * @param {{userCode:string,url:string,remainingMs:number,color:boolean,cols?:number}} o
 */
export function renderLinkCard({ userCode, url, remainingMs, color, cols = 80 }) {
  const header = withColor(color, () => line('quox', 'licence link', { result: 'approve on quox.ai', status: 'busy' }));
  if (!color) {
    return [
      header,
      `Open ${url} and enter this code:`,
      '',
      `    ${userCode}`,
      '',
      `The code is good for ${minutes(remainingMs)} minutes.`,
      'Pick the licence you want on quox.ai: this instance gets exactly what you approve.',
      'Waiting for approval...',
    ].join('\n');
  }
  const label = (s) => `${DIM}${s.padEnd(11)}${R}`;
  const rows = [
    '',
    `${label('Your code')}${gradient(spacedCode(userCode))}`,
    '',
    `${label('Open')}${hyperlink(url)}`,
    `${label('Expires in')}${bar(1)} ${BOLD}${fmtCountdown(remainingMs)}${R}`,
    '',
    `${fg(AMBER)}Pick the licence you want on quox.ai.${R}`,
    `${DIM}This instance gets exactly what you approve.${R}`,
  ];
  return [header, frame(rows, { title: `${BOLD}Link this instance${R}`, cols })].join('\n');
}

/**
 * One frame of the live waiting line (TTY only): spinner, label, countdown.
 * @param {{frame:number,remainingMs:number,totalMs?:number,color:boolean,note?:string}} o
 */
export function renderWaitingLine({ frame: i, remainingMs, totalMs = 600000, color, note = '' }) {
  const spin = SPIN_FRAMES[i % SPIN_FRAMES.length];
  const left = `${fmtCountdown(remainingMs)} left`;
  const extra = note ? ` · ${note}` : '';
  if (!color) return `${spin} Waiting for approval on quox.ai · ${left}${extra}`;
  const ratio = totalMs > 0 ? remainingMs / totalMs : 0;
  const tone = ratio < 0.2 ? fg(AMBER) : '';
  return `  ${fg(GRAD[0])}${spin}${R} Waiting for approval on quox.ai ${DIM}│${R} ${bar(ratio)} ${tone}${BOLD}${left}${R}${note ? `${DIM}${extra}${R}` : ''}`;
}

const bareId = (raw) => String(raw).split('@')[0];
const orgAllowance = (raw) => {
  const m = /@orgs=(\d+)/.exec(String(raw));
  return m ? Number(m[1]) : null;
};

/**
 * What was linked, from the approved lease plus the read-back of
 * GET /api/setup/licensing/entitlements (the route `quox licence status`
 * reads). The read-back wins where it has the licence; the lease is the
 * fallback, so a failed read never hides what was activated.
 *
 * @returns {{license_id, plans:string[], entitlements:string[], seats:Array<{plugin,used,total}>, warnings:string[], servers?:{used,total}}}
 */
export function linkedDetails(lease = {}, status = null, poll = {}) {
  const id = lease.license_id || null;
  const row = (status && Array.isArray(status.licenses))
    ? status.licenses.find((l) => l && l.license_id === id) : null;

  let rawEntitlements;
  let plans;
  if (row) {
    rawEntitlements = row.entitlements || [];
    plans = row.plans || [];
  } else {
    const raw = lease.entitlements || [];
    plans = raw.filter((e) => String(e).toLowerCase().startsWith('plan.')).map((e) => bareId(e).slice(5).toLowerCase()).filter(Boolean);
    rawEntitlements = raw.filter((e) => !String(e).toLowerCase().startsWith('plan.'));
  }

  const bands = (status && status.org_bands && typeof status.org_bands === 'object') ? status.org_bands : {};
  const entitlements = [...new Set(rawEntitlements.map(bareId))];
  const seats = [];
  for (const raw of rawEntitlements) {
    const plugin = bareId(raw);
    const band = bands[plugin];
    if (band) seats.push({ plugin, used: Number(band.assigned_count ?? 0), total: Number(band.allowance ?? 0) });
    else if (orgAllowance(raw) != null) seats.push({ plugin, used: null, total: orgAllowance(raw) });
  }

  const out = { license_id: id, plans, entitlements, seats, warnings: entitlements.length === 0 ? ['zero_entitlements'] : [] };
  // Server seats travel only when the poll response carries them (the
  // control plane sends max_servers and bound; additive, never guessed).
  if (poll && poll.max_servers != null) {
    out.servers = { used: Array.isArray(poll.bound) ? poll.bound.length : null, total: Number(poll.max_servers) };
  }
  return out;
}

const seatText = (s) => (s.used == null ? `${s.plugin} up to ${s.total} orgs` : `${s.plugin} ${s.used} of ${s.total} orgs`);
const leaseText = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : null;
};

/** The exact command that unlinks this licence and starts a fresh link. */
export function relinkCommand(licenseId, profile) {
  const q = profile ? `quox -p ${profile}` : 'quox';
  return `${q} setup license deactivate --license-id ${licenseId} --yes && ${q} setup license link`;
}

/**
 * The result after approval: compact, celebratory when the licence grants
 * something, amber with the one fix command when it grants nothing.
 * @param {ReturnType<typeof linkedDetails>} d
 * @param {{color:boolean, cols?:number, leaseExpiresAt?:string, profile?:string, readBackError?:string}} o
 */
export function renderLinkedCard(d, { color, cols = 80, leaseExpiresAt = null, profile = null, readBackError = null } = {}) {
  const zero = d.warnings.includes('zero_entitlements');
  const header = withColor(color, () => (zero
    ? line('quox', 'licence linked', { result: 'grants 0 plugins', status: 'warn' })
    : line('quox', 'licence linked', { result: color ? celebrate('instance activated') : 'instance activated', status: 'ok', max: 400 })));
  const plan = d.plans.length ? d.plans.join(', ') : '(none on this licence)';
  const renews = leaseText(leaseExpiresAt);
  const fix = relinkCommand(d.license_id, profile);
  const warnText = 'This licence grants 0 plugins, so nothing unlocks. You may have picked the wrong licence on quox.ai.';
  const readBack = readBackError
    ? `Could not read the licence details back (${readBackError}). Showing what the lease carried; run \`quox licence status\` to check.`
    : null;

  if (!color) {
    const out = [header];
    if (readBack) out.push(readBack);
    out.push(`Licence: ${d.license_id}`);
    out.push(`Plan: ${plan}`);
    out.push(`Plugins (${d.entitlements.length}): ${d.entitlements.join(', ') || 'none'}`);
    if (d.seats.length) out.push(`Seats: ${d.seats.map(seatText).join(', ')}`);
    if (d.servers) out.push(`Servers: ${d.servers.used ?? '?'} of ${d.servers.total} in use`);
    if (renews) out.push(`Lease renews by: ${renews}`);
    if (zero) {
      out.push(`⚠ ${warnText}`);
      out.push('Unlink it and link the right one:');
      out.push(`    ${fix}`);
    } else {
      out.push('This instance is activated. No key was ever pasted into it.');
    }
    return out.join('\n');
  }

  const label = (s) => `${DIM}${s.padEnd(10)}${R}`;
  const width = Math.min(Math.max(44, cols - 6), 76) - 14;
  const rows = [
    `${label('Licence')}${BOLD}${d.license_id}${R}`,
    `${label('Plan')}${d.plans.length ? gradient(plan) : `${DIM}${plan}${R}`}`,
  ];
  if (zero) {
    rows.push(`${label('Plugins')}${fg(AMBER)}${BOLD}0${R}${fg(AMBER)} entitled${R}`);
  } else {
    const list = wrapList(d.entitlements, width);
    rows.push(`${label('Plugins')}${BOLD}${d.entitlements.length}${R} ${DIM}entitled${R}`);
    for (const l of list) rows.push(`${' '.repeat(10)}${fg(GREEN)}${l}${R}`);
  }
  for (const [n, s] of d.seats.entries()) {
    const ratio = s.used == null || !s.total ? 0 : s.used / s.total;
    const text = s.used == null ? `up to ${s.total} orgs` : `${s.used} of ${s.total} orgs`;
    rows.push(`${label(n === 0 ? 'Seats' : '')}${s.plugin} ${bar(ratio, 6)} ${text}`);
  }
  if (d.servers) rows.push(`${label('Servers')}${d.servers.used ?? '?'} of ${d.servers.total} in use`);
  if (renews) rows.push(`${label('Lease')}${DIM}renews by ${renews}${R}`);

  const title = zero
    ? `${fg(AMBER)}${BOLD}${STATUS.warn.glyph} Linked, but it grants 0 plugins${R}`
    : `${fg(GREEN)}${BOLD}${STATUS.ok.glyph} Licence linked${R}`;
  const out = [header];
  if (readBack) out.push(`  ${fg(AMBER)}${readBack}${R}`);
  out.push(frame(rows, { title, cols, tint: zero ? AMBER : GREEN }));
  if (zero) {
    out.push(`  ${fg(AMBER)}${BOLD}${STATUS.warn.glyph}${R} ${fg(AMBER)}${warnText}${R}`);
    out.push(`    ${DIM}Unlink it and link the right one:${R}`);
    out.push(`    ${BOLD}${fix}${R}`);
  } else {
    out.push(`  ${DIM}No key was ever pasted into this instance.${R}`);
  }
  return out.join('\n');
}

/**
 * The live waiting indicator. On an animating TTY it redraws one line in
 * place every 80 ms (house spinner pace) with the countdown; with motion off
 * it draws once. `note()` prints a line above it without tearing the spinner.
 * `stop()` clears the line. Never used when the stream is not a TTY.
 */
export function startWaiting({ term, deadline, totalMs, color, animate, now = () => Date.now(), frameMs = 80 }) {
  let i = 0;
  let note = '';
  const draw = () => {
    term.write('\r\x1b[2K' + renderWaitingLine({ frame: i++, remainingMs: deadline - now(), totalMs, color, note }));
  };
  draw();
  const timer = animate ? setInterval(draw, frameMs) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  return {
    note(text) { note = text; draw(); },
    stop() {
      if (timer) clearInterval(timer);
      term.write('\r\x1b[2K');
    },
  };
}
