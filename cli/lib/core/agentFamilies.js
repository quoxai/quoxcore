// Agent family ids, mirrored from src/config/agentFamilies.js (the authority).
// The published CLI does not ship src/config, so it keeps this copy;
// cli/test/core/agentFamilies.test.js fails if the two drift.
export const AGENT_FAMILY_IDS = [
  'command', 'devops', 'monitoring', 'secops', 'development',
  'assistantq', 'knowledge', 'marketing', 'voice', 'governance',
];
