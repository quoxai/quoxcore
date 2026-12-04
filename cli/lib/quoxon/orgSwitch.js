/** /org helpers (pure). Org list rows, fuzzy match, and the lines the command prints. QUOXON-FW3. */
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export const orgRows = (list) => (Array.isArray(list) ? list : []).map((o) => ({ id: o.id, name: o.name || o.slug || o.id, slug: o.slug || null, role: o.role || null }));

/**
 * Resolve a typed name or id against the user's orgs. Exact id, exact slug/name, then every word of the
 * query found in the name or slug (so "acme widgets" finds "Acme Widgets Ltd"). Never guesses between ties.
 * -> { org } | { ambiguous: [orgs] } | { none: true }
 */
const VERBS = new Set(['switch', 'swith', 'swich', 'sw', 'to', 'go', 'use']);
/** Drop ONE leading verb-ish token ("swith quox dev" -> "quox dev"); a lone verb is kept (it may be the name). */
export function stripOrgVerb(query) {
  const m = /^(\S+)\s+(\S[\s\S]*)$/.exec(String(query ?? '').trim());
  return m && VERBS.has(m[1].toLowerCase()) ? m[2].trim() : String(query ?? '').trim();
}

/** Orgs for a picker when nothing matched uniquely: those hitting the most query words (verb stripped), at least one. */
export function orgCandidates(query, list) {
  const words = norm(stripOrgVerb(query)).split(' ').filter(Boolean);
  const scored = orgRows(list).map((o) => { const hay = `${norm(o.name)} ${norm(o.slug)}`; return { o, n: words.filter((w) => hay.includes(w)).length }; });
  const best = Math.max(0, ...scored.map((x) => x.n));
  return best ? scored.filter((x) => x.n === best).map((x) => x.o) : [];
}

export function matchOrg(query, list) {
  const first = matchOrgExact(query, list);
  if (!first.none) return first;
  const stripped = stripOrgVerb(query);
  return stripped !== String(query ?? '').trim() ? matchOrgExact(stripped, list) : first;
}

function matchOrgExact(query, list) {
  const rows = orgRows(list);
  const q = norm(query);
  if (!q) return { none: true };
  // An exact slug wins outright, so a slug never ties with another org's look-alike name (#1141).
  const bySlug = rows.filter((o) => o.slug && o.slug === String(query).trim());
  if (bySlug.length === 1) return { org: bySlug[0] };
  const exact = rows.filter((o) => String(o.id).toLowerCase() === String(query).trim().toLowerCase() || norm(o.slug) === q || norm(o.name) === q);
  if (exact.length === 1) return { org: exact[0] };
  if (exact.length > 1) return { ambiguous: exact };
  const words = q.split(' ');
  const fuzzy = rows.filter((o) => { const hay = `${norm(o.name)} ${norm(o.slug)}`; return words.every((w) => hay.includes(w)); });
  if (fuzzy.length === 1) return { org: fuzzy[0] };
  if (fuzzy.length > 1) return { ambiguous: fuzzy };
  return { none: true };
}

/** One line per org; the current one is marked. */
export function orgLines(list, currentId) {
  const rows = orgRows(list);
  const w = Math.min(36, Math.max(4, ...rows.map((o) => [...o.name].length)));
  return rows.map((o) => `${o.id === currentId ? '* ' : '  '}${o.name.padEnd(w)}  ${o.slug || o.id}${o.role ? `  (${o.role})` : ''}`);
}

/** `quox org switch` with no argument: the same list, numbered from 1, current org marked. */
export function numberedOrgLines(list, currentId) {
  const rows = orgRows(list);
  const w = Math.min(36, Math.max(4, ...rows.map((o) => [...o.name].length)));
  return rows.map((o, i) => `${o.id === currentId ? '*' : ' '} ${String(i + 1).padStart(String(rows.length).length)}) ${o.name.padEnd(w)}  ${o.slug || o.id}${o.role ? `  (${o.role})` : ''}`);
}

/** A typed answer to the numbered list: an exact slug/name/id first (so a numeric slug is never shadowed), then a 1-based number. */
export function pickOrgByInput(input, list) {
  const rows = orgRows(list);
  const t = String(input ?? '').trim();
  if (!t) return { none: true };
  const m = matchOrg(t, rows);
  const exactly = m.org && (m.org.slug === t || String(m.org.id).toLowerCase() === t.toLowerCase() || norm(m.org.name) === norm(t));
  if (exactly) return m;
  if (/^\d+$/.test(t)) { const n = Number(t); return n >= 1 && n <= rows.length ? { org: rows[n - 1] } : { none: true }; }
  return m;
}

/** After a profile-wide `quox org switch`: how the other windows on that profile pick the change up. */
export function sharedSwitchHint({ name, pids }) {
  const n = pids.length;
  return `${n} other quox session${n === 1 ? '' : 's'} ${n === 1 ? 'uses' : 'use'} profile "${name}" (pid ${pids.join(', ')}). `
    + 'They pick this org up on their next token refresh; run /restart in a window to pick it up now. /org <name> moves one window only.';
}
