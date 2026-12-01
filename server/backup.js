// Sicherung der Datenbank, der Bilder und der Anhänge nach <Daten>/backups. Liest bei jedem Lauf die gespeicherten Einstellungen
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { audit, getSetting, setSetting, stamp } from './db.js'
import { backupFiles } from './files.js'
import { noteError } from './logs.js'
import { read } from './settings.js'

const FILE = /^nexora-\d{8}-\d{6}\.db$/ // nur eigene Sicherungen aufräumen, nie "vor-migration-…"
const day = (d) => stamp(d).slice(0, 8)
const clock = (d) => `${stamp(d).slice(9, 11)}:${stamp(d).slice(11, 13)}`

export function listBackups(dir) {
  try {
    return readdirSync(join(dir, 'backups')).filter((f) => FILE.test(f)).sort().reverse()
  } catch (e) {
    if (e.code === 'ENOENT') return []
    throw e
  }
}

export function runBackup(db, dir, { now = new Date(), actor = null } = {}) {
  const at = now.toISOString()
  try {
    const target = join(dir, 'backups')
    mkdirSync(target, { recursive: true })
    const file = `nexora-${stamp(now)}.db`
    const part = join(target, 'in-arbeit.tmp')
    rmSync(part, { force: true })
    db.prepare('VACUUM INTO ?').run(part)
    // Danach: alles, worauf diese Datenbank verweist, liegt dann schon in <Daten>/files
    backupFiles(dir)
    renameSync(part, join(target, file)) // erst fertig sichtbar, nie eine halbe Sicherung
    const last = { at, ok: true, file, size: statSync(join(target, file)).size }
    setSetting(db, 'backup.last', last)
    for (const old of listBackups(dir).slice(read(db, 'backup').keep)) rmSync(join(target, old), { force: true })
    audit(db, actor, 'backup.run', file, 'Sicherung erstellt')
    return last
  } catch (e) {
    console.error('Sicherung fehlgeschlagen:', e.message)
    noteError(db, 'backup', e)
    const last = { at, ok: false, error: e.code === 'ENOSPC' || /full/i.test(e.message) ? 'Kein Speicherplatz mehr frei.' : 'Details stehen in der Ausgabe des Containers.' }
    setSetting(db, 'backup.last', last)
    audit(db, actor, 'backup.run', '', `Sicherung fehlgeschlagen: ${last.error}`)
    return last
  }
}

// Fällig: eingeschaltet, Uhrzeit erreicht (auch nachgeholt, wenn der Server aus war) und heute noch nicht
// automatisch gelaufen. Nach einem Fehler erst eine Stunde später wieder
export function tickBackup(db, dir, now = new Date()) {
  const cfg = read(db, 'backup')
  if (!cfg.enabled || clock(now) < cfg.time || getSetting(db, 'backup.auto') === day(now)) return null
  const before = getSetting(db, 'backup.last')
  if (before && !before.ok && now - new Date(before.at) < 3600e3) return null
  const last = runBackup(db, dir, { now })
  if (last.ok) setSetting(db, 'backup.auto', day(now))
  return last
}

export function startBackups(db, dir) {
  const tick = () => {
    try {
      tickBackup(db, dir)
    } catch (e) {
      console.error('Sicherung nicht möglich:', e.message)
      noteError(db, 'backup', e)
    }
  }
  tick()
  const timer = setInterval(tick, 60e3)
  return () => clearInterval(timer)
}
