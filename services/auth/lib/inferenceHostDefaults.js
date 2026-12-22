/**
 * quox#2212: every local inference host starts watch-only, whichever path stored it.
 *
 * `quox llama hosts add` goes through the collector (lib/inferenceHosts.js register), which sets
 * read_only and no_auto_route. `quox provider connect ollama` and the TUI /connect write the vault
 * directly, so the vault create applies the same defaults here. Lifting them is a separate,
 * deliberate step (collector setFlags, which also refuses protected hosts).
 */
export const INFERENCE_HOST_TYPES = Object.freeze(['ollama', 'lmstudio', 'vllm']);

export function applyWatchOnlyDefaults(integrationType, credentials) {
    if (!INFERENCE_HOST_TYPES.includes(integrationType)) return credentials;
    if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) return credentials;
    return { ...credentials, read_only: true, no_auto_route: true };
}
