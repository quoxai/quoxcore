const EXPLICIT_EXECUTION_SOURCES = new Set([
  'user_selection',
  'toolbar_selection',
  'vault_credential_selection',
  'personal_preference',
  'assistant_recommendation',
  'specialist_lock',
])

// With the org's execution policy disabled, an assistant's built-in recommendation
// (every built-in agent carries anthropic/claude) is a display hint, not a choice the
// user made. Sending it would pin the collector to that provider and bypass the org's
// connected-provider routing. A specialist lock still pins.
export function shouldSendResolvedLlmSelection(executionPlan, { policyEnabled = true } = {}) {
  if (policyEnabled === false && executionPlan?.source === 'assistant_recommendation') return false
  return EXPLICIT_EXECUTION_SOURCES.has(executionPlan?.source)
}
