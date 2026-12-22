/**
 * Admin commands: config, keys, services, logs, stats, retention
 */

import { formatOutput, formatDetail, printSuccess } from '../core/output.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { withStepUp } from '../core/stepUpPrompt.js';
import { announce, announceFailure } from '../core/announce.js';
import { resolveOrgId } from './helpers.js';
import { confirmInteractive } from '../core/confirm.js';

export function registerAdminCommands(program, ctx) {
  const { client, auth } = ctx;

  const admin = program
    .command('admin')
    .description('Platform administration');

  // QORTEX-VNEXT P7 (2026-11-15): which orgs QuoxDream runs for, the instance setting behind QUOXDREAM_ORGS (owner
  // rule: no env-only switches). The server allows a human instance admin only. Changes apply on the next tick while
  // QuoxBrain has at least one listed org; listing the very first org needs a QuoxBrain restart.
  const orgs = admin.command('dream-orgs').description('Which orgs QuoxDream (memory consolidation) runs for: show, add, remove. Human instance admin only');
  const readOrgs = async () => {
    const ep = resolveEndpoint('brain.dream.orgs.get');
    return client.get(ep.path, { service: ep.service });
  };
  const writeOrgs = async (list) => {
    const ep = resolveEndpoint('brain.dream.orgs.set');
    return client.put(ep.path, { service: ep.service, body: { orgs: list } });
  };
  orgs.command('show').description('Show the orgs QuoxDream runs for').action(async () => {
    auth.requireAuth();
    const data = await readOrgs();
    if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
    if (!data.stored) { console.log('No list is stored, so QuoxBrain uses its env QUOXDREAM_ORGS (empty means no org runs).'); return; }
    console.log(data.orgs.length ? `QuoxDream runs for: ${data.orgs.join(', ')}` : 'QuoxDream runs for no org (the stored list is empty).');
  });
  orgs.command('add').argument('<org>', 'org id').description('Let QuoxDream run for an org').action(async (org) => {
    auth.requireAuth();
    const cur = await readOrgs();
    const list = [...new Set([...(cur.orgs || []), org])];
    const out = await writeOrgs(list);
    printSuccess(`QuoxDream runs for: ${(out.orgs || list).join(', ')}`);
  });
  orgs.command('remove').argument('<org>', 'org id').description('Stop QuoxDream running for an org').action(async (org) => {
    auth.requireAuth();
    const cur = await readOrgs();
    const list = (cur.orgs || []).filter((o) => o !== org);
    const out = await writeOrgs(list);
    const left = out.orgs || list;
    printSuccess(left.length ? `QuoxDream runs for: ${left.join(', ')}` : 'QuoxDream runs for no org now.');
  });

  // DEVSUITE-TERMINAL P8: browser terminal sessions running in the quox-webterm sandbox (the /cli page). The server
  // allows a human instance admin only.
  const wt = admin.command('webterm').description('Browser terminal sessions in the Quox CLI sandbox: list, kill. Human instance admin only');
  wt.command('sessions').description('List browser terminal sessions: who, which app, age and idle time').action(async () => {
    auth.requireAuth();
    const ep = resolveEndpoint('admin.webterm.sessions');
    const data = await client.get(ep.path, { service: ep.service });
    if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
    if (data.sandbox !== 'reachable') {
      console.log('The browser terminal sandbox is not running, so browser terminals run in the server itself (owner and admin only).');
      return;
    }
    const mins = (ms) => `${Math.round((Number(ms) || 0) / 60000)}m`;
    const rows = (data.sessions || []).map((s) => ({ ...s, age: mins(s.ageMs), idle: mins(s.idleMs) }));
    if (!rows.length) { console.log('No browser terminal sessions are running.'); return; }
    formatOutput({
      columns: ['id', 'userId', 'orgId', 'app', 'age', 'idle'],
      headers: ['Session', 'User', 'Org', 'App', 'Age', 'Idle'],
      rows,
    }, { format: program.opts().output });
  });
  wt.command('kill').argument('<id>', 'session id from `quox admin webterm sessions`').description('End one browser terminal session').action(async (id) => {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('That is not a session id (see `quox admin webterm sessions`)');
    auth.requireAuth();
    const ep = resolveEndpoint('admin.webterm.kill', { id });
    await client.post(ep.path, { service: ep.service });
    printSuccess(`Ended browser terminal session ${id}`);
  });

  // DEVSUITE-TERMINAL P13: the web terminal reaches a host over SSH only when it is on the caller org's SSH host list,
  // with its host key pinned (StrictHostKeyChecking=yes, never trust on first use). Writes: the instance owner only.
  const SSH_HOST_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/;
  const SSH_KEY_TYPES = new Set(['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
    'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com']);
  const checkHostId = (hostId) => {
    if (!SSH_HOST_ID_RE.test(hostId)) throw new Error('That is not a host id (see `quox fleet hosts`)');
  };
  const checkHostKey = (k) => {
    const parts = typeof k === 'string' && !/[\r\n\0]/.test(k) ? k.trim().split(/[ \t]+/) : [];
    if (parts.length < 2 || !SSH_KEY_TYPES.has(parts[0]) || !/^[A-Za-z0-9+/]+={0,2}$/.test(parts[1])) {
      throw new Error('--key must be one OpenSSH public host key line: "<type> <base64>" (for example from `ssh-keyscan -t ed25519 <ip>` checked against the host)');
    }
  };
  wt.command('ssh-hosts').description("List this org's web terminal SSH hosts and their pinned host keys").action(async () => {
    auth.requireAuth();
    const ep = resolveEndpoint('admin.webterm.ssh_hosts.list');
    const data = await client.get(ep.path, { service: ep.service });
    if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
    const rows = (data.hosts || []).map((h) => ({ host_id: h.host_id, host_key: h.host_key || '(no pinned key: will not connect)' }));
    if (!rows.length) { console.log('No hosts are on this org\'s SSH host list, so the web terminal reaches no host over SSH.'); return; }
    formatOutput({ columns: ['host_id', 'host_key'], headers: ['Host', 'Pinned host key'], rows }, { format: program.opts().output });
  });
  wt.command('ssh-host-add').argument('<hostId>', 'Bastion host id').requiredOption('--key <line>', 'the host\'s OpenSSH public host key line ("<type> <base64>"), checked out of band')
    .description('Put a host on this org\'s web terminal SSH host list with its pinned host key (instance owner only)')
    .action(async (hostId, opts) => {
      checkHostId(hostId);
      checkHostKey(opts.key);
      auth.requireAuth();
      const ep = resolveEndpoint('admin.webterm.ssh_hosts.pin', { hostId });
      const out = await client.put(ep.path, { service: ep.service, body: { host_key: opts.key } });
      printSuccess(`Pinned ${out.host_id || hostId}: ${out.host_key || opts.key}`);
    });
  wt.command('ssh-host-remove').argument('<hostId>', 'host id from `quox admin webterm ssh-hosts`')
    .description('Take a host off this org\'s web terminal SSH host list (instance owner only)')
    .action(async (hostId) => {
      checkHostId(hostId);
      auth.requireAuth();
      const ep = resolveEndpoint('admin.webterm.ssh_hosts.unpin', { hostId });
      await client.delete(ep.path, { service: ep.service });
      printSuccess(`Removed ${hostId} from the SSH host list`);
    });

  // HYPERION-NEXT P12 (owner rule: no env-only switches): which orgs may reach exactly which host:port inside this
  // instance's own infrastructure networks (PROXMOX_ORG_INFRA_CIDRS) from an org Proxmox or RouterOS connection. The
  // env PROXMOX_ORG_INFRA_EXCEPTIONS stays the seed (shown as source env, not removable here). Server: instance admin,
  // human only; add/remove ask for your step-up PIN and are audited.
  const egress = admin.command('egress').description('Organisation egress into this instance\'s own infrastructure: exceptions list|add|remove, cidrs. Instance admin only');
  const exc = egress.command('exceptions').description('Per-organisation host:port exceptions to the instance infrastructure networks');
  const checkHostPort = (hp) => {
    const s = typeof hp === 'string' ? hp.trim() : '';
    const m = s.match(/^\[([0-9A-Fa-f:.]+)\]:(\d{1,5})$/) || s.match(/^([A-Za-z0-9.-]+):(\d{1,5})$/);
    const port = m ? Number(m[2]) : 0;
    if (!m || !(port >= 1 && port <= 65535) || (m[1].includes(':') && !s.startsWith('['))) {
      throw new Error('host:port must be an IP address or hostname and a port from 1 to 65535 (IPv6 in brackets, e.g. [2001:db8::5]:8006)');
    }
    return s;
  };
  const checkOrg = (orgId) => {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) throw new Error('That is not an org id (1-64 characters of A-Z, a-z, 0-9, _ or -)');
  };
  exc.command('list').description('List every exception: org, host:port, source (env or setting), who added it, when and why').action(async () => {
    auth.requireAuth();
    const ep = resolveEndpoint('admin.egress.exceptions.list');
    const data = await client.get(ep.path, { service: ep.service });
    if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
    const rows = (data.exceptions || []).map((r) => ({
      org_id: r.org_id, host_port: r.host_port, source: r.source, added_by: r.added_by || '-', added_at: r.added_at || '-', reason: r.reason || '-',
    }));
    if (data.store_error) console.log(`Warning: ${data.store_note || 'the exceptions store is unreadable and grants nothing.'} (${data.store_error})`);
    if (!rows.length) { console.log('No organisation has an infrastructure egress exception.'); return; }
    formatOutput({
      columns: ['org_id', 'host_port', 'source', 'added_by', 'added_at', 'reason'],
      headers: ['Org', 'Host:port', 'Source', 'Added by', 'Added at', 'Reason'],
      rows,
    }, { format: program.opts().output });
    if (rows.some((r) => r.source === 'env')) console.log('Source env = the env seed PROXMOX_ORG_INFRA_EXCEPTIONS: this verb cannot remove it (an operator edits the env and recreates the collector and auth).');
  });
  exc.command('add').argument('<orgId>', 'the organisation id').argument('<hostPort>', 'exact host:port, e.g. 198.51.100.20:8006 or [2001:db8::5]:8006')
    .requiredOption('--reason <text>', 'why this organisation may reach this host:port (recorded in the audit trail)')
    .description('Let one organisation reach exactly one host:port inside the instance infrastructure networks (asks for your step-up PIN; audited)')
    .action(async (orgId, hostPort, opts) => {
      checkOrg(orgId);
      const hp = checkHostPort(hostPort);
      const reason = String(opts.reason || '').trim();
      if (!reason) throw new Error('--reason must not be empty');
      auth.requireAuth();
      const callerOrg = resolveOrgId(auth, program);
      const ep = resolveEndpoint('admin.egress.exceptions.add');
      let data;
      try {
        data = await withStepUp(
          (headers) => client.post(ep.path, { service: ep.service, headers, body: { org_id: orgId, host_port: hp, reason } }),
          { client, orgId: callerOrg, scope: 'override', io: ctx.stepUpIO, what: 'Adding an organisation egress exception' },
        );
      } catch (err) {
        announceFailure('quox', `admin egress exceptions add ${orgId} ${hp}`, err);
        throw err;
      }
      const row = data.exception || {};
      announce('quox', `admin egress exceptions add ${orgId} ${row.host_port || hp}`, { result: data.added ? 'added' : 'already there' });
      printSuccess(data.added
        ? `${orgId} may now reach ${row.host_port || hp}. Reason recorded in the audit trail.`
        : `${orgId} already had an exception for ${row.host_port || hp}; nothing changed.`);
    });
  exc.command('remove').argument('<orgId>', 'the organisation id').argument('<hostPort>', 'the host:port from `quox admin egress exceptions list`')
    .description('Take away a stored exception (asks for your step-up PIN; audited). An env-seeded one cannot be removed here')
    .action(async (orgId, hostPort) => {
      checkOrg(orgId);
      const hp = checkHostPort(hostPort);
      auth.requireAuth();
      const callerOrg = resolveOrgId(auth, program);
      const ep = resolveEndpoint('admin.egress.exceptions.remove');
      let data;
      try {
        data = await withStepUp(
          (headers) => client.delete(ep.path, { service: ep.service, headers, body: { org_id: orgId, host_port: hp } }),
          { client, orgId: callerOrg, scope: 'override', io: ctx.stepUpIO, what: 'Removing an organisation egress exception' },
        );
      } catch (err) {
        announceFailure('quox', `admin egress exceptions remove ${orgId} ${hp}`, err);
        throw err;
      }
      announce('quox', `admin egress exceptions remove ${orgId} ${data.host_port || hp}`, { result: 'removed' });
      printSuccess(data.still_granted_by_env
        ? `Removed the stored exception, but ${orgId} still reaches ${data.host_port || hp} through the env seed PROXMOX_ORG_INFRA_EXCEPTIONS.`
        : `${orgId} can no longer reach ${data.host_port || hp}.`);
    });
  egress.command('cidrs').description('Show the instance infrastructure networks (PROXMOX_ORG_INFRA_CIDRS), read-only').action(async () => {
    auth.requireAuth();
    const ep = resolveEndpoint('admin.egress.cidrs');
    const data = await client.get(ep.path, { service: ep.service });
    if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
    const list = data.cidrs || [];
    console.log(list.length
      ? `Instance infrastructure networks (${data.key}, from ${data.source}): ${list.join(', ')}`
      : `No instance infrastructure networks are set (${data.key} is empty), so no address is refused as infrastructure.`);
    if (data.valid === false) console.log('Warning: this value is malformed, so every organisation Proxmox connection is refused until an operator fixes it.');
    else console.log('Read-only: an operator sets this in the env. Grant one organisation one host:port with `quox admin egress exceptions add`.');
  });

  // PROTECTED-HOSTS step 5 (owner card 01M95XY11QS5G18V0F1V14PXCD: an owner device is WATCH ONLY): the one list every
  // write, route, register and SSH path asks before touching a host. Server: list = instance owner or operator-org
  // admin; add/remove = the instance owner, human, with the step-up PIN; audited with labels and counts only.
  const ph = admin.command('protected-hosts').description('Owner devices Quox may only watch, never write to, route to, register or SSH into: list, add, remove. Instance owner only');
  const collect = (v, prev) => [...(prev || []), v];
  ph.command('list').description('List the protected hosts: label, policy and how many identifiers each one matches on').action(async () => {
    auth.requireAuth();
    const ep = resolveEndpoint('admin.protected_hosts.list');
    const data = await client.get(ep.path, { service: ep.service });
    if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
    const rows = (data.entries || []).map((e) => {
      const c = e.counts || {};
      return { label: e.label, policy: e.policy, fingerprints: c.fingerprints || 0, tailscale: c.tailscale_node_ids || 0, hostnames: c.hostnames || 0, ips: c.ips || 0 };
    });
    if (!rows.length) { console.log('No host is protected: nothing is on the protected-host list.'); return; }
    formatOutput({
      columns: ['label', 'policy', 'fingerprints', 'tailscale', 'hostnames', 'ips'],
      headers: ['Label', 'Policy', 'Fingerprints', 'Tailscale nodes', 'Hostnames', 'IPs'],
      rows,
    }, { format: program.opts().output });
  });
  ph.command('add').requiredOption('--label <name>', 'a name for the device (letters, digits, ., _ or -)')
    .option('--policy <policy>', 'what Quox may do with it', 'watch_only')
    .option('--fingerprint <sha256>', 'SSH host-key fingerprint "SHA256:<base64>" (repeatable)', collect, [])
    .option('--host-key <line>', 'OpenSSH public host key line "<type> <base64>", stored as its fingerprint (repeatable)', collect, [])
    .option('--tailscale-node <id>', 'Tailscale node id (repeatable)', collect, [])
    .option('--hostname <name>', 'hostname or DNS name (repeatable)', collect, [])
    .option('--ip <address>', 'IPv4 or IPv6 address (repeatable)', collect, [])
    .description('Protect a device: Quox may only watch it (instance owner; asks for your step-up PIN; audited)')
    .action(async (opts) => {
      const body = {
        label: String(opts.label || '').trim(), policy: opts.policy,
        ips: opts.ip, hostnames: opts.hostname, tailscale_node_ids: opts.tailscaleNode, fingerprints: opts.fingerprint, host_keys: opts.hostKey,
      };
      if (!body.label) throw new Error('--label must not be empty');
      if (!['ips', 'hostnames', 'tailscale_node_ids', 'fingerprints', 'host_keys'].some((k) => body[k].length)) {
        throw new Error('Give at least one identifier: --ip, --hostname, --tailscale-node, --fingerprint or --host-key');
      }
      auth.requireAuth();
      const callerOrg = resolveOrgId(auth, program);
      const ep = resolveEndpoint('admin.protected_hosts.add');
      let data;
      try {
        data = await withStepUp(
          (headers) => client.post(ep.path, { service: ep.service, headers, body }),
          { client, orgId: callerOrg, scope: 'override', io: ctx.stepUpIO, what: 'Protecting a host' },
        );
      } catch (err) {
        announceFailure('quox', `admin protected-hosts add ${body.label}`, err);
        throw err;
      }
      const e = data.entry || {};
      const c = e.counts || {};
      const n = (c.fingerprints || 0) + (c.tailscale_node_ids || 0) + (c.hostnames || 0) + (c.ips || 0);
      announce('quox', `admin protected-hosts add ${e.label || body.label}`, { result: 'protected' });
      printSuccess(`${e.label || body.label} is protected (${e.policy || body.policy}), matched on ${n} identifier${n === 1 ? '' : 's'}. Quox may only watch it.`);
    });
  ph.command('remove').argument('<label>', 'the label from `quox admin protected-hosts list`')
    .description('Take a device off the protected-host list (instance owner; asks for your step-up PIN; audited)')
    .action(async (label) => {
      auth.requireAuth();
      const callerOrg = resolveOrgId(auth, program);
      const ep = resolveEndpoint('admin.protected_hosts.remove', { label });
      let data;
      try {
        data = await withStepUp(
          (headers) => client.delete(ep.path, { service: ep.service, headers }),
          { client, orgId: callerOrg, scope: 'override', io: ctx.stepUpIO, what: 'Removing a protected host' },
        );
      } catch (err) {
        announceFailure('quox', `admin protected-hosts remove ${label}`, err);
        throw err;
      }
      announce('quox', `admin protected-hosts remove ${label}`, { result: 'removed' });
      printSuccess(`${label} is no longer protected.${data.remaining === 0 ? ' The protected-host list is now empty.' : ''}`);
    });

  // Config
  const cfg = admin
    .command('config')
    .description('Manage platform configuration');

  cfg
    .command('get')
    .description('Get platform config (all keys, or one key)')
    .argument('[key]', 'show only this key')
    .action(async (key) => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('admin.config.list').path, { service: resolveEndpoint('admin.config.list').service });
      const config = data.config || data;
      if (key) {
        // quox#533: `get <key>` used to be rejected outright.
        // #1010: auth returns an ARRAY of { key, value, ... } rows; an object map is handled too.
        if (Array.isArray(config)) {
          const row = config.find((r) => r && r.key === key);
          if (!row) throw new Error(`config key "${key}" not found. Run \`quox admin config get\` to list all keys.`);
          formatDetail(row, { format: program.opts().output, title: 'Platform Config' });
          return;
        }
        if (!config || typeof config !== 'object' || !(key in config)) {
          throw new Error(`config key "${key}" not found. Run \`quox admin config get\` to list all keys.`);
        }
        formatDetail({ [key]: config[key] }, { format: program.opts().output, title: 'Platform Config' });
        return;
      }
      formatDetail(config, { format: program.opts().output, title: 'Platform Config' });
    });

  cfg
    .command('set')
    .description('Set a config value')
    .argument('<key>', 'config key')
    .argument('<value>', 'config value')
    .action(async (key, value) => {
      auth.requireAuth();
      await client.patch(resolveEndpoint('admin.config.update', { key }).path, { service: resolveEndpoint('admin.config.update', { key }).service, body: { value } });
      printSuccess(`Config ${key} updated.`);
    });

  // LICENSE-LAUNCH LL-6b: enforcement posture + break-glass. Parity with the
  // dashboard's Settings → Security → Enforcement panel. In production a
  // security gate switched off in the environment is enforced anyway unless an
  // unexpired break-glass record exists, so an operator needs to see and set
  // those records from the CLI too, not only from the browser.
  const enforcement = admin
    .command('enforcement')
    .description('Security enforcement posture and break-glass windows');

  enforcement
    .command('list')
    .description('Show every enforcement flag: what the environment asks for and what is actually enforced')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('admin.enforcement.list');
      const data = await client.get(ep.path, { service: ep.service });
      const rows = (data.flags || []).map((f) => ({
        key: f.key,
        env: f.env_enforced ? 'enforce' : 'off',
        effective: f.forced_on ? 'ENFORCED (forced)' : (f.enforced ? 'enforced' : 'off'),
        break_glass: f.break_glass ? `until ${f.break_glass.expires_at}` : '-',
        reason: f.break_glass ? f.break_glass.reason : '',
      }));
      formatOutput({
        columns: ['key', 'env', 'effective', 'break_glass', 'reason'],
        headers: ['Flag', 'Env', 'Effective', 'Break-glass', 'Reason'],
        rows,
      }, { format: program.opts().output });
    });

  enforcement
    .command('break-glass')
    .description('Open a bounded break-glass window so a gate may stay off in production')
    .argument('<flag>', 'enforcement flag, e.g. COLLECTOR_AUTH_ENFORCE')
    .requiredOption('--reason <reason>', 'why this gate has to be off (recorded against your account)')
    .option('--hours <hours>', 'window length in hours, 72 maximum', '4')
    .action(async (flag, opts) => {
      auth.requireAuth();
      const hours = Number(opts.hours);
      if (!Number.isFinite(hours) || hours <= 0) {
        throw new Error('--hours must be a positive number of hours (72 maximum)');
      }
      const ep = resolveEndpoint('admin.enforcement.break_glass.open');
      const data = await client.post(ep.path, {
        service: ep.service,
        body: {
          flag,
          reason: opts.reason,
          expires_at: new Date(Date.now() + hours * 3600_000).toISOString(),
        },
      });
      printSuccess(`Break-glass open for ${flag} until ${data.break_glass.expires_at}.`);
    });

  enforcement
    .command('clear')
    .description('Close a break-glass window early')
    .argument('<flag>', 'enforcement flag, e.g. COLLECTOR_AUTH_ENFORCE')
    .action(async (flag) => {
      auth.requireAuth();
      const ep = resolveEndpoint('admin.enforcement.break_glass.clear', { flag });
      const data = await client.delete(ep.path, { service: ep.service });
      printSuccess(data.cleared
        ? `Break-glass closed for ${flag}.`
        : `No break-glass window was open for ${flag}.`);
    });

  // QUOXPERTICUS P2: governed agent-identity mint (instance-admin only).
  const agentIdentity = admin
    .command('agent-identity')
    .description('Manage governed agent identities (agent-typed user + bound mcp token)');

  agentIdentity
    .command('mint')
    .description('Mint (or rotate) an agent identity; prints the raw token ONCE')
    .argument('<agentId>', 'agent id, e.g. quoxperticus')
    // NOT requiredOption: --org shadows the root program's global --org
    // <slug> (bin/quox.js). Commander's mandatory-option check runs BEFORE
    // the mergeShadowedGlobals preAction hook, so a requiredOption here
    // always fired "required option '--org' not specified" even when the
    // user supplied it (quox#457 sweep). Validated explicitly below instead.
    .option('--org <orgId>', 'org ULID the agent operates under')
    .option('--rotate', 'revoke the live token and issue a new one')
    .action(async (agentId, opts) => {
      auth.requireAuth();
      if (!opts.org || !String(opts.org).trim()) {
        throw new Error(
          'Missing --org <orgId>. Usage: quox admin agent-identity mint <agentId> --org <orgId>'
        );
      }
      const ep = resolveEndpoint('admin.agent_identity.mint');
      const data = await client.post(ep.path, {
        service: ep.service,
        body: { agent_id: agentId, org_id: opts.org, rotate: opts.rotate === true },
      });
      printSuccess(`Agent identity ${data.agent_id} ${data.rotated ? 'rotated' : 'minted'} (user ${data.user_id}).`);
      console.log('Raw token (shown ONCE, place it in the supervisor root-only env):');
      console.log(data.token);
    });

  // ADMIN-VERIFY-EMAIL: accounts with no real mailbox (test/service accounts) can never click the
  // emailed link, so they never see org invites. Instance-admin, human, step-up PIN (hidden prompt).
  const users = admin
    .command('users')
    .description('Instance user administration');

  users
    .command('verify-email')
    .description('Mark a user email verified (instance admin; asks for your step-up PIN; audited)')
    .argument('<email>', 'the email address to mark verified')
    .requiredOption('--reason <text>', 'why this address is verified without a mailbox (recorded in the audit log)')
    .option('--user-id <id>', 'refuse unless the email belongs to this user id')
    .action(async (email, opts) => {
      auth.requireAuth();
      const reason = String(opts.reason || '').trim();
      if (!reason) throw new Error('--reason must not be empty');
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('admin.users.verify_email');
      let data;
      try {
        data = await withStepUp(
          (headers) => client.post(ep.path, { service: ep.service, headers, body: { email, reason, ...(opts.userId ? { user_id: opts.userId } : {}) } }),
          { client, orgId, scope: 'override', io: ctx.stepUpIO, what: 'Verifying an email address' },
        );
      } catch (err) {
        announceFailure('quox', `admin verify-email ${email}`, err);
        throw err;
      }
      announce('quox', `admin verify-email ${email}`, { result: `verified · user ${data.user_id}` });
      printSuccess(`Email ${data.email} is now verified. Reason recorded in the audit log.`);
    });

  // AS-ORGDEL: delete ANY org as instance admin (stale scratch/proof orgs whose owner is gone). Human, step-up PIN,
  // reason recorded in the audit log; orgs on the instance keep list (org_delete_keep_ids) are refused by the server.
  const adminOrgs = admin
    .command('orgs')
    .description('Instance org administration');

  adminOrgs
    .command('delete')
    .description('Delete an organization (instance admin; asks y/N then your step-up PIN; audited)')
    .argument('<orgId>', 'the org id to delete')
    .requiredOption('--reason <text>', 'why this org is deleted (recorded in the audit log)')
    .option('--yes', 'skip the y/N (the step-up PIN is still asked)')
    .action(async (orgId, opts) => {
      auth.requireAuth();
      const reason = String(opts.reason || '').trim();
      if (!reason) throw new Error('--reason must not be empty');
      if (!(opts.yes || (program.opts && program.opts().yes))) {
        const ok = await confirmInteractive(`Delete organization ${orgId}? Members lose access and its licence slots are released.`, { flag: '--yes', purpose: 'confirm' });
        if (!ok) { console.log('Cancelled. Nothing was deleted.'); return; }
      }
      const callerOrg = resolveOrgId(auth, program);
      const ep = resolveEndpoint('admin.orgs.delete', { orgId });
      let data;
      try {
        data = await withStepUp(
          (headers) => client.delete(ep.path, { service: ep.service, headers, body: { reason } }),
          { client, orgId: callerOrg, scope: 'override', io: ctx.stepUpIO, what: 'Deleting an organization' },
        );
      } catch (err) {
        announceFailure('quox', `admin orgs delete ${orgId}`, err);
        throw err;
      }
      announce('quox', `admin orgs delete ${orgId}`, { result: `deleted · ${data.name} · ${data.slots_released} slot(s) released` });
      printSuccess(`Organization ${data.name} (${data.org_id}) is deleted. Reason recorded in the audit log.`);
    });

  // Email / SMTP (QCPRO-SMTP): instance email onboarding parity
  const email = admin
    .command('email')
    .description('Instance email delivery (SMTP)');

  email
    .command('status')
    .description('Show email delivery status (configured, from, last test)')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('admin.email.status');
      const data = await client.get(ep.path, { service: ep.service });
      formatDetail(data, { format: program.opts().output, title: 'Email Delivery' });
    });

  email
    .command('setup')
    .description('Configure instance SMTP (password encrypted at rest; omit --pass to keep the stored one)')
    .requiredOption('--host <host>', 'SMTP host')
    .option('--port <port>', 'SMTP port', '587')
    .option('--user <user>', 'SMTP username')
    .option('--pass <pass>', 'SMTP password')
    .requiredOption('--from <from>', 'From address, e.g. "QuoxCORE <noreply@acme.com>"')
    .option('--secure', 'Use TLS (direct TLS for 465, STARTTLS otherwise)', true)
    .option('--no-secure', 'Disable TLS')
    .action(async (opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('admin.email.smtp');
      await client.put(ep.path, {
        service: ep.service,
        body: {
          host: opts.host,
          port: Number(opts.port),
          user: opts.user || '',
          pass: opts.pass || '',
          from: opts.from,
          secure: !!opts.secure,
        },
      });
      printSuccess('SMTP configured. Run "quox admin email test" to verify delivery.');
    });

  email
    .command('test')
    .description('Send a test email and report the honest outcome')
    .option('--to <address>', 'Recipient (defaults to your account email)')
    .action(async (opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('admin.email.test');
      const result = await client.post(ep.path, { service: ep.service, body: opts.to ? { to: opts.to } : {} });
      if (result.delivered) {
        printSuccess(`Delivered (message id ${result.message_id || 'unknown'}).`);
      } else {
        console.error(`Not delivered: ${result.reason || 'unknown error'}`);
        process.exitCode = 1;
      }
    });

  // API Keys
  const keys = admin
    .command('key')
    .description('Manage API keys');

  keys
    .command('list')
    .description('List API keys')
    .action(async () => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('admin.keys.list').path, { service: resolveEndpoint('admin.keys.list').service });
      formatOutput({
        // fleet #392: api_keys has key_preview/last_used_at; prefix, role
        // and expires_at don't exist on this row at all.
        columns: ['id', 'name', 'key_preview', 'last_used_at', 'created_at'],
        headers: ['ID', 'Name', 'Preview', 'Last Used', 'Created'],
        rows: data.keys || data,
      }, { format: program.opts().output });
    });

  keys
    .command('create')
    .description('Create an API key')
    .requiredOption('--name <name>', 'key name')
    .option('--role <role>', 'key role', 'viewer')
    .option('--expires <date>', 'expiry date (ISO)')
    .action(async (options) => {
      auth.requireAuth();
      const body = { name: options.name, role: options.role };
      if (options.expires) body.expires_at = options.expires;
      const data = await client.post(resolveEndpoint('admin.keys.create').path, { service: resolveEndpoint('admin.keys.create').service, body });
      if (data.key || data.api_key) {
        const key = data.key || data.api_key;
        if (program.opts().output === 'json') {
          console.log(JSON.stringify({ key, id: data.id, name: data.name }));
        } else if (program.opts().output === 'quiet') {
          console.log(key);
        } else {
          console.log(`API Key: ${key}`);
          console.log('(Save this key now — it will not be shown again)');
        }
      } else {
        printSuccess('API key created.');
      }
    });

  keys
    .command('delete')
    .description('Delete an API key')
    .argument('<keyId>', 'key ID')
    .action(async (keyId) => {
      auth.requireAuth();
      await client.delete(resolveEndpoint('admin.keys.delete', { keyId }).path, { service: resolveEndpoint('admin.keys.delete', { keyId }).service });
      printSuccess('API key deleted.');
    });

  keys
    .command('test')
    .description('Test an API key')
    .argument('<keyId>', 'key ID')
    .action(async (keyId) => {
      auth.requireAuth();
      const data = await client.post(resolveEndpoint('admin.keys.test', { keyId }).path, { service: resolveEndpoint('admin.keys.test', { keyId }).service });
      printSuccess(data.valid ? 'API key is valid.' : 'API key test failed.');
    });

  // Services
  const services = admin
    .command('service')
    .description('Manage platform services');

  services
    .command('list')
    .description('List registered services')
    .action(async () => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('admin.services.list').path, { service: resolveEndpoint('admin.services.list').service });
      formatOutput({
        // fleet #392: services has health_endpoint/last_check_at, not
        // url/last_check.
        columns: ['id', 'name', 'status', 'health_endpoint', 'last_check_at'],
        headers: ['ID', 'Name', 'Status', 'Health URL', 'Last Check'],
        rows: data.services || data,
      }, { format: program.opts().output });
    });

  // Logs
  admin
    .command('logs')
    .description('View admin audit logs')
    .option('--action <action>', 'filter by action')
    .option('--limit <n>', 'max results', '50')
    .action(async (options) => {
      auth.requireAuth();
      const query = { limit: options.limit };
      if (options.action) query.action = options.action;
      const data = await client.get(resolveEndpoint('admin.logs.list').path, { service: resolveEndpoint('admin.logs.list').service, query });
      formatOutput({
        // fleet #392: system_logs has { created_at, service, level, message,
        // user_id } — none of timestamp/user_email/action/detail exist, so
        // all four columns were dashes.
        columns: ['created_at', 'service', 'level', 'message', 'user_id'],
        headers: ['Time', 'Service', 'Level', 'Message', 'User'],
        rows: data.logs || data.entries || data,
      }, { format: program.opts().output });
    });

  // Stats
  admin
    .command('stats')
    .description('Show platform statistics')
    .action(async () => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('admin.stats.list').path, { service: resolveEndpoint('admin.stats.list').service });
      formatDetail(data.stats || data, { format: program.opts().output, title: 'Platform Stats' });
    });

  // Retention
  const retention = admin
    .command('retention')
    .description('Manage data retention');

  retention
    .command('config')
    .description('View retention config')
    .action(async () => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('admin.retention.config.list').path, { service: resolveEndpoint('admin.retention.config.list').service });
      formatDetail(data.config || data, { format: program.opts().output, title: 'Retention Config' });
    });

  retention
    .command('cleanup')
    .description('Run retention cleanup')
    .option('--dry-run', 'preview without deleting')
    .action(async (options) => {
      auth.requireAuth();
      const body = {};
      if (options.dryRun) body.dry_run = true;
      const data = await client.post(resolveEndpoint('admin.retention.cleanup').path, { service: resolveEndpoint('admin.retention.cleanup').service, body });
      if (options.dryRun) {
        // quox#1084: servers before the fix ignored dry_run and deleted for real.
        // Never present an unconfirmed result as a harmless preview.
        if (!data || data.dry_run !== true) {
          throw new Error('the server did not honour --dry-run (it predates quox#1084): the cleanup may have run for real. Check `quox admin retention stats`.');
        }
        formatDetail(data, { format: program.opts().output, title: 'Cleanup preview (dry run): nothing deleted' });
        return;
      }
      formatDetail(data, { format: program.opts().output, title: 'Cleanup Result' });
    });

  retention
    .command('stats')
    .description('View retention statistics')
    .action(async () => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('admin.retention.stats.list').path, { service: resolveEndpoint('admin.retention.stats.list').service });
      formatDetail(data.stats || data, { format: program.opts().output, title: 'Retention Stats' });
    });

  // AQ-9H LADON-P1B (plan v6.2 A9, owner decision S9): the scratch-org registry. Fixture mail and calendar
  // providers load only for an org marked here, and only while the instance setting "Fixture data for test
  // orgs" is on (`enable` / `disable` below). The collector refuses every caller but a human instance admin
  // (requireInstanceAdminMw), so these verbs are human steps: an agent or service key gets a 403.
  const scratchOrgs = admin
    .command('scratch-orgs')
    .description('Scratch orgs: only a human instance admin can mark an org, which enables fixture mail and calendar providers for that org only');

  scratchOrgs
    .command('list')
    .description('List the orgs marked scratch (human instance admin)')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('admin.scratch_orgs.list');
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service });
      } catch (err) {
        announceFailure('quox', 'admin scratch-orgs list', err);
        throw err;
      }
      const orgs = data.orgs || [];
      announce('quox', 'admin scratch-orgs list', data.corrupt
        ? { result: 'registry unreadable', status: 'warn' }
        : { result: `${orgs.length} scratch org(s)` });
      if (program.opts().output === 'json') {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      if (data.corrupt) {
        console.error(`Scratch-org registry is unreadable, so NO org is treated as scratch: ${data.error || 'unknown error'}`);
        process.exitCode = 1;
      }
      formatOutput({
        columns: ['orgId', 'markedBy', 'markedAt', 'note'],
        headers: ['Org', 'Marked by', 'Marked at', 'Note'],
        rows: orgs.map((o) => ({ orgId: o.orgId, markedBy: o.markedBy || '-', markedAt: o.markedAt || '-', note: o.note || '' })),
      }, { format: program.opts().output, raw: orgs, emptyMessage: 'No org is marked scratch.' });
      if (program.opts().output !== 'quiet' && program.opts().output !== 'csv') {
        const sw = data.fixtureProviders || {};
        if (sw.on === true) {
          console.log('Fixture data for test orgs: on');
        } else if (sw.source === 'unreadable') {
          console.log('Fixture data for test orgs: off (the settings store could not be read, so it is treated as off)');
        } else {
          console.log('Fixture data for test orgs: off (marking an org has no effect until an instance admin runs `quox admin scratch-orgs enable`)');
        }
      }
    });

  scratchOrgs
    .command('mark')
    .description('Mark an org scratch so fixture providers load for that org only (human instance admin; audited)')
    .argument('<orgId>', 'the org id to mark')
    .option('--note <text>', 'why this org is scratch (stored with the mark, 200 characters max)')
    .action(async (orgId, opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('admin.scratch_orgs.mark', { orgId });
      let data;
      try {
        data = await client.put(ep.path, { service: ep.service, body: opts.note ? { note: opts.note } : {} });
      } catch (err) {
        announceFailure('quox', `admin scratch-orgs mark ${orgId}`, err);
        throw err;
      }
      announce('quox', `admin scratch-orgs mark ${orgId}`, { result: 'marked scratch' });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      printSuccess(`Org ${orgId} is marked scratch. Fixture providers load for this org only, while the instance setting "Fixture data for test orgs" is on.`);
    });

  scratchOrgs
    .command('unmark')
    .description('Remove the scratch mark from an org, so fixture providers no longer load for it (human instance admin; audited)')
    .argument('<orgId>', 'the org id to unmark')
    .action(async (orgId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('admin.scratch_orgs.unmark', { orgId });
      let data;
      try {
        data = await client.delete(ep.path, { service: ep.service });
      } catch (err) {
        announceFailure('quox', `admin scratch-orgs unmark ${orgId}`, err);
        throw err;
      }
      announce('quox', `admin scratch-orgs unmark ${orgId}`, { result: data.removed ? 'unmarked' : 'was not marked' });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      printSuccess(data.removed
        ? `Org ${orgId} is no longer scratch. Fixture providers no longer load for it.`
        : `Org ${orgId} was not marked scratch. Nothing changed.`);
    });

  // The instance switch "Fixture data for test orgs" (FIXTURE_PROVIDERS, instance-wide, default off).
  for (const [verb, enabled] of [['enable', true], ['disable', false]]) {
    scratchOrgs
      .command(verb)
      .description(enabled
        ? 'Turn on "Fixture data for test orgs" for this instance: orgs marked scratch may use seeded fake mail and calendar data; other orgs are never affected (human instance admin; audited)'
        : 'Turn off "Fixture data for test orgs" for this instance: every fixture connection and sync is refused again (human instance admin; audited)')
      .action(async () => {
        auth.requireAuth();
        const ep = resolveEndpoint('admin.fixture_providers.set');
        let data;
        try {
          data = await client.put(ep.path, { service: ep.service, body: { enabled } });
        } catch (err) {
          announceFailure('quox', `admin scratch-orgs ${verb}`, err);
          throw err;
        }
        announce('quox', `admin scratch-orgs ${verb}`, { result: `fixture data for test orgs ${enabled ? 'on' : 'off'}` });
        if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
        printSuccess(enabled
          ? 'Fixture data for test orgs: on. Only orgs marked scratch can use it.'
          : 'Fixture data for test orgs: off. Every fixture connection and sync is refused.');
      });
  }
}
