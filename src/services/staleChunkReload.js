// Stale lazy-chunk recovery.
//
// After a redeploy the index.html a tab loaded still names the OLD chunk
// hashes (e.g. quoxbrainDeepLink-<oldhash>.js). Those files are gone, so the
// dynamic import 404s. The fix is one reload to pull the fresh index.html.
//
// The guard is keyed by the failing chunk and lives in sessionStorage, so a
// given chunk can trigger at most ONE reload per tab session. If the same
// chunk fails again after that reload, the deploy is genuinely broken (or a
// cache is serving stale HTML) and we must NOT reload again: the error is left
// to propagate so the ErrorBoundary shows it with a Reload button, instead of
// being swallowed. A second, time-based guard stops a burst of different
// chunks from chaining reloads back to back.

export const CHUNK_RELOAD_PREFIX = 'quox-chunk-reload:'
export const CHUNK_RELOAD_AT_KEY = 'quox-chunk-reload-at'
const BURST_WINDOW_MS = 10000

export function isDynamicImportError(msg) {
  if (!msg) return false
  const m = String(msg)
  return m.includes('Failed to fetch dynamically imported module')
    || m.includes('error loading dynamically imported module')
    || m.includes('Importing a module script failed')
    || m.includes('dynamically imported module')
    || m.includes('Unable to preload CSS')
}

// The chunk file name is the stable key. Strip the content hash so the key
// survives a cache-busting query string but still differs per chunk.
export function chunkKeyFrom(errOrMsg) {
  const msg = typeof errOrMsg === 'string' ? errOrMsg : (errOrMsg?.message || String(errOrMsg || ''))
  const url = msg.match(/[\w./:-]*\/assets\/[\w.-]+\.(?:js|mjs|css)/)
  if (url) return url[0].split('/').pop()
  const file = msg.match(/[\w-]+-[\w-]{6,}\.(?:js|mjs|css)/)
  if (file) return file[0]
  return 'unknown-chunk'
}

/**
 * Reload once for a stale chunk. Returns true if a reload was triggered,
 * false if the guard refused (already reloaded for this chunk, a reload just
 * happened, or storage is unavailable). Never throws.
 */
export function reloadOnceForStaleChunk(errOrMsg, {
  storage = typeof window !== 'undefined' ? window.sessionStorage : undefined,
  reload = () => window.location.reload(),
  now = () => Date.now(),
} = {}) {
  try {
    if (!storage) return false
    const key = CHUNK_RELOAD_PREFIX + chunkKeyFrom(errOrMsg)
    if (storage.getItem(key)) return false
    const last = Number(storage.getItem(CHUNK_RELOAD_AT_KEY) || 0)
    if (now() - last < BURST_WINDOW_MS) return false
    storage.setItem(key, String(now()))
    storage.setItem(CHUNK_RELOAD_AT_KEY, String(now()))
    reload()
    return true
  } catch {
    return false
  }
}

/**
 * Handler for Vite's `vite:preloadError` event. Only preventDefault() when we
 * actually reload: preventing it otherwise makes Vite resolve the import to
 * `undefined`, which surfaces as an unrelated React lazy() crash.
 */
export function handleVitePreloadError(event, opts) {
  const reloaded = reloadOnceForStaleChunk(event?.payload, opts)
  if (reloaded) event.preventDefault()
  return reloaded
}
