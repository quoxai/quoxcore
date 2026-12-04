/**
 * QUOXCHAT-BRUTALOOP W19: a simulation scenario whose call errored, timed out
 * or produced no answer was NOT answered. It is never a score and never a
 * pass (an llm_error reply once scored 35/35). Mirrors scenarioUnanswered in
 * services/auth/routes/widget-scenarios.js so the tab reads the same verdict
 * the publish gate does, against servers old and new.
 */

function replyText(resp) {
  if (typeof resp === 'string') return resp
  if (resp && typeof resp.text === 'string') return resp.text
  return null
}

export function scenarioUnanswered(r) {
  if (!r) return false
  if (r.infra_error || r.timed_out || r.status === 'timed_out' || r.error) return true
  const resp = r.response
  if (resp && typeof resp === 'object' && resp.error) return true
  if (resp !== undefined && !String(replyText(resp) || '').trim()) return true
  return false
}

/** The reason a result was not answered, in plain words. */
export function unansweredReason(r) {
  const raw = r?.error || (r?.response && typeof r.response === 'object' ? r.response.error : null)
    || (r?.timed_out || r?.status === 'timed_out' ? 'the call timed out' : null)
    || (r?.infra_error ? 'the chat service could not be reached' : null)
  const why = raw ? String(raw) : 'the answer model returned an empty reply'
  return `Not answered: ${why}`.slice(0, 500)
}

// The qc-golive server stores an unanswered scenario as not run, with notes
// that start with this prefix.
const STORED_PREFIX = /^not run: the answer model did not answer/i

/** True when a stored scenario row's last run was not answered. */
export function rowNotAnswered(row) {
  if (!row) return false
  if (row.last_not_answered === true) return true
  return row.last_score == null && row.last_passed == null && STORED_PREFIX.test(String(row.last_notes || ''))
}
