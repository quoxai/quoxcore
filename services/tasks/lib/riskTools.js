// riskTools.js — shared HIGH_RISK_TOOLS set.
//
// Split out of autonomyDecision.js so agentStanding.js's risk-tiering
// (redemption eligibility: "3 consecutive clean supervised runs whose
// MINIMUM risk tier is at least the tier that triggered the drop") can
// join against the exact same set makeDecision()'s tool-risk check uses,
// without agentStanding.js <-> autonomyDecision.js forming a circular
// import (autonomyDecision.js also imports agentStanding.js for the
// standing gate).
//
// NOTE (2026-08-09 audit): this is a bypassable denylist — a tool string
// outside this set sails through both makeDecision()'s tool-risk check and
// Standing's risk-tiering unescalated/untiered. That finding is about a
// different design (the tool-risk gate itself) and does not block
// Standing; Standing uses this set as-is, same as makeDecision() does.
export const HIGH_RISK_TOOLS = new Set([
  'ssh_exec', 'system_admin', 'docker_extended',
  'proxmox_vm_action', 'security_audit'
])

// OBJECTIVES (2026-10-25): outward / irreversible tool classification for the
// DAG executor's pre-run gate. HIGH_RISK_TOOLS (above) names a few infra tools
// exactly; the outward verbs (publish, post, send, delete, deploy ...) are
// matched on the tool-name tokens so a new publish_* tool is gated without
// editing a list. Name tokens only: a tool called "postgres_read" is not "post".
const IRREVERSIBLE_TOKENS = new Set([
  'publish', 'post', 'tweet', 'send', 'email', 'sms', 'broadcast', 'announce',
  'delete', 'remove', 'destroy', 'drop', 'purge', 'wipe', 'erase',
  'deploy', 'release', 'push', 'merge', 'upload', 'pay', 'charge', 'refund',
  'transfer', 'shutdown', 'reboot', 'terminate',
])

// Tools whose NAME carries no outward verb but which hand work to a publisher or another system (2026-10-26: submitting a
// blog draft to the site's publisher is the step the human must approve first).
const OUTWARD_TOOLS = new Set(['blog_draft_submit'])

/** True when a tool does something outward or that cannot be taken back. */
export function isIrreversibleTool(name) {
  if (typeof name !== 'string' || !name) return false
  const n = name.toLowerCase()
  if (HIGH_RISK_TOOLS.has(n) || OUTWARD_TOOLS.has(n)) return true
  return n.split(/[^a-z0-9]+/).some(tok => IRREVERSIBLE_TOKENS.has(tok))
}

// Decomposed steps are imperative ("Publish the note ...", "Verify the post is
// live"). A step can be outward while its declared tools are generic browser_*
// calls (live finding 2026-10-25: a LinkedIn publish step carried only
// browser_navigate/click/type), so the LEADING verb of the title counts too.
// Leading verb only: "Verify the post is live" must not be gated for saying post.
const IRREVERSIBLE_LEADING_VERBS = new Set([
  'publish', 'post', 'tweet', 'send', 'email', 'broadcast', 'announce',
  'delete', 'remove', 'destroy', 'purge', 'wipe', 'drop',
  'deploy', 'release', 'push', 'merge', 'upload', 'pay', 'charge', 'refund',
  'transfer', 'terminate', 'reboot', 'shutdown', 'submit',
])

/** The outward verb a step title leads with, or null. */
export function irreversibleLeadingVerb(title) {
  if (typeof title !== 'string') return null
  const first = title.trim().toLowerCase().match(/^[a-z]+/)
  return first && IRREVERSIBLE_LEADING_VERBS.has(first[0]) ? first[0] : null
}
