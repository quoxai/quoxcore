/**
 * orgPrimaryProvider.js: which LLM provider is the org's "primary" for chat.
 *
 * ONE helper for two callers that used to disagree:
 *   - GET /chat/status (buildChatStatus) reported a connected-provider ladder
 *     (openai key -> anthropic key -> vault oauth -> CLI credentials -> none);
 *   - resolveCollectorPolicyPlan fell back to the policy's systemDefault, which is
 *     anthropic/claude regardless of what the org connected. With the execution
 *     policy disabled an OpenAI-only org therefore had every chat turn routed to
 *     anthropic and failing.
 *
 * Precedence: the governed org setting DEFAULT_CHAT_PROVIDER when it names a provider
 * the org still has connected; otherwise the ladder; otherwise null. A setting that
 * names a provider which is no longer connected never fails the turn: the ladder
 * answers and `settingIgnored` says why. Exception (QLLAMA-P1d): a setting naming a LOCAL
 * provider is honoured even when it is not connected (`localOnly`, `settingUnavailable`), so the
 * turn fails honestly on that provider instead of going to a cloud provider.
 */

'use strict';

const path = require('path');
const { pathToFileURL } = require('url');

const SETTING_KEY = 'DEFAULT_CHAT_PROVIDER';

// Providers the setting may name. Anthropic and OpenAI are the ladder providers; the rest
// are connectable providers the chat path can address by provider id.
const CHAT_PROVIDER_IDS = ['anthropic', 'openai', 'gemini', 'perplexity', 'openrouter', 'groq', 'together', 'local'];

const LADDER = ['openai_api_key', 'anthropic_api_key', 'vault_oauth', 'cli_credentials'];

let catalogPromise = null;
async function loadCatalog() {
  if (!catalogPromise) {
    const rel = (p) => pathToFileURL(path.join(__dirname, p)).href;
    // Absolute file:// URLs sidestep the vite-node relative-specifier bug (see llmRoutingPolicy.cjs).
    catalogPromise = import(rel('../../../src/config/modelCatalog.js'))
      .catch(() => import(rel('../src/config/modelCatalog.js')));
  }
  return catalogPromise;
}

/**
 * Which providers are connected, by provider id. `extraConnected` carries the providers
 * only the caller can probe (OpenAI-compatible presets from the vault, Ollama).
 */
function connectedProviders({
  providerKeys = {}, anthropicApiKey = '', cliOAuthToken = '', vaultOAuthToken = '',
  vaultCredential = null, localSource = null, extraConnected = [],
} = {}) {
  const out = new Set(extraConnected || []);
  if (providerKeys.openai_api_key) out.add('openai');
  if (anthropicApiKey || cliOAuthToken || vaultOAuthToken) out.add('anthropic');
  if (providerKeys.gemini_api_key) out.add('gemini');
  if (providerKeys.perplexity_api_key) out.add('perplexity');
  if (localSource) out.add('local');
  if (vaultCredential && vaultCredential.provider && vaultCredential.key) out.add(vaultCredential.provider);
  return out;
}

function ladderAuthMethod({ providerKeys = {}, anthropicApiKey = '', cliOAuthToken = '', vaultOAuthToken = '' } = {}) {
  if (providerKeys.openai_api_key) return 'openai_api_key';
  if (anthropicApiKey) return 'anthropic_api_key';
  if (vaultOAuthToken) return 'vault_oauth';
  if (cliOAuthToken) return 'cli_credentials';
  return 'none';
}

function authMethodForProvider(provider, inputs) {
  if (provider === 'openai') return 'openai_api_key';
  if (provider === 'anthropic') {
    if (inputs.anthropicApiKey) return 'anthropic_api_key';
    if (inputs.vaultOAuthToken) return 'vault_oauth';
    return 'cli_credentials';
  }
  return `${provider}_api_key`;
}

/**
 * @returns {Promise<{ provider: string|null, model: string|null, source: 'setting'|'ladder'|'none',
 *   authMethod: string, connected: string[], settingIgnored?: string }>}
 */
async function resolveOrgPrimaryProvider(input = {}) {
  const { setting = null, getDefaultModel = null } = input;
  const modelFor = getDefaultModel || (await loadCatalog()).getDefaultModel;
  const defaultModelId = (provider) => {
    const m = modelFor(provider);
    return (m && (m.id || m)) || null;
  };
  const connected = connectedProviders(input);
  const connectedList = [...connected].sort();
  const wanted = typeof setting === 'string' ? setting.trim().toLowerCase() : '';

  let settingIgnored;
  if (wanted) {
    // QLLAMA-P1d: a local default (ollama, local source, lmstudio, vllm) stays local. Connected or
    // not, the turn goes to that provider, whose own connection check fails honestly; it is never
    // replaced by the cloud ladder. The catalogue has no model for these, so 'default' lets the
    // routing system default carry it (each provider resolves 'default' to its own model).
    const { isLocalProvider, localSettingUnavailableMessage } = require('./localProviderGuard.js');
    if (isLocalProvider(wanted)) {
      return {
        provider: wanted, model: defaultModelId(wanted) || 'default', source: 'setting',
        authMethod: connected.has(wanted) ? authMethodForProvider(wanted, input) : 'none',
        connected: connectedList, localOnly: true,
        ...(connected.has(wanted) ? {} : { settingUnavailable: localSettingUnavailableMessage(SETTING_KEY, wanted) }),
      };
    }
    if (connected.has(wanted)) {
      return {
        provider: wanted, model: defaultModelId(wanted), source: 'setting',
        authMethod: authMethodForProvider(wanted, input), connected: connectedList,
      };
    }
    settingIgnored = `${SETTING_KEY} is set to ${wanted} but ${wanted} is not connected for this org`
      + (connectedList.length ? ` (connected: ${connectedList.join(', ')})` : ' (no provider is connected)')
      + '; using the connected-provider order instead.';
  }

  const authMethod = ladderAuthMethod(input);
  const result = (provider) => ({
    provider, model: provider ? defaultModelId(provider) : null,
    source: provider ? 'ladder' : 'none', authMethod, connected: connectedList,
    ...(settingIgnored ? { settingIgnored } : {}),
  });
  if (authMethod === 'openai_api_key') return result('openai');
  if (LADDER.includes(authMethod)) return result('anthropic');
  return result(null);
}

/**
 * Settings-write check for DEFAULT_CHAT_PROVIDER: only a provider the org currently has
 * connected is accepted. Pure; the caller supplies the connection inputs.
 * @returns {{ valid: boolean, reason?: string }}
 */
function validateDefaultChatProvider(value, connectionInputs = {}) {
  const wanted = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!CHAT_PROVIDER_IDS.includes(wanted)) {
    return { valid: false, reason: `invalid value for ${SETTING_KEY}: must be one of ${CHAT_PROVIDER_IDS.join(', ')}` };
  }
  const connected = [...connectedProviders(connectionInputs)].sort();
  if (!connected.includes(wanted)) {
    return {
      valid: false,
      reason: `${wanted} is not connected for this org, so it cannot be the default chat provider. `
        + (connected.length ? `Connected providers: ${connected.join(', ')}.` : 'No provider is connected yet; connect one in Settings first.'),
    };
  }
  return { valid: true };
}

module.exports = {
  SETTING_KEY,
  CHAT_PROVIDER_IDS,
  resolveOrgPrimaryProvider,
  validateDefaultChatProvider,
  connectedProviders,
};
