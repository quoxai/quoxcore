/**
 * Monitoring commands: Docker fleet, Wazuh security monitoring, AGH-chain
 * agent honesty leaderboard, Prometheus metrics, and monitoring config.
 *
 * quox mon docker fleet|containers|container|inspect|logs|stats|stacks|df|action
 * quox mon wazuh status|agents|alerts|vulns|deploy-history|deploy-agent|deploy-bulk|active-response
 * quox mon agh-chain leaderboard|agent|events
 * quox mon metrics
 * quox mon config get|set|cache|grafana
 * quox mon silences [--all]
 *
 * Backend: services/collector/server.js. See endpoints/mon.js's header for
 * the full auth/org-scoping verification per route family (WP4.3,
 * STREAM_CLI_PARITY_PLAN.md §2.3 #10) — summary:
 *   - `/docker/*` — NO auth middleware, no org filter (fleet-wide).
 *   - `/api/v1/wazuh/*` — requireServiceOrUserAuth(); not org-filtered by
 *     the Wazuh API itself; deploy-agent/deploy-bulk/active-response are
 *     HITL-gated (queue an HITL Inbox approval, return 202, do not execute
 *     immediately).
 *   - `/api/v1/agh-chain/*` — requireServiceOrUserAuth() AND genuinely
 *     org-scoped (403s without req.user.org_id).
 *   - `/metrics` — NO auth middleware, plain text (Prometheus exposition
 *     format), not JSON.
 *   - `/api/v1/monitoring/config` — optional auth; `/api/v1/monitoring/
 *     cache/:service` and `/api/v1/grafana/config` — requireServiceOrUserAuth().
 *     None of the three are org-scoped (single shared config/cache).
 */

import { attachWazuhVerbs } from './wazuh.js';
import { formatOutput, formatDetail, printSuccess, printWarning, printInfo } from '../core/output.js';
import { parseJSON } from './helpers.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { line as glyphLine } from '../core/quoxglyph.js';

async function confirmOrSkip(program, options, message) {
  if (options.force || program.opts().yes) return true;
  const { default: inquirer } = await import('inquirer');
  const ans = await inquirer.prompt([{ type: 'confirm', name: 'confirm', message, default: false }]);
  return ans.confirm;
}


/** One readable line per fact from the inspect health block (null when the container has no healthcheck). */
function healthRows(h) {
  if (!h) return null;
  const rows = [];
  const streak = h.failing_streak ? ` (failing ${h.failing_streak} times)` : '';
  rows.push(`health: ${h.status || 'unknown'}${streak}`);
  if (h.test) {
    const parts = [h.interval && `every ${h.interval}`, h.timeout && `timeout ${h.timeout}`, h.retries != null && `retries ${h.retries}`].filter(Boolean);
    rows.push(`probe: ${h.test}${parts.length ? ' ' + parts.join(', ') : ''}`);
  }
  for (const p of h.last_probes || []) {
    const o = String(p.output || '').replace(/\s+/g, ' ').trim();
    rows.push(`last: exit ${p.exit_code}${o ? ` '${o}'` : ''}${p.end ? ` at ${p.end}` : ''}`);
  }
  return rows;
}

/**
 * DEVFLEET-DOCKER: an error body is not data. If the collector reports a refused/failed Docker
 * read, say so (stderr) and set a non-zero exit instead of printing an empty list. Partial fleets
 * print the failed hosts as warnings. Returns true when the whole read failed (caller stops).
 */
function reportDockerReadFailures(data) {
  if (!data) return false;
  const failedHosts = Array.isArray(data.hosts_failed) ? data.hosts_failed
    : (data.success === false && Array.isArray(data.hosts) ? data.hosts.filter((h) => h && h.ok === false) : []);
  if (data.success === false) {
    const tag = data.refused ? ' (refused, error_code ' + (data.error_code || 'approval_required') + ')' : '';
    console.error('Docker read failed' + tag + ': ' + (data.error || 'unknown error'));
    for (const h of failedHosts) console.error('  ' + h.host + ': ' + (h.error || 'failed'));
    process.exitCode = 1;
    return true;
  }
  if (data.partial) {
    console.error('Partial result: ' + failedHosts.length + ' host(s) could not be read; the list below is incomplete.');
    for (const h of failedHosts) console.error('  ' + h.host + ': ' + (h.error || 'failed'));
  }
  return false;
}

/**
 * AGH-chain reads answer 202 { status: 'computing' } while the collector builds them in the
 * background; an empty body then is not data. Says so and returns true (caller stops).
 */
function reportComputing(program, data, message) {
  if (!data || data.status !== 'computing') return false;
  if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return true; }
  printWarning(message);
  return true;
}

/**
 * AGH-chain GET that waits through "computing": a cold read answers 202 { status: 'computing', retry_after_ms }
 * while the collector builds it in the background, so ask again after retry_after_ms, within AGH_WAIT_BUDGET_MS.
 * A read that never settles is returned as-is and reportComputing says so (ENGINE-AUDITOR 2026-11-16,
 * mon-honesty-main-agent ev_mwjbaivw_b073c1: the first 202 was printed and the numbers never came).
 */
const AGH_WAIT_BUDGET_MS = 60000;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getSettled(client, path, opts, sleep) {
  let data = await client.get(path, opts);
  for (let waited = 0; data && data.status === 'computing';) {
    const ms = Math.min(Math.max(Number(data.retry_after_ms) || 2000, 500), 5000);
    if (waited + ms > AGH_WAIT_BUDGET_MS) break;
    await sleep(ms);
    waited += ms;
    data = await client.get(path, opts);
  }
  return data;
}

export function registerMonCommands(program, ctx) {
  const { client, auth } = ctx;
  const sleep = typeof ctx.sleep === 'function' ? ctx.sleep : realSleep;

  const mon = program
    .command('mon')
    .description('Monitoring: Docker fleet, Wazuh security, AGH-chain leaderboard, metrics');

  // ══════════════════════════════════════════════════════════════════════
  // docker
  // ══════════════════════════════════════════════════════════════════════

  const docker = mon
    .command('docker')
    .description('Docker fleet: hosts, containers, stacks, disk usage');

  docker
    .command('fleet')
    .description('Discover Docker hosts across the fleet')
    .option('--refresh', 'force a live scan instead of returning the cache')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.docker.fleet.list');
      const data = await client.get(ep.path, { service: ep.service, query: options.refresh ? { refresh: 'true' } : undefined });
      if (reportDockerReadFailures(data)) return;
      const hosts = data.hosts || [];
      formatOutput({
        // fleet #392: docker fleet rows are id/containers_total/docker_version; ip and status don't exist.
        columns: ['id', 'containers_total', 'containers_running', 'docker_version'],
        headers: ['Host', 'Containers', 'Running', 'Docker'],
        rows: hosts,
      }, { format: program.opts().output, emptyMessage: 'No Docker hosts found.' });
    });

  docker
    .command('containers')
    .description('List containers across the fleet (or a single host)')
    .option('--host <hostId>', 'filter to a single host')
    .option('--no-all', 'only running containers (default includes stopped)')
    .option('--refresh', 'force a live fetch instead of returning the cache')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.docker.containers.list');
      const query = {};
      if (options.host) query.host = options.host;
      if (options.all === false) query.all = 'false';
      if (options.refresh) query.refresh = 'true';
      const data = await client.get(ep.path, { service: ep.service, query });
      if (reportDockerReadFailures(data)) return;
      formatOutput({
        columns: ['host_id', 'id', 'name', 'image', 'state', 'status'],
        headers: ['Host', 'ID', 'Name', 'Image', 'State', 'Status'],
        rows: data.containers || [],
      }, { format: program.opts().output, emptyMessage: 'No containers found.' });
    });

  docker
    .command('container')
    .description('Show container detail (stats + recent logs)')
    .argument('<id>', 'container ID')
    .requiredOption('--host <hostId>', 'host the container lives on')
    .action(async (id, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.docker.containers.get', { id });
      const data = await client.get(ep.path, { service: ep.service, query: { host: options.host } });
      // quox#1001: a 200 with success:false (e.g. "Bastion not configured") is a failure, not an
      // empty container. Surface the error on stderr + exit non-zero instead of rendering a blank card.
      if (reportDockerReadFailures(data)) return;
      formatDetail(data, {
        format: program.opts().output,
        title: `Container: ${id} (${options.host})`,
        fields: ['host', 'container', 'stats', 'logs'],
        labels: { host: 'Host', container: 'Container', stats: 'Stats', logs: 'Logs' },
      });
    });

  docker
    .command('inspect')
    .description('Show container state and health (failing probe command and last results)')
    .argument('<id>', 'container ID')
    .requiredOption('--host <hostId>', 'host the container lives on')
    .action(async (id, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.docker.containers.inspect', { id });
      const data = await client.get(ep.path, { service: ep.service, query: { host: options.host } });
      if (reportDockerReadFailures(data)) return;
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      const d = data.details || {};
      console.log(`Container: ${id} (${options.host})`);
      console.log(`state: ${d.status || 'unknown'} · image: ${d.image || 'unknown'}`);
      const rows = healthRows(d.health);
      console.log(rows ? rows.join('\n') : 'health: no healthcheck configured');
    });

  docker
    .command('logs')
    .description('Show container logs')
    .argument('<id>', 'container ID')
    .requiredOption('--host <hostId>', 'host the container lives on')
    .option('--tail <n>', 'number of lines', '100')
    .action(async (id, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.docker.containers.logs', { id });
      const data = await client.get(ep.path, { service: ep.service, query: { host: options.host, tail: options.tail } });
      if (program.opts().output === 'json') {
        console.log(JSON.stringify(data, null, 2));
      } else {
        console.log(data.logs || '');
      }
    });

  docker
    .command('stats')
    .description('Show container resource stats')
    .argument('<id>', 'container ID')
    .requiredOption('--host <hostId>', 'host the container lives on')
    .action(async (id, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.docker.containers.stats', { id });
      const data = await client.get(ep.path, { service: ep.service, query: { host: options.host } });
      formatDetail(data.stats || data, { format: program.opts().output, title: `Stats: ${id} (${options.host})` });
    });

  docker
    .command('stacks')
    .description('List Docker Compose stacks')
    .option('--host <hostId>', 'filter to a single host')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.docker.stacks.list');
      const data = await client.get(ep.path, { service: ep.service, query: options.host ? { host: options.host } : undefined });
      if (reportDockerReadFailures(data)) return;
      formatOutput({
        columns: ['host_id', 'name', 'status', 'services'],
        headers: ['Host', 'Stack', 'Status', 'Services'],
        rows: data.stacks || [],
      }, { format: program.opts().output, emptyMessage: 'No stacks found.' });
    });

  docker
    .command('df')
    .description('Show Docker disk usage on a host')
    .requiredOption('--host <hostId>', 'host to query')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.docker.system-df.get');
      const data = await client.get(ep.path, { service: ep.service, query: { host: options.host } });
      formatDetail(data, { format: program.opts().output, title: `Docker disk usage: ${options.host}` });
    });

  docker
    .command('action')
    .description('Start/stop/restart a container (destructive)')
    .argument('<id>', 'container ID')
    .argument('<action>', 'start|stop|restart')
    .requiredOption('--host <hostId>', 'host the container lives on')
    .option('--force', 'skip confirmation')
    .action(async (id, action, options) => {
      auth.requireAuth();
      if (!['start', 'stop', 'restart'].includes(action)) {
        throw new Error(`Invalid action: ${action}. Must be one of: start, stop, restart.`);
      }
      const confirmed = await confirmOrSkip(program, options, `${action} container ${id} on ${options.host}?`);
      if (!confirmed) {
        printInfo('Cancelled.');
        return;
      }
      const ep = resolveEndpoint('mon.docker.containers.action', { id, action });
      const data = await client.post(ep.path, { service: ep.service, body: { host: options.host } });
      if (data.success === false) {
        // quox#1001: surface the real server error and exit non-zero (was exit 0 = success on failure).
        printWarning(`Action failed: ${data.error || data.message || 'unknown error'}`);
        process.exitCode = 1;
        return;
      }
      printSuccess(`Container ${id}: ${action} succeeded.`);
    });

  // ══════════════════════════════════════════════════════════════════════
  // wazuh
  // ══════════════════════════════════════════════════════════════════════

  const wazuh = mon
    .command('wazuh')
    .description('Wazuh security monitoring: manager status, agents, alerts, vulnerabilities');

  // Read verbs (status, agents, alerts, vulns, deploy-history) are the top-level `quox wazuh` implementation: one code path.
  // WAZ-10: the three legacy write verbs keep their flags but run through the SAME governed helpers as
  // `quox wazuh deploy|deploy-bulk|active-response` (wazuh_* tools, held for a human approval). The old
  // /api/v1/wazuh write routes are retired (410).
  const { guard, writeTool, deployOne, WazFail } = attachWazuhVerbs(wazuh, program, { client, auth }, { writes: false });
  const padId = (i) => (/^\d+$/.test(i) ? i.padStart(3, '0') : i);
  const refuseTargetOverride = (verb, options) => {
    if (options.wazuhServer || options.bastionHost) {
      throw new WazFail(`quox mon wazuh ${verb}: --wazuh-server and --bastion-host are not accepted on the governed path, which always uses the org's configured Wazuh manager and bastion. Drop them, or change the Wazuh plugin configuration. Governed verb: quox wazuh ${verb === 'deploy-agent' ? 'deploy' : verb}`);
    }
  };

  wazuh
    .command('deploy-agent')
    .description('Install the Wazuh agent on one host (governed wazuh_deploy_agent, held for human approval; same as `quox wazuh deploy`)')
    .requiredOption('--hostname <hostname>', 'target hostname')
    .requiredOption('--host-ip <ip>', 'target host IP')
    .option('--wazuh-server <ip>', 'not accepted: the governed path uses the org\'s configured Wazuh manager')
    .option('--bastion-host <ip>', 'not accepted: the governed path uses the org\'s configured bastion')
    .option('--ssh-user <user>', 'SSH user', 'control')
    .option('--ssh-port <n>', 'SSH port', '22')
    .option('--force', 'skip confirmation')
    .action(guard(async (options) => {
      auth.requireAuth();
      refuseTargetOverride('deploy-agent', options);
      const confirmed = await confirmOrSkip(program, options, `Request a Wazuh agent deploy to ${options.hostname} (${options.hostIp})? It is held for human approval before it runs.`);
      if (!confirmed) {
        printInfo('Cancelled.');
        return;
      }
      await deployOne(options.hostname, options.hostIp, {
        sshUser: options.sshUser && options.sshUser !== 'control' ? options.sshUser : undefined,
        sshPort: options.sshPort && String(options.sshPort) !== '22' ? options.sshPort : undefined,
      });
    }));

  wazuh
    .command('deploy-bulk')
    .description('Install the Wazuh agent on several hosts: one governed wazuh_deploy_agent call and one approval per host (same as `quox wazuh deploy-bulk`)')
    .requiredOption('--hosts <json>', 'JSON array of {hostname, ip[, sshUser, sshPort]} objects')
    .option('--wazuh-server <ip>', 'not accepted: the governed path uses the org\'s configured Wazuh manager')
    .option('--bastion-host <ip>', 'not accepted: the governed path uses the org\'s configured bastion')
    .option('--force', 'skip confirmation')
    .action(async (options) => {
      auth.requireAuth();
      const hosts = parseJSON(options.hosts, '--hosts');
      if (!Array.isArray(hosts) || hosts.length === 0) {
        throw new Error('--hosts must be a non-empty JSON array of {hostname, ip} objects.');
      }
      await guard(async () => {
        refuseTargetOverride('deploy-bulk', options);
        const missing = hosts.filter((h) => !h || !h.hostname || !h.ip).map((h) => (h && h.hostname) || '?');
        if (missing.length) throw new WazFail(`quox mon wazuh deploy-bulk: every host needs hostname and ip; missing for ${missing.join(', ')}`);
        const confirmed = await confirmOrSkip(program, options, `Request a Wazuh agent deploy to ${hosts.length} host(s)? Each is held for human approval before it runs.`);
        if (!confirmed) {
          printInfo('Cancelled.');
          return;
        }
        let failed = 0;
        for (const h of hosts) {
          try { await deployOne(String(h.hostname), String(h.ip), { sshUser: h.sshUser, sshPort: h.sshPort }); } catch (err) {
            if (!(err instanceof WazFail)) throw err;
            console.error(err.message); failed++;
          }
        }
        if (failed) process.exitCode = 1;
      })();
    });

  wazuh
    .command('active-response')
    .description('Run a Wazuh active response (governed wazuh_active_response, held for human approval; same as `quox wazuh active-response`)')
    .requiredOption('--command <command>', 'firewall-block|host-isolate|restart-wazuh-agent')
    .requiredOption('--agents <ids>', 'comma-separated Wazuh agent IDs')
    .requiredOption('--reason <text>', 'justification (min 10 characters)')
    .option('--args <args>', 'comma-separated command arguments')
    .option('--force', 'skip confirmation')
    .action(guard(async (options) => {
      auth.requireAuth();
      const agentList = options.agents.split(',').map(a => a.trim()).filter(Boolean).map(padId);
      const args = options.args ? options.args.split(',').map(a => a.trim()).filter(Boolean) : [];
      if (!agentList.length) throw new WazFail('quox mon wazuh active-response: --agents needs at least one agent id');
      if (!options.reason || options.reason.trim().length < 10) throw new WazFail('quox mon wazuh active-response: --reason "<why>" is required, at least 10 characters (the approver sees it)');
      const confirmed = await confirmOrSkip(program, options, `Request active response "${options.command}" on ${agentList.length} agent(s)? It is held for human approval before it runs.`);
      if (!confirmed) {
        printInfo('Cancelled.');
        return;
      }
      const input = { command: options.command, agent_ids: agentList, reason: options.reason.trim() };
      if (args.length) input.args = args;
      await writeTool(`active-response ${agentList.join(',')}`, 'wazuh_active_response', input, `${options.command} ran on ${agentList.length} agent(s)`);
    }));

  // ══════════════════════════════════════════════════════════════════════
  // agh-chain
  // ══════════════════════════════════════════════════════════════════════

  const aghChain = mon
    .command('agh-chain')
    .description('AGH-chain: per-agent honesty leaderboard (org-scoped)');

  aghChain
    .command('leaderboard')
    .description('Show the org honesty leaderboard')
    .option('--window <window>', '24h|7d|30d', '24h')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.agh-chain.leaderboard.list');
      const data = await getSettled(client, ep.path, { service: ep.service, query: { window: options.window } }, sleep);
      if (reportComputing(program, data, 'The leaderboard is computing, try again shortly.')) return;
      formatOutput({
        columns: ['agent_id', 'claims_made', 'claims_verified', 'claims_stripped', 'unfulfilled_promises', 'honesty_rate'],
        headers: ['Agent', 'Claims Made', 'Verified', 'Stripped', 'Unfulfilled', 'Honesty Rate'],
        rows: data.agents || [],
      }, { format: program.opts().output, emptyMessage: 'No leaderboard data found.' });
    });

  aghChain
    .command('agent')
    .description('Show honesty metrics for a single agent')
    .argument('<agentId>', 'agent ID')
    .option('--window <window>', '24h|7d|30d', '24h')
    .action(async (agentId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.agh-chain.leaderboard.get', { agentId });
      const data = await getSettled(client, ep.path, { service: ep.service, query: { window: options.window } }, sleep);
      if (reportComputing(program, data, 'These honesty metrics are computing, try again shortly.')) return;
      formatDetail(data, { format: program.opts().output, title: `Honesty metrics: ${agentId}` });
    });

  aghChain
    .command('events')
    .description('Show drill-through events for a guard kind')
    .argument('<agentId>', 'agent ID')
    .option('--window <window>', '24h|7d|30d', '24h')
    .option('--guard <kind>', 'guard kind', 'claims_stripped')
    .action(async (agentId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.agh-chain.leaderboard.events.list', { agentId });
      const data = await getSettled(client, ep.path, { service: ep.service, query: { window: options.window, guard: options.guard } }, sleep);
      if (reportComputing(program, data, 'These drill-through events are computing, try again shortly.')) return;
      formatOutput({
        columns: ['event_id', 'run_id', 'ts', 'payload_preview'],
        headers: ['Event', 'Run', 'Time', 'Preview'],
        rows: data.events || [],
      }, { format: program.opts().output, emptyMessage: 'No drill-through events found.' });
    });

  // ══════════════════════════════════════════════════════════════════════
  // metrics
  // ══════════════════════════════════════════════════════════════════════

  mon
    .command('metrics')
    .description('Show the collector\'s Prometheus scrape metrics (instance-scoped fleet gauges: instance operator only)')
    .option('--raw', 'print the raw Prometheus exposition text')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.metrics.get');
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service });
      } catch (err) {
        const status = err && (err.status ?? err.statusCode);
        if (status === 403) {
          console.error('quox mon metrics: refused. The collector metrics are instance-scoped (every fleet host), so only the instance operator can read them; an org admin or member cannot.');
          process.exitCode = 1;
          return;
        }
        throw err;
      }
      const text = (data && data.text) || '';

      if (options.raw || program.opts().output === 'json') {
        if (program.opts().output === 'json') {
          console.log(JSON.stringify({ text }, null, 2));
        } else {
          console.log(text);
        }
        return;
      }

      const rows = text
        .split('\n')
        .filter(line => line && !line.startsWith('#'))
        .map(line => {
          const idx = line.lastIndexOf(' ');
          if (idx === -1) return null;
          return { metric: line.slice(0, idx), value: line.slice(idx + 1) };
        })
        .filter(Boolean);

      formatOutput({
        columns: ['metric', 'value'],
        headers: ['Metric', 'Value'],
        rows,
      }, { format: program.opts().output, emptyMessage: 'No metrics returned.' });
    });

  // ══════════════════════════════════════════════════════════════════════
  // silences
  // ══════════════════════════════════════════════════════════════════════

  mon
    .command('silences')
    .description('List Alertmanager silences for your organisation (active only unless --all; read-only)')
    .option('--all', 'include expired and pending silences')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.silences.list');
      const data = await client.get(ep.path, { service: ep.service, query: options.all ? { all: '1' } : {} });
      // An error body is not data: a refused or unconfigured read is an error, never an empty list.
      if (!data || data.success === false || !Array.isArray(data.silences)) {
        console.error('Silences read failed: ' + ((data && (data.detail || data.error)) || 'no silences in the response'));
        process.exitCode = 1;
        return;
      }
      if (program.opts().output === 'json') {
        console.log(JSON.stringify({ silences: data.silences, count: data.silences.length }, null, 2));
        return;
      }
      const rows = data.silences.map((s) => ({
        ...s,
        matchers_text: (s.matchers || []).map((m) => `${m.name}${m.isEqual === false ? '!' : '='}${m.isRegex ? '~' : ''}"${m.value}"`).join(', '),
      }));
      formatOutput({
        columns: ['id', 'state', 'matchers_text', 'endsAt', 'createdBy', 'comment'],
        headers: ['ID', 'State', 'Matchers', 'Ends', 'Created by', 'Comment'],
        rows,
      }, { format: program.opts().output, emptyMessage: options.all ? 'No silences.' : 'No active silences.' });
    });

  // ══════════════════════════════════════════════════════════════════════
  // config
  // ══════════════════════════════════════════════════════════════════════

  const config = mon
    .command('config')
    .description('Monitoring service config (Prometheus/Uptime Kuma/Proxmox/Grafana)');

  config
    .command('get')
    .description('Show configured monitoring service URLs')
    .action(async () => {
      const ep = resolveEndpoint('mon.config.get');
      const data = await client.get(ep.path, { service: ep.service });
      formatDetail(data.services || data, { format: program.opts().output, title: 'Monitoring Config' });
    });

  // NQ-KUMA: the one-line CLI fix for a wrong monitoring URL (was dashboard-only). PUT
  // /api/v1/monitoring/config/:service, instance admin. No token/password/key flag on purpose:
  // secrets never ride argv (the route's body.token stays dashboard/vault-only).
  const CONFIG_SERVICES = ['prometheus', 'uptime-kuma', 'proxmox', 'grafana'];
  config
    .command('set')
    .description('Set a monitoring service URL (instance admin). Services: ' + CONFIG_SERVICES.join(' | '))
    .argument('<service>', CONFIG_SERVICES.join('|'))
    .requiredOption('--url <url>', 'service base URL (http or https)')
    .option('--status-page <slug>', 'uptime-kuma only: ADD this status page (never removes one; remove with the DELETE status-page route)')
    .option('--label <label>', 'uptime-kuma only: display label for --status-page (defaults to the slug)')
    .action(async (service, options) => {
      const fail = (msg) => {
        console.error(glyphLine('quox', `mon config set ${service}`, { result: msg, status: 'fail', max: 400 }));
        process.exitCode = 1;
      };
      if (!CONFIG_SERVICES.includes(service)) return fail(`unknown service "${service}"; use one of ${CONFIG_SERVICES.join(', ')}`);
      let parsed;
      try { parsed = new URL(options.url); } catch { return fail(`--url is not a valid URL: ${options.url}`); }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fail(`--url must be http or https, got ${parsed.protocol}`);
      if ((options.statusPage || options.label) && service !== 'uptime-kuma') return fail('--status-page and --label apply to uptime-kuma only');
      if (options.label && !options.statusPage) return fail('--label needs --status-page');
      auth.requireAuth();
      const body = { url: options.url };
      if (options.statusPage) {
        body.statusPageSlug = options.statusPage;
        if (options.label) body.statusPageLabel = options.label;
      }
      const ep = resolveEndpoint('mon.config.set', { service });
      let data;
      try {
        data = await client.put(ep.path, { service: ep.service, body });
      } catch (err) {
        if (err && err.status === 403) return fail(`refused (HTTP 403): setting a monitoring URL needs an instance admin${err.message ? ` (${err.message})` : ''}`);
        return fail(`${ep.method} ${ep.path} failed${err && err.status ? ` (HTTP ${err.status})` : ''}: ${(err && err.message) || err}`);
      }
      // An error body is not data.
      if (!data || data.success === false) return fail(`${ep.method} ${ep.path} returned an error body: ${(data && (data.error || data.message)) || 'no body'}`);
      const o = program.opts();
      if (o.output === 'json' || o.json) { console.log(JSON.stringify(data, null, 2)); return; }
      const page = body.statusPageSlug ? ` · status page ${body.statusPageSlug} added` : '';
      console.log(glyphLine('quox', `mon config set ${service}`, { result: `${data.url || options.url}${page}`, status: 'ok', max: 400 }));
    });

  config
    .command('cache')
    .description('Show the last cached scan for a monitoring service')
    .argument('<service>', 'service name, e.g. prometheus|uptime-kuma|proxmox')
    .action(async (service) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.config.cache.get', { service });
      const data = await client.get(ep.path, { service: ep.service });
      if (data.cached === false) {
        printInfo(`No cached data for ${service}.`);
        return;
      }
      formatDetail(data, { format: program.opts().output, title: `Monitoring cache: ${service}` });
    });

  config
    .command('grafana')
    .description('Show the configured Grafana base URL')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.config.grafana.get');
      const data = await client.get(ep.path, { service: ep.service });
      formatDetail(data, { format: program.opts().output, title: 'Grafana Config' });
    });
}
