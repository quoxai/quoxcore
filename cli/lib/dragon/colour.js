/**
 * How the companion art is coloured on screen. Pure.
 *
 * dragonlab writes every art cell as a truecolor escape (38;2;r;g;b, vendor/quox-dragon/qart.js cellsToAnsi) and the owner's terminals
 * draw that correctly, but they report TERM=xterm-256color or tmux-256color with no COLORTERM, so chalk runs at level 2 and Ink turned
 * each rgb() cell into the nearest of 256 colours (owner 2026-11-11: "colours are wrong"). A 256color TERM is what nearly every modern
 * terminal reports whatever it can draw, and COLORTERM rarely survives ssh or tmux, so for the art the absence of COLORTERM is not
 * evidence the terminal can't do truecolor. The rest of the TUI keeps Ink's detected level.
 *
 *   'truecolor'  the art rows are ready-made 38;2 strings (exactly qart's), bypassing Ink's downgrade
 *   '256'        a terminal known to garble 38;2 (Apple Terminal before it sets COLORTERM): Ink's own downgrade, as before
 *   'basic'      no 256color in TERM (the Linux console, plain xterm/screen): Ink's detected level, as before
 *   'mono'       NO_COLOR (any value, https://no-color.org) or FORCE_COLOR=0: no colour codes at all
 */
export function artColour(env = process.env) {
  if ('NO_COLOR' in env) return 'mono';
  const force = String(env.FORCE_COLOR ?? '').trim().toLowerCase();
  if (force === '0' || force === 'false') return 'mono';
  if (force === '3' || /truecolor|24bit/i.test(env.COLORTERM || '')) return 'truecolor';
  if (env.TERM_PROGRAM === 'Apple_Terminal') return '256';
  const term = String(env.TERM || '');
  if (/256col|direct|truecolor|kitty|alacritty|ghostty|wezterm|foot/i.test(term)) return 'truecolor';
  if (env.WT_SESSION || Number(env.VTE_VERSION) >= 3600) return 'truecolor';
  return 'basic';
}
