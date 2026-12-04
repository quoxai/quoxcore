/**
 * VAULT-OAUTH P6: `quox vault oauth-app list|status|set|remove`, the org's OAuth app registrations.
 *
 * "Connect my Gmail / Google Calendar" sends a person to Google's consent screen with this org's Google
 * OAuth app. Its client id and client secret are an org-admin setting held in the vault (they used to be
 * env-only). The secret is read from stdin ONLY (--client-secret-stdin), never from argv (process lists,
 * shell history), and is never printed: every read shows the client id and whether it is set.
 *
 *   quox vault oauth-app list
 *   quox vault oauth-app status google
 *   printf %s "$SECRET" | quox vault oauth-app set google --client-id <id>.apps.googleusercontent.com --client-secret-stdin
 *   quox vault oauth-app remove google --yes
 *
 * The server decides who may change it: an organisation admin, signed in as themselves. An attached agent
 * gets 403 human_required, and this verb says so plainly and points at `--as self`.
 */

import chalk from 'chalk';
import { formatDetail, getOutputFormat } from '../core/output.js';
import { resolveOrgId } from './helpers.js';
import { resolveEndpoint } from '../api/endpoints.js';

export const KNOWN_APPS = ['google'];

function outputFormat(program) {
  const o = program.opts();
  if (o.json) return 'json';
  return o.output && o.output !== 'table' ? o.output : getOutputFormat();
}

/** One line from stdin; '' when stdin is a terminal (nothing piped). */
export async function readSecretLine(stream = process.stdin) {
  if (stream.isTTY) return '';
  let s = '';
  stream.setEncoding?.('utf8');
  for await (const chunk of stream) s += chunk;
  return s.split(/\r?\n/)[0].trim();
}

/** Turn a refused call into what the person needs to read. The status is checked first. */
export function explainOauthAppError(err, app) {
  const status = err?.status;
  if (!status) return { status: null, error: 'request_failed', message: err?.message || 'The request did not reach Quox.' };
  const body = err.body && typeof err.body === 'object' ? err.body : {};
  const code = body.error || err.code || 'api_error';
  const message = (typeof body.message === 'string' && body.message) || err.message || `Quox refused the request (status ${status}).`;
  const out = { status, error: code, message };
  if (status === 403 && code === 'human_required') {
    out.hint = `Changing the OAuth app is for a person, and this session is acting as an agent. Run it as yourself: quox --as self vault oauth-app set ${app || 'google'} ...`;
  } else if (status === 403) {
    out.message = (typeof body.message === 'string' && body.message) || 'Only an organisation admin can see or change the OAuth app.';
  } else if (status === 404 && code === 'unknown_app') {
    out.message = `Quox has no OAuth app called "${app}".`;
    out.hint = `Known: ${(Array.isArray(body.apps) ? body.apps : KNOWN_APPS).join(', ')}`;
  }
  return out;
}

function reportError(info, fmt) {
  process.exitCode = 1;
  if (fmt === 'json') { console.log(JSON.stringify({ ok: false, ...info }, null, 2)); return; }
  console.error(chalk.red(info.message));
  if (info.hint) console.error(chalk.dim(info.hint));
}

/** Only the public fields ever leave this module (the server never sends the secret; this is belt and braces). */
function publicView(st) {
  if (!st || typeof st !== 'object') return null;
  return {
    app: st.app ?? null,
    label: st.label ?? null,
    configured: Boolean(st.configured),
    client_id: st.client_id ?? null,
    redirect_uri: st.redirect_uri ?? null,
    updated_at: st.updated_at ?? null,
  };
}

function printStatus(st, fmt, title) {
  const row = publicView(st);
  if (!row) return;
  formatDetail({ ...row, configured: fmt === 'json' ? row.configured : (row.configured ? 'yes' : 'no') }, {
    format: fmt,
    title,
    fields: ['app', 'configured', 'client_id', 'redirect_uri', 'updated_at'],
    labels: { app: 'App', configured: 'Set', client_id: 'Client id', redirect_uri: 'Redirect URI (add this in the provider console)', updated_at: 'Updated' },
  });
}

export function registerVaultOauthAppCommands(vault, ctx, program, deps = {}) {
  const { client, auth } = ctx;
  const readSecret = deps.readSecret || (() => readSecretLine(process.stdin));

  const group = vault
    .command('oauth-app')
    .description("This organisation's OAuth apps (the Google app that \"connect my Gmail\" and \"connect my Google Calendar\" use). Organisation admins only; the secret is kept in the vault and never shown.");

  group
    .command('list')
    .description('List the OAuth apps Quox knows and whether each is set for this organisation')
    .action(async () => {
      auth.requireAuth();
      const fmt = outputFormat(program);
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('vault.oauth-apps.list', { orgId });
      let res;
      try { res = await client.get(ep.path, { service: ep.service }); } catch (err) { reportError(explainOauthAppError(err), fmt); return; }
      const apps = Array.isArray(res?.apps) ? res.apps.map(publicView) : [];
      if (fmt === 'json') { console.log(JSON.stringify({ apps }, null, 2)); return; }
      if (!apps.length) { console.log('No OAuth apps.'); return; }
      for (const a of apps) console.log(`${a.app}: ${a.configured ? `set (client id ${a.client_id})` : 'not set'}`);
    });

  group
    .command('status')
    .description('Show whether an OAuth app is set (client id and the redirect URI to register), never the secret')
    .argument('<app>', 'the app, e.g. google')
    .action(async (app) => {
      auth.requireAuth();
      const fmt = outputFormat(program);
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('vault.oauth-apps.get', { orgId, app });
      let st;
      try { st = await client.get(ep.path, { service: ep.service }); } catch (err) { reportError(explainOauthAppError(err, app), fmt); return; }
      printStatus(st, fmt, `OAuth app ${app}`);
    });

  group
    .command('set')
    .description('Set or replace an OAuth app. The client secret is read from stdin only, never from the command line')
    .argument('<app>', 'the app, e.g. google')
    .requiredOption('--client-id <id>', 'the OAuth client id (Google: ends in .apps.googleusercontent.com)')
    .option('--client-secret-stdin', 'read the client secret from stdin (one line); required')
    .action(async (app, options) => {
      auth.requireAuth();
      const fmt = outputFormat(program);
      if (!options.clientSecretStdin) {
        reportError({ status: null, error: 'secret_required', message: 'The client secret is read from stdin only, so it never lands in argv or shell history.', hint: `printf %s "$SECRET" | quox vault oauth-app set ${app} --client-id ${options.clientId} --client-secret-stdin` }, fmt);
        return;
      }
      const secret = await readSecret();
      if (!secret) {
        reportError({ status: null, error: 'secret_required', message: '--client-secret-stdin was given but nothing was piped in.', hint: `printf %s "$SECRET" | quox vault oauth-app set ${app} --client-id ${options.clientId} --client-secret-stdin` }, fmt);
        return;
      }
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('vault.oauth-apps.set', { orgId, app });
      let st;
      try {
        // retries: 1 (room for the client's expired-token refresh); a PUT of the same value is idempotent.
        st = await client.put(ep.path, { service: ep.service, body: { client_id: options.clientId, client_secret: secret }, retries: 1 });
      } catch (err) {
        reportError(explainOauthAppError(err, app), fmt);
        return;
      }
      if (fmt === 'json') { console.log(JSON.stringify({ ok: true, ...publicView(st) }, null, 2)); return; }
      console.log(chalk.green(`✔ ${st?.label || app} OAuth app set for this organisation (client id ${st?.client_id || options.clientId}). The secret is in the vault.`));
      if (st?.redirect_uri) console.log(chalk.dim(`Register this redirect URI in the provider console: ${st.redirect_uri}`));
      else console.log(chalk.dim('This Quox has no public address yet, so there is no redirect URI to register. Set it: quox server config app-url <https://address>'));
    });

  group
    .command('remove')
    .description('Remove an OAuth app. People can no longer start a connect through it')
    .argument('<app>', 'the app, e.g. google')
    .option('--yes', 'confirm the removal')
    .action(async (app, options) => {
      auth.requireAuth();
      const fmt = outputFormat(program);
      if (!options.yes) {
        reportError({ status: null, error: 'confirmation_required', message: `Removing the ${app} OAuth app stops new connects through it. Run again with --yes to confirm.` }, fmt);
        return;
      }
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('vault.oauth-apps.delete', { orgId, app });
      let st;
      try { st = await client.delete(ep.path, { service: ep.service }); } catch (err) { reportError(explainOauthAppError(err, app), fmt); return; }
      if (fmt === 'json') { console.log(JSON.stringify({ ok: true, removed: Boolean(st?.removed), ...publicView(st) }, null, 2)); return; }
      console.log(st?.removed ? chalk.green(`✔ ${app} OAuth app removed.`) : `${app} OAuth app was not set.`);
    });

  return group;
}
