/**
 * `quox terminal recordings|recording`: DEVSUITE-TERMINAL P11. Shell sessions opened from the dashboard
 * (/terminal/shell/ws, local and ssh) record their OUTPUT as asciicast v2, redacted, size-capped, kept 30 days.
 * Input keystrokes are never recorded.
 *
 *   quox terminal recordings                 the recordings you may read in your org: your ssh ones, every ssh one as
 *                                            owner/admin, and local host-shell ones as owner only (the server decides)
 *   quox terminal recording <id> [--out f]   one recording's cast, to stdout or a file (play it with `asciinema play f`)
 *
 * Collector routes GET /terminal/shell/recordings and /terminal/shell/recordings/:id. An error body is not data: a
 * non-2xx is reported with its status (exit 1, or 5 for not found), never printed as an empty list.
 */
import { writeFileSync, chmodSync } from 'node:fs';
import { resolveEndpoint } from '../api/endpoints.js';

const RECORDING_ID_RE = /^[a-f0-9]{24}$/;

function stamp(ms) {
  if (ms === null || ms === undefined) return '-';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? '-' : `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
}

function size(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

/** Plain lines for GET /terminal/shell/recordings. */
export function recordingLines(d) {
  const list = Array.isArray(d && d.recordings) ? d.recordings : [];
  if (!list.length) return ['No shell recordings you can read in this org.'];
  const lines = list.map((r) => {
    const target = r.mode === 'ssh' ? `ssh ${r.hostId || '?'}` : 'local shell';
    const flags = [];
    if (r.endedAt === null || r.endedAt === undefined) flags.push('still recording');
    if (r.truncated) flags.push('truncated');
    if (r.failed) flags.push('recording failed');
    return [r.id, stamp(r.startedAt), target, size(r.bytes), r.userId || '-', ...flags].join('  ');
  });
  lines.push(`${list.length} recording${list.length === 1 ? '' : 's'}`);
  return lines;
}

function report(err, what) {
  const status = err && (err.status || err.statusCode);
  if (!status) throw err;
  console.error(`${what} failed: HTTP ${status}${err.message ? ` ${err.message}` : ''}`);
  process.exitCode = status === 404 ? 5 : 1;
  return null;
}

export function registerTerminalCommands(program, { client, auth }) {
  const terminal = program
    .command('terminal')
    .description('Dashboard shell sessions: their recordings (output only, redacted, kept 30 days)');

  terminal
    .command('recordings')
    .description('List the shell session recordings you may read: SSH ones (yours, or all as owner/admin) and local host-shell ones (owner only)')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('terminal.recordings');
      let d;
      try {
        d = await client.get(ep.path, { service: ep.service });
      } catch (err) {
        return report(err, 'Listing recordings');
      }
      if (program.opts().output === 'json') { console.log(JSON.stringify(d, null, 2)); return; }
      for (const l of recordingLines(d)) console.log(l);
    });

  terminal
    .command('recording')
    .description('Fetch one shell session recording (asciicast v2) to stdout, or to a file with --out')
    .argument('<id>', 'the recording id (24 hex characters, from `quox terminal recordings`)')
    .option('--out <file>', 'write the cast to this file (created readable by you only)')
    .action(async (id, options) => {
      if (!RECORDING_ID_RE.test(String(id))) throw new Error('the recording id is 24 lowercase hex characters');
      auth.requireAuth();
      const ep = resolveEndpoint('terminal.recording', { id });
      let d;
      try {
        d = await client.get(ep.path, { service: ep.service });
      } catch (err) {
        return report(err, `Fetching recording ${id}`);
      }
      const cast = typeof (d && d.text) === 'string' ? d.text : '';
      if (options.out) {
        writeFileSync(options.out, cast, { mode: 0o600 });
        chmodSync(options.out, 0o600);
        if (program.opts().output === 'json') console.log(JSON.stringify({ id, out: options.out, bytes: Buffer.byteLength(cast) }, null, 2));
        else console.log(`Wrote recording ${id} (${size(Buffer.byteLength(cast))}) to ${options.out}`);
        return;
      }
      process.stdout.write(cast);
    });
}
