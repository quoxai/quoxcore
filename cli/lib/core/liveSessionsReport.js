/**
 * DEVSUITE phase 19: gather this host's tmux sessions into the payload for
 * POST /api/v1/live-sessions/report. Pure parse/map functions take injected
 * tmux output and held-slots JSON so they unit-test without tmux.
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

export const TMUX_FORMAT = '#{session_name}\t#{session_created}\t#{session_attached}\t#{pane_current_command}\t#{pane_pid}\t#{session_activity}';

const AGENT_PROGRAMS = new Set(['claude', 'codex']);

/** Parse `tmux list-panes -a -F TMUX_FORMAT` output; one entry per session (first pane wins). */
export function parseTmuxPanes(out) {
  const seen = new Map();
  for (const line of String(out || '').split('\n')) {
    const c = line.split('\t');
    if (c.length < 5 || !c[0]) continue;
    if (seen.has(c[0])) continue;
    const created = Number(c[1]);
    const pid = Number.parseInt(c[4], 10);
    const activity = Number(c[5]);
    seen.set(c[0], {
      name: c[0],
      tmux: true,
      attached: Number(c[2]) > 0,
      program: c[3] || null,
      pid: Number.isInteger(pid) ? pid : null,
      started_at: Number.isFinite(created) && created > 0 ? new Date(created * 1000).toISOString() : null,
      last_active: Number.isFinite(activity) && activity > 0 ? new Date(activity * 1000).toISOString() : null,
    });
  }
  return [...seen.values()];
}

/** held-slots.json is { slotName: { session, pid, ... } }; return { holderSession: { slot, pid } }. */
export function slotsBySession(held) {
  const map = {};
  if (!held || typeof held !== 'object') return map;
  for (const [slot, e] of Object.entries(held)) {
    if (e && typeof e.session === 'string' && e.session && !(e.session in map)) {
      map[e.session] = { slot, pid: Number.isInteger(e.pid) ? e.pid : null };
    }
  }
  return map;
}

/**
 * Attach kits live at ~/.quox/attach/sessions/claude-<pid>/<agentId>/, where
 * <pid> is the claude process the slot entry records. Read ONLY the agent dir
 * name and the plain `splinter` label file (e.g. "S2 1"); never the token.
 */
export function readAttachSafe(pid, base = join(homedir(), '.quox', 'attach', 'sessions')) {
  if (!Number.isInteger(pid)) return null;
  try {
    const dir = join(base, `claude-${pid}`);
    if (!existsSync(dir)) return null;
    const agent = readdirSync(dir).find((d) => /^[a-z0-9_-]{1,40}$/.test(d));
    if (!agent) return null;
    let splinter = null;
    const sp = join(dir, agent, 'splinter');
    if (existsSync(sp)) {
      const m = /^(S\d{1,3})\b/.exec(readFileSync(sp, 'utf-8').trim());
      if (m) splinter = m[1];
    }
    return { agent, splinter };
  } catch {
    return null;
  }
}

/** A Claude session id as `claude agents --json` prints it (a UUID). Anything else is never reported. */
export const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * QUOXIDENTITY AS-2: the Claude session UUID (`claude agents --json` sessionId) for one tmux session. Matched by
 * pane pid first (the pane runs claude directly, so its pid IS the claude pid), then, only for a tmux session named
 * quox-NAME, by a unique case-insensitive NAME. null when nothing matches, the session is not quox-*, the name is
 * ambiguous, or the id is not UUID-shaped.
 */
export function nativeSessionIdFor(native, { pid, name } = {}) {
  const list = Array.isArray(native) ? native.filter((n) => n && typeof n === 'object') : [];
  const ok = (n) => (n && typeof n.sessionId === 'string' && SESSION_UUID_RE.test(n.sessionId) ? n.sessionId.toLowerCase() : null);
  if (Number.isInteger(pid)) {
    const byPid = list.find((n) => n.pid === pid);
    if (byPid) return ok(byPid);
  }
  // The name fallback is only for quox-NAME tmux sessions: a plain session (say `work`) never gets an id by name.
  const raw = String(name || '');
  if (!raw.startsWith('quox-')) return null;
  const want = raw.slice('quox-'.length).toLowerCase();
  if (!want) return null;
  const hits = list.filter((n) => typeof n.name === 'string' && n.name.toLowerCase() === want);
  return hits.length === 1 ? ok(hits[0]) : null;
}

export function buildReport({ tmuxOut, held, env = {}, host, attachLookup = readAttachSafe, native = [], procInfo = null }) {
  const bySession = slotsBySession(held);
  const sessions = parseTmuxPanes(tmuxOut).slice(0, 50).map((s) => {
    // `quox claude --resume NAME` runs NAME in tmux session quox-NAME, while
    // the slot entry records the bare NAME.
    const bare = s.name.replace(/^quox-/, '');
    const hit = bySession[s.name] || bySession[bare] || null;
    const { last_active: lastActive, ...rest } = s;
    const out = { ...rest, slot: hit ? hit.slot : null };
    const att = hit ? attachLookup(hit.pid) : null;
    if (att) {
      out.agent = att.agent;
      if (att.splinter) out.splinter = att.splinter;
    }
    // No stream from env: QUOX_STREAM goes stale in inherited shells (house
    // rule, and it mislabelled VULCAN as QUOX-SECURITY on the first live run).
    // The column stays for a reliable source later (slot or attach metadata).
    // last_active (tmux session_activity) feeds the J1 index's working/resting state.
    out.meta = { agent_program: AGENT_PROGRAMS.has(s.program), ...(lastActive ? { last_active: lastActive } : {}) };
    // AS-2: the Claude session UUID, only when `claude agents --json` knows this session.
    const sid = nativeSessionIdFor(native, { pid: s.pid, name: s.name });
    if (sid) out.backend_session_id = sid;
    // AS-18: the folder and model the pane's claude runs with, for the durable restore record (never guessed).
    if (procInfo && out.meta.agent_program) {
      let info = null;
      try { info = procInfo(s.pid); } catch { info = null; }
      if (info && info.cwd) out.cwd = info.cwd;
      if (info && info.model) out.model = info.model;
    }
    return out;
  });
  return { host: host || hostname(), sessions };
}

export function readHeldSlotsSafe(path = join(homedir(), '.quox', 'held-slots.json')) {
  try {
    if (!existsSync(path)) return {};
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return {};
  }
}

/**
 * Live gather. Returns null when tmux is missing; an empty server yields an empty list.
 * native() reads `claude agents --json` (the caller passes sessionResolve.readNative); best effort, a throw is no data.
 */
export function gatherReport({ spawn = spawnSync, env = process.env, held = readHeldSlotsSafe(), native = () => [], procInfo = null } = {}) {
  const r = spawn('tmux', ['list-panes', '-a', '-F', TMUX_FORMAT], { encoding: 'utf8' });
  if (r.error) return null;
  let nat = [];
  try { nat = native() || []; } catch { nat = []; }
  return buildReport({ tmuxOut: r.status === 0 ? r.stdout : '', held, env, native: nat, procInfo });
}
