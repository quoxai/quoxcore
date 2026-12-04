/** The restart countdown line, fitted to the width: full text when it fits, shorter forms below, never wrapped. */
export function countdownLine(secs, cols, { waiting = false } = {}) {
  const room = Math.max(20, (cols || 80) - 4); // paddingLeft 2 plus a margin
  if (waiting) { // the countdown is over but the Quox server is down (a land is redeploying it): hold the restart until it answers
    const w = [
      '↻ New version ready, waiting for Quox server to come back before restarting · Esc to stay · Enter to restart now',
      '↻ Waiting for Quox server to come back before restarting · Esc stay · Enter now',
      '↻ Waiting for Quox server before restarting · Esc stay',
      '↻ Waiting for Quox server · Esc stay',
    ];
    return w.find(f => f.length <= room) || w[w.length - 1];
  }
  const forms = [
    `↻ New version ready. Restarting in ${secs}s · Esc to stay on this version · Enter to restart now`,
    `↻ New version · restarting in ${secs}s · Esc stay · Enter now`,
    `↻ Restarting in ${secs}s · Esc stay · Enter now`,
    `↻ Restart in ${secs}s · Esc stay`,
  ];
  return forms.find(f => f.length <= room) || forms[forms.length - 1];
}
