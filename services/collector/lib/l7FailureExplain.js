'use strict';
/**
 * Plain-words reason + the one next step for an L7 (model dispatch) failure.
 * Chat must never show a bare `l7_denied` / `l7.dispatch_failed`. Verbs are real:
 * `quox provider list|connect`, `quox llm status`.
 */
const { classifyLlmError } = require('./llmFailover.cjs');

const STATUS = 'Check `quox llm status`, then retry.';

function explainL7Failure(err) {
  const text = String((err && (err.message || err.error)) || '').replace(/\s+/g, ' ').trim();
  const code = err && err.code;

  if (code === 'E2BIG' || /\bE2BIG\b|argument list too long/i.test(text)) {
    return 'The request was too large for the model runner to start (the agent context exceeded the process argument limit). Send a shorter message, or ask a narrower agent with `quox chat --agent <name>`.';
  }
  if (code === 'auth_required' || /auth_required|no[_ ]usable|_no_credential|no credential|no api key/i.test(text)) {
    return 'No working model provider is set up for this workspace. See `quox provider list`, then connect one with `quox provider connect <kind>` (for example anthropic or openai).';
  }
  const cls = err ? classifyLlmError(err) : 'fatal';
  if (cls === 'auth_expired') {
    return 'The model provider rejected this workspace\'s credential (expired or revoked). Reconnect it with `quox provider connect <kind>`; `quox provider test` shows which one failed.';
  }
  if (cls === 'quota_exhausted') {
    return 'The model provider quota or usage limit is used up. Check `quox llm status` for the failover target, or connect another provider with `quox provider connect <kind>`.';
  }
  if (cls === 'rate_limited' || cls === 'overloaded' || cls === 'transient') {
    return `The model provider is busy or temporarily unreachable. Wait a moment and retry. ${STATUS}`;
  }
  const detail = text ? text.slice(0, 160) : 'no detail was returned';
  return `The model request failed (${detail}). ${STATUS}`;
}

module.exports = { explainL7Failure };
