/**
 * QUOXON view layer (Ink 6, React.createElement). Width-aware everywhere,
 * horizontal rules only (no side borders), semantic colour, mono-safe.
 */
import { toolCardLines } from './toolCards.js';
import { DelegationDragon, delegationDragonLines } from './delegationDragon.js';
import React from 'react';
import chalk from 'chalk';
import { Box, Text, useStdout } from 'ink';
import stringWidth from 'string-width';
import { graphemes, lineCol, selection, composerFrom } from './textBuffer.js';

const h = React.createElement;
/** Coloured runs (from theme.paintLine/paintRuns) as Text children; the characters are unchanged. */
const runs = (rs) => rs.map((r, i) => (r.role ? h(Text, { key: i, color: c(r.role) }, r.text) : r.text));

import { COLORS, MODE_COLOR, MIN_COLS, mono, c, clampCols, clip, paintLine, paintRuns, agentColor, proto, toneText, stripMarks, providerOf, providerColor } from './theme.js';
import { reducedMotion, motionAllowed } from './motion/clock.js';
import { ruleColors, ringStep, ringMode } from './motion/ring.js';
import { useFrame } from './motion/frame.js';
import { rgbStr, hexRgb, mix, clamp01, mixOk, pulse01 } from './motion/color.js';
import { revealCells, TIMING } from './motion/reveal.js';
import { handoffFrame } from './motion/level.js';
import { dividerRuleEl } from './dividerRule.js';
import * as themeNs from './theme.js';
import { qArt, qArtFrame } from '../core/banner.js';
import { cmd } from './palette.js';
import { themeRole, layoutRows, expandLines, limitGrid } from './rows.js';
import { wrapHang } from './objects/model.js';
import { Markdown, wrapCell, markdownRows, wrapRows, WText, Heading } from './markdown.js';
import { parseAsk, keysLabel, askText } from './ask.js';
import { parseAsideNote } from './asideView.js';
import { formatSlotBody, inlineable, codeRows, GUTTER } from './slotFormat.js';
import { inputFieldRows } from './inputFields.js';
import { clipVisible, CMD_CARD_MAX, isCutText } from './approvalFacts.js';
import { scriptRows, runCardFooter, runWaitingNote, runSenderLine, ownerRouteRow, inertRunCmd } from './slotRun.js';
import { BACKGROUND_NOTE } from './backgroundWork.js';
import { termRows } from './term.js';
import { cellWidth, ambiguousWide } from './cells.js';
import { welcomeModel } from './welcome.js';
import { Q_GLYPH, qColor, stateWord, indicatorState, fmtTokens, wordFrame, wordColor } from './indicator.js';

import { qSize, qDims, orbitFrame, qLines, labSize, introPlan, qCells, cellsToAnsi, INTRO_MS } from './qart.js';
import { glyphStill, glyphMode, colorDepth } from './qglyph.js';
export { INTRO_MS };
import { QGlyph, cellNodes } from './qmotion.js';
import { CLIPS as DRAGON_CLIPS, clipCells } from './qdragonScenes.js';
import { dragonLayout } from './qdragon.js';
import { ObjectView } from './objects/view.js';
import { aoclLineSegs, aoclTableLines } from './aocl.js';
import { cardLines, wrapText, loopPinned } from './loopCard.js';
import { orgLabel } from './orgLabel.js';
import { CHAT_AGENT } from './session.js';
export { COLORS, MODE_COLOR, MIN_COLS, clampCols, clip, reducedMotion };

// ---- working indicator (the one animated line) -------------------------------------------------
export const KANA = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ';
export const RAIN = 4;
const G0 = [56, 189, 248], G1 = [168, 85, 247];

/** Pure frame: array of { ch, rgb, bold } for tick t. rand is injectable for tests. */
export function rainFrame(t, rand = Math.random) {
  return Array.from({ length: RAIN }, (_, i) => {
    const ch = KANA[Math.floor(rand() * KANA.length)];
    const k = ((t + i * 3) % 16) / 15;
    const m = k < 0.5 ? k * 2 : 2 - k * 2;
    return { ch, rgb: G0.map((v, j) => Math.round(v + (G1[j] - v) * m)), bold: i === RAIN - 1 };
  });
}
export const STATIC_RAIN = 'ｸｵｯｸ'.slice(0, RAIN);

export function describeActivity(state) {
  const running = state.blocks.filter(b => b.kind === 'tool' && b.status === 'running');
  if (state.approvals.length) return 'Waiting for approval';
  if (running.length) { const r = running[running.length - 1]; return r.agentName ? `Delegating to ${r.agentName}` : `Running ${r.tool}`; }
  if (state.turn?.status === 'interrupting') return 'Stopping';
  return state.turn?.stage || 'Working';
}

/** Clip to `w` columns, ending in … when anything was cut. */
function clipCols(t, w) {
  if (stringWidth(t) <= w) return t;
  if (w <= 0) return '';
  let o = '';
  for (const g of graphemes(t)) { if (stringWidth(o + g) > w - 1) break; o += g; }
  return `${o}…`;
}

/**
 * TUI-POLISH (owner 2026-11-12, a 72-column footer spilled its last "p" onto the next row): fit the busy footer to
 * `room` columns. The lowest-priority parts go first: token count, then the long Esc hint shortens, then the detail
 * clips with … (or goes), then the Esc hint goes, then the word itself clips. The elapsed seconds stay to the last.
 * `fixed` = columns the caller draws beside the word (the handoff track). -> { word, detail, tail } (separators included).
 */
export function fitFooter({ word, detail = '', secs = '', tokens = '', esc = '', escShort = 'Esc', detailSep = ' · ', fixed = 0 }, room) {
  const st = { word, detail, tokens, esc };
  const make = () => {
    const bits = [secs, st.tokens, st.esc].filter(Boolean);
    return { word: st.word, detail: st.detail ? `${detailSep}${st.detail}` : '', tail: bits.length ? `${st.detail ? ' · ' : ' '}${bits.join(' · ')}` : '' };
  };
  const width = (f) => fixed + stringWidth(f.word) + stringWidth(f.detail) + stringWidth(f.tail);
  let f = make();
  const fits = () => { f = make(); return width(f) <= room; };
  if (fits()) return f;
  st.tokens = ''; if (fits()) return f;
  if (st.esc && escShort && st.esc !== escShort) { st.esc = escShort; if (fits()) return f; }
  if (st.detail) {
    const keep = stringWidth(st.detail) - (width(f) - room);
    st.detail = keep >= 8 ? clipCols(st.detail, keep) : '';
    if (fits()) return f;
  }
  st.esc = ''; if (fits()) return f;
  st.word = clipCols(st.word, Math.max(1, room - fixed - stringWidth(f.tail)));
  if (fits()) return f;
  return { word: clipCols(word, Math.max(1, room - fixed)), detail: '', tail: '' };
}

/**
 * The one animated status line. It owns no timer: the app's motion clock re-renders it (frames while motion
 * is on, once a second otherwise) and passes `now`. `motion` false = static word and colour (reduced motion);
 * colour is separately off under NO_COLOR.
 */
export const Working = ({ activity, since, interrupting, escLabel, state, failing = false, tokens = 0, act = null, now: nowProp, motion = !reducedMotion(), handoff = false, width = null }) => {
  const now = useFrame(nowProp);
  const quiet = !motion;
  const t = Math.floor(now / 120); // the indicator's colour periods are in 120 ms ticks
  const st = state || (act?.tone === 'wait' ? 'waiting' : indicatorState(act ? act.word : activity, failing));
  // A new word decodes in over DECODE_MS; remember when the current word first appeared.
  const wordKey = act ? act.word : null;
  const seenRef = React.useRef({ key: wordKey, at: Date.now() });
  if (seenRef.current.key !== wordKey) seenRef.current = { key: wordKey, at: now };
  const flashing = Boolean(act?.flash) && now - act.flash < 800;
  const secs = Math.max(0, Math.floor((now - since) / 1000));
  const q = h(QGlyph, { key: 'q', state: flashing ? 'failing' : st, ms: now, since: act?.flash ?? null, quiet }); // the perpetual Q (qglyph.js), driven by the shared clock
  // The word is ALL colour: one gradient sweeps across it (sky/violet/teal thinking, green writing, amber
  // waiting, red failed). While working it rains through itself (indicator.wordFrame): each letter on its own
  // clock, ~30% scrambled at a time, cascades of 2..4 half-width katakana resolving with a flash. Reduced
  // motion: a still, coloured, plain word. NO_COLOR: the motion stays, the colour goes. Elapsed, tokens and
  // hints are never scrambled.
  // Silent wait (FW1): after 3 s on one activity with no answer text, say what it is waiting on, live.
  const actSecs = act ? Math.max(0, Math.floor((now - act.since) / 1000)) : 0;
  const longWait = Boolean(act) && st === 'working' && actSecs >= 3 && act.word !== 'Writing';
  const waitTool = longWait && act.tool ? act.tool : null;
  const stale = longWait && !act.tool && (act.word === 'Sending' || act.word === 'Routing');
  const plain0 = clip(stateWord(st, stale ? 'Thinking' : (act ? act.word : activity)), 40);
  const scramble = st === 'working' && !quiet;
  const cst = st === 'working' && (act ? act.word : activity) === 'Writing' ? 'writing' : st;
  const detail0 = waitTool ? clip(`waiting on ${waitTool}`, 40) : (act?.detail && st !== 'failing' ? clip(act.detail, 28) : '');
  // Expressive: while delegating, a dot travels from Quox to the agent it is handing to (motion/level.js).
  const delegating = handoff && !quiet && st === 'working' && (act ? act.word : activity) === 'Delegating';
  const { stdout: so } = useStdout();
  const cols = width ?? ((so?.columns || 100) - 1); // one column of margin, like every other row (app.js cols)
  const narrow = cols + 1 < 60; // keep the line on one row: short hint, tokens still shown
  const tok = tokens > 0 ? `↓ ${fmtTokens(tokens)} tokens` : '';
  const hasEll = st !== 'failing';
  // TUI-POLISH: fit to the width ourselves (fitFooter): parts drop by priority, never a wrap, never a hint cut mid-word.
  const fit = fitFooter({
    word: `${plain0}${hasEll ? '…' : ''}`, detail: detail0, detailSep: delegating ? ' ' : ' · ', fixed: delegating ? 6 : 0,
    secs: st === 'failing' ? '' : `${waitTool ? actSecs : secs}s`, tokens: st === 'failing' ? '' : tok,
    esc: st === 'failing' ? '' : (interrupting ? 'stopping; waiting for the server to confirm' : (narrow ? 'Esc' : (escLabel || 'Esc to stop'))),
    escShort: interrupting ? 'stopping…' : 'Esc'
  }, Math.max(1, cols - 4)); // paddingLeft 2, the Q, one space
  const wordFits = fit.word === `${plain0}${hasEll ? '…' : ''}`;
  const plain = wordFits ? plain0 : fit.word;
  const cells = scramble ? wordFrame(plain, now, { since: seenRef.current.at }) : [...plain].map(ch => ({ ch, glyph: false, flash: false }));
  const n = cells.length;
  const wordNodes = cells.map((g, i) => h(Text, {
    key: i, bold: g.flash,
    color: mono() ? undefined : `rgb(${wordColor(cst, i, n, now, g.flash ? 'flash' : g.glyph ? 'glyph' : 'letter', quiet).join(',')})`
  }, g.ch));
  const ell = !hasEll || !wordFits ? null : h(Text, { key: 'e', color: mono() ? undefined : `rgb(${wordColor(cst, n, n + 1, now, 'letter', quiet).join(',')})` }, '…');
  const track = delegating ? h(Text, { key: 'ho' }, ' ', ...handoffFrame(now, 5, { mono: mono() }).map((cl, i) => h(Text, { key: i, color: cl.rgb ? rgbStr(cl.rgb) : undefined }, cl.ch))) : null;
  const word = h(Text, { wrap: 'truncate-end' }, h(Text, null, ...wordNodes, ell), track,
    fit.detail ? h(Text, { color: c('dim') }, fit.detail) : '');
  return h(Box, { paddingLeft: 2 }, q, h(Text, null, ' '), word, h(Text, { color: c('dim'), wrap: 'truncate-end' }, fit.tail));
};

// ---- drop-in reveals (motion/reveal.js) ------------------------------------------------------------
const KANA_RGB = [hexRgb('#38bdf8'), [58, 66, 82]];
const GLOW_RGB = [110, 231, 183];
/**
 * Render segments [{ t, color, bold }] as Text nodes. With `fx` = { e, timing } (seconds since the item
 * landed) the whole row decodes in along one edge; without it the output is exactly the plain segments.
 */
export function fxNodes(segs, fx, salt = 1) {
  const live = segs.filter(x => x && x.t);
  if (!fx || fx.e == null) return live.map((x, i) => h(Text, { key: i, color: x.color ? c(x.color) : undefined, bold: x.bold }, x.t));
  const total = live.reduce((n, x) => n + graphemes(x.t).length, 0);
  const runs = [];
  let offset = 0;
  for (const x of live) {
    const resolved = x.color ? c(x.color) : undefined;
    const base = typeof resolved === 'string' && /^#[0-9a-f]{6}$/i.test(resolved) ? hexRgb(resolved) : null; // palette role, hex or ansi256
    for (const cell of revealCells(x.t, fx.e, fx.timing, { offset, total, salt })) {
      let color, bold = false;
      if (cell.kind === 'kana') color = mono() ? undefined : rgbStr(mix(KANA_RGB[1], KANA_RGB[0], 0.35 + 0.65 * cell.g));
      else if (cell.kind === 'glow') { color = base ? rgbStr(mix(base, GLOW_RGB, 0.5 * cell.g)) : undefined; bold = cell.bold || Boolean(x.bold); }
      else if (cell.kind === 'plain') { color = x.color ? c(x.color) : undefined; bold = Boolean(x.bold); }
      const last = runs[runs.length - 1];
      if (last && last.color === color && last.bold === bold) last.t += cell.ch; else runs.push({ t: cell.ch, color, bold });
    }
    offset += graphemes(x.t).length;
  }
  return runs.map((r, i) => h(Text, { key: i, color: r.color, bold: r.bold }, r.t));
}

// ---- rows ------------------------------------------------------------------------------------
const STATUS_GLYPH = { running: '◐', ok: '✔', failed: '✖', denied: '⊘', effect_unknown: '⚠', unknown: '?' };
const STATUS_TONE = { running: 'sky', ok: 'ok', failed: 'fail', denied: 'warn', effect_unknown: 'warn', unknown: 'dim' };
const PROTO = { aee: ['⛓', 'AEE'], aocl: ['▤', 'AOCL'], volt: ['▣', 'VOLT'], ward: ['◉', 'WARD'] };

export const fmtDuration = (ms) => (ms == null ? '' : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);

export const Row = ({ glyph, tone, name, body, tail, cols }) => {
  const nameW = cols >= 70 ? 14 : 10;
  const used = 2 + 2 + nameW + 3;
  const room = Math.max(8, cols - used);
  // NO-TRUNCATE (owner 2026-11-17): a body or tail that does not fit the one line wraps under the name, never cut
  const b0 = String(body ?? '').replace(/\s+/g, ' '), t0 = String(tail ?? '').replace(/\s+/g, ' ');
  if (gw(b0) + (t0 ? gw(t0) + 3 : 0) > room) {
    return h(Box, { flexDirection: 'column', width: cols },
      h(Box, null,
        h(Box, { width: used, flexShrink: 0 }, h(Text, null, '  ', h(Text, { color: c(tone) }, glyph), ' ', h(Text, { bold: true, color: c('text') }, clip(name, nameW - 1).padEnd(nameW - 1)), h(Text, { color: c('dim') }, ' │ '))),
        h(Box, { flexGrow: 1, flexShrink: 1 }, h(WText, { color: c('text') }, b0))),
      t0 ? h(Box, { paddingLeft: used, width: cols }, h(WText, { color: c(tone) }, t0)) : null);
  }
  const tailStr = tail ? clip(tail, Math.max(8, Math.floor(room / 2))) : '';
  const bodyStr = clip(body, Math.max(4, room - (tailStr ? [...tailStr].length + 3 : 0)));
  return h(Box, null,
    h(Text, null, '  '), h(Text, { color: c(tone) }, glyph), h(Text, null, ' '),
    h(Text, { bold: true, color: c('text') }, clip(name, nameW - 1).padEnd(nameW - 1)), h(Text, { color: c('dim') }, ' │ '),
    h(Text, { color: c('text') }, bodyStr),
    tailStr ? h(Text, { color: c('dim') }, ' │ ') : null,
    tailStr ? h(Text, { color: c(tone) }, tailStr) : null);
};

// Tool ids are `<family>_<verb words>`. The family is the short label in the QuoxGlyph grammar
// (`✔ SEO │ summary │ 30 crawls · 2.4s`), never the whole id upper-cased.
const FAMILY = { quoxseo: 'SEO', quoxplan: 'PLAN', quoxsignal: 'SIGNAL', quoxflow: 'FLOW', lucid: 'LUCID', fleet: 'FLEET', memory: 'MEMORY', bastion: 'BASTION' };
export function toolLabel(id) {
  const t = String(id || 'tool');
  const i = t.indexOf('_');
  const pre = (i > 0 ? t.slice(0, i) : t).toLowerCase();
  const verb = i > 0 ? t.slice(i + 1).replace(/_+/g, ' ').trim() : '';
  const family = FAMILY[pre] || (pre.startsWith('quox') && pre.length > 4 ? pre.slice(4) : pre).toUpperCase();
  return { family, verb: verb || t };
}

const gw = (s) => graphemes(s).length;
/** Clip free text at a word or comma boundary; a single over-long token becomes just the ellipsis. */
function clipWords(text, max) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (gw(t) <= max) return t;
  if (max < 2) return '';
  const gs = graphemes(t).slice(0, max - 1).map(g => g.text).join('');
  const nextIsBreak = /[\s,]/.test(graphemes(t)[max - 1]?.text || '');
  const cut = nextIsBreak ? gs : gs.replace(/[^\s,]*$/, '');
  const kept = cut.replace(/[\s,]+$/, '');
  return kept ? kept + '…' : '…';
}

/**
 * A server result_summary fitted to `max` columns. `key: value, key: value` summaries read as
 * `value key` (numbers) or `key: value`; `k_total` supersedes `k` (k is the page, the total is the truth);
 * whole pairs are dropped from the end to fit (all of them when none fits), never cut mid-token.
 * Other text clips at a word boundary.
 */
export function fitResult(summary, max) {
  const raw = String(summary ?? '').replace(/\s+/g, ' ').trim();
  const parts = raw.split(/,\s*/);
  const pairs = parts.map(p => p.match(/^([A-Za-z_][\w ]*?):\s*(.+)$/));
  if (!raw || !pairs.every(Boolean)) return clipWords(raw, max);
  const map = new Map(pairs.map(m => [m[1].trim(), m[2].trim()]));
  const items = [];
  for (const [k, v] of map) {
    if (map.has(`${k}_total`)) continue;
    const key = k.replace(/_total$/, '').replace(/_+/g, ' ');
    items.push(/^-?\d+(\.\d+)?$/.test(v) ? `${v} ${key}` : `${key}: ${v}`);
  }
  for (let n = items.length; n > 0; n--) {
    const joined = items.slice(0, n).join(', ');
    if (gw(joined) <= max) return joined;
  }
  return ''; // not even one whole pair fits: show none rather than a value without its key
}

/**
 * The ignition glow's colour (expressive motion): `hex` flared by g 0..1. Dark terminals flare towards a warm
 * white, light ones towards amber (white would vanish on a light background). g 0 returns hex untouched.
 */
export function igniteColor(col, g, light = themeNs.isLight()) {
  const rgb = Array.isArray(col) ? col : typeof col === 'string' && /^#[0-9a-f]{6}$/i.test(col) ? hexRgb(col) : null;
  if (!(g > 0) || !rgb) return Array.isArray(col) ? rgbStr(col) : col;
  return rgbStr(mix(rgb, light ? [217, 119, 6] : [255, 244, 214], Math.min(1, g) * (light ? 0.7 : 0.85)));
}

/** Pure: the delegation row text. body while running names the target and the task; the result names the outcome. */
export function delegationText(b) {
  const who = b.agentName;
  const body = b.status === 'running' ? `Delegating to ${who}${b.taskGist ? ` \u00b7 ${b.taskGist}` : ''}` : `${who}${b.taskGist ? ` \u00b7 ${b.taskGist}` : ''}`;
  if (b.status === 'running') return { body, result: '', warn: false };
  if (b.status === 'ok' && Number.isFinite(b.toolsUsed)) {
    return b.toolsUsed === 0
      ? { body, result: `${who} did nothing (0 tools)`, warn: true }
      : { body, result: `${who} finished \u00b7 used ${b.toolsUsed} tool${b.toolsUsed === 1 ? '' : 's'}`, warn: false };
  }
  return { body, result: '', warn: false };
}

/**
 * NO-TRUNCATE (owner 2026-11-17: "any truncated output is major bug"): a tool row whose body or result does not fit
 * its one line is drawn whole instead of clipped: the body wraps beside the family label and the full result (every
 * key: value pair) plus its facts wrap on the rows under it. Pure, so liveRows sizes it the same way the row draws it.
 */
export function toolRowWhole(b, cols) {
  const { family, verb } = toolLabel(b.tool);
  const name = clip(family, 10);
  const deleg = b.agentName ? delegationText(b) : null;
  const body = String(deleg ? deleg.body : b.summary && b.summary !== b.tool ? b.summary : verb).replace(/\s+/g, ' ').trim();
  const running = b.status === 'running';
  const room = Math.max(4, cols - 2 - 2 - gw(name) - 3);
  let after = [];
  if (!running && b.receipt) { const v = b.receipt.verified; after = [fmtDuration(b.durationMs), v === true ? 'witnessed' : v === false ? 'unverified' : 'verification pending', `receipt ward:${b.receipt.ward_seq}`].filter(Boolean); }
  else if (!running) after = [fmtDuration(b.durationMs), b.envelopeId ? `envelope ${b.envelopeId}` : '', b.envelopeId ? 'witnessing pending' : ''].filter(Boolean);
  const result = running ? '' : deleg && deleg.result ? deleg.result : (b.resultSummary ? `${b.status === 'unknown' ? 'unknown: ' : ''}${b.resultSummary}` : b.status);
  const res = result ? fitResult(result, Infinity) : '';
  const tail = [res, after.join(' · ')].filter(Boolean).join(' · ');
  const fits = gw(body) + (tail ? 3 + gw(tail) : 0) <= room;
  if (fits) return null;
  const bodyW = room;
  const tailW = Math.max(8, cols - 4);
  const tailLines = tail ? wrapPlain(tail, tailW) : [];
  return { name, body, bodyRows: wrapPlain(body, bodyW).length, tail, tailLines, deleg, envelope: b.receipt && b.envelopeId ? `envelope ${b.envelopeId}` : null };
}
/** Rows the head of a tool row takes (1 when it fits on its line). */
export const toolHeadRows = (b, cols) => { const w = toolRowWhole(b, cols); return w ? w.bodyRows + w.tailLines.length + (w.envelope ? wrapHang(w.envelope, Math.max(12, cols - 6), 2).length : 0) : 1; };

export function ToolRow({ b, cols, fx = null, pulse = null, ignite = 0 }) {
  const whole = toolRowWhole(b, cols);
  if (whole) {
    const glyph = STATUS_GLYPH[b.status] || '◐';
    const tone = STATUS_TONE[b.status] || 'sky';
    const glyphColor = b.receipt && b.status !== 'running' ? (b.receipt.verified === true ? 'ok' : 'warn') : tone;
    const lead = 2 + 2 + gw(whole.name) + 3;
    const tailRole = whole.deleg && whole.deleg.warn ? 'warn' : tone === 'ok' ? 'value' : tone;
    return h(Box, { flexDirection: 'column', width: cols },
      h(Box, null,
        h(Box, { width: lead, flexShrink: 0 }, h(Text, null, '  ', h(Text, { color: c(glyphColor) }, glyph), ' ', h(Text, { color: agentColor(whole.name), bold: true }, whole.name), h(Text, { color: c('muted') }, ' │ '))),
        h(Box, { flexGrow: 1, flexShrink: 1 }, h(WText, { color: c('text') }, whole.body))),
      ...whole.tailLines.map((l, i) => h(Text, { key: `t${i}` }, '    ', ...paintRuns(l, tailRole).map((r, j) => h(Text, { key: j, color: c(/^(witnessed)$/.test(r.text.trim()) ? 'ok' : (r.role || tailRole)) }, r.text)))),
      ...(whole.envelope ? wrapHang(whole.envelope, Math.max(12, cols - 6), 2).map((l, i) => h(Text, { key: `e${i}`, color: c('muted') }, `    ${l}`)) : []),
      ...(b.status !== 'running' ? toolCardLines(b, cols).map((l, i) => h(Text, { key: `c${i}`, color: c(l.head ? 'muted' : (l.tone || 'prose')), wrap: 'truncate-end' }, `    ${l.text}`)) : []));
  }
  const glyph = STATUS_GLYPH[b.status] || '◐';
  const tone = STATUS_TONE[b.status] || 'sky';
  const dur = fmtDuration(b.durationMs);
  const { family, verb } = toolLabel(b.tool);
  const name = clip(family, 10);
  // QUOXON-FW3: a delegation names WHO ran it, what it was for, and whether it did anything.
  const deleg = b.agentName ? delegationText(b) : null;
  const body0 = deleg ? deleg.body : b.summary && b.summary !== b.tool ? b.summary : verb;
  const room = Math.max(4, cols - 2 - 2 - gw(name) - 3); // indent, glyph + space, family, ' │ '
  const running = b.status === 'running';
  // the facts after the result: duration, then witnessing state
  let after = [];
  let envExtra = null; // an id never shares a clipped line: when it does not fit it wraps onto its own line(s)
  if (!running && b.receipt) {
    const v = b.receipt.verified;
    after = [dur, v === true ? 'witnessed' : v === false ? 'unverified' : 'verification pending', `receipt ward:${b.receipt.ward_seq}`].filter(Boolean);
    if (b.envelopeId) envExtra = `envelope ${b.envelopeId}`;
  } else if (!running) {
    after = [dur, b.envelopeId ? `envelope ${b.envelopeId}` : '', b.envelopeId ? 'witnessing pending' : ''].filter(Boolean);
  }
  const result = running ? '' : deleg && deleg.result ? deleg.result : (b.resultSummary ? `${b.status === 'unknown' ? 'unknown: ' : ''}${b.resultSummary}` : b.status);
  const bodyStr = clipWords(body0, running || !result ? room : Math.max(6, Math.min(gw(body0), Math.floor(room / 2))));
  const tailRoom = room - gw(bodyStr) - 3;
  if (!running && !b.receipt && b.envelopeId && gw(after.join(' · ')) + 3 > Math.max(0, tailRoom)) {
    envExtra = `envelope ${b.envelopeId} · witnessing pending`;
    after = after.filter(f => !/^envelope /.test(f) && f !== 'witnessing pending');
  }
  const extra = envExtra ? wrapHang(envExtra, Math.max(12, cols - 6), 2).map((l, i) => h(Text, { key: `e${i}`, color: c('muted') }, `    ${l}`)) : [];
  if (!running) extra.push(...toolCardLines(b, cols).map((l, i) => h(Text, { key: `c${i}`, color: c(l.head ? 'muted' : (l.tone || 'prose')), wrap: 'truncate-end' }, `    ${l.text}`))); // HITL-INBOX-BAR: a list answer as a table
  const withExtra = (node) => (extra.length ? h(Box, { flexDirection: 'column' }, node, ...extra) : node);
  let tail = '';
  if (!running && tailRoom > 0) {
    const facts = after.join(' · ');
    const resRoom = tailRoom - (facts ? gw(facts) + 3 : 0);
    const res = resRoom >= 4 ? fitResult(result, resRoom) : '';
    tail = clipWords([res, facts].filter(Boolean).join(' · '), tailRoom);
  }
  const verified = b.receipt?.verified === true;
  const glyphColor = b.receipt && !running ? (verified ? 'ok' : 'warn') : tone;
  // Running: one glyph whose colour pulses sky <-> violet in OKLab (never a spinner of different glyphs).
  const runRgb = running && pulse != null && !mono() ? mixOk(hexRgb(COLORS.sky), hexRgb(COLORS.violet), pulse01(pulse, 1200)) : null;
  const runColor = runRgb ? rgbStr(runRgb) : null;
  const tailRuns = tail ? paintRuns(tail, deleg && deleg.warn ? 'warn' : tone === 'ok' ? 'value' : tone).map(r => (/^(witnessed)$/.test(r.text.trim()) ? { ...r, role: 'ok' } : r)) : [];
  // Expressive: the row ignites as the tool starts (a short warm flare on the glyph and the family, motion/level.js).
  const lit = running && ignite > 0 && !mono();
  const glyphC = lit ? igniteColor(runRgb || c(glyphColor) || COLORS.sky, ignite) : runColor || glyphColor;
  const head = [{ t: '  ' }, { t: glyph, color: glyphC, bold: lit && ignite > 0.5 }, { t: ' ' }, { t: name, color: lit ? igniteColor(agentColor(name), ignite * 0.7) : agentColor(name), bold: true }, { t: ' │ ', color: 'muted' }, { t: bodyStr, color: 'text' }];
  const tailSegs = tail ? [{ t: ' │ ', color: 'muted' }, ...tailRuns.map(r => ({ t: r.text, color: r.role }))] : [];
  // Settle (running -> result): the glyph flashes once and the result decodes in behind it.
  if (fx?.settle != null && !running) {
    const flash = fx.settle < 0.12 && !mono();
    if (flash) head[1] = { t: glyph, color: '#ffffff', bold: true };
    return withExtra(h(Box, null, ...fxNodes(head, null), ...fxNodes(tailSegs, { e: fx.settle, timing: TIMING.settle }, 7)));
  }
  return withExtra(h(Box, null, ...fxNodes([...head, ...tailSegs], fx, 3)));
}

/** Compact protocol detail: drop the quox.chat./quox. intent prefix and keep only the tail of long correlation ids, so the line fits instead of clipping. */
export function compactTrace(text) {
  return String(text || '')
    .replace(/\bquox\.(chat\.)?/g, '')
    .replace(/\bcorr\s+([A-Za-z0-9_-]{10,})/g, (m, id) => `corr …${id.slice(-6)}`)
    .replace(/\s+/g, ' ').trim();
}

// Protocol stage colours: the palette's proto(name) role when theme.js provides one, else these.
const PROTO_FALLBACK = { aee: '#06b6d4', aocl: '#a855f7', volt: '#f59e0b', ward: '#4ade80' };
export const protoColor = (name) => (typeof themeNs.proto === 'function' && themeNs.proto(name)) || PROTO_FALLBACK[name] || COLORS.dim;
const BG_DIM = [58, 66, 82];

/**
 * The protocol icon's colour. Icons never change glyph, only colour (owner 2026-10-12): `pulse` (clock ms) while
 * this is the active stage = a smooth OKLab pulse in the stage colour; `fx` (arrival) = brightening in, with a
 * one-frame glint for the WARD seal; otherwise the steady stage colour.
 */
function protoIconColor(protocol, { pulse = null, fx = null } = {}) {
  if (mono()) return undefined;
  const raw = protoColor(protocol);
  if (!/^#[0-9a-f]{6}$/i.test(String(raw))) return raw; // 256-colour fallback: steady, no pulse
  const col = hexRgb(raw);
  if (pulse != null) return rgbStr(mixOk(mixOk(col, BG_DIM, 0.55), mixOk(col, [255, 255, 255], 0.3), pulse01(pulse, 1200)));
  if (fx && fx.e != null && fx.e < 0.36) {
    if (protocol === 'ward' && fx.e >= 0.3) return '#ffffff';
    return rgbStr(mixOk(BG_DIM, col, clamp01(fx.e / 0.3)));
  }
  return rgbStr(col);
}

/**
 * Pure: a protocol row body wrapped into at most `max` lines of `room` cells, breaking only at spaces (a word
 * longer than a whole line is the one thing ever cut). Overflow ends the last line with " …" after a whole word.
 */
export function wrapTrace(body, room, max = 4) {
  const words = String(body || '').split(' ').filter(Boolean);
  const w = (s) => [...s].length;
  const lines = [];
  let cur = '';
  let i = 0;
  for (; i < words.length && lines.length < max; i++) {
    let word = words[i];
    if (!cur && w(word) > room) { // longer than a line: the only hard break
      while (w(word) > room && lines.length < max) { lines.push([...word].slice(0, room).join('')); word = [...word].slice(room).join(''); }
      if (lines.length >= max) { i++; break; }
      cur = word; continue;
    }
    if (!cur) { cur = word; continue; }
    if (w(cur) + 1 + w(word) <= room) { cur += ' ' + word; continue; }
    lines.push(cur); cur = '';
    i--; // place this word on the next line
  }
  if (cur && lines.length < max) lines.push(cur);
  if (i < words.length) { // more than fits: end on a whole word plus an ellipsis
    let last = lines.length ? lines[lines.length - 1] : '';
    while (last && w(last) + 2 > room) last = last.includes(' ') ? last.slice(0, last.lastIndexOf(' ')) : [...last].slice(0, Math.max(0, room - 2)).join('');
    lines[Math.max(0, lines.length - 1)] = `${last} …`;
  }
  return lines;
}

export function TraceRow({ b, cols, fx = null, pulse = null }) {
  const [g, label] = PROTO[b.protocol] || ['·', String(b.protocol || 'TRACE').toUpperCase()];
  const ref = b.ref != null ? ` · ${String(b.ref).slice(0, 8)}` : '';
  const body = compactTrace(`${b.label || ''}${b.detail ? ' · ' + b.detail : ''}`) + ref;
  const head = `  ${g} ${label.padEnd(5)}│ `;
  const afterIcon = head.slice(2 + g.length);
  const room = Math.max(10, cols - [...head].length - 1);
  // icon (colour only, never another glyph) + label in the protocol's own shade, the rest muted
  const icon = h(Text, { color: PROTO[b.protocol] ? protoIconColor(b.protocol, { pulse, fx }) : c('muted') }, g);
  const labelSeg = ' ' + label;
  const labelNode = h(Text, { color: proto(b.protocol) }, labelSeg);
  if ([...body].length <= room) {
    if (!fx) return h(Box, null, h(Text, null, '  ', icon, labelNode, h(Text, { color: c('muted') }, afterIcon.slice(labelSeg.length) + body)));
    return h(Box, null, h(Text, null, '  '), icon, ...fxNodes([{ t: labelSeg, color: 'proto:' + b.protocol }, { t: afterIcon.slice(labelSeg.length) + body, color: 'muted' }], fx, 5));
  }
  // Too long even when compacted: wrap at word boundaries onto indented lines (at most 4) rather than hiding the end.
  const pad = ' '.repeat([...head].length);
  const lines = wrapTrace(body, room, 4).map((l, i) => (i ? pad : afterIcon) + l);
  return h(Box, { flexDirection: 'column' }, ...lines.map((l, i) => (i === 0
    ? h(Text, { key: i }, '  ', icon, labelNode, h(Text, { color: c('muted') }, l.slice(labelSeg.length)))
    : h(Text, { key: i, color: c('muted') }, l))));
}

export function HelpView({ model, cols }) {
  // TUI-UX #6: the key column is sized from the usage text (capped), always followed by a two-space gutter. A usage that
  // does not fit its column goes on its own line with the description underneath, so the two never run together.
  const keyW = Math.min(24, Math.max(...model.filter(m => m.key).map(m => [...m.key].length), 8) + 2);
  return h(Box, { flexDirection: 'column', marginTop: 1, width: cols }, ...model.map((m, i) => {
    if (m.kind === 'gap') return h(Text, { key: i }, ' ');
    if (m.kind === 'subhead') return h(Heading, { key: i, text: m.text });
    if (m.kind === 'head') return m.dim ? h(Text, { key: i, bold: true, color: c('muted') }, m.text) : h(Heading, { key: i, text: m.text });
    if (m.kind === 'row' || (m.kind === 'dim' && m.key)) {
      const dim = m.kind === 'dim';
      const keyRole = (r) => (r.role === 'muted' || r.role === 'key' ? r : { ...r, role: /^\s*(just type|paste|status line)\s*$/.test(m.key) ? 'label' : 'key' });
      const keyNode = (txt) => h(Text, { color: c('muted') }, ...(dim ? [txt] : runs(paintRuns(txt, 'key').map(keyRole))));
      const descNode = (txt) => h(Text, { color: c(dim ? 'muted' : 'text') }, ...(dim ? [txt] : runs(paintRuns(txt, 'text'))));
      // Both columns are wrapped here, by words, so no continuation line starts with a stray space and none collides.
      const descLines = wrapCell(m.text, Math.max(10, cols - keyW - 4));
      if ([...m.key].length + 2 <= keyW) { // usage plus a two-space gutter fits the key column
        return h(Box, { key: i, flexDirection: 'column' }, ...descLines.map((d, k) => h(Box, { key: k },
          h(Box, { width: keyW + 2, flexShrink: 0 }, k === 0 ? h(Text, null, '  ', keyNode(m.key)) : h(Text, null, ' ')),
          h(Box, { flexGrow: 1, flexShrink: 1 }, descNode(d)))));
      }
      const keyLines = wrapCell(m.key, Math.max(10, cols - 8)).map((l, k) => (k ? '    ' : '  ') + l);
      return h(Box, { key: i, flexDirection: 'column' },
        ...keyLines.map((l, k) => h(Text, { key: `k${k}` }, keyNode(l))),
        ...descLines.map((d, k) => h(Box, { key: `d${k}`, paddingLeft: keyW + 2 }, descNode(d))));
    }
    return h(Text, { key: i, color: c(m.kind === 'dim' ? 'muted' : 'text') }, ...runs(paintRuns(m.text, m.kind === 'dim' ? 'muted' : 'text')));
  }));
}

export function WelcomeView({ version, cols }) {
  const LABEL = 10;
  return h(Box, { flexDirection: 'column', marginTop: 1, width: cols },
    ...welcomeModel(version).map((m, i) => {
      switch (m.kind) {
        case 'title': return h(Heading, { key: i, text: m.text });
        case 'sub': return h(Text, { key: i, color: c('muted') }, ...runs(paintRuns(m.text, 'muted')));
        case 'rule': return h(Text, { key: i, color: c('dim') }, '─'.repeat(cols));
        case 'field': if (m.link && [...m.value].length > cols - LABEL) { // a URL is never split: stack it under its label
          return h(Box, { key: i, flexDirection: 'column' }, h(Text, { color: c('label') }, m.label), h(Text, { color: c('link'), underline: true }, m.value));
        }
        return h(Box, { key: i },
          h(Box, { width: LABEL, flexShrink: 0 }, h(Text, { color: c('label') }, m.label)),
          h(Box, { flexGrow: 1, flexShrink: 1 }, h(WText, { color: c(m.link ? 'link' : 'value'), underline: Boolean(m.link) && !mono() }, m.value)));
        case 'hint': return h(WText, { key: i, color: c('muted') }, ...runs(paintRuns(m.text, 'muted')));
        default: return h(WText, { key: i, color: c('text') }, m.text);
      }
    }));
}

export const INTRO_FRAMES = 18; // INTRO_MS (900) at 50 ms frames on the shared clock: Orbit & Lock on the lab's timing
/** Animate the intro? Only on a real terminal, never under reduced motion or QUOX_TUI_LITE. NO_COLOR animates in mono. */
export const introAnimates = (isTTY) => motionAllowed(isTTY);

/**
 * Text rows of the Q for a terminal size and progress (0..1 of the plan; 1 = settled). Lab sizing (labSize: the
 * compact particle Q under 60 cols or 12 rows) and the lab timeline (introPlan: Orbit & Lock in INTRO_MS, then
 * the dragon greeting when `dragon`). Exported so tests can assert on frames.
 */
export function introArt(cols, rows, progress = 1, color = !mono(), { dragon = false, theme = themeNs.isLight() ? 'light' : 'dark' } = {}) {
  const size = labSize(cols, rows);
  const plan = introPlan(size, { color });
  const ms = dragon ? INTRO_MS + DRAGON_CLIPS.greeting.dur + 300 : plan.ms;
  const t = progress >= 1 ? Infinity : Math.max(0, progress) * ms;
  if (dragon && t !== Infinity) {
    // Cinematic: the settled Q opens its eyes, looks at you and winks (the dragon greeting, qdragonScenes.js). The
    // dragon is drawn at the Q's OWN size (the compact dragon under 60 cols) on the Q's left edge, and the box keeps
    // the dragon's height and width for the whole sequence (Orbit & Lock frames are padded), so nothing jumps.
    const L = dragonLayout(qDims(size).cols + 6, { size, lm: 0 }), w = Math.max(qDims(size).cols, L.cols);
    if (t >= INTRO_MS) return { size, w, ms, lines: cellsToAnsi(clipCells('greeting', t - INTRO_MS, { cols: L.cols, size, lm: 0, theme, mono: !color, label: false })) };
    const q = cellsToAnsi(plan.at(Math.min(t, plan.ms)));
    return { size, w, ms, lines: [...q, ...Array.from({ length: Math.max(0, L.rows - q.length) }, () => '')] };
  }
  return { size, w: qDims(size).cols, ms, lines: cellsToAnsi(t === Infinity ? qCells(size, { color }) : plan.at(Math.min(t, plan.ms))) };
}

export const INTRO_HEAD = "Hi, I'm Quox!";
export const INTRO_LINES = ['Tell me what you want. Watch me work.', '/help for commands, or just ask me anything.'];

export function Intro({ item, cols, progress = 1, rows, dragon = false }) {
  const { stdout } = useStdout();
  const art = introArt(cols, rows ?? termRows(stdout) ?? 40, progress, !mono(), { dragon });
  // Beside the art only when the longest line fits there; otherwise the text goes under the art, left-aligned and wrapped, never clipped.
  const need = Math.max(...[INTRO_HEAD, ...INTRO_LINES, item.text].map(l => [...l].length));
  const wide = cols >= 60 && cols - 2 - art.w - 2 >= need;
  const info = h(Box, { flexDirection: 'column', justifyContent: 'center', marginLeft: wide ? 2 : 0, marginTop: wide ? 0 : 1, flexShrink: 1, ...(wide ? {} : { width: Math.max(10, cols - 4) }) },
    h(Grad, { text: INTRO_HEAD }),
    ...INTRO_LINES.map((l, k) => h(Text, { key: k, color: c('text'), wrap: 'wrap' }, l)),
    h(Text, { color: c('label'), wrap: 'wrap' }, item.text)); // version/build line: quieter (normal weight, soft brand tint), never grey
  return h(Box, { flexDirection: wide ? 'row' : 'column', marginTop: 1, marginBottom: 2, marginLeft: 2 }, h(Box, { flexDirection: 'column' }, ...art.lines.map((l, k) => h(Text, { key: k, wrap: 'truncate' }, l))), info);
}

/** Reveal timing per item kind (null = never revealed: user input, answer text, intro, help, welcome). */
export function revealTimingFor(item) {
  switch (item?.kind) {
    case 'tool': return TIMING.row;
    case 'trace': return TIMING.dim;
    case 'note': case 'summary': case 'error': return TIMING.dim;
    case 'object': return TIMING.title; // inline object cards decode in on the shared clock (objects/view.js)
    default: return null;
  }
}

// QUOXON-AOCL: ONE line per turn ("▤ AOCL 11/11 ✔ · 9 passed · 2 bypassed · 34 ms"), red naming the layer
// on a reject; with table:true, the /aocl per-layer table. White on dark, never grey (owner rule).
const AOCL_TONE = { ok: 'ok', fail: 'fail', warn: 'warn', text: 'input', error: 'fail', accent: 'sky' };
export function AoclRow({ item, cols }) {
  const icon = h(Text, { color: protoIconColor('aocl') }, '▤');
  const label = h(Text, { color: proto('aocl'), bold: true }, ' AOCL ');
  if (item.table) {
    const rows = aoclTableLines(item.sum);
    return h(Box, { paddingLeft: 2, flexDirection: 'column', width: cols }, ...rows.map(([t, tone], i) => h(WText, { key: i, color: c(AOCL_TONE[tone] || 'input') }, i === 0 ? t : '  ' + t))); // NO-TRUNCATE: /aocl is the detail view, it wraps
  }
  let room = Math.max(10, cols - 10);
  const segs = [];
  for (const sg of aoclLineSegs(item.sum).segs) {
    if (room <= 0) break;
    const t = clip(sg.t, room);
    room -= [...t].length;
    segs.push(h(Text, { key: segs.length, color: c(AOCL_TONE[sg.tone] || 'input') }, t));
  }
  return h(Box, { width: cols }, h(Text, null, '  ', icon, label, ...segs));
}

/**
 * Visual rhythm, decided in ONE place (the history renderer), never per producer. Blank rows BEFORE an item given
 * the item above it (an item never carries a trailing blank, so two blanks in a row cannot happen):
 *   - a blank row between EVERY distinct block (user message, tool group, answer, notice group, AOCL footer, tip
 *     frame, bang block); tight only inside a block: a run of tool rows, a run of notices, the AOCL + Thought
 *     footer lines. A blank follows the prompt, separates the answer from the footer, and follows the footer.
 *   - items that draw their own leading blank (intro, welcome, help, object cards) add none here
 *   - under 20 terminal rows nothing is padded: only a new turn keeps its blank, and every slot or room message (QUOXON-OUTPUT)
 */
const SELF_SPACED = new Set(['intro', 'welcome', 'help', 'object']);
const GROUP = { tool: 'tools', trace: 'tools', note: 'notice', error: 'notice', aocl: 'footer', summary: 'footer' };
const FOOTER = new Set(['aocl', 'summary']);
export function historyGap(prev, item, rows = null) {
  if (!item || SELF_SPACED.has(item.kind)) return 0;
  if (item.kind === 'loopcard' && loopPinned(item.card)) return 0; // drawn above the composer, not here
  if (item.kind === 'user') return 1;
  if (!prev) return item.kind === 'text' ? 1 : 0;
  if (item.kind === 'slotmsg') return 1; // QUOXON-OUTPUT (owner 2026-11-20): every slot or room message is its own block, at any height
  if (rows != null && rows < 20) return 0;
  if (FOOTER.has(item.kind) && FOOTER.has(prev.kind)) return 0; // the AOCL line and the Thought line are one footer block
  const g = GROUP[item.kind];
  if (g && g === GROUP[prev.kind]) return 0; // a run of tool rows, or of notices, is one block
  return 1; // every other pair of distinct blocks (each tip frame is its own block)
}

export function HistoryItem({ item, cols, live = false, fx = null, pulse = null, ignite = 0, gap }) {
  if (gap !== undefined && gap > 0 && !['user', 'text'].includes(item.kind)) {
    return h(Box, { marginTop: gap, flexDirection: 'column' }, h(HistoryItem, { item, cols, live, fx, pulse, ignite, gap: 0 }));
  }
  switch (item.kind) {
    case 'intro': return h(Intro, { item, cols });
    case 'user': return h(Box, { marginTop: gap ?? 1, width: cols }, // gutter box + wrapping text box = hanging indent
      h(Box, { width: 2, flexShrink: 0 }, h(Text, { color: c('sky'), bold: true }, item.queued ? '» ' : '› ')),
      h(Box, { flexGrow: 1, flexShrink: 1 }, h(WText, { color: c('input') }, item.text)));
    case 'welcome': return h(WelcomeView, { version: item.version, cols });
    case 'help': return h(HelpView, { model: item.model, cols });
    case 'object': return h(ObjectView, { item, cols, fx });
    case 'summary': { // the closing line wraps at its ' · ' separators: no fact (model, receipt id) is ever cut off
      const ls = noteLines(item.text, cols - 4); // NO-TRUNCATE: a segment wider than the row wraps, never clipped
      const segs = (l) => paintRuns(l, 'muted').map(r => ({ t: r.text, color: r.role || 'muted' }));
      return h(Box, { paddingLeft: 2, flexDirection: 'column', width: cols }, ...ls.map((l, i) => (fx && wrapRows(stripMarks(l), cols - 4) === 1
        ? h(Text, { key: i }, ...fxNodes(segs(l), { e: fx.e - i * 0.05, timing: fx.timing }, 11 + i))
        : h(WText, { key: i, color: c('dim') }, ...runs(paintRuns(l, 'muted'))))));
    }
    case 'text': return h(Box, { marginTop: gap ?? 1, paddingLeft: 2, flexDirection: 'column' }, h(Markdown, { text: item.text, cols: cols - 2, live }));
    case 'tool': return item.dragon // dragons on: a static dragon marks CommanderQ's hand-off (delegationDragon.js)
      ? h(Box, { flexDirection: 'column' }, h(DelegationDragon, { b: item, cols }), h(ToolRow, { b: item, cols, fx, pulse, ignite }))
      : h(ToolRow, { b: item, cols, fx, pulse, ignite });
    case 'trace': return h(TraceRow, { b: item, cols, fx, pulse });
    case 'aocl': return h(AoclRow, { item, cols });
    case 'error': return h(ErrorView, { item, cols, fx });
    case 'note': return h(NoteView, { item, cols, fx });
    case 'slotmsg': return h(SlotMsgView, { item, cols });
    case 'loopcard': return loopPinned(item.card) ? null : h(LoopCardView, { item, cols });
    case 'tip': return h(TipView, { item, cols });
    case 'whatsnew': return h(WhatsNewView, { item, cols });
    case 'bcard': return h(BroadcastCardView, { item, cols });
    case 'bang': return h(Box, { paddingLeft: 2, flexDirection: 'column', width: cols }, ...String(item.text).split('\n').map((l, i) => h(Text, { key: i, color: c('text') }, l || ' ')));
    default: return null;
  }
}

// ---- notes ---------------------------------------------------------------------------------------
const SEP = ' · ';
/** Lines of a note at `width`: one line when it fits; a ' · ' list breaks only at separators. */
export function noteLines(text, width) {
  const t = String(text ?? '');
  if (!t.includes(SEP) || t.includes('\n') || wrapRows(stripMarks(t), width) === 1) return [t];
  const lines = [];
  let cur = '';
  for (const seg of t.split(SEP)) {
    const next = cur ? cur + SEP + seg : seg;
    if (!cur || graphemes(stripMarks(next)).length <= width) cur = next;
    else { lines.push(cur); cur = seg; }
  }
  lines.push(cur);
  return lines;
}
/** A note line that is one bare URL longer than the row: never hard-wrapped (a break inside a token breaks copy and click). */
const longUrl = (l, width) => { const t = stripMarks(l); return /^https?:\/\/\S+$/.test(t) && graphemes(t).length > width; };
/** A note line that opens with a status glyph and wraps hangs under its text, not under the glyph (the glyph keeps its own 2 cells). */
const GLYPH_LEAD = /^(?:▶|✔|✖|⚠|∞) /u;
const hangs = (l, width) => GLYPH_LEAD.test(l) && !longUrl(l, width) && wrapRows(stripMarks(l), width) > 1;
export const noteRows = (text, cols, tone) => noteLines(toneText(text, tone), cols - 2).reduce((n, l) => n + (longUrl(l, cols - 2) ? 1 : hangs(l, cols - 2) ? wrapRows(stripMarks(l).slice(2), cols - 4) : wrapRows(stripMarks(l), cols - 2)), 0);

/**
 * Z2H-7B3: a failure message can be several lines (what ran, what did not, the advice). Every line shows,
 * wrapped at the row width, never clipped to one: the first line leads with a red ✖, the rest indent under it.
 */
export const errorRows = (text, cols) => String(text ?? '').split('\n').reduce((n, l) => n + Math.max(1, wrapRows(stripMarks(l), Math.max(10, cols - 4))), 0);
function ErrorView({ item, cols, fx }) {
  const raw = String(item.text ?? '');
  const lines = raw.split('\n');
  const paint = (l) => paintRuns(l, 'prose').map(r => ({ t: r.text, color: r.role || 'prose' }));
  if (lines.length === 1 && wrapRows(stripMarks(raw), Math.max(10, cols - 4)) === 1) {
    const parts = [{ t: '✖ ', color: 'error' }, ...paint(raw)];
    return h(Box, { paddingLeft: 2 }, fx ? h(Text, null, ...fxNodes(parts, fx, 13)) : h(Text, null, ...parts.map((p, i) => h(Text, { key: i, color: c(p.color) }, p.t))));
  }
  return h(Box, { paddingLeft: 2, flexDirection: 'column', width: cols },
    ...lines.map((l, i) => h(Box, { key: i },
      h(Box, { width: 2, flexShrink: 0 }, h(Text, { color: c('error') }, i === 0 ? '✖ ' : '  ')),
      h(Box, { flexGrow: 1, flexShrink: 1 }, h(WText, { color: c('prose') }, ...runs(paintRuns(l || ' ', 'prose')))))));
}

/**
 * /aside: a read-only side answer, drawn apart from the conversation: a violet ┃ bar down the left, the question
 * as its header, the answer as markdown, a quiet read-only footer. Rows: margin + header + body + footer (asideRows).
 */
function AsideView({ item, cols }) {
  const { head, body, foot } = parseAsideNote(item.text);
  const w = Math.max(10, cols - 5);
  return h(Box, { marginLeft: 2, marginTop: 1, flexDirection: 'column', width: cols - 2, borderStyle: 'bold', borderTop: false, borderRight: false, borderBottom: false, borderLeftColor: c('violet'), paddingLeft: 1 },
    h(WText, { color: c('violet'), bold: true }, head), // NO-TRUNCATE: the question and the footer wrap, never clipped
    h(Markdown, { text: body.join('\n') || '(no answer)', cols: w }),
    ...(foot ? [h(WText, { key: 'f', color: c('quiet') }, foot)] : []));
}
export const asideRows = (text, cols) => { const { head, body, foot } = parseAsideNote(text); const w = Math.max(10, cols - 5); return 1 + Math.max(1, wrapRows(head, w)) + Math.max(1, markdownRows(body.join('\n') || '(no answer)', w)) + (foot ? Math.max(1, wrapRows(foot, w)) : 0); };

function NoteView({ item, cols, fx = null }) {
  if (item.tone === 'ask') return h(AskCard, { text: item.text, cols }); // QUOXON-ASK: every ask is the approval card
  if (item.tone === 'aside') return h(AsideView, { item, cols });
  // RECO-HIGHLIGHT: the recommended option of a decision card: bold, accent colour, never grey.
  if (item.tone === 'reco') return h(Box, { paddingLeft: 2, width: cols }, h(WText, { color: c('sky'), bold: true }, stripMarks(item.text)));
  // Tone shows as a glyph (⚠ ✖ ✔) in front; the sentence stays prose so commands and values keep their own colours.
  const color = c('prose');
  const text = toneText(item.text, item.tone);
  // While it reveals, a line that fits decodes in; a line that wraps keeps plain wrapping (never mis-measured).
  return h(Box, { paddingLeft: 2, flexDirection: 'column', width: cols }, ...noteLines(text, cols - 2).map((l, i) => longUrl(l, cols - 2)
    ? h(Box, { key: i, width: graphemes(stripMarks(l)).length, flexShrink: 0 }, h(Text, { color: c('link'), wrap: 'truncate-end' }, stripMarks(l)))
    : hangs(l, cols - 2)
    ? h(Box, { key: i }, h(Box, { width: 2, flexShrink: 0 }, h(Text, null, ...runs(paintLine(l.slice(0, 2), item.tone)))), h(Box, { flexGrow: 1, flexShrink: 1 }, h(WText, { color, bold: item.tone === 'ask' }, ...runs(paintLine(l.slice(2), item.tone)))))
    : (fx && wrapRows(stripMarks(l), cols - 2) === 1
    ? h(Text, { key: i }, ...fxNodes(paintLine(l, item.tone).map(r => (typeof r === 'string' ? { t: r, color: 'prose' } : { t: r.text, color: r.role || 'prose' })), { e: fx.e - i * 0.05, timing: fx.timing }, 17 + i))
    : h(WText, { key: i, color, bold: item.tone === 'ask' }, ...runs(paintLine(l, item.tone))))));
}

/**
 * QUOXON-MESH: a slot chat line. Incoming "◆ quox2 (Adam) 04:56 hello" (violet: another session speaking),
 * outgoing "→ quox2 04:56 hello ✔" (sky: you). A file shows its name, three lines and a /slot log pointer;
 * /slot log prints the whole file (`full`).
 */
/** QLOOP-LIVE: the live loop card. The card object is updated in place by loopCards.js; this reads it on every draw. */
export const loopCardLines = (card, cols, now = Date.now(), hint = false) => cardLines(card.state, { cols, now, frame: Math.floor(now / 250), expanded: card.expanded, focused: card.focused, confirm: card.confirm, hint });
const cardMemo = new WeakMap(); // card -> { key, lines }: re-laid-out only when what it draws changed
export function LoopCardView({ item, cols, pinned = false }) {
  const card = item.card, now = Date.now(), st = card.state;
  const key = [cols, pinned, card.focused, card.expanded, card.confirm, Math.floor(now / 250), Math.floor(now / 1000), st, st.observed?.length, st.spool?.length].map(String).join('|');
  let hit = cardMemo.get(card);
  if (!hit || hit.st !== st || hit.key !== key) { hit = { st, key, lines: loopCardLines(card, cols, now, pinned) }; cardMemo.set(card, hit); }
  const lines = hit.lines;
  return h(Box, { flexDirection: 'column', paddingLeft: 2, width: cols },
    ...lines.map((rs, i) => h(Text, { key: i }, ...rs.map((r, j) => h(Text, { key: j, color: c(r.role), bold: r.bold || undefined }, r.t)))));
}

function SlotMsgView({ item, cols }) {
  const l = item.line || {};
  // SLOT-RICH: one painter for formatted body segments (bold, italic, code/command/id/link colours).
  const segNodes = (segs) => segs.map((sg, i) => h(Text, { key: i, color: c(sg.role || 'text'), bold: sg.bold || undefined, italic: sg.italic || undefined }, sg.t));
  const segRow = (segs, key) => h(Box, { key, paddingLeft: 4, width: cols }, segs.length ? h(Text, null, ...segNodes(segs)) : h(Text, null, ' '));
  if (l.roomLine) { // QUOXON-ROOMS: each message is its own block: a dim `── SENDER · 14:02 · #room ──` row, the body below
    // QUOXON-OUTPUT (owner 2026-11-20, reading hitl: "one enormous paragraph... needs a row or a divider between each"):
    // a header row per message (sender in its stable colour, the time kept), the body indented under it, structured.
    const rbody = String(l.text ?? '');
    const head = h(Box, { key: 'h', paddingLeft: 2, width: cols },
      h(WText, null,
        h(Text, { color: c('label') }, '── '),
        h(Text, { color: c(l.color || 'sky'), bold: true }, l.who || 'someone'),
        h(Text, { color: c('label') }, `${l.time ? ` · ${l.time}` : ''} · #${l.room} ──`)));
    if (!rbody.trim()) return head;
    return h(Box, { flexDirection: 'column' }, head, ...formatSlotBody(rbody, cols - 4).map((segs, i) => segRow(segs, `b${i}`)));
  }
  const role = l.out ? 'sky' : l.urgent ? 'error' : 'violet';
  const body = String(l.text ?? '');
  // SLOT-RUN A (owner 2026-10-16 "messy needs a format"): one tidy header line (sender, no-reply marker, time);
  // a short plain line stays on it, anything longer or with markdown renders below as formatted rows.
  const time = l.time ? ` ${l.time}` : '';
  const headLen = graphemes(`${l.glyph || '◆'} ${l.who || ''}${!l.out && l.noReply ? ' (no reply address)' : ''}${time} `).length;
  const run = !l.out && l.run ? l.run : null;
  const inline = !run && (Boolean(l.file) || l.out || inlineable(body, cols - 2 - headLen - 2));
  const out = [h(Box, { key: 'h', paddingLeft: 2, width: cols },
    h(WText, null,
      h(Text, { color: c(role), bold: true }, `${l.glyph || '◆'} ${l.who || ''}`),
      !l.out && l.noReply ? h(Text, { color: c('label') }, ' (no reply address)') : null,
      h(Text, { color: c('label') }, `${time} `),
      inline && (l.file || l.out) ? h(Text, { color: c(l.urgent ? 'error' : 'text') }, body) : null,
      inline && !l.file && !l.out ? h(Text, null, ...segNodes(formatSlotBody(body, Infinity, { role: l.urgent ? 'error' : 'text' })[0] || [])) : null,
      l.out && l.delivered ? h(Text, { color: c('ok') }, ' ✔') : null))];
  if (!inline && !l.file && !run && body.trim()) formatSlotBody(body, cols - 4, { role: l.urgent ? 'error' : 'text' }).forEach((segs, i) => out.push(segRow(segs, `b${i}`)));
  // SLOT-RUN B: a run request shows the shared ask, the FULL command (never clipped), and its answer line.
  // ASK-SETTLE: an answered or expired run request is one line (what was asked and the answer), never a live card.
  if (run && run.settled) out.push(h(Box, { key: 'run', paddingLeft: 4, width: cols }, h(WText, { color: c('prose') }, ...runs(paintLine(toneText(run.settled, run.settledTone), run.settledTone)))));
  if (run && !run.settled && run.answering) out.push(h(Box, { key: 'answering', paddingLeft: 2, width: cols }, h(WText, { color: c('prose') }, ...runs(paintLine(toneText(run.answering, 'accent'), 'accent'))))); // NO-TRUNCATE: wraps, never clipped. QUOXON ONE-PROMPT: the marker lives on the live card and goes when it settles
  if (run && !run.settled) out.push(h(Box, { key: 'run' }, h(NeedsYouCard, { // QUOXON-ASK: a run request is the approval card too
    // QUOXON RUN-REQUEST: an edited command says so in the title; a danger is a row ABOVE the command; a request the
    // server records offers e (edit). An unrecorded request keeps the original card exactly.
    cols, title: run.edited ? `✎ You edited ${run.who}'s command. This is what will run` : `⚠ ${run.who} asks you to run this here`,
    rows: [...(run.ownerRouted ? [['', ownerRouteRow(run)]] : []), /* QUOXIDENTITY AS-10(e) */ ...((run.editable || run.ownerRouted) && runSenderLine(run) ? [['', runSenderLine(run)]] : []), /* VULCAN: the verified sender, on every card that can run (a recorded one); the unrecorded card never runs and keeps its exact layout */ ...(run.why ? [['why', run.why]] : []), ...(run.runnable && run.danger ? [['⛔', `DANGER: ${run.danger}. Read the whole command; y alone will not run it.`]] : [])],
    full: Boolean(run.full), moreHint: run.runnable ? 'press ? to read all' : null, // the full why is always reachable before y/n (app.js runExpand)
    block: [...codeRows([run.runnable ? run.cmd : inertRunCmd(run.cmd)], cols - 4), ...scriptRows(run.script, cols - 4)], // FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: a refused command is drawn inert, its hidden characters named // scripts: the file it runs, under the command
    notes: run.runnable ? (runWaitingNote(run.waiting) ? [runWaitingNote(run.waiting)] : []) : [`✖ Not offered: ${run.refuse}. Copy it yourself only if you trust it.`], // queue: other senders' requests wait behind this card
    footer: runCardFooter(run), // QUOXON RUN-REQUEST: y in background · r here, interactive (slotRun.js)
    arming: run.runnable ? null : h(Text, null, '') })));
  if (l.file && !l.out) {
    const lines = l.full ? String(l.file.body).split('\n') : l.file.preview;
    lines.forEach((t, i) => out.push(h(Box, { key: `f${i}`, paddingLeft: 6, width: cols }, h(WText, { color: c('text') }, t || ' ')))); // NO-TRUNCATE: a long file line wraps
    if (!l.full && l.file.lines > lines.length) out.push(h(Box, { key: 'more', paddingLeft: 6 }, h(Text, { color: c('prose') }, `… ${l.file.lines - lines.length} more line${l.file.lines - lines.length === 1 ? '' : 's'}: `), h(Text, { color: c('command') }, '/slot log')));
    else if (!l.full) out.push(h(Box, { key: 'more', paddingLeft: 6 }, h(Text, { color: c('prose') }, 'full file: '), h(Text, { color: c('command') }, '/slot log')));
  }
  return h(Box, { flexDirection: 'column' }, ...out);
}

export const TIP_HINT = `${cmd('/tip')} for another · ${cmd('/tip-settings off')} to stop`;
/** Word-wrap plain text to `width` columns (a word longer than the width is hard-split). */
function wrapPlain(text, width) {
  const out = []; let line = '';
  for (const w0 of String(text ?? '').split(/\s+/).filter(Boolean)) {
    let w = w0;
    while ([...w].length > width) { if (line) { out.push(line); line = ''; } out.push([...w].slice(0, width).join('')); w = [...w].slice(width).join(''); }
    if (line && [...line].length + 1 + [...w].length > width) { out.push(line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(line);
  return out.length ? out : [''];
}

/**
 * A tip in a rounded brand-accent frame: width min(cols - 4, 76), 1-col padding, wrapped text, "Try:" on its own
 * line in the command colour, the /tip hint as the last line inside. Under 40 cols or NO_COLOR: a plain "Tip:" block.
 */
function TipView({ item, cols }) {
  if (mono() || cols < 40) {
    const w = Math.max(10, cols - 2);
    const lines = [...wrapPlain(`Tip: ${item.text}`, w), `Try: ${item.cmd}`, ...wrapPlain(stripMarks(TIP_HINT), w)];
    return h(Box, { paddingLeft: 2, flexDirection: 'column', width: cols }, ...lines.map((l, i) => h(Text, { key: i }, l)));
  }
  const W = Math.min(cols - 4, 76), inner = W - 4, edge = { color: c('brand') };
  const row = (key, kids, len) => h(Box, { key }, h(Text, edge, '│ '), h(Text, null, ...kids), h(Text, null, ' '.repeat(Math.max(0, inner - len))), h(Text, edge, ' │'));
  const body = wrapPlain(item.text, inner).map((l, i) => row(`t${i}`, [h(Text, { key: 0, color: c('prose') }, l)], [...l].length));
  const cmdLines = wrapPlain(item.cmd, inner - 5); // NO-TRUNCATE: a long command wraps inside the frame, never cut
  const tryRow = cmdLines.map((k, i) => row(`try${i}`, [h(Text, { key: 0, color: c('prose'), bold: true }, i ? '     ' : 'Try: '), h(Text, { key: 1, color: c('command') }, k)], 5 + [...k].length));
  const hintPlain = stripMarks(TIP_HINT); // too long for the frame: wrap it inside, never let the terminal wrap the border
  const hintRows = [...hintPlain].length <= inner ? [row('hint', runs(paintRuns(TIP_HINT, 'quiet')), [...hintPlain].length)]
    : wrapPlain(hintPlain, inner).map((l, i) => row(`hint${i}`, [h(Text, { key: 0, color: c('quiet') }, l)], [...l].length));
  return h(Box, { paddingLeft: 2, flexDirection: 'column' },
    h(Text, edge, '╭─ ', h(Text, { bold: true }, 'Tip'), ' ', '─'.repeat(W - 8), '╮'),
    ...body, ...tryRow, ...hintRows,
    h(Text, edge, '╰', '─'.repeat(W - 2), '╯'));
}

/**
 * The startup "What's new since you last ran Quox" box: same frame as a tip, one title row (+ a "Try:" row) per entry,
 * then ALWAYS a "Try: /whatsnew" footer ("+N more. Try: /whatsnew" when more are unseen), so the way to the full list
 * never depends on which entries happen to be newest. The compact head variant (item.head, the new-commands line)
 * already ends "/whatsnew for more" and gets no footer. Under 40 cols or NO_COLOR: plain lines, no frame.
 */
function WhatsNewView({ item, cols }) {
  const HEAD = item.head || "What's new since you last ran Quox";
  const lead = item.more > 0 ? `+${item.more} more. ` : '';
  const more = item.head ? '' : `${lead}Try: /whatsnew`;
  if (mono() || cols < 40) {
    const w = Math.max(10, cols - 2);
    const lines = [HEAD, ...item.items.flatMap(it => [`- ${it.title}`, ...(it.cmd ? [`  Try: ${it.cmd}`] : [])]), ...(more ? [more] : [])].flatMap(l => wrapPlain(l, w));
    return h(Box, { paddingLeft: 2, flexDirection: 'column', width: cols }, ...lines.map((l, i) => h(Text, { key: i }, l)));
  }
  const W = Math.min(cols - 4, 76), inner = W - 4, edge = { color: c('brand') };
  const row = (key, kids, len) => h(Box, { key }, h(Text, edge, '│ '), h(Text, null, ...kids), h(Text, null, ' '.repeat(Math.max(0, inner - len))), h(Text, edge, ' │'));
  const rows = item.items.flatMap((it, i) => {
    const t = clip(it.title, inner - 2);
    const out = [row(`t${i}`, [h(Text, { key: 0, color: c('prose'), bold: true }, `• ${t}`)], 2 + [...t].length)];
    if (it.cmd) { const k = clip(it.cmd, inner - 7); out.push(row(`c${i}`, [h(Text, { key: 0, color: c('prose') }, '  Try: '), h(Text, { key: 1, color: c('command') }, k)], 7 + [...k].length)); }
    return out;
  });
  if (more) rows.push(row('more', [h(Text, { key: 0, color: c('prose') }, lead), h(Text, { key: 1, color: c('prose'), bold: true }, 'Try: '), h(Text, { key: 2, color: c('command') }, '/whatsnew')], [...more].length));
  // a head that does not fit in the top edge (the compact "N new commands (...)" line at a narrow width) goes inside the
  // frame, wrapped, under a bare top edge: the terminal must never be the one to wrap a border row
  const headFits = [...HEAD].length <= W - 6;
  if (!headFits) rows.unshift(...wrapPlain(HEAD, inner).map((l, i) => row(`h${i}`, [h(Text, { key: 0, color: c('prose'), bold: true }, l)], [...l].length)));
  if (item.pad) { rows.unshift(row('p0', [], 0)); rows.push(row('p1', [], 0)); }
  return h(Box, { paddingLeft: 2, flexDirection: 'column' },
    headFits ? h(Text, edge, '╭─ ', h(Text, { bold: true }, HEAD), ' ', '─'.repeat(W - 5 - [...HEAD].length), '╮') : h(Text, edge, '╭', '─'.repeat(W - 2), '╮'),
    ...rows,
    h(Text, edge, '╰', '─'.repeat(W - 2), '╯'));
}

/**
 * QUOXON-BROADCAST: the sender's delivery card. Rounded frame in the card's tone (green all in, gold pending, red a
 * real failure), one row per fact, the id and the status hint in the bottom edge. Widths are measured in cells so the
 * emoji does not skew the edge. Under 50 cols: the model's one-line form.
 */
function BroadcastCardView({ item, cols }) {
  const m = item.card;
  if (cols < 50) return h(Box, { paddingLeft: 1, width: cols }, h(WText, { color: c('prose') }, m.narrow));
  const W = Math.min(cols - 4, 76), inner = W - 4, edge = { color: c(m.tone) };
  const cut = (t, room) => { let o = ''; for (const ch of [...t]) { if (stringWidth(o + ch) > room - 1) return o + '…'; o += ch; } return o; };
  const fit = (t, room) => (stringWidth(t) > room ? cut(t, room) : t);
  const rows = m.rows.map((segs, i) => {
    let left = inner;
    const kids = segs.map(([t, role], k) => { const x = fit(t, left); left -= stringWidth(x); return h(Text, { key: k, color: c(role) }, x); });
    return h(Box, { key: i }, h(Text, edge, '│ '), h(Text, null, ...kids), h(Text, null, ' '.repeat(Math.max(0, left))), h(Text, edge, ' │'));
  });
  const title = fit(m.title, W - 5);
  const foot = fit(m.foot, W - 5);
  return h(Box, { paddingLeft: 2, flexDirection: 'column' },
    h(Text, edge, '╭─ ', h(Text, { bold: true, color: c('prose') }, title), ' ', '─'.repeat(Math.max(1, W - 5 - stringWidth(title))), '╮'),
    ...rows,
    h(Text, edge, '╰─ ', h(Text, { color: c('quiet') }, foot), ' ', '─'.repeat(Math.max(1, W - 5 - stringWidth(foot))), '╯'));
}

/** Rows a live block takes as HistoryItem renders it (sizes the live region; keep in step with HistoryItem). */
export function liveRows(blocks, cols) {
  return blocks.reduce((n, b) => {
    switch (b.kind) {
      case 'text': return n + 1 + markdownRows(b.text, cols - 2, true);
      case 'note': return n + (b.tone === 'ask' ? askCardRows(b.text, cols) : b.tone === 'aside' ? asideRows(b.text, cols) : noteRows(b.text, cols, b.tone));
      case 'summary': return n + noteLines(b.text, cols - 4).reduce((k, l) => k + Math.max(1, wrapRows(stripMarks(l), cols - 4)), 0);
      case 'error': return n + errorRows(b.text, cols);
      case 'slotmsg': return n + (b.line?.run && !b.line.run.settled ? 9 + (b.line.run.answering ? 1 : 0) + Math.ceil(String(b.line.run.cmd || '').length / Math.max(10, cols - 8)) : 1); // ASK-SETTLE: an armed run card is held live
      case 'tool': return n + toolHeadRows(b, cols) + delegationDragonLines(b, cols).length + (b.status === 'running' ? 0 : toolCardLines(b, cols).length);
      case 'loopcard': return n + (loopPinned(b.card) ? 0 : 1 + loopCardLines(b.card, cols).length);
      default: return n + 1;
    }
  }, 0);
}

// ---- composer --------------------------------------------------------------------------------
export const Grad = ({ text }) => {
  if (mono()) return h(Text, { bold: true }, text);
  const chars = [...text];
  return h(Text, { bold: true }, ...chars.map((ch, i) => {
    const k = chars.length > 1 ? i / (chars.length - 1) : 0;
    return h(Text, { key: i, color: `rgb(${G0.map((v, j) => Math.round(v + (G1[j] - v) * k)).join(',')})` }, ch);
  }));
};

/**
 * Pure: the model as the composer's bottom-rule label (`──── anthropic claude-sonnet-5-5 ─`). Degrades to fit,
 * never wraps: full, then a shortened provider (`anth claude-sonnet-5-5`), then the model alone, then the
 * model clipped. Leaves at least four rule cells on the left. Below 30 cols, or no model: ''.
 */
export function modelRuleLabel(cols, model, reserve = 0) {
  const full = String(model || '').trim();
  if (!full || cols < 30) return '';
  const room = cols - 7 - reserve; // ' label ' + one trailing dash + four leading dashes (+ the approvals indicator)
  if (reserve && room < 6) return '';
  const fits = (t) => cellWidth(t) <= room; // cells under the ambiguous-width policy (cells.js)
  if (fits(full)) return full;
  const segs = full.split(' · ');
  const tailSeg = segs[segs.length - 1];
  const words = (segs.length > 1 ? segs[0] : full).split(' ');
  const name = segs.length > 1 ? tailSeg : words.slice(1).join(' ') || words[0];
  const provider = segs.length > 1 ? segs[0] : words.length > 1 ? words[0] : '';
  if (provider) { const short = `${provider.slice(0, 4)} ${name}`; if (fits(short)) return short; }
  if (fits(name)) return name;
  return reserve ? '' : clip(name, room); // with the approvals indicator the model is dropped before the indicator is cut
}

/** Pure: a failed approvals poll goes stale (footer `?`) only after 3 consecutive misses or 60 s without a good read. */
export function approvalsPollStale({ fails, lastOkAt, now }) {
  if (!(fails > 0)) return false;
  return fails >= 3 || (typeof lastOkAt === 'number' && now - lastOkAt > 60000);
}

/**
 * Pure: the permanent approvals indicator on the bottom rule. `a` = { count, error, signedOut }.
 * Never a false 0: signed out, an unreachable inbox, or a count not read yet is `approvals ?` (warn).
 */
export function approvalsIndicator(a) {
  if (!a) return null;
  // QUOXON (transcript review 2026-11-14, HIGH): what do not disturb collected (arrivals, held run requests) is
  // waiting too, so the bar never says "nothing waiting" beside a footer that says "N waiting" (waiting.js tally).
  const cn = Number(a.collected) || 0;
  if (cn > 0) {
    const ct = `🌙 ${cn} waiting · /morningreport`;
    const base = approvalsIndicator({ ...a, collected: 0 });
    if (!base || base.text === '✔ nothing waiting') return { text: ct, role: 'warn' };
    return { text: `${base.text} · ${ct}`, role: 'warn' };
  }
  // QUOXON RUN-REQUEST (transcript review 2026-11-11, HIGH): a local y/N question open on screen is waiting too, so the
  // bar never says "nothing waiting" beside one ("Turn on do not disturb too?" and friends).
  const qn = Number(a.asks) || 0;
  if (qn > 0) {
    const qt = `${qn} question${qn === 1 ? '' : 's'} waiting`;
    const base = approvalsIndicator({ ...a, asks: 0 });
    if (!base || base.text === '✔ nothing waiting') return { text: `▶ ${qt}`, role: 'warn' };
    return { text: `${base.text} · ${base.text.includes('▶') ? '' : '▶ '}${qt}`, role: 'warn' }; // one ▶ per bar
  }
  // AS-24 (owner 2026-11-24: "nothing waiting" beside 5 run requests on his hitl slot): run requests pending on the
  // server for you that this window has not armed count too, and an unreadable run-request source is said, never an all-clear.
  if (a.runs && a.runs.serverError) {
    const base = approvalsIndicator({ ...a, runs: { ...a.runs, serverError: null } });
    const et = '? could not check run requests';
    if (!base || base.text === '✔ nothing waiting') return { text: et, role: 'warn' };
    return { text: `${base.text} · ${et}`, role: 'warn' };
  }
  const sn = a.runs ? Number(a.runs.server) || 0 : 0;
  if (sn > 0) {
    const base = approvalsIndicator({ ...a, runs: { ...a.runs, server: 0 } });
    const rr = `run request${sn === 1 ? '' : 's'} waiting`;
    const st = Number(a.runs.open) > 0 ? `${sn} more ${rr}` : `⏳ ${sn} ${rr} · /run 1 to open`; // quox#2102: the bar names the next action
    if (!base || base.text === '✔ nothing waiting') return { text: st, role: 'warn' };
    return { text: `${base.text} · ${st}`, role: 'warn' };
  }
  // QUOXON RUN-REQUEST (open HIGH finding): an open run-request card is something waiting, so the bar never says
  // "nothing waiting" beside it, and says how many more queue behind it.
  const ro =a.runs && Number(a.runs.open) > 0 ? a.runs : null;
  if (ro) {
    const q = Number(ro.queued) || 0;
    // QUOXON ONE-PROMPT (owner 2026-11-13: '"run request waiting" yeah but where?'): who asks, the keys, and /waiting
    const rt = `▶ run request waiting${q > 0 ? ` · ${q} more waiting` : ''}${ro.who ? ` · ${ro.who}${ro.keys ? ` ${ro.keys}` : ''} · /waiting` : ''}${Number(ro.held) > 0 ? ` · ${ro.held} held` : ''}`; // short: a long bar is dropped on a narrow terminal
    const base = approvalsIndicator({ ...a, runs: null });
    if (!base || base.text === '✔ nothing waiting') return { text: rt, role: 'warn' };
    return { text: `${base.text} · ${rt}`, role: 'warn' };
  }
  // QUOXON ONE-PROMPT: a run request queued behind another prompt, or held because it came from another org, is
  // waiting too: never an all-clear beside one, and /waiting shows where it is.
  const rq = a.runs && (Number(a.runs.queued) > 0 || Number(a.runs.held) > 0) ? a.runs : null;
  if (rq) {
    const nq = Number(rq.queued) || 0, nh = Number(rq.held) || 0;
    // quox#2102: a held one names the org it is held for and the exact /org that opens it, when the org is known
    const ho = rq.heldOrg && (rq.heldOrg.slug || rq.heldOrg.name) ? rq.heldOrg : null;
    const heldT = ho ? `${nh} run request${nh === 1 ? '' : 's'} held for ${ho.name || ho.slug}${rq.heldWho ? ` (${rq.heldWho})` : ''}: /org ${ho.slug || ho.name}` : `${nh} run request${nh === 1 ? '' : 's'} held: other org${rq.heldWho ? ` (${rq.heldWho})` : ''}`;
    const parts = [nq ? `${nq} run request${nq === 1 ? '' : 's'} queued${rq.who ? ` (${rq.who})` : ''}` : null, nh ? heldT : null].filter(Boolean);
    const rt = `▶ ${parts.join(' · ')} · /waiting`;
    const base = approvalsIndicator({ ...a, runs: null });
    if (!base || base.text === '✔ nothing waiting') return { text: rt, role: 'warn' };
    return { text: `${base.text} · ${rt}`, role: 'warn' };
  }
  const n = a.count;
  if (!a.signedOut && a.error && a.slow) return { text: 'approvals ? (server slow)', role: 'warn' }; // sustained failure, never an all-clear
  if (a.signedOut || a.error || typeof n !== 'number') return { text: 'approvals ?', role: 'warn' };
  // Never an all-clear next to outstanding items or an unseen source: scope the claim to approvals and say what else is open.
  const out = Number(a.outstanding) || 0, blind = Number(a.blind) || 0;
  if (n === 0 && (out > 0 || blind > 0)) {
    const more = [out > 0 ? `${out} other item${out === 1 ? '' : 's'} open` : null, blind > 0 ? `can't see ${blind} source${blind === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ');
    return { text: `no approvals in this view · ${more}`, role: 'warn' };
  }
  // Other orgs the user belongs to (cached counts, core/crossOrgApprovals): never an all-clear beside a waiting approval elsewhere.
  const others = (Array.isArray(a.others) ? a.others : []).filter((o) => o && o.count > 0);
  const elsewhere = others.reduce((t, o) => t + o.count, 0);
  // quox#2037: a count kept across failed reads says how old it is (oldest entry), past 2 minutes.
  const oldest = others.reduce((m, o) => (Number.isFinite(o.asOf) ? Math.min(m, o.asOf) : m), Infinity);
  const ageMs = Number.isFinite(oldest) ? (Number.isFinite(a.now) ? a.now : Date.now()) - oldest : 0;
  const age = ageMs > 2 * 60000 ? ` · ${ageMs >= 3600000 ? `${Math.floor(ageMs / 3600000)}h` : `${Math.floor(ageMs / 60000)}m`} ago` : '';
  if (n === 0 && elsewhere > 0) return { text: others.length === 1 ? `⏸ ${elsewhere} in ${others[0].name}${age} · /approvals` : `⏸ ${elsewhere} in ${others.length} other orgs${age} · /approvals`, role: 'warn' };
  if (n === 0) return { text: '✔ nothing waiting', role: 'ok' };
  return { text: `⏸ ${n} approval${n === 1 ? '' : 's'} waiting${elsewhere ? ` · +${elsewhere} in ${others.length === 1 ? others[0].name : `${others.length} other orgs`}${age}` : ''}`, role: 'warn' };
}

/** Pure: the labels for this width. The indicator sits top-left, the model bottom-right: independent of each other. */
export function barLabels(cols, model, a) {
  const ind = cols >= 30 ? approvalsIndicator(a) : null;
  if (ind && cols - cellWidth(` ${ind.text} `) - 5 < 4) return { model: modelRuleLabel(cols, model), ind: null }; // no room for the whole indicator
  return { model: modelRuleLabel(cols, model), ind };
}

/** Pure: the rule split around a right-aligned session name: `───── name ─`. Below 30 cols, or no name: plain. */
export function ruleParts(cols, name) {
  // TUI-FOOTER: '─' is East Asian Ambiguous; where the terminal draws it two cells wide, half as many fill the row
  const d = cellWidth('─');
  if (!name || cols < 30) return { left: '─'.repeat(Math.floor(cols / d)), label: '', right: '' };
  const label = ` ${clip(name, cols - 8)} `;
  return { left: '─'.repeat(Math.max(1, Math.floor((cols - cellWidth(label) - d) / d))), label, right: '─' };
}

/**
 * A ring rule segment as ONE pre-coloured string (not a Text per cell): the gradient is quantised to steps of
 * RING_Q per channel so neighbouring cells share a colour run. Cuts the escapes Ink must tokenise per frame.
 */
const RING_Q = 12;
function ringString(str, rgbs, from = 0) {
  let out = '', run = '', key = null;
  const flush = () => { if (run) out += chalk.rgb(...key.split(',').map(Number))(run); run = ''; };
  [...str].forEach((ch, i) => {
    const k = rgbs[from + i].map(v => Math.max(0, Math.min(255, Math.round(v / RING_Q) * RING_Q))).join(',');
    if (k !== key) { flush(); key = k; }
    run += ch;
  });
  flush();
  return out;
}

/**
 * A composer rule. `ring` (motion only, never under NO_COLOR) = { state, top }: the rule becomes half of the
 * light ring (motion/ring.js); the session name stays bright on top of it.
 */
export const Rule = ({ cols, color, name, ring = null, labelColor = null, extra = null }) => {
  const p = ruleParts(cols, name);
  // `labelColor` (the model on the bottom rule): its own colour, not bold, so it reads as context, not a title
  const lab = labelColor ? { color: labelColor } : null;
  if (extra) { // TUI-BAR: the approvals indicator at the LEFT, the session name (if any) at the RIGHT: `─ ✔ nothing waiting ──── name ─`
    const d = cellWidth('─');
    const el = ` ${extra.text} `;
    const nm = name ? ` ${name} ` : '';
    const fill = '─'.repeat(Math.max(1, Math.floor((cols - cellWidth(nm) - cellWidth(el) - 2 * d) / d)));
    const ex = { color: c(extra.role), bold: true };
    if (ring && ring.state && ring.state.k > 0 && !mono()) {
      const rgbs = ruleColors(cols, ring.top, ring.state, COLORS[color] || color);
      const fl = [...fill].length, ln = [...el].length;
      return h(Text, null, ringString('─', rgbs), h(Text, ex, el), ringString(fill, rgbs, 1 + ln), nm ? h(Text, lab || { color: c('violet'), bold: true }, nm) : null, ringString('─', rgbs, 1 + ln + fl + [...nm].length));
    }
    return h(Text, null, h(Text, { color: c(color) }, '─'), h(Text, ex, el), h(Text, { color: c(color) }, fill), nm ? h(Text, lab || { color: c('violet'), bold: true }, nm) : null, h(Text, { color: c(color) }, '─'));
  }
  if (ring && ring.state && ring.state.k > 0 && !mono()) {
    const rgbs = ruleColors(cols, ring.top, ring.state, COLORS[color] || color);
    if (!p.label) return h(Text, null, ringString(p.left, rgbs));
    const ls = [...p.left].length, lb = [...p.label].length;
    return h(Text, null, ringString(p.left, rgbs), h(Text, lab || { color: c('violet'), bold: true }, p.label), ringString(p.right, rgbs, ls + lb));
  }
  if (!p.label) return h(Text, { color: c(color) }, p.left);
  return h(Text, null, h(Text, { color: c(color) }, p.left), h(Text, lab || { color: c('label'), bold: true }, p.label), h(Text, { color: c(color) }, p.right));
};

/** Split the buffer into visible lines with an inverse cursor cell. */
export function composerLines(buf, maxLines = 8) {
  const lines = buf.text.split('\n');
  const { line: cl, col } = lineCol(buf.text, buf.cursor);
  const from = composerFrom(buf, maxLines);
  const sel = selection(buf);
  const starts = []; { let o = 0; for (const l of lines) { starts.push(o); o += l.length + 1; } }
  return lines.slice(from, from + maxLines).map((text, i) => {
    const idx = from + i;
    if (sel) { // QUOXON-MOUSE: the selected span is drawn inverse; no cursor cell while a selection shows
      const a = Math.max(0, Math.min(text.length, sel.from - starts[idx])); const b = Math.max(0, Math.min(text.length, sel.to - starts[idx]));
      return a < b ? { key: idx, pre: text.slice(0, a), sel: text.slice(a, b), post: text.slice(b) } : { text, cursor: null, key: idx };
    }
    if (idx !== cl) return { text, cursor: null, key: idx };
    const gs = graphemes(text);
    return { key: idx, before: gs.slice(0, col).map(g => g.text).join(''), at: gs[col] ? gs[col].text : ' ', after: gs.slice(col + 1).map(g => g.text).join('') };
  });
}

/**
 * The composer with its light ring. `ring` = { ref, active, mode } (motion + colour only): this wrapper steps
 * the ring on every clock frame itself, so a frame re-renders the composer, not the app.
 */
export function RingComposer({ ring: ringIn, ...props }) {
  const now = useFrame();
  const ring = ringIn ? (ringIn.ref.current = ringStep(ringIn.ref.current, { active: ringIn.active, mode: ringIn.mode, now })) : null;
  return h(Composer, { ...props, ring, now });
}

/** `ring` = a ring state from motion/ring.js, or null for the static rules. Hook-free (pure render). */
// TUI-DIVIDER: `divider` = { d, slow } (the AOCL strip state and the per-turn slow-redraw ref), drawn only on the
// ring path (motion + colour), so NO_COLOR, reduced motion and the lite TUI keep the plain rule.
/** Does the block directly above the composer close with a rule? Then no spacer and no second rule (one rule only). */
export function endsInRule({ card = null, asks = [], background = 0, pending = [], steering = [], countdown = false }) {
  if (background > 0 || pending.length || steering.length || countdown) return false;
  if (asks.length) return !askCardModel(asks[asks.length - 1].text).plain && askCardRows(asks[asks.length - 1].text, 80) > 0;
  return Boolean(card);
}

// QUOXON-PREDICTIVE-INPUT: `ghost` = the characters Tab would add (slash/paletteController.js ghost()). Drawn after the
// cursor in the placeholder role (legible, >= 4.5:1, never a hard-to-read grey), the cursor cell on its first character,
// and only when the draft is one line with the cursor at its end and nothing selected.
/**
 * QUOXON (owner 2026-11-11 "why qortex? what just happened"): while the window is attached to a slot, plain text goes
 * to that slot, so the prompt says so where you type: `› to qortex · ` before the cursor while empty, and `to qortex`
 * at the right end of the first row once typing. Compact for 72 columns (name clipped to fit).
 */
export function composerTarget(name, cols) {
  if (!name) return '';
  const room = Math.max(6, Math.min(16, Math.floor(cols / 5)));
  return `to ${clip(String(name), room)} · `;
}

export function Composer({ buf, cols, mode, busy, placeholder, name, model = null, ring = null, divider = null, now = 0, topRule = true, approvals = null, ghost = null, target = null }) {
  const bar = barLabels(cols, model, approvals);
  const tgt = composerTarget(target, cols);
  const tgtEl = tgt ? h(Text, { color: c('warn'), bold: true }, tgt) : null;
  // TUI-BAR (owner 2026-10-23): the indicator once, top-left; the session name top-right (it drops before the indicator
  // is cut); the model bottom-right. The top rule is drawn whenever the indicator is, even above a card's closing rule.
  const topExtra = bar.ind;
  const nameRoom = topExtra ? cols - 4 - cellWidth(` ${topExtra.text} `) - 4 : cols - 8;
  const topName = name && topExtra ? (nameRoom >= 6 ? clip(name, nameRoom) : '') : name;
  const empty = buf.text === '';
  const lines = composerLines(buf);
  const showGhost = Boolean(ghost) && !empty && !buf.text.includes('\n') && buf.cursor === buf.text.length && !selection(buf);
  const body = empty
    ? [h(Box, { key: 'p' }, h(Text, { color: c('sky'), bold: true }, '› '), ...(tgtEl ? [tgtEl] : []), h(Text, { inverse: true }, ' '), h(Text, { color: c('placeholder') }, clip(placeholder, Math.max(1, cols - 5 - cellWidth(tgt)))))]
    : lines.map((l, i) => h(Box, { key: l.key },
      h(Box, { flexShrink: 0 }, h(Text, { color: c('sky'), bold: true }, i === 0 ? '› ' : '  ')), // COMPOSER-EDIT: never squeezed, so wrapped rows are cols - 2 wide
      l.sel !== undefined
        ? h(Text, { color: c('input') }, l.pre, h(Text, { inverse: true }, l.sel), l.post)
        : l.at === undefined
        ? h(Text, { color: c('input') }, l.text || ' ')
        : showGhost
        ? h(Text, { color: c('input') }, l.before, h(Text, { inverse: true, color: c('placeholder') }, [...ghost][0]), h(Text, { color: c('placeholder') }, [...ghost].slice(1).join('')))
        : h(Text, { color: c('input') }, l.before, h(Text, { inverse: true }, l.at), l.after),
      // typing: the target stays on the first row, at its right end (the draft itself still starts right after `› `)
      i === 0 && tgtEl ? h(Box, { flexGrow: 1, flexShrink: 0, justifyContent: 'flex-end', paddingLeft: 1 }, h(Text, { color: c('warn'), bold: true }, tgt.replace(/ · $/, ''))) : null));
  return h(Box, { flexDirection: 'column', width: cols },
    (topRule || topExtra) ? h(Rule, { cols, color: MODE_COLOR[mode] || 'sky', name: topName, extra: topExtra, labelColor: topExtra ? c('violet') : null, ring: ring ? { state: ring, top: true } : null }) : null,
    ...body,
    (ring && divider && dividerRuleEl({ cols, label: bar.model, extra: null, divider: divider.d, now, ruleColor: c('dim'), labelColor: modelColor(model), mono: mono(), reduced: cellWidth('─') !== 1, slow: divider.slow }))
      || h(Rule, { cols, color: 'dim', name: bar.model, labelColor: modelColor(model), ring: ring ? { state: ring, top: false } : null }));
}

/** The model label's colour: its provider's brand colour, else the label role (never a grey). */
function modelColor(model) {
  if (mono()) return undefined;
  const [prov, ...rest] = String(model || '').split(' ');
  const pc = providerOf(prov, rest.join(' ')) ? providerColor(prov, rest.join(' ')) : null;
  return pc || c('label');
}

export function Pending({ pending, steering, cols }) {
  if (!pending.length && !steering.length) return null;
  return h(Box, { flexDirection: 'column', paddingLeft: 2 },
    ...steering.map(s => h(Box, { key: 's' + s.id, width: Math.max(1, cols - 2) }, h(WText, { color: c('sky') }, `↳ steering: ${String(s.text ?? '').replace(/\s+/g, ' ')}`))), // NO-TRUNCATE: your own words wrap
    ...pending.map((p, i) => h(Box, { key: 'q' + p.id, width: Math.max(1, cols - 2) }, h(WText, { color: c('dim') }, `» queued ${i + 1}: ${String(p.text ?? '').replace(/\s+/g, ' ')}`))),
    pending.length ? h(Text, { key: 'hint', color: c('dim') }, 'Up edits the last queued message') : null);
}

/** A rule drawing itself in left to right over `dur` seconds (approval card arrival). Same width every frame. */
function DrawRule({ cols, color, e, dur = 0.25 }) {
  const n = Math.round(clamp01(e / dur) * cols);
  if (n >= cols) return h(Rule, { cols, color });
  const edge = n > 0 && !mono() ? h(Text, { color: '#ffffff' }, '─') : (n > 0 ? h(Text, null, '─') : null);
  return h(Text, null, h(Text, { color: c(color) }, '─'.repeat(Math.max(0, n - 1))), edge, ' '.repeat(cols - n));
}

export const ARM_BAR = 6;
/** `motionE` = seconds since the card appeared, when motion is on: the rule draws in, the title decodes, the arming bar fills. */
/** Approvals raised by ANOTHER session: a notice line only. It never takes focus or keys; answer through /approvals. */
export function WaitingNotice({ items = [], cols }) {
  if (!items.length) return null;
  const from = [...new Set(items.map(i => i.origin || 'another session'))].slice(0, 2).join(', ');
  const n = items.length;
  return h(Text, { color: c('ask'), bold: true }, ' ' + clip(`▶ ${n} approval${n === 1 ? '' : 's'} waiting from ${from}${items.some(i => i.privileged) ? ' (privileged)' : ''}: /approvals`, cols - 2));
}

/**
 * QUOXON-ASK (owner 2026-10-16 "every ask should look like an approval card"): THE card frame for anything that needs
 * the human. Approval cards and every other ask render through this one function, so they cannot drift apart:
 * a rule, a bold title saying who is asking, label/value rows (what a yes does, in full, and why), then the
 * "▶ question? keys" footer in the ask colour, and a closing rule. `arming` replaces the footer until keys are live.
 */
/** The "▶ question? keys" line: the glyph keeps its own 2 cells and a wrapped question hangs under its text, not under the glyph. */
const HANG_ASK = /^▶ /;
export function AskFoot({ footer }) {
  const f = String(footer ?? '');
  if (!HANG_ASK.test(f)) return h(Text, { color: c('prose'), bold: true, wrap: 'wrap' }, '  ', ...runs(paintLine(f, 'ask')));
  return h(Box, { paddingLeft: 2 }, h(Box, { width: 2, flexShrink: 0 }, h(Text, { bold: true }, ...runs(paintLine('▶ ', 'ask')))), h(Box, { flexGrow: 1, flexShrink: 1 }, h(Text, { color: c('prose'), bold: true, wrap: 'wrap' }, ...runs(paintLine(f.slice(2), 'ask')))));
}
const footRows = (footer, cols) => (HANG_ASK.test(footer) ? wrapRows(footer.slice(2), cols - 4) : wrapRows(footer, cols - 2));
/**
 * QUOXON RUN-REQUEST (transcript review 2026-11-11, HIGH): a row longer than ROW_MAX lines is never cut silently.
 * Folded, it keeps ROW_MAX - 1 lines and says how many more there are (and, where the card has one, the key that shows
 * them); `full` shows every line. The folded row is still ROW_MAX lines, so the card's height budget is unchanged.
 */
const ROW_MAX = 8;
function cardRowLines(v, cols, full) {
  const lines = wrapPlain(String(v), Math.max(10, cols - 10));
  if (full || lines.length <= ROW_MAX) return { lines, more: 0 };
  return { lines: lines.slice(0, ROW_MAX - 1), more: lines.length - (ROW_MAX - 1) };
}
export function NeedsYouCard({ cols, title, rows = [], block = [], notes = [], footer, arming = null, motionE = null, lead = null, full = false, moreHint = null }) {
  const e = motionE;
  return h(Box, { flexDirection: 'column', width: cols, marginTop: 1 },
    e == null ? h(Rule, { cols, color: 'warn' }) : h(DrawRule, { cols, color: 'warn', e }),
    e == null ? h(Text, { color: c('warn'), bold: true, wrap: 'wrap' }, title) : h(Text, null, ...fxNodes([{ t: title, color: 'warn', bold: true }], { e: e - 0.1, timing: TIMING.title }, 23)),
    lead ? h(Text, { color: c('warn'), bold: true, wrap: 'wrap' }, `  ${lead}`) : null, // a destructive approval leads with what it deletes
    // APPROVAL-WHAT: wrap at word boundaries under the label instead of cutting the action or target off
    ...rows.flatMap(([k, v], ri) => { const { lines, more } = cardRowLines(v, cols, full || !moreHint); return [...lines.map((line, i) => h(Text, { key: `${ri}${k}${i}`, color: c('text') }, '  ', h(Text, { color: c('label') }, (i ? '' : k).padEnd(7)), h(Text, { color: c(k === 'risk' ? 'warn' : 'value') }, line))), ...(more ? [h(Text, { key: `${ri}${k}more`, color: c('warn'), bold: true }, '  ', ''.padEnd(7), `… ${more} more line${more === 1 ? '' : 's'}${moreHint ? ` · ${moreHint}` : ''}`)] : [])]; }),
    // block: pre-shaped segment rows shown verbatim (a command to run: never word-wrapped, never clipped)
    ...block.map((segs, i) => h(Box, { key: `b${i}`, paddingLeft: 2, width: cols }, h(Text, null, ...segs.map((sg, j) => h(Text, { key: j, color: c(sg.role || 'text'), bold: sg.bold || undefined }, sg.t))))),
    ...notes.map((n, i) => h(Text, { key: `n${i}`, color: c('warn'), bold: true, wrap: 'wrap' }, `  ${n}`)),
    arming || h(AskFoot, { footer }),
    e == null ? h(Rule, { cols, color: 'warn' }) : h(DrawRule, { cols, color: 'warn', e }));
}

/** The card's fields for an ask line (from askText): who asks, what a yes does, why, and the footer. */
export function askCardModel(text) {
  const a = parseAsk(text);
  const rows = [['do', a.action], ['why', a.reason]].filter(r => r[1]);
  if (a.plain) return { plain: true, title: '', rows: [], footer: String(text).trim() }; // one quiet line, no box (the walkthrough's prompt)
  return { title: a.title ? `⚠ ${a.title}` : `⚠ ${a.who || 'This terminal'} asks: ${a.question}`, rows, footer: `▶ ${a.question} ${keysLabel(a.keys)}`.trim() };
}

/** Any ask (y/N/c and friends) as the approval card frame. `text` is the askText line. */
export function AskCard({ text, cols, answering = null }) {
  if (!String(text ?? '').replace(/^\s*▶?\s*/, '').trim()) return null; // an empty ask draws nothing: no rules, no blank line
  // QUOXON ONE-PROMPT: the "▶ ANSWERING: ..." header lives on the live card (as on the run card), so it goes when the card settles
  if (answering) return h(Box, { flexDirection: 'column', width: cols }, h(Box, { key: 'answering', marginTop: 1, paddingLeft: 2, width: cols }, h(WText, { color: c('prose') }, ...runs(paintLine(toneText(answering, 'accent'), 'accent')))), h(AskCard, { key: 'card', text, cols }));
  const m = askCardModel(text);
  if (m.plain) return h(Box, { width: cols, marginTop: 1, flexDirection: 'column' }, h(AskFoot, { footer: m.footer }));
  return h(NeedsYouCard, { cols, title: m.title, rows: m.rows, footer: m.footer });
}
/** Rows an AskCard takes (sizes the live region). */
export const askCardRows = (text, cols) => {
  if (!String(text ?? '').replace(/^\s*▶?\s*/, '').trim()) return 0;
  const m = askCardModel(text);
  if (m.plain) return 1 + footRows(m.footer, cols);
  return 4 + wrapRows(m.title, cols) + m.rows.reduce((n, [, v]) => n + wrapPlain(String(v), Math.max(10, cols - 10)).length, 0) + footRows(m.footer, cols); // NO-TRUNCATE: an ask has no read-all key, so every row shows
};

/** APPROVAL-BURST: one card for 2+ approvals from one agent for one tool (approvalBatch.batchModel). */
export function BatchCard({ model, cols, armed, motionE = null }) {
  const e = motionE;
  const block = model.lines.flatMap((l) => wrapPlain(String(l ?? '').replace(/\s+/g, ' '), Math.max(10, cols - 8)).map((t, i) => [{ t: `${i ? '  ' : '• '}${t}`, role: 'text' }])); // NO-TRUNCATE: a long item wraps under its bullet
  if (model.more) block.push([{ t: model.more, role: 'dim' }]);
  const footer = askText(`Approve all ${model.n}?`, { keys: model.keys });
  return h(NeedsYouCard, { cols, title: model.title, rows: [], block, notes: model.notes, footer, arming: armed ? null : (e == null ? h(Text, { color: c('dim') }, '  arming…') : null), motionE: e });
}

/** The command block rows of an approval card (the exact command or tool input, verbatim). */
function approvalCommandBlock(card, cols) {
  const f = card.facts || null;
  if (!f || card.undescribable || !f.command) return [];
  return [[{ t: f.command.kind === 'input' ? 'input:' : 'command:', role: 'label' }], ...(f.command.kind === 'input' && f.command.fields && typeof f.command.fields === 'object' // QUOXON-RENDER: labelled fields, never raw JSON hard-wrapped
    ? inputFieldRows(f.command.fields, cols - 4 - GUTTER.length, { clip: f.command.clipFields ? (s) => clipVisible(s, CMD_CARD_MAX) : null }).map((r) => [{ t: GUTTER, role: 'label' }, ...r])
    : codeRows(f.command.shown.split('\n'), cols - 4))];
}
/** Rows of an approval card that are not the command block: rules, title, the fact rows, notes, arming, footer. */
const CARD_FRAME_ROWS = 16;
/**
 * quox#2263 (HIGH): what part of the command a card would hide from its approver. `lines`: command rows past the room the
 * card has (null room = no limit). `clipped`: the card has no whole command and shows only a summary the server or the
 * describer already cut off (a trailing … or [truncated]). `hidden`: either, so the card must offer v before y.
 */
export function approvalHidden(card, { room = null, cols = 100 } = {}) {
  if (!card) return { lines: 0, clipped: false, cap: Infinity, hidden: false };
  const total = approvalCommandBlock(card, cols).length;
  const cap = room == null ? Infinity : Math.max(4, room - CARD_FRAME_ROWS);
  const lines = Math.max(0, total - cap);
  const cut = (v) => typeof v === 'string' && /(?:…|\[truncated\])\s*$/.test(v);
  const cmd = card.facts?.command;
  // quox#2263 follow-up: a command text that is itself cut is clipped too, even when it fits the card
  const clipped = cmd ? (cmd.truncated === true || (cmd.kind === 'command' && isCutText(cmd.text))) : (card.commandTruncated === true || cut(card.target) || cut(card.what));
  return { lines, clipped, cap, hidden: lines > 0 || clipped };
}
/** The hidden part in words, for the label and the footer. */
export const hiddenWords = (hid) => (hid.lines ? `${hid.lines} line${hid.lines === 1 ? '' : 's'} hidden` : 'cut off');

export function ApprovalCard({ card, org, cols, armed, draftHint = null, motionE = null, confirm = false, position = null, signedOut = false, room = null }) {
  const when = card.askedAt ? String(card.askedAt).replace('T', ' ').slice(0, 16) + ' UTC' : null;
  const rows = card.undescribable ? [['what', card.what], ['from', card.askedBy || card.origin], ['asked', when], ['org', org]].filter(r => r[1]) : [
    ['what', card.what && card.what !== card.tool ? card.what : null], ['tool', card.tool], ['target', card.target], ['scope', card.scope], ['risk', card.risk], ['from', card.foreign ? card.origin : null], ['org', card.plan && (card.plan.orgName || card.plan.orgId) ? orgLabel(card.plan.orgName, card.plan.orgId) : org]
  ].filter(r => r[1]);
  if (card.plan) { // the plan itself, so the approver sees what they are approving
    if (card.plan.lines.length) card.plan.lines.forEach((l, i) => rows.push([i ? '' : 'plan', l]));
    else rows.push(['plan', card.plan.loaded ? 'this objective has no steps recorded' : 'could not load the plan steps, deny or check `quox objective get` first']);
  }
  if (card.privileged) rows.push(['grants', `PRIVILEGED: ${[card.tool, card.target].filter(Boolean).join(' ')}`]);
  // APPROVAL-WWWH: what exactly (verbatim), where, who, why, when, read-only or write. The command is a block: never word-wrapped.
  const f = card.facts || null;
  const hid = approvalHidden(card, { room, cols });
  const block = approvalCommandBlock(card, cols).slice(0, hid.cap);
  if (hid.lines) block.push([{ t: `(${hiddenWords(hid)})${card.fullSeen ? (card.fullUnknown ? ', Quox has only a cut-off summary of this command (printed above)' : ', the full command is printed above') : ' · v shows all of it'}`, role: 'warn', bold: true }]);
  if (f && !card.undescribable) {
    if (f.where && /^\d+ (hosts|targets):/.test(f.where)) { for (const k of ['target', 'what']) { const i = rows.findIndex(r => r[0] === k && (k === 'target' || String(r[1]).includes(f.hostList[1]))); if (i >= 0) rows.splice(i, 1); } }
    if (f.background) { const i = rows.findIndex(r => r[0] === 'what'); const note = BACKGROUND_NOTE[0].toUpperCase() + BACKGROUND_NOTE.slice(1); if (i >= 0) rows[i] = ['what', `${rows[i][1]}. ${note}`]; else rows.unshift(['what', note]); }
    for (const r of [['where', f.where], ['who', f.who], ['why', f.why], ['asked', [f.asked && (f.askedRich ? f.asked : `"${f.asked}"`), f.when].filter(Boolean).join(' · ') || null], ['class', f.access]]) if (r[1]) rows.push(r);
  }
  const e = motionE;
  const title = `⚠ Approval needed${position && position.n > 1 ? ` (${position.i} of ${position.n})` : ''}: execution is held`;
  const filled = e == null ? 0 : Math.min(ARM_BAR, Math.floor(clamp01(e / 0.3) * ARM_BAR));
  const arming = e == null || mono()
    ? h(Text, { color: c('dim') }, e == null ? '  arming…' : `  arming… ${'▰'.repeat(filled)}${'▱'.repeat(ARM_BAR - filled)}`)
    : h(Text, null, h(Text, { color: c('dim') }, '  arming… '), h(Text, { color: c('warn') }, '▰'.repeat(filled)), h(Text, { color: c('faint') }, '▱'.repeat(ARM_BAR - filled)));
  const footer = signedOut ? askText('Read-only while signed out. Sign in to answer?', { keys: 'y signs in' })
    : card.privileged && confirm ? `▶ Grant ${[card.tool, card.target].filter(Boolean).join(' ')}? press y again to confirm, any other key cancels`
    : card.undescribable && confirm ? '▶ Quox could not describe this action. Approve it anyway? press y again to confirm, any other key cancels'
      : draftHint === 'reason' ? askText('Why deny it?', { keys: 'type a reason · Enter denies · Esc goes back to y/n' })
      : draftHint === 'focus' ? askText('Approve it?', { keys: 'y approve · n deny · card focused (Esc returns to your draft)' }) // RESTORE-TUI: every y/n goes through askText (same text)
      : draftHint === 'draft' ? askText('Approve it?', { keys: 'y/n answer once your draft is empty · Tab to answer the approval card (your draft is kept)' })
        : hid.hidden && !card.fullSeen ? `▶ ${card.destructive ? 'Delete' : 'Approve'} it? v see the full command first (${hiddenWords(hid)}) · n deny · c chat · Tab later · /approvals all` // quox#2263: never y on lines the approver has not seen
        : hid.hidden && card.fullUnknown ? '▶ Quox does not have the whole command, so it cannot be approved here. n deny · c chat · Tab later · /approvals all'
        : card.destructive ? '▶ Delete it? y then type the name · n deny · c chat · Tab later · /approvals all'
          : '▶ Approve it? y approve · n deny · c chat · Tab later · /approvals all';
  return h(NeedsYouCard, { cols, title, rows, block, lead: card.destructive ? `DELETES ${card.destructive.label}` : null, notes: [...(f && f.askedNone ? ['nothing in your request asks for this'] : []), ...(card.undescribable && !confirm ? ['Quox could not describe this action'] : []), ...(hid.clipped ? [`the command is cut off: the rest is not on this card${card.fullSeen ? ' (everything Quox has is printed above)' : ', v shows everything Quox has'}`] : []), ...(position && position.others > 0 ? [`other sessions: ${position.others} waiting · /approvals`] : [])], footer, arming: armed ? null : arming, motionE: e });
}

/** Columns the status line's Q takes: 2 for the Braille glyph, 1 for the Ⓠ fallback (2 where Ambiguous is wide). */
export const statusGlyphWidth = () => cellWidth(glyphStill('resting', { mono: mono(), mode: glyphMode(process.env) }).text);

/** The composer mode in plain words on the status line's context row. */
export const MODE_WORDS = { ask: 'ask first', auto: 'auto, acts without asking', plan: 'plan only' };

/**
 * The status as ONE continuous line that wraps (owner 2026-10-17 19:47: "should just make it one long line that wraps
 * to second or third line if needed ... so much space, looks wrong"). With nothing attached it names CommanderQ, the
 * agent plain chat goes to (owner 2026-11-13: "CommanderQ = NONE! fix this please.", replacing the 2026-10-17 "agent: none").
 * `● agent X · ⬢ slot S · ⬢ groups a 2, b · profile P · org O · mode ask first · rules · ↻ auto-restart`, wrapped
 * onto as few rows as it needs, evened out so no item sits alone, broken only between items, every further row at
 * the same left edge (never inside an item; a
 * single value too long for a row is split across rows). The key hints are separate: always their own row at that
 * same left edge, so nothing is right-aligned and no row carries a gap. The model sits on the composer's bottom rule
 * (modelRuleLabel). Widths are terminal cells under the ambiguous-width policy (cells.js).
 * Pure: rows of { text, segs, hint, gap, lead } where segs are [text, kind, extra].
 */
export function statusRows({ cols, slot, agent, groups = [], parts, hint, qw = statusGlyphWidth(), wide = ambiguousWide() }) {
  const len = (t) => cellWidth(t, { wide });
  const W = Math.max(12, cols - 1);
  const lead = 1 + qw + len(' ✦ '); // ' ' + Q + ' ✦ '
  const room = Math.max(4, W - lead);
  // a token: segs to draw, joined to the previous token on the same row by `pre`
  const tokens = [];
  const who = agent || CHAT_AGENT.name;
  tokens.push({ pre: ' · ', segs: [['● ', 'agentDot', who], ['agent ', 'label'], [who, 'agent', who]] });
  tokens.push({ pre: ' · ', segs: slot ? [['⬢ ', 'icon'], ['slot ', 'label'], [slot, 'value']] : [['⬡ no slot', 'label']] });
  (groups || []).filter(g => g?.name).forEach((g, i) => tokens.push({ pre: i ? ', ' : ' · ',
    segs: [...(i ? [] : [['⬢ ', 'icon'], ['groups ', 'label']]), [g.name, 'value'], ...(g.unread ? [[' ' + g.unread, 'number']] : [])] }));
  const p = parts || {};
  // every context item says what it is (owner: "profile moo .. ask?? what?"); /help status explains each in a line
  const word = { profile: 'profile ', org: 'org ', mode: 'mode ' };
  const val = (k) => k === 'mode' ? (MODE_WORDS[p.mode] || null) : k === 'auto' ? '↻ auto-restart' : String(p[k]);
  for (const k of ['profile', 'org', 'server', 'remote', 'mode', 'rules', 'auto', 'watch'].filter(k => (k === 'watch' ? p.watch != null && p.watch !== false : p[k]))) tokens.push({ pre: ' · ',
    segs: k === 'watch' ? [['◉ ', 'icon'], ['watching ', 'label'], [String(p.watch), 'value']] // quoxai/quox#1819: /orchestrator on
      : k === 'server' ? [['⬡ ', 'icon'], ['server ', 'label'], [p.server.name, 'value'], ...(p.server.role ? [[` (${p.server.role})`, 'label']] : [])]
      : k === 'remote' ? [['→ ', 'icon'], [String(p.remote), 'value']]
      : word[k] && val(k) ? [[word[k], 'label'], [val(k), k === 'mode' && p.mode === 'plan' ? 'violet' : 'value']] : [[k === 'mode' ? String(p[k]) : val(k), 'label']] });
  const tlen = (tk) => tk.segs.reduce((n, sg) => n + len(sg[0]), 0);
  // split a token too wide for a row into row-sized pieces (whole characters by cell width, never an ellipsis)
  const fit = (tk) => {
    if (tlen(tk) <= room) return [tk];
    const out = [];
    let segs = [], w = 0;
    const flush = () => { out.push({ pre: out.length ? '' : tk.pre, segs, forceBreak: out.length > 0 }); segs = []; w = 0; };
    for (const [t, k, x] of tk.segs) for (const ch of t) {
      const cw = len(ch);
      if (w + cw > room && segs.length) flush();
      const last = segs[segs.length - 1];
      if (last && last[1] === k) last[0] += ch; else segs.push([ch, k, x]);
      w += cw;
    }
    if (segs.length) flush();
    return out;
  };
  // fill each row left to right; break only between items (or at a forced piece of an over-long one)
  const pack = (pieces, limit = room) => {
    const rows = [];
    let cur = null, w = 0;
    for (const tk of pieces) {
      const need = tlen(tk) + (cur && cur.length ? len(tk.pre) : 0);
      if (!cur || tk.forceBreak || w + need > limit) { cur = [{ ...tk, pre: '' }]; rows.push(cur); w = tlen(tk); continue; }
      cur.push(tk); w += need;
    }
    return rows;
  };
  // as few rows as filling gives, evened out (the narrowest limit that keeps that count): no item left alone on a row
  const balanced = (pieces) => {
    const n = pack(pieces).length;
    if (n < 2) return pack(pieces);
    let lo = Math.max(1, ...pieces.map(tlen)), hi = room;
    while (lo < hi) { const m = (lo + hi) >> 1; if (pack(pieces, m).length <= n) hi = m; else lo = m + 1; }
    return pack(pieces, lo);
  };
  const toSegs = (row) => row.flatMap(tk => [...(tk.pre ? [[tk.pre, 'sep']] : []), ...tk.segs]);
  const rowsOut = balanced(tokens.flatMap(fit)).map(row => ({ segs: toSegs(row), hint: '' }));
  const hintS = String(hint || '');
  if (hintS) for (const r of pack(hintS.split(' · ').map(t => ({ pre: ' · ', segs: [[t, 'hint']] })))) rowsOut.push({ segs: [], hint: toSegs(r).map(x => x[0]).join('') });
  const pad = ' '.repeat(lead);
  return rowsOut.map((r, i) => {
    const body = r.segs.map(x => x[0]).join('');
    const head = i === 0 ? ' ' + 'Ⓠ'.padEnd(qw, ' ') + ' ✦ ' : pad;
    return { segs: r.segs, hint: r.hint, gap: 0, lead, text: head + body + r.hint };
  });
}

/** QUOXON-FW17: custom rows, one truncated line each, just above the status line. */
export function RowsBar({ rows, cols, limit }) {
  if (!rows?.length) return null;
  // TUI-QPE: layoutRows fits cells rows by keep (whole items drop, never mid-word), lines up a grid's columns and
  // leaves out rows below their min_cols; plain rows take the classic rowParts + clipParts path unchanged.
  // /qpe N keeps the first N lines of a grid; it applies to drawn lines (a row can bring several), so expand first.
  const laid = layoutRows(limit ? limitGrid(expandLines(rows), limit.grid, limit.n) : rows, cols);
  if (!laid.length) return null;
  return h(Box, { flexDirection: 'column', width: cols },
    ...laid.map(({ st: r, parts }) =>
      // ROWS: label, value, tone and trend as their own runs; every role is a palette colour (no grey, owner rule).
      h(Text, { key: r.row.id, wrap: 'truncate-end' }, ' ', ...parts.map(([t, role, bold], i) => h(Text, { key: i, color: c(themeRole(role)), bold: Boolean(bold) }, t)))));
}

export function StatusLine({ cols, slot, agent, groups = [], parts, right }) {
  const p = Array.isArray(parts) ? { profile: parts[0], org: parts[1], model: parts[2], mode: parts[3], rules: parts[4], auto: parts[5], server: parts[6], remote: parts[7], watch: parts[8] } : parts;
  const qw = statusGlyphWidth();
  const rows = statusRows({ cols, slot, agent, groups, parts: p, hint: right, qw });
  // The still Q (qglyph.js): two Braille cells, or Ⓠ under NO_COLOR / no Braille. statusRows reserved its width.
  const q = glyphStill('resting', { mono: mono(), mode: glyphMode(process.env), depth: colorDepth(process.env) });
  const colour = (k, x) => k === 'agentDot' || k === 'agent' ? agentColor(x) : c(k === 'sep' || k === 'hint' ? 'label' : k);
  return h(Box, { width: cols, flexDirection: 'column' }, ...rows.map((r, i) => h(Text, { key: 'r' + i, wrap: 'truncate-end' },
    i === 0 ? h(Text, null, ' ', h(Text, { bold: true }, ...cellNodes(q.cells, 'sq')), h(Text, { color: c('icon') }, ' ✦ ')) : ' '.repeat(r.lead),
    ...r.segs.map(([t, k, x], j) => h(Text, { key: j, color: colour(k, x), bold: k === 'agent' || k === 'number' }, t)),
    r.hint ? h(Text, { color: c('label') }, ' '.repeat(r.gap), ...hintNodes(r.hint)) : null))); // no grey (owner rule)
}

/** `Enter send · /help`: each key in the key role, its words and the separators in label (never a grey). */
function hintNodes(hint) {
  return hint.split(' · ').flatMap((part, i) => {
    const [k, ...rest] = part.split(' ');
    return [i ? h(Text, { key: 's' + i, color: c('label') }, ' · ') : null, h(Text, { key: 'k' + i, color: c('key') }, k), rest.length ? h(Text, { key: 'w' + i, color: c('label') }, ' ' + rest.join(' ')) : null];
  }).filter(Boolean);
}

/** Live, actionable counts under the status line. Never a transcript message. */
export function NotifyBar({ approvals, error, cols, signedOut = false, alerts = [], hideCount = false, inbox = '', spinner = '', away = false, awayCount = 0, dnd = false, dndCount = 0, awaySince = 0, dndUntil = 0, awayUnknown = false }) {
  const hm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  if (away && dnd && !signedOut) { // DND: one persistent quiet line, shown even at 0 waiting so the mode is never invisible
    const head = dndUntil ? `🌙 do not disturb until ${hm(dndUntil)}` : '🌙 do not disturb';
    return h(Text, { color: c('ask'), bold: true }, ' ' + clip(`${head}${dndCount ? ` · ${dndCount} waiting` : ''} · /morningreport`, cols - 3));
  }
  if (away && !signedOut) { // AFK-QUIET-CARDS: away shows one quiet line, never a prompt
    const n = awayCount || approvals || 0;
    const head = awaySince ? `🌙 away since ${hm(awaySince)} · /back` : awayUnknown ? '🌙 away (since before this window opened) · /back' : '🌙 away · /back';
    return h(Text, { color: c('ask'), bold: true }, ' ' + clip(n ? `⏸ ${n} approval${n === 1 ? '' : 's'} waiting · /back to review` : head, cols - 3)); // >0 keeps the existing wording (asserted elsewhere)
  }
  const base = NotifyBarBase({ approvals, error, cols, signedOut, alerts, hideCount });
  const line = inbox && !signedOut ? h(Text, { key: 'inbox', color: c('ask'), bold: true }, ' ' + clip(inbox, cols - 3)) : null; // HITL-INBOX-BAR: 📨 N new · newest title
  const spin = spinner ? h(Text, { key: 'spin', color: c('ask') }, ' ' + clip(spinner, cols - 3)) : null; // INSTANT-FEEDBACK: ⠋ <verb>…
  const parts = [base, line, spin].filter(Boolean);
  return parts.length > 1 ? h(Box, { flexDirection: 'column' }, ...parts) : (parts[0] || base);
}
function NotifyBarBase({ approvals, error, cols, signedOut = false, alerts = [], hideCount = false }) {
  if (signedOut) return h(Text, { color: c('warn') }, ' ' + clip('not signed in: approvals unavailable until you sign in', cols - 2));
  const count = approvals && !hideCount ? h(Text, { key: 'n', color: c('ask'), bold: true }, ' ' + clip(`▶ ${approvals} approval${approvals === 1 ? '' : 's'} waiting for you${error ? ' (last known)' : ''} · /approvals`, cols - 3)) : null;
  // Background workflows that keep failing: one deduped line each (max 2), never roster rows.
  const alertLines = alerts.slice(0, 2).map((t, i) => h(Box, { key: 'a' + i, paddingLeft: 1, width: cols }, h(WText, { color: c('fail') }, String(t ?? '')))); // NO-TRUNCATE: a failure line wraps, never cut
  if (alertLines.length) {
    return h(Box, { flexDirection: 'column' }, count, ...alertLines,
      error ? h(Text, { key: 'e', color: c('warn') }, ' ' + clip('approvals unavailable: inbox not reachable, will retry', cols - 2)) : null);
  }
  if (!error) return count;
  // A failed refresh is never "no approvals": say the inbox is unavailable, keep any last known count.
  return h(Box, { flexDirection: 'column' }, count,
    h(Text, { key: 'e', color: c('warn') }, ' ' + clip('approvals unavailable: inbox not reachable, will retry', cols - 2)));
}

const ROSTER_TONE = { running: 'sky', waiting: 'warn', done: 'ok', failed: 'fail' };
/** Live roster under the status line. `view` comes from roster.rosterView; `peek` is plain lines; `confirm` a question. */
export function Roster({ view, peek = [], confirm = null, hint = null, cols, fx = null }) {
  if (view.mode === 'hidden') return null;
  if (view.mode === 'summary') return h(Text, { color: c('dim'), wrap: 'truncate-end' }, view.summary);
  return h(Box, { flexDirection: 'column', width: cols },
    // glyph keeps the state colour; the rest of the line steps down in tone with position and (for finished rows) age
    ...view.lines.map((l, i) => {
      const e = fx && l.key != null ? fx(l.key) : null; // a row that just appeared decodes in (new rows land on top)
      const row = h(Text, { key: 'r' + i, bold: l.selected, wrap: 'truncate-end' },
        h(Text, { color: c(l.selected ? 'text' : (l.glyphRole || ROSTER_TONE[l.state])) }, ' ' + l.marker + l.glyph),
        e == null ? h(Text, { color: c(l.selected ? 'text' : l.tone) }, l.rest) : h(Text, null, ...fxNodes([{ t: l.rest, color: l.selected ? 'text' : l.tone }], { e, timing: TIMING.roster }, 29 + i)),
        l.pulse ? h(Text, { color: c(l.pulseRole === 'dim' && l.selected ? 'text' : l.pulseRole) }, l.pulse) : null);
      return l.extra ? h(Box, { key: 'rx' + i, flexDirection: 'column' }, row, ...l.extra.map((t, j) => h(Text, { key: j, color: c('error') }, '     ' + t))) : row; // the stop reason, whole and wrapped
    }),
    view.more ? h(Text, { key: 'more', color: c('dim') }, `   +${view.more} more · /roster`) : null,
    ...peek.flatMap((p, i) => wrapText(p, cols - 5).map((t, j) => h(Text, { key: `p${i}.${j}`, color: c('dim') }, (j ? '     ' : '   ') + t))), // QLOOP-LIVE: a peek line wraps, it is never cut
    confirm ? h(Box, { key: 'cf', paddingLeft: 1, width: cols }, h(WText, { color: c('warn') }, confirm)) : null, // NO-TRUNCATE: the question names the whole thing it stops
    hint ? h(Text, { key: 'h', color: c('dim') }, ' ' + clip(hint, cols - 2)) : null);
}
