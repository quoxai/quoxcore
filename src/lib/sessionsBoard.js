/**
 * QUOXIDENTITY AS-7: the sessions board model. A faithful, browser-safe port of
 * the pure parts of cli/lib/core/sessionsOverview.js (the CLI module imports
 * node:os, node:fs and child_process, so the browser cannot import it). The
 * words, glyphs, counts line, conversation trimming and sections are the CLI's,
 * and src/test/sessionsBoardParity.test.js runs the CLI module and this port on
 * the same index so the board and `quox sessions` never disagree.
 *
 * Input is the org index from GET /api/v1/sessions (the same one `quox sessions`
 * reads): { counts, groups:[{ agent, rows }], sources }.
 */

export const GLYPH = { working: '◐', waiting: '⏸', resting: '○', failing: '✖' }
/** "off" means not running, so a running but quiet row says idle (AS-5). */
export const STATE_WORD = { working: 'working', waiting: 'waiting', resting: 'idle', failing: 'failing' }
export const stateWord = (r) => (r && r.native) || STATE_WORD[r && r.state] || (r && r.state) || '?'
export const countsText = (c = {}) => `${c.working || 0} working · ${c.waiting || 0} waiting · ${c.resting || 0} idle · ${c.failing || 0} failing`
/** The CLI header line: `N live · W working · X waiting · Y idle · Z failing`. */
export const headerText = (c = {}) => `${c.total || 0} live · ${countsText(c)}`

export function formatAge(sec) {
  const s = Math.max(0, Math.floor(sec))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

export const RECENT_CONVERSATIONS = 5
const KEEP_KINDS = new Set(['tmux', 'slot', 'resident', 'objective', 'loop', 'workflow'])

export function clipTitle(raw, max = 34) {
  // eslint-disable-next-line no-control-regex
  const s = String(raw ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
  const a = [...s]
  if (a.length <= max) return s
  const cut = a.slice(0, max - 1).join('')
  const sp = cut.lastIndexOf(' ')
  return (sp >= Math.floor(max / 2) ? cut.slice(0, sp) : cut).replace(/[\s,.;:-]+$/, '') + '…'
}

const timeOf = (r) => { const t = Date.parse(r.last_active); return Number.isFinite(t) ? t : -Infinity }

/** Same as the CLI's prepareIndex: every non-chat row, busy chats, and the `keep` most recent quiet chats. */
export function prepareIndex(index, { all = false, names = {}, keep = RECENT_CONVERSATIONS } = {}) {
  const rows = ((index && index.groups) || []).flatMap((g) => g.rows || []).map((r) => (r.kind === 'conversation'
    ? { ...r, name: clipTitle((names && names[r.id] && names[r.id].name) || r.name || '(untitled)'), attach_hint: isPasteSafeName(r.id) ? `quox --conversation ${r.id}` : null }
    : r))
  let hidden = 0
  let kept = rows
  if (!all) {
    const quiet = rows.filter((r) => r.kind === 'conversation' && r.state !== 'working' && r.state !== 'waiting').sort((a, b) => timeOf(b) - timeOf(a))
    const keepIds = new Set(quiet.slice(0, keep))
    hidden = quiet.length - keepIds.size
    kept = rows.filter((r) => KEEP_KINDS.has(r.kind) || r.kind !== 'conversation' || r.state === 'working' || r.state === 'waiting' || keepIds.has(r))
  }
  const by = new Map()
  for (const r of [...kept].sort((a, b) => timeOf(b) - timeOf(a))) {
    const k = r.agent || null
    if (!by.has(k)) by.set(k, [])
    by.get(k).push(r)
  }
  const groups = [...by.entries()].map(([agent, rs]) => ({ agent, rows: rs }))
    .sort((a, b) => (a.agent === null) - (b.agent === null) || timeOf(b.rows[0]) - timeOf(a.rows[0]))
  return { groups, hiddenConversations: hidden, shown: kept.length }
}

/** The CLI's sections, in the CLI's order. */
export const SECTIONS = [
  { title: 'Terminal sessions', test: (r) => r.kind === 'tmux' },
  { title: 'Slots', test: (r) => r.kind === 'slot' },
  { title: 'Work', test: (r) => r.kind !== 'tmux' && r.kind !== 'slot' && r.kind !== 'conversation' },
  { title: 'Chats', test: (r) => r.kind === 'conversation' },
]

export function sessionName(r) {
  if (r.kind === 'slot') return r.holder_session || r.name || '(unnamed slot)'
  return r.name || '(unnamed)'
}

/** Where a row runs. The browser is not a machine, so every host is named; nothing is guessed. */
export function whereLabel(r) {
  if (r.kind === 'conversation') return 'Quox server'
  if (!r.host) return 'host unknown'
  return r.host
}

const isPlaceholder = (src) => /^placeholder\b/i.test(String((src && src.note) || ''))

/**
 * VULCAN HOLD (AS-7 paste injection): a value the board will put in a command the
 * owner pastes into a shell. Same rule as the CLI's session-name check
 * (cli/lib/core/sessionWitness.js NAME) and the collector's
 * services/collector/lib/sessionsIndex.js SAFE_SESSION_NAME_RE.
 */
export const PASTE_SAFE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/
// A leading '-' is unsafe too: as a command argument it reads as an option (`--help`, `-t=evil`).
export const isPasteSafeName = (v) => typeof v === 'string' && PASTE_SAFE_NAME_RE.test(v) && !v.startsWith('-')
export const UNSAFE_NOTE = 'name has characters that are unsafe to paste'

const PEEK_ATTACH = (n) => [
  { kind: 'peek', label: 'Copy peek', command: `quox sessions peek ${n}` },
  { kind: 'attach', label: 'Copy attach', command: `quox sessions attach ${n}` },
]
const hint = (command) => [{ kind: 'hint', label: 'Copy command', command }]

/**
 * The value a row's command is built around and the commands it makes, from
 * structured fields only (never the index's attach_hint, which is text the board
 * would paste unseen). A quox tmux session (row id `<host>/quox-<name>`) or the
 * session holding a slot gets peek and attach; a raw tmux session, a free slot, a
 * chat or a piece of work gets its one command. Never an action.
 */
function commandSource(r) {
  if (r.kind === 'tmux') {
    const quoxSession = r.host != null && r.id === `${r.host}/quox-${r.name}`
    return { value: r.name, make: quoxSession ? PEEK_ATTACH : (n) => hint(`tmux attach -t ${n}`) }
  }
  if (r.kind === 'slot') {
    return r.holder_session ? { value: r.holder_session, make: PEEK_ATTACH } : { value: r.name, make: (n) => hint(`quox slot read ${n}`) }
  }
  if (r.kind === 'conversation') return { value: r.id, make: (id) => hint(`quox --conversation ${id}`) }
  if (r.kind === 'objective' || r.kind === 'loop') return { value: r.id, make: (id) => hint(`quox objective get ${id}`) }
  if (r.kind === 'workflow') return { value: r.id, make: (id) => hint(`quox run get ${id}`) }
  return null
}

/** The copy commands for a row; none when the value is not shell-safe. */
export function rowCommands(r) {
  const src = commandSource(r)
  if (!src || src.value == null || src.value === '') return []
  return isPasteSafeName(src.value) ? src.make(src.value) : []
}

/** The plain note for a row whose command would carry an unsafe value, else null. */
export function unsafeNote(r) {
  const src = commandSource(r)
  return src && src.value != null && src.value !== '' && !isPasteSafeName(src.value) ? UNSAFE_NOTE : null
}

/**
 * -> { header, counts, total, sections:[{ title, rows:[...] }], hiddenConversations, badSources }
 * Each row: { key, state, glyph, word, name, agent, slot, host, lastActive, unread, reason, commands, unsafeNote }.
 */
export function boardModel(index, { now = Date.now(), all = false } = {}) {
  const counts = (index && index.counts) || {}
  const prepared = prepareIndex(index, { all })
  const rows = prepared.groups.flatMap((g) => g.rows).sort((a, b) => timeOf(b) - timeOf(a))
  const ago = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? `${formatAge((now - t) / 1000)} ago` : null }
  const sections = []
  for (const sec of SECTIONS) {
    const rs = rows.filter(sec.test)
    if (!rs.length) continue
    sections.push({
      title: sec.title,
      rows: rs.map((r) => ({
        key: `${r.kind}:${r.id || `${r.host || ''}/${r.name || ''}`}`,
        kind: r.kind,
        state: r.state,
        glyph: GLYPH[r.state] || '?',
        word: stateWord(r),
        name: sessionName(r),
        agent: r.agent || null,
        slot: r.kind === 'slot' ? (r.name || null) : (r.slot || null),
        host: whereLabel(r),
        lastActive: ago(r.last_active) || 'no activity recorded',
        unread: Number(r.unread) || 0,
        reason: r.state === 'failing' ? (r.state_reason || null) : null,
        commands: rowCommands(r),
        unsafeNote: unsafeNote(r),
      })),
    })
  }
  const badSources = ((index && index.sources) || []).filter((s) => s.state !== 'connected' && !isPlaceholder(s))
  return { header: headerText(counts), counts, total: counts.total || 0, sections, hiddenConversations: prepared.hiddenConversations, badSources }
}
