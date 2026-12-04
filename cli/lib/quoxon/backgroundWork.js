// Does a shell command start detached work? Then the approver's "it ran fine" only covers the launch. Pure: text in, boolean out.
// Quote-aware: '&' inside quotes, '&&', redirects (2>&1, >&2, &>f), '|&', a backslash-escaped '\&' and '# comments' are not background.

export const BACKGROUND_NOTE = 'starts background work: the result you see is only the launch, not the outcome';

const WRAPPERS = new Set(['sudo', 'env', 'command', 'exec', 'time', 'nice', 'ionice', 'doas', 'stdbuf', 'timeout']);
const DETACHERS = new Set(['nohup', 'setsid', 'disown', 'at', 'batch']);

/** One command's words (quotes removed) -> true when its command word detaches. */
function segmentDetaches(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; } // FOO=1 cmd
    if (WRAPPERS.has(w)) { i++; while (i < words.length && /^-/.test(words[i])) i++; continue; }
    break;
  }
  const cmd = (words[i] || '').replace(/^.*\//, '');
  const rest = words.slice(i + 1);
  if (DETACHERS.has(cmd)) return true;
  if (cmd === 'systemd-run') return !rest.some(a => /^(--wait|--pipe|--pty|--scope|--shell|-P|-t|-S)$/.test(a)); // these wait for the unit; plain systemd-run returns at once
  if (cmd === 'screen') return rest.some(a => /^-[A-Za-z]*d[A-Za-z]*m?[A-Za-z]*$/.test(a) && /^-[A-Za-z]+$/.test(a) && (/d/.test(a)) && (/m/.test(a) || rest.includes('-m'))); // screen -d -m / -dm / -dmS
  if (cmd === 'tmux') return /^(new|new-session)$/.test(rest[0] || '') && rest.slice(1).some(a => /^-[A-Za-z]*d[A-Za-z]*$/.test(a));
  if (cmd === 'docker') {
    const sub = rest.filter(a => !/^-/.test(a));
    if (sub[0] === 'run') return rest.some(a => a === '--detach' || /^-[A-Za-z]*d[A-Za-z]*$/.test(a));
    if (sub[0] === 'compose' && rest.includes('up')) return rest.some(a => a === '--detach' || /^-[A-Za-z]*d[A-Za-z]*$/.test(a));
    return false;
  }
  if (cmd === 'docker-compose') return rest[0] === 'up' && rest.some(a => a === '--detach' || /^-[A-Za-z]*d[A-Za-z]*$/.test(a));
  if (cmd === 'systemctl') return rest.includes('--no-block') && rest.some(a => /^(start|restart|reload|try-restart|reload-or-restart|stop|isolate)$/.test(a));
  return false;
}

export function startsBackgroundWork(text) {
  const s = typeof text === 'string' ? text : '';
  if (!s) return false;
  let words = []; let cur = null; let q = null; let found = false;
  const endWord = () => { if (cur !== null) { words.push(cur); cur = null; } };
  const endSeg = () => { endWord(); if (words.length && segmentDetaches(words)) found = true; words = []; };
  for (let i = 0; i < s.length && !found; i++) {
    const ch = s[i];
    if (q) { if (ch === q) q = null; else if (q === '"' && ch === '\\' && i + 1 < s.length) { cur += s[++i]; } else cur += ch; continue; }
    if (ch === '\\') { cur = (cur ?? '') + (s[++i] ?? ''); continue; }
    if (ch === "'" || ch === '"') { q = ch; cur = cur ?? ''; continue; }
    if (ch === '#' && cur === null) { while (i < s.length && s[i] !== '\n') i++; endSeg(); continue; }
    if (/\s/.test(ch)) { if (ch === '\n') endSeg(); else endWord(); continue; }
    if (ch === '&') {
      if (s[i + 1] === '&') { endSeg(); i++; continue; }
      const prev = s[i - 1];
      if (s[i + 1] === '>' || prev === '>' || prev === '<' || prev === '|') { cur = (cur ?? '') + ch; continue; } // &>f, 2>&1, <&3, |&
      endSeg(); found = true; break; // a lone '&' detaches the command before it
    }
    if (ch === ';' || ch === '|' || ch === '(' || ch === ')' || ch === '{' || ch === '}') { endSeg(); continue; }
    cur = (cur ?? '') + ch;
  }
  if (!found) endSeg();
  return found;
}
