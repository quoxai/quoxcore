'use strict';
/**
 * fleetReadScript.cjs — QUOXON 2026-10-28 (HYPERION hyp-04 disk inspection was classed "NOT read-only").
 *
 * Classifies a read-only SCRIPT: `;` / `&&` sequences of read-only commands, each optionally wrapped in
 * `timeout <N>` and optionally piped into display-only filters. ALLOWLIST-SHAPED and default-deny:
 * a command is read-only only if it parses completely under the rules below.
 *
 * Deliberately separate from fleetReadAllowlist.cjs (the single-command classifier that doubles as the
 * auto-mint grant gate): that module keeps refusing chains, so its pins and the grant-minting surface
 * are unchanged. Each segment here is accepted if fleetReadAllowlist says so, or if it is one of the
 * exact forms below.
 */
let single = null;
try { single = require('./fleetReadAllowlist.cjs').isAllowlistedFleetRead; } catch (_) { /* fail closed */ }

const MAX_LEN = 1024;
const VMID = /^\d{1,10}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
// unquoted characters that give a shell power (`;` `&&` `|` and `$?` are handled explicitly before this applies)
const UNQUOTED_FORBIDDEN = /[`$()<>&\\{}\[\]*?!#\n\r]/;
const DQ_FORBIDDEN = /[$`\\!\n\r]/;

/** Split into segments on unquoted ; and &&, each segment into pipe stages on unquoted |. Null on anything unsafe. */
function parse(cmd) {
  const segments = [];
  let stages = [];
  let cur = '';
  let q = null;
  const pushStage = () => { stages.push(cur); cur = ''; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q === "'") { if (c === "'") q = null; else if (c === '\n' || c === '\r') return null; cur += c; continue; }
    if (q === '"') {
      if (c === '"') q = null; else if (DQ_FORBIDDEN.test(c)) return null;
      cur += c; continue;
    }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '$') { if (cmd[i + 1] === '?') { cur += '$?'; i += 1; continue; } return null; }
    if (c === '&') { if (cmd[i + 1] !== '&') return null; pushStage(); segments.push(stages); stages = []; i += 1; continue; }
    if (c === ';') { pushStage(); segments.push(stages); stages = []; continue; }
    if (c === '|') { if (cmd[i + 1] === '|') return null; pushStage(); continue; }
    if (UNQUOTED_FORBIDDEN.test(c)) return null;
    cur += c;
  }
  if (q) return null;
  pushStage(); segments.push(stages);
  return segments;
}

/** Whitespace tokenizer that honours quotes (quotes removed). Quoted `$?` cannot occur: parse refused `$` in quotes. */
function tokenize(s) {
  const out = [];
  let tok = ''; let has = false; let q = null;
  for (const c of s) {
    if (q) { if (c === q) q = null; else tok += c; continue; }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (/\s/.test(c)) { if (has || tok) out.push(tok); tok = ''; has = false; continue; }
    tok += c; has = true;
  }
  if (has || tok) out.push(tok);
  return out;
}

// ---- read forms -------------------------------------------------------------------------------------------
function isQm(a) {
  const sub = a[0];
  if (sub === 'list') return a.length === 1 || (a.length === 2 && a[1] === '--full');
  if (sub === 'config') {
    if (!VMID.test(a[1] || '')) return false;
    let i = 2;
    while (i < a.length) {
      if (a[i] === '--current') i += 1;
      else if (a[i] === '--snapshot' && NAME.test(a[i + 1] || '')) i += 2;
      else return false;
    }
    return true;
  }
  if (sub === 'status') return VMID.test(a[1] || '') && (a.length === 2 || (a.length === 3 && a[2] === '--verbose'));
  return false;
}
function isPct(a) {
  if (a[0] === 'list') return a.length === 1;
  if (a[0] === 'config') return a.length === 2 && VMID.test(a[1]);
  return false;
}
function isPvesm(a) {
  if (a[0] !== 'status') return false;
  if (a.length === 1) return true;
  return a.length === 3 && a[1] === '--storage' && NAME.test(a[2]);
}
const LVM_UNITS = /^[bBsSkKmMgGtTpPeEhH]$/;
const LVM_FIELDS = /^[A-Za-z0-9_,+-]+$/;
const LVM_SEP = /^[A-Za-z0-9,:=_ -]{1,3}$/;
function isLvm(a) {
  for (let i = 0; i < a.length; i++) {
    const f = a[i];
    if (f === '--nosuffix' || f === '--noheadings' || f === '-a' || f === '--all') continue;
    if (f === '--units') { if (!LVM_UNITS.test(a[i + 1] || '')) return false; i += 1; continue; }
    if (/^--units=./.test(f)) { if (!LVM_UNITS.test(f.slice(8))) return false; continue; }
    if (f === '-o' || f === '--options') { if (!LVM_FIELDS.test(a[i + 1] || '')) return false; i += 1; continue; }
    if (f === '--separator') { if (!LVM_SEP.test(a[i + 1] || '')) return false; i += 1; continue; }
    if (f === '--reportformat') { if (a[i + 1] !== 'json' && a[i + 1] !== 'basic') return false; i += 1; continue; }
    if (/^[A-Za-z0-9][A-Za-z0-9._+\/-]*$/.test(f)) continue;   // a VG / LV / PV name to display
    return false;
  }
  return true;
}
const ECHO_ARG = /^[A-Za-z0-9_.:+@%\/,= -]*(\$\?)?$/;
function isEcho(a) { return a.every((t) => ECHO_ARG.test(t)); }

function isReadTokens(t, depth = 0) {
  const bin = t[0];
  const a = t.slice(1);
  if (!bin || depth > 1) return false;
  if (bin === 'timeout') {
    if (!/^\d{1,3}$/.test(a[0] || '')) return false;
    return isReadTokens(a.slice(1), depth + 1);
  }
  if (bin === 'echo') return isEcho(a);
  if (t.some((x) => x.includes('$'))) return false;          // `$?` is only ever valid inside echo
  if (bin === 'qm') return isQm(a);
  if (bin === 'pct') return isPct(a);
  if (bin === 'pvesm') return isPvesm(a);
  if (bin === 'vgs' || bin === 'lvs' || bin === 'pvs') return isLvm(a);
  return false;
}

// ---- display-only pipe filters (no file args, so they only ever read the pipe) --------------------------------
const GREP_FLAGS = /^-[EFivcnwx]+$/;
function isFilter(t) {
  const bin = t[0];
  const a = t.slice(1);
  if (bin === 'grep') {
    let i = 0;
    while (i < a.length && a[i].startsWith('-')) { if (!GREP_FLAGS.test(a[i])) return false; i += 1; }
    return a.length - i === 1 && a[i].length > 0 && a[i].length <= 200 && !a[i].startsWith('-') ? true : false;
  }
  if (bin === 'head' || bin === 'tail') {
    if (a.length === 0) return true;
    if (a.length === 1) return /^-\d{1,4}$/.test(a[0]);
    return a.length === 2 && a[0] === '-n' && /^\d{1,4}$/.test(a[1]);
  }
  if (bin === 'wc') return a.every((x) => x === '-l' || x === '-w' || x === '-c');
  if (bin === 'sort') return a.every((x) => x === '-n' || x === '-r' || x === '-u' || x === '-nr' || x === '-rn');
  return false;
}

function segmentIsRead(stages) {
  if (!stages.length || stages.some((s) => !s.trim())) return false;
  const head = stages[0].trim();
  if (stages.length === 1 && typeof single === 'function' && single(head) === true) return true;
  if (!isReadTokens(tokenize(head))) return false;
  return stages.slice(1).every((s) => isFilter(tokenize(s.trim())));
}

/** True iff `command` is a read-only script under the strict allowlist above. */
function isReadOnlyFleetScript(command) {
  if (typeof command !== 'string') return false;
  const cmd = command.trim();
  if (!cmd || cmd.length > MAX_LEN) return false;
  const segs = parse(cmd);
  if (!segs || !segs.length) return false;
  return segs.every(segmentIsRead);
}

/** Single-command allowlist OR strict read-only script. */
function isReadOnlyFleetCommand(command) {
  if (typeof single === 'function' && single(command) === true) return true;
  return isReadOnlyFleetScript(command);
}

module.exports = { isReadOnlyFleetScript, isReadOnlyFleetCommand };
