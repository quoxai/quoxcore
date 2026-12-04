// Database initialization and connection management
import Database from 'better-sqlite3'
import { fileURLToPath } from 'url'
import { dirname } from 'path'
import { runMigrations, findMigrationsDir } from './runMigrations.js'
import { backfillOrigins } from './originBackfill.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

let db = null

export function initDatabase(dbPath) {
  if (db) return db

  db = new Database(dbPath, {
    // Enable WAL mode for better concurrent access
    // verbose: process.env.NODE_ENV === 'development' ? console.log : null
  })

  // Enable WAL mode and foreign keys
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')

  // Versioned schema migrations (schema_migrations table, ordered numbered
  // .sql files in migrations/) — mirrors services/memory/lib/db.js.
  // See migrations/000-baseline.sql (current full schema, idempotent).
  runMigrations({ db, migrationsDir: findMigrationsDir(__dirname), log: console.log })

  // ONE-BRAIN A1 (QuoxPlan #493, migrations/009-origin-provenance.sql):
  // idempotent — only touches rows where origin_store IS NULL, so this is
  // cheap and safe to run on every boot (see lib/originBackfill.js).
  backfillOrigins(db)

  console.log('[Brain DB] Initialized:', dbPath)
  return db
}

// Worker-thread attach: open the SAME db file with the same pragmas but skip
// migrations/backfill (the main thread owns schema). Sets the module singleton.
export function attachDatabase(dbPath) {
  if (db) return db
  db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  return db
}

// Read-pool worker attach (QORTEX-VNEXT): a READ-ONLY connection to the same
// WAL file, so a heavy graph/sources read runs off the main event loop and can
// never write. No pragma that changes the file (journal_mode is already WAL).
export function attachReadonlyDatabase(dbPath) {
  if (db) return db
  db = new Database(dbPath, { readonly: true, fileMustExist: true })
  db.pragma('busy_timeout = 5000')
  return db
}

export function getDatabase() {
  if (!db) {
    throw new Error('Database not initialized. Call initDatabase first.')
  }
  return db
}

export function closeDatabase() {
  if (db) {
    db.close()
    db = null
    console.log('[Brain DB] Closed')
  }
}

// Graceful shutdown
process.on('SIGINT', closeDatabase)
process.on('SIGTERM', closeDatabase)
