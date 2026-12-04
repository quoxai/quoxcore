/**
 * Prometheus Executor
 *
 * Inline executor for prometheus entity tools.
 * Routes each tool ID to the correct Prometheus API endpoint with GET.
 */

const fs = require('fs');
const path = require('path');

const MONITORING_CONFIG_PATH = path.join(__dirname, '..', 'monitoring-config.json');

function getPrometheusUrl() {
  const u = process.env.PROMETHEUS_URL || (() => {
    try { const c = JSON.parse(fs.readFileSync(MONITORING_CONFIG_PATH, 'utf8')); return c.prometheus?.url || ''; } catch { return ''; }
  })();
  // FND_...TX95 defence-in-depth: never fetch a denied SSRF target (loopback/link-local/metadata). A denied stored
  // URL reads as not-configured so callers refuse cleanly; normal LAN (RFC1918) stays allowed.
  if (u) { try { if (require('./monitoringEgressPolicy.js').orgMonitoringUrlRefusal(u)) return ''; } catch {} }
  return u;
}

module.exports = {
  async execute(toolId, input, ctx) {
    // FND_01M6M9GA5AF135ZPF1R5THSX43: the instance Prometheus is the operator's;
    // any other org (or no org) gets the honest per-org message, no fetch.
    if (!['prometheus.query', 'prometheus.range', 'prometheus.alerts', 'prometheus.targets'].includes(toolId) && getPrometheusUrl()) {
      return { success: false, error: `Unknown prometheus tool: ${toolId}` };
    }
    const prom = await require('./alertmanagerConfig.js').resolvePrometheusTarget(ctx && ctx.orgId, { readUrl: getPrometheusUrl });
    if (prom.notConfiguredForOrg) return { success: false, error: prom.error };
    const base = prom.url;
    if (!base) {
      return { success: false, error: 'Prometheus not configured. Set PROMETHEUS_URL environment variable.' };
    }

    try {
      let url;
      switch (toolId) {
        case 'prometheus.query': {
          const params = new URLSearchParams({ query: input.query });
          if (input.time) params.set('time', input.time);
          if (input.timeout) params.set('timeout', input.timeout);
          url = `${base}/api/v1/query?${params}`;
          break;
        }
        case 'prometheus.range': {
          const params = new URLSearchParams({
            query: input.query,
            start: input.start,
            end: input.end,
            step: input.step || '15s'
          });
          url = `${base}/api/v1/query_range?${params}`;
          break;
        }
        case 'prometheus.alerts':
          url = `${base}/api/v1/alerts`;
          break;
        case 'prometheus.targets':
          url = `${base}/api/v1/targets`;
          break;
        default:
          return { success: false, error: `Unknown prometheus tool: ${toolId}` };
      }

      const resp = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!resp.ok) {
        const text = await resp.text();
        return { success: false, error: `Prometheus ${resp.status}: ${text.substring(0, 200)}` };
      }
      const data = await resp.json();
      return { success: true, ...data };
    } catch (err) {
      return { success: false, error: `Prometheus request failed: ${err.message}` };
    }
  }
};
