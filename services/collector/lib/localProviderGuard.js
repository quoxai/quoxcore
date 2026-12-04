/**
 * localProviderGuard.js (QLLAMA-P1d): a request or org setting that chose a LOCAL provider stays
 * local or fails with an honest error. It never silently goes to a cloud provider.
 *
 * Local family: ollama, a local inference source ('local'), and the self-hosted OpenAI-compatible
 * presets (lmstudio, vllm; the presets whose `hosted` flag is false in openaiCompatProvider.js).
 * 'custom' is hosted by definition there, so it is not local.
 *
 * Why this exists: the shared resolver (shared/llm-routing/resolve.js) replaces any provider that
 * is not in the static model catalogue with the system default, which is a cloud provider. Each
 * route restores the local providers it can serve afterwards (applyOllamaSelection,
 * applyCompatSelection); anything it cannot restore would otherwise run on the cloud default.
 * Every dispatch point calls localRouteRefusal() on its FINAL plan. An operator-declared fallback
 * order (policy fallbacks, llm_failover_order) stays the explicit opt-in.
 */

'use strict';

const LOCAL_IDS = new Set(['ollama', 'local', 'local-inference', 'local_inference']);

function norm(v) {
  return typeof v === 'string' ? v.trim().toLowerCase() : '';
}

function selfHostedPreset(id) {
  const compat = require('./openaiCompatProvider.js');
  const presetId = compat.resolvePresetId(id);
  const preset = presetId ? compat.PRESETS[presetId] : null;
  return !!(preset && preset.hosted === false);
}

/** True when `provider` (with an optional openai_compatible `preset`) runs on the operator's own hardware. */
function isLocalProvider(provider, preset) {
  const p = norm(provider);
  if (!p) return false;
  if (LOCAL_IDS.has(p)) return true;
  if (p === 'openai_compatible') return selfHostedPreset(preset);
  return selfHostedPreset(p);
}

/**
 * Null when the plan may run; otherwise { error, message } for a local request whose resolved plan
 * is not local (the resolver swapped it, or a policy blocked the override). Cloud requests: null.
 */
function localRouteRefusal({ requestedProvider, plan } = {}) {
  if (!isLocalProvider(requestedProvider)) return null;
  if (plan && isLocalProvider(plan.provider, plan.preset)) return null;
  const asked = norm(requestedProvider);
  return {
    error: 'local_provider_unavailable',
    message: `This request asked for the local provider ${asked}, which this path cannot run right now`
      + (plan && plan.provider ? ` (it resolved to ${plan.provider})` : '')
      + `. A local request is not sent to a cloud provider. Check the ${asked} connection in Settings, or choose a provider explicitly.`,
  };
}

/** Honest message for an org default naming a local provider that is not connected. */
function localSettingUnavailableMessage(settingKey, provider) {
  return `${settingKey} is set to ${provider} but ${provider} is not connected for this org. `
    + `Chat stays on ${provider} and fails until it is connected; a local default is not replaced by a cloud provider.`;
}

module.exports = { isLocalProvider, localRouteRefusal, localSettingUnavailableMessage };
