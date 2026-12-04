/**
 * PTY liveness tracking (quox#1838).
 *
 * node-pty keeps shell.pid set after the process exits, so `if (shell.pid)`
 * cannot tell a live PTY from a dead one. Record the exit instead.
 * Call trackPtyExit after spawn and again after any removeAllListeners('exit').
 */
const exited = new WeakSet();

function trackPtyExit(shell) {
  shell.onExit(() => { exited.add(shell); });
}

function isPtyAlive(shell) {
  return Boolean(shell && shell.pid) && !exited.has(shell);
}

module.exports = { trackPtyExit, isPtyAlive };
