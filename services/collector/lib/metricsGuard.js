'use strict';
/**
 * The guard in front of GET /metrics. The Prometheus exposition is INSTANCE-scoped (every fleet agent, labelled by
 * host id), so it is the instance operator's read, or a Prometheus scraper holding PROMETHEUS_SCRAPE_TOKEN. An org
 * admin or member gets 403 and a plain sentence; an unconfirmable operator check fails closed (503).
 * SEER finding FND_01M8QKKVPMDPWGRY3ZCRFHAX2R, 2026-12-01: before this any signed-in user of any org read it.
 */
const { resolveCollectorView } = require('./jobs/runtimeRoute.js');
const { timingSafeEqual } = require('crypto');

function sameSecret(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8'); const y = Buffer.from(String(b || ''), 'utf8');
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

/**
 * createMetricsGuard({ operatorVerdict, isAdminUser, scrapeToken, requireAuth }) -> one middleware for /metrics:
 *   1. a request whose bearer IS the scrape token passes at once (a Prometheus scraper has no JWT and no service key,
 *      so it must be let through BEFORE the auth middleware, VULCAN 2026-12-01);
 *   2. everyone else goes through requireAuth (the app's requireServiceOrUserAuth()), then only the operator view passes.
 * A service-key caller with no user is refused 401 by design (the safe side): the exposition is a person's read.
 */
function createMetricsGuard({ operatorVerdict, isAdminUser, scrapeToken = '', requireAuth = null } = {}) {
  if (typeof operatorVerdict !== 'function' || typeof isAdminUser !== 'function') throw new Error('createMetricsGuard needs operatorVerdict and isAdminUser');
  async function operatorOnly(req, res, next) {
    if (!req.user) return res.status(401).json({ success: false, error_code: 'unauthenticated', error: 'Authentication required.' });
    const who = await resolveCollectorView(req, { operatorVerdict, isAdminUser });
    if (who.error) {
      const [status, code, msg] = who.error;
      if (status === 503) return res.status(503).json({ success: false, error_code: code, error: msg });
      return res.status(403).json({ success: false, error_code: 'operator_required', error: 'The collector metrics are instance-scoped (every fleet host): only the instance operator or a Prometheus scraper with the scrape token may read them.' });
    }
    if (who.view !== 'operator') {
      return res.status(403).json({ success: false, error_code: 'operator_required', error: 'The collector metrics are instance-scoped (every fleet host): only the instance operator or a Prometheus scraper with the scrape token may read them.' });
    }
    return next();
  }
  return function metricsGuard(req, res, next) {
    const auth = (req.headers && req.headers.authorization) || '';
    const bearer = /^Bearer\s+(\S+)$/i.exec(auth);
    if (bearer && scrapeToken && sameSecret(bearer[1], scrapeToken)) return next();
    if (typeof requireAuth === 'function') return requireAuth(req, res, (err) => (err ? next(err) : operatorOnly(req, res, next)));
    return operatorOnly(req, res, next);
  };
}

/** One gauge line for the exposition: whether a scrape token is configured (never its value). */
function scrapeTokenLines(scrapeToken) {
  return [
    '# HELP quox_collector_metrics_scrape_token_configured 1 when PROMETHEUS_SCRAPE_TOKEN is set for GET /metrics, else 0',
    '# TYPE quox_collector_metrics_scrape_token_configured gauge',
    `quox_collector_metrics_scrape_token_configured ${scrapeToken ? 1 : 0}`,
  ];
}

module.exports = { createMetricsGuard, scrapeTokenLines };
