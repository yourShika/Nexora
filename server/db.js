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
  // Team-Notizbücher. Jede Änderung an Einträgen, Verlauf oder Dateien bekommt die nächste Nummer (rev) des Notizbuchs;
  // das Zeichen (token) je Nummer verrät, wenn der Server auf einen älteren Stand zurückgesetzt wurde.
  // Entfernte Einträge bleiben mit Inhalt als gone = 1 stehen, damit lange abwesende PCs davon erfahren
  `CREATE TABLE notebooks (
     id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', owner_id TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL, ended_at TEXT);
   CREATE TABLE revisions (notebook_id TEXT NOT NULL, rev INTEGER NOT NULL, token TEXT NOT NULL, PRIMARY KEY (notebook_id, rev)) WITHOUT ROWID;
   CREATE TABLE shares (
     notebook_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('user', 'group')), subject TEXT NOT NULL,
     level TEXT NOT NULL CHECK (level IN ('read', 'edit', 'manage')), PRIMARY KEY (notebook_id, kind, subject)) WITHOUT ROWID;
   CREATE TABLE nodes (
     notebook_id TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, gone INTEGER NOT NULL DEFAULT 0,
     kind TEXT NOT NULL CHECK (kind IN ('notebook', 'section', 'page', 'database', 'row')), parent_id TEXT,
     title TEXT NOT NULL DEFAULT '', icon TEXT, color TEXT, cover TEXT, locked INTEGER NOT NULL DEFAULT 0, template INTEGER NOT NULL DEFAULT 0,
     props TEXT, config TEXT, sort REAL NOT NULL DEFAULT 0, deleted_at TEXT, created_at TEXT NOT NULL,
     body TEXT NOT NULL DEFAULT '', body_rev INTEGER NOT NULL DEFAULT 0, body_base INTEGER, body_device TEXT, updated_by TEXT NOT NULL,
     PRIMARY KEY (notebook_id, id));
   CREATE INDEX nodes_rev ON nodes(notebook_id, rev);
   CREATE INDEX nodes_parent ON nodes(notebook_id, parent_id);
   CREATE TABLE activity (
     notebook_id TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, gone INTEGER NOT NULL DEFAULT 0, node_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('change', 'comment')), text TEXT NOT NULL, created_at TEXT NOT NULL,
     author_id TEXT NOT NULL, author TEXT NOT NULL, PRIMARY KEY (notebook_id, id));
   CREATE INDEX activity_rev ON activity(notebook_id, rev);
   CREATE TABLE files (
     notebook_id TEXT NOT NULL, path TEXT NOT NULL, rev INTEGER NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL,
     PRIMARY KEY (notebook_id, path));
   CREATE INDEX files_rev ON files(notebook_id, rev)`,
  // Gemeinsame Texte (Yjs, siehe texts.js). seq zählt die Änderungen; body_seq: bis dahin entspricht nodes.body dem Text;
  // sent_seq: bis dahin wissen auch Apps Bescheid, die die Seite nicht offen haben
  `CREATE TABLE texts (
     notebook_id TEXT NOT NULL, node_id TEXT NOT NULL, seed TEXT NOT NULL, seq INTEGER NOT NULL, body_seq INTEGER NOT NULL, sent_seq INTEGER NOT NULL,
     state BLOB NOT NULL, writers TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (notebook_id, node_id)
   );
   CREATE TABLE versions (
     id INTEGER PRIMARY KEY AUTOINCREMENT, notebook_id TEXT NOT NULL, node_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
     authors TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL
   );
   CREATE INDEX versions_node ON versions (notebook_id, node_id, id);
   CREATE INDEX versions_time ON versions (created_at);
   ALTER TABLE nodes ADD COLUMN authors TEXT NOT NULL DEFAULT '[]';`,
  // Neue Zuweisungen je Person (siehe assign.js), bis sie gesehen sind
  `CREATE TABLE assignments (
     notebook_id TEXT NOT NULL, node_id TEXT NOT NULL, user_id TEXT NOT NULL, by_name TEXT NOT NULL, at TEXT NOT NULL, seen_at TEXT,
     PRIMARY KEY (notebook_id, node_id, user_id)
   );
   CREATE INDEX assignments_user ON assignments (user_id, seen_at);`,
  // Wer zuletzt an welcher Seite geschrieben hat, für die Nachfrage vor fremdem Code. Ein Eintrag je Konto mit seinem
  // letzten Beitrag: im gemeinsamen Text seed und dessen seq, sonst seed '' und die Nummer (rev) des Eintrags.
  // Vor dieser Version gab es nur Namen. Ein Konto wird daraus nur, wenn der Name eindeutig ist; ohne Namen zählt es als unbekannt
  `CREATE TABLE editors (
     notebook_id TEXT NOT NULL, node_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL,
     seed TEXT NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (notebook_id, node_id, user_id)
   );
   WITH names (notebook_id, node_id, name) AS (
     SELECT n.notebook_id, n.id, a.value FROM nodes n, json_each(n.authors) a
     UNION SELECT t.notebook_id, t.node_id, a.value FROM texts t, json_each(t.writers) a
     UNION SELECT v.notebook_id, v.node_id, a.value FROM versions v, json_each(v.authors) a
     UNION SELECT notebook_id, id, '' FROM nodes WHERE body <> '' AND authors = '[]'
   )
   INSERT OR IGNORE INTO editors
     SELECT x.notebook_id, x.node_id,
       CASE WHEN (SELECT COUNT(*) FROM users WHERE name = x.name) = 1 THEN (SELECT id FROM users WHERE name = x.name) ELSE 'alt:' || x.name END,
       x.name, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), COALESCE(t.seed, ''), COALESCE(t.seq, n.body_rev)
     FROM names x JOIN nodes n ON n.notebook_id = x.notebook_id AND n.id = x.node_id
     LEFT JOIN texts t ON t.notebook_id = x.notebook_id AND t.node_id = x.node_id;`,
  // Angemeldete Desktop-Apps (siehe devices.js), bewusst ohne IP-Adresse
  `CREATE TABLE devices (
     user_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
     first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, ended_at TEXT, PRIMARY KEY (user_id, id)
   );`,
  // Fehler von Server und Apps, gleiche zusammengefasst (siehe logs.js). Bewusst ohne Person, Gerät und Inhalte
  `CREATE TABLE errors (
     id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL CHECK (source IN ('server', 'app')), area TEXT NOT NULL,
     kind TEXT NOT NULL, code TEXT NOT NULL, message TEXT NOT NULL, place TEXT NOT NULL, version TEXT NOT NULL,
     count INTEGER NOT NULL, first_at TEXT NOT NULL, last_at TEXT NOT NULL,
     UNIQUE (source, area, kind, code, message, place, version)
   );
   CREATE INDEX audit_time ON audit (at);`,
  // Seit wann keine Seite die Datei mehr nutzt (siehe storage.js). Ein leerer Prüfwert heißt: auf dem Server gelöscht
  'ALTER TABLE files ADD COLUMN unused_since TEXT;',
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
