/**
 * quox wazuh vuln-exceptions ... : governed exact-version Wazuh vulnerability exceptions (VULCAN, owner card
 * 01K7BMHDG0BKFJWY57K73VH48X option c). A person records ONE (CVE, package, exact version) as a false positive for a
 * limited time; Wazuh alerts that match it exactly then open nothing (each skip is counted and witnessed).
 *
 * quox wazuh vuln-exceptions add <CVE> --package <name> --package-version <exact> --reason <text> [--days N]
 * quox wazuh vuln-exceptions list [--all]        active ones; --all adds revoked and expired
 * quox wazuh vuln-exceptions revoke <id>
 *
 * add and revoke need a human org admin or owner AND the step-up PIN (the server answers step_up_required; the PIN is
 * asked for with hidden input, never taken from a flag). The version flag is --package-version because the root
 * --version flag prints the CLI's own version. Expiry defaults to 30 days; the server caps it at 90.
 * Backend: /api/v1/wazuh/vuln-exceptions (services/collector/lib/wazuhVulnExceptions.js).
 */

import { resolveEndpoint } from '../api/endpoints.js';
import { withStepUp } from '../core/stepUpPrompt.js';
import { QuoxUserError } from '../core/errors.js';

const CVE_RE = /^CVE-\d{4}-\d{4,7}$/i;
const EXACT_RE = /^[A-Za-z0-9][A-Za-z0-9.+_:~@/-]*$/;
const REASON_MIN = 20;
const DEFAULT_DAYS = 30;

/**
 * 'running' | 'installed, not running' for a linux-image-<kernel version> package, from host.os.kernel the Wazuh agent
 * reports beside it; null for any other package or when the host's kernel is not in the record (never guessed).
 */
export function kernelState(v) {
  const name = v && v.package && v.package.name;
  const m = typeof name === 'string' ? /^linux-image-(\d\S*)$/.exec(name) : null;
  if (!m) return null;
  const kernel = v.host && v.host.os && v.host.os.kernel;
  if (typeof kernel !== 'string' || !kernel) return null;
  return m[1] === kernel ? 'running' : 'installed, not running';
}

/**
 * The org's ACTIVE exceptions as a Map of `cve NUL package NUL version` -> exception id, for display marks on
 * `quox wazuh vulns`. A failed or malformed read yields an empty Map (marks are display only; nothing is guessed).
 */
export async function activeExceptionMarks(client) {
  const marks = new Map();
  try {
    const ep = resolveEndpoint('mon.wazuh.vuln-exceptions.list');
    const data = await client.get(ep.path, { service: ep.service });
    for (const e of (data && Array.isArray(data.exceptions) ? data.exceptions : [])) {
      if (e && e.active !== false && e.id) marks.set(`${e.cve}\u0000${e.package_name}\u0000${e.package_version}`, e.id);
    }
  } catch { /* display only: no marks */ }
  return marks;
}

export function exceptionMark(marks, v) {
  const key = `${v && v.vulnerability && v.vulnerability.id}\u0000${v && v.package && v.package.name}\u0000${v && v.package && v.package.version}`;
  return marks.get(key) || null;
}

const day = (iso) => (typeof iso === 'string' && iso ? iso.slice(0, 16).replace('T', ' ') : '-');

export function registerWazuhVulnException(wazuh, { client, auth, program, stepUpIO, jsonOut, guard, WazFail, pad, head, failFrom, example }) {
  const orgId = () => (auth.getOrgId ? auth.getOrgId(program.opts().org) : null) || null;
  const fail = (verb, ep, err, id) => {
    const status = err && (err.status ?? err.statusCode);
    const body = err && err.body && typeof err.body === 'object' ? err.body : {};
    const base = `quox wazuh vuln-exceptions ${verb}: ${ep.method} ${ep.path} failed${status ? ` with HTTP ${status}` : ''}`;
    if (status === 409 && body.error_code === 'duplicate') return new WazFail(`${base}: an active exception already covers this exact CVE, package and version${body.exception && body.exception.id ? ` (${body.exception.id})` : ''}.`);
    if (status === 409 && body.error_code === 'already_revoked') return new WazFail(`${base}: exception ${id} is already revoked.`);
    if (status === 404 && body.error_code === 'not_found') return new WazFail(`${base}: no such exception${id ? ` (${id})` : ''} in this org. List them with \`quox wazuh vuln-exceptions list --all\`.`);
    if (status === 400) return new WazFail(`${base}: ${body.error || body.message || 'the server refused the input'}`);
    if (status === 403) return new WazFail(`${base}: ${body.error || body.message || 'refused'}. Creating or revoking an exception needs a person who is an org admin or owner.`);
    return failFrom(`vuln-exceptions ${verb}`, ep.method, ep.path, err);
  };

  const exc = wazuh.command('vuln-exceptions')
    .description('Exact-version false-positive exceptions for Wazuh vulnerability alerts (add and revoke need an org admin and the step-up PIN)');

  example(exc.command('add <cve>')
    .description('Record one CVE on one exact package version as a false positive for N days (max 90); needs the step-up PIN')
    .requiredOption('--package <name>', 'the exact package name Wazuh reports, e.g. linux-image-6.8.0-149-generic')
    .requiredOption('--package-version <exact>', 'the exact package version Wazuh reports, e.g. 6.8.0-149.149 (no wildcard)')
    .requiredOption('--reason <text>', `why this is a false positive (at least ${REASON_MIN} characters; cite the vendor fix)`)
    .option('--days <n>', `how long it lasts (default ${DEFAULT_DAYS}, the server caps it at 90)`)
    .action(guard(async (cve, options) => {
      auth.requireAuth();
      const c = String(cve || '').trim().toUpperCase();
      if (!CVE_RE.test(c)) throw new WazFail(`quox wazuh vuln-exceptions add: "${cve}" is not a CVE id like CVE-2026-89969 (one CVE, no wildcard)`);
      const name = String(options.package);
      const version = String(options.packageVersion);
      if (!EXACT_RE.test(name) || /[*?%]/.test(name)) throw new WazFail('quox wazuh vuln-exceptions add: --package must be one exact package name (no spaces, no wildcard)');
      if (!EXACT_RE.test(version) || /[*?%]/.test(version)) throw new WazFail('quox wazuh vuln-exceptions add: --package-version must be one exact version as Wazuh reports it (no spaces, no wildcard)');
      const reason = String(options.reason).trim();
      if (reason.length < REASON_MIN) throw new WazFail(`quox wazuh vuln-exceptions add: --reason must say why this is a false positive (at least ${REASON_MIN} characters)`);
      let days = DEFAULT_DAYS;
      if (options.days !== undefined) {
        if (!/^\d+$/.test(String(options.days)) || Number(options.days) < 1) throw new WazFail(`quox wazuh vuln-exceptions add: --days needs a whole number of days (1 to 90), got "${options.days}"`);
        days = Number(options.days);
      }
      const ep = resolveEndpoint('mon.wazuh.vuln-exceptions.create');
      const body = { cve: c, package_name: name, package_version: version, reason, expires_in_days: days };
      let data;
      try {
        data = await withStepUp((headers) => client.post(ep.path, { service: ep.service, headers, body }), { client, orgId: orgId(), scope: 'override', io: stepUpIO, what: 'Creating a Wazuh vulnerability exception' });
      } catch (err) {
        if (err instanceof QuoxUserError) throw err; // the PIN flow's own refusal (no terminal, wrong PIN, no PIN set)
        throw fail('add', ep, err);
      }
      if (!data || !data.exception || !data.exception.id) throw new WazFail(`quox wazuh vuln-exceptions add: ${ep.method} ${ep.path} returned an error body: ${(data && (data.error || data.message)) || 'no exception in the response'}`);
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      const e = data.exception;
      head('vuln-exceptions add', `${e.id} ${e.cve} ${e.package_name} ${e.package_version}`);
      console.log(`Exception ${e.id}: ${e.cve} on ${e.package_name} ${e.package_version}, until ${day(e.expires_at)} UTC.`);
      if (data.capped) console.log(`The expiry was capped at ${data.max_days || 90} days.`);
      console.log('Only this exact package version is suppressed; any other version still raises. Revoke: quox wazuh vuln-exceptions revoke ' + e.id);
      // ARGUS review: a version string that differs from what Wazuh reports matches nothing, silently. Say the count.
      if (Number.isInteger(data.would_match) && data.would_match > 0) console.log(`It matches ${data.would_match} vulnerability rows Wazuh reports now.`);
      else if (data.would_match === 0) console.error(`⚠ This exception matches nothing currently reported; check the exact version string (quox wazuh vulns shows what Wazuh reports for ${e.package_name}).`);
      else console.error(`⚠ Quox could not count the matching vulnerability rows (${data.would_match_error || 'no count returned'}); whether it matches anything is unknown.`);
      console.log('It does NOT close incidents already open for this CVE; close those separately (quox wazuh incidents close, quox monitoring incidents status).');
    })), `quox wazuh vuln-exceptions add CVE-2026-89969 --package linux-image-6.8.0-149-generic --package-version 6.8.0-149.149 --reason "Canonical lists 6.8.0-149.149 as the fix" --days 30`);

  example(exc.command('list')
    .description('This org\'s Wazuh vulnerability exceptions (active; --all adds revoked and expired)')
    .option('--all', 'include revoked and expired exceptions')
    .action(guard(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.wazuh.vuln-exceptions.list');
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service, ...(options.all ? { query: { all: '1' } } : {}) });
      } catch (err) { throw fail('list', ep, err); }
      if (!data || data.success === false || data.error || !Array.isArray(data.exceptions)) throw new WazFail(`quox wazuh vuln-exceptions list: ${ep.method} ${ep.path} returned an error body: ${(data && (data.error || data.message)) || 'no exceptions array'}`);
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      const list = data.exceptions;
      head('vuln-exceptions list', `${list.length} ${list.length === 1 ? 'exception' : 'exceptions'}`);
      if (!list.length) { console.log(options.all ? 'No exceptions.' : 'No active exceptions. With --all: revoked and expired ones too.'); return; }
      const rows = [['ID', 'CVE', 'PACKAGE', 'VERSION', 'STATUS', 'EXPIRES', 'HITS', 'LAST HIT']];
      for (const e of list) rows.push([e.id, e.cve, e.package_name, e.package_version, e.status || (e.active ? 'active' : 'inactive'), day(e.expires_at), e.hit_count ?? 0, day(e.last_hit_at)]);
      console.log(pad(rows).join('\n'));
    })), 'quox wazuh vuln-exceptions list --all');

  example(exc.command('revoke <id>')
    .description('Revoke a Wazuh vulnerability exception (matching alerts raise again); needs the step-up PIN')
    .action(guard(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('mon.wazuh.vuln-exceptions.revoke', { id });
      let data;
      try {
        data = await withStepUp((headers) => client.post(ep.path, { service: ep.service, headers, body: {} }), { client, orgId: orgId(), scope: 'override', io: stepUpIO, what: 'Revoking a Wazuh vulnerability exception' });
      } catch (err) {
        if (err instanceof QuoxUserError) throw err;
        throw fail('revoke', ep, err, id);
      }
      if (!data || !data.exception) throw new WazFail(`quox wazuh vuln-exceptions revoke: ${ep.method} ${ep.path} returned an error body: ${(data && (data.error || data.message)) || 'no exception in the response'}`);
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      head('vuln-exceptions revoke', `${data.exception.id} revoked`);
      console.log(`Exception ${data.exception.id} revoked: ${data.exception.cve} on ${data.exception.package_name} ${data.exception.package_version} raises again.`);
    })), 'quox wazuh vuln-exceptions revoke WVX_01K7BQ0000000000000000000A');
}
