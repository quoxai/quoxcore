/**
 * QLOOP: the terminal `reason` of a loop is user-facing and lands on evidence surfaces, so it is a clean human
 * statement. Anything raw (claude-cli stderr such as seven_day / out_of_credits warnings, dls_ session ids, an observer's
 * free text) moves to a separate `diagnostics` field that is kept but not shown by default.
 */
const NOISE_RE = /\b(?:seven_day|five_hour|out_of_credits|overage|rate[ _-]?limit|stderr)\b|\bdls_[0-9a-z]+|\bseq \d+/i

const after = (n) => (n != null && n > 0 ? ` after turn ${n}` : '')

// "Loop halted on demand by <id> (<display name>): <notes>" is what haltLoopObjective writes when the person's name
// could be resolved. The clean sentence uses the name, never the id, and says where the stop came from.
const NAMED_HALT_RE = /^Loop halted on demand by \S+ \(([^)]{1,80})\)(?::\s*(.*))?$/i
const haltSurface = (notes) => (/^via quoxon\b/i.test(notes || '') ? ' from the terminal' : /^approved halt card\b/i.test(notes || '') ? ' from chat' : '')

/** @returns {{reason: string|null, diagnostics: string|null}} */
export function splitLoopReason(state, rawMsg, { turns = null } = {}) {
  const raw = rawMsg == null ? '' : String(rawMsg).trim()
  const n = Number.isFinite(Number(turns)) ? Number(turns) : null
  let clean = null
  if (state === 'halted') {
    const named = NAMED_HALT_RE.exec(raw.replace(/\s+/g, ' '))
    if (named) clean = `Stopped by ${named[1].trim()}${haltSurface(named[2])}${after(n)}`
    else if (/approved halt card/i.test(raw)) clean = `halted by an approved stop request${after(n)}`
    else if (/^Loop stopped by human review/i.test(raw)) clean = `stopped by human review${after(n)}`
    else if (/^Loop halted on demand/i.test(raw)) clean = `halted on demand${after(n)}`
    else if (!raw || NOISE_RE.test(raw)) clean = `halted${after(n)}`
  } else if (raw && NOISE_RE.test(raw)) {
    clean = state === 'completed_with_errors' ? `completed with errors${after(n)}`
      : state === 'failed' ? `failed${after(n)}`
        : state === 'interrupted' ? `interrupted${after(n)}`
          : `ended${after(n)}`
  }
  if (clean == null) return { reason: raw || null, diagnostics: null }
  return { reason: clean, diagnostics: raw || null }
}
