/**
 * quox ext add|remove|list <pkg>
 *
 * The listing behind quoxon's extension host (cli/lib/quoxon/extensions.js, contract EXTENSIONS.md). It edits
 * ~/.quox/extensions.json only; it does not install npm packages (npm i -g <pkg> does that). Nothing loads unless
 * it is both installed and listed.
 */
import { readExtList, extAdd, extRemove, extListPath } from '../quoxon/extensions.js';

export function registerExtCommands(program) {
  const ext = program.command('ext').description('Optional quoxon extensions: list, add or remove one (npm i -g <pkg> installs it)');
  const out = (r) => { console.log(r.text); if (!r.ok) process.exitCode = 1; };
  ext.command('list').description('Extensions listed in ~/.quox/extensions.json')
    .option('--json', 'print as JSON')
    .action((opts) => {
      const list = readExtList();
      if (opts.json || program.opts().output === 'json') { console.log(JSON.stringify({ file: extListPath(), extensions: list }, null, 2)); return; }
      if (!list.length) { console.log('No extensions listed. quox ext add <pkg>'); return; }
      for (const x of list) console.log(`${x.name}  ${x.enabled ? 'on' : 'off'}`);
    });
  ext.command('add').description('List an extension so quoxon loads it once installed').argument('<pkg>').action((pkg) => out(extAdd(pkg)));
  ext.command('remove').description('Stop listing an extension').argument('<pkg>').action((pkg) => out(extRemove(pkg)));
}
