/**
 * VAULT-OAUTH P3: `quox vault connect <provider>` and `quox vault connect status <id>`.
 *
 * Mints a one-person, short-lived connect link (POST /api/orgs/:orgId/connect/tickets) so the
 * secret is typed into a Quox web form by the person who owns it, never into the terminal,
 * argv, chat or a log. The server decides who may mint: a signed-in person only. An attached
 * agent gets 403 human_required, and this verb says so plainly and points at `--as self`.
 *
 * Not to be confused with `quox connect <url>` (pointing the CLI at a server); that verb is
 * separate and untouched.
 */

import { execFile } from 'node:child_process';
import chalk from 'chalk';
import { formatDetail, getOutputFormat } from '../core/output.js';
import { parseDuration } from '../core/askDecision.js';
import { resolveOrgId } from './helpers.js';
import { resolveEndpoint } from '../api/endpoints.js';

export const TERMINAL_STATUSES = new Set(['connected', 'failed', 'expired']);

// Poll pacing for --wait: start quick (a person can finish a form in seconds), back off gently,
// never wait longer than MAX between checks, so a finished connect is seen within ~10s.
export const POLL = Object.freeze({ firstMs: 2000, factor: 1.5, maxMs: 10000 });

export function nextPollDelay(prevMs) {
  if (!prevMs) return POLL.firstMs;
  return Math.min(POLL.maxMs, Math.round(prevMs * POLL.factor));
}

/** The plain sentence the server wrote about the outcome (P2 names it summary; result_summary accepted too). */
export function resultSummary(st) {
  return (st && (st.result_summary || st.summary)) || '';
}

function defaultOpenBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  // Detached from our output: the link goes to the browser process only, never to stdout or a log.
  execFile(cmd, args, { stdio: 'ignore' }, () => {});
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A connect mint backs off only on a gateway blip, never on 429 (VULCAN P3).
const MINT_RETRY_STATUSES = new Set([502, 503]);

/**
 * Poll a ticket until it reaches connected, failed or expired, or the deadline passes.
 * @returns {Promise<{status:string, ticket:object|null, timedOut:boolean}>}
 */
export async function waitForConnect({ fetchStatus, timeoutMs, sleep = defaultSleep, now = Date.now, onStatus = () => {} }) {
  const deadline = now() + timeoutMs;
  let delay = 0;
  let last = null;
  let lastStatus = null;
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) return { status: lastStatus || 'pending', ticket: last, timedOut: true };
    delay = nextPollDelay(delay);
    await sleep(Math.min(delay, remaining));
    const st = await fetchStatus();
    if (!st || typeof st.status !== 'string') throw new Error('Quox answered the status check without a status.');
    last = st;
    if (st.status !== lastStatus) { lastStatus = st.status; onStatus(st); }
    if (TERMINAL_STATUSES.has(st.status)) return { status: st.status, ticket: st, timedOut: false };
  }
}

function outputFormat(program) {
  const o = program.opts();
  if (o.json) return 'json';
  return o.output && o.output !== 'table' ? o.output : getOutputFormat();
}

function minutesWord(ttlSeconds) {
  const m = Math.max(1, Math.round((Number(ttlSeconds) || 600) / 60));
  return `${m} minute${m === 1 ? '' : 's'}`;
}

/** Turn a refused call into what the person needs to read. Status is checked first; a body is only read on an API error. */
export function explainConnectError(err, provider) {
  const status = err?.status;
  if (!status) return { status: null, error: 'request_failed', message: err?.message || 'The request did not reach Quox.' };
  const body = err.body && typeof err.body === 'object' ? err.body : {};
  const code = body.error || err.code || 'api_error';
  const message = (typeof body.message === 'string' && body.message) || err.message || `Quox refused the request (status ${status}).`;
  const out = { status, error: code, message };
  if (status === 403 && code === 'human_required') {
    out.hint = `A connect link is made for a person, and this session is acting as an agent. Run it as yourself: quox --as self vault connect ${provider || '<provider>'}`;
  } else if (status === 400 && code === 'unknown_provider' && Array.isArray(body.providers)) {
    out.providers = body.providers;
    out.hint = `Quox can make a connect link for: ${body.providers.join(', ')}`;
  } else if (status === 404) {
    out.message = (typeof body.message === 'string' && body.message) || 'No connect link with that id belongs to you in this organisation.';
  }
  return out;
}

function reportError(info, fmt) {
  process.exitCode = 1;
  if (fmt === 'json') { console.log(JSON.stringify({ ok: false, ...info }, null, 2)); return; }
  console.error(chalk.red(info.message));
  if (info.hint) console.error(chalk.dim(info.hint));
}

function printOutcome(provider, label, res, fmt, extra = {}) {
  const ok = res.status === 'connected' && !res.timedOut;
  if (!ok) process.exitCode = 1;
  const summary = resultSummary(res.ticket);
  if (fmt === 'json') {
    console.log(JSON.stringify({ ...extra, status: res.status, timed_out: res.timedOut, result_summary: summary || null }, null, 2));
    return;
  }
  const name = label || provider;
  if (res.timedOut) {
    console.error(chalk.yellow(`Stopped waiting: ${name} is not connected yet (last seen: ${res.status}).`));
    if (extra.id) console.error(chalk.dim(`Check later: quox vault connect status ${extra.id}`));
    return;
  }
  if (res.status === 'connected') console.log(chalk.green(`✔ ${name} connected.${summary ? ` ${summary}` : ''}`));
  else if (res.status === 'failed') console.error(chalk.red(`✖ ${name} did not connect.${summary ? ` ${summary}` : ''}`));
  else if (res.status === 'expired') console.error(chalk.red(`✖ The link expired before ${name} was connected. Ask for a new one: quox vault connect ${provider}`));
}

export function registerVaultConnectCommands(vault, ctx, program, deps = {}) {
  const { client, auth } = ctx;
  const sleep = deps.sleep || defaultSleep;
  const now = deps.now || Date.now;
  const openBrowser = deps.openBrowser || defaultOpenBrowser;

  const fetchStatus = (orgId, id) => {
    const ep = resolveEndpoint('vault.connect-tickets.get', { orgId, id });
    return client.get(ep.path, { service: ep.service });
  };

  const connect = vault
    .command('connect')
    .description('Make a one-time link to connect an account (Slack, GitHub, Gmail and more). You type the secret into Quox in your browser, never into the terminal.')
    .argument('<provider>', 'what to connect, e.g. slack, github, gmail, outlook, icloud')
    .option('--open', 'open the link in your browser instead of printing it')
    .option('--wait', 'wait until the account is connected, the link fails or it expires')
    .option('--timeout <duration>', 'with --wait, give up after this long (90s, 5m); default: the life of the link')
    .action(async (provider, options) => {
      auth.requireAuth();
      const fmt = outputFormat(program);
      const orgId = resolveOrgId(auth, program);
      let timeoutMs = null;
      if (options.timeout !== undefined) {
        try { timeoutMs = parseDuration(options.timeout) * 1000; } catch (e) { reportError({ status: null, error: 'bad_timeout', message: e.message }, fmt); return; }
        if (!(timeoutMs > 0)) { reportError({ status: null, error: 'bad_timeout', message: 'The timeout must be longer than zero.' }, fmt); return; }
      }

      const ep = resolveEndpoint('vault.connect-tickets.create', { orgId });
      let ticket;
      try {
        // retries: 1, not the default 3: a mint is not idempotent. Not 0 either: the client's expired-token refresh
        // re-sends on the next attempt, and 0 leaves it no attempt to use. A 429 is never retried: a rate limit
        // means stop, and a silent retry would spend a second of the person's 5 links per 10 minutes (VULCAN P3).
        ticket = await client.post(ep.path, { service: ep.service, body: { provider }, retries: 1, retryStatuses: MINT_RETRY_STATUSES });
      } catch (err) {
        reportError(explainConnectError(err, provider), fmt);
        return;
      }
      if (!ticket || typeof ticket.id !== 'string' || typeof ticket.url !== 'string') {
        reportError({ status: null, error: 'unexpected_answer', message: 'Quox answered without a connect link. Nothing was made that you can use.' }, fmt);
        return;
      }

      const label = ticket.label || ticket.provider || provider;
      const validFor = minutesWord(ticket.ttl_seconds);
      const summaryJson = {
        ok: true, id: ticket.id, provider: ticket.provider || provider, label, kind: ticket.kind || null,
        expires_at: ticket.expires_at || null, ttl_seconds: ticket.ttl_seconds ?? null,
        // --open sends the link to the browser only; it never lands in the output or a log.
        ...(options.open ? { opened: true } : { url: ticket.url }),
      };

      if (options.open) openBrowser(ticket.url);

      if (fmt === 'json' && !options.wait) { console.log(JSON.stringify(summaryJson, null, 2)); return; }
      if (fmt !== 'json') {
        if (options.open) console.log(`Opened the ${label} connect link in your browser.`);
        else { console.log(`Connect ${label}:`); console.log(`  ${ticket.url}`); }
        console.log(chalk.dim(`Valid ${validFor}, only you can use it.`));
        if (!options.wait) console.log(chalk.dim(`Check on it: quox vault connect status ${ticket.id}`));
      }
      if (!options.wait) return;

      if (fmt !== 'json') console.log(chalk.dim('Waiting for you to finish in the browser...'));
      const lifeMs = (Number(ticket.ttl_seconds) || 600) * 1000;
      try {
        const res = await waitForConnect({
          fetchStatus: () => fetchStatus(orgId, ticket.id),
          timeoutMs: timeoutMs ?? lifeMs + 30000,
          sleep, now,
          onStatus: (st) => { if (fmt !== 'json' && st.status === 'opened') console.log(chalk.dim('The link was opened. Waiting for the form...')); },
        });
        const { url: _omit, ...noUrl } = summaryJson;
        printOutcome(ticket.provider || provider, label, res, fmt, noUrl);
      } catch (err) {
        reportError(explainConnectError(err, provider), fmt);
      }
    });

  connect
    .command('status')
    .description('Show where a connect link is: pending, opened, connected, failed or expired')
    .argument('<id>', 'the connect link id printed by quox vault connect')
    .action(async (id) => {
      auth.requireAuth();
      const fmt = outputFormat(program);
      const orgId = resolveOrgId(auth, program);
      let st;
      try {
        st = await fetchStatus(orgId, id);
      } catch (err) {
        reportError(explainConnectError(err), fmt);
        return;
      }
      if (!st || typeof st.status !== 'string') {
        reportError({ status: null, error: 'unexpected_answer', message: 'Quox answered the status check without a status.' }, fmt);
        return;
      }
      const row = { ...st, result_summary: resultSummary(st) || null };
      formatDetail(row, {
        format: fmt,
        title: `Connect link ${st.id || id}`,
        fields: ['id', 'provider', 'status', 'result_summary', 'credential_id', 'expires_at', 'finished_at'],
        labels: { id: 'ID', provider: 'Provider', status: 'Status', result_summary: 'Result', credential_id: 'Credential', expires_at: 'Expires', finished_at: 'Finished' },
      });
    });

  return connect;
}
