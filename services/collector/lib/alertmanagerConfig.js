/**
 * alertmanagerConfig.js (quox#1061)
 *
 * The Alertmanager base URL used to be env-only (process.env.ALERTMANAGER_URL),
 * read separately by toolExecutors/monitoring.js and bastionSshExecutor.js.
 * House rule: no env-only config. It is now the platform setting
 * ALERTMANAGER_URL (lib/platformCapabilities.js, group 'integrations'),
 * resolved per call through configResolver, the same store
 * `quox settings set ALERTMANAGER_URL <url>` writes to.
 *
 * Precedence:
 *   1. the caller org's stored setting           source 'setting'
 *   2. the instance-scope stored setting          source 'instance_setting'
 *   3. env ALERTMANAGER_URL (fallback)            source 'env'
 *   4. legacy monitoring-config.json alertmanager.url   source 'monitoring_config'
 *   5. nothing                                    source 'unset' + honest error
 *
 * Every value is checked as an http(s) URL; a malformed env or legacy value is
 * reported, never used. Never throws. Fetchers must use resolveAlertmanagerTarget
 * (async), which also runs an ORG value through lib/monitoringEgressPolicy.js.
 *
 * FND_01M6M9GA5AF135ZPF1R5THSX43 (VULCAN): layers 2-4 describe the INSTANCE
 * OPERATOR's own monitoring. resolveAlertmanagerTarget serves them ONLY to the
 * operator org (instance_config fleet.operator_org_id via lib/fleetOperatorOrg.js,
 * the predicate lib/operatorOnlyTools.js uses). Any other org without its own
 * setting gets MONITORING_NOT_CONFIGURED_FOR_ORG; undeterminable fails closed.
 * Prometheus has no org setting, so resolvePrometheusTarget is operator-only.
 * This file is the one boundary every Alertmanager/Prometheus reader goes through.
 */

'use strict';

const path = require('path');
const fs = require('fs');
const { isHttpUrl } = require('./platformCapabilities.js');

const ALERTMANAGER_SETTING_KEY = 'ALERTMANAGER_URL';
const ALERTMANAGER_NOT_CONFIGURED =
  'Alertmanager is not configured: set it with quox settings set ALERTMANAGER_URL <url>';
const MONITORING_NOT_CONFIGURED_FOR_ORG =
  'Monitoring is not configured for this organisation: set its Alertmanager with quox settings set ALERTMANAGER_URL <url>. The instance operator\'s monitoring is never shared with other organisations.';

/**
 * True only when orgId is the instance operator org. Reuses the
 * fleet.operator_org_id predicate (lib/fleetOperatorOrg.js). No org, unset
 * operator, auth down or any error: false (fail closed).
 * @param {string|null|undefined} orgId
 * @param {{ resolveOperatorOrg?: () => Promise<string|null|undefined> }} [deps]
 */
async function isMonitoringOperatorOrg(orgId, deps = {}) {
  if (!orgId) return false;
  try {
    const resolve = deps.resolveOperatorOrg || require('./fleetOperatorOrg.js').resolveFleetOperatorOrgId;
    const op = await resolve();
    return typeof op === 'string' && op !== '' && op === orgId;
  } catch {
    return false;
  }
}

function monitoringConfigPath() {
  return path.join(
    process.env.AEE_DB_PATH ? path.dirname(process.env.AEE_DB_PATH) : '/var/lib/quox',
    'monitoring-config.json'
  );
}

function readLegacyMonitoringConfigUrl() {
  try {
    const config = JSON.parse(fs.readFileSync(monitoringConfigPath(), 'utf8'));
    return (config && config.alertmanager && typeof config.alertmanager.url === 'string') ? config.alertmanager.url : '';
  } catch {
    return '';
  }
}

function clean(url) {
  return String(url).trim().replace(/\/+$/, '');
}

function invalid(source) {
  return {
    url: '',
    source,
    error: `Alertmanager URL from ${source} is not a valid http(s) URL: set a valid one with quox settings set ALERTMANAGER_URL <url>`,
  };
}

/**
 * @param {string|null|undefined} orgId - caller org (ctx.orgId); null skips the org layer
 * @param {{ configResolver?: object, readLegacyUrl?: () => string, env?: object }} [deps]
 * @returns {{ url: string, source: string, error?: string }}
 */
function resolveAlertmanagerUrl(orgId, deps = {}) {
  const resolver = deps.configResolver || require('./configResolver.js');
  const env = deps.env || process.env;
  const readLegacyUrl = deps.readLegacyUrl || readLegacyMonitoringConfigUrl;

  try {
    if (orgId) {
      const r = resolver.getSetting(orgId, ALERTMANAGER_SETTING_KEY);
      if (r && r.source === 'setting' && r.value && isHttpUrl(r.value)) {
        return { url: clean(r.value), source: 'setting' };
      }
    }
    const inst = resolver.getInstanceSetting(ALERTMANAGER_SETTING_KEY);
    if (inst && inst.source === 'setting' && inst.value && isHttpUrl(inst.value)) {
      return { url: clean(inst.value), source: 'instance_setting' };
    }
  } catch {
    // settings store unreachable: fall through to env, never throw
  }

  const envValue = (env.ALERTMANAGER_URL || '').trim();
  if (envValue) {
    return isHttpUrl(envValue) ? { url: clean(envValue), source: 'env' } : invalid('env');
  }

  const legacy = (readLegacyUrl() || '').trim();
  if (legacy) {
    return isHttpUrl(legacy) ? { url: clean(legacy), source: 'monitoring_config' } : invalid('monitoring_config');
  }

  return { url: '', source: 'unset', error: ALERTMANAGER_NOT_CONFIGURED };
}

/**
 * Use-time resolution for the fetchers. Same precedence as
 * resolveAlertmanagerUrl; an ORG-sourced value additionally passes the
 * monitoring egress policy (DNS resolved, every address checked). A refused
 * org value is reported, never silently replaced by env.
 *
 * @param {string|null|undefined} orgId
 * @param {{ resolver?: object }} [deps] - plus resolveAlertmanagerUrl deps
 * @returns {Promise<{ url: string, source: string, error?: string }>}
 */
async function resolveAlertmanagerTarget(orgId, deps = {}) {
  const r = resolveAlertmanagerUrl(orgId, deps);
  // Nothing usable configured anywhere: nothing to leak, keep the plain message.
  if (r.source !== 'setting' && r.url && !(await isMonitoringOperatorOrg(orgId, deps))) {
    // Instance setting, env and legacy config are the operator's: never served to another org.
    return { url: '', source: 'unset', notConfiguredForOrg: true, error: MONITORING_NOT_CONFIGURED_FOR_ORG };
  }
  if (r.source !== 'setting' || !r.url) return r;
  try {
    await require('./monitoringEgressPolicy.js').assertOrgMonitoringUrlSafe(r.url, { resolver: deps.resolver });
    return r;
  } catch (err) {
    return {
      url: '',
      source: 'setting',
      refused: true,
      error: `Alertmanager URL set for this org is refused: ${err.message}. Set a reachable monitoring address with quox settings set ALERTMANAGER_URL <url>`,
    };
  }
}

/**
 * The instance Prometheus (env PROMETHEUS_URL / legacy monitoring-config.json,
 * read by the caller's own readUrl) for the operator org only.
 * @param {string|null|undefined} orgId
 * @param {{ readUrl: () => string, resolveOperatorOrg?: Function }} deps
 * @returns {Promise<{ url: string, error?: string }>}
 */
async function resolvePrometheusTarget(orgId, deps = {}) {
  let url = '';
  try { url = (deps.readUrl && deps.readUrl()) || ''; } catch { url = ''; }
  if (!url) return { url: '' }; // nothing configured: nothing to leak
  if (!(await isMonitoringOperatorOrg(orgId, deps))) {
    return { url: '', notConfiguredForOrg: true, error: MONITORING_NOT_CONFIGURED_FOR_ORG };
  }
  return { url };
}

const MONITORING_PROXY_READ_METHODS = new Set(['GET', 'HEAD']);

/**
 * Access decision for /api/v1/monitoring/proxy/:service/* (FND_01M6M9GA5AF135ZPF1R5THSX43).
 * The proxy is read-only for every service (GET/HEAD; nothing in the product
 * writes through it, and it never forwarded a request body). Every service it
 * serves from the INSTANCE monitoring config (monitoring-config.json, env,
 * grafana url: alertmanager, prometheus, grafana, uptime-kuma, any key) is the
 * operator org's alone. The one exception is 'proxmox' for a non-operator org,
 * which may proceed on its OWN org vault credential only (instance: false: the
 * caller must not read the instance file or env defaults). Fails closed.
 * @param {{ service: string, method: string, orgId: string|null|undefined }} opts
 * @param {{ resolveOperatorOrg?: Function }} [deps]
 * @returns {Promise<{ allow: true, instance: boolean } | { allow: false, status: number, body: object }>}
 */
async function monitoringProxyAccess({ service, method, orgId } = {}, deps = {}) {
  if (!MONITORING_PROXY_READ_METHODS.has(String(method || '').toUpperCase())) {
    return { allow: false, status: 405, body: { success: false, error: 'method_not_allowed', detail: 'the monitoring proxy is read-only' } };
  }
  if (await isMonitoringOperatorOrg(orgId, deps)) return { allow: true, instance: true };
  if (service === 'proxmox' && orgId) return { allow: true, instance: false };
  return { allow: false, status: 404, body: { success: false, error: 'not_configured_for_org', detail: MONITORING_NOT_CONFIGURED_FOR_ORG } };
}

module.exports = {
  resolveAlertmanagerTarget,
  resolvePrometheusTarget,
  isMonitoringOperatorOrg,
  monitoringProxyAccess,
  MONITORING_NOT_CONFIGURED_FOR_ORG,
  ALERTMANAGER_SETTING_KEY,
  ALERTMANAGER_NOT_CONFIGURED,
  resolveAlertmanagerUrl,
  readLegacyMonitoringConfigUrl,
};
