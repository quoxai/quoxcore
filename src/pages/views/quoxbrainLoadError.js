// Turn a failed brain read into words a person can act on.
//
// quoxbrainClient throws `new Error(body.error || 'HTTP <status>')`. When
// nginx gives up on a slow brain read it answers 504 with an HTML body, so
// the view used to print the bare "HTTP 504". A timeout is not a broken
// brain, it is a slow one, and the right move is to try again, so say that.

const TIMEOUT_RE = /\bHTTP 504\b|gateway time-?out|timed? ?out|timeout/i
const UNREACHABLE_RE = /\bHTTP 50[23]\b|bad gateway|service unavailable|failed to fetch|networkerror|load failed/i

export const BRAIN_TIMEOUT_MESSAGE = 'The brain took too long to answer. Try again.'
export const BRAIN_UNREACHABLE_MESSAGE = 'The brain could not be reached just now. Try again.'

export function describeBrainLoadError(err, fallback = 'Something went wrong loading the brain.') {
  const status = err && typeof err === 'object' ? err.status : undefined
  const message = err && typeof err === 'object' ? (err.message || '') : String(err || '')
  if (status === 504 || (err && err.name === 'AbortError') || TIMEOUT_RE.test(message)) {
    return BRAIN_TIMEOUT_MESSAGE
  }
  if (status === 502 || status === 503 || UNREACHABLE_RE.test(message)) {
    return BRAIN_UNREACHABLE_MESSAGE
  }
  return message || fallback
}
