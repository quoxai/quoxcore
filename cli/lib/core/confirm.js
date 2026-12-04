/**
 * Shared non-TTY-safe destructive-action confirmation.
 *
 * fleet #398/#399: several commands (`prompt delete`, `tag delete`, etc.)
 * either lacked a --force/-y escape hatch entirely, or called inquirer
 * unconditionally when neither was set. On a non-interactive shell (no
 * stdin TTY — cron, CI, a piped script) inquirer throws
 * `Error: User force closed the prompt with 13 null` AND leaks
 * `Warning: Detected unsettled top-level await at cli/bin/quox.js:221`,
 * verified live on .131. Checking `process.stdin.isTTY` BEFORE importing
 * inquirer avoids both — fail fast with a clear message instead.
 */

/**
 * @param {import('commander').Command} program - root commander program (for global --yes)
 * @param {{ force?: boolean }} options - local command options (for --force)
 * @param {string} message - confirmation prompt text
 * @returns {Promise<boolean>}
 */
import { QuoxUserError } from './errors.js';

/**
 * Ask y/N, but treat a closed stdin (EOF) as "no answer" (resolves false)
 * instead of leaving the prompt pending, which Node reports as a leaked
 * "Detected unsettled top-level await" warning.
 */
async function askConfirm(message) {
  const { default: inquirer } = await import('inquirer');
  let onEnd;
  const eof = new Promise((resolve) => {
    onEnd = () => resolve(false);
    process.stdin.once('end', onEnd);
    process.stdin.once('close', onEnd);
  });
  try {
    const ans = await Promise.race([
      inquirer.prompt([{ type: 'confirm', name: 'confirm', message, default: false }]),
      eof,
    ]);
    return ans === false ? false : ans.confirm;
  } finally {
    process.stdin.off('end', onEnd);
    process.stdin.off('close', onEnd);
  }
}

/**
 * y/N for verbs that have their own non-interactive flag (e.g. `--i-accept`).
 * With no terminal it does not open a prompt: it throws a one-line
 * QuoxUserError naming the flag, exit code 2.
 * @param {string} message
 * @param {{ flag?: string, purpose?: string }} [opts]
 * @returns {Promise<boolean>}
 */
export async function confirmInteractive(message, { flag = '--yes', purpose = 'confirm' } = {}) {
  if (!process.stdin.isTTY) {
    throw new QuoxUserError(
      `No terminal to answer y/N here. Read the output above, then re-run with ${flag} to ${purpose}.`,
      { exitCode: 2, code: 'no_terminal' },
    );
  }
  return askConfirm(message);
}

export async function confirmDestructive(program, options, message) {
  if (options.force === true || program.opts().yes === true) {
    return true;
  }

  if (!process.stdin.isTTY) {
    throw new Error(`${message} — this needs confirmation; re-run with --force (or -y) in a non-interactive shell`);
  }

  return askConfirm(message);
}

/**
 * Ask for a typed line (e.g. the name of the object about to be deleted). EOF settles as null.
 * Callers check the terminal first; this never opens a prompt without one.
 * @param {string} message
 * @returns {Promise<string|null>}
 */
export async function askTyped(message) {
  const { default: inquirer } = await import('inquirer');
  let onEnd;
  const eof = new Promise((resolve) => {
    onEnd = () => resolve(null);
    process.stdin.once('end', onEnd);
    process.stdin.once('close', onEnd);
  });
  try {
    const ans = await Promise.race([inquirer.prompt([{ type: 'input', name: 'typed', message }]), eof]);
    return ans === null ? null : String(ans.typed ?? '');
  } finally {
    process.stdin.off('end', onEnd);
    process.stdin.off('close', onEnd);
  }
}
