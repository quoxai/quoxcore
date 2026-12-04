/**
 * QUOXCHAT-BRUTALOOP W19: provider_failing alert.
 *
 * When the answer model keeps failing (expired key, no credit), every visitor
 * gets the temporary-problem line and nobody is told. This tracker counts
 * consecutive failed model turns per widget; three inside ten minutes raise
 * one alert, at most once an hour per widget. A turn the model actually
 * answered resets the run.
 *
 * In-memory by design (like provider cooldowns): a collector restart costs at
 * most one extra alert, never a missed outage on a widget that keeps failing.
 */

const DEFAULTS = { threshold: 3, windowMs: 10 * 60 * 1000, cooldownMs: 60 * 60 * 1000, maxWidgets: 5000 };

/**
 * Human-readable provider status, built ONLY from the provider name and the
 * HTTP status / error class. The provider's error message is never used: an
 * OpenAI 401 echoes a fragment of the rejected key in its message.
 */
function describeProviderStatus(provider, err) {
  const status = Number(err && err.status);
  const name = provider ? String(provider) : 'provider';
  let what;
  if (status === 401) what = '401 (API key rejected: expired, revoked or wrong)';
  else if (status === 402) what = '402 (account out of credit)';
  else if (status === 403) what = '403 (access denied for this key or model)';
  else if (status === 404) what = '404 (model or endpoint not found)';
  else if (status === 429) what = '429 (rate limited or quota exceeded)';
  else if (Number.isFinite(status) && status >= 500) what = `${status} (provider server error)`;
  else if (/insufficient_quota|credit balance|billing|payment required/i.test(String(err && err.message || ''))) what = 'out of credit';
  else if (err && (err.name === 'TimeoutError' || err.code === 'deadline_exceeded')) what = 'timed out';
  else if (Number.isFinite(status) && status > 0) what = String(status);
  else what = 'unreachable or failed without a status';
  return `${name} ${what}`;
}

function createProviderFailingTracker(opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const runs = new Map(); // widgetId -> { failures: [{ at, status, conversation_id }], lastAlertAt }

  function entry(widgetId) {
    let e = runs.get(widgetId);
    if (!e) {
      e = { failures: [], lastAlertAt: 0 };
      runs.set(widgetId, e);
      if (runs.size > cfg.maxWidgets) runs.delete(runs.keys().next().value);
    }
    return e;
  }

  /**
   * Record one failed model turn. Returns { alert: true, count, status,
   * conversation_ids } when this failure should raise the alert, else
   * { alert: false, count }.
   */
  function recordFailure(widgetId, { status = null, conversation_id = null } = {}) {
    if (!widgetId) return { alert: false, count: 0 };
    const t = now();
    const e = entry(widgetId);
    e.failures = e.failures.filter((f) => t - f.at <= cfg.windowMs);
    e.failures.push({ at: t, status, conversation_id });
    const count = e.failures.length;
    if (count < cfg.threshold) return { alert: false, count };
    if (e.lastAlertAt && t - e.lastAlertAt < cfg.cooldownMs) return { alert: false, count, suppressed: true };
    e.lastAlertAt = t;
    const conversation_ids = [...new Set(e.failures.map((f) => f.conversation_id).filter(Boolean))];
    return { alert: true, count, status: e.failures[e.failures.length - 1].status, conversation_ids };
  }

  /** A turn the model answered: the consecutive run is over (hourly cap kept). */
  function recordSuccess(widgetId) {
    const e = runs.get(widgetId);
    if (e) e.failures = [];
  }

  function reset() { runs.clear(); }

  return { recordFailure, recordSuccess, reset };
}

/**
 * W19 (2026-11-20): a dead or out-of-credit key now fails over, so visitors
 * get answered and the consecutive-failure tracker never fires. The org must
 * still be told its key is broken: one alert per widget+provider per hour,
 * even though the turn was answered.
 */
function createAccountAlertThrottle({ cooldownMs = DEFAULTS.cooldownMs, maxEntries = DEFAULTS.maxWidgets, now = () => Date.now() } = {}) {
  const last = new Map(); // `${widget}|${provider}` -> ts
  function shouldAlert(widgetId, provider) {
    if (!widgetId || !provider) return false;
    const k = `${widgetId}|${provider}`;
    const t = now();
    const prev = last.get(k);
    if (prev !== undefined && t - prev < cooldownMs) return false;
    last.delete(k);
    last.set(k, t);
    if (last.size > maxEntries) last.delete(last.keys().next().value);
    return true;
  }
  function reset() { last.clear(); }
  return { shouldAlert, reset };
}

module.exports = { createProviderFailingTracker, createAccountAlertThrottle, describeProviderStatus, PROVIDER_FAILING_DEFAULTS: DEFAULTS };
