// Sicherung der Datenbank, der Bilder und der Anhänge nach <Daten>/backups. Liest bei jedem Lauf die gespeicherten Einstellungen
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { audit, getSetting, setSetting, stamp } from './db.js'
import { backupFiles } from './files.js'
import { noteError } from './logs.js'
import { read } from './settings.js'

const FILE = /^nexora-\d{8}-\d{6}\.db$/ // nur eigene Sicherungen aufräumen, nie "vor-migration-…"
// Alle Stände, die sich zurückspielen lassen: Art und Zeit stehen im Namen
const KINDS = [
  [FILE, 'sicherung'],
  [/^vor-migration-\d+-\d{8}-\d{6}-\d+\.db$/, 'vor-update'],
  [/^vor-zurueckspielen-\d{8}-\d{6}\.db$/, 'vor-zurueckspielen'],
]
const MARK = 'zurueckspielen.json' // vorgemerkt, getauscht wird beim nächsten Start
const DB = 'nexora-server.db'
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

export function listRestorable(dir) {
  let names
  try {
    names = readdirSync(join(dir, 'backups'))
  } catch (e) {
    if (e.code === 'ENOENT') return []
    throw e
  }
  const out = []
  for (const file of names) {
    const kind = KINDS.find(([re]) => re.test(file))?.[1]
    if (!kind) continue
    const [, d, t] = /(\d{8})-(\d{6})/.exec(file)
    const at = new Date(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4)).toISOString()
    out.push({ file, kind, at, size: statSync(join(dir, 'backups', file)).size })
  }
  return out.sort((a, b) => b.at.localeCompare(a.at) || b.file.localeCompare(a.file))
}

// Zurückspielen vormerken: erst den jetzigen Stand sichern, dann beim nächsten Start tauschen (applyRestore).
// Die Datenbank lässt sich im laufenden Betrieb nicht sicher ersetzen
export function requestRestore(db, dir, file, actor, now = new Date()) {
  const chosen = listRestorable(dir).find((b) => b.file === file)
  if (!chosen) return null
  const target = join(dir, 'backups')
  const safety = `vor-zurueckspielen-${stamp(now)}.db`
  const part = join(target, 'in-arbeit.tmp')
  rmSync(part, { force: true })
  db.prepare('VACUUM INTO ?').run(part)
  backupFiles(dir)
  renameSync(part, join(target, safety))
  writeFileSync(join(dir, MARK), JSON.stringify({ file, kind: chosen.kind, from: chosen.at, safety, at: now.toISOString(), actor: actor ? { id: actor.id, name: actor.name } : null }))
  audit(db, actor, 'backup.restore', file, `Zurückspielen vorgemerkt, der jetzige Stand liegt in ${safety}`)
  return { safety }
}

// Beim Start vor openDb. Gibt zurück, was nach dem Öffnen ins Protokoll gehört, sonst null
export function applyRestore(dir) {
  const mark = join(dir, MARK)
  if (!existsSync(mark)) return null
  let job
  try {
    job = JSON.parse(readFileSync(mark, 'utf8'))
  } catch {
    job = {}
  }
  rmSync(mark, { force: true }) // nie zweimal und nie in einer Schleife, auch nicht nach einem Fehler
  if (!listRestorable(dir).some((b) => b.file === job.file)) return { ...job, ok: false, error: 'Die gewählte Sicherung gibt es nicht mehr.' }
  // Erst vollständig kopieren, dann tauschen: ein Abbruch lässt den alten Stand stehen
  const part = join(dir, `${DB}.zurueck.tmp`)
  copyFileSync(join(dir, 'backups', job.file), part)
  for (const end of ['-wal', '-shm']) rmSync(join(dir, DB + end), { force: true })
  renameSync(part, join(dir, DB))
  // Bilder und Anhänge, die inzwischen gelöscht wurden, aus den Sicherungen zurückholen. Vorhandene bleiben
  const from = join(dir, 'backups', 'files')
  if (existsSync(from)) {
    for (const sub of readdirSync(from).filter((d) => /^[0-9a-f]{2}$/.test(d))) {
      mkdirSync(join(dir, 'files', sub), { recursive: true })
      for (const name of readdirSync(join(from, sub))) {
        const to = join(dir, 'files', sub, name)
        if (!existsSync(to)) copyFileSync(join(from, sub, name), to)
      }
    }
  }
  return { ...job, ok: true }
}

// Nach openDb: im zurückgespielten Stand festhalten, was passiert ist
export function noteRestore(db, job) {
  if (!job) return
  setSetting(db, 'backup.restored', { at: new Date().toISOString(), ok: job.ok, file: job.file ?? '', kind: job.kind ?? '', from: job.from ?? '', safety: job.safety ?? '', error: job.error ?? '' })
  audit(db, job.actor, 'backup.restore', job.file ?? '', job.ok ? `Sicherung zurückgespielt, der Stand davor liegt in ${job.safety}` : `Zurückspielen fehlgeschlagen: ${job.error}`)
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
