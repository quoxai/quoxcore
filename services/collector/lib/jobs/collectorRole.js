'use strict';
/**
 * COLLECTOR-RES P1a (2026-12-21): the collector's process role.
 *
 * Phase 1 splits the collector into an api process (requests only) and a worker process (background jobs). The role
 * is read ONCE at boot from QUOX_COLLECTOR_ROLE and never changes while the process lives:
 *   all     one process serves requests and runs every job (today's behaviour, the default)
 *   api     serves requests; the job runner arms nothing (lib/jobs/jobRunner.js role gate)
 *   worker  runs the jobs; request routes are the same code, the compose network decides who is reachable
 * Any other value throws: a mis-set compose fails at boot instead of silently running every job in both containers.
 */

const COLLECTOR_ROLES = Object.freeze(['all', 'api', 'worker']);

function readCollectorRole(env = process.env) {
  const raw = env && env.QUOX_COLLECTOR_ROLE != null ? String(env.QUOX_COLLECTOR_ROLE) : '';
  const role = raw.trim().toLowerCase();
  if (role === '') return 'all';
  if (!COLLECTOR_ROLES.includes(role)) {
    throw new Error(`QUOX_COLLECTOR_ROLE "${raw.trim()}" is not a collector role; use one of ${COLLECTOR_ROLES.join(', ')}, or unset it for a single process`);
  }
  return role;
}

// The api role is the only one that arms no background job.
function armsBackgroundJobs(role) {
  return role !== 'api';
}

module.exports = { COLLECTOR_ROLES, readCollectorRole, armsBackgroundJobs };
