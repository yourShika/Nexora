// Datenbank: nummerierte Migrationen (PRAGMA user_version), Einstellungen und Protokoll
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Nie ändern, nur anhängen. Nummer 1 ist der Stand von 0.18.0 (dort noch ohne user_version)
const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS users (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT, groups TEXT NOT NULL DEFAULT '[]',
     first_seen TEXT NOT NULL, last_seen TEXT NOT NULL)`,
  // Wer schon bekannt ist, bleibt aktiv
  `ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member'));
   ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked', 'pending'));
   CREATE TABLE invitations (
     id TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
     status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'accepted', 'revoked')),
     token_hash TEXT NOT NULL UNIQUE, invited_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
     accepted_by TEXT, sent_at TEXT, send_error TEXT);
   CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE audit (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor_id TEXT, actor TEXT NOT NULL,
     action TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '');
   CREATE INDEX audit_action ON audit(action, id)`,
]

// Ortszeit für Dateinamen: JJJJMMTT-HHMMSS
export const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

// Alles oder nichts; die Aufrufe darin sind alle synchron
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

export function openDb(dir) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'nexora-server.db')
  const existed = existsSync(file)
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000')
  const from = db.prepare('PRAGMA user_version').get().user_version
  if (from > MIGRATIONS.length) {
    db.close()
    throw new Error('Die Datenbank stammt von einer neueren Nexora-Version. Bitte das neuere Image verwenden.')
  }
  if (from < MIGRATIONS.length) {
    if (existed) {
      mkdirSync(join(dir, 'backups'), { recursive: true })
      db.prepare('VACUUM INTO ?').run(join(dir, 'backups', `vor-migration-${from}-${stamp()}-${Date.now() % 1000}.db`))
    }
    tx(db, () => {
      for (const sql of MIGRATIONS.slice(from)) db.exec(sql)
      db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`)
    })
  }
  return db
}

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return row ? JSON.parse(row.value) : fallback
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
}

// actor: { id, name } oder null für den Server selbst. Nie Geheimnisse in detail schreiben
export function audit(db, actor, action, target = '', detail = '') {
  db.prepare('INSERT INTO audit (at, actor_id, actor, action, target, detail) VALUES (?, ?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), actor?.id ?? null, actor?.name ?? 'Nexora-Server', action, target, detail)
}
