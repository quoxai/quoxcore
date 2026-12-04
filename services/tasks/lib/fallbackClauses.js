/**
 * Fallback clauses (owner, 2026-10-26 03:42): "if something goes wrong, save the draft".
 *
 * An ask can say what to do when the work does not go to plan. This module turns those clauses into a small structured
 * on_failure that the objective stores at creation and the engine honours at the end of the run (objectiveFallback.js).
 * It is wording-driven and domain-agnostic: it never looks at WHAT the objective does, only at the fallback sentence.
 *
 *   parseFallbackClauses(text) -> null | { clauses: [string], actions: [{ kind, text, required_tools, tag? }] }
 *
 * kinds: save_draft (keep what was produced, in NotesQ), notify (tell the human), custom (do exactly what the clause says).
 */

// Each pattern consumes the trigger and any joining punctuation; the rest of the sentence is the clause.
const SEP = String.raw`\s*[,:;\-–]?\s*`
const FAILS = String.raw`(?:goes?\s+(?:wrong|south|badly)|fail(?:s|ed)?|breaks?|errors?(?:\s+out)?|doesn'?t\s+work|didn'?t\s+work|can'?t\s+(?:be\s+done|complete)|is\s+(?:blocked|refused|rejected)|isn'?t\s+possible)`
const TRIGGERS = [
  new RegExp(String.raw`\b(?:if|when|whenever)\s+(?:something|anything|everything|any\s+\w+|a\s+step|one\s+of\s+\w+|it|that|this|they)\s+(?:(?:else|also)\s+)?${FAILS}(?:\s+(?:too|either|again))?${SEP}`, 'i'),
  new RegExp(String.raw`\b(?:if|when)\s+there'?s?\s+(?:a|an|any)\s+(?:problem|error|issue|failure)s?${SEP}`, 'i'),
  new RegExp(String.raw`\bshould\s+(?:it|that|this|something|anything)\s+(?:fail|go\s+wrong|break)${SEP}`, 'i'),
  new RegExp(String.raw`\bon\s+(?:any\s+)?(?:failure|error)s?${SEP}`, 'i'),
  new RegExp(String.raw`\bin\s+case\s+(?:of\s+(?:failure|error|problems?)|(?:it|something|anything)\s+(?:fails|goes\s+wrong|breaks))${SEP}`, 'i'),
  new RegExp(String.raw`\botherwise${SEP}`, 'i'),
  new RegExp(String.raw`\bfailing\s+that${SEP}`, 'i'),
  new RegExp(String.raw`\bif\s+(?:you\s+)?(?:can'?t|cannot|are\s+unable\s+to|aren'?t\s+able\s+to)\s+[^,;.]+,\s*`, 'i'),
]

const SAVE = /\b(?:save|keep|store|stash|preserve|retain)\b[^.;]*\b(?:draft|drafts|it|work|progress|copy|what\s+you(?:'ve|\s+have)(?:\s+got)?)\b/i
const NOTIFY = /\b(?:notify|alert|ping)\b|\b(?:tell|message|email|text|let)\b[^.;]*\b(?:me|us|know)\b/i

function actionsFor(clause, context) {
  const out = []
  if (SAVE.test(clause)) {
    const blog = /\b(?:blog|article|post)\b/i.test(context)
    out.push({ kind: 'save_draft', text: clause, required_tools: ['notesq_create'], tag: blog ? 'blog-drafts' : 'drafts' })
  }
  if (NOTIFY.test(clause)) out.push({ kind: 'notify', text: clause, required_tools: ['send_notification'] })
  if (!out.length) out.push({ kind: 'custom', text: clause, required_tools: [] })
  return out
}

export function parseFallbackClauses(text) {
  const src = String(text ?? '')
  if (!src.trim()) return null
  const sentences = src.split(/(?<=[.!?;])\s+|\n+/).map(s => s.trim()).filter(Boolean)
  const clauses = []
  const actions = []
  for (const s of sentences) {
    if (/\?\s*$/.test(s)) continue // a question about failure is not an instruction
    for (const re of TRIGGERS) {
      const m = re.exec(s)
      if (!m) continue
      const clause = s.slice(m.index + m[0].length).replace(/^(?:then|please|just)\s+/i, '').replace(/[\s.!;,]+$/, '').trim()
      if (clause.length < 3) break
      clauses.push(clause)
      actions.push(...actionsFor(clause, src))
      break
    }
  }
  return clauses.length ? { clauses, actions } : null
}
