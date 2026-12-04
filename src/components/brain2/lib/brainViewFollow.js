// QORTEX-VNEXT P5: the dashboard follows the server-side brain view state
// (quoxbrain GET /brain/view, the same row `quox brain view ...` and the Cortex
// brain_view tool write). The server is the source of truth; nothing here is
// cached in the browser.
//
// Two pure halves plus a poll loop:
//   changedFields(prev, next)        which view fields moved between two states
//   mapViewToPage(state, fields, ctx) what the /brain2 page should set for them
//   startViewFollow(opts)            poll while visible, report new versions only
//
// Only fields that CHANGED are applied, and only when the server version moves,
// so a person's own clicks in the page are never overwritten by a poll that
// carries nothing new (no mid-gesture clobbering).

export const DEFAULT_VIEW_STATE = Object.freeze({
  mode: 'brain', layout: 'anatomy', lens: 'all',
  filters: Object.freeze({ layers: ['knowledge'], sources: [], kinds: [], tags: [] }),
  query: '', highlight: [], selection: null, timeRange: null, cameraPreset: null
})

const FIELDS = ['mode', 'layout', 'lens', 'filters', 'query', 'highlight', 'selection', 'timeRange', 'cameraPreset']
const FILTER_FIELDS = ['layers', 'sources', 'kinds', 'tags']

// Server mode -> page viewMode. list and timeline have no classic-view surface.
const MODE_MAP = { brain: 'brain', graph: '2d' }
// Server lens -> page colorBy. 'all' means "no lens" and leaves the colour mode alone.
const LENS_MAP = { recent: 'recency', cited: 'citations' }

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** Field names (filters expanded as filters.<name>) that differ between prev and next. */
export function changedFields(prev, next) {
  const p = prev || DEFAULT_VIEW_STATE
  const n = next || DEFAULT_VIEW_STATE
  const out = []
  for (const f of FIELDS) {
    if (f === 'filters') {
      for (const ff of FILTER_FIELDS) {
        if (!same(p.filters?.[ff] ?? [], n.filters?.[ff] ?? [])) out.push(`filters.${ff}`)
      }
    } else if (!same(p[f], n[f])) out.push(f)
  }
  return out
}

/**
 * Map the changed fields of a server view state onto /brain2 page state.
 * ctx.sources is the page's source list [{vaultId, name}], used to resolve the
 * server's free-text source terms (a vault id or a source name).
 * Returns { patch, unmapped }: patch holds only keys the page should set;
 * unmapped names the changed fields this view cannot show (honest, not hidden).
 */
export function mapViewToPage(state, fields, ctx = {}) {
  const s = state || DEFAULT_VIEW_STATE
  const patch = {}
  const unmapped = []
  for (const f of fields) {
    if (f === 'mode') {
      if (MODE_MAP[s.mode]) patch.viewMode = MODE_MAP[s.mode]
      else unmapped.push(`mode ${s.mode}`)
    } else if (f === 'lens') {
      if (s.lens === 'all') continue
      if (LENS_MAP[s.lens]) patch.colorBy = LENS_MAP[s.lens]
      else unmapped.push(`lens ${s.lens}`)
    } else if (f === 'query') {
      patch.searchQuery = typeof s.query === 'string' ? s.query : ''
    } else if (f === 'highlight') {
      const ids = Array.isArray(s.highlight) ? s.highlight.map(String) : []
      patch.highlightIds = ids.length ? ids : null
    } else if (f === 'selection') {
      if (s.selection) patch.selectedNoteId = String(s.selection)
    } else if (f === 'filters.sources') {
      const terms = Array.isArray(s.filters?.sources) ? s.filters.sources : []
      const list = Array.isArray(ctx.sources) ? ctx.sources : []
      const ids = []
      const missed = []
      for (const t of terms) {
        const low = String(t).toLowerCase()
        const hit = list.find((x) => String(x.vaultId) === String(t) || String(x.name || '').toLowerCase() === low)
        if (hit) { if (!ids.includes(hit.vaultId)) ids.push(hit.vaultId) } else missed.push(t)
      }
      patch.selectedSources = ids
      if (missed.length) unmapped.push(`sources ${missed.join(', ')}`)
    } else if (f === 'layout') {
      if (s.layout !== DEFAULT_VIEW_STATE.layout) unmapped.push(`layout ${s.layout}`)
    } else if (f.startsWith('filters.')) {
      const name = f.slice('filters.'.length)
      const v = s.filters?.[name] ?? []
      if (!same(v, DEFAULT_VIEW_STATE.filters[name])) unmapped.push(`${name} ${v.join(', ')}`)
    } else if (f === 'timeRange') {
      if (s.timeRange) unmapped.push('time range')
    } else if (f === 'cameraPreset') {
      if (s.cameraPreset) unmapped.push(`camera ${s.cameraPreset}`)
    }
  }
  return { patch, unmapped }
}

/**
 * Poll the view while the document is visible. onView(view) fires only when
 * the server version differs from the last one seen (the first successful read
 * always fires). Hidden tab: no requests; becoming visible reads at once.
 * Returns stop(). A failed read is reported via onError and retried next tick.
 */
export function startViewFollow({
  fetchView, onView, onError = () => {}, intervalMs = 5000,
  doc = globalThis.document, setIntervalFn = globalThis.setInterval, clearIntervalFn = globalThis.clearInterval
}) {
  let stopped = false
  let timer = null
  let inFlight = false
  let lastVersion
  const visible = () => !doc || doc.visibilityState !== 'hidden'

  const tick = async () => {
    if (stopped || inFlight || !visible()) return
    inFlight = true
    try {
      const view = await fetchView()
      if (stopped || !view || typeof view !== 'object') return
      if (view.version !== lastVersion) {
        lastVersion = view.version
        onView(view)
      }
    } catch (err) {
      if (!stopped) onError(err)
    } finally {
      inFlight = false
    }
  }
  const arm = () => { if (timer === null) timer = setIntervalFn(tick, intervalMs) }
  const disarm = () => { if (timer !== null) { clearIntervalFn(timer); timer = null } }
  const onVisibility = () => {
    if (stopped) return
    if (visible()) { tick(); arm() } else disarm()
  }

  if (doc?.addEventListener) doc.addEventListener('visibilitychange', onVisibility)
  if (visible()) { tick(); arm() }

  return function stop() {
    stopped = true
    disarm()
    if (doc?.removeEventListener) doc.removeEventListener('visibilitychange', onVisibility)
  }
}
