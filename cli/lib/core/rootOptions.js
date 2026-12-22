/**
 * The root `quox` program's global options, in one place so the binary
 * (bin/quox.js) and the safety-flag test (test/safetyFlagsReachLeaf.test.js)
 * build the SAME root. A test that re-typed this list would pass against a
 * root the binary does not have.
 */
import { Help, Option } from 'commander';
import { mergeShadowedGlobals, assertDryRunHonoured } from './global-flags.js';

// quox#772: `--as <agent>` is folded into QUOX_AS and stripped from argv by
// bin/quox.js (extractActingAs) BEFORE commander parses. It is listed in the
// root help only, never declared with .option(): commander binds a root
// option wherever it appears, so a declared root --as would steal the value
// from commands that own their own (linkedin's requiredOption --as, the
// claude/sessions --as, lucid goals add --as <kind>).
const ACTING_AS_HELP = new Option('--as <agent>', 'act as a registry agent (same as QUOX_AS)');

export function applyRootOptions(program) {
  return program
    .option('-o, --output <format>', 'output format: table, json, csv, quiet', 'table')
    .option('--json', 'shorthand for --output json')
    .option('-q, --quiet', 'suppress output, show IDs only')
    .option('--org <slug|id>', 'override active organization (slug, name or ID; must match your session org)')
    .option('-p, --profile <name>', 'use a specific config profile')
    .option('--no-color', 'disable colored output')
    .option('-v, --verbose', 'show detailed output')
    .option('--debug', 'show HTTP request/response details')
    .option('--dry-run', 'show what would happen without executing')
    .option('-y, --yes', 'skip confirmation prompts')
    .option('--insecure', 'allow self-signed SSL certificates')
    .configureHelp({
      visibleOptions(cmd) {
        const opts = Help.prototype.visibleOptions.call(this, cmd);
        if (cmd !== program) return opts;
        const helpAt = opts.findIndex((o) => o.long === '--help');
        opts.splice(helpAt < 0 ? opts.length : helpAt, 0, ACTING_AS_HELP);
        return opts;
      },
    });
}

/**
 * The flag-delivery hooks every invocation needs, in order:
 *  1. a value typed on the root or on a parent group reaches the leaf that
 *     declared the same option (commander binds it to the first command that
 *     knows it, so the leaf would otherwise read undefined or its default);
 *  2. a --dry-run the leaf cannot honour is refused before anything runs.
 */
export function installFlagDeliveryHooks(program) {
  program.hook('preAction', (thisCommand, actionCommand) => {
    mergeShadowedGlobals(thisCommand, actionCommand);
  });
  program.hook('preAction', (thisCommand, actionCommand) => {
    assertDryRunHonoured(thisCommand, actionCommand);
  });
  return program;
}
