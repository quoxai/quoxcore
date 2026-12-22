/**
 * `quox runbook`: RUNBOOK-RUNNER phase 1 (ARBITER, owner go via QUOXON 2026-12-13). The owner's own runner for a
 * written sequence of commands (a merge batch, a deploy checklist) instead of a pasted shell script:
 *   check <file> = validate the manifest and print its name, the step table and the sha256 of the file bytes (read only)
 *   run <file>   = Owner only: execute it HERE, in the owner's terminal. Agents never execute: stdin and stdout must be
 *                  a TTY and the caller must not be an agent (the same caller test the CLI already uses to keep an agent
 *                  from self-approving an install, quoxon/installCli.js isAgentCaller, plus quoxon/api.js
 *                  isInteractiveHuman). The file is pinned by its sha256 (--sha, or the first 12 hex typed). Every check
 *                  runs before step 1; every step's needs are asked once, up front; an input value reaches only its
 *                  own step as env QUOX_RUNBOOK_INPUT (never argv, never logged, never in state).
 * Manifest (JSON or YAML): { name, description?, steps: [ { id, effect, run, check?, needs?, on_fail? } ] }.
 * Results: <base>/<name>-<sha12>/log.jsonl (one line per step) and state.json; base is ~/.quox/runbooks
 * (tests inject another base). Exit 0 all ok; 1 a step failed or the run finished with failures; 2 not run.
 * RUNNER-LOG: each step's check and run output lands in <stepId>.out (redacted, 256 KB cap, 0600; terminal unchanged).
 * RUNNER-AUDIT: state.json carries the run record (runbook, sha256, card, identity, host, cwd, CLI version, UTC times,
 * redaction version; never the env); log.jsonl lines are hash-chained (seq, prev_hash, hash over canonical JSON) and
 * carry each output's sha256; one AEE envelope per run result is stored as the witness (failure recorded, never faked);
 *   verify <dir> = recompute the chain, run records and output digests; exit 1 on any mismatch (read only)
 * RUNNER-PTY: every check and run gets a real terminal under util-linux `script -q -e -f -c` (capture "pty"); the raw
 * typescript is redacted into <stepId>.out and deleted. Without util-linux script, pipes (capture "pipe"). A check or
 * sudo refusal (outcome precondition_failed) and an operator abort (exit 130, outcome aborted) are recorded and witnessed.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, readdirSync, openSync, writeSync, closeSync, fstatSync, rmSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { homedir, hostname } from 'node:os';
import { join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { formatOutput } from '../core/output.js';
import { QuoxUserError } from '../core/errors.js';
import { announce } from '../core/announce.js';
import { actingAsName } from '../core/actingAs.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { RUN_BAD_RE, inertChars } from '../quoxon/hiddenChars.js'; // FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: the one shared class
import { getConfigFile } from '../core/config.js';
import {
  ORG_ID_RE, PREFLIGHT_EXIT, analyseStep, scriptSafety, preflightProblems, profileProblem, refusalMarker, renderLine, firstJson,
} from '../core/runbookPreflight.js';

// UNANCHORED (verify only): the directory is locally intact but at least one run is not checked against its witness.
// PREFLIGHT (RUNNER-PREFLIGHT): refused before any check or step, nothing ran (distinct from 2, a failed check).
// INTERRUPTED: the operator stopped it before any step started (nothing ran; the owner runner keeps the card valid).
export const RUNBOOK_EXIT = Object.freeze({ OK: 0, FAILED: 1, NOT_RUN: 2, UNANCHORED: 3, PREFLIGHT: PREFLIGHT_EXIT, INTERRUPTED: 130 });

const TOP_KEYS = new Set(['name', 'description', 'steps']);
const STEP_KEYS = new Set(['id', 'effect', 'run', 'check', 'needs', 'on_fail', 'verify', 'org', 'creates_profile']);
// creates_profile: a profile name as `quox -p` takes it (a fixture signup step signs it in itself; quox#2294).
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/; // it names the results directory, so it is held to a path-safe shape
const NEEDS_RE = /^(none|yes|pin|key|sudo|text:.+)$/;
const ON_FAIL = new Set(['stop', 'skip']);
// A step that failed under on_fail skip is logged failed and retried by --resume, never hidden. A step that exited 0 but
// printed a refusal marker is "ok-with-warnings": it ran (so --resume does not repeat its writes), but it is never "ok".
const DONE = new Set(['ok', 'ok-with-warnings']);
const WARN_OK = 'ok-with-warnings';

const isStr = (v) => typeof v === 'string';

/** Every problem with a parsed manifest (an empty list when it is valid). */
export function validateManifest(m) {
  const errs = [];
  if (!m || typeof m !== 'object' || Array.isArray(m)) return ['the file is not a runbook object { name, steps }'];
  for (const k of Object.keys(m)) if (!TOP_KEYS.has(k)) errs.push(`unknown key "${inertChars(k)}" at the top level (allowed: name, description, steps)`);
  const text = (where, v, { required = false } = {}) => {
    if (v === undefined || v === null) { if (required) errs.push(`${where} is required`); return; }
    if (!isStr(v)) { errs.push(`${where} must be a string`); return; }
    if (required && !v.trim()) errs.push(`${where} must not be empty`);
    if (RUN_BAD_RE.test(v)) errs.push(`${where} carries hidden, control, bidi or invisible characters (one plain line only): ${inertChars(v)}`);
  };
  text('name', m.name, { required: true });
  if (isStr(m.name) && m.name.trim() && !RUN_BAD_RE.test(m.name) && !NAME_RE.test(m.name)) errs.push(`name "${m.name}" must be lower case letters, digits and hyphens (max 64)`);
  text('description', m.description);
  if (!Array.isArray(m.steps) || m.steps.length === 0) { errs.push('steps must be a non-empty list'); return errs; }
  const seen = new Set();
  m.steps.forEach((s, i) => {
    const at = `step ${i + 1}`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) { errs.push(`${at} is not an object`); return; }
    for (const k of Object.keys(s)) if (!STEP_KEYS.has(k)) errs.push(`${at}: unknown key "${inertChars(k)}" (allowed: id, effect, run, check, needs, on_fail, verify, org, creates_profile)`);
    text(`${at} id`, s.id, { required: true });
    if (isStr(s.id) && s.id && !RUN_BAD_RE.test(s.id)) {
      if (!ID_RE.test(s.id)) errs.push(`${at}: id "${s.id}" must be lower case letters, digits and hyphens, starting with a letter or digit (max 48)`);
      else if (seen.has(s.id)) errs.push(`${at}: duplicate id "${s.id}"`);
      seen.add(s.id);
    }
    text(`${at} effect`, s.effect, { required: true });
    text(`${at} run`, s.run, { required: true });
    text(`${at} check`, s.check);
    text(`${at} needs`, s.needs);
    if (isStr(s.needs) && !RUN_BAD_RE.test(s.needs) && !NEEDS_RE.test(s.needs)) errs.push(`${at}: needs "${s.needs}" must be none, yes, pin, key, sudo or text:<label>`);
    text(`${at} on_fail`, s.on_fail);
    if (isStr(s.on_fail) && !ON_FAIL.has(s.on_fail)) errs.push(`${at}: on_fail "${inertChars(s.on_fail)}" must be stop or skip`);
    text(`${at} verify`, s.verify);
    text(`${at} org`, s.org);
    if (isStr(s.org) && !RUN_BAD_RE.test(s.org) && !ORG_ID_RE.test(s.org)) errs.push(`${at}: org "${inertChars(s.org)}" must be an org id (a 26 character ULID or a UUID), never a slug or a name`);
    text(`${at} creates_profile`, s.creates_profile);
    if (isStr(s.creates_profile) && !RUN_BAD_RE.test(s.creates_profile) && !PROFILE_NAME_RE.test(s.creates_profile)) errs.push(`${at}: creates_profile "${inertChars(s.creates_profile)}" must be a profile name (letters, digits, dot, underscore, hyphen; max 64), the name the step's quox -p login uses`);
  });
  return errs;
}

/** Read a runbook file: its bytes' sha256, the parsed manifest (defaults filled) and every problem found. */
export function loadRunbook(file, opts = {}) {
  const path = resolve(String(file));
  let bytes;
  try { bytes = readFileSync(path); } catch (e) { throw new QuoxUserError(`Cannot read ${path}: ${e.code || e.message}.`, { exitCode: RUNBOOK_EXIT.NOT_RUN }); }
  const sha = createHash('sha256').update(bytes).digest('hex');
  let parsed;
  try {
    const src = bytes.toString('utf8');
    parsed = extname(path).toLowerCase() === '.json' ? JSON.parse(src) : yaml.load(src, { schema: yaml.CORE_SCHEMA });
  } catch (e) {
    return { path, sha, manifest: null, errors: [`the file does not parse: ${String(e.message || e).split('\n')[0]}`], warnings: [] };
  }
  const errors = validateManifest(parsed);
  if (errors.length) return { path, sha, manifest: null, errors, warnings: [] };
  const manifest = {
    name: parsed.name,
    description: parsed.description || '',
    steps: parsed.steps.map((s) => ({ id: s.id, effect: s.effect, run: s.run, check: s.check || null, needs: s.needs || 'none', on_fail: s.on_fail || 'stop', verify: s.verify || null, org: s.org || null, creates_profile: s.creates_profile || null })),
  };
  // RUNNER-PREFLIGHT script safety gate: a script without errexit, or an org write with no declared org id, is not valid.
  const safety = scriptSafety(manifest, opts);
  if (safety.errors.length) return { path, sha, manifest: null, errors: safety.errors, warnings: safety.warnings };
  return { path, sha, manifest, card: cardOf(bytes.toString('utf8')), errors: [], warnings: safety.warnings };
}

/** The approved HITL card a runbook names in a `# card: <id>` comment line (YAML), or null. */
export function cardOf(src) {
  const m = /^[ \t]*#[ \t]*card:[ \t]*([A-Za-z0-9._:-]{1,128})[ \t]*$/m.exec(String(src));
  return m ? m[1] : null;
}

function notRun(headline, next = null) {
  process.exitCode = RUNBOOK_EXIT.NOT_RUN;
  return new QuoxUserError(headline, { exitCode: RUNBOOK_EXIT.NOT_RUN, next });
}

function loadOrRefuse(file) {
  const rb = loadRunbook(file);
  for (const w of rb.warnings || []) process.stderr.write(`⚠ ${w}\n`);
  if (rb.errors.length) {
    process.stderr.write(`${rb.path} is not a valid runbook:\n${rb.errors.map((e) => `  ✖ ${e}`).join('\n')}\n`);
    throw notRun(`Not a valid runbook: ${rb.errors.length} problem${rb.errors.length === 1 ? '' : 's'} (listed above). Nothing ran.`, `fix the file, then: quox runbook check ${file}`);
  }
  return rb;
}

/**
 * Runs one shell command in this terminal. With onOutput, stdout and stderr are piped and every chunk is handed to
 * onOutput(stream, chunk) (the caller writes it live to the terminal and to the step log); stdin stays as given in
 * stdio[0] (inherit for a run step, so hidden prompts keep working). Resolves the exit code (null if killed).
 */
function defaultExec(cmd, { env, stdio = 'inherit', onOutput = null } = {}) {
  return makeExec({})(cmd, { env, stdio, onOutput });
}

/** util-linux script frames its typescript with "Script started on ..." and "Script done on ..." lines; drop them. */
export function stripScriptFrame(text) {
  return String(text).replace(/^Script started on [^\n]*\n/, '').replace(/\n*Script done on [^\n]*\n?$/, '\n').replace(/^\n$/, '');
}

/** RUNNER-PTY: "pty" when util-linux `script` is on PATH (Linux), else "pipe" (macOS/BSD `script` takes other flags). */
let captureCache = null;
export function detectCapture(run = spawnSync) {
  if (captureCache) return captureCache;
  let mode = 'pipe';
  if (process.platform === 'linux') {
    try { const r = run('script', ['--version'], { encoding: 'utf8', timeout: 3000 }); if (r.status === 0 && /util-linux/.test(`${r.stdout}${r.stderr}`)) mode = 'pty'; } catch { mode = 'pipe'; }
  }
  captureCache = mode;
  return mode;
}

/**
 * The step executor (io.spawn is the test seam; node's spawn otherwise). capture "pty": util-linux
 * `script -q -e -f -c <cmd> <rawPath>` gives the child a real terminal on stdin, stdout and stderr (sign-in flows,
 * gh, hidden prompts) and keeps the exit code (-e); the raw typescript (created 0600 in the 0700 run dir) is handed to
 * onCaptured and then deleted in a finally, on success, failure, kill and SIGINT alike. capture "pipe": stdout and
 * stderr are piped through onOutput (live to the terminal and to the step log). A SIGINT that reaches this process
 * during a step is noted (interrupted) instead of killing the runner, so the abort is recorded.
 */
export function makeExec(io) {
  return (cmd, { env, stdio = 'inherit', onOutput = null, onCaptured = null, rawPath = null, capture = 'pipe' } = {}) => new Promise((res) => {
    const sp = io.spawn || spawn;
    const stdin = Array.isArray(stdio) ? stdio[0] : stdio;
    const pty = capture === 'pty' && rawPath;
    let interrupted = false;
    let settled = false;
    const onSig = () => { interrupted = true; };
    process.on('SIGINT', onSig);
    const done = (r) => {
      if (settled) return;
      settled = true;
      process.removeListener('SIGINT', onSig);
      try {
        if (pty && onCaptured && existsSync(rawPath)) onCaptured(readFileSync(rawPath));
      } catch { /* the step log notes nothing captured; the exit code is still recorded */ } finally {
        if (pty) rmSync(rawPath, { force: true });
      }
      res({ ...r, capture: pty ? 'pty' : 'pipe', interrupted });
    };
    let child;
    try {
      if (pty) {
        closeSync(openSync(rawPath, 'w', 0o600));
        child = sp('script', ['-q', '-e', '-f', '-c', cmd, rawPath], { stdio: [stdin, 'inherit', 'inherit'], env });
      } else {
        child = sp('bash', ['-c', cmd], { stdio: onOutput ? [stdin, 'pipe', 'pipe'] : stdio, env });
        if (onOutput) {
          child.stdout?.on('data', (c) => onOutput('stdout', c));
          child.stderr?.on('data', (c) => onOutput('stderr', c));
        }
      }
    } catch { done({ code: null }); return; }
    child.on('error', () => done({ code: null }));
    child.on('close', (code, signal) => done({ code, signal }));
  });
}

/** RUNNER-LOG: the step output file (<dir>/<stepId>.out) is capped, line-buffered and redacted; the terminal is not. */
export const STEP_OUT_CAP = 256 * 1024;
const TAIL_LINES = 20;
const FORCE_FLUSH = 16 * 1024; // a line with no newline (a progress bar) is written once it grows past this
/** Bumped whenever REDACTIONS changes; every run record names the pattern set its output was redacted with. */
export const REDACTION_VERSION = 'runner-log-3';
/** SHOULD b: what redaction is and is not, said in every record. */
export const REDACTION_METHOD = 'best-effort denylist of known secret shapes (runner-log-3) plus the literal typed input of each step. Before redaction each output line is replayed as one line of a terminal: carriage return, cursor column and left/right moves, backspace, erase in line and erase below are applied, other escape sequences are dropped, so a prompt that redraws its value on that one line keeps only its final drawing. A prompt that redraws across several lines (cursor up or down), or a secret the runner was not given, can still leave text behind. Outputs stay local (0600 files in a 0700 dir); the witness carries digests only, never output text';
const REDACTIONS = [
  [/\b(sk|rk)_(live|test)_[A-Za-z0-9]+/g, '$1_$2_[REDACTED]'],
  [/\bwhsec_[A-Za-z0-9+/=]+/g, 'whsec_[REDACTED]'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]+/g, 'github_pat_[REDACTED]'],
  [/\bghp_[A-Za-z0-9]+/g, 'ghp_[REDACTED]'],
  [/(password|secret|token)=\S+/gi, '$1=[REDACTED]'],
];

/** One line with every known secret shape (and any literal value in `secrets`) replaced; the prefix is kept. */
export function redactLine(line, secrets = []) {
  let out = String(line);
  for (const v of secrets) if (v) out = out.split(v).join('[REDACTED]');
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}

/** Opens <path> (append, mode 0600) for one labelled section (check or run). write(stream, chunk); close() -> { tail }. */
function openStepLog(path, label, { secrets = [] } = {}) {
  const fd = openSync(path, 'a', 0o600);
  let size = fstatSync(fd).size;
  let truncated = size >= STEP_OUT_CAP;
  const tail = [];
  const markers = []; // RUNNER-PREFLIGHT honest results: refusal lines seen in this section (redacted, first 5)
  const pending = { stdout: '', stderr: '' };
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  const put = (text) => {
    if (truncated) return;
    const b = Buffer.from(text, 'utf8');
    if (size + b.length <= STEP_OUT_CAP) { writeSync(fd, b); size += b.length; return; }
    writeSync(fd, b.subarray(0, STEP_OUT_CAP - size));
    writeSync(fd, `\n[output truncated at ${STEP_OUT_CAP / 1024} KB]\n`);
    truncated = true;
  };
  const line = (l) => {
    const r = redactLine(renderLine(l), secrets);
    const mk = refusalMarker(r);
    if (mk && markers.length < 5) markers.push({ marker: mk, line: r.slice(0, 300) });
    tail.push(r);
    if (tail.length > TAIL_LINES) tail.shift();
    put(`${r}\n`);
  };
  put(`=== ${label} ${now()} ===\n`);
  return {
    write(stream, chunk) {
      const key = stream === 'stderr' ? 'stderr' : 'stdout';
      let buf = pending[key] + (typeof chunk === 'string' ? chunk : decoders[key].write(chunk));
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) { line(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
      if (buf.length > FORCE_FLUSH) { line(buf); buf = ''; }
      pending[key] = buf;
    },
    close() {
      for (const key of ['stdout', 'stderr']) {
        const rest = pending[key] + decoders[key].end();
        if (rest) line(rest);
        pending[key] = '';
      }
      closeSync(fd);
      return { tail: [...tail], truncated, markers: [...markers] };
    },
  };
}

/** RUNNER-AUDIT: canonical JSON (keys sorted, recursively) so a line's hash is stable across writers. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const GENESIS_HASH = '0'.repeat(64);
/** The hash of one log line: sha256 over its canonical JSON without its own `hash` field (prev_hash included). */
export const lineHash = (entry) => { const { hash, ...rest } = entry; return sha256(canonicalJson(rest)); }; // eslint-disable-line no-unused-vars
/** The start fields of a run record, hashed into every step line of that run (record_hash). */
const RECORD_HASHED = ['runbook', 'sha256', 'file', 'card', 'identity', 'host', 'cwd', 'cli_version', 'started', 'capture', 'redaction'];
// RUNNER-PREFLIGHT: fields added later are hashed only when the record carries them, so older records still verify.
const RECORD_HASHED_IF_PRESENT = ['card_resolver'];
export const recordHash = (rec) => sha256(canonicalJson({
  ...Object.fromEntries(RECORD_HASHED.map((k) => [k, rec[k] ?? null])),
  ...Object.fromEntries(RECORD_HASHED_IF_PRESENT.filter((k) => rec[k] !== undefined).map((k) => [k, rec[k]])),
}));
/** Identity for the record: an allowlist of who fields only, never a token. */
const IDENTITY_FIELDS = ['user', 'email', 'user_id', 'org_id', 'org_name', 'source', 'error'];
/** Per-step identity (RUNNER-PREFLIGHT item 5): the profile, name, email and org id only. */
const STEP_IDENTITY_FIELDS = ['profile', 'user', 'email', 'org_id', 'error'];
const pickStepIdentity = (v) => Object.fromEntries(STEP_IDENTITY_FIELDS.filter((k) => v && v[k] != null).map((k) => [k, String(v[k])]));
/** The card resolver (RUNNER-PREFLIGHT item 5): who answered the card, how and when; never the card body. */
const RESOLVER_FIELDS = ['responded_by', 'responded_by_email', 'responded_at', 'status', 'option', 'error'];
const pickResolver = (v) => Object.fromEntries(RESOLVER_FIELDS.filter((k) => v && v[k] != null).map((k) => [k, String(v[k]).slice(0, 200)]));
const pickIdentity = (v) => Object.fromEntries(IDENTITY_FIELDS.filter((k) => v && v[k] != null).map((k) => [k, String(v[k])]));

let cliVersionCache = null;
function cliVersion() {
  if (cliVersionCache) return cliVersionCache;
  try { cliVersionCache = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || 'unknown'; } catch { cliVersionCache = 'unknown'; }
  return cliVersionCache;
}

/**
 * Recomputes a results directory: every log.jsonl line's hash and its link to the line before, each run record's
 * hash against state.json, and each step's output digest (sha256 of the first output_bytes of <stepId>.out; the
 * file is append-only, so an earlier entry covers a prefix). Returns { lines, problems } (problems empty = intact).
 */
export function verifyRunDir(dir) {
  const problems = [];
  const logPath = join(dir, 'log.jsonl');
  if (!existsSync(logPath)) return { lines: 0, problems: [`${logPath} does not exist`] };
  const state = readJson(join(dir, 'state.json'));
  if (!state) problems.push('state.json is missing or does not parse');
  const records = new Set((state?.runs || []).map((r) => r.record_hash));
  for (const r of state?.runs || []) if (recordHash(r) !== r.record_hash) problems.push(`run record started ${r.started} does not match its record_hash (state.json was edited)`);
  const raw = readFileSync(logPath, 'utf8').split('\n').filter((l) => l.trim());
  let prev = GENESIS_HASH;
  raw.forEach((text, i) => {
    const at = `log.jsonl line ${i + 1}`;
    let e;
    try { e = JSON.parse(text); } catch { problems.push(`${at} does not parse`); return; }
    if (e.seq !== i + 1) problems.push(`${at}: seq ${e.seq} where ${i + 1} was expected (a line was removed or reordered)`);
    if (e.prev_hash !== prev) problems.push(`${at}: prev_hash does not link to the line before (chain broken)`);
    if (lineHash(e) !== e.hash) problems.push(`${at}: hash does not match its content (the line was edited)`);
    if (state && !records.has(e.record_hash)) problems.push(`${at}: record_hash names no run record in state.json`);
    for (const o of [e, ...(Array.isArray(e.checks) ? e.checks : [])]) { // a precondition line carries its checks' digests
      if (!o || !o.output) continue;
      const op = join(dir, o.output);
      if (!/^[a-z0-9][a-z0-9-]{0,47}\.out$/.test(o.output) || !existsSync(op)) problems.push(`${at}: output ${o.output} is missing`);
      else {
        const bytes = readFileSync(op);
        if (bytes.length < o.output_bytes || sha256(bytes.subarray(0, o.output_bytes)) !== o.output_sha256) problems.push(`${at}: ${o.output} does not match its recorded sha256 (the output was changed)`);
      }
    }
    prev = e.hash;
  });
  if (state && state.chain_head !== prev) problems.push(`state.json chain_head does not match the last log line (lines were added or removed)`);
  // SHOULD a: a hard kill (SIGKILL, OOM, power loss) can leave the UNREDACTED pty typescript behind; name it.
  for (const f of readdirSync(dir)) if (/^\..*\.raw$/.test(f)) problems.push(`${f} is a leftover raw (unredacted) typescript from an interrupted step; delete it`);
  return { lines: raw.length, problems };
}

/** The payload of a fetched AEE envelope (the store may hand it back as a JSON string). */
const payloadOf = (env) => {
  const e = env && env.envelope ? env.envelope : env;
  let p = e && e.payload;
  if (typeof p === 'string') { try { p = JSON.parse(p); } catch { p = null; } }
  return p && typeof p === 'object' ? p : null;
};

/**
 * VULCAN MUST 2: the local chain only proves itself; anyone who can write the directory can recompute it. Each run whose
 * witness was stored is checked against the envelope it was stored as (fetchEnvelope(receipt)): record_hash, chain_head
 * (which must name a line of that run still in log.jsonl) and every step's output_sha256/bytes. Runs with no stored
 * witness, or whose envelope cannot be fetched, are UNANCHORED: local integrity only. -> { problems, anchored, unanchored }
 */
export async function anchorRunDir(dir, fetchEnvelope) {
  const problems = []; const anchored = []; const unanchored = [];
  const state = readJson(join(dir, 'state.json'));
  const logPath = join(dir, 'log.jsonl');
  const lines = existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
  const runs = (state && state.runs) || [];
  let lastAnchoredIdx = -1;
  const anchoredRecords = new Set(); // runs actually checked against a fetched envelope
  for (const r of runs) {
    const label = `run started ${r.started}`;
    const w = r.witness;
    if (!w || w.status !== 'stored' || !w.receipt) { unanchored.push(`${label}: its witness ${w ? `failed (${w.error || w.status})` : 'is missing'}`); continue; }
    let env;
    try { env = await fetchEnvelope(w.receipt); } catch (e) { unanchored.push(`${label}: witness ${w.receipt} could not be fetched (${String(e?.message || e).slice(0, 200)})`); continue; }
    const pl = payloadOf(env);
    if (!pl) { unanchored.push(`${label}: witness ${w.receipt} came back without a readable payload`); continue; }
    const bad = (m) => problems.push(`${label}: does not match its witness ${w.receipt}: ${m}`);
    if (pl.record_hash !== r.record_hash) bad('record_hash differs (the run record was changed)');
    const idx = lines.findIndex((l) => l.hash === pl.chain_head);
    if (!pl.chain_head || idx === -1) bad('the witnessed chain head is not in log.jsonl (the log was rewritten or truncated)');
    else {
      if (lines[idx].record_hash !== r.record_hash) bad('the witnessed chain head belongs to another run');
      lastAnchoredIdx = Math.max(lastAnchoredIdx, idx);
    }
    const mine = (idx === -1 ? lines : lines.slice(0, idx + 1)).filter((l) => l.record_hash === r.record_hash && l.kind === 'step');
    for (const st of pl.steps || []) {
      if (!st.output_sha256) continue;
      const l = [...mine].reverse().find((x) => x.id === st.id);
      if (!l || l.output_sha256 !== st.output_sha256 || l.output_bytes !== st.output_bytes) bad(`step ${st.id} output ${st.id}.out digest differs from the witnessed one`);
    }
    anchored.push(`${label}: witness ${w.receipt}`);
    anchoredRecords.add(r.record_hash);
  }
  // Lines after the last witnessed head must belong to runs that are named unanchored, never pass silently.
  lines.slice(lastAnchoredIdx + 1).forEach((l) => { if (anchoredRecords.has(l.record_hash)) problems.push(`log.jsonl line ${l.seq}: after the witnessed chain head of its own run (added after the witness)`); });
  return { problems, anchored, unanchored };
}

function defaultIO({ client = null, config = null } = {}) {
  const ask = async (q) => { const { default: inquirer } = await import('inquirer'); return (await inquirer.prompt([{ name: 'v', ...q }])).v; };
  return {
    isTTY: async () => (await import('../quoxon/api.js')).isInteractiveHuman(),
    isAgent: async () => {
      const as = actingAsName(process.env);
      if (as && as.toLowerCase() !== 'self') return true; // --as <agent>: acting as an agent identity
      return (await import('../quoxon/installCli.js')).isAgentCaller(process.env);
    },
    typed: (message) => ask({ type: 'input', message }),
    confirm: (message) => ask({ type: 'confirm', message, default: false }),
    secret: (message) => ask({ type: 'password', message, mask: '*' }),
    text: (message) => ask({ type: 'input', message }),
    sudo: async () => (await defaultExec('sudo -v', { env: process.env })).code === 0,
    captureMode: () => detectCapture(),
    // RUNNER-AUDIT: who ran it (server-confirmed when reachable, else the local profile, labelled), never a token.
    identity: async () => {
      const a = (config && typeof config.getAuth === 'function' && config.getAuth()) || {};
      const local = { email: a.email, user_id: a.user_id, org_id: a.org_id, org_name: a.org_name };
      try {
        if (!client) throw new Error('not signed in (no CLI client)');
        const ep = resolveEndpoint('auth.me.list');
        const d = await client.get(ep.path, { service: ep.service });
        const u = d?.user || {};
        return { user: u.display_name || u.email || a.email, email: u.email || a.email, user_id: u.id || a.user_id, org_id: a.org_id || u.org_id, org_name: a.org_name || u.org_name, source: 'server' };
      } catch (e) {
        return { ...local, user: a.email, source: a.email || a.user_id ? 'profile' : 'unknown', error: String(e?.message || e).slice(0, 200) };
      }
    },
    // RUNNER-AUDIT: one AEE envelope per run result through the collector (POST /aee/store WARD-witnesses a stored row).
    fetchEnvelope: async (id) => {
      if (!client) throw new Error('not signed in (no CLI client)');
      const ep = resolveEndpoint('aee.get', { id });
      return client.get(ep.path, { service: ep.service });
    },
    // RUNNER-PREFLIGHT facts: read-only, never a sign-in. caller = the identity this process resolved (local profile).
    caller: async () => {
      const a = (config && typeof config.getAuth === 'function' && config.getAuth()) || {};
      const name = config && typeof config.getActiveProfileName === 'function' ? config.getActiveProfileName() : null;
      return { profile: name, email: a.email, user_id: a.user_id, org_id: a.org_id, kind: a.kind, actor_type: a.actor_type, signed_in: Boolean(a.access_token || a.kind === 'resident') };
    },
    // One profile as a step would use it (null = the default a bare `quox` resolves to in this shell): its URL and stored
    // identity from the config file (an allowlist of fields; never a token), then `quox -p <name> whoami` for the server.
    profile: async (name) => readProfileFacts(name),
    isGitRepo: async (path) => {
      const r = spawnSync('git', ['-C', path, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] });
      return r.status === 0 && String(r.stdout).trim() === 'true';
    },
    leases: async () => {
      const [{ allLeases, realDeps }, { makePoolRest }] = await Promise.all([import('../core/offload.js'), import('../core/vm.js')]);
      return allLeases(realDeps({ rest: makePoolRest({ client }) }), { live: true });
    },
    // Who answered the card (quox inbox get <card>): read as this caller; a card it cannot read is recorded as such.
    cardResolver: async (card) => {
      const r = runQuox(['-o', 'json', 'inbox', 'get', card]);
      const d = firstJson(r.stdout);
      if (r.status !== 0 || !d) return { error: `quox inbox get ${card} exit ${r.status}: ${String(r.stderr || '').trim().split('\n').pop() || 'no answer'}` };
      const item = d.item || d; const res = item.response || {};
      return { responded_by: res.responded_by, responded_by_email: res.responded_by_email || res.email, responded_at: res.responded_at || item.resolved_at, status: item.status, option: res.option };
    },
    witness: async (envelope) => {
      if (!client) throw new Error('not signed in (no CLI client)');
      const ep = resolveEndpoint('aee.store');
      const d = await client.post(ep.path, { service: ep.service, body: envelope, timeout: 10000 });
      if (!d || d.stored !== true) throw new Error(`the collector did not store it${d?.reason ? `: ${d.reason}` : ''}${d?.error ? `: ${d.error}` : ''}`);
      return { id: d.id || envelope.id };
    },
  };
}

/** Runs this same CLI (its own bin, not whatever `quox` is on PATH) read-only: stdin closed, 20 s cap. */
function runQuox(args, { childEnv = null } = {}) {
  const bin = fileURLToPath(new URL('../../bin/quox.js', import.meta.url));
  const r = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv || process.env });
  return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.error ? String(r.error.message) : (r.stderr || '') };
}

/** RUNNER-PREFLIGHT: a profile's facts (null name = the default profile a bare quox resolves to in this shell). */
function readProfileFacts(name) {
  let data = null;
  try { data = JSON.parse(readFileSync(getConfigFile(), 'utf8')); } catch { data = null; }
  const profileName = name || process.env.QUOX_PROFILE || data?.activeProfile || 'local';
  const p = data?.profiles?.[profileName];
  if (!p) return { profile: profileName, name: profileName, exists: false, signed_in: false, error: 'no such profile' };
  const a = p.auth || {};
  const facts = { profile: profileName, name: profileName, exists: true, url: p.url || null, email: a.email, user_id: a.user_id, org_id: a.org_id, kind: a.kind, actor_type: a.actor_type };
  const childEnv = { ...process.env }; delete childEnv.QUOX_PROFILE;
  const r = runQuox(['-p', profileName, '-o', 'json', 'whoami'], { childEnv });
  const who = firstJson(r.stdout);
  if (r.status !== 0 || !who) return { ...facts, signed_in: false, error: `quox -p ${profileName} whoami exit ${r.status}: ${String(r.stderr || '').trim().split('\n').pop() || 'no answer'}`.slice(0, 300) };
  return { ...facts, signed_in: true, user: who.user, email: who.email || facts.email, user_id: who.user_id || facts.user_id, actor_type: who.actor_type || facts.actor_type };
}

const now = () => new Date().toISOString();
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };

export function registerRunbookCommands(program, { runbookIO = null, runbookDir = null, client = null, config = null } = {}) {
  const io = { ...defaultIO({ client, config }), ...(runbookIO || {}) };
  if (!io.exec) io.exec = makeExec(io); // the default executor reads io.spawn (the test seam) at call time
  const baseDir = () => runbookDir || join(homedir(), '.quox', 'runbooks'); // tests inject runbookDir (no env-only switch)

  const rb = program
    .command('runbook')
    .description('Validate and run an owner runbook: a written, sha-pinned sequence of commands with checks first, run in your own terminal');

  rb.command('check')
    .description('Validate a runbook file (JSON or YAML) and print its name, steps and the sha256 of its bytes; runs nothing')
    .addHelpText('after', '\nScript safety: a step that runs a script (bash <file>, or bash -c with commands one after another, e.g. bash -c \'cd cli; npx vitest run\') must stop on the first failure: start it with set -euo pipefail. One pipeline or an && chain needs no set -e. A step that writes org settings declares org: <org id>, and the runner checks the writing profile is in that org first.')
    .argument('<file>', 'the runbook file')
    .action(async (file) => {
      const { path, sha, manifest, warnings = [] } = loadOrRefuse(file);
      const rows = manifest.steps.map((s) => ({ ID: s.id, EFFECT: s.effect, NEEDS: s.needs, ON_FAIL: s.on_fail, CHECK: s.check ? 'yes' : '' }));
      if (program.opts().output === 'json') { console.log(JSON.stringify({ name: manifest.name, description: manifest.description, file: path, sha256: sha, steps: manifest.steps, warnings }, null, 2)); return; }
      console.log(`${manifest.name}${manifest.description ? `: ${manifest.description}` : ''}`);
      console.log(`  file    ${path}`);
      console.log(`  sha256  ${sha}`);
      // The effect is what the owner decides from, so a table never clips it: one block per step, effect in full.
      if (program.opts().output === 'csv') formatOutput(rows, { format: 'csv', columns: ['ID', 'EFFECT', 'NEEDS', 'ON_FAIL', 'CHECK'] });
      else for (const [i, s] of manifest.steps.entries()) console.log(`  ${i + 1}. ${s.id}  (needs ${s.needs} · on_fail ${s.on_fail}${s.check ? ' · checked first' : ''}${s.creates_profile ? ` · signs in profile ${s.creates_profile}` : ''})\n     ${s.effect}`);
      announce('quox', `runbook check ${manifest.name}`, { result: `valid · ${rows.length} steps · sha256 ${sha.slice(0, 12)}${warnings.length ? ` · ${warnings.length} warning${warnings.length === 1 ? '' : 's'}` : ''}`, status: warnings.length ? 'warn' : 'ok' });
    });

  rb.command('run')
    .description('Owner only: run a runbook HERE, in your own terminal (never an agent). Pinned by sha256, every check first, needs asked once up front')
    .addHelpText('after', '\nEach step output is kept in the results directory (0600). Redaction there is a best-effort denylist of known secret shapes plus the literal typed input; outputs stay local, and the witness envelope carries digests only.')
    .argument('<file>', 'the runbook file')
    .option('--sha <sha256>', 'the sha256 of the file you reviewed (otherwise type its first 12 characters when asked)')
    .option('--resume', 'continue a run at the first step that is not ok: failed and declined steps run again (refused if the file changed)')
    .action(async (file, opts) => {
      // Agents never execute: the owner's own terminal only, checked before the file is even read.
      if (!(await io.isTTY())) throw notRun('Not run: quox runbook run needs your own terminal (stdin and stdout must be a TTY). Nothing ran.', `run it yourself in a terminal: quox runbook run ${file}`);
      if (await io.isAgent()) throw notRun('Not run: an agent never runs a runbook; the owner runs it in their own terminal. Nothing ran.', `ask the owner to run: quox runbook check ${file} then quox runbook run ${file}`);
      const { path, sha, manifest, card } = loadOrRefuse(file);
      const { name, steps } = manifest;

      process.stderr.write(`${name}${manifest.description ? `: ${manifest.description}` : ''}\n${steps.map((s, i) => `  ${i + 1}. ${s.id}  ${s.effect}`).join('\n')}\n  file    ${path}\n  sha256  ${sha}\n`);
      if (opts.sha !== undefined) {
        if (String(opts.sha).trim().toLowerCase() !== sha) throw notRun(`Not run: --sha does not match this file (its sha256 is ${sha}). The file is not the one you reviewed. Nothing ran.`, `quox runbook check ${file}`);
      } else {
        const typed = String(await io.typed('Compare the sha256 above with the one you reviewed, then type its first 12 characters to run it:') || '').trim().toLowerCase();
        if (typed !== sha.slice(0, 12)) throw notRun('Not run: the typed sha256 prefix does not match this file. Nothing ran.', `quox runbook check ${file}`);
      }

      const base = baseDir();
      const dir = join(base, `${name}-${sha.slice(0, 12)}`);
      const statePath = join(dir, 'state.json');
      const logPath = join(dir, 'log.jsonl');
      let state = readJson(statePath);
      if (opts.resume) {
        if (!state) {
          const other = existsSync(base) ? readdirSync(base).filter((d) => d.startsWith(`${name}-`) && existsSync(join(base, d, 'state.json'))) : [];
          if (other.length) throw notRun(`Not run: ${name} changed since its last run (the sha256 differs from the run in ${join(base, other[0])}), so it cannot resume. Nothing ran.`, `review the change, then start it fresh: quox runbook run ${file}`);
          throw notRun(`Not run: there is no earlier run of ${name} to resume. Nothing ran.`, `quox runbook run ${file}`);
        }
        if (state.sha !== sha) throw notRun(`Not run: ${name} changed since its last run (the sha256 differs), so it cannot resume. Nothing ran.`);
      } else if (state && !(state.steps || []).every((x) => x.status === 'pending')) {
        // A run whose every step is still pending (its checks or sudo refused it) may start again; it joins the same chain.
        throw notRun(`Not run: ${name} already has a run at this sha256 (${dir}). Nothing ran.`, `continue it: quox runbook run ${file} --resume`);
      }
      if (!state) state = { sha, file: path, steps: steps.map((s) => ({ id: s.id, status: 'pending' })) };
      const statusOf = (id) => state.steps.find((x) => x.id === id)?.status;
      const todo = steps.filter((s) => !DONE.has(statusOf(s.id)));
      if (!todo.length) { process.stderr.write(`Every step of ${name} is already ok. Nothing to run.\n`); process.exitCode = RUNBOOK_EXIT.OK; return; }

      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // SHOULD a: a hard kill can leave an unredacted pty typescript; sweep any before this run starts.
      for (const f of readdirSync(dir)) if (/^\..*\.raw$/.test(f)) rmSync(join(dir, f), { force: true });
      const save = () => writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      // RUNNER-PTY: every step runs on a real terminal under util-linux script (capture "pty"); without it, pipes ("pipe").
      const capture = (io.captureMode ? await io.captureMode() : detectCapture()) === 'pty' ? 'pty' : 'pipe';
      // RUNNER-AUDIT: the run record (no env, no input values, no tokens), hashed into every log line of this run. It is
      // written before the first check, so an attempt refused by a check or by sudo is recorded and witnessed too.
      // RUNNER-PREFLIGHT item 5: the person who answered the card, read from the card (hashed into the record).
      let resolver;
      if (card) { try { resolver = pickResolver(await io.cardResolver(card)); } catch (e) { resolver = { error: String(e?.message || e).slice(0, 200) }; } }
      const runRecord = {
        ...(card ? { card_resolver: resolver } : {}),
        runbook: name, sha256: sha, file: path, card: card || null, identity: pickIdentity(await io.identity()),
        host: hostname(), cwd: process.cwd(), cli_version: cliVersion(), started: now(), capture,
        redaction: { applied: true, version: REDACTION_VERSION, method: REDACTION_METHOD, env_recorded: false },
      };
      runRecord.record_hash = recordHash(runRecord);
      state.runs = [...(state.runs || []), runRecord];
      state.record = runRecord;
      // log.jsonl is append-only and hash-chained: seq, prev_hash (the line before, or GENESIS_HASH) and hash.
      const prior = existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter((l) => l.trim()) : [];
      let seq = prior.length;
      let head = state.chain_head || (prior.length ? (() => { try { return JSON.parse(prior[prior.length - 1]).hash; } catch { return GENESIS_HASH; } })() : GENESIS_HASH);
      const chain = (body) => {
        const entry = { ...body, record_hash: runRecord.record_hash, seq: ++seq, prev_hash: head };
        entry.hash = lineHash(entry);
        head = entry.hash;
        appendFileSync(logPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
        state.chain_head = head;
        return entry;
      };
      const outDigest = (id) => {
        const out = existsSync(join(dir, `${id}.out`)) ? readFileSync(join(dir, `${id}.out`)) : null;
        return out ? { output: `${id}.out`, output_sha256: sha256(out), output_bytes: out.length } : {};
      };
      save();

      // RUNNER-LOG: every check and run keeps its output in <dir>/<stepId>.out (redacted, capped, 0600), live on screen too.
      const logged = async (s, cmd, label, env, stdin, secrets = []) => {
        const log = openStepLog(join(dir, `${s.id}.out`), label, { secrets });
        let r; let tail = []; let truncated = false; let markers = [];
        try {
          r = await io.exec(cmd, {
            env,
            stdio: [stdin, 'pipe', 'pipe'],
            capture,
            rawPath: join(dir, `.${s.id}.${label}.raw`),
            onOutput: (stream, chunk) => { (stream === 'stderr' ? process.stderr : process.stdout).write(chunk); log.write(stream, chunk); },
            // CRLF ends a line; a bare CR is a redraw, kept for the one-line replay in renderLine (a CR->LF here split each
            // redrawn prefix of a typed value onto its own line, past the redaction).
            onCaptured: (buf) => log.write('stdout', stripScriptFrame(buf.toString('utf8').replace(/\r+\n/g, '\n'))),
          });
        } finally {
          ({ tail, truncated, markers } = log.close());
        }
        return { ...r, capture: r?.capture || capture, tail, truncated, markers };
      };

      // RUNNER-AUDIT witness: one envelope per run result (digests and exits, NO output text, no env). A failure is
      // recorded and said, never answered as witnessed.
      const finish = async (outcome) => {
        runRecord.ended = now();
        runRecord.outcome = outcome;
        save();
        const id = `RB${Date.now().toString(36).toUpperCase()}${randomBytes(8).toString('hex').toUpperCase()}`;
        const envelope = {
          v: '1', id, ts: now(), type: 'event', from: 'cli.quox', to: 'system.audit', intent: 'quox.runbook.run', corr: id, reply_to: null,
          payload: {
            command: 'runbook run', status: outcome === 'ok' ? 'success' : 'error', outcome, runbook: name, sha256: sha, card: card || null,
            identity: { user_id: runRecord.identity.user_id || null, org_id: runRecord.identity.org_id || null, source: runRecord.identity.source || null },
            host: runRecord.host, cli_version: runRecord.cli_version, capture, started: runRecord.started, ended: runRecord.ended,
            record_hash: runRecord.record_hash, redaction: REDACTION_VERSION,
            steps: state.steps.map((x) => ({ id: x.id, status: x.status, exit: x.exit ?? null, ...(x.output_sha256 ? { output_sha256: x.output_sha256, output_bytes: x.output_bytes, truncated: x.truncated } : {}) })),
            ...(precondition ? { precondition: { reason: precondition.reason, ...(precondition.problems ? { problems: precondition.problems.length } : {}), checks: (precondition.checks || []).map((c) => ({ id: c.id, exit: c.exit, ...(c.output_sha256 ? { output_sha256: c.output_sha256, output_bytes: c.output_bytes } : {}) })) } } : {}),
            card_spent: runRecord.card_spent ?? null,
            chain_head: state.chain_head || null,
          },
        };
        try {
          const w = await io.witness(envelope);
          const receipt = (w && w.id) || id;
          state.witness = { status: 'stored', receipt, intent: envelope.intent, outcome, chain_head: envelope.payload.chain_head, at: now() };
          process.stderr.write(`Witness: run result (${outcome}) stored as AEE envelope ${receipt} (check its WARD receipt: quox governance ward verify-receipt ${receipt})\n`);
        } catch (e) {
          state.witness = { status: 'failed', outcome, error: String(e?.message || e).slice(0, 300), chain_head: envelope.payload.chain_head, at: now() };
          process.stderr.write(`⚠ Witness FAILED: the run result (${outcome}) was not witnessed (${state.witness.error}). The local record and hash chain are intact; nothing was sent.\n`);
        }
        runRecord.witness = state.witness;
        save();
      };
      let precondition = null;
      // Nothing ran on any of these paths, so the card is not spent (card_spent false; the owner runner reads it).
      const refuse = async (body, headline, { outcome = 'precondition_failed', exitCode = RUNBOOK_EXIT.NOT_RUN } = {}) => {
        precondition = body;
        runRecord.card_spent = false;
        chain({ kind: 'precondition', outcome, ...body, at: now() });
        await finish(outcome);
        process.stderr.write(`Results: ${dir}\nThe card was not spent: nothing ran.\n`);
        if (exitCode === RUNBOOK_EXIT.NOT_RUN) throw notRun(headline);
        process.exitCode = exitCode;
        throw new QuoxUserError(headline, { exitCode });
      };
      const interrupted = (where) => refuse({ reason: 'interrupted', where }, `Not run: stopped by the operator during ${where}, before any step started. Nothing ran.`, { outcome: 'aborted_before_start', exitCode: RUNBOOK_EXIT.INTERRUPTED });

      // RUNNER-PREFLIGHT: before any check or step, the environment the steps will meet: a person running it, every -p
      // profile signed in on https, a bare quox resolving to a person, offload/quox-land in a git repo, leases live.
      const analyses = todo.map((s) => analyseStep(s));
      const safe = async (fn, fallback) => { try { return await fn(); } catch (e) { return fallback(String(e?.message || e).slice(0, 200)); } };
      const facts = { cwd: process.cwd(), profiles: {}, gitRepo: {} };
      facts.caller = await safe(() => io.caller(), (error) => ({ signed_in: false, error }));
      if (analyses.some((a) => a.bareQuox)) facts.defaultProfile = await safe(() => io.profile(null), (error) => ({ signed_in: false, error }));
      for (const n of new Set(analyses.flatMap((a) => a.profiles))) facts.profiles[n] = await safe(() => io.profile(n), (error) => ({ exists: true, signed_in: false, error }));
      for (const a of analyses) {
        for (const o of a.offload) {
          const at = o.path ? resolve(o.path.replace(/^~(?=\/|$)/, homedir())) : facts.cwd;
          o.path = at;
          if (!(at in facts.gitRepo)) facts.gitRepo[at] = await safe(() => io.isGitRepo(at), () => false);
        }
      }
      if (analyses.some((a) => a.offload.length)) facts.leases = await safe(() => io.leases(), (error) => ({ error }));
      const problems = preflightProblems(analyses, facts);
      state.preflight = { at: now(), problems: problems.length, caller: pickStepIdentity({ ...facts.caller, profile: facts.caller?.profile }) };
      if (problems.length) {
        process.stderr.write(`Preflight refused ${name} (${problems.length} problem${problems.length === 1 ? '' : 's'}), before any check or step:\n${problems.map((x) => `  ✖ ${x}`).join('\n')}\n`);
        await refuse({ reason: 'preflight', problems }, `Not run: the preflight found ${problems.length} problem${problems.length === 1 ? '' : 's'} (listed above). Nothing ran.`, { outcome: 'preflight_refused', exitCode: RUNBOOK_EXIT.PREFLIGHT });
      }
      const analysisOf = new Map(analyses.map((a) => [a.id, a]));

      // Every check before step 1: one failing check means nothing runs (and the attempt is recorded and witnessed).
      const failing = [];
      const checks = new Map();
      for (const s of todo) {
        if (!s.check) continue;
        const started = now();
        const r = await logged(s, s.check, 'check', process.env, 'ignore');
        if (r.interrupted || r.signal === 'SIGINT' || r.code === 130) await interrupted(`the check of ${s.id}`);
        // quox#2231: a silent check (test, grep -q) left only a header; say it printed nothing, with its exit code.
        if (r.code !== 0 && !(r.tail || []).length) appendFileSync(join(dir, `${s.id}.out`), `(the check printed nothing on stdout or stderr; exit ${r.code ?? 'killed'})\n`, { mode: 0o600 });
        checks.set(s.id, { command: redactLine(s.check), started, ended: now(), exit: r.code ?? null, capture: r.capture });
        if (r.code !== 0) failing.push({ id: s.id, effect: s.effect, code: r.code, truncated: r.truncated, tail: r.tail || [] });
      }
      if (failing.length) {
        process.stderr.write(`${failing.length} check${failing.length === 1 ? '' : 's'} failed:\n${failing.map((f) => `  ✖ ${f.id}  ${f.effect} (check exit ${f.code ?? 'killed'}; output ${join(dir, `${f.id}.out`)})`).join('\n')}\n`);
        await refuse({
          reason: 'check',
          checks: failing.map((f) => ({ id: f.id, effect: f.effect, ...checks.get(f.id), ...outDigest(f.id), truncated: Boolean(f.truncated), tail: f.tail.length ? f.tail : [`(no output; exit ${f.code ?? 'killed'})`] })),
        }, `Not run: ${failing.length} check${failing.length === 1 ? '' : 's'} failed (${failing.map((f) => f.id).join(', ')}). Nothing ran.`);
      }

      // ONE up-front form: every needs asked once, before anything runs. Values live only in this map.
      const inputs = new Map();
      const declined = new Set();
      let sudo = false;
      try {
        for (const s of todo) {
          if (s.needs === 'yes') { if (!(await io.confirm(`Run ${s.id}: ${s.effect}?`))) declined.add(s.id); }
          else if (s.needs === 'pin' || s.needs === 'key') inputs.set(s.id, String(await io.secret(`${s.needs === 'pin' ? 'PIN' : 'Key'} for ${s.id} (${s.effect}), hidden:`) ?? ''));
          else if (s.needs.startsWith('text:')) inputs.set(s.id, String(await io.text(`${s.needs.slice(5)} (for ${s.id}):`) ?? ''));
          else if (s.needs === 'sudo') sudo = true;
        }
      } catch (e) {
        inputs.clear();
        // Ctrl-C at a prompt (inquirer: ExitPromptError) before any step started: recorded, the card is not spent.
        if (e?.name === 'ExitPromptError' || /SIGINT|force closed|cancel/i.test(String(e?.message || ''))) await interrupted('the up-front questions');
        await refuse({ reason: 'needs', error: String(e?.message || e).slice(0, 200) }, `Not run: the up-front questions failed (${String(e?.message || e).slice(0, 120)}). Nothing ran.`);
      }
      if (sudo && !(await io.sudo())) { inputs.clear(); await refuse({ reason: 'sudo' }, 'Not run: sudo -v did not succeed, and a step needs sudo. Nothing ran.'); }

      const record = (s, status, exit, started, extra = {}) => {
        const { run: runTimes, tail, truncated, ...rest } = extra;
        const dg = outDigest(s.id);
        const entry = chain({
          kind: 'step', id: s.id, effect: s.effect, command: redactLine(s.run), status, exit, started, ended: now(),
          check: checks.get(s.id) || null, run: runTimes || null, capture,
          ...(dg.output ? { ...dg, truncated: Boolean(truncated) } : {}),
          ...(tail ? { tail } : {}), ...rest,
        });
        state.steps = state.steps.map((x) => (x.id === s.id ? entry : x));
        save();
      };

      let aborted = false;
      let anyStarted = false;
      const onFail = (s, status, exit, started, how, extra) => {
        const output = join(dir, `${s.id}.out`);
        if (s.on_fail === 'skip') { process.stderr.write(`✖ ${s.id} ${how}: failed, carrying on (on_fail skip; output ${output})\n`); record(s, status, exit, started, extra); return false; }
        process.stderr.write(`✖ ${s.id} ${how}: stopped (on_fail stop; output ${output})\n`);
        record(s, status, exit, started, extra);
        return true;
      };
      for (const s of todo) {
        const started = now();
        if (declined.has(s.id)) {
          process.stderr.write(`↷ ${s.id} declined: not run\n`);
          record(s, 'declined', null, started);
          if (s.on_fail === 'stop') { process.stderr.write(`Stopped at ${s.id} (declined, on_fail stop).\n`); break; }
          continue;
        }
        // RUNNER-PREFLIGHT item 5: who this step runs as, read fresh (an earlier step may have switched an org): the
        // whoami of every -p profile it names, and of the default profile when it calls quox without -p.
        const an = analysisOf.get(s.id) || analyseStep(s);
        // The profiles the org write runs as ('' = the default); none detected (or only run-time ones): every profile used.
        const writers = (an.writeProfiles || []).filter((n) => !n.includes('$'));
        const needDefault = an.bareQuox || (s.org && (writers.includes('') || (!writers.length && !an.profiles.length)));
        const who = [];
        for (const n of an.profiles) who.push({ key: n, ...(await safe(() => io.profile(n), (error) => ({ profile: n, error }))) });
        if (needDefault) who.push({ key: '', ...(await safe(() => io.profile(null), (error) => ({ profile: '(default)', error }))) });
        const identities = who.map((w) => pickStepIdentity({ ...w, profile: w.profile || w.name }));
        // An org-scoped write runs only when the identity it WRITES as is in the declared org (whoami org == org id).
        if (s.org) {
          const asserted = writers.length ? who.filter((w) => writers.includes(w.key)) : who;
          const off = asserted.length
            ? asserted.map((w) => pickStepIdentity({ ...w, profile: w.profile || w.name })).filter((w) => w.org_id !== s.org)
            : [{ profile: 'the writing profile (not found)', org_id: null }]; // fail closed
          if (off.length) {
            const why = `org mismatch: the step declares org ${s.org}, but ${off.map((w) => `${w.profile} is in ${w.org_id || 'no org (or could not be read)'}`).join('; ')}`;
            process.stderr.write(`✖ ${s.id} refused before it ran: ${why}. Nothing in this step ran.\n`);
            record(s, 'refused', null, started, { identities, reason: why });
            break; // a refused org write stops the run whatever on_fail says
          }
        }
        process.stderr.write(`▶ ${s.id}  ${s.effect}\n`);
        const env = { ...process.env };
        delete env.QUOX_RUNBOOK_INPUT;
        if (inputs.has(s.id)) env.QUOX_RUNBOOK_INPUT = inputs.get(s.id);
        const runStarted = now();
        if (!anyStarted) { anyStarted = true; runRecord.card_spent = true; save(); }
        const r = await logged(s, s.run, 'run', env, 'inherit', inputs.has(s.id) ? [inputs.get(s.id)] : []);
        const output = `${s.id}.out`;
        const runTimes = { started: runStarted, ended: now(), exit: r.code ?? null, ...(r.signal ? { signal: r.signal } : {}) };
        const idx = identities.length ? { identities } : {};
        // An operator abort (Ctrl-C: exit 130, SIGINT, or SIGINT reaching this process) stops the run whatever on_fail says.
        if (r.interrupted || r.code === 130 || r.signal === 'SIGINT') {
          process.stderr.write(`✖ ${s.id} aborted by the operator: stopped (output ${join(dir, output)})\n`);
          record(s, 'aborted', r.code ?? null, started, { run: runTimes, truncated: r.truncated, tail: r.tail, ...idx });
          aborted = true;
          break;
        }
        if (r.code === 0) {
          // RUNNER-PREFLIGHT item 4: the optional verify post-condition decides, not the exit code alone.
          let verify = null;
          if (s.verify) {
            const vStarted = now();
            const v = await logged(s, s.verify, 'verify', process.env, 'ignore');
            verify = { command: redactLine(s.verify), started: vStarted, ended: now(), exit: v.code ?? null };
            if (v.interrupted || v.code === 130 || v.signal === 'SIGINT') {
              process.stderr.write(`✖ ${s.id} aborted by the operator during its verify: stopped (output ${join(dir, output)})\n`);
              record(s, 'aborted', 0, started, { run: runTimes, verify, truncated: v.truncated, tail: v.tail, ...idx });
              aborted = true;
              break;
            }
            if (v.code !== 0) {
              if (onFail(s, 'failed', 0, started, `ran (exit 0) but its verify failed (exit ${v.code ?? 'killed'})`, { run: runTimes, verify, truncated: v.truncated, tail: v.tail, ...idx })) break;
              continue;
            }
          }
          // creates_profile (quox#2294): the step said it signs this profile in; read it fresh and fail the step unless it
          // is now a signed-in person. The exit code alone never decides, and the runner itself still signs nothing in.
          if (s.creates_profile) {
            const f = await safe(() => io.profile(s.creates_profile), (error) => ({ profile: s.creates_profile, exists: true, signed_in: false, error }));
            const why = profileProblem(`profile "${s.creates_profile}"`, f);
            if (why) {
              const reason = `creates_profile "${s.creates_profile}": ${why}${f?.error ? ` (${String(f.error).slice(0, 160)})` : ''} after the step; the runner never signs anything in`;
              if (onFail(s, 'failed', 0, started, `ran (exit 0) but ${reason}`, { run: runTimes, ...(verify ? { verify } : {}), truncated: r.truncated, tail: r.tail, reason, ...idx })) break;
              continue;
            }
            identities.push(pickStepIdentity({ ...f, profile: f.profile || f.name || s.creates_profile }));
            idx.identities = identities;
          }
          const v = verify ? { verify } : {};
          if ((r.markers || []).length) {
            process.stderr.write(`⚠ ${s.id} ${WARN_OK}: exit 0, but its output says something was refused:\n${r.markers.map((m) => `    ${m.line}`).join('\n')}\n`);
            record(s, WARN_OK, 0, started, { run: runTimes, truncated: r.truncated, warnings: r.markers, ...v, ...idx });
            continue;
          }
          process.stderr.write(`✔ ${s.id} ok\n`);
          record(s, 'ok', 0, started, { run: runTimes, truncated: r.truncated, ...v, ...idx });
          continue;
        }
        const how = r.code == null ? `killed${r.signal ? ` by ${r.signal}` : ''}` : `exit ${r.code}`;
        if (onFail(s, 'failed', r.code ?? null, started, how, { run: runTimes, truncated: r.truncated, tail: r.tail, ...idx })) break;
      }
      inputs.clear();
      if (!anyStarted) runRecord.card_spent = false;

      const ok = state.steps.filter((x) => x.status === 'ok').length;
      const allOk = ok === state.steps.length;
      const allDone = state.steps.every((x) => DONE.has(x.status));
      await finish(aborted ? 'aborted' : allOk ? 'ok' : allDone ? 'ok_with_warnings' : 'failed');

      process.exitCode = allDone ? RUNBOOK_EXIT.OK : RUNBOOK_EXIT.FAILED;
      process.stderr.write(`Results: ${dir}\n`);
      const warned = state.steps.filter((x) => x.status === WARN_OK).length;
      announce('quox', `runbook run ${name}`, { result: `${ok}/${state.steps.length} ok${warned ? ` · ${warned} ${WARN_OK}` : ''}`, status: allOk ? 'ok' : allDone ? 'warn' : 'fail' });
      if (!allDone) process.stderr.write(`Continue from the first step not ok: quox runbook run ${file} --resume\n`);
    });

  rb.command('verify')
    .description('Verify a runbook results directory: recompute the log.jsonl hash chain, run records and output digests, then check each run against its witness envelope; exit 1 on a mismatch, 3 when a run is not anchored to a witness (read only)')
    .argument('<dir>', 'the results directory (printed as Results: after a run, under ~/.quox/runbooks)')
    .action(async (dirArg) => {
      const dir = resolve(String(dirArg));
      const local = verifyRunDir(dir);
      const anchor = existsSync(join(dir, 'log.jsonl')) ? await anchorRunDir(dir, (id) => io.fetchEnvelope(id)) : { problems: [], anchored: [], unanchored: [] };
      const problems = [...local.problems, ...anchor.problems];
      const { lines } = local;
      if (program.opts().output === 'json') console.log(JSON.stringify({ dir, lines, intact: problems.length === 0, anchored: anchor.anchored, unanchored: anchor.unanchored, problems }, null, 2));
      if (problems.length) {
        process.stderr.write(`${dir} does NOT verify:\n${problems.map((p) => `  ✖ ${p}`).join('\n')}\n`);
        process.exitCode = RUNBOOK_EXIT.FAILED;
        throw new QuoxUserError(`Not verified: ${problems.length} problem${problems.length === 1 ? '' : 's'} in ${dir} (listed above).`, { exitCode: RUNBOOK_EXIT.FAILED });
      }
      if (anchor.unanchored.length) {
        process.stderr.write(`${dir}\n  hash chain intact and every output digest matches, but LOCAL INTEGRITY ONLY for ${anchor.unanchored.length} run${anchor.unanchored.length === 1 ? '' : 's'} (not checked against a witness; anyone who can write the directory could have rewritten them):\n${anchor.unanchored.map((u) => `  ⚠ unanchored ${u}`).join('\n')}\n${anchor.anchored.map((a) => `  ✔ anchored ${a}`).join('\n')}${anchor.anchored.length ? '\n' : ''}`);
        process.exitCode = RUNBOOK_EXIT.UNANCHORED;
        throw new QuoxUserError(`LOCAL INTEGRITY ONLY: ${anchor.unanchored.length} run${anchor.unanchored.length === 1 ? '' : 's'} in ${dir} not anchored to a witness (listed above).`, { exitCode: RUNBOOK_EXIT.UNANCHORED });
      }
      if (program.opts().output !== 'json') console.log(`${dir}\n  verified: ${lines} log line${lines === 1 ? '' : 's'}, hash chain intact, every output digest matches, and every run anchored to its witness envelope:\n${anchor.anchored.map((a) => `  ✔ ${a}`).join('\n')}`);
      announce('quox', `runbook verify ${dir.split('/').pop()}`, { result: `intact · anchored · ${lines} lines` });
    });

  return rb;
}
