// `quox shortcut add|remove`: a short command (default `q`) for quox. Local only; never shadows an existing command.
import chalk from 'chalk';
import { createInterface } from 'node:readline/promises';
import { addShortcut, removeShortcut, DEFAULT_NAME } from '../core/shortcut.js';
import { askText } from '../quoxon/ask.js';

async function askYes(line) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await rl.question(`${line} `)).trim()); } finally { rl.close(); }
}

export function registerShortcutCommand(program, ctx = {}) {
  const d = ctx.shortcutDeps || {};
  const out = d.log || ((l) => console.log(l));
  const sc = program.command('shortcut')
    .description('A short command for quox, like q (add / remove); refuses if the name already runs something else, never uses sudo');
  sc.command('add')
    .description('Make a "q" command that runs quox: a symlink in a directory you own that is on PATH. Refuses (and says what it found) if q already resolves to something else on PATH; never shadows an existing command, no sudo, no shell rc edits. Safe to repeat.')
    .option('--name <name>', 'the short command name', DEFAULT_NAME)
    .option('-y, --yes', 'create without asking (needed in a non-interactive shell)')
    .action(async (o) => {
      const name = o.name || DEFAULT_NAME;
      const yes = o.yes || program.opts().yes;
      if (!yes) {
        const tty = d.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
        if (!tty) { out('Not created: this needs a yes. Re-run with quox shortcut add --yes in a non-interactive shell.'); process.exitCode = 1; return; }
        if (!(await (d.ask || askYes)(askText(`Make \`${name}\` run quox?`, { keys: 'y/N' })))) { out('Not created. Nothing was changed.'); return; }
      }
      const r = (d.add || addShortcut)({ name, ...(d.opts || {}) });
      out(r.ok ? chalk.green(`✔ ${r.message}`) : chalk.red(`✖ ${r.message}`));
      if (!r.ok) process.exitCode = 1;
    });
  sc.command('remove')
    .description('Remove the short command, only if it is a link to this quox (anything else named q is left alone)')
    .option('--name <name>', 'the short command name', DEFAULT_NAME)
    .action(async (o) => {
      const r = (d.remove || removeShortcut)({ name: o.name || DEFAULT_NAME, ...(d.opts || {}) });
      out(r.ok ? r.message : chalk.red(`✖ ${r.message}`));
      if (!r.ok) process.exitCode = 1;
    });
}
