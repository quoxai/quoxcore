// sealedNote.js: how quoxbrain recognises an ENQRYPT sealed note (ENQRYPT-NOTES). Pure, no I/O, so notesq.js (the
// write guard, the seal purge) and quoxDream.js (no beliefs from sealed notes) share one answer without an import
// cycle. RT-05 (red team 2026-11-09): a note is sealed when its front matter carries the seal mark, or its text holds
// a well-formed envelope block (fails toward protection for a sealed body written without its properties). A note
// that merely mentions the fence, or has some other `enqrypt_*` property, is not sealed.
import matter from './safeMatter.js'

export const SEAL_MARK = 'enqrypt-sealed-note' // must equal SEAL_MARK in cli/lib/commands/notesSeal.js
export const ENVELOPE_FENCE = '```enqrypt-envelope'
const BLOCK_RE = /```enqrypt-envelope[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g
const B64U_RE = /^[A-Za-z0-9_-]+$/
const MIN_ENVELOPE_CHARS = 16

export function splitContent(raw) {
  try { const m = matter(raw || ''); return { body: m.content, props: m.data || {} } } catch { return { body: raw || '', props: {} } }
}

/** The text of every fenced envelope block, whitespace removed (empty when there is none). */
export function envelopeBlocks(raw) {
  return [...String(raw || '').matchAll(BLOCK_RE)].map((m) => m[1].replace(/\s+/g, ''))
}

const wellFormed = (b64) => b64.length >= MIN_ENVELOPE_CHARS && B64U_RE.test(b64)

export function isSealedContent(raw) {
  const text = String(raw || '')
  if (splitContent(text).props.enqrypt === SEAL_MARK) return true
  return envelopeBlocks(text).some(wellFormed)
}

/** The full shape the seal verbs write: the seal mark AND exactly one well-formed envelope block (RT-04 purge). */
export function hasSealedEnvelopeShape(raw) {
  const text = String(raw || '')
  if (splitContent(text).props.enqrypt !== SEAL_MARK) return false
  const blocks = envelopeBlocks(text)
  return blocks.length === 1 && wellFormed(blocks[0])
}
