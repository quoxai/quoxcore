/**
 * QLOOP-LIVE: render loop events as QuoxGlyph lines (`quox loop watch`).
 *   ∞ QLOOP │ turn 3/10 │ wrote report.md · 41s ✔
 *
 * Pure: event in, string out, so the watch loop, the tests and anything else that wants the same
 * voice (the TUI card's observe lines) share one renderer. The ∞ icon is claimed here by extending
 * the exported registry at import time (the vendored quoxglyph.js is source-locked to the package).
 */

import { ICONS, STATUS, brandName } from './quoxglyph.js';

ICONS.qloop = '∞ QLOOP';

const R = '\x1b[0m', DIM = '\x1b[2m';
const colourOn = () => brandName('x y') !== 'x y';

function oneLine(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return [...t].length > n ? `${[...t].slice(0, n - 1).join('')}…` : t;
}

/** "41s", "1m12s", "2h03m" */
export function elapsedLabel(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

/** One QLOOP line: icon+name, verb, optional result, optional status glyph. Result is NOT budget-truncated here (callers cap it). */
export function loopLine(verb, result, status) {
  const col = colourOn();
  const sep = col ? `${DIM}│${R}` : '│';
  let out = `${brandName(ICONS.qloop)} ${sep} ${verb}`;
  if (result) out += ` ${sep} ${result}`;
  const s = status && STATUS[status];
  if (s) out += ' ' + (col && s.rgb ? `\x1b[38;2;${s.rgb[0]};${s.rgb[1]};${s.rgb[2]}m${s.glyph}${R}` : s.glyph);
  return out;
}

const OBSERVE_STATUS = { interval: 'busy', milestone: 'ok', error: 'fail', approval: 'warn', stall: 'warn' };

/**
 * @param {object} e   a loop event (design section 1)
 * @param {object} ctx { title, maxTurns, startedMs, spool }
 * @returns {string[]} lines to print (may be empty)
 */
export function renderEvent(e, ctx = {}) {
  const max = ctx.maxTurns ? `/${ctx.maxTurns}` : '';
  const since = ctx.startedMs ? ` · ${elapsedLabel(Date.parse(e.at) - ctx.startedMs)}` : '';
  switch (e.type) {
    case 'loop.started': {
      const scope = Array.isArray(e.scope) && e.scope.length ? e.scope.join(',') : 'none';
      return [loopLine('started', `host ${e.host} · ${e.backend} · scope ${oneLine(scope, 60)}${e.max_turns ? ` · ${e.max_turns} turns max` : ''}`, 'busy')];
    }
    case 'loop.turn.started':
      return ctx.spool ? [loopLine(`turn ${e.turn}${max}`, 'working', 'busy')] : [];
    case 'loop.turn.output':
      return ctx.spool ? String(e.chunk).replace(/\n+$/, '').split('\n').map((l) => `  │ ${l}`) : [];
    case 'loop.turn.tool': {
      if (e.note) return [loopLine(`turn ${e.turn}`, `${e.tool} no result (${oneLine(e.note, 60)})${since}`, 'warn')];
      if (e.denied) return [loopLine(`turn ${e.turn}`, `${e.tool} denied: ${oneLine(e.denied, 60)}${since}`, 'warn')];
      return [loopLine(`turn ${e.turn}`, `${e.tool} ${e.ok ? 'ok' : 'failed'}${e.ms ? ` ${e.ms}ms` : ''}${since}`, e.ok ? 'ok' : 'fail')];
    }
    case 'loop.turn.completed':
      return [loopLine(`turn ${e.turn}${max}`, `${oneLine(e.summary, 70)}${since}`, 'ok')];
    case 'loop.observe':
      if (e.kind === 'milestone') return [loopLine('milestone', oneLine(e.text, 100), 'ok')];
      return [loopLine(e.kind === 'interval' ? 'status' : e.kind, oneLine(e.text, 110), OBSERVE_STATUS[e.kind] || 'busy')];
    case 'loop.ward':
      if (e.status === 'pending') return []; // announced, not yet witnessed: nothing to say yet
      return [loopLine('receipt', `${String(e.envelope_id).slice(0, 12)} ${e.status}`, e.status === 'WITNESSED' ? 'ok' : 'warn')];
    case 'loop.approval':
      return [loopLine('approval', `${oneLine(e.what, 90)} (${e.checkpoint_id})`, 'warn')];
    case 'loop.finished': {
      // Only a clean completion is a tick. completed_with_errors and a halt / interruption warn; a failure fails. The reason is
      // whole (a wrapped line beats a cut sentence) and loses the raw component prefix the spawner puts first.
      const status = e.state === 'completed' ? 'ok' : e.state === 'failed' ? 'fail' : 'warn';
      const wit = e.receipts != null ? `, ${e.witnessed}/${e.receipts} witnessed` : '';
      const reason = String(e.reason || '').replace(/\s+/g, ' ').trim().replace(/^[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*:\s+/, '');
      const why = e.state !== 'completed' && reason ? `: ${reason}` : '';
      return [loopLine(oneLine(ctx.title || 'loop', 48), `${e.state}, ${e.turns} turn${e.turns === 1 ? '' : 's'}${wit}${why}`, status)];
    }
    default:
      return [];
  }
}

/** Exit code for a finished loop: 0 completed (also with errors), 1 failed, 2 halted by a human, 3 interrupted. */
export function exitCodeFor(state) {
  switch (state) {
    case 'completed': case 'completed_with_errors': return 0;
    case 'halted': return 2;
    case 'interrupted': return 3;
    default: return 1;
  }
}
