/**
 * QUOXON restore (owner 2026-11-16): `/restore` in Quoxon. The same engine as `quox sessions restore`
 * (core/sessionRestore.js); this module only parses the words, refuses an agent window, and turns the engine's
 * output into transcript lines. Bare `/restore` shows the plan (a read); `/restore go [flags]` starts the rows,
 * typing it is the person's consent (as /broadcast). The nudge is the one line a window shows at start when the
 * box booted recently and sessions that were running are off.
 */
import { runRestore, restoreDefaults, gatherRestore, cleanText } from '../../core/sessionRestore.js';
import { gatherLocal } from '../../core/sessionResolve.js';
import { formatAge } from '../../core/claudeLs.js';
import { loadCore, saveCore, addCore, removeCore, suggestCore, coreLines } from '../../core/restoreCore.js';
import { loadBundledAssistantsRoster } from '../../core/agentAlias.js';
import { RESUMABLE_NAME } from '../../core/savedConversations.js';

export const RESTORE_USAGE = 'Usage: /restore  (show what was running)  ·  /restore go [NAMES... | --all] [--only a,b] [--skip x] [--fresh x] [--resume x] [--last]  ·  /restore core [add NAME [agent] | remove NAME | suggest | dismiss]';
export const NUDGE_WITHIN_S = 2 * 3600;
const FLAG_KEYS = { '--only': 'only', '--skip': 'exclude', '--fresh': 'fresh', '--resume': 'resume' };

/** `/restore ...` words -> { go, flags, error }. */
export function parseRestoreArgs(restArg) {
  const w = String(restArg || '').trim().split(/\s+/).filter(Boolean);
  const out = { go: false, flags: {}, error: null };
  for (let i = 0; i < w.length; i++) {
    const t = w[i];
    if (i === 0 && (t === 'go' || t === 'yes' || t === 'start')) { out.go = true; continue; }
    if (t === '--last') { out.flags.last = true; continue; }
    if (t === '--all') { out.flags.all = true; continue; } // AS-18, as `quox sessions restore --all`
    if (!t.startsWith('-') && RESUMABLE_NAME.test(t) && !(i === 0 && /^(core)$/.test(t))) { (out.flags.names ||= []).push(t); continue; } // AS-18: names, as the verb
    if (FLAG_KEYS[t]) {
      const v = w[i + 1];
      if (!v || v.startsWith('--')) { out.error = `${t} needs names (comma separated).`; return out; }
      const k = FLAG_KEYS[t];
      out.flags[k] = out.flags[k] ? `${out.flags[k]},${v}` : v;
      i++;
      continue;
    }
    out.error = `Unknown word "${cleanText(t)}". ${RESTORE_USAGE}`;
    return out;
  }
  return out;
}

export const restoreRefusal = 'Not done: this window is signed in as an agent, and only a person can restore sessions. Switch to your own login (/profile) or run quox restore in your own terminal. /restore alone (the plan) still works.';

export const RESTORE_HINT = 'Start the ✔ rows: /restore go  ·  shape it: /restore go --only a,b --fresh x --skip y  ·  same as last time: /restore go --last';

/**
 * Run /restore. say(text, tone) prints a line. deps: injected engine deps (tests); the real box otherwise.
 * -> exit code of the engine (or 2 for a parse error / 1 refused).
 */
export async function restoreCmd(restArg, { agentLogin = false, say, deps = {} } = {}) {
  const w = String(restArg || '').trim().split(/\s+/).filter(Boolean);
  if (w[0] === 'core') return coreCmd(w.slice(1), { agentLogin, say, deps });
  const p = parseRestoreArgs(restArg);
  if (p.error) { say(p.error, 'warn'); return 2; }
  if (p.go && agentLogin) { say(restoreRefusal, 'warn'); return 1; }
  let buf = ''; let all = '';
  const write = (s) => {
    buf += String(s); all += String(s);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = cleanText(buf.slice(0, i));
      buf = buf.slice(i + 1);
      say(line, /failed|✖/.test(line) ? 'warn' : /^Ⓠ/.test(line) ? 'accent' : 'plain');
    }
  };
  // The window has no tick boxes yet: it is never a TTY to the engine, so it takes the flags (and `go` as the yes).
  const d = restoreDefaults({ ...deps, write, isTTY: false, agentLogin: { agent: false } });
  const code = await runRestore(p.go ? { yes: true, ...p.flags } : { dryRun: true, ...p.flags }, d);
  if (buf) write('\n');
  if (!p.go && code === 0 && !/Nothing to restore/.test(all)) say(RESTORE_HINT, 'dim');
  return code;
}

/**
 * The start-of-window nudge. No core set yet (never set up): the offer to set one up. Else
 * `dev01 restarted 25m ago · 21 sessions were running · /restore`, or null (booted long
 * ago, or nothing to bring back). Cheap: tmux only (no `claude agents`), no collector call.
 */
export async function restoreNudge({ uptimeSec, host, deps = {} } = {}) {
  // Owner 2026-11-16 20:23Z: a person who never set up a core set is asked, whenever the window starts.
  const core = loadCore({ fs: deps.fs, path: deps.corePath });
  if (!core.exists) return 'No core sessions set up · set up your core agents? /restore core suggest  (/restore core dismiss: not now)';
  if (!(uptimeSec >= 0) || uptimeSec > NUDGE_WITHIN_S) return null;
  const d = restoreDefaults({ local: () => gatherLocal({ native: () => [] }), resumeBytes: () => null, core: () => core.sessions, ...deps, fetchIndex: null });
  let plan;
  try { ({ plan } = await gatherRestore({}, d)); } catch { return null; }
  const n = plan.rows.filter((r) => r.kind !== 'slot').length;
  if (!n) return null;
  return `${cleanText(host || d.host)} restarted ${formatAge(uptimeSec)} ago · ${n} session${n === 1 ? ' was' : 's were'} running · /restore`;
}

/**
 * `/restore core [add NAME [agent] | remove NAME | suggest | dismiss]`: the core set (core/restoreCore.js). dismiss
 * saves an empty set, which stops the start nudge. Editing is a person's act; an agent window may list.
 */
export function coreCmd(words, { agentLogin = false, say, deps = {} } = {}) {
  const io = { fs: deps.fs, path: deps.corePath };
  const roster = deps.roster || loadBundledAssistantsRoster();
  const core = loadCore(io);
  const act = String(words[0] || 'list').toLowerCase();
  if (act === 'list') {
    const live = new Set((deps.live ? deps.live() : gatherLocal({ native: () => [] }).sessions.map((x) => x.name)).map((n) => String(n).toLowerCase()));
    for (const l of coreLines(core, { live, roster })) say(cleanText(l).replace(/quox sessions core /g, '/restore core ').replace(/quox restore/g, '/restore go'), 'plain');
    return 0;
  }
  if (act === 'suggest') {
    const s = suggestCore(core.sessions, roster);
    if (!s.length) { say('No more suggestions: every agent is in your core set.', 'plain'); return 0; }
    for (const e of s) say(`  ${e.name.padEnd(20)} agent ${e.agent} · slot ${e.slot}   /restore core add ${e.name} ${e.agent}`, 'plain');
    return 0;
  }
  if (!['add', 'remove', 'rm', 'dismiss'].includes(act)) { say(RESTORE_USAGE, 'warn'); return 2; }
  if (agentLogin) { say('Not done: this window is signed in as an agent, and only a person sets their core sessions. Switch to your own login (/profile).', 'warn'); return 1; }
  if (act === 'dismiss') { saveCore(core.sessions, io); say(core.sessions.length ? 'Kept your core set.' : 'OK: no core sessions. /restore core add NAME sets one up any time.', 'plain'); return 0; }
  const r = act === 'add' ? addCore(core.sessions, words[1], words[2] || null) : removeCore(core.sessions, words[1]);
  if (!r.ok) { say(cleanText(r.line), 'warn'); return 2; }
  saveCore(r.sessions, io);
  say(r.line, 'ok');
  return 0;
}
