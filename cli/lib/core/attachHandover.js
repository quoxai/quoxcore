/**
 * AS-28 (quox#2016, owner): going into a session from inside tmux must bring the person back to exactly where they
 * were when they press the plain Ctrl-b d, and never move, end or detach anything else.
 *
 * Evidence (private-socket repro, tmux 3.4): `switch-client -t =quox-T` returns in about 19ms and moves the person's
 * WHOLE client to quox-T; Ctrl-b d there then detaches that client from tmux altogether (clients=[] afterwards), so
 * the caller, still running in the original session, is left behind and the person drops out of tmux. A full-size
 * `display-popup -E` running a second `tmux attach-session` (TMUX unset, the same server named with -S) blocks until
 * the person leaves; Ctrl-b d detaches only the popup's own client, the popup closes, and the person is back in the
 * pane they came from with their own client untouched.
 *
 * display-popup needs tmux 3.2 or later. Older tmux (or a popup that fails at once) falls back to switch-client, and
 * the person is told the key that returns them (Ctrl-b L) in one plain line first, so nothing gets worse there.
 */

/** A popup that ends non-zero this fast never showed the session: it failed (old tmux, no client), so fall back. */
export const POPUP_FAIL_MS = 2000;

/** The one plain line said before a switch-client fallback. */
export const SWITCH_NOTICE = 'Ctrl-b L returns here (Ctrl-b d would take this terminal out of tmux altogether).';

/** Only a plain absolute socket path is ever put in the popup's command line. */
const SOCKET_PATH = /^\/[A-Za-z0-9_.\/-]{1,200}$/;
/** Only sessions named exactly quox-NAME, NAME letters, digits, dot, underscore, hyphen (no quote, no tmux target syntax). */
const TARGET = /^quox-[A-Za-z0-9._-]{1,64}$/;

/** `tmux 3.4` / `tmux 3.2a` / `tmux next-3.5` -> { major, minor }; anything else (`tmux master`, null) -> null. */
export function parseTmuxVersion(text) {
  const m = /(\d+)\.(\d+)/.exec(String(text || ''));
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/** Can this tmux show a popup? Unknown is tried (the fast-failure fallback covers it); known older than 3.2 is not. */
export function popupSupported(version) {
  const v = typeof version === 'string' || version == null ? parseTmuxVersion(version) : version;
  if (!v) return true;
  return v.major > 3 || (v.major === 3 && v.minor >= 2);
}

/** The socket of the tmux server this client is in ($TMUX is `socket,pid,session`), or null when unsafe or absent. */
export function tmuxSocketOf(env = process.env) {
  const raw = String((env && env.TMUX) || '');
  if (!raw) return null;
  const sock = raw.split(',')[0];
  return SOCKET_PATH.test(sock) ? sock : null;
}

/** `tmux -V` through the given spawnSync, or null. Never throws. */
export function readTmuxVersion(spawnSync) {
  if (typeof spawnSync !== 'function') return null;
  try {
    const r = spawnSync('tmux', ['-V'], { encoding: 'utf8' });
    return r && !r.error && r.status === 0 && r.stdout ? String(r.stdout).trim() : null;
  } catch { return null; }
}

/**
 * The hand-over argv (after `tmux`) for going into tmuxSession (exactly quox-NAME).
 * -> { mode: 'attach' | 'popup' | 'switch', args, notice, fallback } or null for an unsafe target.
 *   attach: outside tmux, plain attach-session (Ctrl-b d returns).
 *   popup: inside tmux, a full-size popup running a nested attach on the SAME server (-S, explicit); Ctrl-b d returns.
 *     fallback = { args, notice } (switch-client) for when the popup fails at once.
 *   switch: inside tmux where no popup can be shown (tmux older than 3.2, or a socket path not safe to name);
 *     notice is the line to say first.
 * Never `-d` anywhere: no other client is ever detached.
 */
export function attachHandover(tmuxSession, env = process.env, { version = null } = {}) {
  if (!TARGET.test(String(tmuxSession || ''))) return null;
  const target = '=' + tmuxSession;
  const switchArgs = ['switch-client', '-t', target];
  if (!(env && env.TMUX)) return { mode: 'attach', args: ['attach-session', '-t', target], notice: null, fallback: null };
  const sock = tmuxSocketOf(env);
  if (!sock || !popupSupported(version)) return { mode: 'switch', args: switchArgs, notice: SWITCH_NOTICE, fallback: null };
  const inner = `env -u TMUX tmux -S '${sock}' attach-session -t '${target}'`; // both parts checked above: no quote can appear
  return {
    mode: 'popup',
    args: ['display-popup', '-E', '-w', '100%', '-h', '100%', inner],
    notice: null,
    fallback: { args: switchArgs, notice: SWITCH_NOTICE },
  };
}

/** Did a popup hand-over fail before the person ever saw the session? (a spawn result plus how long it took) */
export function popupFailed(r, ms) {
  if (!r) return true;
  if (r.error) return true;
  return r.status !== 0 && Number(ms) < POPUP_FAIL_MS;
}
