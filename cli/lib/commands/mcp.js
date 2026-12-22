/**
 * QuoxMCP setup from the CLI (VULCAN): the CLI rung under Settings > MCP credentials.
 *
 *   quox mcp token create --label <text> [--days <1-90>]   mint a personal MCP token (raw token shown ONCE)
 *   quox mcp token create --label <text> --agent <id>      ... BOUND to one agent (30 days unless --days, max 90)
 *   quox mcp token list                                    your MCP tokens (never the token or its hash)
 *   quox mcp token revoke <id>                             revoke one of your tokens
 *   quox mcp bundle [--out <file>]                         personalised Claude Desktop .mcpb (EMBEDS a fresh token)
 *   quox mcp bundle --agent <id>                           ... with the embedded token BOUND to one agent
 *
 * Tokens: auth /api/auth/tokens/mcp (services/auth/routes/mcp-tokens.js). Bundle: collector /api/v1/mcp/bundle
 * (services/collector/routes/mcp-bundle.js), which takes the raw token in the body and bakes it into the
 * bundle manifest as QUOX_SERVICE_KEY, so the bundle file is a credential: written 0600, never printed.
 */

import { existsSync, writeFileSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { formatOutput, printSuccess, printInfo, printWarning } from '../core/output.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxError } from '../core/errors.js';

const MAX_DAYS = 90;
// MCP-BOUND: a token bound to an agent expires in 30 days unless --days says otherwise (the server applies it).
const BOUND_DEFAULT_DAYS = 30;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const OUTPUT_FORMATS = ['table', 'json', 'csv', 'quiet'];
const DEFAULT_BUNDLE = 'quoxmcp.mcpb';

function parseDays(raw) {
  if (raw === undefined) return undefined;
  const s = String(raw).trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || n < 1 || n > MAX_DAYS) {
    throw new QuoxError(`--days must be a whole number from 1 to ${MAX_DAYS} (got "${raw}")`, 1);
  }
  return n;
}

function parseLabel(raw) {
  const label = String(raw ?? '').trim();
  if (!label) throw new QuoxError('--label must not be empty', 1);
  if (label.length > 128) throw new QuoxError('--label must be 128 characters or fewer', 1);
  return label;
}

function parseAgent(raw) {
  if (raw === undefined) return undefined;
  const a = String(raw).trim().toLowerCase();
  if (!AGENT_ID_RE.test(a)) {
    throw new QuoxError(`--agent must be an agent id (letters, digits, - and _, starting with a letter or digit; got "${raw}")`, 1);
  }
  return a;
}

const isJson = (program) => program.opts().output === 'json';

export function registerMcpCommands(program, ctx) {
  const { client, auth, config } = ctx;

  async function mint(label, days, agent) {
    const ep = resolveEndpoint('mcp.tokens.create');
    return client.post(ep.path, {
      service: ep.service,
      sensitive: true,
      body: { label, ...(agent !== undefined ? { agent_id: agent } : {}), ...(days !== undefined ? { expires_in_days: days } : {}) },
    });
  }

  const mcp = program
    .command('mcp')
    .description('QuoxMCP setup: personal MCP tokens and the Claude Desktop bundle');

  const token = mcp
    .command('token')
    .description('Personal MCP tokens (qmcp_...) for connecting an MCP client to Quox');

  token
    .command('create')
    .description(`Mint a personal MCP token for your active org; the raw token is shown ONCE (expires in ${MAX_DAYS} days unless --days is lower)`)
    .requiredOption('--label <text>', 'what this token is for, e.g. "work laptop" (max 128 chars)')
    .option('--days <n>', `days until it expires, 1 to ${MAX_DAYS} (default ${MAX_DAYS})`)
    .option('--agent <id>', `bind the token to one agent: it acts only as that agent, within your own rights, and you must already hold every tool the agent has. Expires in ${BOUND_DEFAULT_DAYS} days unless --days (max ${MAX_DAYS})`)
    .action(async (opts) => {
      auth.requireAuth();
      const label = parseLabel(opts.label);
      const days = parseDays(opts.days);
      const agent = parseAgent(opts.agent);
      const data = await mint(label, days, agent);
      if (isJson(program)) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      printSuccess(`MCP token ${data.id} created (label "${data.label ?? label}").`);
      if (data.agent_id || agent) {
        const bound = data.agent_id || agent;
        printInfo(`Bound to agent ${bound}: it only ever acts as ${bound}. Set QUOX_AGENT_ID=${bound} in your MCP client; any other agent id is refused.`);
      }
      console.log('Token (shown once, store it now; it cannot be shown again):');
      console.log(data.token);
      console.log(`Expires: ${data.expires_at || 'no expiry'}`);
      printInfo(`Revoke it any time with: quox mcp token revoke ${data.id}`);
    });

  token
    .command('list')
    .description('List your MCP tokens (id, label, bound agent, created, last used, expiry, revoked); never shows a token value')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('mcp.tokens.list');
      const data = await client.get(ep.path, { service: ep.service });
      const tokens = Array.isArray(data?.tokens) ? data.tokens : [];
      formatOutput({
        columns: ['id', 'label', 'agent_id', 'created_at', 'last_used_at', 'expires_at', 'revoked_at'],
        headers: ['ID', 'Label', 'Agent', 'Created', 'Last used', 'Expires', 'Revoked'],
        rows: tokens.map((t) => ({
          id: t.id,
          label: t.label,
          agent_id: t.agent_id || 'any',
          created_at: t.created_at || '',
          last_used_at: t.last_used_at || 'never',
          expires_at: t.expires_at || 'no expiry',
          revoked_at: t.revoked_at || 'no',
        })),
      }, { format: program.opts().output, raw: tokens, emptyMessage: 'No MCP tokens. Create one with: quox mcp token create --label <text>' });
    });

  token
    .command('revoke')
    .description('Revoke one of your MCP tokens (takes effect at the collector straight away)')
    .argument('<id>', 'token id from `quox mcp token list`')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mcp.tokens.revoke', { id });
      try {
        await client.delete(ep.path, { service: ep.service });
      } catch (err) {
        if (err?.status === 404) throw new QuoxError(`MCP token ${id} not found or already revoked.`, 1);
        throw err;
      }
      printSuccess(`MCP token ${id} revoked.`);
    });

  mcp
    .command('bundle')
    .description('Download a personalised QuoxMCP bundle (.mcpb) for Claude Desktop. It mints a NEW MCP token and embeds a live MCP token in the file: treat the file as a secret (written 0600, never printed)')
    .option('--out <path>', `where to save it (-o <path> also works); default ./${DEFAULT_BUNDLE}`)
    .option('--label <text>', 'label for the token minted into the bundle', 'Claude Desktop')
    .option('--days <n>', `days until the embedded token expires, 1 to ${MAX_DAYS} (default ${MAX_DAYS})`)
    .option('--agent <id>', `bind the embedded token to one agent and set the bundle's agent id to match: it acts only as that agent, within your own rights. Expires in ${BOUND_DEFAULT_DAYS} days unless --days (max ${MAX_DAYS})`)
    .option('--collector-url <url>', 'collector URL the bundle will call (default: this profile\'s collector URL)')
    .option('--force', 'overwrite an existing file')
    .addHelpText('after', '\nThe bundle embeds a live MCP token. Anyone holding the file can act as you over MCP until the token\nexpires or you revoke it (quox mcp token revoke <id>). Do not commit or share it.\n')
    .action(async (opts) => {
      auth.requireAuth();
      const label = parseLabel(opts.label);
      const days = parseDays(opts.days);
      const agent = parseAgent(opts.agent);
      const collectorUrl = opts.collectorUrl || config?.getServiceUrl?.('collector');
      try {
        if (!collectorUrl) throw new Error('missing');
        new URL(collectorUrl);
      } catch {
        throw new QuoxError(`--collector-url must be a valid URL (got "${collectorUrl ?? ''}")`, 1);
      }
      const g = program.opts().output;
      const outArg = opts.out || (g && !OUTPUT_FORMATS.includes(g) ? g : undefined) || DEFAULT_BUNDLE;
      const target = resolve(ctx.cwd || process.cwd(), outArg);
      if (existsSync(target) && !opts.force) throw new QuoxError(`${target} already exists. Use --force to overwrite.`, 1);

      const minted = await mint(label, days, agent);
      const revokeMinted = async () => {
        try {
          const rep = resolveEndpoint('mcp.tokens.revoke', { id: minted.id });
          await client.delete(rep.path, { service: rep.service });
          printWarning(`Revoked the token minted for this bundle (${minted.id}).`);
        } catch {
          printWarning(`Could not revoke the token minted for this bundle; revoke it with: quox mcp token revoke ${minted.id}`);
        }
      };

      // A bound token must be bound to exactly the agent asked for, or the bundle would carry an agent id the
      // collector refuses (403 mcp_token_agent_mismatch) or, worse, an unbound token the caller thought was narrow.
      if (agent !== undefined && minted.agent_id !== agent) {
        await revokeMinted();
        throw new QuoxError(`The token came back bound to "${minted.agent_id ?? 'any agent'}", not "${agent}"; no bundle was written.`, 1);
      }
      const bundleAgent = agent ?? 'quox';

      const bep = resolveEndpoint('mcp.bundle');
      let buf;
      try {
        const res = await client.post(bep.path, {
          service: bep.service,
          raw: true,
          sensitive: true,
          timeout: 120000,
          body: { token: minted.token, collector_url: collectorUrl, agent_id: bundleAgent },
        });
        if (!res.ok) {
          let detail = '';
          try { const b = await res.json(); detail = b?.message || b?.error || ''; } catch { /* non-JSON body */ }
          throw new QuoxError(`Bundle generation failed: HTTP ${res.status}${detail ? ` (${detail})` : ''}.`, 1);
        }
        buf = Buffer.from(await res.arrayBuffer());
      } catch (err) {
        await revokeMinted();
        throw err;
      }

      writeFileSync(target, buf, { mode: 0o600 });
      chmodSync(target, 0o600); // mode only applies on create; --force over an existing file must tighten it too
      if (isJson(program)) {
        console.log(JSON.stringify({ path: target, bytes: buf.length, token_id: minted.id, agent_id: agent ?? null, expires_at: minted.expires_at ?? null, collector_url: collectorUrl }, null, 2));
        return;
      }
      printSuccess(`Saved ${target} (${buf.length} bytes, mode 0600).`);
      console.log(`It embeds MCP token ${minted.id} (expires ${minted.expires_at || 'never'}) and calls ${collectorUrl}.`);
      if (agent !== undefined) printInfo(`The token is bound to agent ${agent}: the bundle only ever acts as ${agent}.`);
      console.log('Open the file with Claude Desktop to install QuoxMCP. Treat it as a secret.');
      printInfo(`Revoke it any time with: quox mcp token revoke ${minted.id}`);
    });
}
