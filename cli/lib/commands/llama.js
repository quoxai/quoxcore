/**
 * QLLAMA P2: `quox llama hosts|status|models|ps [--host <id>]`, read-only monitoring of the org's local
 * inference hosts (Ollama, LM Studio, vLLM) stored in the vault.
 *
 *   quox llama hosts                  the org's hosts: id, name, engine, origin (no probe)
 *   quox llama status [--host <id>]   per host: reachable, Ollama version, loaded models, installed count
 *   quox llama models [--host <id>]   installed models per host (size, params, quant, modified)
 *   quox llama ps [--host <id>]       loaded models per host (VRAM, context, keep-alive left)
 *
 * QLLAMA P4 (pushed telemetry from qllama on the host, and the push tokens it uses):
 *   quox llama hw [--host <id>]               latest pushed hardware snapshot per host: age, watts, temp, fans,
 *                                             memory pressure, decode tok/s, busy slots (+ 24 h history in --json)
 *   quox llama watch [--host <id>] [--minutes 60]   QLLAMA P4b: that pushed history over the last N minutes (at most
 *                                             1440) per metric: min, avg, max, last, trend (rising/falling/steady)
 *   quox llama token create <host-id> [--label t]   approval-gated (llama_token_create via /api/v1/tools/execute,
 *                                             the vm.js pattern); prints the approval id, never a token
 *   quox llama token claim <approval-id>      after approval, the person who asked collects the token ONCE
 *   quox llama token list [--host <id>]       the org's push tokens: id, host, state, last used (no secret)
 *   quox llama token revoke <token-id>        approval-gated (llama_token_revoke)
 *
 * QLLAMA P6 (model lifecycle on one Ollama host; each write files an approval card, nothing is sent until a person
 * approves; a model that will not fit, is not on the org allowlist or is a disallowed cloud model is refused first):
 *   quox llama warm <model> --host <id> [--keep-alive 30m]   load it (llama_warm)
 *   quox llama unload <model> --host <id>                    unload it now (llama_unload)
 *   quox llama pin|unpin <model> --host <id>                 keep it loaded / back to the host default (llama_pin)
 *   quox llama pull <model> --host <id>                      download it (llama_pull), reports the bytes added
 *   quox llama rm <model> --host <id>                        delete it from disk (llama_rm)
 *   quox llama fit <model> --host <id>                       read: fits?, bytes needed/free, what would unload, allowed?
 *
 * QLLAMA P5 (why is it slow, from measured numbers only; services/collector/lib/qllama/why.js):
 *   quox llama why [--host <id>]              verdict, each finding (✖ bad, ⚠ warn, ◐ info) with its numbers and advice,
 *                                             then what was not checked; no --host = the org's first host
 * QLLAMA P3 (the flight recorder of local inference calls; services/collector/lib/qllama/inferenceCalls.js):
 *   quox llama history [--agent a] [--model m] [--host id] [--kind chat|embed] [--since 1h|24h|7d|ISO] [--limit n]
 *                                             recorded calls newest first: time, agent, model, host, tokens, latency,
 *                                             decode tok/s, outcome (limit default 50, at most 500)
 *   quox llama top [--since 24h] [--by model|agent|host]   calls, errors, tokens, p50/p95 latency and decode tok/s per group
 * QLLAMA P7 (admission control: per host slots = NUM_PARALLEL, lanes interactive > agent > background;
 * services/collector/lib/qllama/admission.js):
 *   quox llama queue [--host <id>]            per host and pool (generate, embed): slots in use of total, waiting per
 *                                             lane, oldest wait, timeouts and rejections since the collector started
 * QLLAMA P8 (the bench lab: a FIXED workload, services/collector/lib/qllama/bench.js, so the numbers are receipts):
 *   quox llama bench <model> --host <id> [--workload generate|embed]   approval-gated (llama_bench via
 *                                             /api/v1/tools/execute, after the same fit and policy check as warm); prints
 *                                             the approval id; one bench per host at a time
 *   quox llama benches [--host id] [--model m] [--limit n]   kept results: when, host, model, workload, decode and
 *                                             prefill tok/s (texts/s for embed), load time, watts when pushed
 *   quox llama benches show <id>              one bench: each run, the medians, telemetry at start and end, approval
 * QLLAMA P9 (a Quoxon status row, the public status-row contract in docs/STATUS_ROWS.md):
 *   quox llama status --row [--host <id>]     ONE line: the busiest host (else the first), model, busy/total slots, watts,
 *                                             memory pressure; with --json the contract {text, tone}. Add it as a row with
 *                                             quox rows add llama --cmd 'quox --json llama status --row' --every 1m
 *
 * Backend: GET /api/v1/llama/{hosts,status,models,ps} on the collector (services/collector/lib/qllama/).
 * The org is the signed-in user's, server side; no org is sent from here. The P2 verbs only read; pulling, deleting or
 * loading a model goes through the approval-gated tools (P6, below).
 *
 * Honesty: a non-2xx is an ERROR naming the verb, route and status, never "0 hosts". An unreachable or refused
 * host is shown as such, never as a host with no models.
 */

import { InvalidArgumentError } from 'commander';
import { resolveEndpoint } from '../api/endpoints.js';
import { ICONS, line as glyphLine } from '../core/quoxglyph.js';

// The 🦙 icon is claimed in the QuoxGlyph spec registry (key `qllama`); the vendored quoxglyph.js is source-locked to
// the package, so it is added to the exported registry at import time, as lib/core/loopGlyph.js does for QLOOP.
ICONS.qllama = ICONS.qllama || '🦙 QLLAMA';

// Block bodies on purpose: cli/scripts/export-leaf-methods.mjs reads a top-level helper's body from the next '{'.
function isJson(program) { return program.opts().output === 'json'; }
function plural(n, one, many) { return `${n} ${Number(n) === 1 ? one : (many || `${one}s`)}`; }

function bytes(v) {
  const n = Number(v);
  if (v === null || v === undefined || !Number.isFinite(n)) return '-';
  if (n >= 2 ** 30) return `${(n / 2 ** 30).toFixed(1)} GiB`;
  if (n >= 2 ** 20) return `${Math.round(n / 2 ** 20)} MiB`;
  return `${n} B`;
}

function left(s) {
  if (s === null || s === undefined) return 'keep-alive unknown';
  const n = Math.max(0, Math.floor(Number(s)));
  if (n === 0) return 'expiring';
  const m = Math.floor(n / 60);
  const r = n % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m left`;
  return m ? `${m}m ${r}s left` : `${r}s left`;
}

function pad(rows) {
  const w = [];
  for (const r of rows) r.forEach((c, i) => { w[i] = Math.max(w[i] || 0, [...String(c)].length); });
  return rows.map((r) => r.map((c, i) => String(c) + ' '.repeat(w[i] - [...String(c)].length)).join('  ').trimEnd());
}

function failFrom(verb, ep, err) {
  const status = err && (err.status ?? err.statusCode);
  const msg = (err && err.message) || String(err);
  const e = new Error(`quox llama ${verb}: ${ep.method} ${ep.path} failed${status ? ` with HTTP ${status}` : ''}: ${msg}`);
  if (status) e.status = status;
  return e;
}

/** One host's state word, from the status lib's error codes. */
function hostState(h) {
  const code = h.error && h.error.code;
  if (code === 'blocked_egress') return 'BLOCKED';
  if (code === 'engine_not_probed') return 'not probed';
  if (code === 'host_unresolved') return 'UNRESOLVED';
  if (!h.reachable) return 'UNREACHABLE';
  return code === 'partial' ? 'up (partial)' : 'up';
}

function summaryResult(s) {
  const parts = [`${s.reachable || 0} up`];
  if (s.unreachable) parts.push(`${s.unreachable} down`);
  if (s.blocked) parts.push(`${s.blocked} blocked`);
  if (s.not_probed) parts.push(`${s.not_probed} not probed`);
  return parts.join(' · ');
}

function summaryStatus(s) {
  if (!s.hosts) return 'warn';
  return (s.unreachable || s.blocked || s.not_probed) ? 'warn' : 'ok';
}

function problemLine(h) {
  return `    ${h.error && h.error.message ? h.error.message : 'no answer'}`;
}

function loadedRow(m) {
  return [m.name, m.params || '-', m.quant || '-', m.ctx ? `ctx ${m.ctx}` : 'ctx -', `${bytes(m.size_vram)} VRAM`, left(m.keep_alive_left_s)];
}

function printStatus(d) {
  const s = d.summary || {};
  console.log(glyphLine('qllama', `status ${plural(s.hosts || 0, 'host')}`, { result: summaryResult(s), status: summaryStatus(s), max: 60 }));
  for (const h of d.hosts || []) {
    const state = hostState(h);
    const ver = h.ollama_version ? `  ollama ${h.ollama_version}` : '';
    console.log(`${h.name || '(unnamed)'} (${h.id})  ${h.engine}  ${h.origin || '-'}  ${state}${ver}`);
    if (state !== 'up') console.log(problemLine(h));
    if (Array.isArray(h.loaded)) {
      if (h.loaded.length) for (const r of pad(h.loaded.map(loadedRow))) console.log(`    loaded  ${r}`);
      else console.log('    nothing loaded');
    }
    if (Array.isArray(h.installed)) console.log(`    ${h.installed.length} installed`);
  }
  if (d.measured_at) console.log(`measured ${d.measured_at}`);
}

function printModels(d) {
  const s = d.summary || {};
  console.log(glyphLine('qllama', 'list models', { result: `${s.installed_models || 0} installed`, status: summaryStatus(s), max: 60 }));
  const rows = [];
  for (const h of d.hosts || []) {
    if (!Array.isArray(h.installed)) { rows.push([h.name || h.id, hostState(h), '', '', '', '']); continue; }
    if (!h.installed.length) rows.push([h.name || h.id, '(no models installed)', '', '', '', '']);
    for (const m of h.installed) rows.push([h.name || h.id, m.name, bytes(m.size), m.params || '-', m.quant || '-', m.modified ? String(m.modified).slice(0, 10) : '-']);
  }
  for (const r of pad(rows)) console.log(r);
  for (const h of (d.hosts || []).filter((x) => !Array.isArray(x.installed))) console.log(`${h.name || h.id}: ${h.error && h.error.message ? h.error.message : 'no answer'}`);
}

function printPs(d) {
  const s = d.summary || {};
  console.log(glyphLine('qllama', 'list loaded', { result: `${s.loaded_models || 0} loaded`, status: summaryStatus(s), max: 60 }));
  const rows = [];
  for (const h of d.hosts || []) {
    if (!Array.isArray(h.loaded)) { rows.push([h.name || h.id, hostState(h)]); continue; }
    if (!h.loaded.length) rows.push([h.name || h.id, '(nothing loaded)']);
    for (const m of h.loaded) rows.push([h.name || h.id, ...loadedRow(m)]);
  }
  for (const r of pad(rows)) console.log(r);
  for (const h of (d.hosts || []).filter((x) => !Array.isArray(x.loaded))) console.log(`${h.name || h.id}: ${h.error && h.error.message ? h.error.message : 'no answer'}`);
}

function watts(v) { return v === null || v === undefined ? '-' : `${Number(v).toFixed(1)} W`; }
function pct(v) { return v === null || v === undefined ? '-' : `${Math.round(Number(v))}%`; }

function printHw(d) {
  const hosts = (d && d.hosts) || [];
  const stale = hosts.filter((h) => !h.fresh).length;
  const result = hosts.length ? `${plural(hosts.length, 'host')}${stale ? ` · ${stale} stale` : ''}` : 'no pushes';
  console.log(glyphLine('qllama', 'read pushed hw', { result, status: hosts.length && !stale ? 'ok' : 'warn', max: 60 }));
  if (!hosts.length) {
    console.log('No pushed telemetry from any host in this org yet. Start one: quox llama token create <host-id>, then on that machine: qllama --push <collector-url>/api/v1/llama/telemetry --headless');
    return;
  }
  for (const h of hosts) {
    const s = h.summary || {};
    const det = h.details || {};
    const flags = [s.on_battery ? 'ON BATTERY' : '', s.throttled ? 'THROTTLED' : ''].filter(Boolean).join(' ');
    console.log(`${h.host_id}  ${det.chip || ''}${det.ollama_version ? `  ollama ${det.ollama_version}` : ''}  ${h.age_s}s ago${h.fresh ? '' : '  STALE'}${flags ? `  ${flags}` : ''}`);
    console.log(`    power ${watts(s.package_w)} (gpu ${watts(s.gpu_w)}, cpu ${watts(s.cpu_w)})  gpu busy ${s.gpu_active === null || s.gpu_active === undefined ? '-' : pct(s.gpu_active * 100)}  max temp ${s.max_temp_c ?? '-'} C  fans ${s.fans_rpm === null || s.fans_rpm === undefined ? '-' : `${s.fans_rpm} rpm`}`);
    console.log(`    memory pressure ${pct(s.mem_pressure_pct)}  swap ${bytes(s.swap_used)}  decode ${s.decode_tps === null || s.decode_tps === undefined ? '-' : `${s.decode_tps} tok/s`}  busy slots ${s.busy_slots ?? '-'}  loaded models ${s.loaded_models ?? '-'}`);
    if (Array.isArray(h.history)) console.log(`    history ${plural(h.history.length, 'minute point')} (24 h kept; --json for the series)`);
  }
}

// QLLAMA P4b: the watch table rows, in order: [metric key, label, formatter]. decode_tps only when reported.
function tempC(v) { return v === null || v === undefined ? '-' : `${Math.round(Number(v) * 10) / 10} C`; }
function tps(v) { return v === null || v === undefined ? '-' : `${v} tok/s`; }
function plainNum(v) { return v === null || v === undefined ? '-' : String(v); }

const WATCH_ROWS = [
  ['package_w', 'package power', watts], ['gpu_w', 'gpu power', watts], ['cpu_w', 'cpu power', watts],
  ['max_temp_c', 'max temp', tempC], ['mem_pressure_pct', 'memory pressure', pct], ['swap_used', 'swap used', bytes],
  ['gpu_busy_pct', 'gpu busy', pct], ['decode_tps', 'decode', tps],
];

function printWatch(d) {
  const hosts = (d && d.hosts) || [];
  const minutes = (d && d.minutes) || 60;
  const result = hosts.length ? `${plural(hosts.length, 'host')} · last ${minutes} min` : `no pushes in ${minutes} min`;
  console.log(glyphLine('qllama', 'watch pushed hw', { result, status: hosts.length ? 'ok' : 'warn', max: 60 }));
  if (!hosts.length) {
    console.log((d && d.message) || `No host in this org has pushed hardware telemetry in the last ${minutes} minutes.`);
    return;
  }
  for (const h of hosts) {
    console.log(`${h.host_id}  ${plural(h.points, 'minute point')} from ${h.first_minute} to ${h.last_minute}${h.on_battery_minutes ? `  ${h.on_battery_minutes} min on battery` : ''}`);
    const rows = [['metric', 'min', 'avg', 'max', 'last', 'trend']];
    for (const [key, label, fmt] of WATCH_ROWS) {
      const m = h.metrics && h.metrics[key];
      if (!m) continue;
      rows.push([label, fmt(m.min), fmt(m.avg), fmt(m.max), fmt(m.last), m.trend || 'unknown']);
    }
    for (const r of pad(rows)) console.log(`    ${r}`);
  }
}

const TOKEN_ID_RE = /^lpt_[0-9a-f]{16}$/;

function fitLines(fit) {
  if (!fit) return ['fit: not checked'];
  // quox#2161: a model that is not installed is sized from the Ollama registry manifest.
  const fromRegistry = fit.source === 'registry_manifest';
  if (fromRegistry && fit.checked === false) return [`fit: not checked, ${fit.reason || 'registry size unavailable'}`];
  const head = fit.fits === true ? (fit.needed_bytes === 0 ? 'fits (already loaded)' : 'fits') : (fit.fits === false ? 'does NOT fit' : 'fit unknown');
  const lines = [`${head}${fromRegistry ? ' (size from registry)' : ''}: needs ${bytes(fit.needed_bytes)}, ${bytes(fit.free_bytes)} free of ${bytes(fit.total_bytes)} (telemetry ${fit.telemetry || 'none'})`];
  if (Array.isArray(fit.would_evict) && fit.would_evict.length) lines.push(`Ollama would unload: ${fit.would_evict.join(', ')}`);
  if (fit.fits_with_swap === true) lines.push(`fits only with swap: about ${bytes(fit.swap_bytes)} of other apps' memory would go to swap`);
  if (fit.reason) lines.push(fit.reason);
  return lines;
}

function printFit(d) {
  const label = (d.host && (d.host.name || d.host.id)) || '?';
  const fit = d.fit || null;
  const status = d.allowed === false || (fit && fit.fits === false) ? 'fail' : (fit && fit.fits === true ? 'ok' : 'warn');
  const result = d.allowed === false ? 'NOT ALLOWED' : (fit && fit.fits === true ? 'fits' : (fit && fit.fits === false ? 'does not fit' : 'unknown'));
  console.log(glyphLine('qllama', `fit ${d.model || ''} on ${label}`, { result, status, max: 60 }));
  if (d.allowed === false && d.refused) console.log(`NOT ALLOWED (${d.refused.error}): ${d.refused.message}`);
  for (const l of fitLines(fit)) console.log(l);
  if (d.digest) console.log(`digest ${d.digest}`);
}

// QLLAMA P5: severity -> glyph for `quox llama why` (the QuoxGlyph status set: fail, warn, busy).
const SEVERITY_GLYPH = { bad: '✖', warn: '⚠', info: '◐' };
const VERDICT_STATUS = { degraded: 'fail', constrained: 'warn', healthy: 'ok', unknown: 'warn' };

function evidenceLine(ev) {
  if (!ev || typeof ev !== 'object') return '';
  return Object.entries(ev).map(([k, v]) => `${k} ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ');
}

function printWhy(d) {
  const h = d.host || {};
  const label = h.label || h.name || h.id || '?';
  const verdict = d.verdict || 'unknown';
  console.log(glyphLine('qllama', `why ${label}`, { result: verdict, status: VERDICT_STATUS[verdict] || 'warn', max: 60 }));
  const findings = Array.isArray(d.findings) ? d.findings : [];
  if (!findings.length) console.log('No findings from the numbers that were available.');
  for (const f of findings) {
    console.log(`${SEVERITY_GLYPH[f.severity] || '◐'} ${f.title}`);
    const ev = evidenceLine(f.evidence);
    if (ev) console.log(`    ${ev}${f.confidence ? ` (${f.confidence})` : ''}`);
    if (f.advice) console.log(`    ${f.advice}`);
  }
  const unknowns = Array.isArray(d.unknowns) ? d.unknowns : [];
  if (unknowns.length) {
    console.log('Not checked:');
    for (const u of unknowns) console.log(`  - ${u}`);
  }
}

// QLLAMA P9: the status row. Memory pressure at or over this is shown amber (the why explainer's PRESSURE_HIGH_PCT).
const ROW_PRESSURE_WARN_PCT = 80;

function rowAge(s) {
  const n = Math.max(0, Math.round(Number(s) || 0));
  if (n < 120) return `${n}s`;
  if (n < 7200) return `${Math.round(n / 60)}m`;
  return `${Math.round(n / 3600)}h`;
}

function rowSlotTotal(hw) {
  const models = hw && hw.details && Array.isArray(hw.details.models) ? hw.details.models : [];
  const counts = models.map((m) => (Array.isArray(m && m.slots) ? m.slots.length : 0)).filter((n) => n > 0);
  return counts.length ? Math.max(...counts) : null;
}

/**
 * One status-row line for the org's local model hosts (pure, so the formats are pinned in tests).
 * statusData: GET /api/v1/llama/status body; hwData: GET /api/v1/llama/hw body (null when that read failed, hwError
 * says how). Returns { text, tone } on the status-row contract.
 */
export function llamaRowLine(statusData, hwData, hwError) {
  const hosts = statusData && Array.isArray(statusData.hosts) ? statusData.hosts : [];
  if (!hosts.length) return { text: '🦙 no local model hosts', tone: 'neutral' };
  const pushes = new Map(((hwData && Array.isArray(hwData.hosts)) ? hwData.hosts : []).map((x) => [x.host_id, x]));
  const busyOf = (h) => {
    const p = pushes.get(h.id);
    const b = p && p.fresh && p.summary ? Number(p.summary.busy_slots) : 0;
    return Number.isFinite(b) ? b : 0;
  };
  let pick = hosts[0];
  for (const h of hosts) if (busyOf(h) > busyOf(pick)) pick = h;
  const up = hosts.filter((h) => h.reachable).length;
  const more = hosts.length > 1 ? ` · ${up}/${hosts.length} up` : '';
  const name = pick.name || pick.id;
  const code = pick.error && pick.error.code;
  if (code === 'blocked_egress') return { text: `🦙 ${name} blocked by egress rules${more}`, tone: 'error' };
  if (code === 'engine_not_probed') return { text: `🦙 ${name} (${pick.engine}) not measured${more}`, tone: 'neutral' };
  if (!pick.reachable) return { text: `🦙 ${name} unreachable${more}`, tone: 'error' };

  const loaded = Array.isArray(pick.loaded) ? pick.loaded : [];
  const model = loaded.length ? loaded[0].name : 'nothing loaded';
  let tone = up < hosts.length ? 'warn' : 'ok';
  let tail;
  const p = pushes.get(pick.id);
  if (!hwData) {
    tail = ` · hw read failed${hwError ? ` (${hwError})` : ''}`;
    tone = 'warn';
  } else if (!p) {
    tail = ' · no hw push';
  } else if (!p.fresh) {
    tail = ` · hw ${rowAge(p.age_s)} old`;
    tone = 'warn';
  } else {
    const s = p.summary || {};
    const parts = [];
    const busy = Number.isFinite(Number(s.busy_slots)) && s.busy_slots !== null ? Number(s.busy_slots) : null;
    const total = rowSlotTotal(p);
    let slots = '';
    if (busy !== null) slots = total ? ` ${busy}/${total} slots` : ` ${busy} busy`;
    if (s.package_w !== null && s.package_w !== undefined) parts.push(`${Math.round(Number(s.package_w))}W`);
    if (s.mem_pressure_pct !== null && s.mem_pressure_pct !== undefined) {
      parts.push(`${Math.round(Number(s.mem_pressure_pct))}% mem`);
      if (Number(s.mem_pressure_pct) >= ROW_PRESSURE_WARN_PCT) tone = 'warn';
    }
    tail = `${slots}${parts.length ? ` · ${parts.join(' · ')}` : ''}`;
  }
  return { text: `🦙 ${name} ${model}${tail}${more}`, tone };
}

// DEVSUITE-TERMINAL-17: the `quox llama deck` screen lines (pure, so the formats are pinned in tests).
// A host is shown by its label, else its id; its address (origin / base_url) is NEVER on screen, and any URL inside an
// error message is replaced too, because the deck runs in shared browser terminals.
const DECK_HIDDEN = '<address hidden>';

/** Every spelling of a host's address to hide: the origin / base_url as stored, and its host:port and hostname. */
function deckAddresses(h) {
  const out = [];
  for (const a of [h && h.origin, h && h.base_url]) {
    if (!a) continue;
    out.push(String(a));
    try { const u = new URL(String(a)); out.push(u.host, u.hostname); } catch { /* not a URL: the raw string is enough */ }
  }
  return [...new Set(out.filter(Boolean))].sort((x, y) => y.length - x.length);
}

// Address shapes the deck never shows: URLs, IPv4, IPv6 (a hex letter, '::' or eight groups, so clock times survive),
// tailnet DNS names and host:port tokens (a 2 to 5 digit port, so model tags like llama3.1:8b or :latest survive).
const IPV6_RE = /\[?\b(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\b\]?(?::\d{1,5})?/gi;
function looksIpv6(m) {
  const core = m.replace(/^\[|\](?::\d+)?$/g, '');
  return core.includes('::') || /[a-f]/i.test(core) || core.split(':').length === 8;
}
export function deckScrub(text, h) {
  let t = String(text === null || text === undefined ? '' : text);
  for (const a of deckAddresses(h)) t = t.split(a).join(DECK_HIDDEN);
  return t.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s,;)]+/gi, DECK_HIDDEN)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, DECK_HIDDEN)
    .replace(IPV6_RE, (m) => (looksIpv6(m) ? DECK_HIDDEN : m))
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b(?::\d{1,5})?/gi, DECK_HIDDEN)
    .replace(/\b[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*:\d{2,5}\b/gi, DECK_HIDDEN);
}

/**
 * Error text only: deckScrub plus any dotted host name ending in a letters-only domain (gpu-mac.local, my-mac.lan,
 * box.example.org). Model names never pass through here, so tags like llama3.1:8b are untouched.
 */
export function deckErrScrub(text, h) {
  return deckScrub(text, h).replace(/\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z][a-z0-9-]*[a-z]\b/gi, DECK_HIDDEN);
}

/** A host's on-screen name: its label with any address taken out (plus the id, to tell hosts apart), else its id. */
function deckLabel(h) {
  const id = (h && h.id) || '(unnamed)';
  const raw = h && h.name ? String(h.name) : '';
  if (!raw) return id;
  const clean = deckScrub(raw, h);
  if (clean === raw) return raw;
  const left = clean.split(DECK_HIDDEN).join(' ').replace(/[\s·:|,()\-]+$/u, '').replace(/^[\s·:|,()\-]+/u, '').replace(/\s{2,}/g, ' ');
  return left ? `${left} (${id})` : id;
}

function deckErrStatus(e) {
  const s = e && (e.status ?? e.statusCode);
  return s ? `HTTP ${s}` : deckErrScrub((e && e.message) || 'no answer', null);
}

function deckHwLine(p) {
  if (!p) return { text: '  hw     no hw push', role: 'muted' };
  const s = p.summary || {};
  const parts = [watts(s.package_w), tempC(s.max_temp_c), `mem ${pct(s.mem_pressure_pct)}`, tps(s.decode_tps)];
  if (s.busy_slots !== null && s.busy_slots !== undefined) parts.push(`${s.busy_slots} busy`);
  const age = `${rowAge(p.age_s)} ago${p.fresh ? '' : ' STALE'}`;
  const flags = [s.on_battery ? 'ON BATTERY' : '', s.throttled ? 'THROTTLED' : ''].filter(Boolean).join(' ');
  return { text: `  hw     ${parts.join('  ')}  · ${age}${flags ? `  ${flags}` : ''}`, role: p.fresh && !flags ? 'value' : 'warn' };
}

function deckQueueLine(pools) {
  const parts = pools.map((q) => {
    const w = q.waiting && typeof q.waiting === 'object' ? Object.values(q.waiting).reduce((n, v) => n + (Number(v) || 0), 0) : 0;
    return `${q.pool || 'pool'} ${num(q.in_use)}/${num(q.slots)} busy, ${w} waiting`;
  });
  const hot = pools.some((q) => Number(q.slots) > 0 && Number(q.in_use) >= Number(q.slots));
  return { text: `  queue  ${parts.join(' · ')}`, role: hot ? 'warn' : 'value' };
}

/**
 * view: { status (GET /api/v1/llama/status body), hw (GET .../hw body or null), hwErr, queue (GET .../queue body or
 * null), queueErr }. Returns [{ text, role }] for the deck body; the caller handles the header, a failed status read
 * and truncation. Read-only: nothing here acts on a host.
 */
export function llamaDeckLines(view) {
  const v = view || {};
  const hosts = v.status && Array.isArray(v.status.hosts) ? v.status.hosts : [];
  const out = [];
  if (!hosts.length) {
    out.push({ text: 'No local model servers yet.', role: 'warn' });
    out.push({ text: 'Add one with: quox provider connect ollama http://<lan-ip>:11434', role: 'value' });
    out.push({ text: 'Then this deck shows it here within one refresh.', role: 'muted' });
    return out;
  }
  if (v.hwErr) out.push({ text: `hw read failed (${deckErrStatus(v.hwErr)})`, role: 'error' });
  if (v.queueErr) out.push({ text: `queue read failed (${deckErrStatus(v.queueErr)})`, role: 'error' });
  const pushes = new Map(((v.hw && Array.isArray(v.hw.hosts)) ? v.hw.hosts : []).map((x) => [x.host_id, x]));
  const pools = (v.queue && Array.isArray(v.queue.hosts)) ? v.queue.hosts : [];
  for (const h of hosts) {
    const state = hostState(h);
    const label = deckLabel(h);
    const engine = `${h.engine || '?'}${h.ollama_version ? ` ${h.ollama_version}` : ''}`;
    const installed = Array.isArray(h.installed) ? `  · ${h.installed.length} installed` : '';
    out.push({ text: `${label}  ${engine}  ${state}${installed}`, role: state === 'up' ? 'sky' : (state === 'not probed' ? 'warn' : 'error') });
    if (state !== 'up') out.push({ text: `  ${deckErrScrub(h.error && h.error.message ? h.error.message : 'no answer', h)}`, role: state === 'not probed' ? 'muted' : 'error' });
    if (Array.isArray(h.loaded)) {
      if (!h.loaded.length) out.push({ text: '  loaded nothing loaded', role: 'muted' });
      for (const m of h.loaded) {
        out.push({ text: `  loaded ${deckScrub(m.name, h)}  ${bytes(m.size_vram)} VRAM  ${m.ctx ? `ctx ${m.ctx}` : 'ctx -'}  ${left(m.keep_alive_left_s)}`, role: 'value' });
      }
    }
    if (v.hw) out.push(deckHwLine(pushes.get(h.id)));
    const mine = pools.filter((q) => q.host_id === h.id);
    if (mine.length) out.push(deckQueueLine(mine));
  }
  return out;
}

// QLLAMA P3: the flight recorder tables.
function when(v) {
  if (v === null || v === undefined || v === '') return null;
  const t = typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 19).replace('T', ' ') : String(v);
}

function sinceWord(v) {
  const w = when(v);
  return w ? w.slice(0, 16) : null;
}

function ms(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '-';
  const n = Number(v);
  return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`;
}

function num(v) { return v === null || v === undefined || !Number.isFinite(Number(v)) ? '-' : String(v); }

function noCalls(since) {
  const w = sinceWord(since);
  return w ? `No local inference calls recorded since ${w}.` : 'No local inference calls recorded yet.';
}

// QLLAMA P4: the collector's label for energy_j_est; printed once whenever an estimate is shown.
const ENERGY_NOTE_FALLBACK = 'energy_j_est is an estimate: host power at that minute x call time, shared between calls in that minute; not a meter reading';

function energyNote(d) {
  return typeof d.energy_note === 'string' && d.energy_note ? d.energy_note : ENERGY_NOTE_FALLBACK;
}

function printHistory(d) {
  const calls = Array.isArray(d.calls) ? d.calls : [];
  const w = sinceWord(d.since);
  console.log(glyphLine('qllama', w ? `history since ${w}` : 'history', { result: plural(calls.length, 'call'), status: 'ok', max: 60 }));
  if (!calls.length) { console.log(noCalls(d.since)); return; }
  const energy = calls.some((c) => c.energy_j_est !== null && c.energy_j_est !== undefined && Number.isFinite(Number(c.energy_j_est)));
  const rows = [['TIME', 'AGENT', 'MODEL', 'HOST', 'KIND', 'IN', 'OUT', 'LATENCY', 'TOK/S', 'OUTCOME', ...(energy ? ['J EST'] : [])]];
  for (const c of calls) {
    const outcome = c.outcome === 'ok' || !c.error_code ? (c.outcome || '-') : `${c.outcome} (${c.error_code})`;
    rows.push([when(c.ts) || '-', c.agent_id || '-', c.model || '-', c.host_id || c.host_origin || '-', c.kind || '-',
      num(c.prompt_tokens), num(c.output_tokens), ms(c.latency_ms), num(c.decode_tps), outcome, ...(energy ? [num(c.energy_j_est)] : [])]);
  }
  for (const r of pad(rows)) console.log(r);
  if (energy) console.log(energyNote(d));
}

function printTop(d) {
  const rows = Array.isArray(d.rows) ? d.rows : [];
  const by = d.by || 'model';
  const total = d.total && Number.isFinite(Number(d.total.calls)) ? Number(d.total.calls) : rows.reduce((a, r) => a + (Number(r.calls) || 0), 0);
  const w = sinceWord(d.since);
  console.log(glyphLine('qllama', `top by ${by}${w ? ` since ${w}` : ''}`, { result: plural(total, 'call'), status: 'ok', max: 60 }));
  if (!rows.length) { console.log(noCalls(d.since)); return; }
  const energy = rows.some((r) => Number(r.energy_calls) > 0);
  const table = [[by.toUpperCase(), 'CALLS', 'ERRORS', 'IN', 'OUT', 'P50', 'P95', 'TOK/S', ...(energy ? ['J EST'] : [])]];
  for (const r of rows) {
    const est = Number(r.energy_calls) > 0 ? `${num(r.energy_j_est)} (${plural(Number(r.energy_calls), 'call')})` : '-';
    table.push([r.key === null || r.key === undefined ? '(none)' : r.key, num(r.calls), num(r.errors), num(r.prompt_tokens), num(r.output_tokens),
      ms(r.p50_latency_ms), ms(r.p95_latency_ms), num(r.mean_decode_tps), ...(energy ? [est] : [])]);
  }
  for (const l of pad(table)) console.log(l);
  if (energy) console.log(energyNote(d));
}

// QLLAMA P7: the admission queues.
function laneWaits(w) {
  const x = w && typeof w === 'object' ? w : {};
  return ['interactive', 'agent', 'background'].map((l) => num(x[l])).join('/');
}

function printQueue(d) {
  const hosts = Array.isArray(d.hosts) ? d.hosts : [];
  const waiting = hosts.reduce((n, h) => n + ['interactive', 'agent', 'background'].reduce((m, l) => m + (Number(h.waiting && h.waiting[l]) || 0), 0), 0);
  const busy = hosts.some((h) => Number(h.in_use) >= Number(h.slots) && Number(h.slots) > 0);
  console.log(glyphLine('qllama', 'queue', { result: hosts.length ? `${plural(hosts.length, 'pool')}, ${waiting} waiting` : 'no queues yet', status: waiting > 0 || busy ? 'warn' : 'ok', max: 60 }));
  if (!hosts.length) {
    console.log('No local inference has been admitted on this collector since it started, so there are no queues to show.');
    return;
  }
  const rows = [['HOST', 'POOL', 'IN USE', 'SLOTS FROM', 'WAITING I/A/B', 'OLDEST WAIT', 'TIMEOUTS', 'REJECTED']];
  for (const h of hosts) {
    rows.push([h.host_id || '-', h.pool || '-', `${num(h.in_use)}/${num(h.slots)}`, h.slots_source || '-', laneWaits(h.waiting),
      ms(h.oldest_wait_ms), num(h.timeouts), num(h.rejections)]);
  }
  for (const r of pad(rows)) console.log(r);
  console.log('Lanes: I interactive (a person), A agent or workflow, B background (bulk embeds). Counts are since the collector started.');
}

// QLLAMA P8: the bench lab renderers.
function rate(v, unit) { return v === null || v === undefined || !Number.isFinite(Number(v)) ? '-' : `${Number(v)}${unit ? ` ${unit}` : ''}`; }

function benchWatts(b) {
  const end = b && b.telemetry_end ? b.telemetry_end.package_w : null;
  const start = b && b.telemetry_start ? b.telemetry_start.package_w : null;
  const w = end !== null && end !== undefined ? end : start;
  return w === null || w === undefined ? '-' : watts(w);
}

function benchHeadline(s) {
  if (!s) return 'no result';
  if (s.workload === 'embed') return `${rate(s.texts_per_s, 'texts/s')} (${s.reps_ok ?? '?'} of ${s.reps_total ?? '?'} runs)`;
  return `${rate(s.decode_tps, 'tok/s')} decode (${s.reps_ok ?? '?'} of ${s.reps_total ?? '?'} runs)`;
}

function printBenches(d) {
  const list = Array.isArray(d.benches) ? d.benches : [];
  console.log(glyphLine('qllama', 'benches', { result: plural(list.length, 'bench', 'benches'), status: 'ok', max: 60 }));
  if (!list.length) { console.log('No benches yet. Run one with: quox llama bench <model> --host <id> (it files an approval card).'); return; }
  const rows = [['WHEN', 'HOST', 'MODEL', 'WORKLOAD', 'DECODE TOK/S', 'PREFILL TOK/S', 'LOAD', 'WATTS']];
  for (const b of list) {
    const s = b.summary || {};
    const embed = b.workload === 'embed';
    rows.push([sinceWord(b.started_at) || '-', b.host_label || b.host_id || '-', b.model || '-', b.workload || '-',
      embed ? rate(s.texts_per_s, 'texts/s') : rate(s.decode_tps), embed ? '-' : rate(s.prefill_tps), ms(s.load_ms), benchWatts(b)]);
  }
  for (const r of pad(rows)) console.log(r);
}

function teleLine(t) {
  if (!t) return 'not pushed';
  return [t.package_w !== null && t.package_w !== undefined ? watts(t.package_w) : null,
    t.max_temp_c !== null && t.max_temp_c !== undefined ? `${Math.round(Number(t.max_temp_c))}°C` : null,
    t.mem_pressure_pct !== null && t.mem_pressure_pct !== undefined ? `${pct(t.mem_pressure_pct)} memory pressure` : null].filter(Boolean).join(', ') || 'pushed, no numbers';
}

function printBench(b) {
  const s = b.summary || {};
  const label = b.host_label || b.host_id || '?';
  console.log(glyphLine('qllama', `bench ${b.model || ''} on ${label}`, { result: benchHeadline(s), status: s.reps_ok ? 'ok' : 'fail', max: 60 }));
  console.log(`id ${b.id}  workload ${b.workload}${s.workload_version ? ` v${s.workload_version}` : ''}  ${s.reps_ok ?? '?'} of ${s.reps_total ?? '?'} runs worked`);
  console.log(`started ${when(b.started_at) || '-'}  finished ${when(b.finished_at) || '-'}${b.model_digest ? `  digest ${String(b.model_digest).slice(0, 12)}` : ''}`);
  if (b.workload === 'embed') {
    console.log(`median: ${rate(s.texts_per_s, 'texts/s')} over ${s.texts ?? 32} texts, wall ${ms(s.wall_ms)}, load ${ms(s.load_ms)}`);
  } else {
    console.log(`median: decode ${rate(s.decode_tps, 'tok/s')}, prefill ${rate(s.prefill_tps, 'tok/s')}, first token ${ms(s.ttft_ms)}, load ${ms(s.load_ms)}, wall ${ms(s.wall_ms)}`);
  }
  for (const r of (Array.isArray(b.reps) ? b.reps : [])) {
    if (!r.ok) { console.log(`  run ${r.rep}  failed: ${r.error || 'no answer'}`); continue; }
    if (b.workload === 'embed') console.log(`  run ${r.rep}  ok  ${rate(r.texts_per_s, 'texts/s')}  wall ${ms(r.wall_ms)}  load ${ms(r.load_ms)}`);
    else console.log(`  run ${r.rep}  ok  ${rate(r.decode_tps, 'tok/s')} decode  ${rate(r.prefill_tps, 'tok/s')} prefill  first token ${ms(r.ttft_ms)}  load ${ms(r.load_ms)}  ${num(r.output_tokens)} tokens`);
  }
  console.log(`telemetry at start: ${teleLine(b.telemetry_start)}`);
  console.log(`telemetry at end:   ${teleLine(b.telemetry_end)}`);
  if (b.approval_id || b.approved_by) console.log(`approved by ${b.approved_by || '?'} (approval ${b.approval_id || '?'})`);
}

const LIFECYCLE_WORD = { warm: 'loaded', unload: 'unloaded', pin: 'pinned', unpin: 'unpinned', pull: 'pulled', rm: 'deleted' };

export function registerLlamaCommands(program, ctx) {
  const { client, auth } = ctx;

  async function read(verb, name, query) {
    auth.requireAuth();
    const ep = resolveEndpoint(name);
    try {
      return await client.get(ep.path, { service: ep.service, ...(query ? { query } : {}) });
    } catch (err) {
      throw failFrom(verb, ep, err);
    }
  }

  /** A gated write through the governed tool route, as agent qllama (cli/lib/commands/vm.js makeExec pattern). */
  async function gatedTool(verb, tool, input) {
    auth.requireAuth();
    const ep = resolveEndpoint('v1.tools.execute');
    let data;
    try {
      data = await client.post(ep.path, { service: ep.service, body: { tool_name: tool, input, agent_id: 'qllama' } });
    } catch (err) {
      throw failFrom(verb, ep, err);
    }
    if (data && data.pending) {
      return { pending: true, approval_id: data.approvalId || data.approval_id || (data._approval && data._approval.id) || null, inbox_item_id: data.inbox_item_id || null };
    }
    if (!data || data.success === false) {
      throw new Error(`quox llama ${verb}: ${tool} via POST ${ep.path} returned success:false: ${(data && (data.error || data.message)) || 'no answer'}`);
    }
    return data;
  }

  /** A P6 lifecycle write through the governed tool route; a refusal names the reason AND its message (the numbers). */
  async function lifecycleTool(verb, tool, input) {
    auth.requireAuth();
    const ep = resolveEndpoint('v1.tools.execute');
    let data;
    try {
      data = await client.post(ep.path, { service: ep.service, body: { tool_name: tool, input, agent_id: 'qllama' } });
    } catch (err) {
      throw failFrom(verb, ep, err);
    }
    if (data && data.pending) {
      return { pending: true, approval_id: data.approvalId || data.approval_id || (data._approval && data._approval.id) || null, inbox_item_id: data.inbox_item_id || null };
    }
    if (!data || data.success === false) {
      const why = [data && data.error, data && data.message].filter(Boolean).join(': ') || 'no answer';
      throw new Error(`quox llama ${verb}: ${tool} via POST ${ep.path} returned success:false: ${why}`);
    }
    return data;
  }

  function lifecycleVerb(verb, tool, extra) {
    return async (model, opts) => {
      const input = { host_id: String(opts.host), model: String(model), ...(extra ? extra(opts) : {}) };
      const r = await lifecycleTool(verb, tool, input);
      if (isJson(program)) { console.log(JSON.stringify(r, null, 2)); return; }
      if (r.pending) {
        console.log(glyphLine('qllama', `${verb} ${model} on ${opts.host}`, { result: 'awaiting approval', status: 'warn', max: 60 }));
        console.log(`Approval id ${r.approval_id || '(none returned; check quox approvals)'}. Nothing is sent to the host until a person approves the card.`);
        return;
      }
      const label = (r.host && (r.host.name || r.host.id)) || opts.host;
      console.log(glyphLine('qllama', `${verb} ${model} on ${label}`, { result: LIFECYCLE_WORD[r.action] || 'done', status: 'ok', max: 60 }));
      if (r.action === 'pull') console.log(`added ${bytes(r.bytes_added)} (now ${bytes(r.bytes_after)} on disk)`);
      if (r.action === 'rm' && r.bytes_freed !== undefined) console.log(`freed ${bytes(r.bytes_freed)} on disk`);
      if (r.fit && r.fit.would_evict && r.fit.would_evict.length) console.log(`Ollama unloads ${r.fit.would_evict.join(', ')} to make room`);
    };
  }

  function hostQuery(opts) {
    return opts && opts.host ? { host: String(opts.host) } : undefined;
  }

  const llama = program
    .command('llama')
    .description('QLLAMA: your local model servers (Ollama, LM Studio, vLLM): hosts, status, installed and loaded models, fit check; loading, pinning, pulling and deleting models need an approval');

  llama
    .command('hosts')
    .description('List this org\'s local inference hosts: id, name, engine and address (no probe)')
    .action(async () => {
      const data = await read('hosts', 'llama.hosts');
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      const hosts = (data && data.hosts) || [];
      console.log(glyphLine('qllama', 'list hosts', { result: plural(hosts.length, 'host'), status: hosts.length ? 'ok' : 'warn' }));
      if (!hosts.length) { console.log('No local model servers yet. Add one with: quox provider connect ollama http://<lan-ip>:11434'); return; }
      for (const r of pad(hosts.map((h) => [h.id, h.name || '(unnamed)', h.engine, h.origin || '-', h.default_model ? `default ${h.default_model}` : '']))) console.log(r);
    });

  llama
    .command('status')
    .description('Measure each host now: reachable, Ollama version, loaded models (VRAM, context, keep-alive) and installed count')
    .option('--host <id>', 'only this host (an id from quox llama hosts)')
    .option('--row', 'print ONE status-row line (the busiest host: model, slots, watts, memory); with --json the status-row contract {text, tone}')
    .action(async (opts) => {
      if (opts.row) {
        // QLLAMA P9: a row source. Never throws: a failed read is the row's own honest line (tone error), so a
        // command row shows what went wrong instead of a stale value.
        const q = hostQuery(opts);
        const [st, hw] = await Promise.all([
          read('status', 'llama.status', q).then((d) => ({ d }), (e) => ({ e })),
          read('hw', 'llama.hw', q).then((d) => ({ d }), (e) => ({ e })),
        ]);
        const why = (e) => (e && e.status ? `HTTP ${e.status}` : ((e && e.message) || 'no answer'));
        let row;
        if (st.e && st.e.status === 404 && opts.host) row = { text: `🦙 ${opts.host} not found`, tone: 'error' };
        else if (st.e) row = { text: `🦙 llama status failed (${why(st.e)})`, tone: 'error' };
        else if (hw.e && hw.e.status === 404) row = llamaRowLine(st.d, { hosts: [] });
        else row = llamaRowLine(st.d, hw.e ? null : hw.d, hw.e ? why(hw.e) : null);
        console.log(isJson(program) ? JSON.stringify(row) : row.text);
        return;
      }
      const data = await read('status', 'llama.status', hostQuery(opts));
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printStatus(data || {});
    });

  llama
    .command('models')
    .description('Installed models on each host: size, parameters, quantization and when it changed')
    .option('--host <id>', 'only this host (an id from quox llama hosts)')
    .action(async (opts) => {
      const data = await read('models', 'llama.models', hostQuery(opts));
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printModels(data || {});
    });

  llama
    .command('ps')
    .description('Models loaded in memory right now on each host: VRAM, context and keep-alive left')
    .option('--host <id>', 'only this host (an id from quox llama hosts)')
    .action(async (opts) => {
      const data = await read('ps', 'llama.ps', hostQuery(opts));
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printPs(data || {});
    });

  llama
    .command('hw')
    .description('Hardware telemetry pushed by qllama from each host: age, watts, temperature, fans, memory pressure, decode tok/s, busy slots (24 h history with --json)')
    .option('--host <id>', 'only this host (an id from quox llama hosts)')
    .action(async (opts) => {
      const data = await read('hw', 'llama.hw', hostQuery(opts));
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printHw(data || {});
    });

  llama
    .command('watch')
    .description('A host\'s pushed hardware readings over the last N minutes (default 60, at most 1440): min, avg, max, last and trend (rising, falling, steady) for power, temperature, memory pressure, swap, GPU busy and decode tok/s')
    .option('--host <id>', 'only this host (an id from quox llama hosts)')
    .option('--minutes <n>', 'how far back to look (default 60, at most 1440)')
    .action(async (opts) => {
      const q = {};
      if (opts.host) q.host = String(opts.host);
      if (opts.minutes !== undefined) q.minutes = String(opts.minutes);
      const data = await read('watch', 'llama.watch', Object.keys(q).length ? q : undefined);
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printWatch(data || {});
    });

  llama
    .command('why')
    .description('Why is this local model server slow? A verdict and findings from measured numbers only (memory, battery, heat, slots, reloads, model size), each with its numbers and advice, and what could not be checked')
    .option('--host <id>', 'the host (an id from quox llama hosts; default: the first host)')
    .action(async (opts) => {
      const data = await read('why', 'llama.why', hostQuery(opts));
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printWhy(data || {});
    });

  llama
    .command('history')
    .description('Recorded local inference calls, newest first: time, agent, model, host, tokens, latency, decode tok/s and outcome (read-only)')
    .option('--agent <id>', 'only calls made by this agent')
    .option('--model <name>', 'only calls to this model')
    .option('--host <id>', 'only calls to this host (an id from quox llama hosts)')
    .option('--kind <kind>', 'only chat or only embed calls')
    .option('--since <when>', 'only calls since: 30m, 1h, 24h, 7d or an ISO time')
    .option('--limit <n>', 'how many calls (default 50, at most 500)')
    .action(async (opts) => {
      const q = {};
      for (const k of ['agent', 'model', 'host', 'kind', 'since', 'limit']) if (opts[k] !== undefined) q[k] = String(opts[k]);
      const data = await read('history', 'llama.history', Object.keys(q).length ? q : undefined);
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printHistory(data || {});
    });

  llama
    .command('top')
    .description('Local inference calls summed per model, agent or host since a time: calls, errors, tokens, p50/p95 latency, decode tok/s (read-only)')
    .option('--since <when>', 'window start: 1h, 24h, 7d or an ISO time (default 24h)')
    .option('--by <group>', 'model, agent or host (default model)')
    .action(async (opts) => {
      const q = {};
      for (const k of ['since', 'by']) if (opts[k] !== undefined) q[k] = String(opts[k]);
      const data = await read('top', 'llama.top', Object.keys(q).length ? q : undefined);
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printTop(data || {});
    });

  llama
    .command('queue')
    .description('Admission queues of your local Ollama hosts: slots in use of total, waiting per lane (interactive, agent, background), oldest wait, timeouts and rejections (read-only)')
    .option('--host <id>', 'only this host (an id from quox llama hosts)')
    .action(async (opts) => {
      const data = await read('queue', 'llama.queue', hostQuery(opts));
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printQueue(data || {});
    });

  llama
    .command('fit <model>')
    .description('Would this model fit on the host and is it allowed? Bytes needed and free, what Ollama would unload, and the org model policy (read-only)')
    .requiredOption('--host <id>', 'the host (an id from quox llama hosts)')
    .action(async (model, opts) => {
      const data = await read('fit', 'llama.fit', { host: String(opts.host), model: String(model) });
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printFit(data || {});
    });

  llama
    .command('warm <model>')
    .description('Load an installed model into memory on a host (approval-gated, after a fit and policy check)')
    .requiredOption('--host <id>', 'the host (an id from quox llama hosts)')
    .option('--keep-alive <duration>', 'how long it stays loaded after its last use, e.g. 30m or 2h (default: the host default)')
    .action(lifecycleVerb('warm', 'llama_warm', (o) => (o.keepAlive ? { keep_alive: String(o.keepAlive) } : {})));

  llama
    .command('unload <model>')
    .description('Unload a model from memory on a host now; it stays installed (approval-gated)')
    .requiredOption('--host <id>', 'the host (an id from quox llama hosts)')
    .action(lifecycleVerb('unload', 'llama_unload'));

  llama
    .command('pin <model>')
    .description('Keep a model loaded on a host until unpinned (keep_alive -1; approval-gated, after a fit and policy check)')
    .requiredOption('--host <id>', 'the host (an id from quox llama hosts)')
    .action(lifecycleVerb('pin', 'llama_pin'));

  llama
    .command('unpin <model>')
    .description('Put a pinned model back on the host default keep-alive (approval-gated)')
    .requiredOption('--host <id>', 'the host (an id from quox llama hosts)')
    .action(lifecycleVerb('unpin', 'llama_pin', () => ({ unpin: true })));

  llama
    .command('pull <model>')
    .description('Download a model onto a host from the Ollama registry (approval-gated; checked against the org allowlist and cloud-model setting)')
    .requiredOption('--host <id>', 'the host (an id from quox llama hosts)')
    .action(lifecycleVerb('pull', 'llama_pull'));

  llama
    .command('rm <model>')
    .description('Delete a model from a host disk (approval-gated; cannot be undone)')
    .requiredOption('--host <id>', 'the host (an id from quox llama hosts)')
    .action(lifecycleVerb('rm', 'llama_rm'));

  llama
    .command('bench <model>')
    .description('Benchmark a model on a host with a fixed workload and keep the result as evidence (approval-gated, after the same fit and allowed-model check as warm; one bench per host at a time)')
    .requiredOption('--host <id>', 'the host (an id from quox llama hosts)')
    .option('--workload <name>', 'generate (default: 3 runs of one code-writing prompt, decode and prefill tok/s) or embed (3 runs of 32 sentences, texts/s)')
    .action(async (model, opts) => {
      const input = { host_id: String(opts.host), model: String(model), ...(opts.workload ? { workload: String(opts.workload) } : {}) };
      const r = await lifecycleTool('bench', 'llama_bench', input);
      if (isJson(program)) { console.log(JSON.stringify(r, null, 2)); return; }
      if (r.pending) {
        console.log(glyphLine('qllama', `bench ${model} on ${opts.host}`, { result: 'awaiting approval', status: 'warn', max: 60 }));
        console.log(`Approval id ${r.approval_id || '(none returned; check quox approvals)'}. Nothing is sent to the host until a person approves the card.`);
        console.log('After it runs, the result is kept: quox llama benches');
        return;
      }
      const label = (r.host && (r.host.name || r.host.id)) || opts.host;
      console.log(glyphLine('qllama', `bench ${model} on ${label}`, { result: benchHeadline(r.summary), status: 'ok', max: 60 }));
      if (r.bench_id) console.log(`Kept as ${r.bench_id}: quox llama benches show ${r.bench_id}`);
    });

  const benches = llama
    .command('benches')
    .description('Kept bench results, newest first: when, host, model, workload, decode and prefill tok/s (texts/s for embed), load time and watts when the host pushes telemetry (read-only)')
    .option('--host <id>', 'only benches on this host (an id from quox llama hosts)')
    .option('--model <name>', 'only benches of this model')
    .option('--limit <n>', 'how many benches (default 20, at most 200)')
    .action(async (opts) => {
      const q = {};
      for (const k of ['host', 'model', 'limit']) if (opts[k] !== undefined) q[k] = String(opts[k]);
      const data = await read('benches', 'llama.benches', Object.keys(q).length ? q : undefined);
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printBenches(data || {});
    });

  benches
    .command('show <id>')
    .description('One kept bench: each run, the medians, the host telemetry at start and end, and who approved it (read-only)')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('llama.benches.show', { id: String(id) });
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service });
      } catch (err) {
        throw failFrom('benches show', ep, err);
      }
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printBench(data || {});
    });

  const token = llama
    .command('token')
    .description('Push tokens that let qllama on a host send telemetry (create and revoke need an approval)');

  token
    .command('create <host-id>')
    .description('Ask for a push token for one host (approval-gated); after approval collect it once with quox llama token claim <approval-id>')
    .option('--label <text>', 'a short name for this token')
    .action(async (hostId, opts) => {
      const input = { host_id: String(hostId) };
      if (opts && typeof opts.label === 'string' && opts.label.trim()) input.label = opts.label.trim();
      const r = await gatedTool('token create', 'llama_token_create', input);
      if (r.pending) {
        const claim = r.approval_id ? `quox llama token claim ${r.approval_id}` : null;
        if (isJson(program)) { console.log(JSON.stringify({ ...r, claim })); return; }
        console.log(glyphLine('qllama', `token create ${hostId}`, { result: 'awaiting approval', status: 'warn', max: 60 }));
        console.log(`Approval id ${r.approval_id || '(none returned; check quox approvals)'}. Nothing is created until a person approves it.`);
        if (claim) console.log(`After approval, collect the token (shown once, within an hour): ${claim}`);
        return;
      }
      if (isJson(program)) { console.log(JSON.stringify(r, null, 2)); return; }
      console.log(glyphLine('qllama', `token create ${hostId}`, { result: r.state || 'authorized', status: 'ok', max: 60 }));
      if (r.next) console.log(r.next);
    });

  token
    .command('claim <approval-id>')
    .description('Collect an approved push token ONCE (only the person who asked, within an hour of approval)')
    .action(async (approvalId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('llama.tokens.claim');
      let data;
      try {
        data = await client.post(ep.path, { service: ep.service, body: { approval_id: String(approvalId) } });
      } catch (err) {
        throw failFrom('token claim', ep, err);
      }
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(glyphLine('qllama', `token claim ${approvalId}`, { result: `${data.token_id} for ${data.host_id}`, status: 'ok', max: 60 }));
      console.log(`Token (it will not be shown again; only its hash is kept): ${data.token}`);
      console.log(`On the host: qllama --push <collector-url>${data.push_path || '/api/v1/llama/telemetry'} --headless, sending the header Authorization: Bearer <token>`);
    });

  token
    .command('list')
    .description('This org\'s push tokens: id, host, state and last use (no secret)')
    .option('--host <id>', 'only tokens for this host')
    .action(async (opts) => {
      const data = await read('token list', 'llama.tokens', hostQuery(opts));
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      const rows = (data && data.tokens) || [];
      console.log(glyphLine('qllama', 'list tokens', { result: plural(rows.length, 'token'), status: 'ok', max: 60 }));
      if (!rows.length) { console.log('No push tokens yet. Create one: quox llama token create <host-id>'); return; }
      const when = (t) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : 'never');
      for (const r of pad(rows.map((t) => [t.id, t.host_id, t.state, t.label || '', `last used ${when(t.last_used_at)}`]))) console.log(r);
    });

  token
    .command('revoke <token-id>')
    .description('Revoke a push token (approval-gated); its host can no longer push with it')
    .action(async (tokenId) => {
      if (!TOKEN_ID_RE.test(String(tokenId))) throw new Error('quox llama token revoke: the token id is lpt_ followed by 16 hex characters (see quox llama token list)');
      const r = await gatedTool('token revoke', 'llama_token_revoke', { token_id: String(tokenId) });
      if (isJson(program)) { console.log(JSON.stringify(r, null, 2)); return; }
      if (r.pending) {
        console.log(glyphLine('qllama', `token revoke ${tokenId}`, { result: 'awaiting approval', status: 'warn', max: 60 }));
        console.log(`Approval id ${r.approval_id || '(none returned; check quox approvals)'}. The token keeps working until a person approves.`);
        return;
      }
      console.log(glyphLine('qllama', `token revoke ${tokenId}`, { result: 'revoked', status: 'ok', max: 60 }));
    });

  // DEVSUITE-TERMINAL-17: the live read-only deck (the /cli browser terminal runs it as an app). Only the status, hw
  // and queue reads; no key acts on a host.
  llama
    .command('deck')
    .description('Live full-screen read-only deck of your local model servers: per host state, loaded models (VRAM, context, keep-alive), installed count, latest pushed hardware readings and queue (refreshes every 5s; r refreshes, q quits)')
    .option('--host <id>', 'only this host (an id from quox llama hosts)')
    .option('--every <seconds>', 'refresh interval in seconds (default 5)', (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) throw new InvalidArgumentError('--every takes a positive number of seconds, e.g. --every 5');
      return n;
    })
    .option('--no-intro', 'skip any startup animation (the deck opens straight away; accepted so app launchers can pass it to every deck)')
    .action(async (opts) => {
      auth.requireAuth();
      const q = hostQuery(opts);
      const { launchLlamaDeck } = await import('../llama/deck.js');
      await launchLlamaDeck({
        status: () => read('status', 'llama.status', q),
        hw: () => read('hw', 'llama.hw', q),
        queue: () => read('queue', 'llama.queue', q),
      }, { intervalMs: Math.max(1000, Math.round((opts.every || 5) * 1000)) });
    });
}
