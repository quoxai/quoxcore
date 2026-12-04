// quox#1984: text filter for the Matrix comms room list. Pure so it is unit
// tested apart from MatrixCommsView.jsx; the view runs every tab's list
// (rooms, and the entity roster tabs) through it.

function normalizeQuery(query) {
  return typeof query === 'string' ? query.trim().toLowerCase() : ''
}

export function isRoomFilterActive(query) {
  return normalizeQuery(query) !== ''
}

// Case-insensitive substring match on getTitle(item). A blank query returns
// the input list unchanged (same reference), so memoised consumers do not
// re-render. Order is preserved.
export function filterByTitle(items, query, getTitle) {
  if (!Array.isArray(items)) return []
  const q = normalizeQuery(query)
  if (!q) return items
  return items.filter((item) => {
    let t
    try { t = getTitle(item) } catch { return false }
    return typeof t === 'string' && t.toLowerCase().includes(q)
  })
}
