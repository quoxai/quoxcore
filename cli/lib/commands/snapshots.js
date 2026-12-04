/**
 * `quox snapshots doctor|profiles`: QUOXON chatgen-doctor / chatgen-config-profile-list. Reads back YOUR last
 * `quox doctor` or `quox config profile list` snapshot (shared by those commands on your own login, allowlisted
 * fields only) with its age. Read only: it never runs doctor and never reads or changes CLI config, so a conversation
 * can run it (quox_cli runs as you) and answer "as of your last quox doctor at HH:MM". Only you can read yours;
 * anyone else, an agent or a service gets the collector's 404. Route GET /api/v1/cli-snapshots/{doctor,profiles}.
 */
import { resolveEndpoint } from '../api/endpoints.js';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Plain lines for GET /api/v1/cli-snapshots/doctor. The age comes first so it is never left out. */
export function doctorSnapshotLines(d) {
  const checks = Array.isArray(d && d.checks) ? d.checks : [];
  const n = (s) => checks.filter((c) => c.status === s).length;
  const parts = [`${n('pass')} passed`, plural(n('warn'), 'warning'), `${n('fail')} failed`];
  if (n('skip')) parts.push(`${n('skip')} optional, not set up`);
  const lines = [`Your last quox doctor: ${parts.join(', ')} (${d.as_of}).${d.cli_version ? ` CLI ${d.cli_version}.` : ''}`];
  for (const c of checks) {
    const why = c.reason_code && c.reason_code !== 'ok' ? `  (${c.reason_code.replace(/_/g, ' ')})` : '';
    lines.push(`  ${c.status}  ${c.name}${why}`);
  }
  return lines;
}

/** Plain lines for GET /api/v1/cli-snapshots/profiles. */
export function profilesSnapshotLines(d) {
  const profiles = Array.isArray(d && d.profiles) ? d.profiles : [];
  const signedIn = profiles.filter((p) => p.signed_in).length;
  const total = Number.isInteger(d && d.total) ? d.total : profiles.length;
  const lines = [`Your CLI profiles: ${total}, ${signedIn} signed in (${d.as_of}).`];
  for (const p of profiles) {
    const name = p.name || '(name withheld: not plain letters and digits)';
    lines.push(`  ${name}${p.org_name ? `  org ${p.org_name}` : ''}  ${p.signed_in ? 'signed in' : 'not signed in'}`);
  }
  return lines;
}

export function registerSnapshotsCommands(program, { client, auth }) {
  const snapshots = program
    .command('snapshots')
    .description('Your last quox doctor and quox config profile list results, as saved by your own runs, with their age (read only)');

  const show = async (kind, lines) => {
    auth.requireAuth();
    const ep = resolveEndpoint('cliSnapshots.get', { kind });
    const d = await client.get(ep.path, { service: ep.service });
    if (program.opts().output === 'json') { console.log(JSON.stringify(d, null, 2)); return; }
    for (const l of lines(d)) console.log(l);
  };

  snapshots
    .command('doctor')
    .description('Is my quox setup healthy: your last quox doctor result (each check pass/warn/fail with a reason) and how old it is. Always say its age, e.g. "as of your last quox doctor at 14:32 UTC". Never runs doctor.')
    .action(async () => show('doctor', doctorSnapshotLines));

  snapshots
    .command('profiles')
    .description('Which CLI profiles do I have: names, org names and signed in or not, from your last quox config profile list, and how old it is. Always say its age. Never reads or changes CLI config.')
    .action(async () => show('profiles', profilesSnapshotLines));
}
