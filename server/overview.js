// Übersicht für Administratoren: Stand des Servers und was zu tun ist. Nur Zahlen, keine Inhalte
import { readdirSync, statfsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getSetting } from './db.js'
import { read } from './settings.js'
import { fileReport } from './storage.js'

const LOW = 2 * 1024 ** 3 // weniger freier Platz ist ein Hinweis
const LATE = 48 * 3600e3 // so alt darf die letzte Sicherung sein, wenn sie täglich läuft
const ACTIVE = 30 * 24 * 3600e3

const size = (file) => {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

export function older(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number))
  const i = x.findIndex((n, k) => n !== y[k])
  return i >= 0 && x[i] < y[i]
}

function free(dir) {
  try {
    const s = statfsSync(dir)
    return s.bavail * s.bsize
  } catch {
    return null // unbekannt ist kein Hinweis
  }
}

export function overview(db, cfg, now = new Date()) {
  const one = (sql, ...args) => db.prepare(sql).get(...args).n
  const backups = join(cfg.dataDir, 'backups')
  let backupSize = 0
  try {
    backupSize = readdirSync(backups).reduce((sum, f) => sum + size(join(backups, f)), 0)
  } catch {
    // noch keine Sicherung
  }
  const devices = db.prepare('SELECT version FROM devices WHERE ended_at IS NULL AND last_seen >= ?').all(new Date(now - ACTIVE).toISOString())
  const outdated = /^\d+\.\d+\.\d+$/.test(cfg.version) ? devices.filter((d) => d.version && older(d.version, cfg.version)).length : 0
  const pending = one("SELECT COUNT(*) AS n FROM invitations WHERE status = 'pending'")
  const backup = read(db, 'backup')
  const last = getSetting(db, 'backup.last')
  const space = cfg.freeSpace ?? free(cfg.dataDir)
  const files = fileReport(db, cfg.dataDir, now)

  const errors = (source) => one('SELECT COUNT(*) AS n FROM errors WHERE source = ? AND last_at >= ?', source, new Date(now - 24 * 3600e3).toISOString())
  const [onServer, inApps] = [errors('server'), errors('app')]

  // Wichtigstes zuerst; page ist die Seite, auf der man es behebt
  const hints = [
    last && !last.ok && { text: `Die letzte Sicherung ist fehlgeschlagen. ${last.error}`, page: '/einstellungen' },
    !backup.enabled && { text: 'Die tägliche Sicherung ist ausgeschaltet.', page: '/einstellungen' },
    backup.enabled && last?.ok && now - new Date(last.at) > LATE && { text: 'Die letzte Sicherung ist älter als zwei Tage.', page: '/einstellungen' },
    backup.enabled && !last && { text: 'Es gibt noch keine Sicherung.', page: '/einstellungen' },
    space !== null && space < LOW && { text: 'Auf dem Server sind weniger als 2 GB frei.' },
    onServer > 0 && { text: `${onServer === 1 ? 'Ein Fehler' : `${onServer} verschiedene Fehler`} auf dem Server in den letzten 24 Stunden.`, page: '/fehler' },
    inApps > 0 && { text: `${inApps === 1 ? 'Ein Fehler' : `${inApps} verschiedene Fehler`} in den Apps in den letzten 24 Stunden.`, page: '/fehler' },
    (files.unused.files > 0 || files.spare.count > 0) && { text: 'Ungenutzte Bilder und Anhänge lassen sich löschen.', page: '/einstellungen' },
    pending > 0 && { text: pending === 1 ? 'Eine Einladung wartet auf deine Bestätigung.' : `${pending} Einladungen warten auf deine Bestätigung.`, page: '/benutzer' },
    outdated > 0 && { text: outdated === 1 ? 'Ein Gerät nutzt eine ältere Nexora-Version.' : `${outdated} Geräte nutzen eine ältere Nexora-Version.`, page: '/benutzer' },
    !cfg.publicUrl && { text: 'NEXORA_PUBLIC_URL fehlt in der .env. Ohne sie gibt es keine Einladungen.' },
  ].filter(Boolean)

  return {
    version: cfg.version,
    hints,
    users: one("SELECT COUNT(*) AS n FROM users WHERE status = 'active'"),
    devices: devices.length,
    notebooks: one('SELECT COUNT(*) AS n FROM notebooks WHERE ended_at IS NULL'),
    backup: last,
    storage: {
      database: ['', '-wal'].reduce((sum, end) => sum + size(join(cfg.dataDir, `nexora-server.db${end}`)), 0),
      backups: backupSize,
      files: files.files.bytes,
      copies: files.copies.bytes,
      free: space,
    },
  }
}
