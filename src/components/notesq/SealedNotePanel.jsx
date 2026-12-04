/**
 * ENQRYPT E6: the sealed panel. Shown INSTEAD of the editor for a sealed note (owner decision 2026-11-11):
 * the browser never holds a key and never decrypts, so it shows the note as sealed and says how to open it
 * on your own device. Read-only by construction: nothing here calls a write route.
 */
import { useEffect, useState } from 'react'
import { api } from './lib/api'
import { fetchNote } from './lib/noteCache'
import { envelopeText, envelopeBytes, shortFingerprint } from './lib/sealed'
import { toScript256u } from './lib/script256u'
import { relativeTime } from './lib/listQuery'
import { LockIcon, CopyIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon, LinkIcon, RefreshIcon } from './icons'

const GUIDE_URL = 'https://quox.ai/cli/guides/notes/seal-a-private-note/'

function CopyCommand({ command, label }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return undefined
    const t = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(t)
  }, [copied])
  const copy = async () => {
    try { await navigator.clipboard.writeText(command); setCopied(true) } catch { /* clipboard refused: the text stays selectable */ }
  }
  return (
    <div className="qx-stack qx-stack--tight">
      <span>{label}</span>
      <div className="qx-prompt qx-prompt--wrap">
        <code>{command}</code>
        <div className="qx-prompt__toolbar">
          <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" onClick={copy} aria-label={`Copy ${command}`} title="Copy">
            {copied ? <CheckIcon /> : <CopyIcon />} <span className="nq-btn-label">{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      </div>
    </div>
  )
}

export default function SealedNotePanel({ note: given, noteId, onBack }) {
  const [loaded, setLoaded] = useState(null)
  const [err, setErr] = useState('')
  const id = given?.id || noteId
  const load = () => {
    setErr('')
    fetchNote(id, api.getNote).then(setLoaded).catch((e) => setErr(e.message))
  }
  useEffect(() => { if (!given && id) load() }, [given, id]) // eslint-disable-line react-hooks/exhaustive-deps
  const note = given || loaded

  if (err) {
    return (
      <section className="nq-pane nq-pane--doc qx-card">
        <div className="qx-banner qx-banner--error" role="alert">
          <span>Could not load this note. {err}</span>
          <button type="button" className="qx-btn qx-btn--sm qx-btn--ghost" onClick={load}><RefreshIcon /> Retry</button>
        </div>
      </section>
    )
  }
  if (!note) {
    return (
      <section className="nq-pane nq-pane--doc qx-card" aria-busy="true" data-nq-wait="note">
        <div className="qx-skeleton qx-skeleton--line-lg" /><div className="qx-skeleton qx-skeleton--block" />
      </section>
    )
  }

  const props = note.properties || {}
  const fp = typeof props.enqrypt_fp === 'string' ? props.enqrypt_fp : ''
  const title = note.title || 'Sealed note'
  const updated = note.updated_at ? relativeTime(note.updated_at) : ''
  const bytes = envelopeBytes(note)
  const glyphs = bytes ? toScript256u(bytes) : ''
  return (
    <div className="nq-pane nq-pane--doc nq-doc" data-rail="closed" data-sealed="true">
      <div className="nq-doc__main">
        <header className="qx-card qx-card--bar nq-bar">
          <div className="nq-bar__id">
            {onBack ? <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm nq-back" onClick={onBack}><ChevronLeftIcon /> Notes</button> : null}
            <LockIcon size={16} />
            <strong className="nq-bar__title" title={title}>{title}</strong>
            <span className="qx-pill qx-pill--sm qx-pill--purple">Sealed</span>
          </div>
        </header>
        <div className="nq-doc__body qx-slate qx-card qx-card--compact" data-mode="sealed">
          <div className="qx-stack">
            <div className="qx-empty">
              <div className="qx-empty__icon"><LockIcon /></div>
              <div className="qx-empty__title">Sealed on your device</div>
              <div className="qx-empty__body">
                This note was encrypted on your own device. The server and every Quox agent hold only the encrypted envelope and cannot read it.
              </div>
            </div>
            {glyphs ? (
              <figure className="qx-stack" style={{ margin: 0 }}>
                <div className="qx-glyphs" aria-label="Encrypted envelope in Script-256" tabIndex={0}>{glyphs}</div>
                <figcaption className="qx-tip">Your sealed note in ENQRYPT Script-256: one letter per byte of the encrypted envelope. It is a display encoding, not extra encryption.</figcaption>
              </figure>
            ) : null}
            <CopyCommand label="To read it, run this on a device that holds your key:" command={`quox notes seal open ${note.id}`} />
            <CopyCommand label="To change it:" command={`quox notes seal edit ${note.id}`} />
            <div className="qx-kv">
              {fp ? (
                <div className="qx-stat-row"><span>Key fingerprint</span><code className="qx-code" title={fp}>{shortFingerprint(fp)}</code></div>
              ) : null}
              {updated ? (
                <div className="qx-stat-row"><span>Last updated</span><span title={note.updated_at}>{updated}</span></div>
              ) : null}
            </div>
            <a className="qx-btn qx-btn--ghost qx-btn--sm" href={GUIDE_URL} target="_blank" rel="noopener noreferrer"><LinkIcon /> How sealed notes work</a>
            <div className="qx-banner qx-banner--info" role="note">
              <span>ENQRYPT is a prototype without an independent security review. It protects your own notes; it is not end-to-end encrypted messaging.</span>
            </div>
            <details className="qx-disclosure">
              <summary className="qx-disclosure__head">Show as plain text (base64, for copying) <span className="qx-disclosure__chev"><ChevronRightIcon /></span></summary>
              <div className="qx-disclosure__body">
                <pre className="qx-prompt qx-prompt--wrap" aria-label="Encrypted envelope" tabIndex={0}>{envelopeText(note)}</pre>
              </div>
            </details>
          </div>
        </div>
      </div>
    </div>
  )
}
