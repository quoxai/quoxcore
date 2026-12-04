'use strict';

/**
 * Owner card 01M8RXFAGPA9ACN5DCA2ZHPTC2 (2026-12-01): which model source a ContentOps one-shot (brand ingest,
 * content drafting) runs on.
 *
 *   1. The org's own Anthropic key (vault), unchanged.
 *   2. No key: this instance's own Claude subscription, through the SAME governed route chat uses. server.js wires
 *      deps.resolveSubscriptionRoute (the org's model policy allow_oauth gate, the same one /chat and /compact apply,
 *      plus resolveCliOAuthToken for the instance login) and deps.invokeSubscription (attemptAnthropicCliInvoke, the
 *      no-tools CLI one-shot /compact and agents/invoke use). Nothing metered: no API key is added or read here.
 *   3. Neither: a refusal whose message names both fixes. A route check that throws refuses closed.
 *
 * The subscription has no per-call charge, so its cost is recorded as 0 micro-dollars with model_source saying why.
 */

const { computeCostUsdMicro } = require('./modelPricing.js');

const SUBSCRIPTION_REASONS = {
  not_wired: 'the instance subscription route is not wired on this collector',
  no_subscription_login: 'this instance is not signed in to a Claude subscription',
  org_policy_disallows_subscription: "this organisation's model policy does not allow subscription (OAuth) credentials",
  subscription_route_unavailable: 'the instance subscription route could not be checked right now',
};

async function resolveModelSource(orgId, { orgKey, resolveSubscriptionRoute, invokeSubscription }) {
  const apiKey = await orgKey(orgId);
  if (apiKey) return { ok: true, source: 'org_key', apiKey };
  if (typeof resolveSubscriptionRoute !== 'function' || typeof invokeSubscription !== 'function') {
    return { ok: false, reason: 'not_wired' };
  }
  let route;
  try { route = await resolveSubscriptionRoute(orgId); } catch (err) {
    console.warn(`[contentModelSource] subscription route check failed org=${orgId}: ${err && err.message}; refusing`);
    return { ok: false, reason: 'subscription_route_unavailable' };
  }
  if (!route || route.allowed !== true || !route.cliOAuthToken) {
    const reason = route && typeof route.reason === 'string' && SUBSCRIPTION_REASONS[route.reason] ? route.reason : 'subscription_route_unavailable';
    return { ok: false, reason };
  }
  return { ok: true, source: 'instance_subscription', cliOAuthToken: route.cliOAuthToken };
}

/** One model call on the chosen source. Same candidate, agentId, prompt and maxTokens either way. */
function callSource(source, { invokeAnthropic, invokeSubscription }, args) {
  if (source.source === 'instance_subscription') return invokeSubscription({ ...args, cliOAuthToken: source.cliOAuthToken });
  return invokeAnthropic({ ...args, apiKey: source.apiKey });
}

function costUsdMicroFor(source, inTok, outTok, model) {
  if (source.source === 'instance_subscription') return 0;
  return computeCostUsdMicro(inTok, outTok, `anthropic/${model}`);
}

function refusalMessage(what, reason) {
  const why = SUBSCRIPTION_REASONS[reason] || SUBSCRIPTION_REASONS.subscription_route_unavailable;
  return `This organisation has no Anthropic key in its vault, and ${why}, so ${what} cannot run. `
    + "Either add an Anthropic key in Settings, or sign this instance in to its Claude subscription and allow subscription credentials in the organisation's model policy, then try again.";
}

module.exports = { resolveModelSource, callSource, costUsdMicroFor, refusalMessage, SUBSCRIPTION_REASONS };
