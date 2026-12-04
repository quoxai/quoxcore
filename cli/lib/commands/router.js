/**
 * `quox router` : read-only MikroTik RouterOS views via the NETWATCH tools (ROUTEROS-WIRE).
 *
 *   quox router health                    CPU, memory, temperature, uptime
 *   quox router leases                    DHCP leases
 *   quox router pools                     DHCP pool usage
 *   quox router conflicts                 IP address conflicts (ARP vs DHCP leases)
 *   quox router free-ip [--count n] [--pool name]   spare addresses for static use (reserves nothing)
 *   quox router vpn                       VPN tunnel health (WireGuard + IPsec)
 *   quox router wireguard                 WireGuard peers and whether they are connected
 *   quox router inventory                 routers and the devices connected to them
 *   quox router trust --show              the router's current TLS fingerprint (sends NO credentials; pins nothing)
 *   quox router pin show                  this org's own router TLS pin and which pin is in effect
 *   quox router pin set <sha256>          pin this org's router certificate (org admin; audited)
 *   quox router pin clear                 remove this org's pin (org admin; audited)
 *   quox router config show               this org's router connection (host, port, user; never the password)
 *   quox router config set --host <h> [--port 443] [--no-ssl] --user <u> --password-stdin
 *                                         set it (org admin; tested on the router before it is saved; audited)
 *
 * The read views are one tool call through POST /api/v1/tools/execute. No verb writes to the router;
 * `router pin set|clear` write only this org's pin record on the collector (quoxai/quox#1752);
 * `router config set` writes only this org's router connection record (FND_01M84P0TYH9PZZH51GWA7DC92D).
 * Engine: lib/core/router.js.
 */
import { resolveOrgId } from './helpers.js';
import { ROUTER_TOOLS, ROUTER_FORMATTERS, makeRouterExec, formatTrust, formatPin, normaliseRouterPin } from '../core/router.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { withStepUp } from '../core/stepUpPrompt.js';
import { QuoxApiError, QuoxError } from '../core/errors.js';
import { readStdin as readProcessStdin } from '../quoxon/print.js';

const DESCRIPTIONS = {
  health: 'Router CPU, memory, temperature and uptime (read only)',
  leases: 'DHCP leases: which devices hold an address (read only)',
  pools: 'DHCP pool usage: size, used, free (read only)',
  conflicts: 'IP address conflicts seen by the router, ARP vs DHCP leases (read only)',
  'free-ip': 'Spare pool addresses for static assignment; reserves nothing (read only)',
  vpn: 'VPN tunnel health, WireGuard and IPsec (read only)',
  wireguard: 'WireGuard peers and whether each is connected (read only)',
  inventory: 'MikroTik routers and the devices connected to them (read only)',
};

/** A pin route answer is only trusted on success:true; anything else (403 non-admin, 400 bad digest) is said plainly. */
function pinAnswer(data) {
  if (!data || data.success !== true) {
    throw new Error(`router pin: the collector refused (${(data && (data.detail || data.error)) || 'no answer'})`);
  }
  return data;
}

/** The non-secret fields of a router config answer. The password is never printed, whatever the server sent. */
function configView(data) {
  if (!data || data.configured !== true) return { success: data?.success ?? true, configured: false };
  const v = { success: true, configured: true, host: data.host, port: data.port, useSSL: data.useSSL, username: data.username };
  if (data.updatedAt) v.updatedAt = data.updatedAt;
  return v;
}

function configLines(v) {
  if (!v.configured) return ['No router is configured for this org. An org admin can set one with `quox router config set --host <h> --user <u> --password-stdin`.'];
  return [
    `Router: ${v.host}:${v.port ?? '-'} (${v.useSSL === false ? 'plain HTTP' : 'HTTPS'})`,
    `User:   ${v.username ?? '-'}`,
    ...(v.updatedAt ? [`Updated: ${v.updatedAt}`] : []),
    'The password is stored on the collector and is never shown.',
  ];
}

/** errorContract for `router config set`: status first, then plain words. Never the raw body, never the password. */
async function configSetCall(fn) {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof QuoxApiError)) throw e;
    const body = e.body && typeof e.body === 'object' ? e.body : {};
    const exit = e.exitCode ?? 1;
    const plain = (x) => (typeof x === 'string' && x.length < 300 && !/[{}]/.test(x) ? x : null);
    if (e.status === 403) {
      throw new QuoxError("403: only an org admin can change this org's router. Ask an org owner or admin to run this.", exit);
    }
    if (e.status === 422) {
      const why = plain(body.error) || plain(e.message) || 'no reason given';
      throw new QuoxError(`422: the router test failed (${why}), so nothing was saved. Check the host, port, user and password, then try again.`, exit);
    }
    if (e.status === 400) {
      const said = plain(body.error) || plain(e.message) || 'the request was not valid';
      throw new QuoxError(`400: Could not set this org's router: ${said}.`, exit);
    }
    throw e;
  }
}

export function registerRouterCommands(program, ctx) {
  const { client, auth } = ctx;
  const json = () => program.opts().output === 'json';

  const router = program
    .command('router')
    .description('MikroTik RouterOS read-only views via NETWATCH (health, DHCP, VPN, inventory)');

  for (const verb of Object.keys(ROUTER_TOOLS)) {
    const cmd = router.command(verb).description(DESCRIPTIONS[verb]);
    if (verb === 'free-ip') {
      cmd.option('--count <n>', 'how many addresses (1-20)', '3').option('--pool <name>', 'only this DHCP pool');
    }
    cmd.action(async (opts = {}) => {
      auth.requireAuth();
      const exec = makeRouterExec({ client, orgId: resolveOrgId(auth, program) });
      const input = {};
      if (verb === 'free-ip') {
        const n = Number.parseInt(opts.count, 10);
        if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error('--count must be a whole number from 1 to 20');
        input.count = n;
        if (opts.pool) input.pool = String(opts.pool);
      }
      const p = await exec(ROUTER_TOOLS[verb], input);
      if (json()) console.log(JSON.stringify(p, null, 2));
      else console.log(ROUTER_FORMATTERS[verb](p).join('\n'));
    });
  }

  // quoxai/quox#1236: the operator reads the endpoint's fingerprint here (no credentials sent),
  // compares it out of band, then pins it (`quox router pin set`, per org, quox#1752) or sets MIKROTIK_TLS_PIN for the
  // whole instance. This verb never pins.
  router
    .command('trust')
    .description("Show the router's current TLS fingerprint, sending no credentials (never pins; pin it with `quox router pin set`)")
    .option('--show', "print the fingerprint the router's HTTPS endpoint presents now")
    .action(async (opts = {}) => {
      auth.requireAuth();
      if (!opts.show) {
        throw new Error('quox router trust only has --show. It never pins anything: compare the fingerprint out of band, then pin it with `quox router pin set <sha256>` (org admin).');
      }
      const ep = resolveEndpoint('router.tlsFingerprint');
      const data = await client.get(ep.path, { service: ep.service, query: { org_id: resolveOrgId(auth, program) } });
      if (json()) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(formatTrust(data).join('\n'));
    });

  // quoxai/quox#1752: this org's OWN pin, so one org can trust its self-signed router without
  // MIKROTIK_TLS_PIN trusting it for every org. set/clear are org-admin writes, audited server-side.
  const pin = router
    .command('pin')
    .description("This org's own router TLS certificate pin: show, set or clear it (set and clear need an org admin)");

  pin
    .command('show')
    .description("Show this org's router TLS pin and which pin is in effect (read only)")
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('router.tlsPin.show');
      const data = pinAnswer(await client.get(ep.path, { service: ep.service }));
      if (json()) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(formatPin(data).join('\n'));
    });

  pin
    .command('set <sha256>')
    .description("Pin this org's router to one certificate SHA-256 (from `quox router trust --show`, checked on the router first); org admin only")
    .action(async (sha256) => {
      auth.requireAuth();
      const hex = normaliseRouterPin(sha256);
      if (!hex) throw new Error('give one SHA-256 certificate fingerprint: 64 hex characters, colons optional (read it with `quox router trust --show`)');
      const ep = resolveEndpoint('router.tlsPin.set');
      // VULCAN: the collector requires a step-up (scope override); ask for the PIN on a hidden prompt and retry once.
      const data = pinAnswer(await withStepUp(
        (headers) => client.put(ep.path, { service: ep.service, headers, body: { fingerprint: hex } }),
        { client, orgId: auth.getOrgId?.(program.opts().org) || null, scope: 'override', io: ctx.stepUpIO, what: "Pinning this org's router certificate" },
      ));
      if (json()) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(['Pinned. This org now trusts only the router presenting this certificate.', ...formatPin(data)].join('\n'));
    });

  pin
    .command('clear')
    .description("Remove this org's router TLS pin (falls back to the instance pin, if any); org admin only")
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('router.tlsPin.clear');
      const data = pinAnswer(await withStepUp(
        (headers) => client.delete(ep.path, { service: ep.service, headers }),
        { client, orgId: auth.getOrgId?.(program.opts().org) || null, scope: 'override', io: ctx.stepUpIO, what: "Clearing this org's router pin" },
      ));
      if (json()) { console.log(JSON.stringify(data, null, 2)); return; }
      const head = data.cleared ? "This org's router pin was cleared." : 'This org had no router pin; nothing changed.';
      console.log([head, formatPin({ org_pin: null, effective: data.effective }).slice(1)].flat().join('\n'));
    });

  // VULCAN FND_01M84P0TYH9PZZH51GWA7DC92D: the org's router connection. set is a human org-admin write
  // (the collector refuses members, service keys and agent tokens), tested on the router before it is
  // saved. The password is read from stdin only: never argv (process lists), env or a file path.
  const config = router
    .command('config')
    .description("This org's router connection: show it, or set it (set needs an org admin)");

  config
    .command('show')
    .description("Show this org's router host, port and user (read only; never the password)")
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('router.config.show');
      const v = configView(await client.get(ep.path, { service: ep.service }));
      if (json()) { console.log(JSON.stringify(v, null, 2)); return; }
      console.log(configLines(v).join('\n'));
    });

  config
    .command('set')
    .description("Set this org's router connection; it is tested on the router before it is saved (org admin only)")
    .requiredOption('--host <host>', 'router address (hostname or IP)')
    .option('--port <n>', 'router REST port', '443')
    .option('--no-ssl', 'use plain HTTP instead of HTTPS')
    .requiredOption('--user <name>', 'router login user')
    .option('--password-stdin', 'read the router password from stdin, one line (the only way to give it)')
    .action(async (opts = {}) => {
      auth.requireAuth();
      if (!opts.passwordStdin) {
        throw new Error('give the router password on stdin with --password-stdin (it is never taken from an argument, env var or file path)');
      }
      const port = Number.parseInt(String(opts.port), 10);
      if (!/^\d+$/.test(String(opts.port)) || port < 1 || port > 65535) throw new Error('--port must be a whole number from 1 to 65535');
      const raw = await (ctx.readStdin ? ctx.readStdin() : readProcessStdin());
      const password = String(raw || '').replace(/\r?\n$/, '');
      if (!password) throw new Error('no password on stdin: pipe it in, for example `printf %s "$PW" | quox router config set ... --password-stdin`');
      const ep = resolveEndpoint('router.config.set');
      const body = { host: String(opts.host), port, useSSL: opts.ssl !== false, username: String(opts.user), password };
      const data = await configSetCall(() => client.put(ep.path, { service: ep.service, body }));
      if (!data || data.success !== true) {
        throw new Error(`router config: the collector refused (${(data && (data.detail || data.error)) || 'no answer'})`);
      }
      const v = configView(data);
      if (json()) { console.log(JSON.stringify(v, null, 2)); return; }
      console.log(['Saved. The router answered the test with these credentials.', ...configLines(v)].join('\n'));
    });
}
