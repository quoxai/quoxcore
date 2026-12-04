/**
 * quox provider list | connect <kind> | test [<kind>]  (quox#1281, CLI verb first)
 * quox provider login | status | logout claude  (QUOXON terminal login: the server's own Claude sign-in)
 *
 * The SAME backend calls as the TUI's /connect: cli/lib/quoxon/connect.js flows (connectFlow, connectOllamaFlow,
 * connectCompatFlow, connectionLines) over cli/lib/quoxon/api.js createApi (the auth vault create/update with
 * confirm_private_origin, the server-side key test and Ollama / OpenAI-compatible probes, capabilities, consent).
 * Nothing here talks to the backend on its own, so the TUI and the CLI cannot drift. The vault routes audit every
 * write server side (integration.private_origin for a private address), org-scoped by the caller's session.
 *
 * Secrets: a key is never an argv flag or argument. It arrives on stdin (--key-from-stdin) or from a hidden prompt,
 * is sent once to the server test and the vault, and is never printed (connectFlow scrubs it from any message).
 */
import { formatDetail, printInfo } from '../core/output.js';
import { resolveOrgId } from './helpers.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { createApi, isInteractiveHuman } from '../quoxon/api.js';
import { PROVIDERS, providerFor, looksLikeKey, connectionLines, connectFlow, connectOllamaFlow, connectCompatFlow } from '../quoxon/connect.js';
import { needsConsent, consentCovers, connectConsentNote, providerLabel } from '../quoxon/consent.js';
import { readStdin } from '../quoxon/print.js';
import { INSTALL_TOOLS, toolFor, planLine, offerQuestion, runInstall, isAgentCaller } from '../quoxon/installCli.js';
import { YN_OPTIONS, waitForDecision } from '../core/askDecision.js';
import { detectCallerSource } from '../core/callerSource.js';
import { statusLines, startLines, finishLines, refusalText, followPendingStart, CLAUDE_PENDING_LINE, stillStartingLine } from '../quoxon/claudeLogin.js';

const KINDS = Object.keys(PROVIDERS);
const SAFE_ROW = ['id', 'integration_type', 'label', 'is_default', 'test_status', 'last_tested_at', 'created_at'];
const CONTAINER_NOTE = 'Quox runs in containers: 127.0.0.1 or localhost means the Quox container, not your machine. Use the host\'s LAN IP, e.g. http://192.0.2.10:11434';

function defaultIO() {
  return {
    isTTY: () => isInteractiveHuman(),
    isAgent: () => isAgentCaller(process.env),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    readStdin: () => readStdin(),
    promptSecret: async (message) => {
      const { default: inquirer } = await import('inquirer');
      const a = await inquirer.prompt([{ type: 'password', name: 'v', message, mask: '*' }]);
      return a.v;
    },
    confirm: async (message) => {
      const { default: inquirer } = await import('inquirer');
      const a = await inquirer.prompt([{ type: 'confirm', name: 'v', message, default: false }]);
      return Boolean(a.v);
    },
  };
}

const say = (lines) => { for (const [t] of lines || []) printInfo(t); };

export function registerProviderCommands(program, ctx) {
  const { client, auth, config } = ctx;
  const io = ctx.providerIO || defaultIO();
  const api = () => (ctx.makeApi ? ctx.makeApi() : createApi({ client, config, auth }));

  const provider = program
    .command('provider')
    .description('Connect the AI providers your org uses (the same as /connect in the Quox terminal)');

  // ── provider list ──────────────────────────────────────────────────────────
  provider
    .command('list')
    .description('Show which AI providers this org can use, and how each is connected (--all adds the other integrations in the vault)')
    .option('--all', 'also list the other integrations in the vault (Slack, GitHub, bastion...), not just AI providers')
    .action(async (opts = {}) => {
      auth.requireAuth();
      const a = api();
      const [vault, caps] = await Promise.all([a.connections(), a.capabilities ? a.capabilities() : null]);
      if (program.opts().output === 'json') {
        const known = new Set(Object.values(PROVIDERS).map((p) => p.type));
        const rows = vault?.ok ? vault.rows.filter((r) => opts.all || known.has(r.integration_type)).map((r) => Object.fromEntries(SAFE_ROW.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]))) : null;
        formatDetail({ connections: rows, ...(vault?.ok ? {} : { error: vault?.error || 'vault not readable' }), capabilities: caps?.ok ? caps.capabilities : null }, { format: 'json' });
        return;
      }
      say(connectionLines(vault, caps, { includeOthers: Boolean(opts.all) }));
    });

  // ── provider connect ───────────────────────────────────────────────────────
  const readKey = async (p, opts) => {
    if (opts.keyFromStdin) return String(await io.readStdin() || '').replace(/\r?\n$/, '').trim();
    if (io.isTTY()) return String(await io.promptSecret(`${p.name} key (hidden, never shown or stored on this machine):`) || '').trim();
    throw new Error(`No key given. Pipe it in with --key-from-stdin (for example: quox provider connect ${p.id} --key-from-stdin < keyfile), or run this in a terminal to be asked. A key is never taken as an argument.`);
  };
  const consentAfter = async (type) => {
    const a = api();
    if (!needsConsent(type) || !a.consentStatus) return;
    let rec = null; try { rec = await a.consentStatus(); } catch { rec = null; }
    if (consentCovers(rec, type)) return;
    // --yes never grants consent: it is this person's own OK to send their conversations to a third party
    if (!io.isTTY() || !a.grantConsent) { printInfo(connectConsentNote(type)); return; }
    const yes = await io.confirm(`Allow Quox to send your conversations to ${providerLabel(type)}? Your messages and tool results go to ${providerLabel(type)}, a third party, when it answers. Nothing is sent until you say yes.`);
    if (!yes) { printInfo(`Left off: nothing goes to ${providerLabel(type)} until you say so. ${connectConsentNote(type)}`); return; }
    try { await a.grantConsent(type); printInfo(`✔ Your OK is recorded: ${providerLabel(type)} can now answer. Withdraw it any time: quox consent list.`); }
    catch (e) { printInfo(`Quox could not record your OK (${e?.message || e}). Try: quox consent grant ${type}`); }
  };

  provider
    .command('connect')
    .description('Connect an AI provider for this org: a keyed provider (openai, anthropic, groq...) takes its key on stdin or a hidden prompt; a self-hosted one (ollama, lmstudio, vllm, custom) takes a URL')
    .argument('<kind>', `provider: ${KINDS.join(', ')}`)
    .argument('[url]', 'server URL for ollama / lmstudio / vllm / custom (same as --url)')
    .option('--url <url>', `server URL for a self-hosted provider. ${CONTAINER_NOTE}`)
    .option('--model <model>', 'default model to use on that server')
    .option('--key-from-stdin', 'read the API key from stdin (never pass a key as an argument)')
    .option('--yes', 'confirm connecting to an address on your private network (the server still checks it and audits the decision)')
    .addHelpText('after', `\n${CONTAINER_NOTE}\nKeys: --key-from-stdin, or run in a terminal to be asked with a hidden prompt.`)
    .action(async (kind, urlArg, opts) => {
      auth.requireAuth();
      const p = providerFor(kind);
      if (!p) throw new Error(`No provider called "${kind}". Use one of: ${KINDS.join(', ')}`);
      if (urlArg && (looksLikeKey(urlArg) || (p.card && !p.url))) throw new Error('never pass a key as an argument (it would sit in your shell history and process list). Use --key-from-stdin, or run in a terminal to be asked.');
      const a = api();
      const url = opts.url || urlArg || '';
      let r;
      if (p.id === 'ollama') {
        r = await connectOllamaFlow(a, [url, opts.model].filter(Boolean).join(' '));
        say(r.lines);
        if (r.privateAsk) {
          const q = `Connect to ${r.privateAsk.host}? It's on your private network. Quox saves only ${r.privateAsk.origin}, after the server checks it answers as Ollama.`;
          let yes = Boolean(opts.yes);
          if (!yes && io.isTTY()) yes = await io.confirm(q);
          if (!yes && !io.isTTY()) throw new Error(`${r.privateAsk.host} is on your private network. Run again with --yes to confirm this one address. Nothing was saved.`);
          if (!yes) throw new Error(`Left blocked: ${r.privateAsk.host} was not connected. Nothing was saved.`);
          r = await r.privateAsk.retry();
          say(r.lines);
        }
      } else if (p.url) {
        r = await connectCompatFlow(a, p.id, [url, opts.model].filter(Boolean).join(' '));
        say(r.lines);
        if (r.needsKey) { r = await connectFlow(a, 'custom', await readKey(PROVIDERS.custom, opts), r.extra); printInfo(r.text); if (r.disclosure) printInfo(r.disclosure); }
      } else {
        r = await connectFlow(a, p.id, await readKey(p, opts));
        printInfo(r.text);
        if (r.ok && r.disclosure) printInfo(r.disclosure);
      }
      if (r?.lanOffer) printInfo('  From the CLI an instance admin allows private targets with: quox server config lan-targets on   then run this again.');
      if (!r?.ok) throw new Error(r?.text || `${p.name} was not connected. Nothing was saved.`);
      await consentAfter(p.type);
    });

  // ── provider install (LAZY-AI-CLI) ────────────────────────────────────────
  // The user's own server downloads the vendor's npm package (never a binary Quox ships). A person decides: y/N on
  // a terminal, a high-risk approval card when an agent runs it (an agent's --yes is not a person's yes).
  provider
    .command('install')
    .description('Install Claude Code or Codex on this Quox server from npm (the vendor\'s own package), so Claude sign-in and Codex work. Instance admin only')
    .argument('<tool>', `what to install: ${Object.keys(INSTALL_TOOLS).join(', ')}`)
    .option('--yes', 'install without the y/N question (a script; an agent still gets an approval card)')
    .action(async (toolArg, opts) => {
      auth.requireAuth();
      const tool = toolFor(toolArg);
      if (!tool) throw new Error(`No installable CLI called "${toolArg}". Use one of: ${Object.keys(INSTALL_TOOLS).join(', ')}`);
      const t = INSTALL_TOOLS[tool];
      const a = api();
      const st = await a.providerCliStatus();
      const cur = st?.ok ? st.tools.find((x) => x.id === tool) : null;
      if (cur?.installed) { printInfo(`✔ ${t.name} is already installed on this server (${cur.version || 'version unknown'}${cur.location ? `, ${cur.location}` : ''}). Nothing to do.`); return; }
      const plan = await a.providerCliPlan(tool);
      if (!plan?.ok) {
        if (plan?.status === 404 || plan?.status === 405) throw new Error(`This Quox server is too old to install ${t.name} for you. Update it first: quox server update`);
        throw new Error(plan?.status === 403 ? (plan.error || 'Only an instance admin can install software on this server.') : `Could not plan the install: ${plan?.error || 'no answer'}`);
      }
      printInfo(planLine(plan));
      let approvalId = null;
      if (io.isAgent()) {
        const orgId = resolveOrgId(auth, program);
        const src = (() => { try { return detectCallerSource(process.env); } catch { return {}; } })();
        const session = process.env.QUOX_SESSION || src?.label || 'agent';
        const ep = resolveEndpoint('inbox.decision.create', { orgId });
        const filed = await client.post(ep.path, { service: ep.service, body: {
          session, title: `Install ${t.name} on this server?`,
          // READ-COLD: the card says what a yes does, so a person reading it cold can decide.
          why: `${planLine(plan)} If you approve, this server downloads and installs it now; if you decline, nothing is downloaded or installed.`, options: YN_OPTIONS, recommend: 'y', high_risk: true,
          justification: `${session} asked to install ${t.vendor}'s ${plan.package} ${plan.version} from npm on this Quox server, so ${t.name} works. It runs as the Quox service user, never root, and every install is audited.`,
          agent: process.env.QUOX_AGENT_ID || undefined,
        } });
        const id = filed?.decision?.id;
        if (!id) throw new Error('Could not file the approval card. Nothing was installed.');
        printInfo(`An agent is running this, so a person decides: approval card ${id} is in /approvals (needs the step-up PIN).`);
        const r = await waitForDecision({
          poll: (w) => { const g = resolveEndpoint('inbox.decision.get', { orgId, id }); return client.get(g.path, { service: g.service, query: { wait: w }, timeout: (w + 15) * 1000, retries: 0 }); },
          log: (m) => process.stderr.write(`${m}\n`),
        });
        if (r.decision?.state !== 'answered' || r.decision?.answer?.option !== 'y') { printInfo(`Not installed: the card was not approved. Nothing was downloaded.`); process.exitCode = 2; return; }
        approvalId = id;
      } else if (!opts.yes) {
        if (!io.isTTY()) throw new Error(`Run again with --yes to install ${t.name}, or run it in a terminal to be asked. Nothing was installed.`);
        if (!(await io.confirm(offerQuestion(tool, plan)))) { printInfo('Not installed. Nothing was downloaded.'); return; }
      }
      printInfo(`◐ installing ${t.name} ${plan.version} on the server (this takes a minute or two)`);
      const r = await runInstall(a, tool, { approvalId, onProgress: printInfo, sleep: io.sleep || undefined });
      if (!r.ok) throw new Error(r.lines.join(' '));
      for (const l of r.lines) printInfo(l);
    });

  // ── provider login | status | logout claude (QUOXON terminal login) ─────────
  // The (possibly remote) server's OWN Claude Code sign-in, the one chat on the Claude subscription runs on: the same
  // sign-in as the dashboard's Settings > Claude Subscription > Open Terminal, driven over the collector's
  // /api/v1/providers/claude/* routes (the TUI's /claude uses the same calls and words, quoxon/claudeLogin.js).
  // Human instance admin only: the server answers an agent token with 403.
  const claudeOnly = (kind) => {
    const k = String(kind || '').toLowerCase();
    if (k === 'claude' || k === 'claude-code' || k === 'claude-cli') return true;
    throw new Error(`Only claude signs in from here (the server's own Claude Code sign-in). Got "${kind}". API keys connect with: quox provider connect <kind>`);
  };
  const asJson = () => program.opts().output === 'json';
  const finishWith = async (a, id, code) => {
    const r = await a.claudeLoginCode(id, code);
    if (asJson()) formatDetail(r, { format: 'json' });
    const lines = finishLines(r);
    if (!r?.ok) throw new Error(lines.map(([t]) => t).join(' '));
    if (!asJson()) say(lines);
  };

  provider
    .command('login')
    .description('Sign this Quox server in to Claude (its own Claude Code sign-in, used by chat on the Claude subscription): prints a link, you sign in, paste the code. Instance admin only')
    .argument('<kind>', 'claude')
    .option('--finish <login-id>', 'finish a sign-in started without a terminal: the code is read from stdin (never an argument)')
    .addHelpText('after', '\nExample: quox provider login claude\nScript: quox provider login claude   then: quox provider login claude --finish <login-id> < codefile\nWorks against a remote server: the sign-in runs on the server, your browser only opens the link.')
    .action(async (kind, opts = {}) => {
      auth.requireAuth();
      claudeOnly(kind);
      const a = api();
      if (opts.finish) {
        const code = String(await io.readStdin() || '').trim();
        if (!code) throw new Error('No code on stdin. Pipe the code from the browser page in: quox provider login claude --finish <login-id> < codefile');
        return finishWith(a, opts.finish, code);
      }
      let r = await a.claudeLoginStart();
      if (!r?.ok) throw new Error(refusalText(r, { start: true }));
      if (r.pending) { // COLLECTOR-RES-P7: the server is busy; it answered 202 and keeps starting the sign-in
        if (!asJson()) printInfo(CLAUDE_PENDING_LINE);
        const f = await followPendingStart(a, r, { sleep: io.sleep, intervalMs: io.claudePollMs, maxMs: io.claudePollMaxMs });
        if (f.exhausted) throw new Error(stillStartingLine());
        if (!f.ok) throw new Error(f.line);
        r = f;
      }
      if (asJson()) formatDetail({ ok: true, login_id: r.login_id, url: r.url, expires_at: r.expires_at || null }, { format: 'json' });
      else say(startLines(r, { paste: io.isTTY() ? 'Then paste the code it shows below.' : 'Then pass the code it shows on stdin (below).' }));
      if (!io.isTTY()) {
        if (!asJson()) printInfo(`Finish with: quox provider login claude --finish ${r.login_id} < codefile`);
        return undefined;
      }
      const code = String(await io.promptSecret('Code from the browser page (hidden, sent once to your server):') || '').trim();
      if (!code) {
        await a.claudeLoginCancel(r.login_id);
        throw new Error('No code given, so the sign-in was stopped. Nothing changed. Start again: quox provider login claude');
      }
      return finishWith(a, r.login_id, code);
    });

  provider
    .command('status')
    .description('Is this Quox server signed in to Claude: which account, plan, token renewal, and limited until when. Instance admin only')
    .argument('<kind>', 'claude')
    .action(async (kind) => {
      auth.requireAuth();
      claudeOnly(kind);
      const st = await api().claudeStatus();
      if (asJson()) formatDetail(st, { format: 'json' });
      else say(statusLines(st));
      if (!st?.ok) process.exitCode = 1;
    });

  provider
    .command('logout')
    .description('Sign this Quox server out of Claude (chat on the Claude subscription stops for everyone here until someone signs in again). Instance admin only')
    .argument('<kind>', 'claude')
    .option('--yes', 'sign out without the y/N question (a script)')
    .action(async (kind, opts = {}) => {
      auth.requireAuth();
      claudeOnly(kind);
      const q = 'Sign this server out of Claude? This stops chat on the Claude subscription for everyone on this server until someone signs in again.';
      if (!opts.yes) {
        if (!io.isTTY()) throw new Error('Run again with --yes to sign this server out of Claude, or run it in a terminal to be asked. Nothing changed.');
        if (!(await io.confirm(q))) { printInfo('Still signed in. Nothing changed.'); return; }
      }
      const r = await api().claudeLogout();
      if (!r?.ok) throw new Error(refusalText(r, { verb: 'sign this server out of Claude' }));
      if (asJson()) formatDetail(r, { format: 'json' });
      else printInfo(`✔ Signed out${r.signed_out ? ` ${r.signed_out}` : ''}. Sign in again: quox provider login claude`);
    });

  // ── provider test ──────────────────────────────────────────────────────────
  provider
    .command('test')
    .description('Test the stored connection for a provider (or every default connection) through the vault test')
    .argument('[kind]', 'provider to test (default: every connected provider)')
    .action(async (kind) => {
      auth.requireAuth();
      const p = kind ? providerFor(kind) : null;
      if (kind && !p) throw new Error(`No provider called "${kind}". Use one of: ${KINDS.join(', ')}`);
      const vault = await api().connections();
      if (!vault?.ok) throw new Error(`Could not read the vault: ${vault?.error || 'no answer'}`);
      const types = new Set(p ? [p.type] : Object.values(PROVIDERS).map((x) => x.type));
      const rows = vault.rows.filter((r) => types.has(r.integration_type) && (r.is_default === 1 || r.is_default === true));
      if (!rows.length) throw new Error(p ? `No ${p.id} connection is stored for this org. Connect one: quox provider connect ${p.id}` : 'No provider connection is stored for this org. Connect one: quox provider connect <kind>');
      const orgId = resolveOrgId(auth, program);
      const asJson = program.opts().output === 'json';
      const results = [];
      let failed = 0;
      for (const row of rows) {
        const meta = Object.values(PROVIDERS).find((x) => x.type === row.integration_type) || {};
        const name = meta.name || row.integration_type;
        const ep = resolveEndpoint('vault.test', { orgId, id: row.id });
        let res; let reason = null;
        try { res = await client.post(ep.path, { service: ep.service, retries: 0 }); }
        catch (e) {
          res = { success: false, message: e?.message || 'failed' };
          reason = e?.body?.reason || (String(e?.message || '').match(/\(reason: ([^)]+)\)/) || [])[1] || null;
        }
        const ok = res?.success !== false;
        if (!ok) failed++;
        results.push({
          id: row.id, kind: meta.id || row.integration_type, label: row.label || row.id, ok,
          ...(ok ? (res?.message ? { message: res.message } : {}) : { error: res?.message || 'no reason given', reason }),
        });
        if (asJson) continue;
        if (!ok) printInfo(`✖ ${name}  ${row.label || row.id}  failed: ${res?.message || 'no reason given'}`);
        else printInfo(`✔ ${name}  ${row.label || row.id}  ok${res?.message ? `: ${res.message}` : ''}`);
      }
      if (asJson) formatDetail({
        results,
        summary: { total: results.length, ok: results.length - failed, failed },
        // a top-level error string is what the collector's quox_cli wrapper quotes to the model on a non-zero exit
        ...(failed ? { error: results.filter((r) => !r.ok).map((r) => `${r.kind}: ${r.error}`).join('; ') } : {}),
      }, { format: 'json' });
      if (failed) process.exitCode = 1;
    });
}
