/**
 * Governed sessions: run any interactive program (claude, codex, the Quox TUI)
 * inside a tmux session `quox-...` that survives sleep and wifi drops and
 * reattaches with no context reload. argv arrays only; user input never reaches
 * a shell string.
 *
 * Session naming: claude keeps the legacy untagged form `quox-NAME`; other
 * programs carry a tag: `quox-codex-NAME`, `quox-tui-NAME`. `quox sessions ls`
 * derives the PROGRAM column from that tag.
 */
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync as realSpawnSync } from 'node:child_process';
import { colorOn } from './banner.js';
import { qLines, qDims } from '../quoxon/qart.js';

/**
 * The session banner's Q is quoxon's settled vector horned-Q (the face of the app, same mark as
 * bare `quox` and cli.quox.ai), not the old half-block bitmap. 'small' for a narrow terminal, 'mid'
 * otherwise. Returns the art rows and their visible width (used to pad the text column alignment).
 */
function introArt(color, cols) {
  const size = cols && cols < 72 ? 'small' : 'mid';
  return { lines: qLines(size, { color }), width: qDims(size).cols };
}
import { startHeartbeat as realStartHeartbeat } from './sessionHeartbeat.js';
import { applyFooter, isQuoxSession, sessionExitCommand } from './sessionFooter.js';
import { attachHandover, readTmuxVersion, popupFailed } from './attachHandover.js'; // AS-28
import { lastActiveFor, lastActiveText, compareIdle } from './sessionLastActive.js';

const NAME_RE = /^[A-Za-z0-9._-]{1,48}$/;
export const PREFIX = 'quox-';
export const HELP_KEY = 'h';
export const HELP_COMMAND = 'quox sessions help --wait';

export const validateName = (n) => typeof n === 'string' && NAME_RE.test(n);

export function autoName(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `s-${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

/**
 * Program registry. One entry per known CLI; adding the next one is one entry.
 * tag '' means legacy untagged (claude). resumeHint(bare, full) is the plain
 * words command that gets you back after a reboot. Unknown programs (quox wrap)
 * use GENERIC: the session carries the tag `run-<program>-` and the hint is
 * `quox sessions attach FULLNAME`.
 */
export const PROGRAMS = {
  claude: { tag: '', bin: 'claude', resumeHint: (n) => `quox claude --resume ${n}` },
  codex: { tag: 'codex-', bin: 'codex', resumeHint: (n) => `quox codex resume ${n}` },
  tui: { tag: 'tui-', bin: 'quox', resumeHint: (n) => `quox tui --governed --name ${n}` },
};

export const GENERIC_TAG = 'run-';
const PROGRAM_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,47}$/;
export const validateProgram = (p) => typeof p === 'string' && PROGRAM_RE.test(p);
/** Tag segment for a generic program: no hyphens so the name parses back. */
export const programSeg = (bin) => String(bin).replace(/-/g, '_');

const TAGGED = Object.entries(PROGRAMS).filter(([, v]) => v.tag);

/** Resume hint for any program name (registry entry or generic). */
export function resumeHintFor(program, bare, full) {
  const e = PROGRAMS[program];
  return e ? e.resumeHint(bare) : `quox sessions attach ${full || bare}`;
}

/** Find an executable on PATH without a shell. Returns path or null. */
export function whichSync(bin, envPath = process.env.PATH || '') {
  if (!validateProgram(bin)) return null;
  for (const dir of String(envPath).split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, bin);
    try {
      if (!fs.statSync(f).isFile()) continue;
      fs.accessSync(f, fs.constants.X_OK);
      return f;
    } catch { /* keep looking */ }
  }
  return null;
}

/** Full session name (without the quox- prefix) for a program + user name. */
export const taggedName = (program, name, bin) =>
  (program === 'run' ? `${GENERIC_TAG}${programSeg(bin)}-` : PROGRAMS[program]?.tag || '') + name;

/** Program for a session name (without prefix). Untagged means claude. */
export function programOf(name) {
  const n = String(name);
  for (const [p, v] of TAGGED) if (n.startsWith(v.tag)) return p;
  const m = /^run-([^-]+)-/.exec(n);
  if (m) return m[1];
  return 'claude';
}

/** Name the user chose, with the program tag stripped. */
export const bareName = (name) => {
  const n = String(name);
  const p = programOf(n);
  if (PROGRAMS[p]) return PROGRAMS[p].tag ? n.slice(PROGRAMS[p].tag.length) : n;
  return n.replace(/^run-[^-]+-/, '');
};

/** argv for the program inside the session. */
export function programCmd(program, args, bin) {
  if (program === 'run') return [bin, ...args];
  const p = PROGRAMS[program];
  if (program === 'tui') return [p.bin, 'tui', ...args];
  return [p.bin, ...args];
}

/** Env vars (QUOX_PREATTACH_*) the SessionStart hook reads to attach/check out a slot. Empty when none requested. */
export function preattachEnv(pre) {
  const out = {};
  if (pre?.agent) out.QUOX_PREATTACH_AGENT = pre.agent;
  if (pre?.slot) out.QUOX_PREATTACH_SLOT = pre.slot;
  if ((pre?.agent || pre?.slot) && pre.session) out.QUOX_PREATTACH_SESSION = pre.session;
  return out;
}

const tmuxEnvArgs = (penv) => Object.entries(penv).flatMap(([k, v]) => ['-e', `${k}=${v}`]);

export function planLaunch({ name, args = [], env = {}, alive = false, resume = false, noTmux = false, program = 'claude', bin, preattach }) {
  const penv = preattachEnv(preattach);
  const tmuxSession = PREFIX + taggedName(program, name, bin);
  const cmdArgv = programCmd(program, args, bin);
  if (env.TMUX || noTmux) {
    return { mode: resume ? 'RESUME' : 'NEW', tmuxSession, cmd: cmdArgv, ...(Object.keys(penv).length ? { env: penv } : {}) };
  }
  if (alive) {
    return { mode: 'REATTACH', tmuxSession, cmd: ['tmux', 'attach-session', '-t', '=' + tmuxSession] }; // exact, never a prefix match
  }
  return {
    mode: resume ? 'RESUME' : 'NEW',
    tmuxSession,
    cmd: ['tmux', 'new-session', ...tmuxEnvArgs(penv), '-s', tmuxSession, '--', ...cmdArgv],
    ...(Object.keys(penv).length ? { env: penv } : {}),
    ...(resume ? { note: 'A resume reloads the conversation context (costs tokens). Reattach is free.' } : {}),
  };
}

export function parseSessions(out) {
  return String(out || '')
    .split('\n')
    .map((l) => l.split('\t'))
    .filter((c) => c.length >= 4 && c[0].startsWith(PREFIX))
    .map((c) => {
      const name = c[0].slice(PREFIX.length);
      return {
        name,
        program: programOf(name),
        created: new Date(Number(c[1]) * 1000),
        attached: Number(c[2]) > 0,
        windows: Number(c[3]),
      };
    });
}

/** The plain-words cheat sheet, shared by the intro and the Ctrl-b h popup. */
export function howItWorksLines({ name, program = 'claude', bare }) {
  const b = bare || bareName(name);
  const full = name;
  return [
    ['Leave it running:', 'press Ctrl-b, then d'],
    ['Come back later:', `quox sessions attach ${name}`],
    ['See your sessions:', 'quox sessions ls'],
    ['Scroll back:', 'press Ctrl-b, then [   (q to stop)'],
    ['After a reboot:', resumeHintFor(program, b, full)],
    ['End it:', `quox sessions kill ${name}`],
    ['Help any time:', 'press Ctrl-b, then h'],
  ];
}

export function renderIntro({ name, host, mode, tmuxSession, note, program = 'claude', preattach }, { color = false, cols = process.stdout?.columns } = {}) {
  const b = (s) => (color ? `\x1b[1m${s}\x1b[0m` : s);
  const d = (s) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const { lines: art, width: artW } = introArt(color, cols);
  const modeText = {
    NEW: 'NEW',
    REATTACH: 'REATTACH (same process, no context reload)',
    RESUME: 'RESUME',
  }[mode] || mode;
  const text = [
    '',
    b('QUOX GOVERNED SESSION'),
    '',
    `${d('session     ')} ${name}`,
    `${d('program     ')} ${program}`,
    `${d('host        ')} ${host}`,
    `${d('mode        ')} ${modeText}`,
    `${d('tmux session')} ${tmuxSession}`,
    '',
    b('How this works'),
    ...howItWorksLines({ name, program }).map(([k, v]) => `${d(k.padEnd(19))}${v}`),
  ];
  const w = art[0] ? artW : 0;
  const lines = [];
  for (let i = 0; i < Math.max(art.length, text.length); i++) {
    lines.push(`  ${art[i] || ' '.repeat(w)}   ${text[i] || ''}`);
  }
  let out = '\n' + lines.join('\n') + '\n';
  if (note) out += `  ${d(note)}\n`;
  if (mode !== 'REATTACH' && (preattach?.agent || preattach?.slot)) {
    const { agent, slot } = preattach;
    const what = agent ? `Attaching as ${agent}${slot ? ` \u00b7 slot ${slot}` : ''}` : `Holding slot ${slot}`;
    out += `  ${b(`${what} at session start`)}\n`;
    if (slot) out += `  ${d(`Talk to it from Discord in #${slot}`)}\n`;
  }
  return out + '\n';
}

/** Plain text for `quox sessions help` (no colour, no art). */
export function renderHelp({ name, program } = {}) {
  const n = name || '<name>';
  const p = program || (name ? programOf(name) : 'claude');
  const lines = howItWorksLines({ name: n, program: p, bare: name ? bareName(name) : '<name>' });
  return ['QUOX GOVERNED SESSION: How this works', '', ...lines.map(([k, v]) => `${k.padEnd(19)}${v}`), '', ...SESSIONS_WORDS, ''].join('\n');
}

/** QUOXIDENTITY AS-3: the four words, one example each. A name can be a session, an agent or a slot. */
export const SESSIONS_WORDS = [
  'Your sessions, four words (a name can be a session, an agent or a slot):',
  '  quox sessions all              what is running, busy or idle, and agents that are off',
  '  quox sessions peek vulcan      its last 40 lines, read only, never types',
  '  quox sessions attach vulcan    go in; an agent that is off starts after a y/N',
  '  quox sessions kill vulcan      stop it; its conversation and address are kept',
];

function defaults(over = {}) {
  return {
    spawnSync: realSpawnSync,
    env: process.env,
    hostname: () => os.hostname(),
    now: () => new Date(),
    color: colorOn(),
    write: (s) => process.stdout.write(s),
    // QUOXON J1: register + heartbeat each tmux session the wrapper starts. An
    // injected spawnSync (tests) means no real child unless startHeartbeat is injected too.
    startHeartbeat: over.spawnSync ? () => {} : realStartHeartbeat,
    // AS-6: which `/session exit` form works here (sessionFooter.js). Injected spawnSync (tests): none unless injected.
    sessionExit: over.spawnSync ? () => false : () => sessionExitCommand(),
    ...over,
  };
}

const tmuxMissing = (r) => r && r.error && r.error.code === 'ENOENT';

/** The tmux session this client is in (inside $TMUX), or null. Never throws. */
function currentTmuxSession(d) {
  try {
    const r = d.spawnSync('tmux', ['display-message', '-p', '#{session_name}'], { encoding: 'utf8' });
    if (!r || r.error || r.status !== 0) return null;
    return String(r.stdout || '').trim() || null;
  } catch { return null; }
}

/** tmux -V output to [major, minor], or null if unknown. */
export function parseTmuxVersion(out) {
  const m = /(\d+)\.(\d+)/.exec(String(out || ''));
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export const supportsPopup = (v) => !!v && (v[0] > 3 || (v[0] === 3 && v[1] >= 2));

/** argv (after `tmux`) that binds Ctrl-b h. Contains no user data. */
export function helpBindArgv(version) {
  if (supportsPopup(version)) {
    return ['bind-key', HELP_KEY, 'display-popup', '-E', '-w', '80%', '-h', '60%', HELP_COMMAND];
  }
  return ['bind-key', HELP_KEY, 'display-message',
    'Quox: Ctrl-b d leave it running | Ctrl-b [ scroll back | quox sessions ls | quox sessions help'];
}

/**
 * Bind Ctrl-b h idempotently (bind-key is tmux-server wide). Returns
 * 'cold' when no tmux server is running yet (nothing to bind into),
 * 'present' when already bound to the quox help, 'bound' otherwise, 'failed'.
 */
export function ensureHelpBinding(d) {
  const keys = d.spawnSync('tmux', ['list-keys', '-T', 'prefix'], { encoding: 'utf8' });
  if (!keys || keys.error || keys.status !== 0) return 'cold';
  if (String(keys.stdout || '').includes('quox sessions help')) return 'present';
  const v = d.spawnSync('tmux', ['-V'], { encoding: 'utf8' });
  const r = d.spawnSync('tmux', helpBindArgv(parseTmuxVersion(v && v.stdout)), { stdio: 'ignore' });
  return r && r.status === 0 ? 'bound' : 'failed';
}

/**
 * SESSION-LAUNCH-DEDUPE: tmux session names are case-sensitive but conversation names are not, so
 * `--resume quoxon` must find `quox-QUOXON`. Returns the real session name or null.
 */
export function findSessionCI(d, wanted) {
  const r = d.spawnSync('tmux', ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' });
  if (!r || r.error || r.status !== 0) return null;
  const w = String(wanted).toLowerCase();
  const names = String(r.stdout || '').split('\n').map((l) => l.split('\t')[0].trim()).filter(Boolean);
  return names.find((n) => n.toLowerCase() === w) || null;
}

const PS_RE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/;
const base = (t) => String(t || '').split('/').pop();

/** True when argv is a claude process resuming `name` (case-insensitive), also via `node .../claude`. */
export function resumesName(args, name) {
  const t = String(args).trim().split(/\s+/);
  let i = 0;
  if (base(t[0]) === 'node' && base(t[1]) === 'claude') i = 1;
  else if (base(t[0]) !== 'claude') return false;
  const want = String(name).toLowerCase();
  for (let k = i + 1; k < t.length; k++) {
    if ((t[k] === '--resume' || t[k] === '-r') && String(t[k + 1] || '').toLowerCase() === want) return true;
    if (t[k].startsWith('--resume=') && t[k].slice(9).toLowerCase() === want) return true;
  }
  return false;
}

/** Live claude processes already holding conversation `name`: [{ pid, tty, tmux }]. */
export function findLiveHolders(d, name) {
  const ps = d.spawnSync('ps', ['-eo', 'pid=,ppid=,tty=,args='], { encoding: 'utf8' });
  if (!ps || ps.error || ps.status !== 0) return [];
  const procs = new Map();
  for (const line of String(ps.stdout || '').split('\n')) {
    const m = PS_RE.exec(line);
    if (m) procs.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), tty: m[3], args: m[4] });
  }
  const self = d.pid ?? process.pid;
  const hits = [...procs.values()].filter((p) => p.pid !== self && p.pid !== process.ppid && resumesName(p.args, name));
  if (!hits.length) return [];
  const panes = new Map();
  const lp = d.spawnSync('tmux', ['list-panes', '-a', '-F', '#{pane_pid} #{session_name}'], { encoding: 'utf8' });
  if (lp && !lp.error && lp.status === 0) {
    for (const l of String(lp.stdout || '').split('\n')) {
      const m = /^(\d+)\s+(\S+)$/.exec(l.trim());
      if (m) panes.set(Number(m[1]), m[2]);
    }
  }
  return hits.map((p) => {
    let tmux = null;
    for (let pid = p.pid, hops = 0; pid > 1 && hops < 32 && !tmux; hops++) { tmux = panes.get(pid) || null; pid = procs.get(pid)?.ppid ?? (hops === 0 ? p.ppid : 0); }
    return { pid: p.pid, tty: p.tty, tmux };
  });
}

/** The conversation name a claude argv resumes (`--resume X`, `-r X`, `--resume=X`), or null. */
function resumedName(args) {
  const t = String(args).trim().split(/\s+/);
  let i = 0;
  if (base(t[0]) === 'node' && base(t[1]) === 'claude') i = 1;
  else if (base(t[0]) !== 'claude') return null;
  for (let k = i + 1; k < t.length; k++) {
    if ((t[k] === '--resume' || t[k] === '-r') && t[k + 1]) return t[k + 1];
    if (t[k].startsWith('--resume=') && t[k].length > 9) return t[k].slice(9);
  }
  return null;
}

const PS_AGE_RE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/;

/**
 * Every live `claude --resume <name>` on this box (same argv detection as findLiveHolders):
 * [{ name, pid, tty, tmux, ageSec }]. tmux is the enclosing tmux session or null. [] if ps fails.
 */
export function listLiveSessions(d) {
  const ps = d.spawnSync('ps', ['-eo', 'pid=,ppid=,tty=,etimes=,args='], { encoding: 'utf8' });
  if (!ps || ps.error || ps.status !== 0) return [];
  const procs = new Map();
  for (const line of String(ps.stdout || '').split('\n')) {
    const m = PS_AGE_RE.exec(line);
    if (m) procs.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), tty: m[3], ageSec: Number(m[4]), args: m[5] });
  }
  const self = d.pid ?? process.pid;
  const hits = [...procs.values()].filter((p) => p.pid !== self && resumedName(p.args));
  if (!hits.length) return [];
  const panes = new Map();
  const lp = d.spawnSync('tmux', ['list-panes', '-a', '-F', '#{pane_pid} #{session_name}'], { encoding: 'utf8' });
  if (lp && !lp.error && lp.status === 0) {
    for (const l of String(lp.stdout || '').split('\n')) {
      const m = /^(\d+)\s+(\S+)$/.exec(l.trim());
      if (m) panes.set(Number(m[1]), m[2]);
    }
  }
  return hits.map((p) => {
    let tmux = null;
    for (let pid = p.pid, hops = 0; pid > 1 && hops < 32 && !tmux; hops++) { tmux = panes.get(pid) || null; pid = procs.get(pid)?.ppid ?? (hops === 0 ? p.ppid : 0); }
    return { name: resumedName(p.args), pid: p.pid, tty: p.tty, tmux, ageSec: p.ageSec };
  });
}

/** AS-18: --as / --slot on a session that is already running: not applied, and the way to do it. */
export function notAppliedLine(name, pre) {
  const flags = [pre.agent ? `--as ${pre.agent}` : null, pre.slot ? `--slot ${pre.slot}` : null].filter(Boolean).join(' and ');
  const how = [pre.agent ? `ask it to attach: quox sessions attach ${name} --as ${pre.agent}` : null, pre.slot ? `inside it, quox slot checkout ${pre.slot} --session ${name}` : null].filter(Boolean).join('; ');
  return `${name} is already running, so ${flags} was not applied (an agent or slot attaches when a session starts). To add it now, ${how}.`;
}

export function runGoverned({ program = 'claude', name, args = [], resume = false, noTmux = false, force = false, bin, preattach }, over) {
  const d = defaults(over);
  const n = name || autoName(d.now());
  if (program === 'run') {
    if (!validateProgram(bin)) {
      d.write(`Refusing program "${bin}": use a plain command name (letters, digits, dot, underscore, plus, hyphen), no paths or shell characters.\n`);
      return 2;
    }
    const found = (d.which || whichSync)(bin, d.env.PATH);
    if (!found) {
      d.write(`${bin} was not found on PATH.\n`);
      return 1;
    }
  }
  const full = taggedName(program, n, bin);
  if (!validateName(n) || !validateName(full)) {
    d.write(`Invalid session name "${n}". Use 1-48 characters: letters, digits, dot, underscore, hyphen.\n`);
    return 2;
  }
  let alive = false;
  if (!noTmux && !d.env.TMUX) {
    const r = d.spawnSync('tmux', ['has-session', '-t', '=' + PREFIX + full], { stdio: 'ignore' });
    if (tmuxMissing(r)) {
      d.write(`tmux is not installed. Install it (apt install tmux / brew install tmux), or run without it: quox ${program === 'tui' ? 'tui --governed' : program === 'run' ? `wrap ${bin}` : program} --no-tmux\n`);
      return 1;
    }
    alive = r.status === 0;
    if (!alive && resume && program === 'claude') {
      const real = findSessionCI(d, PREFIX + full);
      if (real) {
        // Same conversation, different case: attach, never start a second Claude.
        if (preattach && (preattach.agent || preattach.slot)) d.write(`${notAppliedLine(n, preattach)}\n`); // AS-18
        const attach = `tmux attach -t ${real}`;
        if (!(d.isTTY ?? process.stdout.isTTY)) { d.write(`${n} is already running in tmux ${real}. Attach: ${attach}\n`); return 0; }
        let exitCmd = false;
        try { exitCmd = d.sessionExit() || false; } catch { exitCmd = false; }
        applyFooter(d.spawnSync, real, { exitCmd }); // AS-6: the way back, before the attach
        const a = d.spawnSync('tmux', ['attach-session', '-t', '=' + real], { stdio: 'inherit' }); // exact, never a prefix match
        return a && typeof a.status === 'number' ? a.status : 0;
      }
    }
  }
  if (!alive && resume && program === 'claude' && !force) {
    const [h] = findLiveHolders(d, n);
    if (h) {
      const where = h.tmux ? `tmux ${h.tmux}` : `not in tmux on ${h.tty}`;
      if (preattach && (preattach.agent || preattach.slot)) d.write(`${notAppliedLine(n, preattach)}\n`); // AS-18
      d.write(`${n} is already running (pid ${h.pid}, ${where}). ${h.tmux ? `Attach: tmux attach -t ${h.tmux}. ` : ''}To start a second copy anyway: --force.\n`);
      return 1;
    }
  }
  const plan = planLaunch({ name: n, args, env: d.env, alive, resume, noTmux, program, bin, preattach });
  // AS-18 (QUOXON 2026-11-18: `quox claude --resume X --as atlas` did not attach): the agent and slot attach only when a
  // session STARTS (the start hook reads QUOX_PREATTACH_*). Going back into a running one cannot apply them; say so
  // instead of dropping --as / --slot in silence.
  if (plan.mode === 'REATTACH' && preattach && (preattach.agent || preattach.slot)) d.write(`${notAppliedLine(n, preattach)}\n`);
  const shown = program === 'run' ? bin : program;
  d.write(renderIntro({ name: full, host: d.hostname(), mode: plan.mode, tmuxSession: plan.tmuxSession, note: plan.note, program: shown, preattach }, { color: d.color }));
  let cmd = plan.cmd;
  const viaTmux = cmd[0] === 'tmux';
  if (viaTmux) {
    const state = ensureHelpBinding(d);
    if (plan.mode !== 'REATTACH' && (state === 'cold' || program === 'claude')) {
      // Create the session detached, then attach. A Claude session always (AS-6: a session option, the way-back
      // footer, can only be set once the session exists, and it must be on screen from the first frame). Any program
      // when no tmux server is up yet (cold): the detached create brings the server up so the help key can be bound.
      const created = d.spawnSync('tmux', ['new-session', '-d', ...tmuxEnvArgs(preattachEnv(preattach)), '-s', plan.tmuxSession, '--', ...programCmd(program, args, bin)], { stdio: 'ignore' });
      if (created && created.status !== 0) {
        d.write('Could not start the tmux session.\n');
        return 1;
      }
      if (state === 'cold') ensureHelpBinding(d);
      cmd = ['tmux', 'attach-session', '-t', '=' + plan.tmuxSession]; // exact, never a prefix match
    }
  }
  if (program === 'claude' && (viaTmux || (d.env.TMUX && !noTmux))) {
    // AS-6: the way back stays on screen while inside, set before the attach on the exact =quox-NAME: target. Inside
    // tmux the program runs in place in the CURRENT session, so that session gets it, and only when it is itself a
    // quox-NAME session (VULCAN review). Best effort: never blocks the launch.
    const target = viaTmux ? plan.tmuxSession : currentTmuxSession(d);
    if (target && isQuoxSession(target)) {
      let exitCmd = false;
      try { exitCmd = d.sessionExit() || false; } catch { exitCmd = false; }
      applyFooter(d.spawnSync, target, { inTmux: Boolean(d.env.TMUX), exitCmd });
    }
  }
  if (viaTmux) {
    try {
      d.startHeartbeat({
        tmuxSession: plan.tmuxSession, backend: program === 'run' ? bin : program,
        agent: (preattach && preattach.agent) || null, slot: (preattach && preattach.slot) || null,
      });
    } catch { /* the index is best effort; never block the launch */ }
  }
  const [exe, ...exeArgs] = cmd;
  // Direct run (--no-tmux, or already inside tmux): the env rides the spawn.
  const r = d.spawnSync(exe, exeArgs, { stdio: 'inherit', ...(exe !== 'tmux' && plan.env ? { env: { ...d.env, ...plan.env } } : {}) });
  if (r && r.error) {
    d.write(`Could not run ${exe}: ${r.error.message || r.error.code}\n`);
    return 1;
  }
  return r && typeof r.status === 'number' ? r.status : 0;
}

/**
 * QUOXIDENTITY AS-3: start a governed claude DETACHED, whatever $TMUX says
 * (planLaunch runs in place inside tmux; this never does). One process per
 * name: a live tmux quox-NAME, or a claude already resuming NAME anywhere, is
 * reported as running and nothing starts; tmux itself refuses a duplicate
 * -s, so a lost race also ends as running, not as a second copy.
 * AS-5: args ['--resume', <sessionId>] with cwd (tmux -c) resumes a saved conversation in the directory it ran
 * in; holds lists more conversation keys (the session id) a live claude may already be resuming.
 * -> { status: 'started' | 'running' | 'failed', tmuxSession, pid? }
 */
export function startDetached({ name, agent = null, slot = null, args, cwd = null, holds = [] } = {}, over) {
  const d = defaults(over);
  const tmuxSession = PREFIX + name;
  if (!validateName(name)) return { status: 'failed', tmuxSession, reason: 'invalid name' };
  if (cwd != null && !(typeof cwd === 'string' && path.isAbsolute(cwd))) return { status: 'failed', tmuxSession, reason: 'the folder is not an absolute path' }; // VULCAN AS-5
  const has = () => {
    const r = d.spawnSync('tmux', ['has-session', '-t', '=' + tmuxSession], { stdio: 'ignore' });
    return { missing: tmuxMissing(r), alive: !!r && r.status === 0 };
  };
  const h0 = has();
  if (h0.missing) return { status: 'failed', tmuxSession, reason: 'tmux is not installed' };
  if (h0.alive) return { status: 'running', tmuxSession };
  for (const key of [name, ...holds]) {
    const [holder] = findLiveHolders(d, key);
    if (holder) return { status: 'running', tmuxSession: holder.tmux, pid: holder.pid };
  }
  const preattach = agent || slot ? { agent, slot, session: name } : null;
  const argv = args || ['-n', name];
  const at = cwd ? ['-c', String(cwd)] : [];
  const r = d.spawnSync('tmux', ['new-session', '-d', ...tmuxEnvArgs(preattachEnv(preattach)), '-s', tmuxSession, ...at, '--', ...programCmd('claude', argv)], { stdio: 'ignore' });
  if (!r || r.error || r.status !== 0) {
    if (has().alive) return { status: 'running', tmuxSession };
    return { status: 'failed', tmuxSession, reason: (r && r.error && r.error.message) || 'tmux new-session failed' };
  }
  ensureHelpBinding(d);
  // AS-6: the way back, always on screen in this session's own status bar (best effort, never blocks the start).
  let exitCmd = false;
  try { exitCmd = (typeof d.sessionExit === 'function' && d.sessionExit()) || false; } catch { exitCmd = false; }
  applyFooter(d.spawnSync, tmuxSession, { exitCmd });
  try {
    d.startHeartbeat({ tmuxSession, backend: 'claude', agent: agent || null, slot: slot || null });
  } catch { /* the index is best effort; never block the start */ }
  return { status: 'started', tmuxSession };
}

function listSessions(d) {
  const r = d.spawnSync('tmux', ['list-sessions', '-F', '#{session_name}\t#{session_created}\t#{session_attached}\t#{session_windows}'], { encoding: 'utf8' });
  if (tmuxMissing(r)) return null;
  return r.status === 0 ? parseSessions(r.stdout) : [];
}

/**
 * `quox sessions ls [--json] [--sort idle]`. AS-13: a LAST ACTIVE column (the last real tool call in the session's
 * Claude transcript, sessionLastActive.js), `--json` rows with last_active_at, `--sort idle` longest idle first.
 * d.lastActive([{ name }]) -> Map(lower-case name -> ISO | null); an injected spawnSync (tests) reads no real transcript
 * unless lastActive is injected too. A failed read is every row '-', never a failed list.
 */
export function runLs(over, { json = false, sort = null } = {}) {
  const d = defaults(over);
  if (sort != null && sort !== 'idle') {
    d.write(`--sort takes idle (longest idle first), got ${JSON.stringify(String(sort))}. Nothing was listed.\n`);
    return 2;
  }
  const s = listSessions(d);
  if (s === null) {
    d.write('tmux is not installed (apt install tmux / brew install tmux).\n');
    return 1;
  }
  if (!s.length) {
    d.write(json ? '[]\n' : 'No Quox sessions running. Start one with: quox claude (or quox codex, quox wrap <program>)\n');
    return 0;
  }
  const read = d.lastActive || (over && over.spawnSync ? () => new Map() : (list) => lastActiveFor(list));
  let last = new Map();
  try { last = read(s.map((x) => ({ name: x.name }))) || new Map(); } catch { last = new Map(); }
  const rows = s.map((x) => ({ ...x, last_active_at: last.get(String(x.name).toLowerCase()) ?? null }));
  if (sort === 'idle') rows.sort((a, b) => compareIdle(a.last_active_at, b.last_active_at));
  if (json) {
    d.write(JSON.stringify(rows.map((x) => ({ name: x.name, program: x.program, created: x.created.toISOString(), attached: x.attached, windows: x.windows, last_active_at: x.last_active_at })), null, 2) + '\n');
    return 0;
  }
  const now = d.now().getTime();
  const pad = (v, n) => String(v).padEnd(n);
  d.write(`${pad('NAME', 24)}${pad('PROGRAM', 12)}${pad('CREATED', 18)}${pad('ATTACHED', 10)}${pad('WINDOWS', 9)}LAST ACTIVE\n`);
  for (const x of rows) {
    const c = x.created.toISOString().slice(0, 16).replace('T', ' ');
    d.write(`${pad(x.name, 24)}${pad(x.program, 12)}${pad(c, 18)}${pad(x.attached ? 'yes' : 'no', 10)}${pad(x.windows, 9)}${lastActiveText(x.last_active_at, now)}\n`);
  }
  return 0;
}

export function runKill(name, over) {
  const d = defaults(over);
  if (!validateName(name)) {
    d.write(`Invalid session name "${name}".\n`);
    return 2;
  }
  const has = d.spawnSync('tmux', ['has-session', '-t', '=' + PREFIX + name], { stdio: 'ignore' });
  if (has.status !== 0) {
    d.write(`No such session: ${name}. See: quox sessions ls\n`);
    return 1;
  }
  const r = d.spawnSync('tmux', ['kill-session', '-t', PREFIX + name], { stdio: 'ignore' });
  d.write(r.status === 0 ? `Killed ${name}.\n` : `Failed to kill ${name}.\n`);
  return r.status === 0 ? 0 : 1;
}

export function runAttach(name, over) {
  const d = defaults(over);
  if (!validateName(name)) {
    d.write(`Invalid session name "${name}".\n`);
    return 2;
  }
  const has = d.spawnSync('tmux', ['has-session', '-t', '=' + PREFIX + name], { stdio: 'ignore' });
  if (tmuxMissing(has)) {
    d.write('tmux is not installed (apt install tmux / brew install tmux).\n');
    return 1;
  }
  if (has.status !== 0) {
    d.write(`No such session: ${name}. See: quox sessions ls\n`);
    return 1;
  }
  // AS-28 (quox#2016): inside tmux a popup with a nested attach, so the plain Ctrl-b d comes back here and the person's
  // own client is never moved; tmux older than 3.2 (or a popup that fails at once) falls back to switch-client.
  const version = d.env.TMUX ? (typeof d.tmuxVersion === 'function' ? (() => { try { return d.tmuxVersion() || null; } catch { return null; } })() : readTmuxVersion(d.spawnSync)) : null;
  const plan = attachHandover(PREFIX + name, d.env, { version });
  if (!plan) { d.write(`Invalid session name "${name}".\n`); return 2; }
  if (plan.notice) d.write(`${plan.notice}\n`);
  const t0 = Date.now();
  let r = d.spawnSync('tmux', plan.args, { stdio: 'inherit' }); // exact, never a prefix match
  if (plan.mode === 'popup' && plan.fallback && popupFailed(r, Date.now() - t0)) {
    d.write(`${plan.fallback.notice}\n`);
    r = d.spawnSync('tmux', plan.fallback.args, { stdio: 'inherit' });
  }
  return r && typeof r.status === 'number' ? r.status : 0;
}

/** `quox sessions help`: print the cheat sheet for the current (or given) session. */
export function runHelp({ wait = false } = {}, over) {
  const d = defaults(over);
  let name;
  if (d.env.TMUX) {
    const r = d.spawnSync('tmux', ['display-message', '-p', '#{session_name}'], { encoding: 'utf8' });
    const s = r && r.status === 0 ? String(r.stdout || '').trim() : '';
    if (s.startsWith(PREFIX) && validateName(s.slice(PREFIX.length))) name = s.slice(PREFIX.length);
  }
  d.write(renderHelp({ name }) + '\n');
  if (wait) {
    d.write('Press any key to close.\n');
    if (d.waitKey) d.waitKey();
    else if (process.stdin.isTTY) d.spawnSync('sh', ['-c', 'stty raw -echo; dd bs=1 count=1 >/dev/null 2>&1; stty sane'], { stdio: 'inherit' });
  }
  return 0;
}
