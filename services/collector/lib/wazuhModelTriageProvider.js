'use strict';

/**
 * WAZ P12 (VULCAN review of 7f5f81705, change 1): the optional Wazuh model triage's model call, using ONLY credentials
 * the org itself stores. The org's keys come from auth's credential resolver with fallback_to_instance and
 * fallback_to_env OFF, and only a key whose source is 'vault' (the org's own stored credential) counts. There is
 * deliberately no process.env key, no instance key, no Claude CLI OAuth token, and no candidate for a provider the
 * org has no key for. No org key (or auth unreachable) throws code 'no_org_provider' and nothing is sent.
 *
 * The provider choice is still the org's governed plan (resolveCollectorPolicyPlan + buildCandidateChain), fed only
 * the org's own keys, then narrowed to the providers the org holds a key for. No tools on any hop.
 */

const ORG_PROVIDERS = ['anthropic', 'openai'];

function noOrgProvider(detail) {
  const e = new Error('no_org_provider');
  e.code = 'no_org_provider';
  if (detail) e.detail = detail;
  return e;
}

/** { anthropic?: key, openai?: key } of keys this org stores itself; {} on any failure. */
async function resolveOrgOwnedKeys(orgId, { fetchImpl, authBaseUrl, headers }) {
  try {
    const resp = await fetchImpl(`${authBaseUrl}/api/setup/internal/resolve`, {
      method: 'POST',
      headers: { ...(typeof headers === 'function' ? headers() : headers || {}), 'Content-Type': 'application/json' },
      body: JSON.stringify({ org_id: orgId, providers: ORG_PROVIDERS, channels: [], fallback_to_instance: false, fallback_to_env: false }),
      signal: AbortSignal.timeout(5000),
    });
    if (!resp || !resp.ok) return {};
    const data = await resp.json();
    const out = {};
    for (const p of ORG_PROVIDERS) {
      const r = data && data.providers && data.providers[p];
      if (r && r.source === 'vault' && typeof r.key === 'string' && r.key) out[p] = r.key;
    }
    return out;
  } catch { return {}; }
}

function createOrgOwnedModelCaller({ fetchImpl = fetch, authBaseUrl, headers, resolvePlan, buildCandidateChain, executeWithFailover, attemptAnthropicApi, attemptOpenAi, onHop }) {
  return async function orgOwnedModelCall({ orgId, system, prompt, maxTokens }) {
    const keys = await resolveOrgOwnedKeys(orgId, { fetchImpl, authBaseUrl, headers });
    if (!keys.anthropic && !keys.openai) throw noOrgProvider('no stored org key');
    const resolved = await resolvePlan({
      orgId, userAccessToken: null, anthropicApiKey: keys.anthropic || '', cliOAuthToken: '',
      providerKeys: keys.openai ? { openai_api_key: keys.openai } : {},
    });
    const candidates = buildCandidateChain({ plan: resolved.plan, policyContext: resolved.policyContext })
      .filter((c) => c && ((c.provider === 'anthropic' && keys.anthropic) || (c.provider === 'openai' && keys.openai)));
    if (!candidates.length) throw noOrgProvider('the plan names no provider this org has a key for');
    const attempt = async (candidate) => {
      if (candidate.provider === 'anthropic') {
        return attemptAnthropicApi({ candidate, agentId: 'argus', context: system, task: prompt, apiKey: keys.anthropic, maxTokens });
      }
      return attemptOpenAi({ candidate, agentId: 'argus', context: system, task: prompt, apiKey: keys.openai, orgId, agentTools: [] });
    };
    const { result, candidate } = await executeWithFailover({ candidates, attempt, ...(typeof onHop === 'function' ? { onHop: (hop, next) => onHop(hop, next, orgId) } : {}) });
    return { text: result.result, provider: candidate.provider, model: (result.usage && result.usage.model) || candidate.model, usage: result.usage || null };
  };
}

module.exports = { createOrgOwnedModelCaller, resolveOrgOwnedKeys, ORG_PROVIDERS };
