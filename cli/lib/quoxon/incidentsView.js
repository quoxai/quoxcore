/**
 * QUOXON incidents-tui (owner 2026-11-12: "I want /incidents command and get a simple list ... '/incident 1 assign
 * vulcan' or suggested agents"; 11:41 "what is claiming? ... the flow isnt intuitive"). Pure helpers; app.js owns
 * the calls. Same data and writes as `quox monitoring incidents list|get|claim|assign|status`:
 *   GET /governance/incidents (open + assigned + investigating), GET /governance/incidents/:id,
 *   POST /governance/incidents/:id/transition (claim, resolve, false-positive), POST /governance/incidents/:id/assign.
 * Numbers refer to the last list shown. The list fits the terminal width (72 by default): truncate, never wrap.
 */
import { ageOf } from './inboxView.js';
import { wrapHang } from './objects/model.js';
import { TERMINAL, nextSteps, ownerLabel, splitTitle } from '../core/incidentFlow.js';
import { subOf } from './slash/subcommands.js';

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return [...t].length > n ? `${[...t].slice(0, Math.max(0, n - 1)).join('')}…` : t; };
const pad = (s, n) => { const t = clip(s, n); return t + ' '.repeat(Math.max(0, n - [...t].length)); };
const SEV_ORDER = ['critical', 'high', 'medium', 'low', 'info'];
const SEV_SHORT = { critical: 'crit', high: 'high', medium: 'med', low: 'low', info: 'info' };

export const INCIDENT_USAGE = 'Usage: /incidents (open list) | /incident N (detail) | /incident N claim | /incident N assign <slot|agent> | /incident N resolve "<what you did>" | /incident N false-positive "<why>". N is from the last list.';

const unquote = (s) => { const t = String(s || '').trim(); const m = /^(["'])([\s\S]*)\1$/.exec(t); return (m ? m[2] : t).trim(); };

/**
 * '' | list | N | #N | show N | N show | N claim | claim N | N assign <name> | assign N <name> | N resolve <text> |
 * N false-positive <text> (also fp) -> { kind, n?, agent?, text? } | { kind:'usage' }
 */
export function parseIncident(arg) {
  const raw = String(arg || '').trim();
  const words = raw.split(/\s+/).filter(Boolean);
  if (!words.length) return { kind: 'list' };
  const num = (w) => { const m = /^#?(\d+)$/.exec(w || ''); return m && Number(m[1]) >= 1 ? Number(m[1]) : null; };
  if (words.length === 1 && subOf('incident', words[0]) === 'list') return { kind: 'list' };
  let n = num(words[0]);
  let verb;
  let restIdx;
  if (n) {
    if (words.length === 1) return { kind: 'show', n };
    verb = subOf('incident', words[1]); restIdx = 2;
  } else {
    verb = subOf('incident', words[0]); n = num(words[1]); restIdx = 2;
    if (!n) return { kind: 'usage' };
  }
  const rest = words.slice(restIdx).join(' ');
  if (verb === 'show' && !rest) return { kind: 'show', n };
  if (verb === 'claim' && !rest) return { kind: 'claim', n };
  if (verb === 'assign') return { kind: 'assign', n, agent: words.slice(restIdx).length > 1 ? '' : (words[restIdx] || '') };
  if (verb === 'resolve') return { kind: 'resolve', n, text: unquote(raw.split(/\s+/).slice(restIdx).join(' ')) };
  if (verb === 'false-positive') return { kind: 'false-positive', n, text: unquote(raw.split(/\s+/).slice(restIdx).join(' ')) };
  return { kind: 'usage' };
}

const createdMs = (r) => { const t = Date.parse(r?.created_at || ''); return Number.isFinite(t) ? t : 0; };

/** Not-closed incidents, deduped by id, most severe first, then newest. */
export function openIncidents(rows) {
  const seen = new Set();
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || !r.id || seen.has(r.id) || TERMINAL.includes(r.status)) continue;
    seen.add(r.id); out.push(r);
  }
  const sev = (r) => { const i = SEV_ORDER.indexOf(r.severity); return i < 0 ? SEV_ORDER.length : i; };
  return out.sort((a, b) => (sev(a) - sev(b)) || (createdMs(b) - createdMs(a)));
}

/** The incident a number points at in the last list shown, or null. */
export function incidentByNumber(shown, n) {
  if (!Array.isArray(shown) || !Number.isInteger(n) || n < 1) return null;
  return shown[n - 1] || null;
}

/** The numbered list: one row per incident and its next step underneath. Every line fits `cols`. -> [{ text, tone }] */
export function incidentTable(rows, now = Date.now(), cols = 72, me = null) {
  const W = Math.max(40, Math.min(Number.isFinite(cols) ? cols : 72, 120));
  if (!rows || !rows.length) return [{ text: clip('No open incidents. (quox monitoring incidents list --status resolved shows closed ones)', W), tone: 'ok' }];
  const fixed = 3 + 5 + 4 + 1 + 1 + 9;
  const hostW = Math.min(15, Math.floor((W - fixed) * 0.35));
  const titleW = W - fixed - hostW;
  const out = [{ text: clip(`${pad('#', 3)}${pad('sev', 5)}${pad('age', 4)}${pad('host', hostW)} ${pad('title', titleW)} owner`, W), tone: 'dim' }];
  rows.forEach((r, i) => {
    const { host, title } = splitTitle(r);
    const line = `${pad(i + 1, 3)}${pad(SEV_SHORT[r.severity] || r.severity || '?', 5)}${pad(ageOf(r.created_at, now), 4)}${pad(host || '-', hostW)} ${pad(title, titleW)} ${clip(ownerLabel(r.assigned_to, me), 9)}`;
    out.push({ text: clip(line, W), tone: r.severity === 'critical' || r.severity === 'high' ? 'warn' : undefined });
    out.push({ text: clip(`    next: ${nextSteps(r, { me }).short}`, W), tone: 'dim' });
  });
  out.push({ text: clip('/incident N detail · N claim · N assign <slot|agent>', W), tone: 'dim' });
  return out;
}

/** /incident N syntax for the next steps. */
export const tuiCmd = (n) => (verb, extra = '') => {
  if (verb === 'claim') return `/incident ${n} claim`;
  if (verb === 'assign') return `/incident ${n} assign ${extra || '<slot|agent>'}`;
  if (verb === 'resolve') return `/incident ${n} resolve "${extra || '<what you did>'}"`;
  if (verb === 'false-positive') return `/incident ${n} false-positive "${extra || '<why>'}"`;
  if (verb === 'attach') return `/attach ${extra}`;
  if (verb === 'say') return `/say ${extra} <message>`;
  return '';
};

/** One incident in full, with its next steps in /incident N syntax. Every line fits `cols`. -> [{ text, tone }] */
export function incidentDetail(inc, now = Date.now(), n = 1, cols = 72, me = null) {
  const W = Math.max(40, Math.min(Number.isFinite(cols) ? cols : 72, 120));
  const wrap = (text, tone, hang = 2) => wrapHang(text, W, hang).map((t) => ({ text: t, tone })); // NO-TRUNCATE: wrapped, never clipped
  const { host } = splitTitle(inc);
  const out = [];
  out.push(...wrap(`[${inc.severity || '?'}] ${String(inc.status || 'open').replace('_', ' ')} · ${ageOf(inc.created_at, now)} ago${host ? ` · ${host}` : ''}`, inc.severity === 'critical' || inc.severity === 'high' ? 'warn' : 'ok'));
  out.push(...wrap(inc.title || '(no title)', undefined));
  if (inc.description) out.push(...wrap(inc.description, 'dim'));
  const others = (inc.suggested_candidates || []).filter((a) => a !== inc.suggested_agent);
  const sug = inc.suggested_agent ? ` · suggested: ${inc.suggested_agent}${inc.suggested_domain ? ` (${inc.suggested_domain})` : ''}${others.length ? `, also ${others.join(', ')}` : ''}` : '';
  out.push(...wrap(`owner: ${ownerLabel(inc.assigned_to, me)}${sug}`, 'dim'));
  if (inc.resolution) out.push(...wrap(`resolution: ${inc.resolution}`, 'dim'));
  out.push(...wrap(`id ${inc.id} · ${inc.incident_type || 'incident'}`, 'dim'));
  const ns = nextSteps(inc, { cmd: tuiCmd(n), me });
  out.push(...wrap(`Next: ${ns.lead}`, 'ok'));
  for (const s of ns.steps) out.push(...wrap(`  ${s.cmd}: ${s.why}`, undefined, 4));
  return out;
}
