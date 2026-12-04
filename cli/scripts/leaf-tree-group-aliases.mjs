// quox#1998: commander aliases on GROUPS (`signal proposals` .alias('ideas')) are real CLI paths
// (`quox signal ideas list` runs `quox signal proposals list`), but a leaf only carries its own
// aliases. This walks a commander program and records each group alias as its full aliased path
// -> the canonical group path, both expressed under the canonical parent, so the collector's
// quox_cli can resolve the alias one word at a time. Only what the CLI defines; nothing guessed.
export function collectGroupAliases(program) {
  const out = {};
  const walk = (cmd, path) => {
    for (const sub of cmd.commands) {
      if (sub.name() === 'help') continue;
      const p = [...path, sub.name()];
      if (sub.commands.length > 0) {
        for (const a of sub.aliases()) out[[...path, a].join(' ')] = p.join(' ');
        walk(sub, p);
      }
    }
  };
  walk(program, []);
  const sorted = {};
  for (const k of Object.keys(out).sort()) sorted[k] = out[k];
  return sorted;
}
