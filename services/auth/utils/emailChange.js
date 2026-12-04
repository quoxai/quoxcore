/**
 * AQ-1C VULCAN 1c re-review: record a primary_email change. A changed address is stamped on
 * users.email_changed_at (ISO, UTC) and is NOT verified: any user_emails row for the new address
 * loses its verified_at, so proving it needs a fresh verification. An unchanged address (case and
 * spaces ignored) records nothing. The collector reads both through the internal user-audit row
 * before it lets anyone claim a mailbox or calendar by email identity.
 *
 * The column is ensured here too (idempotent), so a database that predates migration 136, or a
 * hand-built test schema, still records the change rather than failing the SCIM write.
 */
const norm = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}
function hasTable(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

export function ensureEmailChangedAtColumn(db) {
  if (!hasColumn(db, 'users', 'email_changed_at')) db.exec('ALTER TABLE users ADD COLUMN email_changed_at TEXT');
}

/** Returns true when a change was recorded. */
export function recordPrimaryEmailChange(db, userId, oldEmail, newEmail) {
  if (!userId || norm(oldEmail) === norm(newEmail)) return false;
  ensureEmailChangedAtColumn(db);
  db.prepare("UPDATE users SET email_changed_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?").run(userId);
  if (hasTable(db, 'user_emails')) {
    db.prepare('UPDATE user_emails SET verified_at = NULL WHERE user_id = ? AND lower(trim(email)) = ?').run(userId, norm(newEmail));
  }
  return true;
}
