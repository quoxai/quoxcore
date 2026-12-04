/**
 * quox connect <url>: point a profile at a QuoxCORE server on another machine and sign in (ONBOARD-P1).
 *
 * Probes <url>/health, and when the server answers with its own certificate shows its SHA256 fingerprint and,
 * after a yes (--trust-cert, or the y/N), stores that certificate for THAT PROFILE ONLY. It is never the global
 * NODE_EXTRA_CA_CERTS and TLS checks are never turned off. Then hands to `quox -p <profile> login`.
 * One implementation with the TUI's /connect server (lib/quoxon/onboarding/connectServer.js).
 */
import { announce, announceOnFail } from '../core/announce.js';
import { QuoxUserError } from '../core/errors.js';
import { confirmInteractive } from '../core/confirm.js';
import { profileNameForUrl } from '../core/profileTrust.js';
import { loadConfig } from '../core/config.js';

/** H1: no terminal and no pin: the safer non-interactive choice is the fingerprint pin, --trust-cert the alternative. */
export const noTerminalTrustMessage = () => 'No terminal to answer y/N here. Read the certificate fingerprint above, then re-run with --fingerprint <sha256> to trust only that exact certificate (safer), or --trust-cert to trust whatever this server presents.';

export function registerConnectCommand(program, ctx) {
  program
    .command('connect')
    .description('Connect to a Quox server on another machine: probe it, trust its certificate for one profile, sign in')
    .argument('<url>', 'the server address, for example https://192.0.2.10:3000')
    .option('--profile <name>', 'profile to create or update (default: named from the address; -p also works)')
    .option('--trust-cert', "trust the server's own certificate for this profile without asking (its fingerprint is still printed)")
    .option('--fingerprint <sha256>', "trust the server's own certificate only if its SHA256 fingerprint is exactly this (colons optional); implies --trust-cert for that one certificate")
    .option('--email <email>', 'sign in with this email without a prompt (use with --password-stdin to run with no terminal)')
    .option('--password-stdin', 'read the password from stdin, one line (never an argument)')
    .addHelpText('after', '\nA new QuoxCORE serves its own self-signed certificate. Compare the SHA256 printed here with the one `quox server status` shows on the server before you trust it. The certificate is stored for the one profile; TLS checks are never turned off.')
    .action(announceOnFail('quox', (url) => `connect ${url}`, async (url, options, cmd) => {
      const { connectServer } = await import('../quoxon/onboarding/connectServer.js');
      const root = cmd.parent?.opts?.() || {};
      const profile = options.profile || root.profile || profileNameForUrl(url);
      // H1: the password comes from stdin only, never argv.
      let password = null;
      if (options.passwordStdin) {
        const chunks = [];
        for await (const chunk of process.stdin) chunks.push(chunk);
        password = Buffer.concat(chunks).toString('utf8').split('\n')[0].replace(/\r$/, '');
        if (!password) throw new QuoxUserError('--password-stdin given but stdin was empty. Pipe the password in, for example: printf %s "$PW" | quox connect <url> --email <email> --password-stdin', { exitCode: 2, code: 'empty_password' });
      }
      const email = options.email ? String(options.email).trim() : null;
      const pin = options.fingerprint ? String(options.fingerprint).replace(/[:\s]/g, '').toUpperCase() : null;
      const trust = async (card, peer) => {
        if (pin) {
          const got = String(peer?.chain?.[0]?.fingerprint256 || '').replace(/:/g, '').toUpperCase();
          if (got === pin) return true;
          throw new QuoxUserError(`The certificate ${url} presents has SHA256 ${peer?.chain?.[0]?.fingerprint256 || '(unreadable)'}, not the --fingerprint you gave. Nothing was saved.`, { exitCode: 2, code: 'fingerprint_mismatch' });
        }
        if (options.trustCert) return true;
        if (!process.stdin.isTTY) throw new QuoxUserError(noTerminalTrustMessage(), { exitCode: 2, code: 'no_terminal' });
        return confirmInteractive(`Trust this server's certificate for profile "${profile}" only?`, { flag: '--trust-cert', purpose: 'trust it' });
      };
      // loadConfig, not ctx.config: fresh each time, because the sign-in runs in a child process and writes the file.
      // ctx.connectOverrides is for tests only.
      const r = await connectServer(url, { profile, trust, email, password, loadConfigImpl: loadConfig, ...(ctx.connectOverrides || {}) });
      if (r.action === 'connected') {
        announce('quox', `connected ${url}`, { result: `profile ${profile}` });
        console.log(`Connected as profile "${profile}". Use it with: quox -p ${profile} <command>. Make it your default with: quox config profile use ${profile}`);
        return;
      }
      // H1: no terminal and no way to sign in: say which flags are missing, exit 2 (not 130, which means "cancelled").
      const missing = [!email && '--email <email>', !password && '--password-stdin'].filter(Boolean);
      if (!process.stdin.isTTY && missing.length && r.action !== 'connected') {
        throw new QuoxUserError(`No terminal to sign in with. Re-run with ${missing.join(' and ')}; nothing was left saved.`, { exitCode: 2, code: 'no_terminal' });
      }
      if (r.action === 'connect-cancelled') { announce('quox', `connect ${url}`, { result: 'cancelled', status: 'warn' }); process.exitCode = 130; return; }
      throw new QuoxUserError(`Could not connect to ${url}. See the message above; nothing was left saved.`, { exitCode: 1, code: 'connect_failed' });
    }));
}
