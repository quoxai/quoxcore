/**
 * quox status — Platform Pulse
 *
 * Displays a one-screen overview of the entire Quox platform:
 * services, fleet, sessions, vault, memory, AEE, workflows.
 *
 * CLI-3a (Stream CLI Phase 3)
 */

import chalk from 'chalk';
import { emitCliEvent } from '../core/aee.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { probeService } from './watch.js';
import { joinServiceUrl } from '../core/config.js';

const STATUS_ICON = {
  ok: chalk.green('●'),
  degraded: chalk.yellow('●'),
  down: chalk.red('●'),
};

function statusDot(status) {
  return STATUS_ICON[status] || chalk.dim('○');
}

const OK_STATES = new Set(['ok', 'healthy', 'up']);

/**
 * Health percentage computed from the same data the screen shows (services plus
 * fleet agents), so it can never say 100% beside "1 degraded, 1 down".
 * Returns null when there is nothing to compute from.
 */
export function computeHealth(data) {
  let total = 0;
  let good = 0;
  for (const s of Object.values(data?.services || {})) {
    total += 1;
    if (OK_STATES.has(s?.status)) good += 1;
  }
  const f = data?.fleet;
  if (f && f.total) {
    total += f.total;
    good += Math.min(f.total, f.healthy || 0);
  }
  if (!total) return typeof data?.score === 'number' ? data.score : null;
  return Math.round((100 * good) / total);
}

/**
 * Get status without letting one slow source sink the verb: the aggregate and a
 * set of quick direct service probes run in parallel. Aggregate answers -> full
 * result. Aggregate fails but probes answer -> partial result (exit 0). Nothing
 * answers -> error object (exit 1).
 */
export async function resolveStatus({ aggregate, probes }) {
  const [agg, prb] = await Promise.allSettled([aggregate(), probes()]);
  const probeMap = prb.status === 'fulfilled' ? prb.value : {};
  if (agg.status === 'fulfilled' && agg.value) {
    return { exitCode: 0, data: { ...agg.value, partial: false, sources: { aggregate: { status: 'ok' } } } };
  }
  const message = agg.reason?.message || 'no answer';
  const sources = {
    aggregate: { status: 'failed', error: message },
    probes: { status: Object.values(probeMap).some((p) => p.status === 'healthy') ? 'ok' : 'failed' },
  };
  const services = {};
  for (const [name, p] of Object.entries(probeMap)) {
    services[name] = { status: p.status === 'healthy' ? 'ok' : p.status === 'down' ? 'down' : 'degraded', latency_ms: p.latency_ms ?? null };
  }
  if (sources.probes.status !== 'ok') {
    return { exitCode: 1, data: { error: 'collector_unavailable', message, sources } };
  }
  return { exitCode: 0, data: { partial: true, degraded: true, score: null, timestamp: new Date().toISOString(), services, sources } };
}

function renderPulse(data) {
  const lines = [];

  // Header
  const score = computeHealth(data);
  const scoreColor = score >= 90 ? chalk.green : score >= 70 ? chalk.yellow : chalk.red;
  const scoreText = score == null ? chalk.yellow('Health: partial') : scoreColor(`Health: ${score}%`);
  lines.push('');
  lines.push(chalk.bold(` QUOX PLATFORM STATUS`) + chalk.dim(`  ${scoreText}  ${data.timestamp || ''}`));
  if (data.partial) lines.push(chalk.yellow(` Partial: the full status did not answer in time (${data.sources?.aggregate?.error || 'no answer'}); showing live service checks only.`));
  lines.push(chalk.dim(' ' + '─'.repeat(60)));

  // Services
  const svcLine = Object.entries(data.services || {})
    .map(([name, s]) => `${statusDot(s.status)} ${name}`)
    .join('  ');
  lines.push(` Services    ${svcLine}`);

  // Fleet
  const f = data.fleet || {};
  lines.push(` Fleet       ${f.total || 0} agents  (${chalk.green(f.healthy || 0)} healthy, ${chalk.yellow(f.degraded || 0)} degraded, ${chalk.red(f.down || 0)} down)`);

  // Sessions
  const s = data.sessions || {};
  const providers = Object.entries(s.providers || {}).map(([k, v]) => `${v} ${k}`).join(', ');
  lines.push(` Sessions    ${s.active || 0} active (usage sessions; "quox active" lists workers)  ${providers ? `(${providers})` : ''}  ${chalk.dim(`$${(s.cost_today_usd || 0).toFixed(2)} today`)}`);

  // Workflows
  const w = data.workflows || {};
  const wfParts = [];
  if (w.running) wfParts.push(`${w.running} running`);
  if (w.pending_approval) wfParts.push(`${w.pending_approval} pending approval`);
  if (wfParts.length) lines.push(` Workflows   ${wfParts.join(', ')}`);

  // Vault
  const v = data.vault || {};
  if (v.total) {
    const vaultWarn = v.expiring_soon > 0 ? chalk.yellow(` (${v.expiring_soon} expiring soon)`) : '';
    lines.push(` Vault       ${v.total} creds  (${chalk.green(v.healthy)} healthy)${vaultWarn}`);
  }

  // Memory
  const m = data.memory || {};
  if (m.entries) {
    const size = m.vector_size_gb ? `  ${m.vector_size_gb}GB vectors` : '';
    lines.push(` Memory      ${m.entries.toLocaleString()} entries${size}`);
  }

  // AEE
  const a = data.aee || {};
  if (a.envelopes_today) {
    const integrity = a.chain_ok ? chalk.green('✓') : chalk.red('✗');
    lines.push(` AEE         ${a.envelopes_today.toLocaleString()} envelopes today  chain integrity ${integrity}`);
  }

  lines.push('');
  return lines.join('\n');
}

export function registerStatusCommand(program, ctx) {
  const { client, config } = ctx;

  program
    .command('status')
    .description('Show platform health and status overview')
    .addHelpText('after', '\nAdd --json for machine output. If the full status is slow, a partial answer (live service checks, partial: true) is returned with exit 0; only a total failure exits 1 with an error object.')
    .action(async (opts, cmd) => {
      const outputFormat = cmd.parent?.opts()?.output || 'table';
      const isJson = outputFormat === 'json' || cmd.parent?.opts()?.json;

      const ep = resolveEndpoint('v1.health.aggregate.list');
      const names = ['auth', 'memory', 'collector', 'quoxflow', 'files'];
      const { exitCode, data } = await resolveStatus({
        // fleet #602: the normal client auth applies (no noAuth). #930: the aggregate fans out to
        // several services; it gets 8s here because direct probes cover a slow answer.
        aggregate: () => client.get(ep.path, { service: ep.service, timeout: 8000 }),
        probes: async () => {
          const out = await Promise.all(names.map(async (n) => {
            try {
              return [n, await probeService(joinServiceUrl(config.getServiceUrl(n), '/health').href, fetch, 3000)];
            } catch (err) {
              return [n, { status: 'down', reason: err.message }];
            }
          }));
          return Object.fromEntries(out);
        },
      });

      if (isJson) {
        console.log(JSON.stringify(data, null, 2));
      } else if (data.error) {
        console.log('');
        console.log(chalk.red(' Platform status unavailable'));
        console.log(chalk.dim(` Collector not reachable: ${data.message}`));
        console.log('');
      } else {
        console.log(renderPulse(data));
      }

      if (!data.error) {
        emitCliEvent(client, {
          command: 'status',
          intent: 'quox.cli.status',
          payload: { score: computeHealth(data), services: Object.keys(data.services || {}).length, partial: Boolean(data.partial) },
        });
      }
      // Only a total failure exits non-zero; a partial answer is still an answer.
      if (exitCode) process.exitCode = exitCode;
    });
}
