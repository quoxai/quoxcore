/** The org as the status line shows it: its name, or a short "org …H398" until the name arrives. Never a raw ULID. */
// Accepts ids the auth ulid() minted before 2026-11-23, whose time part could carry I/L/O/U (base32hex); new ids are
// strict Crockford. Never reject a real stored id (VULCAN on sdk-ulid).
const ULID = /^[0-7][0-9A-Z]{25}$/i;
export const isOrgId = (s) => ULID.test(String(s || '').trim());
export function orgLabel(name, id = null) {
  const n = name == null ? '' : String(name).trim();
  if (n && !isOrgId(n)) return n;
  const raw = isOrgId(n) ? n : (id ? String(id).trim() : '');
  if (!raw) return null;
  return isOrgId(raw) ? `org …${raw.slice(-4)}` : raw; // only a real ULID is masked
}
