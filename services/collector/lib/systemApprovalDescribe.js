/**
 * QUOXON 2026-11-05: approval cards for system_admin, proxmox_pool_lease and proxmox_pool_release.
 * They became gated in 360d4011c with no describer, so the card fell through to the generic
 * approve/deny wording ("what  approve unknown"). Each card now says in plain words what will
 * happen and to what, from the tool args, and says whether it only reads (access) so the
 * approval context and the CLI card can mark a read as read-only.
 */
'use strict';

const oneLine = (v, n = 80) => {
  const s = String(v == null ? '' : v).replace(/[\r\n`*_~#[\]>|]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const agentOf = (ctx) => ((ctx && ctx.agentId) || 'agent').toUpperCase();

/** What each system_admin operation reads, in plain words (mirrors toolExecutors/system.js). */
function systemAdminReads(input) {
  const op = String(input.operation || 'uptime');
  const lim = Number.isInteger(input.limit) && input.limit > 0 ? input.limit : 20;
  switch (op) {
    case 'services': {
      const f = String(input.filter || 'all');
      return f === 'running' || f === 'failed' ? `${f} services` : 'all services';
    }
    case 'processes': return `top ${lim} processes by ${input.sort_by === 'memory' ? 'memory' : 'cpu'}`;
    case 'disk': return 'disk usage';
    case 'memory': return 'memory usage';
    case 'logs': return `logs${input.filter ? ` for ${oneLine(input.filter, 60)}` : ''} (last ${oneLine(input.since || '1h', 12)})`;
    case 'cron': return 'cron jobs';
    default: return 'uptime';
  }
}

function describeSystemAdmin(input, ctx) {
  const agent = agentOf(ctx);
  const host = oneLine(input.host || 'localhost', 80);
  const op = ['uptime', 'services', 'processes', 'disk', 'memory', 'logs', 'cron'].includes(input.operation) ? input.operation : 'uptime';
  const reads = systemAdminReads({ ...input, operation: op });
  const label = `read ${reads} on ${host}`;
  return {
    targetId: host,
    reason: `read ${op}`,
    title: `${agent} proposes: ${label} (read-only)`,
    bodyMd: `**${agent}** proposes to **${label}** over Bastion SSH.\n\n` +
      `This is **read-only**: it runs a fixed status command for \`${op}\` and changes nothing on \`${host}\`.\n\n` +
      'Confirm to run the read, or deny to stop it.',
    access: 'read_only',
    what: { action: `read ${op}`, target: host, summary: `${label} (read-only)` },
  };
}

function describePoolLease(input, ctx) {
  const agent = agentOf(ctx);
  const lessee = oneLine(input.lessee || 'an unnamed lessee', 60);
  const num = (v, unit) => (Number.isInteger(v) && v > 0 ? `${v}${unit}` : null);
  const size = [num(input.cores, ' cores'), num(input.memory_gb, ' GB RAM'), num(input.disk_gb, ' GB disk')].filter(Boolean);
  const sizeText = size.length ? size.join(', ') : 'pool default size';
  const ttl = num(input.ttl_h, 'h') ? `expires after ${input.ttl_h}h` : 'expires after the pool default lease time';
  const where = input.node ? ` on ${oneLine(input.node, 40)}` : '';
  const avx = input.require_avx2 ? ', AVX2 lane only' : '';
  const summary = `lease a disposable test VM for ${lessee}${where} (${sizeText}${avx}; ${ttl})`;
  return {
    targetId: `pool VM for ${lessee}`,
    reason: input.purpose ? oneLine(input.purpose, 200) : `lease for ${lessee}`,
    title: `${agent} proposes: lease a disposable test VM for ${lessee}`,
    bodyMd: `**${agent}** proposes to **${summary}**.\n\n` +
      (input.purpose ? `Purpose: ${oneLine(input.purpose, 200)}\n\n` : '') +
      'This creates (or hands out) a real VM from the pool and installs the lessee\'s SSH public key on it; ' +
      'only the key fingerprint is stored. The VM is destroyed when the lease expires.\n\n' +
      'Confirm to lease it, or deny to stop.',
    access: 'write',
    what: { action: 'lease pool VM', target: `test VM for ${lessee}${where}`, summary },
  };
}

function describePoolRelease(input, ctx) {
  const agent = agentOf(ctx);
  const vmid = oneLine(input.vmid, 20) || 'with no id';
  const summary = `stop and destroy pool VM ${vmid}; the pool re-warms`;
  return {
    targetId: String(vmid),
    reason: `release pool VM ${vmid}`,
    title: `${agent} proposes: destroy pool VM ${vmid}`,
    bodyMd: `**${agent}** proposes to **stop and destroy pool VM ${vmid}**. Its disk is deleted and cannot be recovered; ` +
      'the pool then builds a fresh warm VM. Only VMs inside the org\'s configured pool range are ever touched.\n\n' +
      'Confirm to destroy it, or deny to keep it.',
    access: 'write',
    what: { action: 'destroy pool VM', target: `pool VM ${vmid}`, summary },
  };
}

const SYSTEM_DESCRIBERS = {
  system_admin: describeSystemAdmin,
  proxmox_pool_lease: describePoolLease,
  proxmox_pool_release: describePoolRelease,
};

module.exports = { SYSTEM_DESCRIBERS, systemAdminReads };
