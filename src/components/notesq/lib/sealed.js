/**
 * ENQRYPT sealed notes (E6). Mirrors the server rule in services/quoxbrain/lib/sealedNote.js (isSealedContent)
 * and services/collector/lib/notesqTools.js (isSealedNote): a note is sealed when its properties (or raw front
 * matter) carry the seal mark, or its body holds a well-formed envelope block. It fails toward protection.
 * The browser never holds a key and never decrypts; a sealed note is shown as sealed and is never written here.
 */
export const SEAL_MARK = 'enqrypt-sealed-note' // must equal SEAL_MARK in services/quoxbrain/lib/sealedNote.js
export const ENVELOPE_FENCE = '```enqrypt-envelope'
const BLOCK_RE = /```enqrypt-envelope[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g
const B64U_RE = /^[A-Za-z0-9_-]+$/
const MIN_ENVELOPE_CHARS = 16
const FRONT_RE = /^---\r?\n([\s\S]*?)\r?\n---/
const MARK_LINE_RE = /^enqrypt:[ \t]*['"]?enqrypt-sealed-note['"]?[ \t]*$/m

const textOf = (note) => {
  const t = note?.markdown ?? note?.body ?? ''
  return typeof t === 'string' ? t : ''
}

const wellFormed = (b64) => b64.length >= MIN_ENVELOPE_CHARS && B64U_RE.test(b64)

export function isSealedNote(note) {
  if (!note || typeof note !== 'object') return false
  if (note.properties?.enqrypt === SEAL_MARK) return true
  const text = textOf(note)
  const front = FRONT_RE.exec(text)
  if (front && MARK_LINE_RE.test(front[1])) return true
  return [...text.matchAll(BLOCK_RE)].some((m) => wellFormed(m[1].replace(/\s+/g, '')))
}

/** The fenced envelope block(s) as stored, for read-only display. Falls back to the whole body. */
export function envelopeText(note) {
  const text = textOf(note)
  const blocks = [...text.matchAll(BLOCK_RE)].map((m) => m[0])
  return blocks.length ? blocks.join('\n\n') : text
}

/** First 16 hex characters of the recipient key fingerprint. */
export function shortFingerprint(fp) {
  return typeof fp === 'string' ? fp.slice(0, 16) : ''
}

/** The first envelope block's bytes (base64url decoded), or null when there is no well-formed block. Never throws. */
export function envelopeBytes(note) {
  const m = [...textOf(note).matchAll(BLOCK_RE)][0]
  if (!m) return null
  const b64 = m[1].replace(/\s+/g, '')
  if (!wellFormed(b64)) return null
  if (b64.length % 4 === 1) return null // no valid base64 has this length
  try {
    const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4))
    return Uint8Array.from(bin, (c) => c.charCodeAt(0))
  } catch {
    return null // display only: a damaged envelope still shows as sealed, never crashes the panel
  }
}
